/** The keys `tabhand config` may touch. The search backend names and default come from the `BACKENDS` table in the search module. */
import { BACKEND_NAMES, DEFAULT_BACKEND, SEARXNG_URL_MESSAGE } from "./web/search.js";


export interface ConfigKey {
  key: string;
  /** Shown when the row is unset. */
  default?: string;
  /** Printed masked. */
  secret?: boolean;
  /** Returns the cleaned value or throws a one-line message. */
  check(value: string): string;
}

const oneOf = (name: string, allowed: readonly string[]) => (v: string): string => {
  const x = v.trim().toLowerCase();
  if (!allowed.includes(x)) throw new Error(`${name} takes ${allowed.join("|")}, got "${v}"`);
  return x;
};

function searxngUrl(v: string): string {
  let u: URL;
  try {
    u = new URL(v.trim());
  } catch {
    throw new Error(SEARXNG_URL_MESSAGE);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error(SEARXNG_URL_MESSAGE);
  return u.href.replace(/\/+$/, "");
}

function braveKey(v: string): string {
  if (/\s/.test(v.trim())) throw new Error("search.brave_key must not contain spaces");
  return v.trim();
}

export const CONFIG_KEYS: ConfigKey[] = [
  { key: "search.backend", default: DEFAULT_BACKEND, check: oneOf("search.backend", BACKEND_NAMES) },
  { key: "search.searxng_url", check: searxngUrl },
  { key: "search.tab_engine", default: "google", check: oneOf("search.tab_engine", ["google", "duckduckgo"]) },
  { key: "search.brave_key", secret: true, check: braveKey },
];

/** `****` plus the last four characters of a longer secret; short secrets show only the stars. */
export const maskSecret = (v: string): string => (v.length > 8 ? `****${v.slice(-4)}` : "****");
