/** The typed error every web read failure uses. */
export type WebCode = "BLOCKED" | "NEED_LOGIN" | "RATE_LIMITED" | "COOLDOWN" | "EMPTY" | "NOT_TEXT" | "TOO_LARGE" | "TIMEOUT" | "NOT_FOUND" | "UNSAFE_URL" | "UNREACHABLE";

export interface WebErrorOptions {
  /** Cooldown to start on the host that caused this error. */
  cooldownMs?: number | undefined;
  /** Seconds left, for COOLDOWN. */
  retryInS?: number | undefined;
  /** Replaces the fixed hint for this code, for a fast path that knows a better next step. */
  hint?: string | undefined;
  /** Shown in parentheses after the code: only an errno code string, never message text. */
  detail?: string | undefined;
}

export class WebError extends Error {
  readonly cooldownMs: number | undefined;
  readonly retryInS: number | undefined;
  readonly hint: string | undefined;
  readonly detail: string | undefined;

  constructor(
    readonly code: WebCode,
    options: WebErrorOptions = {},
  ) {
    super(code);
    this.cooldownMs = options.cooldownMs;
    this.retryInS = options.retryInS;
    this.hint = options.hint;
    this.detail = options.detail;
  }
}
