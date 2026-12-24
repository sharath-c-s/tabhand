/** Date step logic that never needs the page: target parsing, the field's display format, key planning. Kept out of the content bundle. */

import { DATE_VALUE } from "../shared/constants.js";

/** `d` is absent for month pickers. */
export interface DateParts {
  y: number;
  m: number;
  d?: number;
}

export const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

const lower = (s: string): string => s.toLowerCase();
/** 1-based month for a full name or a 3 to 4 letter abbreviation ("Sep", "Sept"); 0 for anything else. */
export function monthOf(word: string): number {
  const w = lower(word);
  if (w.length < 3) return 0;
  return MONTHS.findIndex((n) => lower(n) === w || (w.length <= 4 && lower(n).startsWith(w))) + 1;
}

export const daysIn = (y: number, m: number): number => new Date(Date.UTC(y, m, 0)).getUTCDate();

/** `YYYY-MM-DD`, or `YYYY-MM` for a month picker. */
export function parseTarget(value: string): DateParts {
  const m = DATE_VALUE.exec(value.trim());
  const t = m && { y: Number(m[1]), m: Number(m[2]), ...(m[3] ? { d: Number(m[3]) } : {}) };
  if (!t || t.m < 1 || t.m > 12 || (t.d !== undefined && (t.d < 1 || t.d > daysIn(t.y, t.m)))) {
    throw new Error("date takes YYYY-MM-DD, or YYYY-MM for a month picker, with a real date");
  }
  return t;
}

const pad = (n: number, w: number): string => String(n).padStart(w, "0");

/** The value of a native date or month input; a date input needs a day. */
export function isoFor(type: string, t: DateParts): string {
  if (type === "month") return `${pad(t.y, 4)}-${pad(t.m, 2)}`;
  if (t.d === undefined) throw new Error("this is a date input: give YYYY-MM-DD");
  return `${pad(t.y, 4)}-${pad(t.m, 2)}-${pad(t.d, 2)}`;
}

const TOKENS = /YYYY|MMMM|MMM|MM|M|DD|D/g;

/** Tokens YYYY MMMM MMM MM M DD D, anything else is literal. Undefined when the format needs a day the target has not. */
export function formatDate(fmt: string, t: DateParts): string | undefined {
  if (t.d === undefined && /D/.test(fmt)) return undefined;
  return fmt.replace(TOKENS, (k) => {
    if (k === "YYYY") return pad(t.y, 4);
    if (k === "MMMM") return MONTHS[t.m - 1]!;
    if (k === "MMM") return MONTHS[t.m - 1]!.slice(0, 3);
    if (k[0] === "M") return pad(t.m, k.length);
    return pad(t.d!, k.length);
  });
}

const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Reads a value written in `fmt`; undefined when it does not fit. */
export function parseValue(fmt: string, value: string): DateParts | undefined {
  const order: string[] = [];
  const source = fmt
    .split(/(YYYY|MMMM|MMM|MM|M|DD|D)/)
    .map((part, i) => {
      if (i % 2 === 0) return esc(part).replace(/\s+/g, "\\s*");
      order.push(part[0]!);
      return part === "YYYY" ? "(\\d{4})" : part.startsWith("MMM") ? "([A-Za-z]{3,9})" : "(\\d{1,2})";
    })
    .join("");
  const hit = new RegExp(`^\\s*${source}\\s*$`).exec(value);
  if (!hit) return undefined;
  const t: DateParts = { y: 0, m: 0 };
  order.forEach((k, i) => {
    const raw = hit[i + 1]!;
    if (k === "Y") t.y = Number(raw);
    else if (k === "M") t.m = /^\d+$/.test(raw) ? Number(raw) : monthOf(raw);
    else t.d = Number(raw);
  });
  return t.y && t.m >= 1 && t.m <= 12 ? t : undefined;
}

/** The display format, from the placeholder when it spells one, else from the shown value; undefined when neither says (for example 05/06/2026). */
export function inferFormat(current: string, placeholder: string): string | undefined {
  const ph = placeholder.trim().replace(/month/i, "MMMM");
  if (/^[dmy]{1,4}([^a-z0-9]+[dmy]{1,4}){1,2}$/i.test(ph) && /yyyy/i.test(ph)) return ph.toUpperCase();
  const cur = current.trim();
  const parts = cur.match(/[A-Za-z]+|\d+/g);
  if (!parts || !/^[\w .,/-]+$/.test(cur) || parts.some((p) => /^[A-Za-z]+$/.test(p) && !monthOf(p))) return undefined;
  const named = parts.some((p) => /^[A-Za-z]+$/.test(p));
  const nums = parts.filter((p) => /^\d+$/.test(p) && p.length !== 4).map(Number);
  let dayFirst = true;
  if (!named && nums.length === 2) {
    if (/^\d{4}\D/.test(cur) || (nums[1]! > 12 && nums[0]! <= 12)) dayFirst = false;
    else if (nums[0]! <= 12 && nums[1]! <= 12) return undefined;
  }
  let seen = 0;
  return cur.replace(/[A-Za-z]+|\d+/g, (p) => {
    if (/^[A-Za-z]+$/.test(p)) return MONTHS[monthOf(p) - 1]!.toLowerCase() === p.toLowerCase() ? "MMMM" : "MMM";
    if (p.length === 4) return "YYYY";
    seen++;
    const k = named ? "D" : nums.length === 1 || (dayFirst ? seen === 2 : seen === 1) ? "M" : "D";
    return k.repeat(p.length === 2 ? 2 : 1);
  });
}

/** With no known format: the numbers must read as year, month and day in one plausible order (day-month-year, month-day-year, year-month-day), month names counting as numbers. */
function looseMatch(value: string, t: DateParts): boolean {
  const got = (value.match(/[A-Za-z]+|\d+/g) ?? []).map((p) => (/^\d+$/.test(p) ? Number(p) : monthOf(p)));
  if (t.d === undefined) return got.length === 2 && ((got[0] === t.y && got[1] === t.m) || (got[0] === t.m && got[1] === t.y));
  const [a, b, c] = got;
  return got.length === 3 && ((a === t.d && b === t.m && c === t.y) || (a === t.m && b === t.d && c === t.y) || (a === t.y && b === t.m && c === t.d));
}

/** Does the field's shown value say the target date? Compared in the field's own format when known. */
export function matchesDate(value: string, t: DateParts, fmt: string | undefined): boolean {
  if (!fmt) return looseMatch(value, t);
  const v = parseValue(fmt, value);
  return !!v && v.y === t.y && v.m === t.m && (t.d === undefined || v.d === t.d);
}

/** Month and year of a value that shows no day: "March 2020", "Mar 2020", "03-2020", "2020-03". */
export function monthYearOf(value: string): { y: number; m: number } | undefined {
  const parts = value.trim().match(/^([A-Za-z]{3,9}|\d{1,4})[\s./,-]+(\d{1,4}|[A-Za-z]{3,9})$/)?.slice(1);
  if (!parts) return undefined;
  const [a, b] = parts as [string, string];
  const num = (s: string) => (/^\d+$/.test(s) ? Number(s) : monthOf(s));
  const [yi, mi] = a.length === 4 && /^\d+$/.test(a) ? [a, b] : b.length === 4 && /^\d+$/.test(b) ? [b, a] : [];
  const y = yi && Number(yi);
  const m = mi && num(mi);
  return y && m && m >= 1 && m <= 12 ? { y, m } : undefined;
}

/** Checks the value a widget wrote. "full" matches in the field's format or in the format the value itself shows (the widget wins over the placeholder); "month" means a month and year only field that agrees with a target that has a day. */
export function verifyRead(value: string, t: DateParts, fmt: string | undefined, placeholder: string): "full" | "month" | undefined {
  if (matchesDate(value, t, fmt ?? inferFormat(value, placeholder))) return "full";
  const own = inferFormat(value, "");
  if (own && own !== fmt && matchesDate(value, t, own)) return "full";
  const my = monthYearOf(value);
  return t.d !== undefined && my && my.y === t.y && my.m === t.m ? "month" : undefined;
}

/** Year and month shown by a calendar: its head text ("August 2026") and the selected text of its selects. Either may be missing. */
export function parseMonthYear(head: string, selected: string[]): { y?: number; m?: number } {
  const out: { y?: number; m?: number } = {};
  for (const s of [...selected, head]) {
    for (const w of s.match(/[A-Za-z]+|\d{4}/g) ?? []) {
      if (/^\d{4}$/.test(w)) out.y ??= Number(w);
      else if (monthOf(w)) out.m ??= monthOf(w);
    }
  }
  return out;
}

const KEY_MONTH_CAP = 240;

/** Keys that move a focused calendar from one date to another: PageUp or PageDown for months, arrows for days, then Enter. */
export function planKeys(cur: DateParts, t: DateParts): string[] {
  const months = (t.y - cur.y) * 12 + t.m - cur.m;
  if (Math.abs(months) > KEY_MONTH_CAP) throw new Error("date is too far from the current value to reach by keys");
  const keys = Array<string>(Math.abs(months)).fill(months < 0 ? "PageUp" : "PageDown");
  const days = (t.d ?? 1) - Math.min(cur.d ?? 1, daysIn(t.y, t.m));
  keys.push(...Array<string>(Math.abs(days)).fill(days < 0 ? "ArrowLeft" : "ArrowRight"));
  return [...keys, "Enter"];
}
