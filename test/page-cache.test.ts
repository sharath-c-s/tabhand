import { describe, expect, it } from "vitest";
import type { Bridge } from "../src/server/bridge.js";
import { createPageCache } from "../src/server/page-cache.js";
import { createVerbs } from "../src/server/verbs.js";

describe("page cache", () => {
  it("evicts the oldest entries when total characters pass the cap", () => {
    const c = createPageCache<{ body: string }>({ maxEntries: 100, maxChars: 100, maxAgeMs: 1e9 });
    c.set("a", { body: "x".repeat(60) });
    c.set("b", { body: "x".repeat(30) });
    c.set("c", { body: "x".repeat(30) });
    expect(c.get("a")).toBeUndefined();
    expect(c.get("b")).toBeDefined();
    // replacing b frees its 30 characters, so c, b and d fill the cap exactly
    c.set("b", { body: "y" });
    c.set("d", { body: "x".repeat(69) });
    expect(c.get("c")).toBeDefined();
    expect(c.get("d")).toBeDefined();
    c.set("e", { body: "x" });
    expect(c.get("c")).toBeUndefined();
  });

  it("evicts by age and by entry count", () => {
    let t = 0;
    const c = createPageCache<{ body: string }>({ maxEntries: 2, maxChars: 1e9, maxAgeMs: 100 }, () => t);
    c.set("a", { body: "1" });
    t = 50;
    c.set("b", { body: "2" });
    c.set("c", { body: "3" });
    expect(c.get("a")).toBeUndefined();
    expect(c.get("b")).toBeDefined();
    expect(c.get("c")).toBeDefined();
    t = 140;
    expect(c.get("b")).toBeDefined();
    t = 160;
    expect(c.get("b")).toBeUndefined();
    c.set("d", { body: "4" });
    expect(c.get("c")).toBeUndefined();
    expect(c.get("d")).toBeDefined();
  });

  it("bounds baselines by characters and age", () => {
    let t = 0;
    const c = createPageCache<{ body: string }>({ maxEntries: 100, maxChars: 10, maxAgeMs: 100 }, () => t);
    c.set("a", { body: "123456" });
    c.set("b", { body: "123456" });
    expect(c.get("a")).toBeUndefined();
    expect(c.get("b")).toBeDefined();
    t = 200;
    expect(c.get("b")).toBeUndefined();
  });
});

describe("diff baselines", () => {
  it("--diff baselines are bounded by total characters", async () => {
    const big = "line\n".repeat(400_000);
    const request = async (_m: string, p: Record<string, unknown>) => ({ tabId: p["tabId"], url: "u", text: big });
    const v = createVerbs({ profiles: () => ["work"], request } as unknown as Bridge);
    // 4 handles x 2M chars would be 8M held; the cache keeps under 5M and a read of the evicted one starts over
    for (const id of [1, 2, 3, 4]) await v.run("read", { handle: `work:${id}`, mode: "text", diff: true });
    const again = await v.run("read", { handle: "work:1", mode: "text", diff: true });
    expect(again).not.toBe("no change");
    const last = await v.run("read", { handle: "work:4", mode: "text", diff: true });
    expect(last).toBe("no change");
  });
});

