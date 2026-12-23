import type { Caps } from "../shared/caps.js";

interface NavigatorLike {
  userAgentData?: { brands?: { brand: string }[] };
  userAgent?: string;
}

/** Brand names win over the userAgent text: Dia reports plain Chrome in the userAgent but not always in brands, so both are searched. */
export function detectBrowser(nav: NavigatorLike): string {
  const text = [...(nav.userAgentData?.brands ?? []).map((b) => b.brand), nav.userAgent ?? ""].join(" ").toLowerCase();
  if (/firefox/.test(text)) return "firefox";
  if (/\bdia\b/.test(text)) return "dia";
  if (/brave/.test(text)) return "brave";
  if (/\bedg(e|a|ios)?\b|microsoft edge/.test(text)) return "edge";
  if (/chrom/.test(text)) return "chrome";
  return "other";
}

/**
 * `debugger` is feature-detected. `documentIds` starts as an assumption and becomes a fact after the first
 * executeScript result: pass `seen` once a result is known to carry (or lack) a documentId. `groupStyle` and `browserSession` need async calls, so the caller adds them.
 */
export function computeCaps(nav: NavigatorLike, api: { debugger?: { attach?: unknown }; tabs?: { group?: unknown } }, seen?: boolean): Omit<Caps, "browserSession"> {
  const browser = detectBrowser(nav);
  return {
    browser,
    debugger: typeof api.debugger?.attach === "function",
    documentIds: seen ?? browser !== "firefox",
    groups: typeof api.tabs?.group === "function",
    groupStyle: false,
  };
}
