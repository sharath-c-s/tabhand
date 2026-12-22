import { describe, expect, it, vi } from "vitest";
import { DEBUGGER_BUSY, withDebugger } from "../src/extension/debugger.js";
import type { DebuggerApi } from "../src/extension/debugger.js";

const api = (over: Partial<DebuggerApi> = {}): DebuggerApi => ({
  attach: vi.fn(async () => undefined),
  sendCommand: vi.fn(async () => ({ data: "x" })),
  detach: vi.fn(async () => undefined),
  onEvent: { addListener: vi.fn(), removeListener: vi.fn() },
  ...over,
});

describe("withDebugger", () => {
  it("attaches, runs the command and detaches", async () => {
    const a = api();
    await expect(withDebugger(a, 7, (send) => send("Page.captureScreenshot", { format: "jpeg" }))).resolves.toEqual({ data: "x" });
    expect(a.attach).toHaveBeenCalledWith({ tabId: 7 }, "1.3");
    expect(a.detach).toHaveBeenCalledWith({ tabId: 7 });
  });

  it("waitFor resolves on the named event from this tab only, then removes its listener", async () => {
    let listener: ((s: { tabId?: number }, m: string, p?: unknown) => void) | undefined;
    const a = api({ onEvent: { addListener: vi.fn((cb) => void (listener = cb)), removeListener: vi.fn() } });
    const got = await withDebugger(a, 7, async (_send, waitFor) => {
      const ev = waitFor("Page.fileChooserOpened");
      listener!({ tabId: 8 }, "Page.fileChooserOpened", { backendNodeId: 1 });
      listener!({ tabId: 7 }, "Page.other", {});
      listener!({ tabId: 7 }, "Page.fileChooserOpened", { backendNodeId: 2 });
      return ev;
    });
    expect(got).toEqual({ backendNodeId: 2 });
    expect(a.onEvent.removeListener).toHaveBeenCalledWith(listener);
  });

  it("times out a command that never resolves and still detaches", async () => {
    const a = api({ sendCommand: vi.fn(() => new Promise<unknown>(() => undefined)) });
    const start = Date.now();
    await expect(withDebugger(a, 1, (send) => send("Page.captureScreenshot"), 30)).rejects.toThrow(/timed out after 30 ms/);
    expect(Date.now() - start).toBeLessThan(1000);
    expect(a.detach).toHaveBeenCalledTimes(1);
  });

  it("does not hang when detach also hangs", async () => {
    const a = api({
      sendCommand: vi.fn(() => new Promise<unknown>(() => undefined)),
      detach: vi.fn(() => new Promise<void>(() => undefined)),
    });
    await expect(withDebugger(a, 1, (send) => send("X"), 20)).rejects.toThrow(/timed out/);
  });

  it("maps 'Another debugger is already attached' and does not detach", async () => {
    const a = api({
      attach: vi.fn(async () => {
        throw new Error("Another debugger is already attached to the tab with id: 7.");
      }),
    });
    await expect(withDebugger(a, 7, (send) => send("X"))).rejects.toThrow(DEBUGGER_BUSY);
    expect(a.detach).not.toHaveBeenCalled();
  });

  it("swallows a detach failure", async () => {
    const a = api({ detach: vi.fn(async () => Promise.reject(new Error("not attached"))) });
    await expect(withDebugger(a, 1, (send) => send("X"))).resolves.toEqual({ data: "x" });
  });
});
