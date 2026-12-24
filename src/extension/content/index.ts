import { BUILD_ID } from "../../shared/build-id.js";
import { DEFAULT_READ_CHARS } from "../../shared/constants.js";
import { buildFields, buildOutline, createRefState, extractText } from "./dom.js";
import type { RefState } from "./dom.js";
import {
  NOT_NATIVE, clickEl, dateInfo, dateSet, fillEl, findOption, focusEl, isFailure, isFocusInFieldOrCalendar, markEl, optionCenter, optionState, pointerClick, probe, readBack, readChoice, selectOption, setChecked, blockSubmits, dispatchSyntheticKey, watchPage,
  unmarkEl, uploadEl,
} from "./act.js";
import { calendarNodes, openCalendar, setPicker } from "./calendar.js";
import { waitForQuiet } from "./settle.js";

interface TabhandApi {
  /** Build that installed this script; background reinjects when it differs. */
  build?: string;
  state: RefState;
  run(cmd: string, args: unknown): Promise<unknown>;
}

declare global {
  // eslint-disable-next-line no-var
  var __tabhand: TabhandApi | undefined;
}

/** Commands that read the page and so wait for it to stop changing; act commands and probe run at once. */
const READ_COMMANDS: ReadonlySet<string> = new Set(["snapshot", "form_fields", "read_text"]);

const handlers: Record<string, (args: unknown, state: RefState) => unknown> = {
  snapshot: (args, state) => ({ url: location.href, nodes: buildOutline(state, document.body ?? document, { hrefs: (args as { hrefs?: boolean } | null)?.hrefs === true, calendar: calendarNodes }) }),
  form_fields: (_args, state) => {
    let truncated = false;
    const fields = buildFields(state, document.body ?? document, { onTruncate: () => (truncated = true) });
    return { url: location.href, fields, ...(truncated ? { truncated } : {}) };
  },
  read_text: (args) => {
    const max = (args as { maxChars?: number } | null)?.maxChars ?? DEFAULT_READ_CHARS;
    return { url: location.href, text: extractText(document, max) };
  },
  fill: (a, state) => fillEl(state, a as Parameters<typeof fillEl>[1]),
  focus: (a, state) => focusEl(state, a as Parameters<typeof focusEl>[1]),
  readback: (a, state) => readBack(state, a as Parameters<typeof readBack>[1]),
  select: (a, state) => {
    const r = selectOption(state, a as Parameters<typeof selectOption>[1]);
    return isFailure(r) && r.error === NOT_NATIVE ? { notNative: true } : r;
  },
  findOption: (a, state) => findOption(state, a as Parameters<typeof findOption>[1]),
  pointerClick: (a, state) => pointerClick(state, a as Parameters<typeof pointerClick>[1]),
  optionCenter: (a, state) => optionCenter(state, a as Parameters<typeof optionCenter>[1]),
  optionState: (a, state) => optionState(state, a as Parameters<typeof optionState>[1]),
  readChoice: (a, state) => readChoice(state, a as Parameters<typeof readChoice>[1]),
  check: (a, state) => setChecked(state, a as Parameters<typeof setChecked>[1]),
  click: (a, state) => clickEl(state, a as Parameters<typeof clickEl>[1]),
  upload: (a, state) => uploadEl(state, a as Parameters<typeof uploadEl>[1]),
  mark: (a, state) => markEl(state, a as Parameters<typeof markEl>[1]),
  unmark: (a, state) => unmarkEl(state, a as Parameters<typeof unmarkEl>[1]),
  dateInfo: (a, state) => dateInfo(state, a as Parameters<typeof dateInfo>[1]),
  dateSet: (a, state) => dateSet(state, a as Parameters<typeof dateSet>[1]),
  calendar: (a, state) => openCalendar(state, a as Parameters<typeof openCalendar>[1]),
  focusInField: (a, state) => isFocusInFieldOrCalendar(state, a as Parameters<typeof isFocusInFieldOrCalendar>[1]),
  blockSubmits: (a) => blockSubmits(a as Parameters<typeof blockSubmits>[0]),
  watchPage: (a) => watchPage(a as Parameters<typeof watchPage>[0]),
  key: (a) => dispatchSyntheticKey(a as Parameters<typeof dispatchSyntheticKey>[0]),
  setPicker: (a, state) => setPicker(state, a as Parameters<typeof setPicker>[1]),
  probe: (a) => probe(a as Parameters<typeof probe>[0]),
};

// Own-property check: a page element named __tabhand shows up on window without being one.
// Re-injection always installs the current run() but keeps the ref state, so a reloaded extension never runs stale logic.
const prev = typeof globalThis.__tabhand?.run === "function" && Object.hasOwn(globalThis, "__tabhand") ? globalThis.__tabhand : undefined;
// Reuse in place: copying `next` would fork the counter while byRef/byEl stay shared, reissuing ids.
const state: RefState = prev?.state ?? createRefState();
state.passwords ??= new WeakSet();
const api: TabhandApi = {
  build: BUILD_ID,
  state,
  async run(cmd, args) {
    const handler = Object.hasOwn(handlers, cmd) ? handlers[cmd] : undefined;
    if (!handler) throw new Error(`unknown content command: ${cmd}`);
    if (READ_COMMANDS.has(cmd)) await waitForQuiet(document.documentElement);
    return handler(args, state);
  },
};
Object.defineProperty(globalThis, "__tabhand", { value: api, configurable: true });
