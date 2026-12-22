/** What the connected browser can do; the extension reports it through the `caps` method. */
export interface Caps {
  /** chrome, edge, brave, dia, firefox, safari or other. The daemon overrides it with the browser found from the peer process. */
  browser: string;
  /** False when chrome.debugger is missing: trusted typing, press, upload fallback and observe are unavailable. */
  debugger: boolean;
  /** False when executeScript lacks documentId, so stale refs are caught by comparing the frame url. */
  documentIds: boolean;
}

/** What an old extension (no `caps` method) is assumed to be. */
export const DEFAULT_CAPS: Caps = { browser: "chromium", debugger: true, documentIds: true };

/** Tolerant parse of a `caps` reply; anything unusable counts as the default. */
export function normalizeCaps(raw: unknown): Caps {
  const r = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  return {
    browser: typeof r["browser"] === "string" && r["browser"] ? r["browser"] : DEFAULT_CAPS.browser,
    debugger: typeof r["debugger"] === "boolean" ? r["debugger"] : DEFAULT_CAPS.debugger,
    documentIds: typeof r["documentIds"] === "boolean" ? r["documentIds"] : DEFAULT_CAPS.documentIds,
  };
}

export const noDebugger = (browser: string): string => `not supported in ${browser}: needs the debugger API`;

/** Reserved profile label of the Safari osa driver. */
export const SAFARI = "safari";
