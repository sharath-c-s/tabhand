import { describe, expect, it, vi } from "vitest";
import { DEBUGGER_BUSY } from "../src/extension/debugger.js";
import type { DebuggerApi } from "../src/extension/debugger.js";
import { observeTab } from "../src/extension/observe.js";
import { OBSERVE_DEFAULT_MS, OBSERVE_MAX_MS } from "../src/shared/constants.js";
import { methods } from "../src/shared/protocol.js";

type Listener = (source: { tabId?: number }, method: string, params?: unknown) => void;
type Ev = [method: string, params: unknown, tabId?: number];

/** Mock whose events fire while the observer sleeps. */
function setup(events: Ev[], over: Partial<DebuggerApi> = {}) {
  let listener: Listener | undefined;
  const sent: string[] = [];
  const api: DebuggerApi = {
    attach: vi.fn(async () => undefined),
    sendCommand: vi.fn(async (_t, method) => {
      sent.push(method);
      return {};
    }),
    detach: vi.fn(async () => undefined),
    onEvent: {
      addListener: vi.fn((cb: Listener) => {
        listener = cb;
      }),
      removeListener: vi.fn(),
    },
    ...over,
  };
  const sleep = vi.fn(async () => {
    for (const [m, p, t] of events) listener?.({ tabId: t ?? 7 }, m, p);
  });
  const run = (o: { reload?: boolean; all?: boolean; durationMs?: number } = {}) =>
    observeTab(api, 7, { durationMs: o.durationMs ?? 1000, reload: o.reload ?? false, all: o.all ?? false, url: "https://a.test/" }, sleep);
  return { api, sent, sleep, run };
}

const req = (id: string, url: string, method = "GET"): Ev => ["Network.requestWillBeSent", { requestId: id, request: { url, method }, type: "XHR" }];
const resp = (id: string, status: number): Ev => ["Network.responseReceived", { requestId: id, response: { status, statusText: "S", mimeType: "text/html" } }];
const log = (type: string, ...args: unknown[]): Ev => ["Runtime.consoleAPICalled", { type, args }];

describe("observeTab", () => {
  it("enables domains in order and reloads only when asked", async () => {
    const a = setup([]);
    await a.run();
    expect(a.sent).toEqual(["Runtime.enable", "Log.enable", "Network.enable"]);
    const b = setup([]);
    const r = await b.run({ reload: true, durationMs: 1234 });
    expect(b.sent).toEqual(["Runtime.enable", "Log.enable", "Network.enable", "Page.reload"]);
    expect(b.sleep).toHaveBeenCalledWith(1234);
    expect(r).toMatchObject({ tabId: 7, url: "https://a.test/", durationMs: 1234, reloaded: true, dropped: { console: 0, network: 0 } });
  });

  it("ignores events from another tab", async () => {
    const a = setup([["Runtime.consoleAPICalled", { type: "error", args: [{ value: "x" }] }, 99], log("error", { value: "mine" })]);
    expect((await a.run()).console.map((c) => c.text)).toEqual(["mine"]);
  });

  it("formats console args: primitives, descriptions, bare types", async () => {
    const a = setup([log("error", { type: "string", value: "boom" }, { type: "number", value: 4 }, { type: "object", description: "Error: x" }, { type: "undefined" })]);
    expect((await a.run()).console[0]).toEqual({ source: "console", level: "error", text: "boom 4 Error: x undefined" });
  });

  it("maps exceptions and Log.entryAdded", async () => {
    const a = setup([
      ["Runtime.exceptionThrown", { exceptionDetails: { text: "Uncaught", url: "https://a.test/a.js", lineNumber: 3, exception: { description: "TypeError: nope" } } }],
      ["Runtime.exceptionThrown", { exceptionDetails: { text: "Uncaught" } }],
      ["Log.entryAdded", { entry: { level: "error", text: "Refused by CSP", url: "https://a.test/v.js" } }],
    ]);
    expect((await a.run()).console).toEqual([
      { source: "exception", level: "error", text: "TypeError: nope", url: "https://a.test/a.js", line: 3 },
      { source: "exception", level: "error", text: "Uncaught" },
      { source: "log", level: "error", text: "Refused by CSP", url: "https://a.test/v.js" },
    ]);
  });

  it("filters console by level unless all is set", async () => {
    const ev = [log("log", { value: "hi" }), log("warning", { value: "w" }), log("assert", { value: "a" }), ["Log.entryAdded", { entry: { level: "info", text: "i" } }] as Ev];
    expect((await setup(ev).run()).console.map((c) => c.text)).toEqual(["w", "a"]);
    expect((await setup(ev).run({ all: true })).console.map((c) => c.text)).toEqual(["hi", "w", "a", "i"]);
  });

  it("keeps failed and 4xx/5xx requests, drops 200s by default", async () => {
    const ev = [
      req("1", "https://a.test/ok"), resp("1", 200),
      req("2", "https://a.test/missing"), resp("2", 404),
      req("3", "https://a.test/blocked"), ["Network.loadingFailed", { requestId: "3", errorText: "net::ERR_BLOCKED_BY_CLIENT", blockedReason: "inspector", canceled: true }] as Ev,
      req("4", "https://a.test/pending"),
    ];
    const r = await setup(ev).run();
    expect(r.network).toEqual([
      { url: "https://a.test/missing", method: "GET", type: "XHR", status: 404, statusText: "S", mimeType: "text/html" },
      { url: "https://a.test/blocked", method: "GET", type: "XHR", failed: "net::ERR_BLOCKED_BY_CLIENT", blockedReason: "inspector", canceled: true },
    ]);
    expect((await setup(ev).run({ all: true })).network.map((n) => n.url)).toEqual([
      "https://a.test/ok", "https://a.test/missing", "https://a.test/blocked", "https://a.test/pending",
    ]);
  });

  it("skips data: and blob: URLs even with all", async () => {
    const r = await setup([req("1", "data:text/plain,x"), req("2", "blob:https://a.test/u"), req("3", "https://a.test/x")]).run({ all: true });
    expect(r.network.map((n) => n.url)).toEqual(["https://a.test/x"]);
  });

  it("caps entries, counts dropped and truncates text and urls", async () => {
    const ev: Ev[] = [];
    for (let i = 0; i < 205; i++) ev.push(log("error", { value: "e".repeat(3000) }));
    for (let i = 0; i < 203; i++) ev.push(req(`r${i}`, `https://a.test/${"u".repeat(600)}`), resp(`r${i}`, 500));
    const r = await setup(ev).run();
    expect(r.console).toHaveLength(200);
    expect(r.network).toHaveLength(200);
    expect(r.dropped).toEqual({ console: 5, network: 3 });
    expect(r.console[0]!.text).toHaveLength(2000);
    expect(r.network[0]!.url).toHaveLength(500);
  });

  it("bounds recording: 10k loud console events keep 200 and count the rest", async () => {
    const ev: Ev[] = [];
    for (let i = 0; i < 10_000; i++) ev.push(log("error", { value: "x" }));
    const r = await setup(ev).run();
    expect(r.console).toHaveLength(200);
    expect(r.dropped.console).toBe(9800);
  });

  it("caps raw network recording at 2000 requests", async () => {
    const ev: Ev[] = [];
    for (let i = 0; i < 3000; i++) ev.push(req(`r${i}`, `https://a.test/${i}`));
    const r = await setup(ev).run({ all: true });
    expect(r.network).toHaveLength(200);
    expect(r.dropped.network).toBe(2800);
  });

  it("truncates a huge console message at record time", async () => {
    const r = await setup([log("error", { value: "m".repeat(1_000_000) })]).run();
    expect(r.console[0]!.text).toHaveLength(2000);
  });

  it("removes the listener and detaches when a send throws", async () => {
    const a = setup([], { sendCommand: vi.fn(async () => { throw new Error("boom"); }) });
    await expect(a.run()).rejects.toThrow("boom");
    expect(a.api.onEvent.removeListener).toHaveBeenCalledTimes(1);
    expect(a.api.detach).toHaveBeenCalledWith({ tabId: 7 });
  });

  it("surfaces DEBUGGER_BUSY when attach fails", async () => {
    const a = setup([], { attach: vi.fn(async () => { throw new Error("Another debugger is already attached to the tab with id: 7."); }) });
    await expect(a.run()).rejects.toThrow(DEBUGGER_BUSY);
    expect(a.api.onEvent.addListener).not.toHaveBeenCalled();
  });
});

describe("observe params", () => {
  const p = methods.observe.params;
  it("accepts the defaults and the max, rejects longer or non-positive", () => {
    expect(p.parse({ tabId: 1 })).toEqual({ tabId: 1 });
    expect(p.parse({ tabId: 1, durationMs: OBSERVE_MAX_MS }).durationMs).toBe(30_000);
    expect(OBSERVE_DEFAULT_MS).toBe(5000);
    expect(() => p.parse({ tabId: 1, durationMs: OBSERVE_MAX_MS + 1 })).toThrow();
    expect(() => p.parse({ tabId: 1, durationMs: 0 })).toThrow();
  });
});
