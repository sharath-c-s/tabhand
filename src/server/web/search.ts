/** `search <query>`: one request to a configured backend, parsed into `title | url` plus a snippet. The `BACKENDS` table is the only list of backends: config-keys, search and doctor all read it. */
import { clip } from "../render.js";

export type SearchCode = "RATE_LIMITED" | "TIMEOUT" | "NEED_SETUP" | "BLOCKED" | "UNREACHABLE";

export interface SearchItem {
  title: string;
  url: string;
  snippet: string;
}

export type SearchOutcome = { ok: true; items: SearchItem[] } | { ok: false; code: SearchCode; line: string };

export interface SearchDeps {
  fetch: typeof fetch;
  /** Reads a config key such as `search.backend`; undefined when unset. */
  setting: (key: string) => string | undefined;
  timeoutMs: number;
  maxBytes: number;
}

/** The url the shipped docker sidecar listens on; every hint and example uses it. */
export const SEARXNG_SIDECAR_URL = "http://127.0.0.1:8888";
export const SEARXNG_URL_MESSAGE = `search.searxng_url needs a full http(s) url, for example ${SEARXNG_SIDECAR_URL}`;

const EXA_URL = "https://mcp.exa.ai/mcp";
const BRAVE_URL = "https://api.search.brave.com/res/v1/web/search";
export const SEARCH_DEFAULT_LIMIT = 5;
export const SEARCH_MAX_LIMIT = 10;
const TITLE_CLIP = 80;
const SNIPPET_CLIP = 200;
const DOCTOR_TIMEOUT_MS = 3000;
const SETUP_HINT = "run `tabhand setup search`";

/** Shown by `search --tab` when the page held no result links at all. */
export const TAB_EMPTY_LINE =
  "error EMPTY. hint: the search page showed no result links (consent or bot check page, or an extension older than this daemon: run tabhand reload-extension); open it with tabhand open '<search url>'";

/** Fixed text per code: nothing from the response, the query or the config is echoed. */
const HINTS = {
  RATE_LIMITED: () => `the search backend limit was reached; wait and retry, or switch with: ${switchHint()}`,
  TIMEOUT: () => "the search backend did not answer within 15 s",
  UNREACHABLE: () => `the search backend failed or answered something unreadable; retry, or switch with: ${switchHint()}`,
  BLOCKED: () => "the search backend refused the request",
  NEED_SETUP: () => switchHint(),
} satisfies Record<SearchCode, () => string>;

const fail = (code: SearchCode, hint: string): SearchOutcome => ({ ok: false, code, line: `error ${code}. hint: ${hint}` });

/** A search failure: a code, plus the exact hint when the backend has a more specific one than the code's default. */
class SearchError extends Error {
  constructor(
    readonly code: SearchCode,
    readonly hint?: string,
  ) {
    super(code);
  }
}

/** Status to code: 429 is a limit, 401 and 403 a refusal, anything else non-2xx is a failure. */
function codeForStatus(status: number): Exclude<SearchCode, "NEED_SETUP" | "TIMEOUT"> {
  if (status === 429) return "RATE_LIMITED";
  if (status === 401 || status === 403) return "BLOCKED";
  return "UNREACHABLE";
}

/** Reads the body up to the cap; a longer body is a failure, never a partial parse. */
async function readCapped(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return "";
  const chunks: Uint8Array[] = [];
  let n = 0;
  for await (const c of res.body as unknown as AsyncIterable<Uint8Array>) {
    n += c.length;
    if (n > maxBytes) throw new SearchError("UNREACHABLE");
    chunks.push(c);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/** One request under a single 15 s deadline that covers the body too. Redirects are not followed. */
async function fetchBackend(deps: SearchDeps, url: string, init: RequestInit): Promise<string> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), deps.timeoutMs);
  try {
    const res = await deps.fetch(url, { ...init, redirect: "manual", signal: ac.signal });
    if (res.status < 200 || res.status > 299) {
      await res.body?.cancel().catch(() => {});
      throw new SearchError(codeForStatus(res.status));
    }
    return await readCapped(res, deps.maxBytes);
  } catch (e) {
    if (e instanceof SearchError) throw e;
    throw new SearchError(ac.signal.aborted ? "TIMEOUT" : "UNREACHABLE");
  } finally {
    clearTimeout(timer);
    ac.abort();
  }
}

const toSearchItem = (title: unknown, url: unknown, snippet: unknown): SearchItem | undefined => {
  if (typeof url !== "string" || !/^https?:\/\/\S+$/i.test(url.trim())) return undefined;
  const text = (v: unknown): string => (typeof v === "string" ? v : "");
  return { title: clip(text(title).replace(/<[^>]*>/g, ""), TITLE_CLIP), url: url.trim(), snippet: clip(text(snippet).replace(/<[^>]*>/g, ""), SNIPPET_CLIP) };
};

const EXA_HEADER = /^(Title|URL|Published|Author):\s*(.*)$/;
const EXA_LIMIT = /\b429\b|rate[ _-]?limit|too many requests|\bquota\b|(?:usage|request|daily|monthly|free)[ _-]+limit|(?:credit|credits|balance).{0,40}(?:exhaust|deplet|insufficient|exceed|reach)|(?:out of|insufficient|exhausted).{0,20}credits?/i;

/** Splits Exa's `Title: / URL: / Published: / Author:` blocks; what follows the header lines is the snippet source. */
export function parseExaText(text: string): SearchItem[] {
  const items: SearchItem[] = [];
  for (const block of `\n${text.trim()}`.split(/\n(?=Title: )/)) {
    const lines = block.trim().split("\n");
    if (!lines[0]?.startsWith("Title:")) continue;
    const fields: Record<string, string> = {};
    let i = 0;
    for (; i < lines.length; i++) {
      const m = EXA_HEADER.exec(lines[i]!);
      if (!m) break;
      fields[m[1]!.toLowerCase()] = m[2]!.trim();
    }
    const body = lines.slice(i).filter((l) => !["Highlights:", "Text:"].includes(l.trim())).join(" ");
    const it = toSearchItem(fields["title"], fields["url"], body);
    if (it) items.push(it);
  }
  return items;
}

/** The JSON-RPC message of an MCP reply that is either plain JSON or server-sent events; the last `data:` payload wins. A JSON-RPC error is a failure. */
function exaMessage(raw: string): { result?: { content?: { type?: string; text?: string }[]; isError?: boolean } } {
  const payloads = raw.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim());
  let msg: { error?: { code?: unknown; message?: unknown }; result?: { content?: { type?: string; text?: string }[]; isError?: boolean } };
  try {
    msg = JSON.parse(payloads.at(-1) ?? raw);
  } catch {
    throw new SearchError("UNREACHABLE");
  }
  if (msg.error) throw new SearchError(msg.error.code === 429 || EXA_LIMIT.test(String(msg.error.message ?? "")) ? "RATE_LIMITED" : "UNREACHABLE");
  return msg;
}

function exaReplyText(raw: string): string {
  const msg = exaMessage(raw);
  const text = (msg.result?.content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n");
  if (msg.result?.isError) throw new SearchError(EXA_LIMIT.test(text) ? "RATE_LIMITED" : "UNREACHABLE");
  return text;
}

const EXA_HEADERS = { "content-type": "application/json", accept: "application/json, text/event-stream" };

async function searchExa(deps: SearchDeps, query: string, limit: number): Promise<SearchItem[]> {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "web_search_exa", arguments: { query, objective: query, numResults: limit } } });
  const text = exaReplyText(await fetchBackend(deps, EXA_URL, { method: "POST", headers: EXA_HEADERS, body }));
  const items = parseExaText(text);
  // an unrecognised non-empty answer is a broken backend, not "no results"
  if (!items.length && text.trim()) throw new SearchError("UNREACHABLE");
  return items;
}

/** The searxng base url from config, or the setup hint when it is missing. */
function searxngBase(deps: SearchDeps): string {
  const base = deps.setting("search.searxng_url");
  if (!base || !/^https?:\/\//i.test(base)) throw new SearchError("NEED_SETUP", `tabhand config set search.searxng_url ${SEARXNG_SIDECAR_URL}`);
  return base;
}

async function searchSearxng(deps: SearchDeps, query: string): Promise<SearchItem[]> {
  const u = new URL(searxngBase(deps));
  u.pathname = `${u.pathname.replace(/\/+$/, "")}/search`;
  u.searchParams.set("q", query);
  u.searchParams.set("format", "json");
  const data = parseJson(await fetchBackend(deps, u.href, { headers: { accept: "application/json" } })) as { results?: { title?: unknown; url?: unknown; content?: unknown }[] };
  return (Array.isArray(data.results) ? data.results : []).flatMap((r) => toSearchItem(r?.title, r?.url, r?.content) ?? []);
}

const braveKey = (deps: SearchDeps): string => {
  const key = deps.setting("search.brave_key");
  if (!key) throw new SearchError("NEED_SETUP", "tabhand config set search.brave_key <key>");
  return key;
};

async function searchBrave(deps: SearchDeps, query: string, limit: number): Promise<SearchItem[]> {
  const u = new URL(BRAVE_URL);
  u.searchParams.set("q", query);
  u.searchParams.set("count", String(limit));
  const data = parseJson(await fetchBackend(deps, u.href, { headers: { accept: "application/json", "x-subscription-token": braveKey(deps) } })) as { web?: { results?: { title?: unknown; url?: unknown; description?: unknown }[] } };
  return (Array.isArray(data.web?.results) ? data.web.results : []).flatMap((r) => toSearchItem(r?.title, r?.url, r?.description) ?? []);
}

function parseJson(raw: string): object {
  try {
    const v: unknown = JSON.parse(raw);
    if (v && typeof v === "object") return v;
  } catch {
    // falls through to the failure below
  }
  throw new SearchError("UNREACHABLE");
}

interface Backend {
  /** Hint for a 401 or 403. */
  blocked: () => string;
  run: (deps: SearchDeps, query: string, limit: number) => Promise<SearchItem[]>;
  /** A live-enough check that sends no query text. Resolves to a note after `ok`, or throws a SearchError. */
  doctor: (deps: SearchDeps) => Promise<string>;
}

/** Every search backend, by the name `search.backend` takes. Adding one is one entry here. `off` is the entry that always asks for setup. */
export const BACKENDS = {
  exa: {
    blocked: () => `the Exa endpoint refused the request; switch with: ${switchHint()}`,
    run: searchExa,
    doctor: async (deps) => {
      exaMessage(await fetchBackend(deps, EXA_URL, { method: "POST", headers: EXA_HEADERS, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }));
      return "";
    },
  },
  searxng: {
    blocked: () => `searxng refused the request; enable the json format under search.formats in its settings.yml, or check search.searxng_url`,
    run: (deps, query) => searchSearxng(deps, query),
    doctor: async (deps) => {
      const base = searxngBase(deps);
      try {
        await fetchBackend(deps, `${base.replace(/\/+$/, "")}/config`, { headers: { accept: "application/json" } });
      } catch (e) {
        if (e instanceof SearchError && (e.code === "UNREACHABLE" || e.code === "TIMEOUT")) throw new SearchError("NEED_SETUP", `searxng is not answering; ${SETUP_HINT}`);
        throw e;
      }
      return "";
    },
  },
  brave: {
    blocked: () => "Brave refused the key; check it: tabhand config set search.brave_key <key>",
    run: (deps, query, limit) => searchBrave(deps, query, limit),
    doctor: async (deps) => (braveKey(deps), " (key present, not checked)"),
  },
  off: {
    blocked: HINTS.BLOCKED,
    run: async () => {
      throw new SearchError("NEED_SETUP");
    },
    doctor: async () => "",
  },
} satisfies Record<string, Backend>;

export type BackendName = keyof typeof BACKENDS;
export const BACKEND_NAMES = Object.keys(BACKENDS) as BackendName[];
/** The backend used when `search.backend` is unset; config-keys, search and doctor all read this. */
export const DEFAULT_BACKEND: BackendName = "exa";

/** `exa|searxng|brave`: the names that run a search, for hints. */
function switchHint(): string {
  return `tabhand config set search.backend ${BACKEND_NAMES.filter((n) => n !== "off").join("|")}`;
}

/** An unknown stored name behaves like `off`. */
const backendFor = (name: string): Backend => (BACKENDS as Record<string, Backend | undefined>)[name] ?? BACKENDS.off;
const backendName = (setting: SearchDeps["setting"]): string => setting("search.backend") ?? DEFAULT_BACKEND;

function outcomeFor(backend: Backend, e: unknown): SearchOutcome {
  const err = e instanceof SearchError ? e : new SearchError("UNREACHABLE");
  return fail(err.code, err.hint ?? (err.code === "BLOCKED" ? backend.blocked() : HINTS[err.code]()));
}

/** The configured backend, or the reason there is none. Only `searxng` reads a URL from config and is exempt from the public-IP rule, because it is a local sidecar. */
export function createSearcher(overrides: Partial<SearchDeps> = {}): (query: string, limit?: number) => Promise<SearchOutcome> {
  const deps: SearchDeps = { fetch: (...a) => fetch(...a), setting: () => undefined, timeoutMs: 15_000, maxBytes: 1_000_000, ...overrides };
  return async (query, limit = SEARCH_DEFAULT_LIMIT) => {
    const n = Math.max(1, Math.min(SEARCH_MAX_LIMIT, limit));
    const backend = backendFor(backendName(deps.setting));
    try {
      return { ok: true, items: (await backend.run(deps, query, n)).slice(0, n) };
    } catch (e) {
      return outcomeFor(backend, e);
    }
  };
}

/** `N. title | url` then the snippet on the next line; the caller wraps it as untrusted. */
export function renderSearch(items: SearchItem[]): string {
  if (!items.length) return "no results";
  return items.map((it, i) => `${i + 1}. ${it.title || "(no title)"} | ${it.url}${it.snippet ? `\n   ${it.snippet}` : ""}`).join("\n");
}

/** The `search: <backend> ok|<problem>` line of doctor: one check under 3 s that never sends a query. Brave is never called, only its key is looked up. */
export async function searchDoctorLine(overrides: Partial<SearchDeps> = {}): Promise<string> {
  const deps: SearchDeps = { fetch: (...a) => fetch(...a), setting: () => undefined, maxBytes: 1_000_000, ...overrides, timeoutMs: DOCTOR_TIMEOUT_MS };
  const name = backendName(deps.setting);
  const backend = backendFor(name);
  try {
    return `search: ${name} ok${await backend.doctor(deps)}`;
  } catch (e) {
    const o = outcomeFor(backend, e);
    return `search: ${name} ${o.ok ? "" : o.line}`;
  }
}

const ENGINE_HOST = /(^|\.)(google\.[a-z.]+|duckduckgo\.com|gstatic\.com|googleusercontent\.com)$/i;
const OUTLINE_LINK = /^\s*\[[^\]]+\]\s+link\s+(".*")\s+href=(\S+)\s*$/;

/** Result links from a `snapshot` outline taken with hrefs: external http(s) only, a Google `/url?q=` wrapper unwrapped, one row per url. */
export function extractTabResults(outline: string, limit: number): SearchItem[] {
  const seen = new Set<string>();
  const items: SearchItem[] = [];
  for (const line of outline.split("\n")) {
    const m = OUTLINE_LINK.exec(line);
    if (!m) continue;
    let title: string;
    try {
      title = String(JSON.parse(m[1]!));
    } catch {
      continue;
    }
    // a clipped href (older extension) would send the reader to a wrong address
    if (m[2]!.endsWith("...") || (m[2]!.length === 300 && m[2]!.endsWith("~"))) continue;
    let u: URL;
    try {
      u = new URL(m[2]!);
      if (/(^|\.)google\.[a-z.]+$/i.test(u.hostname) && u.pathname === "/url") u = new URL(u.searchParams.get("q") ?? u.searchParams.get("url") ?? "");
    } catch {
      continue;
    }
    if ((u.protocol !== "http:" && u.protocol !== "https:") || ENGINE_HOST.test(u.hostname) || seen.has(u.href) || !title.trim()) continue;
    seen.add(u.href);
    const it = toSearchItem(title, u.href, "");
    if (it) items.push(it);
    if (items.length >= limit) break;
  }
  return items;
}

/** The page address the browser's own engine answers; `search.tab_engine` picks which. */
export const tabSearchUrl = (engine: string | undefined, query: string): string =>
  engine === "duckduckgo" ? `https://duckduckgo.com/?q=${encodeURIComponent(query)}` : `https://www.google.com/search?q=${encodeURIComponent(query)}`;
