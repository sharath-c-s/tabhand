// @vitest-environment jsdom
import { BUILD_ID } from "../src/shared/build-id.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRefState, refFor, resolveRef } from "../src/extension/content/dom.js";

const g = globalThis as { __tabhand?: unknown };

beforeEach(() => {
  vi.resetModules();
});
afterEach(() => {
  delete g.__tabhand;
  document.body.innerHTML = "";
});

describe("content script install", () => {
  it("replaces run with the current code but carries the ref state forward", async () => {
    const state = createRefState();
    const el = document.createElement("input");
    refFor(state, el);
    Object.defineProperty(globalThis, "__tabhand", { value: { state, run: () => "stale" }, configurable: true });
    await import("../src/extension/content/index.js");
    const api = g.__tabhand as { state: typeof state; run: unknown };
    expect(api.run).not.toBe(undefined);
    expect(String(api.run)).not.toContain("stale");
    expect(api.state.byEl).toBe(state.byEl);
    expect(api.state.byRef).toBe(state.byRef);
    expect(Object.getOwnPropertyDescriptor(globalThis, "__tabhand")!.configurable).toBe(true);
  });

  it("ignores a clobbered value and installs fresh state, including the password set", async () => {
    g.__tabhand = { run: 5, state: "junk" };
    await import("../src/extension/content/index.js");
    const api = g.__tabhand as { state: { passwords: WeakSet<Element> }; run: unknown };
    expect(typeof api.run).toBe("function");
    expect(api.state.passwords).toBeInstanceOf(WeakSet);
  });

  it("upgrades an old state without the password set", async () => {
    const old = { byEl: new WeakMap(), byRef: new Map(), next: 4 };
    g.__tabhand = { run() {}, state: old };
    await import("../src/extension/content/index.js");
    const api = g.__tabhand as { state: { passwords: WeakSet<Element>; next: number; byEl: unknown } };
    expect(api.state.passwords).toBeInstanceOf(WeakSet);
    expect(api.state.next).toBe(4);
    expect(api.state.byEl).toBe(old.byEl);
  });

  it("shares one state across overlapping injections so ids are never reissued", async () => {
    await import("../src/extension/content/index.js");
    const first = (g.__tabhand as { state: ReturnType<typeof createRefState> }).state;
    const [a, b, c] = [1, 2, 3].map(() => document.body.appendChild(document.createElement("input")));
    const refA = refFor(first, a!);
    vi.resetModules();
    await import("../src/extension/content/index.js");
    const second = (g.__tabhand as { state: ReturnType<typeof createRefState> }).state;
    expect(second).toBe(first);
    // the first injection's run is still in flight and keeps using its captured state
    const refB = refFor(first, b!);
    const refC = refFor(second, c!);
    expect(new Set([refA, refB, refC]).size).toBe(3);
    expect(resolveRef(second, refA)).toBe(a);
    expect(resolveRef(second, refB)).toBe(b);
  });

  it("rejects an unknown command without waiting and runs known ones after settling", async () => {
    await import("../src/extension/content/index.js");
    const api = g.__tabhand as { run(c: string, a: unknown): Promise<{ url: string; text?: string }> };
    await expect(api.run("constructor", {})).rejects.toThrow(/unknown content command/);
    document.body.innerHTML = "<p>hello</p>";
    const r = await api.run("read_text", { maxChars: 50 });
    expect(r.text).toBe("hello");
  });

  it("stamps the build id so background can skip a current injection", async () => {
    await import("../src/extension/content/index.js");
    expect((g.__tabhand as { build: string }).build).toBe(BUILD_ID);
  });

  it("settles only for read commands; probe and act commands run at once", async () => {
    await import("../src/extension/content/index.js");
    const api = g.__tabhand as { run(c: string, a: unknown): Promise<unknown> };
    vi.useFakeTimers();
    try {
      document.body.innerHTML = "<p>hello</p>";
      const settled: string[] = [];
      const probed = api.run("probe", { text: "hello" }).then((r) => (settled.push("probe"), r));
      const read = api.run("read_text", {}).then((r) => (settled.push("read"), r));
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toEqual(["probe"]);
      expect(await probed).toEqual({ found: true });
      await vi.advanceTimersByTimeAsync(301);
      await read;
      expect(settled).toEqual(["probe", "read"]);
    } finally {
      vi.useRealTimers();
    }
  });
});
