/** The keys `tabhand config` may touch. Static data, so the daemon can use it without loading the search module. */
export interface ConfigKey {
  key: string;
  /** Shown when the row is unset. */
  default?: string;
  /** Printed masked. */
  secret?: boolean;
  /** Returns the cleaned value or throws a one-line message. */
  check(value: string): string;
}

const oneOf = (name: string, allowed: string[]) => (v: string): string => {
  const x = v.trim().toLowerCase();
  if (!allowed.includes(x)) throw new Error(`${name} takes ${allowed.join("|")}, got "${v}"`);
  return x;
};

function httpUrl(v: string): string {
  let u: URL;
  try {
    u = new URL(v.trim());
  } catch {
    throw new Error("search.searxng_url needs a full http(s) url, for example http://127.0.0.1:8080");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("search.searxng_url needs a full http(s) url, for example http://127.0.0.1:8080");
  return u.href.replace(/\/+$/, "");
}

function braveKey(v: string): string {
  if (/\s/.test(v.trim())) throw new Error("search.brave_key must not contain spaces");
  return v.trim();
}

export const CONFIG_KEYS: ConfigKey[] = [
  { key: "search.backend", default: "exa", check: oneOf("search.backend", ["exa", "searxng", "brave", "off"]) },
  { key: "search.searxng_url", check: httpUrl },
  { key: "search.tab_engine", default: "google", check: oneOf("search.tab_engine", ["google", "duckduckgo"]) },
  { key: "search.brave_key", secret: true, check: braveKey },
  // reserved: nothing reads it yet
  { key: "fetch.escalate", default: "routed", check: oneOf("fetch.escalate", ["routed"]) },
];

/** `****` plus the last four characters of a longer secret; short secrets show only the stars. */
export const maskSecret = (v: string): string => (v.length > 8 ? `****${v.slice(-4)}` : "****");
