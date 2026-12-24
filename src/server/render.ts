/** Pure text helpers for the verbs: step grammar, form and outline rendering, line filters, diff, paging. */

import { DATE_VALUE } from "../shared/constants.js";

export const clip = (s: string, n: number): string => {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? `${one.slice(0, n - 1)}~` : one;
};

/** Frame 0 refs drop the `f0` prefix: f0e12 is shown as e12, f2e5 stays. */
export const shortRef = (ref: string): string => ref.replace(/^f0(?=e\d+$)/, "");

/** Outline lines carry `[f0e12]`; only that bracket form is rewritten. */
export const shortOutline = (text: string): string => text.replace(/\[f0(e\d+)\]/g, "[$1]");

/** Accepts `e12` (meaning f0e12) or `f2e5`; returns the frame-prefixed ref the extension expects. */
export function fullRef(ref: string): string {
  if (/^e\d+$/.test(ref)) return `f0${ref}`;
  if (/^f\d+e\d+$/.test(ref)) return ref;
  throw new Error(`bad ref "${ref}": use e12 or f2e5 (take one from read)`);
}

export interface FormField {
  ref: string;
  tag?: string;
  role?: string;
  type?: string;
  label?: string;
  value?: string;
  required?: boolean;
  disabled?: boolean;
  checked?: boolean;
  options?: string[];
  optionCount?: number;
}

/** The shown kind: the input type, else what the tag says (select and textarea have no type attribute; other tags are contenteditable or a custom role). */
function fieldKind(f: FormField): string {
  if (f.type) return f.type;
  if (f.tag === "select" || f.tag === "textarea") return f.tag;
  if (f.tag && f.tag !== "input") return f.role && f.role !== "textbox" ? f.role : "editable";
  return "input";
}

export function renderForm(fields: FormField[]): string {
  return fields
    .map((f) => {
      if (f.role === "switch") return `${shortRef(f.ref)} switch "${clip(f.label ?? "", 120)}" = ${f.checked ? "on" : "off"}${f.required ? " *" : ""}${f.disabled ? " (disabled)" : ""}`;
      let line = `${shortRef(f.ref)} ${fieldKind(f)}`;
      if (f.label) line += ` "${clip(f.label, 120)}"`;
      if (f.value && f.type !== "password") line += ` = "${clip(f.value, 200)}"`;
      if (f.required) line += " *";
      if (f.checked) line += " (checked)";
      if (f.disabled) line += " (disabled)";
      if (f.options?.length) {
        const more = (f.optionCount ?? f.options.length) > f.options.length ? "|..." : "";
        line += ` options: ${f.options.map((o) => clip(o, 40)).join("|")}${more}`;
      }
      return line;
    })
    .join("\n");
}

/** Keeps lines containing `find` (case-insensitive); a line carries its own ref, so refs survive. */
export function filterLines(text: string, find: string): string {
  const needle = find.toLowerCase();
  return text.split("\n").filter((l) => l.toLowerCase().includes(needle)).join("\n");
}

/** The reply when a --diff read has no added or removed line; never wrapped as page content. */
export const NO_CHANGE = "no change";

/** `- ` lines gone since `before`, `+ ` lines new in `after`; multiset-aware; NO_CHANGE when no line differs, including pure reordering. */
export function diffLines(before: string, after: string): string {
  const counts = new Map<string, number>();
  for (const l of before.split("\n")) counts.set(l, (counts.get(l) ?? 0) + 1);
  const added: string[] = [];
  for (const l of after.split("\n")) {
    const n = counts.get(l) ?? 0;
    if (n > 0) counts.set(l, n - 1);
    else added.push(`+ ${l}`);
  }
  const removed: string[] = [];
  for (const [l, n] of counts) for (let i = 0; i < n; i++) removed.push(`- ${l}`);
  const out = [...removed, ...added];
  return out.length ? out.join("\n") : NO_CHANGE;
}

/** One page of `text` from offset `from`, cut at a line end when that keeps at least half the window, else at a space, else hard; `next` is the offset for the following page. */
export function sliceText(text: string, from: number, max: number): { body: string; next?: number } {
  if (from + max >= text.length) return { body: text.slice(from) };
  const slice = text.slice(from, from + max);
  const nl = slice.lastIndexOf("\n");
  if (nl > 0 && nl >= max / 2) return { body: slice.slice(0, nl), next: from + nl + 1 };
  // the last line break is too early (one long paragraph): cut at the last whitespace, so a page is not reduced to its first heading
  const ws = slice.search(/\s\S*$/);
  if (ws > 0) return { body: slice.slice(0, ws), next: from + ws + 1 };
  return { body: slice, next: from + max };
}

export type Step =
  | { op: "fill"; ref: string; value: string }
  | { op: "select"; ref: string; option: string }
  | { op: "date"; ref: string; value: string }
  | { op: "check"; ref: string; on: boolean }
  | { op: "click"; ref: string }
  | { op: "press"; key: string; ref?: string }
  | { op: "wait"; text?: string; selector?: string }
  | { op: "upload"; ref: string; path: string };

/** Parses one act step; throws a message naming the step. */
export function parseStep(step: string): Step {
  const bad = (why: string) => new Error(`bad step "${clip(step, 60)}": ${why}`);
  const m = /^(\S+)(?: ([\s\S]*))?$/.exec(step);
  if (!m) throw bad("empty step");
  const op = m[1]!;
  const rest = m[2] ?? "";
  const refAnd = (needValue: boolean): [string, string] => {
    const r = /^(\S+)(?: ([\s\S]*))?$/.exec(rest);
    if (!r) throw bad(`${op} needs a ref`);
    const value = r[2] ?? "";
    if (needValue && value === "") throw bad(`${op} needs a value after the ref`);
    try {
      return [fullRef(r[1]!), value];
    } catch (e) {
      throw bad((e as Error).message);
    }
  };
  switch (op) {
    case "fill": {
      const [ref, value] = refAnd(false);
      return { op, ref, value };
    }
    case "select": {
      const [ref, option] = refAnd(true);
      return { op, ref, option };
    }
    case "date": {
      const [ref, value] = refAnd(true);
      if (!DATE_VALUE.test(value)) throw bad("date takes YYYY-MM-DD, or YYYY-MM for a month picker");
      return { op, ref, value };
    }
    case "check": {
      const [ref, v] = refAnd(true);
      if (v !== "on" && v !== "off") throw bad("check takes on or off");
      return { op, ref, on: v === "on" };
    }
    case "click": {
      const [ref, extra] = refAnd(false);
      if (extra) throw bad("click takes only a ref");
      return { op, ref };
    }
    case "press": {
      const parts = rest.split(" ").filter(Boolean);
      if (parts.length < 1 || parts.length > 2) throw bad("press takes a key and an optional ref");
      try {
        return parts[1] ? { op, key: parts[0]!, ref: fullRef(parts[1]) } : { op, key: parts[0]! };
      } catch (e) {
        throw bad((e as Error).message);
      }
    }
    case "wait": {
      if (!rest) throw bad("wait needs text or css:<selector>");
      return rest.startsWith("css:") && rest.length > 4 ? { op, selector: rest.slice(4) } : { op, text: rest };
    }
    case "upload": {
      const [ref, path] = refAnd(true);
      return { op, ref, path };
    }
    default:
      throw bad("unknown verb, use fill, select, date, check, click, press, wait or upload");
  }
}
