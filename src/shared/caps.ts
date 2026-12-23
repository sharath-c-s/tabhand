/** What the connected browser can do; the extension reports it through the `caps` method. */
export interface Caps {
  /** chrome, edge, brave, dia, firefox, safari or other. The daemon overrides it with the browser found from the peer process. */
  browser: string;
  /** False when chrome.debugger is missing: trusted typing, press, upload fallback and observe are unavailable. */
  debugger: boolean;
  /** False when executeScript lacks documentId, so stale refs are caught by comparing the frame url. */
  documentIds: boolean;
  /** False when chrome.tabs.group is missing: no tab groups. */
  groups: boolean;
  /** True when the optional tabGroups permission is granted, so groups can get a title and a color. */
  groupStyle: boolean;
  /** Random id of the browser session, new after every browser restart. Group ids are valid for one session only. Absent from an old extension. */
  browserSession?: string;
}

/** What an old extension (no `caps` method) is assumed to be. */
export const DEFAULT_CAPS: Caps = { browser: "chromium", debugger: true, documentIds: true, groups: false, groupStyle: false };

/** Tolerant parse of a `caps` reply; anything unusable counts as the default. */
export function normalizeCaps(raw: unknown): Caps {
  const r = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  return {
    browser: typeof r["browser"] === "string" && r["browser"] ? r["browser"] : DEFAULT_CAPS.browser,
    debugger: typeof r["debugger"] === "boolean" ? r["debugger"] : DEFAULT_CAPS.debugger,
    documentIds: typeof r["documentIds"] === "boolean" ? r["documentIds"] : DEFAULT_CAPS.documentIds,
    groups: typeof r["groups"] === "boolean" ? r["groups"] : DEFAULT_CAPS.groups,
    groupStyle: typeof r["groupStyle"] === "boolean" ? r["groupStyle"] : DEFAULT_CAPS.groupStyle,
    ...(typeof r["browserSession"] === "string" && r["browserSession"] ? { browserSession: r["browserSession"] } : {}),
  };
}

export const noDebugger = (browser: string): string => `not supported in ${browser}: needs the debugger API`;

/** What a profile answers when its browser cannot group tabs; the same line from the extension, the osa driver and the daemon. */
export const GROUPS_NOT_SUPPORTED = "error NOT_SUPPORTED. hint: tab groups need Chrome, Brave or Firefox with tab group support";
/** Dia exposes chrome.tabs.group but rejects it for extension calls ("Tab not found for session ID"), checked 2026-12-23. */
export const GROUPS_DIA = "error NOT_SUPPORTED. hint: Dia rejects the extension tab group API; use Chrome or Brave for groups";
/** An extension older than the daemon has no tab_group method or reports no browser session. */
export const GROUPS_RELOAD = "error NOT_SUPPORTED. hint: run tabhand reload-extension";
export const groupNotFound = (name: string): string => `error NOT_FOUND. hint: no group named ${name} in this browser session`;
export const GROUPS_STYLE_HINT = "color needs tab group permission: open the tabhand popup and click Grant tab groups";

/** Reserved profile label of the Safari osa driver. */
export const SAFARI = "safari";
