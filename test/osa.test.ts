import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Driver } from "../src/server/bridge.js";
import { NOT_SAFARI, SAFARI_JS_OFF, assertHttpUrl, createSafari, decodeSafariId, runProcess, encodeSafariId, parseSafariTabs, withSafari } from "../src/server/osa.js";
import type { RunProcess } from "../src/server/osa.js";
import { createVerbs } from "../src/server/verbs.js";

const US = "\x1f";
const RS = "\x1e";

interface Call {
  file: string;
  args: string[];
  input?: string;
}

/** Records every call and answers by program: pgrep says running, osascript is answered by `osa`. */
function fakeExec(osa: (call: Call) => string | Error = () => "", running = true) {
  const calls: Call[] = [];
  const runProcess: RunProcess = async (file, args, input) => {
    const call = { file, args, ...(input !== undefined ? { input } : {}) };
    calls.push(call);
    if (file === "pgrep") {
      if (running) return "123";
      throw new Error("exit 1");
    }
    const r = osa(call);
    if (r instanceof Error) throw r;
    return r;
  };
  return { runProcess, calls, osa: () => calls.filter((c) => c.file === "osascript") };
}

const BUNDLE = "(()=>{globalThis.__tabhandSync=()=>1})();";
const safari = (f: ReturnType<typeof fakeExec>) => createSafari({ runProcess: f.runProcess, bundle: () => BUNDLE });

const NASTY = ['https://a.test/?q="x"&b=\\', "it's \"quoted\" \\ back\nline\r\ttab", 'x" & (do shell script "touch /tmp/pwn") & "'];

describe("Safari handle ids", () => {
  it("encodes windowIndex*1000+tabIndex and decodes it back", () => {
    expect(encodeSafariId(1, 2)).toBe(1002);
    expect(encodeSafariId(12, 345)).toBe(12345);
    expect(decodeSafariId(1002)).toEqual({ windowIndex: 1, tabIndex: 2 });
    expect(decodeSafariId(12345)).toEqual({ windowIndex: 12, tabIndex: 345 });
    for (const bad of [0, 5, 1000, 999, -1002, 1.5]) expect(() => decodeSafariId(bad)).toThrow(/bad Safari tab id/);
  });

  it("parses the tab list rows", () => {
    const raw = `1001${US}Home${US}https://a.test/${US}true${RS}1002${US}T 2${US}https://b.test/${US}false${RS}`;
    expect(parseSafariTabs(raw)).toEqual([
      { id: 1001, title: "Home", url: "https://a.test/", active: true, profile: "safari" },
      { id: 1002, title: "T 2", url: "https://b.test/", active: false, profile: "safari" },
    ]);
    expect(parseSafariTabs("")).toEqual([]);
  });
});

describe("Safari driver", () => {
  it("lists tabs through osascript with the script on stdin and no argv values", async () => {
    const f = fakeExec(() => `1001${US}Home${US}https://a.test/${US}true${RS}`);
    const rows = await safari(f).request("tabs_list", {});
    expect(rows).toEqual([{ id: 1001, title: "Home", url: "https://a.test/", active: true, profile: "safari" }]);
    expect(f.osa()[0]).toMatchObject({ file: "osascript", args: ["-"] });
    expect(f.osa()[0]!.input).toContain('tell application "Safari"');
  });

  it("refuses when Safari is not running, without scripting it", async () => {
    const f = fakeExec(() => "", false);
    await expect(safari(f).request("tabs_list", {})).rejects.toThrow("Safari is not running");
    expect(f.osa()).toHaveLength(0);
  });

  it("reports the profile only while Safari runs", async () => {
    const on = safari(fakeExec());
    expect(on.profiles()).toEqual([]);
    await on.refresh();
    expect(on.profiles()).toEqual(["safari"]);
    const off = safari(fakeExec(() => "", false));
    await off.refresh();
    expect(off.profiles()).toEqual([]);
  });

  it("open validates http(s), passes the url as argv only and returns the positional row", async () => {
    const f = fakeExec((c) => (c.input!.includes("make new tab") ? "1003" : `Title${US}https://a.test/`));
    const row = await safari(f).request("tab_open", { url: "https://a.test/" });
    expect(row).toEqual({ id: 1003, title: "Title", url: "https://a.test/", active: false, profile: "safari" });
    expect(f.osa()[0]!.args).toEqual(["-", "https://a.test/"]);
    await expect(safari(f).request("tab_open", { url: "file:///etc/passwd" })).rejects.toThrow(/only http\(s\)/);
    await expect(safari(f).request("tab_open", { url: "javascript:alert(1)" })).rejects.toThrow(/only http\(s\)/);
  });

  it("keeps quotes, backslashes and newlines in urls out of the script text", async () => {
    for (const nasty of NASTY) {
      const f = fakeExec(() => `T${US}U`);
      const url = `https://a.test/${encodeURIComponent(nasty)}`;
      await safari(f).request("tab_open", { url }).catch(() => undefined);
      for (const c of f.osa()) expect(c.input).not.toContain("a.test");
    }
    // a raw newline or quote in a url is still data: it travels as one argv item
    const f = fakeExec(() => `1001`);
    const url = 'https://a.test/"x"\\\n&y';
    await safari(f).request("navigate", { tabId: 1001, url }).catch(() => undefined);
    const nav = f.osa().find((c) => c.args.length === 4);
    expect(nav?.args.slice(1)).toEqual(["1", "1", url]);
    expect(nav?.input).not.toContain("a.test");
  });

  it("read sends the sync bundle plus a JSON-built call and renders the outline like the extension", async () => {
    const f = fakeExec((c) =>
      c.input!.includes("do JavaScript")
        ? JSON.stringify({ url: "https://a.test/", nodes: [{ depth: 0, text: "heading \"Hi\"" }, { depth: 1, ref: "e1", text: "button \"Go\"" }] })
        : "",
    );
    const r = (await safari(f).request("snapshot", { tabId: 1002 })) as { text: string; url: string };
    expect(r.url).toBe("https://a.test/");
    expect(r.text).toBe('heading "Hi"\n  [f0e1] button "Go"');
    const js = f.osa().find((c) => c.args.length === 4)!;
    expect(js.args.slice(0, 3)).toEqual(["-", "1", "2"]);
    expect(js.args[3]).toBe(`${BUNDLE}\n;__tabhandSync("snapshot", {})`);
  });

  it("escapes command data with JSON.stringify inside the sent JavaScript, never in the AppleScript", async () => {
    for (const value of NASTY) {
      const f = fakeExec(() => JSON.stringify({ via: "osa", verified: true }));
      const r = await safari(f).request("fill", { tabId: 1001, ref: "f0e3", value });
      expect(r).toEqual({ ref: "f0e3", via: "osa", verified: true });
      const call = f.osa()[0]!;
      expect(call.input).not.toContain(value);
      expect(call.args[3]).toBe(`${BUNDLE}\n;__tabhandSync("fill", ${JSON.stringify({ ref: "e3", value })})`);
      expect(() => new Function(`return [${call.args[3]!.split("\n;__tabhandSync(")[1]!.slice(0, -1)}]`)()).not.toThrow();
    }
  });

  it("explains a disabled Allow JavaScript from Apple Events", async () => {
    const f = fakeExec(() => new Error("execution error: You must enable the 'Allow JavaScript from Apple Events' option in Safari's Develop menu to use 'do JavaScript'. (8)"));
    await expect(safari(f).request("read_text", { tabId: 1001 })).rejects.toThrow(SAFARI_JS_OFF);
    expect(SAFARI_JS_OFF).toBe("Safari: enable Develop > Allow JavaScript from Apple Events");
  });

  it("page errors surface; subframe refs are refused", async () => {
    const f = fakeExec(() => JSON.stringify({ error: "stale ref: the element is gone, take a new snapshot" }));
    await expect(safari(f).request("click", { tabId: 1001, ref: "f0e1" })).rejects.toThrow("stale ref");
    await expect(safari(f).request("click", { tabId: 1001, ref: "f2e1" })).rejects.toThrow("subframe");
  });

  it("press, upload, screenshot and observe are not supported", async () => {
    const f = fakeExec();
    const s = safari(f);
    for (const [m, p] of [["press", { tabId: 1001, key: "Enter" }], ["upload", {}], ["screenshot", { tabId: 1001 }], ["observe", { tabId: 1001 }]] as const) {
      await expect(s.request(m, p)).rejects.toThrow(NOT_SAFARI);
    }
    expect(NOT_SAFARI).toBe("not supported in safari (osa driver)");
  });

  it("caps says no debugger and no documentIds, with a problem when JavaScript is off", async () => {
    const good = fakeExec((c) => (c.input!.includes("repeat with w") ? `1001${US}T${US}https://a.test/${US}true${RS}` : "1"));
    expect(await safari(good).request("caps", {})).toEqual({ browser: "safari", debugger: false, documentIds: false, groups: false, groupStyle: false });
    const bad = fakeExec((c) => (c.input!.includes("repeat with w") ? `1001${US}T${US}https://a.test/${US}true${RS}` : new Error("Allow JavaScript from Apple Events")));
    expect(await safari(bad).request("caps", {})).toMatchObject({ problem: SAFARI_JS_OFF });
  });

  it("act steps run through the verb core against the safari profile", async () => {
    const f = fakeExec((c) => (c.input!.includes("do JavaScript") ? JSON.stringify({ via: "osa", verified: false }) : ""));
    const s = safari(f);
    await s.refresh();
    const verbs = createVerbs(withSafari({ profiles: () => [], request: async () => [] }, s));
    const out = await verbs.run("act", { handle: "safari:1001", steps: ["fill e1 hello", "press Enter"] });
    expect(out).toBe(`ok fill e1 via osa unverified\nFAIL press Enter: ${NOT_SAFARI}`);
  });

  it("wait polls probe until found", async () => {
    let n = 0;
    const f = fakeExec(() => JSON.stringify({ found: ++n >= 2 }));
    const r = await safari(f).request("wait_for", { tabId: 1001, text: "Done", timeoutMs: 2000 });
    expect(r).toMatchObject({ found: true });
    expect(n).toBe(2);
  });
});

describe("routing", () => {
  const bridgeTabs = [{ id: 7, title: "B", url: "https://b.test/", active: true }];
  const mk = (labels: string[], fn?: (m: string) => unknown): Driver => ({
    profiles: () => labels,
    request: async (m, _p, _t, profile) => (fn ? fn(m) : m === "tabs_list" ? bridgeTabs : { via: "bridge", profile }),
  });

  it("sends profile safari to osa and everything else to the bridge", async () => {
    const f = fakeExec(() => `1001${US}S${US}https://s.test/${US}true${RS}`);
    const s = safari(f);
    const d = withSafari(mk(["work"]), s);
    expect(await d.request("click", { tabId: 7 }, undefined, "work")).toEqual({ via: "bridge", profile: "work" });
    expect(await d.request("tabs_list", {}, undefined, "Safari")).toEqual([{ id: 1001, title: "S", url: "https://s.test/", active: true, profile: "safari" }]);
    expect(f.osa()).toHaveLength(1);
  });

  it("keeps an extension renamed safari-ext on the bridge while safari goes to osa", async () => {
    const f = fakeExec(() => `1001${US}S${US}https://s.test/${US}true${RS}`);
    const d = withSafari(mk(["safari-ext"]), safari(f));
    expect(await d.request("click", { tabId: 7 }, undefined, "safari-ext")).toEqual({ via: "bridge", profile: "safari-ext" });
    expect(f.osa()).toHaveLength(0);
    expect(await d.request("tabs_list", {}, undefined, "safari")).toHaveLength(1);
    expect(f.osa()).toHaveLength(1);
  });

  it("merges unfiltered tab lists when Safari runs, tagging single-connection rows", async () => {
    const s = safari(fakeExec(() => `1001${US}S${US}https://s.test/${US}true${RS}`));
    const d = withSafari(mk(["work"]), s);
    const r = (await d.request("tabs_list", {})) as { profile: string; id: number }[];
    expect(r.map((t) => `${t.profile}:${t.id}`)).toEqual(["work:7", "safari:1001"]);
    expect(d.profiles()).toEqual(["work", "safari"]);
  });

  it("without Safari running the bridge answer passes through untouched", async () => {
    const d = withSafari(mk(["work"]), safari(fakeExec(() => "", false)));
    expect(await d.request("tabs_list", {})).toBe(bridgeTabs);
  });

  it("a bridge failure is listed next to the Safari rows", async () => {
    const s = safari(fakeExec(() => `1001${US}S${US}https://s.test/${US}true${RS}`));
    const d = withSafari(mk(["work"], () => { throw new Error("boom"); }), s);
    const r = (await d.request("tabs_list", {})) as { tabs: unknown[]; errors: { error: string }[] };
    expect(r.tabs).toHaveLength(1);
    expect(r.errors[0]!.error).toBe("boom");
  });
});

describe("assertHttpUrl", () => {
  it("accepts http(s) only", () => {
    expect(() => assertHttpUrl("https://a.test/")).not.toThrow();
    expect(() => assertHttpUrl("http://a.test/")).not.toThrow();
    for (const bad of ["file:///x", "javascript:1", "dia://x", "not a url", ""]) expect(() => assertHttpUrl(bad)).toThrow();
  });
});

describe("runProcess", () => {
  afterEach(() => {
    vi.doUnmock("node:child_process");
    vi.resetModules();
  });

  it("spawns the program with an argv array, never a shell, and writes the script to stdin", async () => {
    const spawn = vi.fn((_file: string, _args: string[], _opts: object) => {
      const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; stdin: { on: () => void; end: (s: string) => void }; kill: () => void };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      const written: string[] = [];
      child.stdin = { on: () => undefined, end: (s: string) => { written.push(s); queueMicrotask(() => { child.stdout.emit("data", Buffer.from("out\n")); child.emit("close", 0); }); } };
      child.kill = () => undefined;
      (child as unknown as { written: string[] }).written = written;
      return child;
    });
    vi.resetModules();
    vi.doMock("node:child_process", () => ({ spawn }));
    const mod = await import("../src/server/osa.js");
    expect(await mod.runProcess("osascript", ["-", 'a"b; rm -rf /'], "tell app")).toBe("out");
    expect(spawn.mock.calls[0]![0]).toBe("osascript");
    expect(spawn.mock.calls[0]![1]).toEqual(["-", 'a"b; rm -rf /']);
    expect(spawn.mock.calls[0]![2]).not.toHaveProperty("shell");
  });

  it("rejects with stderr on a non-zero exit", async () => {
    vi.resetModules();
    vi.doMock("node:child_process", () => ({
      spawn: () => {
        const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; stdin: { on: () => void; end: () => void }; kill: () => void };
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.stdin = { on: () => undefined, end: () => queueMicrotask(() => { child.stderr.emit("data", Buffer.from("boom\n")); child.emit("close", 1); }) };
        child.kill = () => undefined;
        return child;
      },
    }));
    const mod = await import("../src/server/osa.js");
    await expect(mod.runProcess("osascript", ["-"], "x")).rejects.toThrow("boom");
  });
});
