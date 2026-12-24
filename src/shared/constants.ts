/** Plain constants shared with the content script and popup; keep zod out of this file so those bundles stay small. */
export const LABEL_MAX = 64;
export const WAIT_DEFAULT_MS = 10_000;
export const WAIT_MAX_MS = 60_000;
export const OBSERVE_DEFAULT_MS = 5000;
export const OBSERVE_MAX_MS = 30_000;
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
/** The value of a `date` step: `YYYY-MM-DD`, or `YYYY-MM` for a month picker. Shape only; the date itself is checked in the extension. */
export const DATE_VALUE = /^(\d{4})-(\d{2})(?:-(\d{2}))?$/;

export const DEFAULT_READ_CHARS = 20_000;
export const OUTLINE_CAP = 40_000;
export const MAX_FIELDS = 500;
/** Compact JSON size cap for all merged fields; keeps pretty-printed form_fields output well under 400 KB. */
export const MAX_FIELDS_CHARS = 150_000;
export const MAX_OUTLINE_NODES = 3000;
export const NO_PAGE_ACCESS =
  "tabhand has no page access: open the tabhand popup and click Grant page access";
export const NO_CONTROLS_HINT = "no form controls found; the page may still be loading";

/** Colors chrome.tabGroups accepts. */
export const GROUP_COLORS = ["grey", "blue", "red", "yellow", "green", "pink", "purple", "cyan", "orange"] as const;
export type GroupColor = (typeof GROUP_COLORS)[number];
/** Limits of one tab group call: the extension enforces them, and the daemon checks them before it opens any tab. */
export const GROUP_NAME_MAX = 200;
export const GROUP_TABS_MAX = 500;

export const DEFAULT_PORT = 18765;
export const DEFAULT_MCP_PORT = 18766;
export const AUTH_CLOSE_CODE = 4401;
export const HANDSHAKE_TIMEOUT_CLOSE_CODE = 4408;
export const REPLACED_CLOSE_CODE = 4409;

/** Returns the port for a decimal string in 1..65535, else null. */
export function parsePort(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return n >= 1 && n <= 65535 ? n : null;
}
