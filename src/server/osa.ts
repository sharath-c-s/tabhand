/**
 * macOS-only drivers that script browsers through `osascript`: Safari (virtual profile `safari`).
 * Every value reaches AppleScript as an argv item read with `item n of argv`, never spliced into script source,
 * so a url or page script cannot change what the script does. JavaScript sent to Safari is built with
 * JSON.stringify for its two data arguments.
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { emptyHint, mergeFields, mergeText, renderOutline } from "../extension/frames.js";
import type { Field, OutlineNode } from "../extension/content/dom.js";
import { GROUPS_NOT_SUPPORTED, SAFARI } from "../shared/caps.js";
import type { Caps } from "../shared/caps.js";
import { DEFAULT_READ_CHARS, WAIT_DEFAULT_MS } from "../shared/constants.js";
import { methods } from "../shared/protocol.js";
import type { Method } from "../shared/protocol.js";
import type { Driver } from "./bridge.js";

export const NOT_SAFARI = "not supported in safari (osa driver)";
export const SAFARI_JS_OFF = "Safari: enable Develop > Allow JavaScript from Apple Events";
const AUTOMATION_DENIED = "macOS denied Automation access: System Settings > Privacy & Security > Automation, allow the app that runs tabhand to control the browser";
const OSA_TIMEOUT_MS = 20_000;
const OPEN_SETTLE_TRIES = 10;
const OPEN_SETTLE_MS = 300;
const WAIT_POLL_MS = 250;

/** Runs a program; stdin is `input`; resolves with stdout without its trailing newline. Rejects with stderr text on a non-zero exit. `timeoutMs` replaces the default kill timer. */
export type RunProcess = (file: string, args: string[], input?: string, timeoutMs?: number) => Promise<string>;

export const runProcess: RunProcess = (file, args, input, timeoutMs = OSA_TIMEOUT_MS) =>
  new Promise((resolve, reject) => {
    const child = spawn(file, args, { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on("data", (d: Buffer) => (out += d));
    child.stderr.on("data", (d: Buffer) => (err += d));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out.replace(/\n$/, ""));
      else reject(new Error(err.trim() || `${file} exited with ${code}`));
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(input ?? "");
  });

/** Only http(s) urls are opened, as in the extension. */
export function assertHttpUrl(url: string): void {
  let protocol: string;
  try {
    protocol = new URL(url).protocol;
  } catch {
    throw new Error("invalid URL");
  }
  if (protocol !== "http:" && protocol !== "https:") throw new Error(`only http(s) URLs are allowed, got ${protocol}`);
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const clipErr = (s: string) => (s.length > 300 ? s.slice(0, 300) + "~" : s);

/** Script on stdin (`osascript -`), values as argv. */
const osascript = (runProcess: RunProcess, script: string, args: string[]) => runProcess("osascript", ["-", ...args], script);

async function isAppRunning(runProcess: RunProcess, app: string): Promise<boolean> {
  try {
    await runProcess("pgrep", ["-x", app]);
    return true;
  } catch {
    return false;
  }
}

function friendlyError(e: unknown): Error {
  const m = e instanceof Error ? e.message : String(e);
  if (/Allow JavaScript from Apple Events/i.test(m)) return new Error(SAFARI_JS_OFF);
  if (/-1743|not authorized/i.test(m)) return new Error(AUTOMATION_DENIED);
  return new Error(clipErr(m));
}

// ---------------------------------------------------------------- Safari

/** Safari has no tab ids, so a handle id is positional: windowIndex * 1000 + tabIndex. It shifts when tabs or windows open, close or reorder; list again before acting after such a change. */
export const encodeSafariId = (windowIndex: number, tabIndex: number): number => windowIndex * 1000 + tabIndex;

export function decodeSafariId(id: number): { windowIndex: number; tabIndex: number } {
  const windowIndex = Math.floor(id / 1000);
  const tabIndex = id % 1000;
  if (!Number.isInteger(id) || windowIndex < 1 || tabIndex < 1) throw new Error(`bad Safari tab id ${id}: expected windowIndex*1000+tabIndex, for example 1002`);
  return { windowIndex, tabIndex };
}

const AS_SAFARI_TABS = `on run argv
  set US to character id 31
  set RS to character id 30
  set out to ""
  tell application "Safari"
    repeat with w from 1 to count of windows
      try
        set cur to index of current tab of window w
        repeat with t from 1 to count of tabs of window w
          set tb to tab t of window w
          set n to ""
          set u to ""
          try
            set n to name of tb
          end try
          try
            set u to URL of tb
          end try
          set out to out & (w * 1000 + t) & US & n & US & u & US & (t is cur) & RS
        end repeat
      end try
    end repeat
  end tell
  return out
end run`;

const AS_SAFARI_OPEN = `on run argv
  set u to item 1 of argv
  tell application "Safari"
    if (count of windows) is 0 then
      make new document with properties {URL:u}
      return "1001"
    end if
    tell window 1
      set nt to make new tab with properties {URL:u}
      return (1000 + (index of nt)) as text
    end tell
  end tell
end run`;

const AS_SAFARI_NAVIGATE = `on run argv
  set w to (item 1 of argv) as integer
  set t to (item 2 of argv) as integer
  tell application "Safari" to set URL of tab t of window w to (item 3 of argv)
end run`;

const AS_SAFARI_CLOSE = `on run argv
  set w to (item 1 of argv) as integer
  set t to (item 2 of argv) as integer
  tell application "Safari" to close tab t of window w
end run`;

const AS_SAFARI_INFO = `on run argv
  set w to (item 1 of argv) as integer
  set t to (item 2 of argv) as integer
  set n to ""
  set u to ""
  tell application "Safari"
    set tb to tab t of window w
    try
      set n to name of tb
    end try
    try
      set u to URL of tb
    end try
  end tell
  return n & (character id 31) & u
end run`;

const AS_SAFARI_JS = `on run argv
  set w to (item 1 of argv) as integer
  set t to (item 2 of argv) as integer
  tell application "Safari" to return do JavaScript (item 3 of argv) in tab t of window w
end run`;

export interface SafariTab {
  id: number;
  title: string;
  url: string;
  active: boolean;
  profile: string;
}

export interface SafariDriver extends Driver {
  owns(profile: string): boolean;
  /** Re-checks whether Safari is running; `profiles()` answers from the last check. */
  refresh(): Promise<void>;
}

export interface SafariOptions {
  runProcess?: RunProcess;
  /** The dist/content-sync.js text; read from next to server.js on first use when not given. */
  bundle?: () => string;
}

const defaultBundle = (): string => {
  try {
    return readFileSync(fileURLToPath(new URL("./content-sync.js", import.meta.url)), "utf8");
  } catch {
    throw new Error("content-sync.js is missing next to server.js: run npm run build");
  }
};

/** Parses the unit-separated rows printed by AS_SAFARI_TABS. */
export function parseSafariTabs(raw: string): SafariTab[] {
  return raw
    .split("\x1e")
    .filter(Boolean)
    .map((row) => {
      const [id = "", title = "", url = "", active = ""] = row.split("\x1f");
      return { id: Number(id), title, url, active: active === "true", profile: SAFARI };
    })
    .filter((r) => Number.isInteger(r.id));
}

export function createSafari(opts: SafariOptions = {}): SafariDriver {
  const run = opts.runProcess ?? runProcess;
  let running = false;
  let bundleText: string | undefined;
  const bundle = () => (bundleText ??= (opts.bundle ?? defaultBundle)());
  const osa = async (script: string, args: string[]): Promise<string> => {
    try {
      return await osascript(run, script, args);
    } catch (e) {
      throw friendlyError(e);
    }
  };

  async function tabsList(): Promise<SafariTab[]> {
    return parseSafariTabs(await osa(AS_SAFARI_TABS, []));
  }

  async function readTab(id: number): Promise<SafariTab> {
    const { windowIndex, tabIndex } = decodeSafariId(id);
    const [title = "", url = ""] = (await osa(AS_SAFARI_INFO, [String(windowIndex), String(tabIndex)])).split("\x1f");
    return { id, title, url, active: false, profile: SAFARI };
  }

  /** A new tab has no title until it loads, so the row is read again for a short while. */
  async function readTabAfterLoad(id: number): Promise<SafariTab> {
    let row = await readTab(id);
    for (let i = 0; i < OPEN_SETTLE_TRIES && !row.title; i++) {
      await sleep(OPEN_SETTLE_MS);
      row = await readTab(id);
    }
    return row;
  }

  /** Runs a command of the synchronous page engine in one tab and returns its parsed answer. */
  async function runInPage(tabId: number, cmd: string, args: object): Promise<Record<string, unknown>> {
    const { windowIndex, tabIndex } = decodeSafariId(tabId);
    const js = `${bundle()}\n;__tabhandSync(${JSON.stringify(cmd)}, ${JSON.stringify(args)})`;
    const raw = await osa(AS_SAFARI_JS, [String(windowIndex), String(tabIndex), js]);
    let out: unknown;
    try {
      out = JSON.parse(raw);
    } catch {
      throw new Error("the page returned no data (is the tab loaded and an http(s) page?)");
    }
    if (typeof out !== "object" || out === null) throw new Error("the page returned no data");
    const r = out as Record<string, unknown>;
    if (typeof r["error"] === "string") throw new Error(r["error"]);
    return r;
  }

  /** Refs of subframes (f2e5) cannot be driven: the sync engine only sees the top document. */
  function localRef(ref: string): string {
    const m = /^f(\d+)(e\d+)$/.exec(ref);
    if (!m) throw new Error(`invalid ref: ${ref}`);
    if (m[1] !== "0") throw new Error("elements in a subframe are not supported in safari (osa driver)");
    return m[2]!;
  }

  async function automationProblem(): Promise<string | undefined> {
    try {
      const rows = await tabsList();
      if (rows.length === 0) return undefined;
      const first = decodeSafariId(rows[0]!.id);
      await osa(AS_SAFARI_JS, [String(first.windowIndex), String(first.tabIndex), "1"]);
      return undefined;
    } catch (e) {
      return (e as Error).message;
    }
  }

  async function dispatch(method: Method, params: unknown): Promise<unknown> {
    switch (method) {
      case "tabs_list":
        return tabsList();
      case "caps": {
        const p = await automationProblem();
        return { browser: SAFARI, debugger: false, documentIds: false, groups: false, groupStyle: false, ...(p ? { problem: p } : {}) } satisfies Caps & { problem?: string };
      }
      case "tab_open": {
        const p = methods.tab_open.params.parse(params);
        assertHttpUrl(p.url);
        return readTabAfterLoad(Number(await osa(AS_SAFARI_OPEN, [p.url])));
      }
      case "navigate": {
        const p = methods.navigate.params.parse(params);
        assertHttpUrl(p.url);
        const { windowIndex, tabIndex } = decodeSafariId(p.tabId);
        await osa(AS_SAFARI_NAVIGATE, [String(windowIndex), String(tabIndex), p.url]);
        return readTabAfterLoad(p.tabId);
      }
      case "tab_close": {
        const p = methods.tab_close.params.parse(params);
        const { windowIndex, tabIndex } = decodeSafariId(p.tabId);
        await osa(AS_SAFARI_CLOSE, [String(windowIndex), String(tabIndex)]);
        return { tabId: p.tabId, closed: true };
      }
      case "snapshot": {
        const p = methods.snapshot.params.parse(params);
        const r = (await runInPage(p.tabId, "snapshot", {})) as { url: string; nodes: OutlineNode[] };
        return { tabId: p.tabId, url: r.url, text: renderOutline([{ frameId: 0, result: r }]), ...emptyHint(r.nodes.length === 0) };
      }
      case "form_fields": {
        const p = methods.form_fields.params.parse(params);
        const r = (await runInPage(p.tabId, "form_fields", {})) as { url: string; fields: Field[]; truncated?: boolean };
        const { fields, truncated } = mergeFields([{ frameId: 0, result: r }]);
        return { tabId: p.tabId, url: r.url, fields, ...(truncated || r.truncated ? { truncated: true } : {}), ...emptyHint(fields.length === 0) };
      }
      case "read_text": {
        const p = methods.read_text.params.parse(params);
        const maxChars = p.maxChars ?? DEFAULT_READ_CHARS;
        const r = (await runInPage(p.tabId, "read_text", { maxChars })) as { url: string; text: string };
        return { tabId: p.tabId, url: r.url, text: mergeText([{ frameId: 0, result: r }], maxChars) };
      }
      case "fill": {
        const p = methods.fill.params.parse(params);
        return { ref: p.ref, ...(await runInPage(p.tabId, "fill", { ref: localRef(p.ref), value: p.value })) };
      }
      case "select": {
        const p = methods.select.params.parse(params);
        return { ref: p.ref, ...(await runInPage(p.tabId, "select", { ref: localRef(p.ref), option: p.option })) };
      }
      case "check": {
        const p = methods.check.params.parse(params);
        return { ref: p.ref, ...(await runInPage(p.tabId, "check", { ref: localRef(p.ref), on: p.on })) };
      }
      case "click": {
        const p = methods.click.params.parse(params);
        return { ref: p.ref, ...(await runInPage(p.tabId, "click", { ref: localRef(p.ref) })) };
      }
      case "wait_for": {
        const p = methods.wait_for.params.parse(params);
        const args = p.text !== undefined ? { text: p.text } : { selector: p.selector };
        const limit = p.timeoutMs ?? WAIT_DEFAULT_MS;
        const start = Date.now();
        for (;;) {
          if ((await runInPage(p.tabId, "probe", args))["found"] === true) return { found: true, waitedMs: Date.now() - start };
          if (Date.now() - start + WAIT_POLL_MS > limit) {
            throw new Error(`timed out after ${limit} ms waiting for ${p.text !== undefined ? `text "${p.text}"` : `selector ${p.selector}`}`);
          }
          await sleep(WAIT_POLL_MS);
        }
      }
      case "tab_group":
      case "tab_ungroup":
        throw new Error(GROUPS_NOT_SUPPORTED);
      case "press":
      case "date":
      case "upload":
      case "screenshot":
      case "observe":
      case "extension_reload":
        throw new Error(NOT_SAFARI);
    }
  }

  const refresh = async (): Promise<void> => {
    running = await isAppRunning(run, "Safari");
  };

  return {
    owns: (profile) => profile.toLowerCase() === SAFARI,
    profiles: () => (running ? [SAFARI] : []),
    refresh,
    async request(method, params) {
      await refresh();
      if (!running) throw new Error("Safari is not running: open Safari first");
      return dispatch(method, params);
    },
  };
}

/**
 * Adds Safari as one more profile next to the extension bridge. A profile named `safari` goes to the osa driver,
 * everything else to the bridge; an unfiltered tabs_list merges both (Safari rows only while Safari runs).
 */
export function withSafari(bridge: Driver, safari: SafariDriver): Driver {
  return {
    profiles: () => [...bridge.profiles(), ...safari.profiles()],
    browserOf: (profile) => (safari.owns(profile) ? SAFARI : bridge.browserOf?.(profile)),
    identified: () => bridge.identified?.() ?? Promise.resolve(),
    async request(method, params, timeoutMs, profile) {
      if (profile && safari.owns(profile)) return safari.request(method, params, timeoutMs, profile);
      if (profile || method !== "tabs_list") return bridge.request(method, params, timeoutMs, profile);
      await safari.refresh();
      if (safari.profiles().length === 0) return bridge.request(method, params, timeoutMs);
      const labels = bridge.profiles();
      const tabs: object[] = [];
      const errors: { profile: string; error: string }[] = [];
      if (labels.length > 0) {
        try {
          const r = (await bridge.request(method, params, timeoutMs)) as object[] | { tabs: object[]; errors?: { profile: string; error: string }[] };
          const rows = Array.isArray(r) ? r : r.tabs;
          if (!Array.isArray(r)) errors.push(...(r.errors ?? []));
          // a single connection answers without profile tags
          tabs.push(...rows.map((t) => ({ profile: labels.length === 1 ? labels[0] : undefined, ...t })));
        } catch (e) {
          errors.push({ profile: "extensions", error: e instanceof Error ? e.message : String(e) });
        }
      }
      tabs.push(...((await safari.request(method, params, timeoutMs)) as object[]));
      return errors.length ? { tabs, errors } : tabs;
    },
  };
}
