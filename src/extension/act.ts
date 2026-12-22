import { NOT_CLICKABLE, STALE_REF, isFailure, markSelector } from "./content/act.js";
import type { FillResult, FindResult } from "./content/act.js";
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
  newToken(): string;
}

export function parseRef(ref: string): { frameId: number; local: string } {
  const m = /^f(\d+)(e\d+)$/.exec(ref);
  if (!m) throw new Error(`invalid ref: ${ref}`);
  return { frameId: Number(m[1]), local: m[2]! };
}

const FIND_TIMEOUT_MS = 3000;

type ContentCall = <T>(cmd: string, args?: object) => Promise<T>;

export function createActor(deps: ActDeps) {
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

  /** Open, find (typing into a search input when options only appear after typing), click, verify. */
  async function selectCustom(call: ContentCall, ref: string, option: string) {
    const { before } = await call<{ before: string }>("pointerClick", { open: true });
    const text = option.replace(/\s+/g, " ").trim();
    let typed = false;
    let typedInto = false;
    let optionRef = "";
    let shown = 0;
    await pollUntil(async () => {
      const r = await call<FindResult>("findOption", { option });
      if ("ref" in r) {
        optionRef = r.ref;
        shown = r.shown;
        return true;
      }
      if ("searchable" in r && r.searchable && !typed) {
        typed = true;
        typedInto = r.searchable === parseRef(ref).local;
        await call("focus", { ref: r.searchable, select: true });
        await deps.debug((send) => send("Input.insertText", { text }));
      }
      return false;
    }, "an option matching the requested text", FIND_TIMEOUT_MS);
    await call("pointerClick", { ref: optionRef });
    const check = () => call<{ verified: boolean; noEffect: boolean }>("readChoice", { option, before, optionRef, typedInto, shown });
    const first = await check();
    const result = (via: string, verified: boolean) => ({ ref, selected: verified, via, verified });
    if (first.verified) return result("dom", true);
    // ponytail: trusted click only in the top frame; subframes need frame offsets added to the coordinates (upgrade: sum frame rects via the content side)
    if (deps.hasDebugger === false || parseRef(ref).frameId !== 0 || !first.noEffect) return result("dom", false);
    const at = await call<{ x: number; y: number }>("optionCenter", { ref: optionRef }).catch((e: unknown) => {
      if (e instanceof Error && (e.message === NOT_CLICKABLE || e.message === STALE_REF)) return undefined;
      throw e;
    });
    if (!at) return result("dom", false);
    await deps.debug(async (send) => {
      const p = { x: at.x, y: at.y, button: "left", clickCount: 1 };
      await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: at.x, y: at.y });
      await send("Input.dispatchMouseEvent", { type: "mousePressed", ...p });
      await send("Input.dispatchMouseEvent", { type: "mouseReleased", ...p });
    });
    return result("debugger", (await check()).verified);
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
    const at = await call<{ x: number; y: number }>("optionCenter");
    await deps.debug(async (send, waitFor) => {
      if (!waitFor) throw new Error("debugger events are not available");
      await send("Page.enable");
      await send("Page.setInterceptFileChooserDialog", { enabled: true });
      try {
        const opened = waitFor("Page.fileChooserOpened") as Promise<{ backendNodeId?: number }>;
        opened.catch(() => undefined);
        const m = { x: at.x, y: at.y, button: "left", clickCount: 1 };
        await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: at.x, y: at.y });
        await send("Input.dispatchMouseEvent", { type: "mousePressed", ...m });
        await send("Input.dispatchMouseEvent", { type: "mouseReleased", ...m });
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

  return {
    async fill(ref: string, value: string) {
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
    },
    async select(ref: string, option: string) {
      const call = on(ref);
      // option text is page data, so it stays out of results and errors
      const r = await call<{ notNative?: true }>("select", { option });
      if (!r.notNative) return { ref, selected: true };
      return selectCustom(call, ref, option);
    },
    async check(ref: string, checkedWanted: boolean) {
      return { ref, ...(await on(ref)<{ checked: boolean }>("check", { on: checkedWanted })) };
    },
    async click(ref: string) {
      return { ref, ...(await on(ref)<{ clicked: true; isSubmit: boolean }>("click")) };
    },
    async press(key: string, ref?: string) {
      const events = keyEvents(key);
      if (ref) await on(ref)("focus");
      await deps.debug(async (send) => {
        for (const e of events) await send("Input.dispatchKeyEvent", e);
      });
      return { key, ...(ref ? { ref } : {}) };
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
