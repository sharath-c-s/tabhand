/** The typed error every web read failure uses. */
export type WebCode = "BLOCKED" | "NEED_LOGIN" | "RATE_LIMITED" | "COOLDOWN" | "EMPTY" | "NOT_TEXT" | "TOO_LARGE" | "TIMEOUT" | "NOT_FOUND" | "UNSAFE_URL" | "UNREACHABLE";

export class WebError extends Error {
  constructor(
    readonly code: WebCode,
    /** Cooldown to start on the host that caused this error. */
    readonly cooldownMs?: number,
    /** Seconds left, for COOLDOWN. */
    readonly retryInS?: number,
    /** Replaces the fixed hint for this code, for a fast path that knows a better next step. */
    readonly hint?: string,
    /** Shown in parentheses after the code: only an errno code string, never message text. */
    readonly detail?: string,
  ) {
    super(code);
  }
}
