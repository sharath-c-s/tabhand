import { MAX_FIELDS, MAX_FIELDS_CHARS, NO_CONTROLS_HINT, NO_PAGE_ACCESS, OUTLINE_CAP } from "../shared/constants.js";
import type { Field, OutlineNode } from "./content/dom.js";

const MAX_INDENT = 16;

/** DocumentIds whose content script is missing (null) or from another build; the rest are left alone. */
export function documentsToInject(
  found: { documentId?: string; result?: string | null }[],
  buildId: string,
): string[] {
  return found.flatMap((f) => (f.documentId && f.result !== buildId ? [f.documentId] : []));
}

/** Frames without a documentId (Firefox) are pinned by the frame's url instead; the key carries this prefix. */
export const URL_KEY = "url:";

/** Frames that hold no content script of this build and have no documentId, so they can only be addressed by frameId. */
export function framesToInject(found: { frameId: number; documentId?: string; result?: string | null }[], buildId: string): number[] {
  return found.flatMap((f) => (!f.documentId && f.result !== buildId ? [f.frameId] : []));
}

/** Where a pinned command runs: the document itself, or (no documentIds) the frame, with the url it must still show. */
export function pinnedTarget(tabId: number, frameId: number, key: string): { target: { tabId: number; documentIds: string[] } | { tabId: number; frameIds: number[] }; expectUrl: string | null } {
  return key.startsWith(URL_KEY)
    ? { target: { tabId, frameIds: [frameId] }, expectUrl: key.slice(URL_KEY.length) }
    : { target: { tabId, documentIds: [key] }, expectUrl: null };
}

export interface FrameResult<T> {
  frameId: number;
  documentId?: string;
  result?: T | null;
}

/** Drops frames that returned nothing and orders the rest by frameId, so the top frame (0) comes first. */
export function mergeFrames<T>(results: FrameResult<T>[]): { frameId: number; documentId?: string; result: T }[] {
  return results
    .flatMap((r) =>
      r.result ? [{ frameId: r.frameId, ...(r.documentId ? { documentId: r.documentId } : {}), result: r.result }] : [],
    )
    .sort((a, b) => a.frameId - b.frameId);
}

export function renderOutline(
  frames: { frameId: number; result: { url: string; nodes: OutlineNode[] } }[],
  cap = OUTLINE_CAP,
): string {
  const all = frames.flatMap(({ frameId, result }) => [
    ...(frameId === 0 ? [] : [`frame f${frameId} ${result.url}`]),
    ...result.nodes.map((n) => `${"  ".repeat(Math.min(n.depth, MAX_INDENT))}${n.ref ? `[f${frameId}${n.ref}] ` : ""}${n.text}`),
  ]);
  const lines: string[] = [];
  let size = 0;
  for (const line of all) {
    if (size + line.length + 1 > cap) {
      lines.push(`[truncated: outline exceeded ${cap} chars]`);
      break;
    }
    lines.push(line);
    size += line.length + 1;
  }
  return lines.join("\n");
}

type MergedField = Omit<Field, "ref"> & { ref: string; frameId: number };

/** Caps the field count and total size across frames; `truncated` tells the caller something was dropped. */
export function mergeFields(frames: { frameId: number; result: { fields: Field[] } }[]): {
  fields: MergedField[];
  truncated: boolean;
} {
  const fields: MergedField[] = [];
  let size = 0;
  for (const { frameId, result } of frames) {
    for (const f of result.fields) {
      const merged = { ...f, ref: `f${frameId}${f.ref}`, frameId };
      size += JSON.stringify(merged).length;
      if (fields.length >= MAX_FIELDS || size > MAX_FIELDS_CHARS) return { fields, truncated: true };
      fields.push(merged);
    }
  }
  return { fields, truncated: false };
}

export function mergeText(
  frames: { frameId: number; result: { url: string; text: string } }[],
  maxChars: number,
): string {
  const text = frames
    .filter((f) => f.result.text)
    .map((f) => (f.frameId === 0 ? f.result.text : `--- frame f${f.frameId} ${f.result.url} ---\n${f.result.text}`))
    .join("\n");
  return text.length > maxChars ? text.slice(0, maxChars) + "\n[truncated]" : text;
}

/** frameId to documentId, so a later action can reject a ref taken from a document that has since been replaced. Without documentIds the frame's url stands in (weaker: a reload to the same url is not caught). */
export function documentMap(frames: { frameId: number; documentId?: string; result?: unknown }[]): Record<number, string> {
  const key = (f: { documentId?: string; result?: unknown }): string | undefined => {
    if (f.documentId) return f.documentId;
    const url = (f.result as { url?: unknown } | null | undefined)?.url;
    return typeof url === "string" && url ? URL_KEY + url : undefined;
  };
  return Object.fromEntries(frames.flatMap((f) => {
    const k = key(f);
    return k ? [[f.frameId, k]] : [];
  }));
}

/** Only blames missing page access when the grant is really absent; otherwise the browser's own text is more useful. */
export function explainReadError(tabId: number, message: string, accessGranted: boolean): string {
  return !accessGranted && /Cannot access|host permission/i.test(message)
    ? NO_PAGE_ACCESS
    : `cannot read tab ${tabId}: ${message}`;
}

export const emptyHint = (empty: boolean): { hint?: string } => (empty ? { hint: NO_CONTROLS_HINT } : {});
