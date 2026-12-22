import { DEFAULT_READ_CHARS } from "../../shared/constants.js";
import { buildFields, buildOutline, createRefState, extractText } from "./dom.js";
import type { RefState } from "./dom.js";
import { NOT_NATIVE, clickEl, fillElSync, isFailure, probe, selectOption, setCheckedSync } from "./act.js";

declare global {
  // eslint-disable-next-line no-var
  var __tabhandSync: ((cmd: string, args: unknown) => string) | undefined;
  // eslint-disable-next-line no-var
  var __tabhandSyncState: RefState | undefined;
}

/**
 * Synchronous page engine for hosts that run one script and read its return value (Safari `do JavaScript`).
 * No settle wait and no async verification: every answer is a JSON string, and uncertain writes say `verified: false`.
 * Custom dropdowns, press and upload need trusted input and are not offered here.
 */
const handlers: Record<string, (args: unknown, state: RefState) => unknown> = {
  snapshot: (_a, state) => ({ url: location.href, nodes: buildOutline(state, document.body ?? document) }),
  form_fields: (_a, state) => {
    let truncated = false;
    const fields = buildFields(state, document.body ?? document, { onTruncate: () => (truncated = true) });
    return { url: location.href, fields, ...(truncated ? { truncated } : {}) };
  },
  read_text: (a) => ({ url: location.href, text: extractText(document, (a as { maxChars?: number } | null)?.maxChars ?? DEFAULT_READ_CHARS) }),
  fill: (a, state) => {
    const r = fillElSync(state, a as Parameters<typeof fillElSync>[1]);
    if (isFailure(r)) return r;
    return { via: "osa", verified: r.stuck, ...(r.note ? { note: r.note } : {}) };
  },
  select: (a, state) => {
    const r = selectOption(state, a as Parameters<typeof selectOption>[1]);
    if (isFailure(r)) return r.error === NOT_NATIVE ? { error: "custom dropdowns are not supported in safari (osa driver)" } : r;
    return { selected: true };
  },
  check: (a, state) => setCheckedSync(state, a as Parameters<typeof setCheckedSync>[1]),
  click: (a, state) => clickEl(state, a as Parameters<typeof clickEl>[1]),
  probe: (a) => probe(a as Parameters<typeof probe>[0]),
};

export function runSync(cmd: string, args: unknown): string {
  try {
    if (!/^https?:$/.test(location.protocol)) return JSON.stringify({ error: "only http(s) pages are allowed" });
    const handler = Object.hasOwn(handlers, cmd) ? handlers[cmd] : undefined;
    if (!handler) return JSON.stringify({ error: `unknown content command: ${cmd}` });
    // kept on globalThis so refs survive the next call: the bundle is sent again with every command
    const state = (globalThis.__tabhandSyncState ??= createRefState());
    state.passwords ??= new WeakSet();
    return JSON.stringify(handler(args, state));
  } catch (e) {
    return JSON.stringify({ error: e instanceof Error ? e.message : String(e) });
  }
}

Object.defineProperty(globalThis, "__tabhandSync", { value: runSync, configurable: true });
