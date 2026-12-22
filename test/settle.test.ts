// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { waitForQuiet } from "../src/extension/content/settle.js";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const track = () => {
  const state = { done: false };
  void waitForQuiet(document.documentElement).then(() => (state.done = true));
  return state;
};
const mutate = () => document.body.appendChild(document.createElement("i"));

describe("waitForQuiet", () => {
  it("resolves after 300 ms without mutations", async () => {
    const s = track();
    await vi.advanceTimersByTimeAsync(299);
    expect(s.done).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    expect(s.done).toBe(true);
  });

  it("restarts the quiet window on each mutation", async () => {
    const s = track();
    await vi.advanceTimersByTimeAsync(200);
    mutate();
    await vi.advanceTimersByTimeAsync(200);
    expect(s.done).toBe(false);
    await vi.advanceTimersByTimeAsync(101);
    expect(s.done).toBe(true);
  });

  it("gives up after 3 s of constant mutations", async () => {
    const s = track();
    const timer = setInterval(mutate, 100);
    await vi.advanceTimersByTimeAsync(2900);
    expect(s.done).toBe(false);
    await vi.advanceTimersByTimeAsync(150);
    expect(s.done).toBe(true);
    clearInterval(timer);
  });
});
