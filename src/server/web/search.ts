/** `search <query>`: one request to a configured backend, parsed into `title | url` plus a snippet. Loaded lazily by the daemon on the first search. */
import { clip } from "../render.js";

export type SearchCode = "RATE_LIMITED" | "TIMEOUT" | "NEED_SETUP" | "BLOCKED" | "UNREACHABLE";
export type SearchBackend = "exa" | "searxng" | "brave" | "off";
export const SEARCH_BACKENDS: readonly SearchBackend[] = ["exa", "searxng", "brave", "off"];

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

const EXA_URL = "https://mcp.exa.ai/mcp";
const BRAVE_URL = "https://api.search.brave.com/res/v1/web/search";
export const SEARCH_DEFAULT_LIMIT = 5;
export const SEARCH_MAX_LIMIT = 10;
const TITLE_CLIP = 80;
const SNIPPET_CLIP = 200;
const SWITCH = "tabhand config set search.backend exa|searxng|brave";

/** Fixed text per code and backend: nothing from the response, the query or the config is echoed. */
const HINTS = {
  RATE_LIMITED: `the search backend limit was reached; wait and retry, or switch with: ${SWITCH}`,
  TIMEOUT: "the search backend did not answer within 15 s",
  UNREACHABLE: `the search backend failed or answered something unreadable; retry, or switch with: ${SWITCH}`,
  BLOCKED: {
    exa: `the Exa endpoint refused the request; switch with: ${SWITCH}`,
    searxng: "searxng refused the request; enable the json format under search.formats in its settings.yml, or check search.searxng_url",
    brave: "Brave refused the key; check it: tabhand config set search.brave_key <key>",
  },
  NEED_SETUP: {
    off: SWITCH,
    searxng: "tabhand config set search.searxng_url http://127.0.0.1:8080",
    brave: "tabhand config set search.brave_key <key>",
  },
} as const;

const fail = (code: SearchCode, hint: string): SearchOutcome => ({ ok: false, code, line: `error ${code}. hint: ${hint}` });

class BackendError extends Error {
  constructor(readonly code: Exclude<SearchCode, "NEED_SETUP">) {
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
    if (n > maxBytes) throw new BackendError("UNREACHABLE");
    chunks.push(c);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/** One request under a single 15 s deadline that covers the body too. Redirects are not followed. */
async function request(deps: SearchDeps, url: string, init: RequestInit): Promise<string> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), deps.timeoutMs);
  try {
    const res = await deps.fetch(url, { ...init, redirect: "manual", signal: ac.signal });
    if (res.status < 200 || res.status > 299) {
      await res.body?.cancel().catch(() => {});
      throw new BackendError(codeForStatus(res.status));
    }
    return await readCapped(res, deps.maxBytes);
  } catch (e) {
    if (e instanceof BackendError) throw e;
    throw new BackendError(ac.signal.aborted ? "TIMEOUT" : "UNREACHABLE");
  } finally {
    clearTimeout(timer);
    ac.abort();
  }
}

const item = (title: unknown, url: unknown, snippet: unknown): SearchItem | undefined => {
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
    const it = item(fields["title"], fields["url"], body);
    if (it) items.push(it);
  }
  return items;
}

/** The text of an MCP reply that is either plain JSON or server-sent events; the last `data:` payload wins. */
function exaReplyText(raw: string): string {
  const payloads = raw.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim());
  let msg: { error?: { code?: unknown; message?: unknown }; result?: { content?: { type?: string; text?: string }[]; isError?: boolean } };
  try {
    msg = JSON.parse(payloads.at(-1) ?? raw);
  } catch {
    throw new BackendError("UNREACHABLE");
  }
  if (msg.error) throw new BackendError(msg.error.code === 429 || EXA_LIMIT.test(String(msg.error.message ?? "")) ? "RATE_LIMITED" : "UNREACHABLE");
  const text = (msg.result?.content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n");
  if (msg.result?.isError) throw new BackendError(EXA_LIMIT.test(text) ? "RATE_LIMITED" : "UNREACHABLE");
  return text;
}

async function exa(deps: SearchDeps, query: string, limit: number): Promise<SearchItem[]> {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "web_search_exa", arguments: { query, objective: query, numResults: limit } } });
  const text = exaReplyText(await request(deps, EXA_URL, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body }));
  const items = parseExaText(text);
  // an unrecognised non-empty answer is a broken backend, not "no results"
  if (!items.length && text.trim()) throw new BackendError("UNREACHABLE");
  return items;
}

async function searxng(deps: SearchDeps, base: string, query: string): Promise<SearchItem[]> {
  const u = new URL(base);
  u.pathname = `${u.pathname.replace(/\/+$/, "")}/search`;
  u.searchParams.set("q", query);
  u.searchParams.set("format", "json");
  const data = parseJson(await request(deps, u.href, { headers: { accept: "application/json" } })) as { results?: { title?: unknown; url?: unknown; content?: unknown }[] };
  return (Array.isArray(data.results) ? data.results : []).flatMap((r) => item(r?.title, r?.url, r?.content) ?? []);
}

async function brave(deps: SearchDeps, key: string, query: string, limit: number): Promise<SearchItem[]> {
  const u = new URL(BRAVE_URL);
  u.searchParams.set("q", query);
  u.searchParams.set("count", String(limit));
  const data = parseJson(await request(deps, u.href, { headers: { accept: "application/json", "x-subscription-token": key } })) as { web?: { results?: { title?: unknown; url?: unknown; description?: unknown }[] } };
  return (Array.isArray(data.web?.results) ? data.web.results : []).flatMap((r) => item(r?.title, r?.url, r?.description) ?? []);
}

function parseJson(raw: string): object {
  try {
    const v: unknown = JSON.parse(raw);
    if (v && typeof v === "object") return v;
  } catch {
    // falls through to the failure below
  }
  throw new BackendError("UNREACHABLE");
}

/** The configured backend, or the reason there is none. Only `searxng` reads a URL from config and is exempt from the public-IP rule, because it is a local sidecar. */
export function createSearch(overrides: Partial<SearchDeps> = {}): (query: string, limit?: number) => Promise<SearchOutcome> {
  const deps: SearchDeps = { fetch: (...a) => fetch(...a), setting: () => undefined, timeoutMs: 15_000, maxBytes: 1_000_000, ...overrides };
  return async (query, limit = SEARCH_DEFAULT_LIMIT) => {
    const n = Math.max(1, Math.min(SEARCH_MAX_LIMIT, limit));
    const backend = deps.setting("search.backend") ?? "exa";
    try {
      let items: SearchItem[];
      if (backend === "exa") items = await exa(deps, query, n);
      else if (backend === "searxng") {
        const base = deps.setting("search.searxng_url");
        if (!base || !/^https?:\/\//i.test(base)) return fail("NEED_SETUP", HINTS.NEED_SETUP.searxng);
        items = await searxng(deps, base, query);
      } else if (backend === "brave") {
        const key = deps.setting("search.brave_key");
        if (!key) return fail("NEED_SETUP", HINTS.NEED_SETUP.brave);
        items = await brave(deps, key, query, n);
      } else return fail("NEED_SETUP", HINTS.NEED_SETUP.off);
      return { ok: true, items: items.slice(0, n) };
    } catch (e) {
      const code = e instanceof BackendError ? e.code : "UNREACHABLE";
      return fail(code, code === "BLOCKED" ? HINTS.BLOCKED[backend as "exa" | "searxng" | "brave"] : HINTS[code]);
    }
  };
}

/** `N. title | url` then the snippet on the next line; the caller wraps it as untrusted. */
export function renderSearch(items: SearchItem[]): string {
  if (!items.length) return "no results";
  return items.map((it, i) => `${i + 1}. ${it.title || "(no title)"} | ${it.url}${it.snippet ? `\n   ${it.snippet}` : ""}`).join("\n");
}

const DOCTOR_TIMEOUT_MS = 3000;
const SETUP_HINT = "run `tabhand setup search`";

/** The `search: <backend> ok|<problem>` line of doctor: one live check under 3 s. Brave is never called, only its key is looked up. */
export async function doctorSearch(overrides: Partial<SearchDeps> = {}): Promise<string> {
  const setting = overrides.setting ?? (() => undefined);
  const backend = setting("search.backend") ?? "exa";
  if (backend === "off") return "search: off ok";
  if (backend === "brave") return setting("search.brave_key") ? "search: brave ok (key present, not checked)" : `search: brave error NEED_SETUP. hint: ${HINTS.NEED_SETUP.brave}`;
  const r = await createSearch({ ...overrides, timeoutMs: DOCTOR_TIMEOUT_MS })("tabhand", 1);
  if (r.ok) return `search: ${backend} ok`;
  if (backend === "searxng" && (r.code === "UNREACHABLE" || r.code === "TIMEOUT")) return `search: searxng error NEED_SETUP. hint: searxng is not answering; ${SETUP_HINT}`;
  return `search: ${backend} ${r.line}`;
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
    let u: URL;
    try {
      u = new URL(m[2]!);
      if (/(^|\.)google\.[a-z.]+$/i.test(u.hostname) && u.pathname === "/url") u = new URL(u.searchParams.get("q") ?? u.searchParams.get("url") ?? "");
    } catch {
      continue;
    }
    if ((u.protocol !== "http:" && u.protocol !== "https:") || ENGINE_HOST.test(u.hostname) || seen.has(u.href) || !title.trim()) continue;
    seen.add(u.href);
    const it = item(title, u.href, "");
    if (it) items.push(it);
    if (items.length >= limit) break;
  }
  return items;
}

/** The page address the browser's own engine answers; `search.tab_engine` picks which. */
export const tabSearchUrl = (engine: string | undefined, query: string): string =>
  engine === "duckduckgo" ? `https://duckduckgo.com/?q=${encodeURIComponent(query)}` : `https://www.google.com/search?q=${encodeURIComponent(query)}`;
