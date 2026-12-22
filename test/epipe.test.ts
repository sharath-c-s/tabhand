import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { quietOnEpipe } from "../src/server/epipe.js";

describe("quietOnEpipe", () => {
  it("exits 0 on EPIPE and rethrows anything else", () => {
    const out = new EventEmitter();
    const exit = vi.fn();
    quietOnEpipe(out, exit);
    out.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    expect(exit).toHaveBeenCalledWith(0);
    expect(() => out.emit("error", Object.assign(new Error("disk"), { code: "ENOSPC" }))).toThrow("disk");
    expect(exit).toHaveBeenCalledTimes(1);
  });
});
