import { createConnection } from "./connection.js";
import type { SocketCtor } from "./connection.js";
import { createActor, pollUntil, runPinned } from "./act.js";
import { captureTab } from "./capture.js";
import { withDebugger } from "./debugger.js";
import type { DebuggerApi } from "./debugger.js";
import { documentMap, documentsToInject, emptyHint, explainReadError, framesToInject, mergeFields, mergeFrames, mergeText, renderOutline } from "./frames.js";
import { computeCaps } from "./detect-browser.js";
import type { Field, OutlineNode } from "./content/dom.js";
import { waitForOpenedTab as waitForOpenedTabIn, waitComplete as waitCompleteIn } from "./tab-load.js";
import { observeTab } from "./observe.js";
import { addTabsToGroup, browserSessionId, groupFieldsFor, removeTabsFromGroup, styleGranted } from "./groups.js";
import type { GroupsApi } from "./groups.js";
import { BUILD_ID } from "../shared/build-id.js";
import { noDebugger } from "../shared/caps.js";
import { DEFAULT_READ_CHARS, NO_PAGE_ACCESS, OBSERVE_DEFAULT_MS, WAIT_DEFAULT_MS } from "../shared/constants.js";
import { methods } from "../shared/protocol.js";
import type { Method } from "../shared/protocol.js";

const ALARM = "tabhand-reconnect";
const CAPTURE_READY_TIMEOUT_MS = 3_000;
const HOST_ACCESS = { origins: ["<all_urls>"] };
/** Last frameId to documentId map per tab, used by act tools to reject refs from a replaced document. In memory only: a restarted worker has none, which counts as stale. */
const documentsByTab = new Map<number, Record<number, string>>();
chrome.tabs.onRemoved.addListener((tabId) => documentsByTab.delete(tabId));

/** Set from the first executeScript results: true when they carry a documentId. Until then caps assumes it from the browser. */
let documentIdsSeen: boolean | undefined;
const caps = () => computeCaps(navigator as never, chrome as never, documentIdsSeen);
/** Read live: `chrome.tabGroups` appears only once the optional permission is granted. */
const groupsApi = (): GroupsApi => chrome as unknown as GroupsApi;
const noteDocumentIds = (res: { documentId?: string }[]): void => {
  if (res.length) documentIdsSeen = res.some((r) => r.documentId);
};

function assertHttpUrl(url: string): void {
  let protocol: string;
  try {
    protocol = new URL(url).protocol;
  } catch {
    throw new Error("invalid URL");
  }
  if (protocol !== "http:" && protocol !== "https:") {
    throw new Error(`only http(s) URLs are allowed, got ${protocol}`);
  }
}

function toTabInfo(t: chrome.tabs.Tab) {
  return {
    id: t.id ?? -1,
    windowId: t.windowId,
    title: t.title ?? "",
    url: t.url || t.pendingUrl || "",
    active: t.active,
    discarded: t.discarded,
  };
}

const waitComplete = (tabId: number, start?: () => Promise<unknown>, timeoutMs?: number) =>
  waitCompleteIn(chrome.tabs, tabId, start, timeoutMs);
const waitForOpenedTab = (tabId: number, start?: () => Promise<unknown>) => waitForOpenedTabIn<chrome.tabs.Tab>(chrome.tabs, tabId, start);

async function getTab(tabId: number): Promise<chrome.tabs.Tab> {
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  if (!tab) throw new Error(`no such tab: ${tabId}`);
  return tab;
}

/** Reloads sleeping (discarded) tabs and waits out loading ones, then returns the fresh tab. */
async function readyTab(tabId: number): Promise<chrome.tabs.Tab> {
  const tab = await getTab(tabId);
  if (tab.discarded || (tab.status as string) === "unloaded") {
    await waitComplete(tabId, () => chrome.tabs.reload(tabId));
  } else if (tab.status !== "complete") {
    await waitComplete(tabId);
  }
  return getTab(tabId);
}

type ScriptTarget = { tabId: number; allFrames: true } | { tabId: number; documentIds: string[] } | { tabId: number; frameIds: number[] };

/** Injects content.js only into documents that lack it or hold another build; a settled page costs one cheap check. */
async function ensureContent(target: ScriptTarget): Promise<void> {
  const found = await chrome.scripting.executeScript({
    target,
    func: () => (Object.hasOwn(globalThis, "__tabhand") ? (globalThis.__tabhand?.build ?? null) : null),
  });
  noteDocumentIds(found);
  const seen = found.map((f) => ({ frameId: f.frameId, ...(f.documentId ? { documentId: f.documentId } : {}), result: f.result as string | null | undefined }));
  const documentIds = documentsToInject(seen, BUILD_ID);
  if (documentIds.length) await chrome.scripting.executeScript({ target: { tabId: target.tabId, documentIds }, files: ["content.js"] });
  // no documentIds in this browser: address the frames directly
  const frameIds = framesToInject(seen, BUILD_ID);
  if (frameIds.length) await chrome.scripting.executeScript({ target: { tabId: target.tabId, frameIds }, files: ["content.js"] });
}

async function readPage<T>(
  tabId: number,
  cmd: string,
  args: unknown,
): Promise<{
  url: string;
  frames: { frameId: number; result: T }[];
  documents: Record<number, string>;
  skippedFrames: number;
}> {
  if (!(await chrome.permissions.contains(HOST_ACCESS))) throw new Error(NO_PAGE_ACCESS);
  const tab = await readyTab(tabId);
  assertHttpUrl(tab.url ?? "");
  const target = { tabId, allFrames: true } as const;
  try {
    await ensureContent(target);
    const res = await chrome.scripting.executeScript({
      target,
      func: (c: string, a: unknown) => globalThis.__tabhand?.run(c, a) ?? null,
      args: [cmd, args],
    });
    const frames = mergeFrames(
      res.map((r) => ({ frameId: r.frameId, documentId: r.documentId, result: r.result as T | null })),
    );
    // subframes that cannot be injected are skipped; the top frame is required
    if (frames[0]?.frameId !== 0) throw new Error("the top frame returned no data");
    const documents = documentMap(frames);
    noteDocumentIds(res);
    documentsByTab.set(tabId, documents);
    // the top frame's location at read time, not the tab's possibly stale url
    const topUrl = (frames[0].result as { url?: unknown }).url;
    const url = typeof topUrl === "string" && topUrl ? topUrl : (tab.url ?? "");
    assertHttpUrl(url);
    return { url, frames, documents, skippedFrames: res.length - frames.length };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(explainReadError(tabId, msg, await chrome.permissions.contains(HOST_ACCESS)));
  }
}

/** Act tools on a tab: every content command is pinned to the document the ref came from. */
async function actor(tabId: number) {
  if (!(await chrome.permissions.contains(HOST_ACCESS))) throw new Error(NO_PAGE_ACCESS);
  const tab = await getTab(tabId);
  assertHttpUrl(tab.url ?? "");
  return createActor({
    documents: documentsByTab.get(tabId),
    exec: (frameId, documentId, cmd, args) =>
      runPinned(chrome.scripting as never, (t) => ensureContent(t as ScriptTarget), tabId, frameId, documentId, cmd, args),
    hasDebugger: caps().debugger,
    inBackground: async () => !(await getTab(tabId)).active,
    debug: (fn) => {
      const c = caps();
      if (!c.debugger) throw new Error(noDebugger(c.browser));
      return withDebugger(chrome.debugger as unknown as DebuggerApi, tabId, fn);
    },
    newToken: () => crypto.randomUUID(),
  });
}

/** True when any frame of the tab shows the text or matches the selector. Does not touch the ref map. */
async function probeTab(tabId: number, args: { text?: string; selector?: string }): Promise<boolean> {
  const target = { tabId, allFrames: true } as const;
  await ensureContent(target);
  const res = await chrome.scripting.executeScript({
    target,
    func: (c: string, a: unknown) => globalThis.__tabhand?.run(c, a) ?? null,
    args: ["probe", args],
  });
  let found = false;
  for (const r of res) {
    const v = r.result as { found?: boolean; error?: string } | null;
    if (v?.error) throw new Error(v.error);
    if (v?.found) found = true;
  }
  return found;
}

async function screenshot(tabId: number) {
  if (!(await chrome.permissions.contains(HOST_ACCESS))) throw new Error(NO_PAGE_ACCESS);
  const tab = await readyTab(tabId);
  assertHttpUrl(tab.url ?? "");
  const dataUrl = await captureTab(
    chrome.tabs,
    { id: tabId, windowId: tab.windowId, active: tab.active },
    () => waitComplete(tabId, undefined, CAPTURE_READY_TIMEOUT_MS),
  );
  const data = dataUrl.slice(dataUrl.indexOf(",") + 1);
  return { tabId, url: tab.url ?? "", data, mimeType: "image/jpeg" };
}

async function observe(p: { tabId: number; durationMs?: number; reload?: boolean; all?: boolean }) {
  const c = caps();
  if (!c.debugger) throw new Error(noDebugger(c.browser));
  if (!(await chrome.permissions.contains(HOST_ACCESS))) throw new Error(NO_PAGE_ACCESS);
  const tab = await getTab(p.tabId);
  assertHttpUrl(tab.url ?? "");
  const opts = { durationMs: p.durationMs ?? OBSERVE_DEFAULT_MS, reload: p.reload === true, all: p.all === true, url: tab.url ?? "" };
  return observeTab(chrome.debugger as unknown as DebuggerApi, p.tabId, opts);
}

async function handle(method: string, params: unknown): Promise<unknown> {
  if (!Object.hasOwn(methods, method)) throw new Error(`unknown method: ${method}`);
  const m = method as Method;
  switch (m) {
    case "tabs_list": {
      methods.tabs_list.params.parse(params);
      // TODO(P3): restrict to shared tabs
      const tabs = await chrome.tabs.query({});
      const cols = await groupFieldsFor(groupsApi(), tabs);
      return tabs.map((t, i) => ({ ...toTabInfo(t), ...cols[i] }));
    }
    case "tab_open": {
      const p = methods.tab_open.params.parse(params);
      assertHttpUrl(p.url);
      const created = await chrome.tabs.create({ url: p.url, active: p.active === true });
      return toTabInfo(created.id === undefined ? created : await waitForOpenedTab(created.id));
    }
    case "tab_close": {
      const p = methods.tab_close.params.parse(params);
      await chrome.tabs.remove(p.tabId);
      return { tabId: p.tabId, closed: true };
    }
    case "tab_group":
      return addTabsToGroup(groupsApi(), methods.tab_group.params.parse(params));
    case "tab_ungroup":
      return removeTabsFromGroup(groupsApi(), methods.tab_ungroup.params.parse(params));
    case "navigate": {
      const p = methods.navigate.params.parse(params);
      assertHttpUrl(p.url);
      await getTab(p.tabId);
      return toTabInfo(await waitForOpenedTab(p.tabId, () => chrome.tabs.update(p.tabId, { url: p.url })));
    }
    case "snapshot": {
      const p = methods.snapshot.params.parse(params);
      const { url, frames, documents, skippedFrames } = await readPage<{ url: string; nodes: OutlineNode[] }>(
        p.tabId,
        "snapshot",
        p.hrefs ? { hrefs: true } : {},
      );
      return {
        tabId: p.tabId,
        url,
        text: renderOutline(frames),
        documents,
        skippedFrames,
        ...emptyHint(frames.every((f) => f.result.nodes.length === 0)),
      };
    }
    case "form_fields": {
      const p = methods.form_fields.params.parse(params);
      const { url, frames, documents, skippedFrames } = await readPage<{ fields: Field[]; truncated?: boolean }>(
        p.tabId,
        "form_fields",
        {},
      );
      const { fields, truncated } = mergeFields(frames);
      return {
        tabId: p.tabId,
        url,
        fields,
        documents,
        skippedFrames,
        ...(truncated || frames.some((f) => f.result.truncated) ? { truncated: true } : {}),
        ...emptyHint(fields.length === 0),
      };
    }
    case "read_text": {
      const p = methods.read_text.params.parse(params);
      const maxChars = p.maxChars ?? DEFAULT_READ_CHARS;
      const { url, frames, documents, skippedFrames } = await readPage<{ url: string; text: string }>(
        p.tabId,
        "read_text",
        { maxChars },
      );
      return { tabId: p.tabId, url, text: mergeText(frames, maxChars), documents, skippedFrames };
    }
    case "screenshot": {
      const p = methods.screenshot.params.parse(params);
      return screenshot(p.tabId);
    }
    case "observe":
      return observe(methods.observe.params.parse(params));
    case "fill": {
      const p = methods.fill.params.parse(params);
      return (await actor(p.tabId)).fill(p.ref, p.value);
    }
    case "select": {
      const p = methods.select.params.parse(params);
      return (await actor(p.tabId)).select(p.ref, p.option);
    }
    case "date": {
      const p = methods.date.params.parse(params);
      return (await actor(p.tabId)).date(p.ref, p.value);
    }
    case "check": {
      const p = methods.check.params.parse(params);
      return (await actor(p.tabId)).check(p.ref, p.on);
    }
    case "click": {
      const p = methods.click.params.parse(params);
      return (await actor(p.tabId)).click(p.ref);
    }
    case "press": {
      const p = methods.press.params.parse(params);
      return (await actor(p.tabId)).press(p.key, p.ref);
    }
    case "wait_for": {
      const p = methods.wait_for.params.parse(params);
      if (!(await chrome.permissions.contains(HOST_ACCESS))) throw new Error(NO_PAGE_ACCESS);
      assertHttpUrl((await getTab(p.tabId)).url ?? "");
      const what = p.text !== undefined ? `text "${p.text}"` : `selector ${p.selector}`;
      const args = p.text !== undefined ? { text: p.text } : { selector: p.selector };
      const { waitedMs } = await pollUntil(() => probeTab(p.tabId, args), what, p.timeoutMs ?? WAIT_DEFAULT_MS);
      return { found: true, waitedMs };
    }
    case "upload": {
      const p = methods.upload.params.parse(params);
      return (await actor(p.tabId)).upload(p);
    }
    case "caps": {
      methods.caps.params.parse(params);
      return { ...caps(), groupStyle: await styleGranted(groupsApi()), browserSession: await browserSessionId(chrome.storage.session) };
    }
    case "extension_reload": {
      methods.extension_reload.params.parse(params);
      // let the response reach the server before the worker dies
      setTimeout(() => chrome.runtime.reload(), 200);
      return { reloading: true };
    }
  }
}

let instanceIdPromise: Promise<string> | undefined;
/** Memoized so concurrent getSettings calls cannot mint two UUIDs. */
function instanceId(): Promise<string> {
  instanceIdPromise ??= (async () => {
    const stored = (await chrome.storage.local.get("instanceId"))["instanceId"];
    if (typeof stored === "string" && stored) return stored;
    const fresh = crypto.randomUUID();
    await chrome.storage.local.set({ instanceId: fresh });
    return fresh;
  })();
  instanceIdPromise.catch(() => (instanceIdPromise = undefined));
  return instanceIdPromise;
}

const conn = createConnection({
  // WebSocket's handler types are stricter than SocketLike's; the shapes match at runtime.
  WebSocket: WebSocket as unknown as SocketCtor,
  async getSettings() {
    const local = await chrome.storage.local.get(["secret", "port", "label"]);
    const session = await chrome.storage.session.get("halted");
    return {
      instanceId: await instanceId(),
      label: typeof local["label"] === "string" && local["label"] ? local["label"] : undefined,
      ...(typeof local["secret"] === "string" ? { secret: local["secret"] } : {}),
      ...(typeof local["port"] === "number" ? { port: local["port"] } : {}),
      halted: session["halted"] === true,
    };
  },
  setStatus(status) {
    void chrome.storage.session.set({ status });
  },
  setHalted: (halted) => chrome.storage.session.set({ halted }),
  setTimer: {
    after(fn, ms) {
      const id = setTimeout(fn, ms);
      return () => clearTimeout(id);
    },
    every(fn, ms) {
      const id = setInterval(fn, ms);
      return () => clearInterval(id);
    },
  },
  handle,
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && (changes["secret"] || changes["port"] || changes["label"] || changes["savedAt"])) {
    void conn.reconnect();
  }
});
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM && conn.idle()) void conn.connect();
});
void chrome.alarms.create(ALARM, { periodInMinutes: 0.5 });
void conn.connect();
