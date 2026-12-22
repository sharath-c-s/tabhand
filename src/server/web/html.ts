/** HTML to compact markdown-ish text, on htmlparser2's tokenizer. Keeps structure an agent reads (headings, lists, code, tables) and drops chrome. */
import { Parser } from "htmlparser2";

const SKIP = new Set(["script", "style", "noscript", "template", "svg", "nav", "footer", "aside", "form", "button", "iframe", "select", "textarea", "canvas", "object", "embed"]);
const BLOCK = new Set(["p", "div", "section", "article", "main", "header", "figure", "figcaption", "details", "summary", "dl", "dt", "dd", "address", "hr", "fieldset", "center", "body", "html"]);
const CELL_MAX = 80;
const HIDDEN_STYLE = /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\s*(?:;|$)/i;

const CHROME_ROLES = new Set(["navigation", "banner", "contentinfo", "complementary", "search", "menu", "menubar"]);
/** Whole words or hyphen/underscore segments of an id or class that mark page chrome. */
const CHROME_WORDS = new Set(["nav", "navbar", "menu", "sidebar", "breadcrumb", "footer", "header", "toc", "share", "social", "cookie", "consent", "banner", "interlanguage", "langlinks", "skip"]);
const NEVER_DROP = new Set(["html", "body", "main", "article"]);

const chromeWords = (v: string | undefined): boolean => (v ?? "").toLowerCase().split(/[^a-z0-9]+/).some((w) => CHROME_WORDS.has(w));

/** Ordinals (open-tag order) of elements that contain a main or article, and of those that contain an h1. Both passes of one document count the same events, so the ordinals line up. */
function containers(html: string): { main: Set<number>; h1: Set<number> } {
  const main = new Set<number>();
  const h1 = new Set<number>();
  const stack: number[] = [];
  let n = 0;
  const p = new Parser(
    {
      onopentag(name) {
        const set = name === "main" || name === "article" ? main : name === "h1" ? h1 : undefined;
        if (set) for (const o of stack) set.add(o);
        stack.push(n++);
      },
      onclosetag() {
        stack.pop();
      },
    },
    { decodeEntities: false },
  );
  p.write(html);
  p.end();
  return { main, h1 };
}

export interface HtmlText {
  text: string;
  title: string;
}

const collapse = (s: string): string => s.replace(/\s+/g, " ");

export function htmlToText(html: string): HtmlText {
  const out: string[] = [];
  const holds = containers(html);
  let ordinal = 0;
  /** Output index ranges of the outermost main or article elements. */
  const regions: { start: number; end: number }[] = [];
  let regionDepth = 0;
  let regionStart = 0;
  let title = "";
  let inTitle = false;

  let skip = 0;
  let line = "";
  let bullet = "";
  let listDepth = 0;
  let quote = 0;
  let pre: string | undefined;
  let tableDepth = 0;
  let cells: string[] | undefined;
  let cell: string | undefined;

  const prefix = (): string => (quote ? "> ".repeat(quote) : "") + (bullet ? "  ".repeat(Math.max(0, listDepth - 1)) + bullet : listDepth ? "  ".repeat(listDepth) : "");

  function flush(): void {
    const t = line.trim();
    line = "";
    if (!t) return;
    out.push(prefix() + t);
    bullet = "";
  }

  function heading(level: number): void {
    flush();
    if (out.length) out.push("");
    line = `${"#".repeat(level)} `;
  }

  function endRow(): void {
    if (!cells) return;
    const row = cells.map((c) => c.trim()).filter(Boolean);
    cells = undefined;
    if (!row.length) return;
    if (row.every((c) => c.length <= CELL_MAX)) out.push(row.join(" | "));
    else out.push(...row);
  }

  const parser = new Parser(
    {
      onopentag(name, attrs) {
        const ord = ordinal++;
        if (skip > 0) {
          skip++;
          return;
        }
        // an element that holds the main body or the page title is content, whatever its class says
        const chrome = !NEVER_DROP.has(name) && !/^h[1-6]$/.test(name) && !holds.main.has(ord) && !holds.h1.has(ord) && (CHROME_ROLES.has((attrs["role"] ?? "").toLowerCase()) || chromeWords(attrs["id"]) || chromeWords(attrs["class"]));
        if (chrome || SKIP.has(name) || "hidden" in attrs || attrs["aria-hidden"] === "true" || (attrs["style"] !== undefined && HIDDEN_STYLE.test(attrs["style"]))) {
          skip = 1;
          return;
        }
        if (name === "title") inTitle = true;
        if (pre !== undefined) return;
        if (name === "table") {
          tableDepth++;
          if (tableDepth === 1) flush();
          return;
        }
        if (tableDepth > 1) {
          line += " ";
          return;
        }
        if (tableDepth === 1) {
          if (name === "tr") {
            endRow();
            cells = [];
          } else if (name === "td" || name === "th") {
            cell = "";
          } else line += name === "br" ? " " : "";
          return;
        }
        if (/^h[1-6]$/.test(name)) heading(Number(name[1]));
        else if (name === "pre") {
          flush();
          pre = "";
        } else if (name === "ul" || name === "ol") {
          flush();
          listDepth++;
        } else if (name === "li") {
          flush();
          bullet = "- ";
        } else if (name === "blockquote") {
          flush();
          quote++;
        } else if (name === "br") flush();
        else if (name === "code") line += "`";
        else if (BLOCK.has(name)) flush();
        if (name === "main" || name === "article") {
          if (regionDepth++ === 0) regionStart = out.length;
        }
      },
      onclosetag(name) {
        if (skip > 0) {
          skip--;
          return;
        }
        if (name === "title") inTitle = false;
        if (pre !== undefined) {
          if (name === "pre") {
            out.push("```", pre.replace(/\n+$/, ""), "```");
            pre = undefined;
          }
          return;
        }
        if (name === "table") {
          if (tableDepth === 1) {
            endRow();
            cell = undefined;
          }
          tableDepth = Math.max(0, tableDepth - 1);
          return;
        }
        if (tableDepth > 1) {
          line += " ";
          return;
        }
        if (tableDepth === 1) {
          if ((name === "td" || name === "th") && cell !== undefined) {
            cells?.push(cell);
            cell = undefined;
          } else if (name === "tr") endRow();
          return;
        }
        if (/^h[1-6]$/.test(name)) {
          flush();
          out.push("");
        } else if (name === "ul" || name === "ol") {
          flush();
          listDepth = Math.max(0, listDepth - 1);
        } else if (name === "blockquote") {
          flush();
          quote = Math.max(0, quote - 1);
        } else if (name === "code") line += "`";
        else if (name === "li" || BLOCK.has(name)) flush();
        if ((name === "main" || name === "article") && regionDepth > 0 && --regionDepth === 0) regions.push({ start: regionStart, end: out.length });
      },
      ontext(data) {
        if (skip > 0) return;
        if (inTitle) {
          title += data;
          return;
        }
        if (pre !== undefined) pre += data;
        else if (cell !== undefined) cell += collapse(data);
        else if (tableDepth === 0 || tableDepth > 1) line += collapse(data);
      },
    },
    { decodeEntities: true },
  );
  parser.write(html);
  parser.end();
  flush();

  let lines = out;
  const [only] = regions;
  // a single main or article that holds most of the text is the page body
  if (regions.length === 1 && only && out.slice(only.start, only.end).join("\n").length * 2 > out.join("\n").length) lines = out.slice(only.start, only.end);
  return { text: tidy(lines), title: collapse(title).trim() };
}

/** Drops blank-line runs and edge blanks, and trailing spaces. */
function tidy(lines: string[]): string {
  const res: string[] = [];
  for (const l of lines) {
    const t = l.replace(/\s+$/, "");
    if (!t && (!res.length || !res[res.length - 1])) continue;
    res.push(t);
  }
  while (res.length && !res[res.length - 1]) res.pop();
  return res.join("\n");
}
