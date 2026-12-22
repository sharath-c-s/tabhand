/** `read <url>` over plain HTTP. Loaded lazily by the daemon on the first URL read so idle memory and startup do not pay for it. */
import { lookup as dnsLookup } from "node:dns/promises";
import { VERSION } from "../../shared/build-id.js";
import { BLOCK_COOLDOWN_MS, RETRY_CAP_MS, errorForStatus, isChallenge, isEmptyShell, isLoginRedirect } from "./classify.js";
import { isReddit, matchFast } from "./fast.js";
import type { FastPlan } from "./fast.js";
import { WebError } from "./web-error.js";
import type { WebCode } from "./web-error.js";
import { guardUrl } from "./guard.js";
import type { Lookup } from "./guard.js";
import { htmlToText } from "./html.js";
import { nodeTransport } from "./transport.js";
import type { Transport } from "./transport.js";

const MAX_BYTES = 2 * 1024 * 1024;
const DEADLINE_MS = 15_000;
const MAX_HOPS = 5;
const MAX_ACTIVE = 4;
const MAX_PER_HOST = 2;

export interface WebDeps {
  lookup: Lookup;
  transport: Transport;
  now: () => number;
  maxBytes: number;
  deadlineMs: number;
  userAgent: string;
}

export type WebOutcome = { ok: true; status: number; url: string; markdown: boolean; text: string; /** Names a fast path; replaces `http <status>` on the first line. */ via?: string; /** A line the caller prints outside the untrusted wrapper. */ note?: string } | { ok: false; code: WebCode; line: string };

const HINTS: Record<WebCode, string> = {
  BLOCKED: "tabhand open <url> --read text",
  NEED_LOGIN: "tabhand open <url> --read text",
  EMPTY: "tabhand open <url> --read text",
  RATE_LIMITED: "this host asked for fewer requests; try again later",
  COOLDOWN: "this host is cooling down; try again later or use tabhand open <url> --read text",
  NOT_TEXT: "only text pages can be read over http",
  TOO_LARGE: "the page is over 2 MB",
  TIMEOUT: "the server did not finish within 15 s",
  NOT_FOUND: "the server answered not found, or the host does not exist",
  UNSAFE_URL: "use tabhand open <url> --read text for local pages",
  UNREACHABLE: "check the URL or network; tabhand open <url> --read text",
};

const shellQuote = (s: string): string => `'${s.split("'").join("'\\''")}'`;

/** Puts the shell-quoted url where the hint says `<url>`. Split and join, so `$&` and the like in a url stay literal. */
const fillHint = (hint: string, url: string): string => hint.split("<url>").join(shellQuote(url));

interface ErrorLineOptions {
  /** COOLDOWN: seconds left. */
  retryInS?: number | undefined;
  /** Replaces the fixed hint. */
  hint?: string | undefined;
  /** An errno code, shown in parentheses after the code. */
  detail?: string | undefined;
}

/** One line, fixed text only: `error <CODE>[ (<errno>)]. hint: <text>`. COOLDOWN adds the seconds left. */
function errorLine(code: WebCode, url: string, o: ErrorLineOptions = {}): string {
  const hint = fillHint(o.hint ?? HINTS[code], url);
  return `error ${code}${o.detail ? ` (${o.detail})` : ""}. hint: ${hint}${code === "COOLDOWN" && o.retryInS !== undefined ? ` (${o.retryInS} s left)` : ""}`;
}

const MAX_FAST_CHARS = 80_000;
const REDDIT_HINT = "reddit needs a browser: tabhand open <url> --read text";

const TEXT_TYPE = /^(?:text\/[\w.+-]+|application\/(?:json|xml|xhtml\+xml)|application\/[\w.+-]+\+(?:json|xml))$/;
/** Fast-path requests also accept the GitHub API media types, such as `application/vnd.github.raw`. */
const FAST_TYPE = /^application\/vnd\.github(?:\.[\w-]+)*(?:\+json)?$/;

/** Failures that carry no WebError: a deadline is a timeout, anything else is a network failure named by its errno code only, never its message. */
function toWebError(e: unknown, deadline: AbortSignal): WebError {
  if (e instanceof WebError) return e;
  if (deadline.aborted) return new WebError("TIMEOUT");
  const code = (e as { code?: unknown } | null)?.code;
  return new WebError("UNREACHABLE", { detail: typeof code === "string" && /^[A-Z][A-Z0-9_]{1,40}$/.test(code) ? code : undefined });
}

/** Remembers which host a cooldown belongs to. */
const hostOfError = new WeakMap<WebError, string>();
function attachHost(e: WebError, url: URL): WebError {
  hostOfError.set(e, url.hostname);
  return e;
}

function decode(bytes: Uint8Array, contentType: string): string {
  const charset = /charset\s*=\s*"?([\w.:-]+)/i.exec(contentType)?.[1] ?? "utf-8";
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

/** Rejects when the signal aborts; the promise itself cannot be cancelled (dns), its result is ignored. */
function raceAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = (): void => reject(new WebError("TIMEOUT"));
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/** Counts running fetches overall and per host; a call over a limit waits in order instead of failing. */
function createLimiter(maxActive: number, maxPerHost: number) {
  let active = 0;
  const perHost = new Map<string, number>();
  const waiting: { host: string; go: () => void }[] = [];
  const free = (host: string): boolean => active < maxActive && (perHost.get(host) ?? 0) < maxPerHost;
  const take = (host: string): void => {
    active++;
    perHost.set(host, (perHost.get(host) ?? 0) + 1);
  };
  function pump(): void {
    for (let i = 0; i < waiting.length; ) {
      const w = waiting[i]!;
      if (free(w.host)) {
        waiting.splice(i, 1);
        take(w.host);
        w.go();
      } else i++;
    }
  }
  return async function run<T>(host: string, fn: () => Promise<T>): Promise<T> {
    if (free(host) && waiting.length === 0) take(host);
    else await new Promise<void>((go) => (waiting.push({ host, go }), pump()));
    try {
      return await fn();
    } finally {
      active--;
      const n = (perHost.get(host) ?? 1) - 1;
      if (n <= 0) perHost.delete(host);
      else perHost.set(host, n);
      pump();
    }
  };
}

export function createWebReader(overrides: Partial<WebDeps> = {}): (url: string) => Promise<WebOutcome> {
  const deps: WebDeps = {
    lookup: (host) => dnsLookup(host, { all: true, verbatim: true }),
    transport: nodeTransport,
    now: Date.now,
    maxBytes: MAX_BYTES,
    deadlineMs: DEADLINE_MS,
    userAgent: `tabhand/${VERSION} (+https://github.com/sharath-c-s/tabhand)`,
    ...overrides,
  };
  const limit = createLimiter(MAX_ACTIVE, MAX_PER_HOST);
  const cooldowns = new Map<string, number>();

  const checkCooldown = (host: string): void => {
    const until = cooldowns.get(host);
    if (until === undefined) return;
    const left = until - deps.now();
    if (left <= 0) cooldowns.delete(host);
    else throw new WebError("COOLDOWN", { retryInS: Math.ceil(left / 1000) });
  };

  async function readAll(body: AsyncIterable<Uint8Array>, hop: AbortController, deadline: AbortSignal): Promise<Uint8Array> {
    const chunks: Uint8Array[] = [];
    let n = 0;
    const drain = async (): Promise<void> => {
      for await (const c of body) {
        n += c.length;
        if (n > deps.maxBytes) throw new WebError("TOO_LARGE");
        chunks.push(c);
      }
    };
    try {
      await raceAbort(drain(), deadline);
    } catch (e) {
      hop.abort();
      throw toWebError(e, deadline);
    }
    return Buffer.concat(chunks);
  }

  /** Runs one hop with its own abort controller, so dropping a redirect body closes only that socket. */
  async function fetchHop(url: URL, deadline: AbortController, fast?: { accept: string }): Promise<{ done: Extract<WebOutcome, { ok: true }> } | { next: URL }> {
    checkCooldown(url.hostname);
    const pin = await raceAbort(guardUrl(url, deps.lookup), deadline.signal);
    const hop = new AbortController();
    deadline.signal.addEventListener("abort", () => hop.abort(), { once: true });
    try {
      let res;
      try {
        res = await raceAbort(
          deps.transport({ url, pin, signal: hop.signal, headers: { "user-agent": deps.userAgent, accept: fast?.accept ?? "text/markdown, text/html;q=0.9, */*;q=0.1", "accept-encoding": "gzip, deflate, br" } }),
          deadline.signal,
        );
      } catch (e) {
        throw toWebError(e, deadline.signal);
      }
      const loc = res.headers["location"];
      if ([301, 302, 303, 307, 308].includes(res.status) && loc) {
        let next: URL;
        try {
          next = new URL(loc, url);
        } catch {
          throw new WebError("UNSAFE_URL");
        }
        if (isLoginRedirect(url, next)) throw new WebError("NEED_LOGIN");
        return { next };
      }
      if (fast && res.status === 403 && res.headers["x-ratelimit-remaining"] === "0") {
        const reset = Number(res.headers["x-ratelimit-reset"]) * 1000 - deps.now();
        throw attachHost(new WebError("RATE_LIMITED", { cooldownMs: Number.isFinite(reset) && reset > 0 ? Math.min(reset, RETRY_CAP_MS) : BLOCK_COOLDOWN_MS }), url);
      }
      const bad = errorForStatus(res.status, res.headers, deps.now());
      const ctype = (res.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
      const enc = (res.headers["content-encoding"] ?? "identity").toLowerCase().trim();
      const html = !fast && (ctype === "text/html" || ctype === "application/xhtml+xml");
      // only a 403 or 503 HTML body is read, because it may be a challenge page; any other error body is dropped unread
      if (bad && !(html && (res.status === 403 || res.status === 503))) throw attachHost(bad, url);
      if (!(TEXT_TYPE.test(ctype) || (fast && FAST_TYPE.test(ctype))) || !["identity", "gzip", "x-gzip", "deflate", "br"].includes(enc)) throw new WebError("NOT_TEXT");
      if (Number(res.headers["content-length"]) > deps.maxBytes) throw new WebError("TOO_LARGE");
      const raw = decode(await readAll(res.body, hop, deadline.signal), res.headers["content-type"] ?? "");
      const ok = (text: string, markdown = false) => ({ done: { ok: true as const, status: res.status, url: url.href, markdown, text } });
      if (fast) return ok(raw);
      if (html) {
        const page = htmlToText(raw);
        if (isChallenge(res.status, res.headers, raw, page.title)) throw attachHost(new WebError("BLOCKED", { cooldownMs: BLOCK_COOLDOWN_MS }), url);
        if (bad) throw attachHost(bad, url);
        if (isEmptyShell(raw.length, page.text)) throw new WebError("EMPTY");
        return ok(page.text);
      }
      if (ctype === "application/json" || ctype.endsWith("+json")) {
        try {
          return ok(JSON.stringify(JSON.parse(raw), null, 2));
        } catch {
          // not valid JSON after all: return it as sent
        }
      }
      return ok(raw, ctype === "text/markdown");
    } finally {
      hop.abort();
    }
  }

  async function fetchFollowingRedirects(start: URL, deadline: AbortController, fast?: { accept: string }): Promise<Extract<WebOutcome, { ok: true }>> {
    let url = start;
    for (let n = 0; ; n++) {
      const r = await fetchHop(url, deadline, fast);
      if ("done" in r) return r.done;
      if (n >= MAX_HOPS) throw new WebError("BLOCKED");
      url = r.next;
    }
  }

  /** Runs a fast path's requests in order. Undefined means the answer did not render and the plain read should run instead. */
  async function runFast(start: URL, plan: FastPlan, deadline: AbortController): Promise<Extract<WebOutcome, { ok: true }> | undefined> {
    const bodies: string[] = [];
    for (const req of plan.requests) {
      const u = new URL(req.url);
      bodies.push((await fetchFollowingRedirects(u, deadline, { accept: req.accept ?? "application/json" })).text);
    }
    let text: string;
    try {
      text = plan.render(bodies);
    } catch (e) {
      if (e instanceof WebError) throw e;
      return undefined;
    }
    if (text.length > MAX_FAST_CHARS) text = `${text.slice(0, MAX_FAST_CHARS)}\n[cut at ${MAX_FAST_CHARS} characters]`;
    return { ok: true, status: 200, url: start.href, markdown: false, text, via: plan.name };
  }

  const loggedFallbacks = new Set<string>();

  return async (input) => {
    let start: URL;
    try {
      start = new URL(input);
    } catch {
      return { ok: false, code: "UNSAFE_URL", line: errorLine("UNSAFE_URL", input) };
    }
    const plan = matchFast(start);
    const fail = (e: WebError): WebOutcome => {
      const hint = e.hint ?? plan?.hints?.[e.code as "NOT_FOUND"];
      return { ok: false, code: e.code, line: errorLine(e.code, start.href, { retryInS: e.retryInS, hint, detail: e.detail }) };
    };
    if (isReddit(start.hostname)) return fail(new WebError("BLOCKED", { hint: REDDIT_HINT }));
    try {
      return await limit(start.hostname, async () => {
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), deps.deadlineMs);
        try {
          let note: string | undefined;
          if (plan) {
            const fast = await runFast(start, plan, ac);
            if (fast) return fast;
            note = `note: ${plan.name} fast path failed, used plain http`;
            if (!loggedFallbacks.has(plan.name)) {
              loggedFallbacks.add(plan.name);
              console.error(`tabhand: ${plan.name} fast path failed, used plain http`);
            }
          }
          const plain = await fetchFollowingRedirects(start, ac);
          return note ? { ...plain, note } : plain;
        } finally {
          clearTimeout(timer);
          ac.abort();
        }
      });
    } catch (e) {
      // anything that is not a WebError is a bug or a failure with no typed cause: still one error line, never a raw exception
      const err = e instanceof WebError ? e : new WebError("UNREACHABLE");
      if (err.cooldownMs !== undefined) cooldowns.set(hostOfError.get(err) ?? start.hostname, deps.now() + err.cooldownMs);
      return fail(err);
    }
  };
}
