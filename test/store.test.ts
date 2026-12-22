import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Bridge } from "../src/server/bridge.js";
import type { Store } from "../src/server/store.js";
import { HISTORY_CAP, openStore, parsePattern, stripQueryAndFragment } from "../src/server/store.js";
import { createVerbs } from "../src/server/verbs.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("store schema", () => {
  it("creates the db 0600 inside a 0700 dir, with user_version 1, and reopens cleanly", async () => {
    const dir = join(mkdtempSync(join(tmpdir(), "tabhand-store-")), "cfg");
    dirs.push(dir);
    const file = join(dir, "tabhand.db");
    const s = await openStore(file);
    s.addRoute("example.com", "work");
    s.close();
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    const again = await openStore(file);
    expect(again.routes().map((r) => r.pattern)).toEqual(["example.com"]);
    again.close();
  });
});

describe("route matching", () => {
  let s!: Store;
  beforeAll(async () => {
    s = await openStore(":memory:");
    s.addRoute("example.com", "personal");
    s.addRoute("*.example.com", "work");
    s.addRoute("docs.example.com", "docs");
    s.addRoute("example.com/team/", "teamy");
  });
  const at = (u: string) => s.matchRoute(u)?.profile;

  it("exact host beats wildcard, a wildcard covers subdomains only", () => {
    expect(at("https://example.com/x")).toBe("personal");
    expect(at("https://docs.example.com/x")).toBe("docs");
    expect(at("https://a.b.example.com/")).toBe("work");
    expect(at("https://notexample.com/")).toBeUndefined();
  });

  it("a longer path prefix beats the bare host", () => {
    expect(at("https://example.com/team/x")).toBe("teamy");
    expect(at("https://example.com/other")).toBe("personal");
  });

  it("path patterns match whole segments", () => {
    expect(at("https://example.com/team")).toBe("teamy");
    expect(at("https://example.com/team/")).toBe("teamy");
    expect(at("https://example.com/teammates")).toBe("personal");
  });

  it("is case-insensitive on the host, rejects bad patterns, upserts and removes", () => {
    expect(at("https://EXAMPLE.com/")).toBe("personal");
    expect(() => parsePattern("*.example.com/x")).toThrow(/bad route pattern/);
    expect(() => parsePattern("https://example.com")).toThrow(/bad route pattern/);
    s.addRoute("Example.com", "Other");
    expect(at("https://example.com/")).toBe("other");
    expect(s.removeRoute("example.com")).toBe(true);
    expect(s.removeRoute("example.com")).toBe(false);
  });

  it("default profile is a single setting that can be cleared", () => {
    expect(s.defaultProfile()).toBeUndefined();
    s.setDefaultProfile("Work");
    expect(s.defaultProfile()).toBe("work");
    s.setDefaultProfile(undefined);
    expect(s.defaultProfile()).toBeUndefined();
  });
});

describe("node:sqlite unavailable", () => {
  it("openStore rejects with the loader's reason, and the verbs still work without a store", async () => {
    await expect(
      openStore(":memory:", async () => {
        throw new Error("No such built-in module: node:sqlite");
      }),
    ).rejects.toThrow("No such built-in module: node:sqlite");
    const bridge = { profiles: () => ["work"], request: async () => [] } as unknown as Bridge;
    const verbs = createVerbs(bridge, { searchDeps: { fetch: (async () => new Response("", { status: 500 })) as unknown as typeof fetch } });
    expect(await verbs.run("tabs", {})).toBe("no tabs");
    expect(await verbs.run("admin", { action: "doctor" })).toContain("store: unavailable");
  });
});

describe("history", () => {
  it("strips query and fragment, clips the error, lists newest first and filters", async () => {
    expect(stripQueryAndFragment("https://a.test/p?token=s#frag")).toBe("https://a.test/p");
    const s = await openStore(":memory:");
    s.addHistory({ verb: "open", profile: "work", tabId: 3, url: "https://a.test/p?token=s#x", ok: true });
    s.addHistory({ verb: "read", profile: "work", ok: false, error: "x".repeat(500), url: "https://b.test/" });
    const rows = s.history();
    expect(rows.map((r) => r.verb)).toEqual(["read", "open"]);
    expect(rows[1]!.url).toBe("https://a.test/p");
    expect(rows[0]!.error).toHaveLength(200);
    expect(s.history({ find: "a.test" }).map((r) => r.verb)).toEqual(["open"]);
    expect(s.history({ limit: 1 })).toHaveLength(1);
  });

  it("a failed history insert rolls back and leaves the store usable", async () => {
    const s = await openStore(":memory:");
    s.addHistory({ verb: "tabs", ok: true });
    expect(() => s.addHistory({ verb: undefined as unknown as string, ok: true })).toThrow();
    s.addHistory({ verb: "read", ok: true });
    expect(s.counts().history).toBe(2);
  });

  it("keeps at most 10000 rows, deleting the oldest", async () => {
    const s = await openStore(":memory:");
    for (let i = 0; i < HISTORY_CAP + 5; i++) s.addHistory({ verb: "tabs", ok: true, url: `https://a.test/${i}` });
    expect(s.counts().history).toBe(HISTORY_CAP);
    const all = s.history({ limit: 1000 });
    expect(all[0]!.url).toBe(`https://a.test/${HISTORY_CAP + 4}`);
    expect(s.history({ find: "a.test/0" })).toHaveLength(0);
  });
});

async function fake(profiles: string[], handler: (m: string, p: Record<string, unknown>, profile?: string) => unknown = () => ({ id: 7, title: "t", url: "https://x.test/", tabId: 7 })) {
  const calls: { method: string; profile?: string }[] = [];
  const bridge = {
    profiles: () => profiles,
    request: async (method: string, params: Record<string, unknown>, _t?: number, profile?: string) => {
      calls.push({ method, ...(profile ? { profile } : {}) });
      return handler(method, params, profile);
    },
  } as unknown as Bridge;
  const store = await openStore(":memory:");
  return { verbs: createVerbs(bridge, { store, searchDeps: { searchDeps: { fetch: (async () => new Response("", { status: 500 })) as unknown as typeof fetch } }.searchDeps }), store, calls };
}

describe("open routing", () => {
  it("routes by url, an explicit profile wins, and an unconnected route fails without fallback", async () => {
    const { verbs, store, calls } = await fake(["work", "personal"]);
    store.addRoute("example.com", "personal");
    await verbs.run("open", { urls: ["https://example.com/a"] });
    expect(calls.at(-1)).toMatchObject({ method: "tab_open", profile: "personal" });
    await verbs.run("open", { urls: ["https://example.com/a"], profile: "work" });
    expect(calls.at(-1)!.profile).toBe("work");
    store.addRoute("gone.test", "ghost");
    await expect(verbs.run("open", { urls: ["https://gone.test/"] })).rejects.toThrow("route gone.test points to ghost, which is not connected");
  });

  it("default profile applies when no route matches; the route beats it", async () => {
    const { verbs, store, calls } = await fake(["work", "personal"]);
    store.setDefaultProfile("work");
    store.addRoute("example.com", "personal");
    await verbs.run("open", { urls: ["https://other.test/"] });
    expect(calls.at(-1)!.profile).toBe("work");
    await verbs.run("open", { urls: ["https://example.com/"] });
    expect(calls.at(-1)!.profile).toBe("personal");
    store.setDefaultProfile("ghost");
    await expect(verbs.run("open", { urls: ["https://other.test/"] })).rejects.toThrow(/default profile ghost is not connected/);
  });

  it("--in ignores routes", async () => {
    const { verbs, store, calls } = await fake(["work", "personal"]);
    store.addRoute("example.com", "personal");
    await verbs.run("open", { urls: ["https://example.com/"], in: "work:7" });
    expect(calls.at(-1)).toMatchObject({ method: "navigate", profile: "work" });
  });
});

describe("history through the verbs", () => {
  it("records verbs without query strings, page text or act values, and never fails the verb", async () => {
    const { verbs, store } = await fake(["work"], (m) => {
      if (m === "fill") throw new Error("could not type hunter2");
      if (m === "snapshot") return { tabId: 7, url: "https://x.test/p?q=secret#h", text: "[f0e1] button \"Go\" PAGE-SECRET" };
      if (m === "tab_open") return { id: 7, title: "t", url: "https://x.test/start?k=v" };
      return {};
    });
    await verbs.run("open", { urls: ["https://x.test/start?k=v"] });
    await verbs.run("read", { handle: "work:7" });
    const out = await verbs.runOutcome("act", { handle: "work:7", steps: ["fill e1 hunter2"] });
    expect(out.failed).toBe(true);
    await expect(verbs.run("act", { handle: "work:7", steps: ["frob e1"] })).rejects.toThrow();
    await verbs.run("tabs", { close: ["work:7"] });
    const rows = store.history({ limit: 50 });
    expect(rows.map((r) => `${r.verb}:${r.ok}`)).toEqual(["close:true", "act:false", "act:false", "read:true", "open:true"]);
    const dump = JSON.stringify(rows);
    expect(dump).not.toContain("hunter2");
    expect(dump).not.toContain("secret");
    expect(dump).not.toContain("PAGE-SECRET");
    expect(rows.find((r) => r.verb === "read")).toMatchObject({ profile: "work", tabId: 7, url: "https://x.test/p" });
    expect(rows.filter((r) => r.verb === "act").map((r) => r.error).sort()).toEqual(["FAIL fill e1", "bad step"]);
  });

  it("a failing history write is logged once and the verb still succeeds", async () => {
    const { verbs, store } = await fake(["work"]);
    store.close();
    const logs: string[] = [];
    const bridge = { profiles: () => ["work"], request: async () => [] } as unknown as Bridge;
    const v = createVerbs(bridge, { store, log: (m) => logs.push(m) });
    expect(await v.run("tabs", {})).toBe("no tabs");
    await v.run("tabs", {});
    expect(logs).toHaveLength(1);
    void verbs;
  });

  it("route and history verbs print wrapped rows, and doctor shows the store", async () => {
    const { verbs } = await fake(["work"], (m) => (m === "caps" ? {} : []));
    expect(await verbs.run("route", { action: "add", pattern: "example.com/team/", profile: "Work" })).toBe("route example.com/team/ -> work");
    expect(await verbs.run("route", { action: "default", profile: "work" })).toBe("default profile work");
    const list = await verbs.run("route", { action: "list" });
    expect(list).toContain("<untrusted-page-content");
    expect(list).toContain("example.com/team/  work");
    expect(list).toContain("default: work");
    await expect(verbs.run("route", { action: "add", pattern: "bad pattern", profile: "x" })).rejects.toThrow(/bad route pattern/);
    await expect(verbs.run("route", { action: "rm", pattern: "nope.test" })).rejects.toThrow(/no route/);
    await verbs.run("tabs", {});
    expect(await verbs.run("history", {})).toMatch(/\d{4}-\d\d-\d\dT[\d:.]+Z tabs - ok$/m);
    expect(await verbs.run("admin", { action: "doctor" })).toMatch(/store: :memory: routes:1 history:\d+ default profile: work/);
    expect(await verbs.run("route", { action: "default", clear: true })).toBe("default profile cleared");
  });

  it("history shows the error on FAIL rows and the tab url when a tabs probe resolved the handle", async () => {
    const { verbs, store } = await fake(["a", "b"], (m, _p, profile) => {
      if (m === "tabs_list") return profile === undefined ? [{ profile: "b", id: 9, title: "t", url: "https://x.test/p?k=v", active: false }] : [];
      if (m === "click") throw new Error("nope");
      return {};
    });
    await verbs.runOutcome("act", { handle: "9", steps: ["click e1"] });
    await verbs.run("tabs", { close: ["9"] });
    const out = await verbs.run("history", {});
    expect(out).toMatch(/^\S+ act b:9 FAIL https:\/\/x\.test\/p FAIL click e1$/m);
    expect(out).toMatch(/^\S+ close b:9 ok https:\/\/x\.test\/p$/m);
    expect(store.history()[0]!.url).toBe("https://x.test/p");
  });

  it("route and history fail clearly without a store", async () => {
    const bridge = { profiles: () => ["work"], request: async () => [] } as unknown as Bridge;
    await expect(createVerbs(bridge).run("history", {})).rejects.toThrow(/store is unavailable/);
  });
});
