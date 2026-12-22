import { describe, expect, it, vi } from "vitest";
import { captureTab } from "../src/extension/capture.js";
import type { CaptureTabsApi } from "../src/extension/capture.js";

const fake = (over: Partial<CaptureTabsApi> = {}): CaptureTabsApi => ({
  query: vi.fn(async () => [{ id: 1 }]),
  update: vi.fn(async () => undefined),
  get: vi.fn(async () => ({})),
  captureVisibleTab: vi.fn(async () => "data:image/jpeg;base64,AAA"),
  ...over,
});
const bg = { id: 2, windowId: 9, active: false };
const ready = async () => undefined;

describe("captureTab", () => {
  it("activates a background tab, captures, then restores the previous tab", async () => {
    const t = fake();
    await expect(captureTab(t, bg, ready, 0)).resolves.toBe("data:image/jpeg;base64,AAA");
    expect(t.update).toHaveBeenNthCalledWith(1, 2, { active: true });
    expect(t.captureVisibleTab).toHaveBeenCalledWith(9, { format: "jpeg", quality: 60 });
    expect(t.update).toHaveBeenNthCalledWith(2, 1, { active: true });
  });

  it("restores the previous tab even when capture throws", async () => {
    const t = fake({ captureVisibleTab: vi.fn(async () => { throw new Error("boom"); }) });
    await expect(captureTab(t, bg, ready, 0)).rejects.toThrow("boom");
    expect(t.update).toHaveBeenLastCalledWith(1, { active: true });
  });

  it("restores when the tab never becomes ready", async () => {
    const t = fake();
    await expect(captureTab(t, bg, async () => { throw new Error("slow"); }, 0)).rejects.toThrow("slow");
    expect(t.captureVisibleTab).not.toHaveBeenCalled();
    expect(t.update).toHaveBeenLastCalledWith(1, { active: true });
  });

  it("does not touch tabs when the tab is already active", async () => {
    const t = fake();
    await captureTab(t, { ...bg, active: true }, ready, 0);
    expect(t.update).not.toHaveBeenCalled();
    expect(t.query).not.toHaveBeenCalled();
    expect(t.captureVisibleTab).toHaveBeenCalledTimes(1);
  });

  it("skips the restore when the previous tab is gone", async () => {
    const t = fake({ get: vi.fn(async () => { throw new Error("no tab"); }) });
    await captureTab(t, bg, ready, 0);
    expect(t.update).toHaveBeenCalledTimes(1);
  });
});
