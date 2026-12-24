import { isClosedListbox, isVisible, refFor, resolveRef } from "./dom.js";
import type { OutlineNode, RefState } from "./dom.js";

/** Containers of the common pickers (ngb, mat, flatpickr, react-datepicker, air-datepicker, bootstrap-datepicker) and ARIA grids. */
const ROOT =
  "ngb-datepicker, mat-calendar, .flatpickr-calendar, .react-datepicker, .datepicker, .air-datepicker, .bootstrap-datetimepicker-widget, .ui-datepicker, .calendar, [role=grid]";
const CELL =
  "[role=gridcell], td, .flatpickr-day, .react-datepicker__day, .react-datepicker__month-text, .ngb-dp-day, .mat-calendar-body-cell, .air-datepicker-cell, span.month, .day";
const PICKER = "select, input[type=number], [role=combobox]";
const NAV = "button, [role=button], a[href], a[data-handler], .flatpickr-prev-month, .flatpickr-next-month, th.prev, th.next";
const OFF = /outside|other-?month|prev-?month|next-?month|\bold\b|\bnew\b|muted/i;
const MONTH = /^(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*$/i;
const PREV = /prev|^[<‹«←]$|chevron-left|arrow-left/i;
const NEXT = /next|^[>›»→]$|chevron-right|arrow-right/i;
const DAYLINK = "a, button, [role=button]";
const OFF_DAY = /disabled|unselectable/i;
/** A data grid with more cells than this is not a calendar; no scan reads more cells than this. */
const CELL_CAP = 500;

const norm = (s: string | null | undefined): string => (s ?? "").replace(/\s+/g, " ").trim();
const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)}...` : s);

export interface CalendarData {
  found: true;
  head: string;
  /** Month or year pickers: `sel` is the shown choice. */
  pickers: { ref: string; sel: string; label: string; role: string }[];
  prev?: { ref: string; label: string };
  next?: { ref: string; label: string };
  /** True when the cells are months, not days. */
  months: boolean;
  /** Cells of the shown month (or year); `t` is the cell text. */
  cells: { ref: string; t: string; dis?: true }[];
  /** Set when asked about a field: the field is the active element, references the calendar, or the calendar sits right under it. */
  own?: boolean;
}

/** Every match of `sel` in the document and its open shadow roots. */
function deepAll(root: ParentNode, sel: string): Element[] {
  const out = [...root.querySelectorAll(sel)];
  for (const host of root.querySelectorAll("*")) if (host.shadowRoot) out.push(...deepAll(host.shadowRoot, sel));
  return out;
}

/** The innermost element that carries the cell's text, since widgets attach their click handler there. */
function deepest(el: Element): Element {
  let cur = el;
  for (let next = cur.children[0]; cur.children.length === 1 && next && norm(next.textContent) === norm(cur.textContent); next = cur.children[0]) cur = next;
  return cur;
}

const disabled = (...els: Element[]): boolean =>
  els.some((e) => e.matches(":disabled") || e.getAttribute("aria-disabled") === "true" || OFF_DAY.test(e.getAttribute("class") ?? ""));

const optionTexts = (s: HTMLSelectElement): string[] => [...s.options].map((o) => norm(o.text));

/** "Month" or "Year" for a picker of a calendar, from its class, label or options; never from the text next to it. */
function pickerKind(p: Element): "Month" | "Year" | undefined {
  const hint = `${p.getAttribute("class") ?? ""} ${p.getAttribute("aria-label") ?? ""} ${p.getAttribute("title") ?? ""} ${p.getAttribute("name") ?? ""}`;
  if (/month/i.test(hint)) return "Month";
  if (/year/i.test(hint)) return "Year";
  if (!(p instanceof HTMLSelectElement)) return undefined;
  const o = optionTexts(p);
  if (o.filter((t) => MONTH.test(t)).length >= 12) return "Month";
  return o.length >= 3 && o.filter((t) => /^\d{4}$/.test(t)).length >= o.length * 0.8 ? "Year" : undefined;
}

function scan(state: RefState, root: Element): CalendarData | undefined {
  const found = root.querySelectorAll(CELL);
  if (found.length > CELL_CAP && root.matches("[role=grid]")) return undefined;
  const all: Element[] = [];
  for (const c of found) {
    if (all.length >= CELL_CAP) break;
    if (isVisible(c) && !c.querySelector(CELL)) all.push(c);
  }
  const dayLike = (c: Element): boolean => /^\d{1,2}$/.test(norm(c.textContent)) && !OFF.test(c.getAttribute("class") ?? "");
  let days = all.filter(dayLike);
  const months = all.filter((c) => MONTH.test(norm(c.textContent)));
  const full = (els: Element[]): boolean => {
    const n = els.map((c) => Number(norm(c.textContent)));
    return n.includes(1) && n.some((x) => x >= 28);
  };
  const monthMode = months.length >= 12;
  // pickers that draw days as plain links or buttons, with no cell markup
  if (!monthMode && !full(days)) days = [...root.querySelectorAll(DAYLINK)].filter((c) => isVisible(c) && dayLike(c));
  if (!monthMode && !full(days)) return undefined;
  // a page container is not a calendar: it holds text fields of its own
  if (root.querySelector("input:not([type=hidden]):not([type=number]), textarea")) return undefined;
  const cells = (monthMode ? months : days).map((c) => {
    const leaf = deepest(c);
    return { ref: refFor(state, leaf), t: norm(c.textContent), ...(disabled(c, leaf) ? { dis: true as const } : {}) };
  });
  const text: string[] = [root.getAttribute("aria-label") ?? "", root.querySelector("[role=grid]")?.getAttribute("aria-label") ?? ""];
  const walker = root.ownerDocument.createTreeWalker(root, 4);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const p = n.parentElement;
    if (p && !p.closest(`${CELL}, select, option, script, style`)) text.push(n.nodeValue ?? "");
  }
  const picks = [...root.querySelectorAll(PICKER)].filter(isVisible).map((p) => ({
    ref: refFor(state, p),
    sel: p.localName === "select" ? norm((p as HTMLSelectElement).selectedOptions[0]?.textContent) : norm((p as HTMLInputElement).value || p.textContent),
    label: pickerKind(p) ?? norm(p.getAttribute("aria-label") ?? p.getAttribute("title") ?? p.getAttribute("name")),
    role: p.localName === "select" ? "select" : p.getAttribute("role") ?? "spinbutton",
  }));
  const month = picks.find((p) => p.label === "Month")?.sel;
  const year = picks.find((p) => p.label === "Year")?.sel;
  const title = norm(root.querySelector(".ui-datepicker-title")?.textContent);
  // selects hold every option as text, so their shown choice stands in for the head
  const shown = month && year ? `${month} ${year}` : !picks.length && title ? title : "";
  const navs = [...root.querySelectorAll(NAV)].filter((b) => isVisible(b) && !b.closest(CELL) && !b.matches(PICKER)).map((b) => ({
    el: b,
    label: norm(b.getAttribute("aria-label") ?? b.getAttribute("title") ?? (b.textContent || b.getAttribute("class"))),
  }));
  // prefer the step that moves by what the cells are: months for days, years for months
  const unit = monthMode ? /year/i : /month/i;
  const find = (re: RegExp): { ref: string; label: string } | undefined => {
    const hits = navs.filter((n) => re.test(n.label));
    const hit = hits.find((n) => unit.test(n.label)) ?? hits[0];
    return hit && { ref: refFor(state, hit.el), label: clip(hit.label, 40) };
  };
  const prev = find(PREV);
  const next = find(NEXT);
  return { found: true, head: clip(shown || norm(text.join(" ")), 120), pickers: picks, months: monthMode, cells, ...(prev ? { prev } : {}), ...(next ? { next } : {}) };
}

let genericCache: Set<Element> | undefined;

/** Containers with no known class: the nearest ancestor of a month or year select that also holds day links or cells. Valid for one synchronous pass. */
function genericRoots(): Set<Element> {
  if (genericCache) return genericCache;
  const out = new Set<Element>();
  for (const s of deepAll(document, "select")) {
    if (!(s instanceof HTMLSelectElement) || pickerKind(s) === undefined || !isVisible(s)) continue;
    for (let cur = s.parentElement; cur && cur !== document.body && cur !== document.documentElement; cur = cur.parentElement) {
      if (cur.querySelector("input:not([type=hidden]):not([type=number]), textarea")) break;
      const nums = [...cur.querySelectorAll(`${CELL}, ${DAYLINK}`)].filter((c) => /^\d{1,2}$/.test(norm(c.textContent))).map((c) => Number(norm(c.textContent)));
      if (nums.includes(1) && nums.some((n) => n >= 28)) {
        out.add(cur);
        break;
      }
    }
  }
  genericCache = out;
  queueMicrotask(() => (genericCache = undefined));
  return out;
}

function owns(f: Element | null, r: Element): boolean {
  if (!f) return false;
  const ids = [f.getAttribute("aria-controls"), f.getAttribute("aria-owns")].flatMap((v) => (v ? v.split(/\s+/) : []));
  const a = f.getBoundingClientRect();
  const b = r.getBoundingClientRect();
  return document.activeElement === f || (!!r.id && ids.includes(r.id)) || (Math.abs(b.top - a.bottom) <= 40 && b.left < a.right && b.right > a.left);
}

const closed = (el: Element): boolean => !isVisible(el) || isClosedListbox(el);

/** Is `el` inside an open calendar of a known picker? */
export function inCalendar(el: Element): boolean {
  const root = el.closest(ROOT);
  return !!root && !closed(root);
}

/** The open calendar of the page (the outermost, last in document order), or `{ found: false }`. With `ref`, `own` says whether that field owns it; with `blur`, the active element is blurred first. */
export function openCalendar(state: RefState, a?: { ref?: string; blur?: boolean }): CalendarData | { found: false } {
  if (a?.blur) (document.activeElement as HTMLElement | null)?.blur?.();
  genericCache = undefined;
  const roots = [...new Set([...deepAll(document, ROOT), ...genericRoots()])]
    .filter((r) => !closed(r))
    .sort((x, y) => (x.compareDocumentPosition(y) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
  const outer = roots.filter((r) => !roots.some((o) => o !== r && o.contains(r)));
  for (const r of outer.reverse()) {
    const cal = scan(state, r);
    if (cal) return a?.ref ? { ...cal, own: owns(resolveRef(state, a.ref), r) } : cal;
  }
  return { found: false };
}

/** Sets a month or year picker to the first option whose text or value equals one of `any`; a number input takes the first value. */
export function setPicker(state: RefState, a: { ref: string; any: string[] }): { ok: boolean } {
  const el = resolveRef(state, a.ref);
  if (el instanceof HTMLSelectElement) {
    const want = a.any.map((s) => s.toLowerCase());
    const hit = [...el.options].find((o) => want.includes(norm(o.text).toLowerCase())) ?? [...el.options].find((o) => want.includes(o.value.toLowerCase()));
    if (!hit) return { ok: false };
    el.selectedIndex = hit.index;
  } else if (el instanceof HTMLInputElement) {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, a.any[0]);
  } else return { ok: false };
  for (const type of ["input", "change"]) el.dispatchEvent(new Event(type, { bubbles: true }));
  return { ok: true };
}

/** Outline lines for an open calendar root, or undefined when `el` is not one: the head, pickers, step buttons, then the days of the shown month. */
export function calendarNodes(state: RefState, el: Element, depth: number): OutlineNode[] | undefined {
  if (!(el.matches(ROOT) || genericRoots().has(el)) || closed(el)) return undefined;
  const cal = scan(state, el);
  if (!cal) return undefined;
  const q = (s: string): string => JSON.stringify(s);
  return [
    { depth, text: `calendar${cal.head ? ` ${q(clip(cal.head, 60))}` : ""}` },
    ...cal.pickers.map((p) => ({ depth: depth + 1, ref: p.ref, text: `${p.role}${p.label ? ` ${q(p.label)}` : ""} value=${q(p.sel)}` })),
    ...[cal.prev, cal.next].flatMap((b) => (b ? [{ depth: depth + 1, ref: b.ref, text: `button ${q(b.label)}` }] : [])),
    ...cal.cells.map((c) => ({ depth: depth + 1, ref: c.ref, text: `${cal.months ? "month" : "day"} ${c.t}${c.dis ? " disabled" : ""}` })),
  ];
}
