/** Block detection. It only labels a response; nothing here retries, changes identity or solves a challenge. */
import { WebError } from "./web-error.js";

export const BLOCK_COOLDOWN_MS = 10 * 60_000;
export const RETRY_CAP_MS = 60 * 60_000;
const EMPTY_MIN_RAW = 20_000;
const EMPTY_MAX_TEXT = 200;
/** Challenge pages are small; a normal page that merely embeds a captcha widget is larger. */
const CHALLENGE_MAX_RAW = 60_000;

const TITLES = [/^just a moment/i, /^attention required/i, /^access denied$/i, /^checking your browser/i, /^making sure you'?re not a bot/i, /^pardon our interruption/i, /^verify you are human/i, /^one more step/i];
const MARKERS = [/challenges\.cloudflare\.com/i, /cdn-cgi\/challenge-platform/i, /captcha-delivery\.com/i, /px-captcha/i, /\/\.within\.website\/x\/cmd\/anubis/i, /hcaptcha\.com\/1\/api/i, /Reference #\d+\.[0-9a-f.]+/i];
/** Bare vendor names: a blog post can mention them, so they count only on a challenge-like status. */
const WEAK_MARKERS = [/perimeterx/i, /anubis/i];
const CHALLENGE_STATUS = new Set([403, 429, 503]);

/** Seconds or HTTP date to milliseconds, capped at one hour; the default is ten minutes. */
export function retryAfterMs(value: string | undefined, now: number): number {
  if (value) {
    const s = value.trim();
    const ms = /^\d+$/.test(s) ? Number(s) * 1000 : Date.parse(s) - now;
    if (Number.isFinite(ms) && ms > 0) return Math.min(ms, RETRY_CAP_MS);
  }
  return BLOCK_COOLDOWN_MS;
}

/** Error for a response status, or undefined for a status that is fine to read. */
export function errorForStatus(status: number, headers: Record<string, string>, now: number): WebError | undefined {
  if (status === 429) return new WebError("RATE_LIMITED", { cooldownMs: retryAfterMs(headers["retry-after"], now) });
  if (status === 401 || status === 407) return new WebError("NEED_LOGIN");
  if (status === 403 || status === 503) return new WebError("BLOCKED", { cooldownMs: BLOCK_COOLDOWN_MS });
  if (status === 404 || status === 410) return new WebError("NOT_FOUND");
  if (status >= 400) return new WebError("BLOCKED");
  return undefined;
}

/** True when a Cloudflare, Akamai, DataDome, PerimeterX or Anubis challenge page came back. */
export function isChallenge(status: number, headers: Record<string, string>, rawHtml: string, title: string): boolean {
  if ((headers["cf-mitigated"] ?? "").toLowerCase() === "challenge") return true;
  if (TITLES.some((t) => t.test(title))) return true;
  if (rawHtml.length > CHALLENGE_MAX_RAW) return false;
  return MARKERS.some((m) => m.test(rawHtml)) || (CHALLENGE_STATUS.has(status) && WEAK_MARKERS.some((m) => m.test(rawHtml)));
}

/** True when the redirect leads from a normal page to a sign-in page. */
export function isLoginRedirect(from: URL, to: URL): boolean {
  const login = (u: URL): boolean => /^\/(?:login|signin|sign-in|auth)(?:\/|$)/i.test(u.pathname) || /^accounts\./i.test(u.hostname);
  return login(to) && !login(from);
}

/** A page with no text, or a large HTML body with almost none, is script-rendered and this rung cannot read it. */
export function isEmptyShell(rawLength: number, text: string): boolean {
  const n = text.trim().length;
  return n === 0 || (rawLength > EMPTY_MIN_RAW && n < EMPTY_MAX_TEXT);
}
