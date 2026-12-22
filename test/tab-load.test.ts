import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { waitForOpenedTab } from "../src/extension/tab-load.js";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

interface FakeTab {
  status: string;
  url: string;
}

function fakeTabs(tab: FakeTab) {
  const listeners = new Set<(id: number, info: { status?: string }) => void>();
  return {
    tab,
    tabs: {
      get: async () => ({ ...tab }),
      onUpdated: {
        addListener: (fn: (id: number, info: { status?: string }) => void) => listeners.add(fn),
        removeListener: (fn: (id: number, info: { status?: string }) => void) => listeners.delete(fn),
      },
    },
    emit: (info: { status?: string }) => listeners.forEach((fn) => fn(7, info)),
  };
}

describe("waitForOpenedTab", () => {
  it("returns the committed url once the load completes, not the empty url of a fresh tab", async () => {
    const f = fakeTabs({ status: "loading", url: "" });
    let out: FakeTab | undefined;
    void waitForOpenedTab(f.tabs, 7).then((t) => (out = t));
    await vi.advanceTimersByTimeAsync(1000);
    expect(out).toBeUndefined();
    Object.assign(f.tab, { status: "complete", url: "https://x.test/" });
    f.emit({ status: "complete" });
    await vi.advanceTimersByTimeAsync(0);
    expect(out).toEqual({ status: "complete", url: "https://x.test/" });
  });

  it("arms the listener before start so a fast load is not missed", async () => {
    const f = fakeTabs({ status: "loading", url: "" });
    const t = waitForOpenedTab(f.tabs, 7, async () => {
      Object.assign(f.tab, { status: "complete", url: "https://y.test/" });
      f.emit({ status: "complete" });
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(await t).toEqual({ status: "complete", url: "https://y.test/" });
  });

  it("returns the tab as it is when the cap passes instead of failing", async () => {
    const f = fakeTabs({ status: "loading", url: "https://slow.test/" });
    const t = waitForOpenedTab(f.tabs, 7, undefined, 15_000);
    await vi.advanceTimersByTimeAsync(15_001);
    expect(await t).toEqual({ status: "loading", url: "https://slow.test/" });
  });

  it("still fails when the tab is gone", async () => {
    const f = fakeTabs({ status: "loading", url: "" });
    const t = waitForOpenedTab(f.tabs, 7, async () => {
      throw new Error("no such tab: 7");
    });
    await expect(t).rejects.toThrow(/no such tab/);
  });
});
