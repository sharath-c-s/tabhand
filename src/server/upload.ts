import { readFile, stat } from "node:fs/promises";
import { basename, extname, isAbsolute } from "node:path";
import { MAX_UPLOAD_BYTES } from "../shared/constants.js";

const MIME: Record<string, string> = {
  ".pdf": "application/pdf",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".csv": "text/csv",
  ".json": "application/json",
};

/** Reads a local file for upload; absolute paths only, so a relative path never resolves against the server's cwd. */
export async function readUpload(path: string): Promise<{ path: string; name: string; mime: string; data: string }> {
  if (!isAbsolute(path)) throw new Error(`upload path must be absolute, got: ${path}`);
  const info = await stat(path).catch(() => undefined);
  if (!info) throw new Error(`no such file: ${path}`);
  if (!info.isFile()) throw new Error(`not a regular file: ${path}`);
  if (info.size > MAX_UPLOAD_BYTES) throw new Error(`file is ${info.size} bytes, over the ${MAX_UPLOAD_BYTES} byte upload cap`);
  const bytes = await readFile(path);
  return {
    path,
    name: basename(path),
    mime: MIME[extname(path).toLowerCase()] ?? "application/octet-stream",
    data: bytes.toString("base64"),
  };
}
