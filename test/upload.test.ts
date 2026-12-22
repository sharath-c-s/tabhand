import { mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { MAX_UPLOAD_BYTES } from "../src/shared/constants.js";
import { readUpload } from "../src/server/upload.js";

const dir = mkdtempSync(join(tmpdir(), "tabhand-upload-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("readUpload", () => {
  it("returns name, mime and base64 bytes for an absolute path", async () => {
    const path = join(dir, "resume.pdf");
    writeFileSync(path, "hello");
    expect(await readUpload(path)).toEqual({ path, name: "resume.pdf", mime: "application/pdf", data: "aGVsbG8=" });
  });

  it("falls back to octet-stream for unknown extensions", async () => {
    const path = join(dir, "blob.xyz");
    writeFileSync(path, "x");
    expect((await readUpload(path)).mime).toBe("application/octet-stream");
  });

  it("rejects relative paths without touching the filesystem", async () => {
    await expect(readUpload("resume.pdf")).rejects.toThrow(/must be absolute/);
    await expect(readUpload("./a/../resume.pdf")).rejects.toThrow(/must be absolute/);
  });

  it("rejects missing files and directories", async () => {
    await expect(readUpload(join(dir, "nope.pdf"))).rejects.toThrow(/no such file/);
    await expect(readUpload(dir)).rejects.toThrow(/not a regular file/);
  });

  it("rejects files over the 25 MB cap and accepts exactly the cap", async () => {
    const big = join(dir, "big.bin");
    writeFileSync(big, "");
    truncateSync(big, MAX_UPLOAD_BYTES + 1);
    await expect(readUpload(big)).rejects.toThrow(/upload cap/);
    truncateSync(big, MAX_UPLOAD_BYTES);
    expect((await readUpload(big)).data.length).toBeGreaterThan(0);
  });
});
