import { hasSize, isPassword, isVisible, labelFor, refFor, resolveRef, roleOf, visibleLabel } from "./dom.js";
import type { RefState } from "./dom.js";
import { inCalendar } from "./calendar.js";

/** Expected failures come back as `{ error }` so they survive executeScript's result marshalling. */
export interface Failure {
  error: string;
}
export const NOT_NATIVE = "element is not a native select; click it and click the option instead";
export const STALE_REF = "stale ref: the element is gone, take a new snapshot";
export const RERENDERED = "element re-rendered";
const fail = (error: string): Failure => ({ error });
export const isFailure = (x: unknown): x is Failure => typeof x === "object" && x !== null && "error" in x;

const norm = (s: string): string => s.replace(/\s+/g, " ").trim();
/** Rich editors split lines into blocks, so contenteditable is compared without whitespace. */
const sameText = (a: string, b: string): boolean => a.replace(/\s+/g, "") === b.replace(/\s+/g, "");

const NUMERIC = /^-?\d*\.?\d+$/;

/**
 * Formatted numbers match their plain form (`$1,234.50` equals `1234.5`). Only formatting characters are stripped, so
 * `Invoice 2024` never equals `2024`; ids with a leading zero or over 15 digits are compared as strings, not as lossy numbers.
 */
function matchesValue(actual: string, expected: string, exact: boolean): boolean {
  if (exact) return true;
  const clean = (s: string): string => s.replace(/[$€£¥₹,%\s]/g, "");
  const a = clean(actual);
  const e = clean(expected);
  if (!NUMERIC.test(a) || !NUMERIC.test(e)) return false;
  const risky = (s: string): boolean => /^-?0\d/.test(s) || s.replace(/\D/g, "").length > 15;
  return risky(a) || risky(e) ? a === e : Number(a) === Number(e);
}

interface Identity {
  tag: string;
  id: string;
  name: string;
  type: string;
  role: string;
  label: string;
}

const identify = (el: Element): Identity => ({
  tag: el.localName,
  id: el.getAttribute("id") ?? "",
  name: el.getAttribute("name") ?? "",
  type: el.getAttribute("type") ?? "",
  role: roleOf(el),
  label: labelFor(el),
});

const CONTROLS = "input, select, textarea, [role], [contenteditable]";
const only = (els: Element[]): Element | null => (els.length === 1 ? els[0]! : null);

/** The replacement of a re-rendered control, by id, else name + type, else role + label; ambiguous matches count as not found. */
function relocate(doc: Document, k: Identity): Element | null {
  const all = Array.from(doc.querySelectorAll(CONTROLS));
  if (k.id) {
    const byId = doc.getElementById(k.id);
    if (byId) return byId;
  }
  if (k.name) {
    const hit = only(all.filter((c) => c.localName === k.tag && c.getAttribute("name") === k.name && (c.getAttribute("type") ?? "") === k.type));
    if (hit) return hit;
  }
  return k.role && k.label ? only(all.filter((c) => roleOf(c) === k.role && labelFor(c) === k.label)) : null;
}

/** Lets the page re-render after a synthetic write (one frame, then a macrotask) before anything is read back. */
async function waitForRender(): Promise<void> {
  // a hidden tab never paints, so the frame wait is capped
  await new Promise<void>((r) => {
    if (typeof requestAnimationFrame !== "function") setTimeout(r, 16);
    else {
      requestAnimationFrame(() => r());
      setTimeout(r, 100);
    }
  });
  await new Promise<void>((r) => setTimeout(r, 50));
}

/** The live element for `ref` after the page had a chance to re-render; re-points the ref when the original was replaced. */
async function settledTarget(state: RefState, ref: string, el: Element, key: Identity): Promise<Element | null> {
  await waitForRender();
  if (el.isConnected) return el;
  const found = relocate(el.ownerDocument, key);
  if (found) {
    state.byEl.set(found, ref);
    state.byRef.set(ref, new WeakRef(found));
  }
  return found;
}

function target(state: RefState, ref: string): Element | Failure {
  const el = resolveRef(state, ref);
  return el?.isConnected ? el : fail(STALE_REF);
}

const isEditable = (el: Element): boolean => ["", "true", "plaintext-only"].includes(el.getAttribute("contenteditable") ?? "no");
const NOT_TEXT = new Set(["checkbox", "radio", "file", "button", "submit", "reset", "image", "hidden"]);
const isTextControl = (el: Element): el is HTMLInputElement | HTMLTextAreaElement =>
  el.localName === "textarea" || (el.localName === "input" && !NOT_TEXT.has((el as HTMLInputElement).type));

const textOf = (el: Element): string => (isTextControl(el) ? el.value : (el.textContent ?? ""));

function fire(el: Element, types: string[]): void {
  for (const type of types) el.dispatchEvent(new Event(type, { bubbles: true }));
}

function selectContents(el: Element): void {
  (el as HTMLElement).focus();
  if (isTextControl(el)) {
    el.select();
    return;
  }
  const sel = el.ownerDocument.defaultView?.getSelection();
  if (!sel) return;
  const range = el.ownerDocument.createRange();
  range.selectNodeContents(el);
  sel.removeAllRanges();
  sel.addRange(range);
}

/** Shared by fill and focus so no typing path skips the password, disabled and (when `readOnly`) read-only checks. */
function refuseUnwritable(state: RefState, el: Element, readOnly = true): Failure | undefined {
  if (isPassword(state, el)) return fail("refusing to fill a password field");
  if ((el as HTMLInputElement).disabled || (readOnly && (el as HTMLInputElement).readOnly)) return fail("field is disabled or read-only");
  return undefined;
}

function caretToEnd(el: Element): void {
  (el as HTMLElement).focus();
  if (isTextControl(el)) {
    // some input types (email, number) have no selection API and throw
    try {
      el.setSelectionRange(el.value.length, el.value.length);
    } catch {
      /* caret placement is best effort */
    }
    return;
  }
  const sel = el.ownerDocument.defaultView?.getSelection();
  if (!sel) return;
  const range = el.ownerDocument.createRange();
  range.selectNodeContents(el);
  range.collapse(false);
  sel.removeAllRanges();
  sel.addRange(range);
}

export interface FillResult {
  stuck: boolean;
  actual: string;
  /** Set instead of a verdict when the control was replaced and could not be found again. */
  note?: string;
}

/** The synthetic write shared by fillEl and fillElSync; returns the element and its identity for the read-back. */
function writeValue(state: RefState, a: { ref: string; value: string }): { el: Element; key: Identity } | Failure {
  const el = target(state, a.ref);
  if (isFailure(el)) return el;
  const refused = refuseUnwritable(state, el);
  if (refused) return refused;
  const key = identify(el);
  if (isTextControl(el)) {
    el.focus();
    // the prototype setter bypasses the value tracker React installs on the instance
    const proto = el.localName === "textarea" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, a.value);
    fire(el, ["input", "change"]);
    el.blur();
  } else if (isEditable(el)) {
    selectContents(el);
    // execCommand goes through the editor's own beforeinput handling; textContent is the plain fallback
    if (!document.execCommand?.("insertText", false, a.value)) {
      el.textContent = a.value;
      fire(el, ["input"]);
    }
    fire(el, ["change"]);
    (el as HTMLElement).blur();
  } else {
    return fail(`element is not a text field; use click, select or check`);
  }
  return { el, key };
}

/** Sets the value the way a typing user would be seen by a framework, then reports whether it stuck. */
export async function fillEl(state: RefState, a: { ref: string; value: string }): Promise<FillResult | Failure> {
  const w = writeValue(state, a);
  if (isFailure(w)) return w;
  if (!(await settledTarget(state, a.ref, w.el, w.key))) return { stuck: false, actual: "", note: RERENDERED };
  return readBack(state, { ref: a.ref, value: a.value });
}

/** fillEl without the render wait, for hosts that need a synchronous answer; reads back at once, so `stuck: false` may only mean "not yet". */
export function fillElSync(state: RefState, a: { ref: string; value: string }): FillResult | Failure {
  const w = writeValue(state, a);
  if (isFailure(w)) return w;
  if (!w.el.isConnected) return { stuck: false, actual: "", note: RERENDERED };
  return readBack(state, { ref: a.ref, value: a.value });
}

/** Focuses an element, refusing password and disabled fields. Read-only is refused only with `select` (the fill path), since key presses on read-only comboboxes are legitimate. `select` selects the content so a debugger Input.insertText replaces it; otherwise the caret goes to the end so a key appends. */
export function focusEl(state: RefState, a: { ref: string; select?: boolean }): { focused: true } | Failure {
  const el = target(state, a.ref);
  if (isFailure(el)) return el;
  const refused = refuseUnwritable(state, el, !!a.select);
  if (refused) return refused;
  if (a.select) selectContents(el);
  else caretToEnd(el);
  return { focused: true };
}

export function readBack(state: RefState, a: { ref: string; value: string; blur?: boolean }): FillResult | Failure {
  const el = target(state, a.ref);
  if (isFailure(el)) return el;
  if (a.blur) (el as HTMLElement).blur();
  const actual = textOf(el);
  const exact = isTextControl(el) ? actual.replace(/\r\n/g, "\n") === a.value.replace(/\r\n/g, "\n") : sameText(actual, a.value);
  const stuck = matchesValue(actual, a.value, exact);
  return { stuck, actual };
}

export interface DateInfo {
  /** A native date or month input, which takes an ISO value. */
  native: boolean;
  type: string;
  readOnly: boolean;
  disabled: boolean;
  value: string;
  placeholder: string;
}

export function dateInfo(state: RefState, a: { ref: string }): DateInfo | Failure {
  const el = target(state, a.ref);
  if (isFailure(el)) return el;
  if (isPassword(state, el)) return fail("refusing to fill a password field");
  if (!(el instanceof HTMLInputElement)) return fail("element is not a date field");
  const input = el;
  return {
    native: input.type === "date" || input.type === "month",
    type: input.type,
    readOnly: input.readOnly,
    disabled: input.disabled,
    value: input.value,
    placeholder: input.getAttribute("placeholder") ?? input.getAttribute("aria-label") ?? "",
  };
}

/** Writes `value` with the native setter and input, change and blur events; `force` lifts the read-only flag for the write only. Returns what the field shows after. */
export async function dateSet(state: RefState, a: { ref: string; value: string; force?: boolean }): Promise<{ actual: string } | Failure> {
  const el = target(state, a.ref);
  if (isFailure(el)) return el;
  if (!(el instanceof HTMLInputElement) || isPassword(state, el)) return fail("element is not a date field");
  if (el.disabled) return fail("field is disabled");
  if (el.readOnly && !a.force) return fail("field is read-only");
  const was = el.readOnly;
  el.readOnly = false;
  el.focus();
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, a.value);
  fire(el, ["input", "change"]);
  el.blur();
  el.readOnly = was;
  await waitForRender();
  return { actual: el.value };
}

/** Is the focused element the field of `ref` or inside an open calendar? Trusted Enter goes only there. */
export function isFocusInFieldOrCalendar(state: RefState, a: { ref: string }): { ok: boolean } | Failure {
  const el = target(state, a.ref);
  if (isFailure(el)) return el;
  const active = el.ownerDocument.activeElement;
  return { ok: !!active && (active === el || inCalendar(active)) };
}

export interface KeyArgs {
  key: string;
  code: string;
  vk: number;
  /** Fires `keypress` after `keydown` (printable keys and Enter). */
  printable: boolean;
}

/** The focused element, through open shadow roots. */
function deepActive(): Element | null {
  let el = document.activeElement;
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
  return el;
}

/**
 * Dispatches keydown, keypress (printable keys and Enter) and keyup on the focused element as untrusted events: they reach pages in background tabs, where debugger keys do not.
 * `effect` is true when the page visibly reacted: a handler cancelled the key, the DOM changed, the focus moved or the field value changed.
 */
export function dispatchSyntheticKey(a: KeyArgs): { effect: boolean } {
  const el = deepActive() ?? document.body;
  if (!el) return { effect: false };
  // records are read synchronously: a microtask checkpoint would deliver them to the (empty) callback first
  const watch = new MutationObserver(() => undefined);
  watch.observe(document, { subtree: true, attributes: true, childList: true, characterData: true });
  const was = (el as HTMLInputElement).value;
  const init = { key: a.key, code: a.code, keyCode: a.vk, which: a.vk, bubbles: true, cancelable: true, composed: true };
  const send = (type: string): boolean => {
    const e = new KeyboardEvent(type, init);
    for (const p of ["keyCode", "which"] as const) if (e[p] !== a.vk) Object.defineProperty(e, p, { get: () => a.vk });
    return el.dispatchEvent(e);
  };
  const free = send("keydown");
  if (free && a.printable) send("keypress");
  send("keyup");
  const effect = !free || watch.takeRecords().length > 0 || deepActive() !== el || (el as HTMLInputElement).value !== was;
  watch.disconnect();
  return { effect };
}

const GUARD_MAX_MS = 10_000;

let guard: { count: number; live: boolean; stop: (e: Event) => void; release: () => void } | undefined;

/**
 * `on` blocks every form submit of the window (capture phase) until `off`, which answers how many were blocked. Wrap trusted keys in it: Enter in a field can submit the form.
 * The block lifts by itself after 10 s and on pagehide, so a lost `off` never leaves the page unable to submit; `off` still reports what was blocked.
 */
export function blockSubmits(a: { on: boolean }): { blocked: number } {
  if (a.on) {
    if (guard?.live) return { blocked: 0 };
    const g: NonNullable<typeof guard> = {
      count: 0,
      live: true,
      stop: (e: Event) => {
        e.preventDefault();
        e.stopImmediatePropagation();
        g.count++;
      },
      release: () => {
        if (!g.live) return;
        g.live = false;
        window.removeEventListener("submit", g.stop, true);
        window.removeEventListener("pagehide", g.release);
        clearTimeout(timer);
      },
    };
    const timer = setTimeout(g.release, GUARD_MAX_MS);
    window.addEventListener("submit", g.stop, true);
    window.addEventListener("pagehide", g.release);
    guard = g;
    return { blocked: 0 };
  }
  if (!guard) return { blocked: 0 };
  guard.release();
  const blocked = guard.count;
  guard = undefined;
  return { blocked };
}

let watch: { obs: MutationObserver; seen: number; active: Element | null; value: string | undefined } | undefined;

/** `on` starts counting page changes; `off` answers whether anything changed since: DOM mutations (also those that land after a delay), focus, or the focused field's value. */
export function watchPage(a: { on: boolean }): { changed: boolean } {
  if (a.on) {
    watch?.obs.disconnect();
    const w = { obs: new MutationObserver((r) => void (w.seen += r.length)), seen: 0, active: deepActive(), value: (deepActive() as HTMLInputElement | null)?.value };
    w.obs.observe(document, { subtree: true, attributes: true, childList: true, characterData: true });
    watch = w;
    return { changed: false };
  }
  if (!watch) return { changed: false };
  const w = watch;
  watch = undefined;
  w.seen += w.obs.takeRecords().length;
  w.obs.disconnect();
  const now = deepActive();
  return { changed: w.seen > 0 || now !== w.active || (now as HTMLInputElement | null)?.value !== w.value };
}

export function selectOption(state: RefState, a: { ref: string; option: string }): { value: string; text: string } | Failure {
  const el = target(state, a.ref);
  if (isFailure(el)) return el;
  if (!(el instanceof HTMLSelectElement)) return fail(NOT_NATIVE);
  if (el.disabled) return fail("select is disabled");
  const options = [...el.options];
  const want = norm(a.option).toLowerCase();
  const hit = options.find((o) => o.value === a.option) ?? options.find((o) => norm(o.text).toLowerCase() === want);
  if (!hit) {
    return fail(`no option "${a.option.slice(0, 100)}" matched; ${options.length} options`);
  }
  el.selectedIndex = hit.index;
  fire(el, ["input", "change"]);
  return { value: el.value, text: norm(hit.text) };
}

const OPTION_ROLES = "[role=option], [role=menuitem], [role=menuitemradio], [role=treeitem]";
const POPUP = "[role=listbox], [role=menu], [role=tree]";
const LEAFISH = "li, [role], div, span, button, a";
/** Never offered as a fallback option when there is no before-open snapshot to prove the element came with the popup. */
const ACTIONABLE = "a[href], button, input, [type=submit]";
export const NOT_CLICKABLE = "option is not visible or is covered by another element";

const textValue = (el: Element): string => norm(isTextControl(el) ? el.value : el.textContent);

/** Everything of `root` matching `sel`, plus `root` itself when it matches. */
const within = (root: Element, sel: string): Element[] => [...(root.matches(sel) ? [root] : []), ...root.querySelectorAll(sel)];

function linked(trigger: Element): Element[] {
  const ids = `${trigger.getAttribute("aria-controls") ?? ""} ${trigger.getAttribute("aria-owns") ?? ""}`.split(/\s+/).filter(Boolean);
  const root = trigger.getRootNode() as Document | ShadowRoot;
  return ids.map((id) => root.getElementById?.(id)).filter((e): e is HTMLElement => !!e);
}

/** Option-like elements: ARIA roles, plus li and data-value items of a popup list or of the trigger's controlled element. */
function ariaCandidates(trigger: Element, controlled: Element[]): Element[] {
  const doc = trigger.ownerDocument;
  const popups = [...doc.querySelectorAll(POPUP)].filter(isVisible);
  const items = [...popups, ...controlled].flatMap((p) => [...p.querySelectorAll("li, [data-value]")]);
  return [...new Set([...doc.querySelectorAll(OPTION_ROLES), ...items, ...controlled.flatMap((c) => within(c, OPTION_ROLES))])];
}

/** Innermost-text elements: no element child whose text differs from the element's own. */
function leafish(el: Element): boolean {
  const own = norm(el.textContent);
  return own !== "" && [...el.children].every((c) => norm(c.textContent) === "" || norm(c.textContent) === own);
}

const outside = (trigger: Element) => (el: Element): boolean => el !== trigger && !trigger.contains(el) && isVisible(el);

/** Drops elements that contain another match, so a wrapper and its label count once. */
const innermost = (hits: Element[]): Element[] => hits.filter((h) => !hits.some((o) => o !== h && h.contains(o)));

/** Exact normalized match first, then a unique prefix; never a substring. */
function matchText(els: Element[], want: string, exactOnly = false): { hits: Element[]; exact: boolean } {
  const text = els.map((e) => [e, norm(e.textContent).toLowerCase()] as const);
  const exact = innermost(text.filter(([, t]) => t === want).map(([e]) => e));
  if (exact.length || exactOnly) return { hits: exact, exact: true };
  return { hits: innermost(text.filter(([, t]) => t.startsWith(want)).map(([e]) => e)), exact: false };
}

function disambiguate(trigger: Element, controlled: Element[], hits: Element[]): Element | undefined {
  const scoped = hits.filter((h) => controlled.some((c) => c.contains(h)));
  if (scoped.length === 1) return scoped[0];
  return hits.find((h) => trigger.compareDocumentPosition(h) & Node.DOCUMENT_POSITION_FOLLOWING);
}

/** Elements shown before the trigger was opened; whatever is not in here came with the popup. */
const SNAPSHOT = `${LEAFISH}, input, textarea`;
const shownNow = (doc: Document): WeakSet<Element> => new WeakSet([...doc.querySelectorAll(SNAPSHOT)].filter(isVisible));

/** Fallback pool: elements that appeared with the popup; with no snapshot, anything that is not a link, button or input. */
function fallbackPool(trigger: Element, state: RefState): Element[] {
  const before = state.preOpen;
  const fresh = (e: Element): boolean => (before ? !before.has(e) : !e.matches(ACTIONABLE) && !isSubmitControl(e));
  return [...trigger.ownerDocument.querySelectorAll(LEAFISH)].filter((e) => outside(trigger)(e) && fresh(e) && leafish(e));
}

/** Visible exact-text elements other than the trigger and the option itself; a jump in this count means a chip was added. */
function shownCount(trigger: Element, option: Element | null, want: string): number {
  const hits = [...trigger.ownerDocument.querySelectorAll(LEAFISH)].filter(
    (e) => e !== option && !option?.contains(e) && !e.contains(trigger) && outside(trigger)(e) && leafish(e) && norm(e.textContent).toLowerCase() === want,
  );
  return innermost(hits).length;
}

/** A text input may be typed into only when it is the trigger, belongs to its controlled element or a popup, or appeared on open. */
function typeTarget(state: RefState, trigger: Element, controlled: Element[]): string | undefined {
  const active = trigger.ownerDocument.activeElement;
  if (!active || !isTextControl(active) || !isVisible(active)) return undefined;
  const ours =
    active === trigger || controlled.some((c) => c.contains(active)) || !!active.closest(POPUP) || (!!state.preOpen && !state.preOpen.has(active));
  return ours ? refFor(state, active) : undefined;
}

export type FindResult = { ref: string; shown: number } | { found: false; count: number; popup: boolean; searchable?: string } | Failure;

/** Finds the option of an open dropdown by text; reports a focused text input when the options may appear only after typing. */
export function findOption(state: RefState, a: { ref: string; option: string }): FindResult {
  const trigger = target(state, a.ref);
  if (isFailure(trigger)) return trigger;
  const want = norm(a.option).toLowerCase();
  if (!want) return fail("option text is empty");
  const controlled = linked(trigger);
  const aria = ariaCandidates(trigger, controlled).filter(outside(trigger));
  let found = matchText(aria, want);
  let pool = aria;
  let fallback = false;
  if (!found.hits.length) {
    fallback = true;
    pool = fallbackPool(trigger, state);
    // exact only: a prefix match over page text could click something unrelated
    found = matchText(pool, want, true);
  }
  const hit = (el: Element): FindResult => ({ ref: refFor(state, el), shown: shownCount(trigger, el, want) });
  if (found.hits.length === 1) return hit(found.hits[0]!);
  if (found.hits.length > 1) {
    const pick = found.exact && !fallback ? disambiguate(trigger, controlled, found.hits) : undefined;
    return pick ? hit(pick) : fail(`ambiguous: ${found.hits.length} options match`);
  }
  const searchable = typeTarget(state, trigger, controlled);
  const popup = [...trigger.ownerDocument.querySelectorAll(POPUP)].some(isVisible);
  return { found: false, count: pool.length, popup, ...(searchable ? { searchable } : {}) };
}

const HIGHLIGHT_CLASS = /highlight|marked|focus|\bactive\b/i;

const ariaIds = (e: Element): string[] => [e.getAttribute("aria-controls"), e.getAttribute("aria-owns")].flatMap((v) => (v ? v.split(/\s+/) : []));

/** Where the keyboard cursor of a listbox option stands: `live` while shown, `selected` once chosen (multi-select counts as chosen, never driven by keys), `highlighted` when it is the active descendant or carries a highlight class. `owner` is the element to send keys to: only one tied to the option's popup (its search input, an input inside it, the element linked by aria-controls or aria-owns, the wrapping combobox), never an unrelated focused field. */
export function optionState(state: RefState, a: { ref: string }): { live: boolean; selected: boolean; highlighted: boolean; owner?: string } {
  const opt = resolveRef(state, a.ref);
  if (!opt?.isConnected || !isVisible(opt)) return { live: false, selected: false, highlighted: false };
  const doc = opt.ownerDocument;
  const popup = opt.closest(POPUP);
  const linkedTo = popup?.id ? [...doc.querySelectorAll("[aria-controls], [aria-owns]")].filter((e) => ariaIds(e).includes(popup.id)) : [];
  const wrapper = popup?.closest("[role=combobox]") ?? undefined;
  const inside = popup ? [...popup.querySelectorAll("input, textarea")].filter((e) => isTextControl(e) && isVisible(e)) : [];
  const active = doc.activeElement;
  const tied = !!active && (linkedTo.includes(active) || active === wrapper || !!popup?.contains(active));
  const owner = tied ? active : (linkedTo.find(isTextControl) ?? inside[0] ?? linkedTo[0] ?? wrapper);
  const highlighted = [owner, ...linkedTo].some((e) => !!opt.id && e?.getAttribute("aria-activedescendant") === opt.id) || HIGHLIGHT_CLASS.test(opt.getAttribute("class") ?? "");
  const selected = opt.getAttribute("aria-selected") === "true" || opt.getAttribute("aria-checked") === "true" || !!opt.closest("[aria-multiselectable=true]");
  return { live: true, selected, highlighted, ...(owner ? { owner: refFor(state, owner) } : {}) };
}

const POINTER_TYPES = ["pointerdown", "mousedown", "pointerup", "mouseup", "click"];

/** Many dropdown libraries open or pick on pointerdown or mousedown, which a bare el.click() never fires. */
function pointerSequence(el: Element): void {
  const r = el.getBoundingClientRect();
  const init = { bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0 };
  for (const type of POINTER_TYPES) {
    const Ctor = type.startsWith("pointer") && typeof PointerEvent === "function" ? PointerEvent : MouseEvent;
    el.dispatchEvent(new Ctor(type, init));
  }
}

const isExpanded = (el: Element): boolean => el.getAttribute("aria-expanded") === "true";

/** Clicks with the full pointer sequence. With `open`, an expanded trigger is left alone; otherwise the page is snapshotted, the trigger focused and clicked. `before` is the trigger's text. */
export function pointerClick(state: RefState, a: { ref: string; open?: boolean }): { clicked: boolean; before: string } | Failure {
  const el = target(state, a.ref);
  if (isFailure(el)) return el;
  if ((el as HTMLButtonElement).disabled || el.getAttribute("aria-disabled") === "true") return fail("element is disabled");
  const before = textValue(el);
  if (a.open) {
    state.preOpen = isExpanded(el) ? undefined : shownNow(el.ownerDocument);
    if (isExpanded(el)) return { clicked: false, before };
  }
  (el as HTMLElement).scrollIntoView?.({ block: "center" });
  if (a.open) (el as HTMLElement).focus();
  pointerSequence(el);
  return { clicked: true, before };
}

/** Scrolls the option into view and returns its center for a trusted click; fails when it is hidden or something covers that point. */
export function optionCenter(state: RefState, a: { ref: string }): { x: number; y: number } | Failure {
  const el = target(state, a.ref);
  if (isFailure(el)) return el;
  (el as HTMLElement).scrollIntoView?.({ block: "center" });
  const r = el.getBoundingClientRect();
  if (!isVisible(el) || !(r.width > 0 || r.height > 0)) return fail(NOT_CLICKABLE);
  const x = r.left + r.width / 2;
  const y = r.top + r.height / 2;
  const top = el.ownerDocument.elementFromPoint?.(x, y);
  return top && el.contains(top) ? { x, y } : fail(NOT_CLICKABLE);
}

export interface ChoiceArgs {
  ref: string;
  option: string;
  before?: string;
  /** Ref of the clicked option. */
  optionRef?: string;
  /** The option text was typed into the trigger itself, so its value proves nothing by itself. */
  typedInto?: boolean;
  /** Count from findOption of visible elements already showing the option text. */
  shown?: number;
}

/** `verified`: the choice is visible on the page. `noEffect`: the click demonstrably did nothing, so a second click is safe. */
export function readChoice(state: RefState, a: ChoiceArgs): { verified: boolean; noEffect: boolean } | Failure {
  const el = target(state, a.ref);
  if (isFailure(el)) return el;
  const opt = a.optionRef ? resolveRef(state, a.optionRef) : null;
  const optShown = !!opt?.isConnected && isVisible(opt);
  const want = norm(a.option).toLowerCase();
  const is = (t: string): boolean => norm(t).toLowerCase() === want;
  const now = textValue(el);
  // a second click on a toggle-style option (multi-select, checkbox row) or after a chip appeared would undo the pick
  const toggles = !!opt && (!!opt.closest("[aria-multiselectable=true]") || opt.hasAttribute("aria-checked") || !!opt.querySelector("input[type=checkbox]"));
  const noEffect =
    optShown && !toggles && now === norm(a.before ?? "") && el.getAttribute("aria-expanded") !== "false" && shownCount(el, opt, want) <= (a.shown ?? 0);
  const done = (verified: boolean) => ({ verified, noEffect: !verified && noEffect });
  const active = el.getAttribute("aria-activedescendant");
  const activeEl = active ? (el.getRootNode() as Document | ShadowRoot).getElementById?.(active) : null;
  if (activeEl && is(activeEl.textContent ?? "")) return done(true);
  const scopes = [...linked(el), ...(opt ? [opt.closest(POPUP) ?? opt] : [])];
  const selected = [...el.ownerDocument.querySelectorAll("[aria-selected=true]")].filter((o) => scopes.some((c) => c.contains(o)));
  if (selected.some((o) => is(o.textContent ?? ""))) return done(true);
  if (a.typedInto) {
    // positive evidence only: label written and popup closed, or a new element showing the option (a chip)
    if (is(now) && a.optionRef !== undefined && !optShown) return done(true);
    return done(shownCount(el, opt, want) > (a.shown ?? 0));
  }
  if (is(now)) return done(true);
  if (isExpanded(el) || a.before === undefined || now === norm(a.before)) return done(false);
  // a trigger may show only a part of the option ("+91" for "India (+91)"): the bracketed part or the text before it, new since the pick
  const was = norm(a.before).toLowerCase();
  const parts = [/\(([^)]+)\)/.exec(want)?.[1], want.replace(/\s*\(.*$/, "")].map((p) => norm(p ?? "").toLowerCase()).filter((p) => p.length > 1 && p !== want);
  return done(now.toLowerCase().includes(want) || parts.some((p) => now.toLowerCase().includes(p) && !was.includes(p)));
}

const isChecked = (el: Element): boolean =>
  el instanceof HTMLInputElement ? el.checked : el.getAttribute("aria-checked") === "true" || el.getAttribute("aria-pressed") === "true";

function applyChecked(state: RefState, a: { ref: string; on: boolean }): { el: Element; key: Identity } | Failure {
  const el = target(state, a.ref);
  if (isFailure(el)) return el;
  const role = roleOf(el);
  const nativeType = el instanceof HTMLInputElement ? el.type : "";
  const native = nativeType === "checkbox" || nativeType === "radio";
  if (!native && !["checkbox", "switch", "radio"].includes(role)) return fail(`element is not a checkbox, radio or switch`);
  if ((el as HTMLInputElement).disabled) return fail("control is disabled");
  const key = identify(el);
  if (isChecked(el) !== a.on) {
    if (!a.on && (role === "radio" || nativeType === "radio")) return fail("a radio button cannot be unchecked; check another one in its group");
    // a hidden input is toggled through its visible label, as a user would
    (((!hasSize(el) && visibleLabel(el)) || el) as HTMLElement).click();
  }
  return { el, key };
}

export async function setChecked(state: RefState, a: { ref: string; on: boolean }): Promise<{ checked: boolean } | { verified: false; note: string } | Failure> {
  const f = applyChecked(state, a);
  if (isFailure(f)) return f;
  const live = await settledTarget(state, a.ref, f.el, f.key);
  if (!live) return { verified: false, note: RERENDERED };
  const checked = isChecked(live);
  return checked === a.on ? { checked } : fail(`state did not change: still ${checked ? "checked" : "unchecked"}`);
}

/** setChecked without the render wait; a state that differs at once is reported unverified, not failed, since the page may still be updating. */
export function setCheckedSync(state: RefState, a: { ref: string; on: boolean }): { checked: boolean } | { verified: false; note: string } | Failure {
  const f = applyChecked(state, a);
  if (isFailure(f)) return f;
  if (!f.el.isConnected) return { verified: false, note: RERENDERED };
  const checked = isChecked(f.el);
  return checked === a.on ? { checked } : { verified: false, note: "state not confirmed yet" };
}

/** Submit controls: input submit/image, or a button whose type resolves to submit (explicit, or the default inside a form). */
export function isSubmitControl(el: Element): boolean {
  if (el instanceof HTMLInputElement) return el.type === "submit" || el.type === "image";
  if (el instanceof HTMLButtonElement) return el.type === "submit" && (el.getAttribute("type")?.toLowerCase() === "submit" || el.form !== null);
  return false;
}

export function clickEl(state: RefState, a: { ref: string }): { clicked: true; isSubmit: boolean; option?: true } | Failure {
  const el = target(state, a.ref);
  if (isFailure(el)) return el;
  if ((el as HTMLButtonElement).disabled || el.getAttribute("aria-disabled") === "true") return fail("element is disabled");
  const isSubmit = isSubmitControl(el);
  (el as HTMLElement).scrollIntoView?.({ block: "center" });
  (el as HTMLElement).click();
  return { clicked: true, isSubmit, ...(el.getAttribute("role") === "option" && el.closest("[role=listbox]") ? { option: true as const } : {}) };
}

const isFileInput = (n: unknown): n is HTMLInputElement => n instanceof HTMLInputElement && n.type === "file";

/** How far up from an upload button to look for its hidden input. */
const TRIGGER_SCOPE_DEPTH = 3;

/**
 * Sites hide the real file input and show a styled "Upload" button or label, which is all
 * a snapshot lists. For such a trigger, resolves the input it drives: a label's control,
 * else the only file input inside the trigger or its nearest ancestors. A scope holding
 * two or more file inputs is ambiguous and resolves nothing. Form fields never redirect.
 */
export function triggerFileInput(el: Element): HTMLInputElement | null {
  if (el instanceof HTMLLabelElement) return isFileInput(el.control) ? el.control : null;
  const trigger = el instanceof HTMLButtonElement || el.getAttribute("role") === "button";
  if (!trigger) return null;
  let scope: Element | null = el;
  for (let depth = 0; scope && depth <= TRIGGER_SCOPE_DEPTH; depth++, scope = scope.parentElement) {
    const inputs = scope.querySelectorAll('input[type="file"]');
    if (inputs.length === 1) return inputs[0] as HTMLInputElement;
    if (inputs.length > 1) return null;
  }
  return null;
}

const NO_FILE_INPUT = "element is not a file input, and no single file input is tied to it";

function fileInput(state: RefState, ref: string): HTMLInputElement | Failure {
  const el = target(state, ref);
  if (isFailure(el)) return el;
  if (isFileInput(el)) return el;
  return triggerFileInput(el) ?? fail(NO_FILE_INPUT);
}

const isUploadTrigger = (el: Element): boolean =>
  el instanceof HTMLButtonElement || el instanceof HTMLLabelElement || el.getAttribute("role") === "button";

const fileNames = (el: HTMLInputElement): string[] => [...(el.files ?? [])].map((f) => f.name);

/**
 * Sets input.files through DataTransfer; `viaDebugger` tells the caller to use the CDP fallback.
 * `viaChooser` means the ref is an upload button whose input only exists once it is clicked
 * (LinkedIn Easy Apply): the caller must click it with the file chooser intercepted.
 */
export function uploadEl(
  state: RefState,
  a: { ref: string; name: string; mime: string; data: string },
): { files: string[] } | { viaDebugger: true } | { viaChooser: true } | Failure {
  const trigger = target(state, a.ref);
  if (isFailure(trigger)) return trigger;
  if (!isFileInput(trigger) && !triggerFileInput(trigger) && isUploadTrigger(trigger)) {
    if ((trigger as HTMLButtonElement).disabled || trigger.getAttribute("aria-disabled") === "true") return fail("element is disabled");
    return { viaChooser: true };
  }
  const el = fileInput(state, a.ref);
  if (isFailure(el)) return el;
  try {
    const bytes = Uint8Array.from(atob(a.data), (c) => c.charCodeAt(0));
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], a.name, { type: a.mime }));
    el.files = dt.files;
    fire(el, ["input", "change"]);
  } catch {
    return { viaDebugger: true };
  }
  const files = fileNames(el);
  return files.length === 1 && files[0] === a.name ? { files } : { viaDebugger: true };
}

const MARK = "data-tabhand-upload";
export const markSelector = (token: string): string => `[${MARK}="${token}"]`;

/** Tags the input so the debugger can find it by selector, since refs mean nothing to CDP. */
export function markEl(state: RefState, a: { ref: string; token: string }): { marked: true } | Failure {
  const el = fileInput(state, a.ref);
  if (isFailure(el)) return el;
  el.setAttribute(MARK, a.token);
  return { marked: true };
}

export function unmarkEl(state: RefState, a: { ref: string }): { files: string[] } | Failure {
  const el = fileInput(state, a.ref);
  if (isFailure(el)) return el;
  el.removeAttribute(MARK);
  return { files: fileNames(el) };
}

export function probe(a: { text?: string; selector?: string }): { found: boolean } | Failure {
  if (a.selector !== undefined) {
    try {
      return { found: document.querySelector(a.selector) !== null };
    } catch {
      return fail(`invalid selector: ${a.selector}`);
    }
  }
  const body = document.body;
  return { found: (body?.innerText ?? body?.textContent ?? "").includes(a.text ?? "") };
}
