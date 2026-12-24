import { NOT_CLICKABLE, STALE_REF, isFailure, markSelector } from "./content/act.js";
import type { DateInfo, FillResult, FindResult, KeyArgs } from "./content/act.js";
import type { Field } from "./content/dom.js";
import type { CalendarData } from "./content/calendar.js";
import { MONTHS, formatDate, inferFormat, isoFor, monthOf, parseMonthYear, parseTarget, parseValue, planKeys, verifyRead } from "./date.js";
import { pinnedTarget } from "./frames.js";
import { NO_PAGE_ACCESS } from "../shared/constants.js";

export const STALE_DOCUMENT = "stale ref: the page changed since the last snapshot, take a new snapshot";

type Send = (method: string, params?: object) => Promise<unknown>;
type WaitFor = (method: string) => Promise<unknown>;

export interface ActDeps {
  /** frameId to documentId from the last snapshot of this tab; undefined when the worker restarted. */
  documents: Record<number, string> | undefined;
  /** Runs a content command in one frame, pinned to that document so a replaced page fails instead of hitting a new element. */
  exec(frameId: number, documentId: string, cmd: string, args: object): Promise<unknown>;
  debug<T>(fn: (send: Send, waitFor?: WaitFor) => Promise<T>): Promise<T>;
  /** Set to false when the browser has no debugger API (unset counts as available): debugger fallbacks are skipped and results say `verified: false`. */
  hasDebugger?: boolean;
  /** True when the tab is not the active tab of its window: trusted debugger keys do not reach such a page (unset counts as foreground). */
  inBackground?(): Promise<boolean>;
  newToken(): string;
}

export function parseRef(ref: string): { frameId: number; local: string } {
  const m = /^f(\d+)(e\d+)$/.exec(ref);
  if (!m) throw new Error(`invalid ref: ${ref}`);
  return { frameId: Number(m[1]), local: m[2]! };
}

const FIND_TIMEOUT_MS = 3000;
const OPEN_KEYS = ["Enter", "ArrowDown", "Space"];
const KEY_PICK_MAX = 12;
const KEY_SETTLE_MS = 40;
const CLICK_SETTLE_MS = 120;
const OPEN_WAIT_MS = 300;
const CAL_POLL_MS = 60;
const NAV_SETTLE_MS = 50;
const NAV_CAP = 72;
const CLOSE_WAIT_MS = 500;
const BLOCKED = "blocked a form submit";
const DATE_CHECK_DOWN = "other-field guard unavailable";
const NO_OWNER = "no popup input or trigger tied to the option to send keys to";
const MONTH_WORD = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\b/i;

interface OptionState {
  live?: boolean;
  selected?: boolean;
  highlighted?: boolean;
  owner?: string;
}

interface Point {
  x: number;
  y: number;
}

type ContentCall = <T>(cmd: string, args?: object) => Promise<T>;

export function createActor(deps: ActDeps) {
  let releaseLogged = false;
  /** Content command bound to one ref; failures reported by the page become errors. */
  const on = (ref: string) => {
    const { frameId, local } = parseRef(ref);
    const documentId = deps.documents?.[frameId];
    if (!documentId) throw new Error(STALE_DOCUMENT);
    return async <T>(cmd: string, args: object = {}): Promise<T> => {
      const r = await deps.exec(frameId, documentId, cmd, { ref: local, ...args });
      if (isFailure(r)) throw new Error(r.error);
      return r as T;
    };
  };

  const key = (k: string) => deps.debug(async (send) => sendKey(send, k));

  /**
   * Sends a key as synthetic DOM events first (they reach background tabs), and as a trusted debugger key only when the page showed no reaction:
   * `effect` is the caller's own check (popup opened, option highlighted, value changed), made after the keys settle.
   */
  async function pressKeyWithFallback(call: ContentCall, k: string, effect?: () => Promise<boolean>): Promise<"dom" | "debugger"> {
    await call("watchPage", { on: true }).catch(() => undefined);
    const r = await call<{ effect: boolean }>("key", toKeyArgs(k)).catch(() => undefined);
    if (r?.effect || deps.hasDebugger === false) {
      await call("watchPage", { on: false }).catch(() => undefined);
      return "dom";
    }
    // a page that reacts after the synchronous window still counts: the trusted key would act twice
    await sleep(KEY_SETTLE_MS);
    const seen = await call<{ changed: boolean }>("watchPage", { on: false }).catch(() => ({ changed: false }));
    if (seen.changed || (effect && (await effect()))) return "dom";
    await key(k);
    return "debugger";
  }

  /** Runs `fn` with form submits blocked in the frame of `call`, so no key can submit a form; says whether one was blocked. */
  async function guarded<T>(call: ContentCall, fn: () => Promise<T>): Promise<{ value: T; blocked: boolean }> {
    await call("blockSubmits", { on: true });
    const off = () =>
      call<{ blocked?: number }>("blockSubmits", { on: false }).then(
        (r) => (r?.blocked ?? 0) > 0,
        (e) => {
          // the content side lifts the block by itself after 10 s: log the lost release once and carry on
          if (!releaseLogged) {
            releaseLogged = true;
            console.warn("tabhand: submit guard release failed", e);
          }
          return false;
        },
      );
    let value: T;
    try {
      value = await fn();
    } catch (e) {
      throw (await off()) && e instanceof Error ? new Error(`${e.message}; ${BLOCKED}`) : e;
    }
    return { value, blocked: await off() };
  }

  /**
   * Drives a listbox option by trusted keys for widgets whose options ignore clicks: focus the search input or trigger, ArrowDown until the option is the active one, Enter.
   * `pressed` is false when there was nothing to drive (`noOwner`: no element tied to the option's popup to send keys to); `closed` when the option left the page afterwards.
   */
  async function keyPick(call: ContentCall, optionRef: string, fallback: string): Promise<{ pressed: boolean; closed: boolean; noOwner?: true }> {
    let s = await call<OptionState>("optionState", { ref: optionRef });
    const owner = s.owner ?? fallback;
    if (s.live !== true || s.selected) return { pressed: false, closed: s.live !== true };
    if (!owner) return { pressed: false, closed: false, noOwner: true };
    await call("focus", { ref: owner });
    for (let i = 0; i <= KEY_PICK_MAX; i++) {
      // the caller's check reads the option state: keep that read when it ran, so each key costs one read
      let seen: OptionState | undefined;
      const read = async () => (seen = await call<OptionState>("optionState", { ref: optionRef }));
      if (s.highlighted) {
        if ((await pressKeyWithFallback(call, "Enter", async () => {
          const n = await read();
          return n.live !== true || !!n.selected;
        })) === "debugger") seen = undefined;
        await sleep(KEY_SETTLE_MS);
        return { pressed: true, closed: (seen ?? (await read())).live !== true };
      }
      if ((await pressKeyWithFallback(call, "ArrowDown", async () => {
        const n = await read();
        return !!n.highlighted || n.live !== true || !!n.selected;
      })) === "debugger") seen = undefined;
      await sleep(KEY_SETTLE_MS);
      s = seen ?? (await read());
      if (s.live !== true || s.selected) return { pressed: true, closed: s.live !== true };
    }
    return { pressed: true, closed: false };
  }

  /** Open (click, then Enter, ArrowDown and Space when the popup stays shut), find (typing into a search input when options only appear after typing), click, verify, then pick by keyboard when clicks do nothing. */
  async function selectCustom(call: ContentCall, ref: string, option: string) {
    const { before } = await call<{ before: string }>("pointerClick", { open: true });
    const text = option.replace(/\s+/g, " ").trim();
    let typed = false;
    let typedInto = false;
    let typedRef = "";
    let optionRef = "";
    let shown = 0;
    let misses = 0;
    let opened = 0;
    try {
      await pollUntil(async () => {
        const r = await call<FindResult>("findOption", { option });
        if ("ref" in r) {
          optionRef = r.ref;
          shown = r.shown;
          return true;
        }
        if ("searchable" in r && r.searchable && !typed) {
          typed = true;
          typedRef = r.searchable;
          typedInto = r.searchable === parseRef(ref).local;
          await call("focus", { ref: r.searchable, select: true });
          await deps.debug((send) => send("Input.insertText", { text }));
        } else if ("found" in r && !r.popup && misses++ > 0 && opened < OPEN_KEYS.length) {
          // the click did not open it: some widgets open only on a key, one try per poll
          await call("focus", {}).catch(() => undefined);
          await pressKeyWithFallback(call, OPEN_KEYS[opened++]!, async () => {
            const n = await call<FindResult>("findOption", { option });
            return "ref" in n || ("found" in n && n.popup);
          });
        }
        return false;
      }, "an option matching the requested text", FIND_TIMEOUT_MS);
    } catch (e) {
      if (opened > 0 && e instanceof Error) throw new Error(`${e.message} (tried click, ${OPEN_KEYS.slice(0, opened).join(", ")})`);
      throw e;
    }
    await call("pointerClick", { ref: optionRef });
    const check = (intoTyped = typedInto) => call<{ verified: boolean; noEffect: boolean }>("readChoice", { option, before, optionRef, typedInto: intoTyped, shown });
    const first = await check();
    const result = (via: string, verified: boolean, note?: string) => ({ ref, selected: verified, via, verified, ...(note ? { note } : {}) });
    if (first.verified) return result("dom", true);
    if (!first.noEffect) return result("dom", false);
    let via = "dom";
    // ponytail: trusted click only in the top frame; subframes need frame offsets added to the coordinates (upgrade: sum frame rects via the content side)
    const at = deps.hasDebugger === false ? undefined : await centerOf(call, ref, optionRef);
    if (at) {
      await deps.debug((send) => trustedClick(send, at));
      via = "debugger";
      if ((await check()).verified) return result(via, true);
    }
    const picked = await keyPick(call, optionRef, typed ? typedRef : parseRef(ref).local);
    if (!picked.pressed) return result(via, false);
    // keys leave the popup closed with the label shown elsewhere, so judge it like a typed choice
    if ((await check(true)).verified) return result("keyboard", true);
    return result("keyboard", false, "tried click, trusted click, keyboard ArrowDown then Enter; the combobox value did not change");
  }

  /**
   * For an upload button whose file input only exists after the click: intercept the file
   * chooser, click the button with a trusted mouse event (a chooser needs user activation),
   * and set the file on the input node Chrome reports. That input is often detached, so the
   * page cannot be read back: the result carries `verified: false` and the caller checks the page.
   */
  async function uploadThroughChooser(call: ContentCall, p: { ref: string; name: string; path: string }) {
    // ponytail: top frame only, like the trusted option click; subframes need frame offsets
    if (parseRef(p.ref).frameId !== 0) throw new Error("upload button in a subframe is not supported");
    const at = await call<Point>("optionCenter");
    await deps.debug(async (send, waitFor) => {
      if (!waitFor) throw new Error("debugger events are not available");
      await send("Page.enable");
      await send("Page.setInterceptFileChooserDialog", { enabled: true });
      try {
        const opened = waitFor("Page.fileChooserOpened") as Promise<{ backendNodeId?: number }>;
        opened.catch(() => undefined);
        await trustedClick(send, at);
        const ev = await opened.catch(() => {
          throw new Error("clicking the upload button opened no file chooser");
        });
        if (ev.backendNodeId === undefined) throw new Error("the file chooser has no input node");
        await send("DOM.setFileInputFiles", { files: [p.path], backendNodeId: ev.backendNodeId });
      } finally {
        await send("Page.setInterceptFileChooserDialog", { enabled: false }).catch(() => undefined);
      }
    });
    return { ref: p.ref, via: "chooser", files: [p.name], verified: false };
  }

  /** Sets a text field, with trusted typing when the page discards the synthetic value. */
  async function fill(ref: string, value: string) {
    const call = on(ref);
    const first = await call<FillResult>("fill", { value });
    if (first.note) return { ref, via: "dom", verified: false, note: first.note };
    if (first.stuck) return { ref, via: "dom", verified: true };
    if (deps.hasDebugger === false) return { ref, via: "dom", verified: false, note: "the page discarded the value; trusted typing needs the debugger API" };
    // the page framework discarded the synthetic value: type it with a trusted event instead
    await call("focus", { select: true });
    // insertText appends to whatever survived (`$30.00` + `$45.00` gave `$4,545.00`), so the field is emptied first
    await deps.debug(async (send) => {
      await selectAll(send);
      await sendKey(send, "Backspace");
    });
    if (!(await call<FillResult>("readback", { value: "" })).stuck) {
      await call("fill", { value: "" });
      await call("focus", { select: true });
    }
    if (value !== "") await deps.debug((send) => send("Input.insertText", { text: value }));
    const after = await call<FillResult>("readback", { value, blur: true });
    return { ref, via: "debugger", verified: after.stuck };
  }

  /** Closes an open calendar before and after a date step (Escape only while the field or the calendar holds focus, then blur): `none` when no calendar was visible, `closed` when one was and is gone, `open` when one stays and so belongs to some other field. */
  async function closeCalendar(call: ContentCall): Promise<"none" | "closed" | "open"> {
    if (!(await call<{ found: boolean }>("calendar")).found) return "none";
    if ((await call<{ ok: boolean }>("focusInField")).ok) await pressKeyWithFallback(call, "Escape", async () => !(await call<{ found: boolean }>("calendar")).found);
    await call("calendar", { blur: true });
    const gone = await pollFor(async () => ((await call<{ found: boolean }>("calendar")).found ? undefined : true), CLOSE_WAIT_MS, CAL_POLL_MS);
    return gone ? "closed" : "open";
  }

  /** Refs of the date-like fields of the frame other than `ref`: native date inputs, and text-like inputs or contenteditable boxes whose value holds a year or a month name. Never a checkbox, radio, select, hidden, number or file field. */
  async function otherDates(ref: string): Promise<string[]> {
    const { frameId, local } = parseRef(ref);
    const documentId = deps.documents?.[frameId];
    if (!documentId) throw new Error(STALE_DOCUMENT);
    const r = await deps.exec(frameId, documentId, "form_fields", {});
    if (isFailure(r)) throw new Error(r.error);
    const textLike = (f: Field) => (f.tag === "input" ? ["", "text", "search"].includes(f.type) : !["select", "textarea"].includes(f.tag) && f.role === "textbox");
    const dateLike = (f: Field) =>
      (f.tag === "input" && ["date", "month", "datetime-local"].includes(f.type)) || (textLike(f) && (/\b(19\d\d|20\d\d|2100)\b/.test(f.value) || MONTH_WORD.test(f.value)));
    return (r as { fields: Field[] }).fields.filter((f) => f.ref !== local && dateLike(f)).map((f) => `f${frameId}${f.ref}`);
  }

  /** Current values of the given fields, read with the instant `readback` command; a field that cannot be read is left out (unknown). */
  async function readValues(refs: Iterable<string>): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (const r of refs) {
      const v = await on(r)<{ actual: string }>("readback", { value: "" }).catch(() => undefined);
      if (v && typeof v.actual === "string") out.set(r, v.actual);
    }
    return out;
  }

  /** Page-controlled text for an error: one line, at most 40 characters. */
  const shown = (v: string): string => `"${v.replace(/\s+/g, " ").trim().slice(0, 40)}"`;

  /** Puts `old` back into another date field and checks it took: through `dateSet` for inputs, through `fill` (the text path) for contenteditable boxes. */
  async function restoreDateField(other: string, old: string): Promise<boolean> {
    await on(other)("dateSet", { value: old, force: true }).catch(() => fill(other, old).catch(() => undefined));
    return (await readValues([other])).get(other) === old;
  }

  /** Runs one date step with form submits blocked, then fails and restores when it changed any other date field of the frame. */
  async function date(ref: string, value: string) {
    const call = on(ref);
    const notes: string[] = [];
    let before = new Map<string, string>();
    try {
      before = await readValues(await otherDates(ref));
    } catch {
      notes.push(DATE_CHECK_DOWN);
    }
    const run = await guarded(call, async () => {
      let out: Awaited<ReturnType<typeof dateStep>> | undefined;
      let err: unknown;
      try {
        out = await dateStep(ref, value);
      } catch (e) {
        err = e;
      }
      await closeCalendar(call).catch(() => undefined);
      return { out, err };
    });
    if (run.blocked) notes.push(BLOCKED);
    if (before.size) {
      const after = await readValues(before.keys());
      if (after.size < before.size) notes.push(DATE_CHECK_DOWN);
      const changed = [...before].filter(([r, old]) => after.has(r) && after.get(r) !== old);
      if (changed.length) {
        const failed: string[] = [];
        for (const [r, old] of changed) if (!(await restoreDateField(r, old))) failed.push(r);
        const list = changed.map(([r, old]) => `${r}: ${shown(old)} -> ${shown(after.get(r)!)}`).join(", ");
        const outcome = failed.length ? `restore failed for ${failed.join(", ")}` : "restored";
        throw new Error(`date changed ${changed.length > 1 ? "other fields" : "another field"} (${list}); ${[outcome, ...notes].join("; ")}`);
      }
    }
    const { out, err } = run.value;
    if (err !== undefined) throw err instanceof Error && notes.length ? new Error(`${err.message}; ${notes.join("; ")}`) : err;
    return noted(out!, notes);
  }

  /** Opens the date picker of a field, drives it to the target and checks the field's own value; see the `date` step in the README. */
  async function dateStep(ref: string, value: string) {
    const t = parseTarget(value);
    const call = on(ref);
    const info = await call<DateInfo>("dateInfo");
    if (info.disabled) throw new Error("field is disabled");
    let monthOnly = false;
    const result = (via: string, verified: boolean, note?: string) => {
      const n = verified && monthOnly ? "field keeps month and year only" : note;
      return { ref, via, verified, ...(n ? { note: n } : {}) };
    };
    if (info.native && !info.readOnly) {
      const iso = isoFor(info.type, t);
      return result("dom", (await call<{ actual: string }>("dateSet", { value: iso })).actual === iso);
    }
    const fmt = inferFormat(info.value, info.placeholder);
    const typed = fmt === undefined ? undefined : formatDate(fmt, t);
    // a field the page lets us type into needs no picker once its format is known
    if (!info.readOnly && typed !== undefined) return fill(ref, typed);
    const read = async () => (await call<FillResult>("readback", { value: "" })).actual;
    // a field that showed no format before the pick shows one now: read it from the new value
    const fieldReadsTarget = async () => {
      const k = verifyRead(await read(), t, fmt, info.placeholder);
      monthOnly = k === "month";
      return !!k;
    };
    const tried: string[] = [];
    const trusted = deps.hasDebugger !== false;
    const getCal = () => call<CalendarData | { found: false }>("calendar");
    // a calendar that stays open after Escape and blur is bound to another field: never navigate it
    const closeResult = await closeCalendar(call);
    const foreignCalendarOpen = closeResult === "open";
    // a calendar that appears after a clear start is the result of this step's own open attempts, so it is ours; after a popup was closed, only one this field owns counts
    const waitCal = async (ms: number): Promise<CalendarData | undefined> => {
      if (foreignCalendarOpen) return undefined;
      return pollFor(async () => {
        const c = await getCal();
        return c.found && (closeResult === "none" || c.own) ? c : undefined;
      }, ms, CAL_POLL_MS);
    };
    /** A trusted Enter goes only to the field itself or into its open calendar. */
    const keyOwned = async () => (await call<{ ok: boolean }>("focusInField")).ok;

    let cal = await waitCal(0);
    let keysSent = false;
    let dayDisabled = false;
    if (!cal && !foreignCalendarOpen) {
      await call("pointerClick", { open: true });
      cal = await waitCal(OPEN_WAIT_MS);
    }
    if (!cal && trusted && !foreignCalendarOpen) {
      const at = await centerOf(call, ref);
      if (at) {
        await deps.debug((send) => trustedClick(send, at));
        cal = await waitCal(OPEN_WAIT_MS);
      }
    }
    // some pickers open only on a trusted key; Enter on one of them also sets a default date, which the steps below overwrite
    for (const k of cal || foreignCalendarOpen ? [] : ["Enter", "ArrowDown"]) {
      await call("focus", {}).catch(() => undefined);
      if (k === "Enter" && !(await keyOwned())) continue;
      await pressKeyWithFallback(call, k, async () => !!(await waitCal(0)));
      keysSent = true;
      cal = await waitCal(OPEN_WAIT_MS);
      if (cal) break;
    }

    /** Navigates the open calendar to the target and clicks its cell; returns the clicked cell's ref. */
    async function pick(first: CalendarData): Promise<string | undefined> {
      let c = first;
      let picked: string | undefined;
      const setP = async (p: CalendarData["pickers"][number] | undefined, any: string[]) => !!p && (await call<{ ok: boolean }>("setPicker", { ref: p.ref, any })).ok;
      for (let i = 0; i < NAV_CAP; i++) {
        picked = undefined;
        const cur = parseMonthYear(c.head, c.pickers.map((p) => p.sel));
        if (cur.y === undefined) return undefined;
        const yearPicker = c.pickers.find((p) => /^\d{4}$/.test(p.sel));
        const monthPicker = c.pickers.find((p) => monthOf(p.sel));
        const click = async (cell: string) => call("pointerClick", { ref: cell });
        if (c.months && cur.y === t.y) {
          const cell = c.cells.find((x) => monthOf(x.t) === t.m && !x.dis);
          if (!cell) return undefined;
          await click(cell.ref);
          if (t.d === undefined) return cell.ref;
          picked = cell.ref;
        } else if (!c.months && cur.m !== undefined && cur.y === t.y && cur.m === t.m) {
          const cell = c.cells.find((x) => x.t === String(t.d) && !x.dis);
          if (t.d !== undefined && c.cells.some((x) => x.t === String(t.d) && x.dis)) dayDisabled = true;
          if (t.d === undefined || !cell) return undefined;
          await click(cell.ref);
          return cell.ref;
        } else {
          const name = MONTHS[t.m - 1]!;
          let moved = cur.y !== t.y && (await setP(yearPicker, [String(t.y)]));
          if (!moved && !c.months && cur.y === t.y) moved = await setP(monthPicker, [name, name.slice(0, 3)]);
          if (!moved) {
            const ahead = c.months ? t.y > cur.y : t.y * 12 + t.m > cur.y * 12 + (cur.m ?? t.m);
            const step = ahead ? c.next : c.prev;
            if (!step) return undefined;
            await click(step.ref);
          }
        }
        await sleep(NAV_SETTLE_MS);
        const next = await getCal();
        // a month picked under a day target that closed the calendar: the field keeps month and year only
        if (!next.found) return picked;
        c = next;
      }
      return undefined;
    }

    if (cal) {
      tried.push("calendar");
      const cell = await pick(cal).catch(() => undefined);
      if (cell) {
        await sleep(CLICK_SETTLE_MS);
        if (await fieldReadsTarget()) return result("calendar", true);
        const at = trusted ? await centerOf(call, ref, cell).catch(() => undefined) : undefined;
        if (at) {
          await deps.debug((send) => trustedClick(send, at));
          await sleep(CLICK_SETTLE_MS);
          if (await fieldReadsTarget()) return result("debugger", true);
        }
      }
    }
    // no usable calendar: walk a keyboard-driven picker from the value it shows now (only after keys already reached it)
    if (keysSent) tried.push("keys");
    if (keysSent && fmt && t.d !== undefined) {
      const cur = parseValue(fmt, await read());
      if (cur) {
        await call("focus", {}).catch(() => undefined);
        const plan = planKeys(cur, t);
        // one walk is all synthetic or all trusted: a page that reacts late must never see both
        const walk = async (trustedKeys: boolean): Promise<boolean> => {
          let reacted = false;
          for (const k of plan) {
            if (k === "Enter" && !(await keyOwned())) break;
            if (trustedKeys) await key(k);
            else reacted = !!(await call<{ effect: boolean }>("key", toKeyArgs(k)).catch(() => undefined))?.effect || reacted;
            await sleep(KEY_SETTLE_MS);
          }
          return reacted;
        };
        const before = await read();
        await call("watchPage", { on: true }).catch(() => undefined);
        const reacted = await walk(false);
        await sleep(KEY_SETTLE_MS);
        const seen = await call<{ changed: boolean }>("watchPage", { on: false }).catch(() => ({ changed: true }));
        if (!(await fieldReadsTarget()) && !reacted && !seen.changed && (await read()) === before && deps.hasDebugger !== false) await walk(true);
        if (await fieldReadsTarget()) return result("keyboard", true);
      }
    }
    if (dayDisabled && typed === undefined) throw new Error("that day is disabled in the calendar: pick another date");
    const clip = async () => `"${(await read()).slice(0, 40)}"`;
    if (typed === undefined) {
      throw new Error(`date not verified: tried ${tried.join(", ") || "opening a calendar"}; the field has no date format to write; it reads ${await clip()}; fill it by hand`);
    }
    const r = await call<{ actual: string }>("dateSet", { value: typed, force: true });
    const k = verifyRead(r.actual, t, fmt, info.placeholder);
    monthOnly = k === "month";
    return result("value-set", !!k, `${tried.length ? `tried ${tried.join(", ")}` : "no calendar opened"}; the field was set directly, so the app model may not see the value${k ? "" : `; it reads ${await clip()}`}`);
  }

  return {
    fill,
    date,
    async select(ref: string, option: string) {
      const call = on(ref);
      // option text is page data, so it stays out of results and errors
      const r = await call<{ notNative?: true }>("select", { option });
      if (!r.notNative) return { ref, selected: true };
      const run = await guarded(call, () => selectCustom(call, ref, option));
      return noted(run.value, run.blocked ? [BLOCKED] : []);
    },
    async check(ref: string, checkedWanted: boolean) {
      return { ref, ...(await on(ref)<{ checked: boolean }>("check", { on: checkedWanted })) };
    },
    async click(ref: string) {
      const call = on(ref);
      const { option, ...r } = await call<{ clicked: true; isSubmit: boolean; option?: true }>("click");
      if (!option) return { ref, ...r };
      // a click that left the option listed and unchosen is ignored by the widget: pick it by keys, scoped to its listbox
      await sleep(CLICK_SETTLE_MS);
      const run = await guarded(call, () => keyPick(call, parseRef(ref).local, ""));
      const picked = run.value;
      const notes = run.blocked ? [BLOCKED] : [];
      if (picked.noOwner) return noted({ ref, ...r, verified: false, note: NO_OWNER }, notes);
      return noted(picked.pressed ? { ref, ...r, via: "keyboard", verified: picked.closed } : { ref, ...r }, notes);
    },
    async press(key: string, ref?: string) {
      const events = keyEvents(key);
      if (ref) await on(ref)("focus");
      // a background tab never gets debugger keys: try synthetic events first there, in the frame that holds the ref
      const frameId = ref ? parseRef(ref).frameId : 0;
      const documentId = deps.documents?.[frameId];
      if (documentId && (await deps.inBackground?.())) {
        const r = await deps.exec(frameId, documentId, "key", toKeyArgs(key)).catch(() => undefined);
        if (!isFailure(r) && (r as { effect?: boolean } | undefined)?.effect) return { key, ...(ref ? { ref } : {}), via: "dom" };
      }
      await deps.debug(async (send) => {
        for (const e of events) await send("Input.dispatchKeyEvent", e);
      });
      return { key, ...(ref ? { ref } : {}), via: "debugger" };
    },
    async upload(p: { ref: string; name: string; mime: string; data: string; path: string }) {
      const call = on(p.ref);
      const first = await call<{ files: string[] } | { viaDebugger: true } | { viaChooser: true }>("upload", {
        name: p.name,
        mime: p.mime,
        data: p.data,
      });
      if ("files" in first) return { ref: p.ref, via: "dom", files: first.files };
      if ("viaChooser" in first) return uploadThroughChooser(call, p);
      const token = deps.newToken();
      await call("mark", { token });
      let done: { files: string[] } | undefined;
      try {
        await deps.debug(async (send) => {
          await send("DOM.getDocument", { depth: -1, pierce: true });
          const search = (await send("DOM.performSearch", { query: markSelector(token) })) as { searchId: string; resultCount: number };
          try {
            if (search.resultCount < 1) throw new Error("file input not found through the debugger");
            const hits = (await send("DOM.getSearchResults", { searchId: search.searchId, fromIndex: 0, toIndex: 1 })) as { nodeIds: number[] };
            await send("DOM.setFileInputFiles", { files: [p.path], nodeId: hits.nodeIds[0] });
          } finally {
            await send("DOM.discardSearchResults", { searchId: search.searchId }).catch(() => undefined);
          }
        });
      } finally {
        // best effort: the attribute must not outlive the upload
        done = await call<{ files: string[] }>("unmark").catch(() => undefined);
      }
      if (done?.files[0] !== p.name) throw new Error("upload did not stick: the input has no file after both methods");
      return { ref: p.ref, via: "debugger", files: done.files };
    },
  };
}

const NAMED_KEYS: Record<string, { code: string; vk: number; text?: string }> = {
  Enter: { code: "Enter", vk: 13, text: "\r" },
  Tab: { code: "Tab", vk: 9 },
  Escape: { code: "Escape", vk: 27 },
  Backspace: { code: "Backspace", vk: 8 },
  Delete: { code: "Delete", vk: 46 },
  Space: { code: "Space", vk: 32, text: " " },
  ArrowUp: { code: "ArrowUp", vk: 38 },
  ArrowDown: { code: "ArrowDown", vk: 40 },
  ArrowLeft: { code: "ArrowLeft", vk: 37 },
  ArrowRight: { code: "ArrowRight", vk: 39 },
  Home: { code: "Home", vk: 36 },
  End: { code: "End", vk: 35 },
  PageUp: { code: "PageUp", vk: 33 },
  PageDown: { code: "PageDown", vk: 34 },
};

/** CDP key events for a named key or one printable character; modifiers are not supported. */
export function keyEvents(key: string): object[] {
  const named = NAMED_KEYS[key];
  if (!named && [...key].length !== 1) {
    throw new Error(`unsupported key "${key}": use one character or one of ${Object.keys(NAMED_KEYS).join(", ")}`);
  }
  const k = key === "Space" ? " " : key;
  const text = named ? named.text : key;
  const down = {
    type: text ? "keyDown" : "rawKeyDown",
    key: k,
    ...(named ? { code: named.code, windowsVirtualKeyCode: named.vk } : {}),
    ...(text ? { text } : {}),
  };
  return [down, { type: "keyUp", key: k, ...(named ? { code: named.code, windowsVirtualKeyCode: named.vk } : {}) }];
}

/** Content-side description of a key for synthetic DOM events; same key set as `keyEvents`. */
function toKeyArgs(key: string): KeyArgs {
  const named = NAMED_KEYS[key];
  if (named) return { key: key === "Space" ? " " : key, code: named.code, vk: named.vk, printable: named.text !== undefined };
  const c = key.toUpperCase();
  const code = /^[a-z]$/i.test(key) ? `Key${c}` : /^\d$/.test(key) ? `Digit${key}` : "";
  return { key, code, vk: c.charCodeAt(0), printable: true };
}

async function sendKey(send: Send, key: string): Promise<void> {
  for (const e of keyEvents(key)) await send("Input.dispatchKeyEvent", e);
}

const CTRL = 2;
const META = 4;

/** Select-all as a trusted shortcut; `commands` makes macOS editing act on it. */
async function selectAll(send: Send): Promise<void> {
  const mac = /mac|darwin/i.test(globalThis.navigator?.platform ?? "");
  const e = { key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: mac ? META : CTRL, ...(mac ? { commands: ["selectAll"] } : {}) };
  await send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...e });
  await send("Input.dispatchKeyEvent", { type: "keyUp", ...e });
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Polls `probe` until it returns a value, or undefined once `ms` have passed; the probe runs at least once. */
async function pollFor<T>(probe: () => Promise<T | undefined>, ms: number, intervalMs: number): Promise<T | undefined> {
  for (const end = Date.now() + ms; ; await sleep(intervalMs)) {
    const v = await probe();
    if (v !== undefined) return v;
    if (Date.now() >= end) return undefined;
  }
}

/** A left click with a real mouse event at viewport coordinates. */
async function trustedClick(send: Send, at: Point): Promise<void> {
  const p = { x: at.x, y: at.y, button: "left", clickCount: 1 };
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: at.x, y: at.y });
  await send("Input.dispatchMouseEvent", { type: "mousePressed", ...p });
  await send("Input.dispatchMouseEvent", { type: "mouseReleased", ...p });
}

/** Center of the element of `call`, or of `cell`; undefined in a subframe (the coordinates would lack the frame offset) and when the element is covered or gone. */
function centerOf(call: ContentCall, ref: string, cell?: string): Promise<Point | undefined> {
  if (parseRef(ref).frameId !== 0) return Promise.resolve(undefined);
  return call<Point>("optionCenter", cell ? { ref: cell } : {}).catch((e: unknown) => {
    if (e instanceof Error && (e.message === NOT_CLICKABLE || e.message === STALE_REF)) return undefined;
    throw e;
  });
}

/** Adds `notes` to the result's note. */
function noted<T extends object>(r: T, notes: string[]): T {
  return notes.length ? { ...r, note: [(r as { note?: string }).note, ...notes].filter(Boolean).join("; ") } : r;
}

/** Polls `check` until it returns true; a throw from `check` aborts at once. */
export async function pollUntil(
  check: () => Promise<boolean>,
  what: string,
  timeoutMs: number,
  intervalMs = 250,
): Promise<{ waitedMs: number }> {
  const start = Date.now();
  for (;;) {
    if (await check()) return { waitedMs: Date.now() - start };
    if (Date.now() - start + intervalMs > timeoutMs) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await sleep(intervalMs);
  }
}

/** The chrome.scripting part that runPinned needs. */
export interface ScriptingApi {
  executeScript(inj: {
    target: object;
    func: (c: string, a: unknown, u: string | null) => unknown;
    args: [string, unknown, string | null];
  }): Promise<{ result?: unknown }[]>;
}

/**
 * Runs one content command in the document (or url-pinned frame) a ref came from and returns the content result.
 * Chrome's error text may carry the page URL, so only the two fixed messages are thrown.
 */
export async function runPinned(
  scripting: ScriptingApi,
  ensureContent: (target: object) => Promise<void>,
  tabId: number,
  frameId: number,
  documentId: string,
  cmd: string,
  args: unknown,
): Promise<unknown> {
  const { target, expectUrl } = pinnedTarget(tabId, frameId, documentId);
  try {
    await ensureContent(target);
    const res = await scripting.executeScript({
      target,
      // expectUrl pins a frame when documentIds are missing: a different url means a replaced document
      func: (c, a, u) => (u !== null && location.href !== u ? { stale: true } : (globalThis.__tabhand?.run(c, a) ?? null)),
      args: [cmd, args, expectUrl],
    });
    if (!res[0]) throw new Error("no result");
    if (expectUrl !== null && (res[0].result as { stale?: boolean } | null)?.stale === true) throw new Error(STALE_DOCUMENT);
    return res[0].result;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (/Cannot access|cannot be scripted|chrome-extension:|chrome:\/\//.test(msg)) throw new Error(NO_PAGE_ACCESS);
    throw new Error(STALE_DOCUMENT);
  }
}
