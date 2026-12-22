import { withDebugger } from "./debugger.js";
import type { DebuggerApi } from "./debugger.js";

const MAX_ENTRIES = 200;
const MAX_TEXT = 2000;
const MAX_URL = 500;
const RAW_NETWORK_MAX = 2000;
const LOUD_LEVELS = new Set(["error", "warning", "warn", "assert"]);

interface ConsoleEntry {
  source: "console" | "exception" | "log";
  level: string;
  text: string;
  url?: string;
  line?: number;
}
interface NetworkEntry {
  url: string;
  method: string;
  type?: string;
  status?: number;
  statusText?: string;
  mimeType?: string;
  failed?: string;
  blockedReason?: string;
  canceled?: boolean;
}

type CdpParams = Record<string, unknown>;
const asParams = (v: unknown): CdpParams => (typeof v === "object" && v !== null ? (v as CdpParams) : {});
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" ? v : undefined);
const truncate = (s: string, max: number) => (s.length > max ? s.slice(0, max) : s);
const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function formatArg(a: unknown): string {
  const { value, description, type } = asParams(a);
  if (["string", "number", "boolean"].includes(typeof value)) return String(value);
  return str(description) ?? str(type) ?? "";
}

function toConsoleEntry(method: string, params: CdpParams): ConsoleEntry | undefined {
  if (method === "Runtime.consoleAPICalled") {
    const args = Array.isArray(params.args) ? params.args : [];
    return { source: "console", level: str(params.type) ?? "log", text: args.map(formatArg).join(" ") };
  }
  if (method === "Runtime.exceptionThrown") {
    const d = asParams(params.exceptionDetails);
    return {
      source: "exception",
      level: "error",
      text: str(asParams(d.exception).description) ?? str(d.text) ?? "",
      url: str(d.url),
      line: num(d.lineNumber),
    };
  }
  if (method === "Log.entryAdded") {
    const e = asParams(params.entry);
    return { source: "log", level: str(e.level) ?? "info", text: str(e.text) ?? "", url: str(e.url), line: num(e.lineNumber) };
  }
  return undefined;
}

/**
 * Records console, exceptions, log entries and network for durationMs on one tab, then detaches.
 * Never reads headers, bodies, cookies or post data. `url` is only echoed into the result.
 */
export async function observeTab(
  api: DebuggerApi,
  tabId: number,
  opts: { durationMs: number; reload: boolean; all: boolean; url: string },
  sleep: (ms: number) => Promise<void> = realSleep,
) {
  const consoleKept: ConsoleEntry[] = [];
  const requests = new Map<string, NetworkEntry>();
  let consoleDropped = 0;
  let networkRawDropped = 0;

  const onEvent = (source: { tabId?: number }, method: string, raw?: unknown) => {
    if (source.tabId !== tabId) return;
    const params = asParams(raw);
    const c = toConsoleEntry(method, params);
    if (c) {
      if (!opts.all && c.source !== "exception" && !LOUD_LEVELS.has(c.level)) return;
      if (consoleKept.length >= MAX_ENTRIES) {
        consoleDropped++;
        return;
      }
      c.text = truncate(c.text, MAX_TEXT);
      if (c.url !== undefined) c.url = truncate(c.url, MAX_URL);
      consoleKept.push(c);
      return;
    }
    const id = str(params.requestId);
    if (id === undefined) return;
    if (method === "Network.requestWillBeSent") {
      const r = asParams(params.request);
      const url = str(r.url) ?? "";
      if (/^(data|blob):/i.test(url)) return;
      if (!requests.has(id) && requests.size >= RAW_NETWORK_MAX) {
        networkRawDropped++;
        return;
      }
      requests.set(id, { url: truncate(url, MAX_URL), method: str(r.method) ?? "GET", type: str(params.type) });
    } else if (method === "Network.responseReceived") {
      const n = requests.get(id);
      const r = asParams(params.response);
      if (n) Object.assign(n, { status: num(r.status), statusText: str(r.statusText), mimeType: str(r.mimeType) });
    } else if (method === "Network.loadingFailed") {
      const n = requests.get(id);
      if (n) {
        n.failed = str(params.errorText) ?? "failed";
        n.blockedReason = str(params.blockedReason);
        n.canceled = params.canceled === true ? true : undefined;
      }
    }
  };

  await withDebugger(api, tabId, async (send) => {
    api.onEvent.addListener(onEvent);
    try {
      await send("Runtime.enable");
      await send("Log.enable");
      await send("Network.enable");
      if (opts.reload) await send("Page.reload");
      await sleep(opts.durationMs);
    } finally {
      api.onEvent.removeListener(onEvent);
    }
  });

  const net = [...requests.values()].filter((n) => opts.all || n.failed !== undefined || (n.status ?? 0) >= 400);
  const networkOut = net.slice(0, MAX_ENTRIES);
  return {
    tabId,
    url: opts.url,
    durationMs: opts.durationMs,
    reloaded: opts.reload,
    console: consoleKept,
    network: networkOut,
    dropped: { console: consoleDropped, network: networkRawDropped + net.length - networkOut.length },
  };
}
