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

/** Nesting deeper than this is ignored, so a hostile page cannot grow stacks or prefixes. */
const MAX_DEPTH = 512;
/** Work budget: parsing stops after this many elements and the text is marked cut. */
const MAX_ELEMENTS = 200_000;
/** htmlparser2 keeps its open-element stack in an array it shifts and unshifts, so it turns quadratic far past this depth (about 2 s at 100k). Deeper pages are cut here. */
const MAX_PARSE_DEPTH = 4096;
/** Rendered list and quote depth; deeper levels print at this depth. */
const MAX_RENDER_DEPTH = 8;
const CUT_NOTE = "[cut: page has too many elements or nests too deeply]";

/** Ordinals (open-tag order) of elements that contain a main or article, and of those that contain an h1. Both passes of one document count the same events, so the ordinals line up. Each open main, article or h1 marks only the part of the open-element stack that is not marked yet, so the work stays linear. */
function ancestorsOfLandmarks(html: string): { main: Set<number>; h1: Set<number> } {
  const main = new Set<number>();
  const h1 = new Set<number>();
  const stack: number[] = [];
  /** Length of the stack prefix already added to each set. */
  let markedMain = 0;
  let markedH1 = 0;
  let over = 0;
  let n = 0;
  let halted = false;
  const p: Parser = new Parser(
    {
      onopentag(name) {
        if (halted) return;
        if (n >= MAX_ELEMENTS) {
          halted = true;
          p.pause();
          return;
        }
        if (stack.length + over >= MAX_PARSE_DEPTH) {
          halted = true;
          p.pause();
          return;
        }
        const ord = n++;
        if (stack.length >= MAX_DEPTH) {
          over++;
          return;
        }
        if (name === "main" || name === "article") {
          for (let i = markedMain; i < stack.length; i++) main.add(stack[i]!);
          markedMain = stack.length;
        } else if (name === "h1") {
          for (let i = markedH1; i < stack.length; i++) h1.add(stack[i]!);
          markedH1 = stack.length;
        }
        stack.push(ord);
      },
      onclosetag() {
        if (halted) return;
        if (over > 0) {
          over--;
          return;
        }
        stack.pop();
        markedMain = Math.min(markedMain, stack.length);
        markedH1 = Math.min(markedH1, stack.length);
      },
    },
    { decodeEntities: false },
  );
  p.write(html);
  if (!halted) p.end();
  return { main, h1 };
}

interface HtmlText {
  text: string;
  title: string;
  /** True when the element budget ended the parse early. */
  truncated: boolean;
}

const collapse = (s: string): string => s.replace(/\s+/g, " ");

export function htmlToText(html: string): HtmlText {
  const out: string[] = [];
  const holds = ancestorsOfLandmarks(html);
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
  let depth = 0;
  let halted = false;
  let truncated = false;
  let pre: string | undefined;
  let tableDepth = 0;
  let cells: string[] | undefined;
  let cell: string | undefined;

  let quotePrefix = "";
  let bulletIndent = "";
  let listIndent = "";
  /** Rebuilds the line prefixes; called only when a list or quote level changes, not per line. */
  function rebuildPrefixes(): void {
    const lists = Math.min(listDepth, MAX_RENDER_DEPTH);
    quotePrefix = "> ".repeat(Math.min(quote, MAX_RENDER_DEPTH));
    bulletIndent = "  ".repeat(Math.max(0, lists - 1));
    listIndent = "  ".repeat(lists);
  }
  const prefix = (): string => quotePrefix + (bullet ? bulletIndent + bullet : listIndent);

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

  const parser: Parser = new Parser(
    {
      onopentag(name, attrs) {
        if (halted) return;
        if (ordinal >= MAX_ELEMENTS) {
          halted = true;
          truncated = true;
          parser.pause();
          return;
        }
        if (depth >= MAX_PARSE_DEPTH) {
          halted = true;
          truncated = true;
          parser.pause();
          return;
        }
        const ord = ordinal++;
        if (++depth > MAX_DEPTH) return;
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
          rebuildPrefixes();
        } else if (name === "li") {
          flush();
          bullet = "- ";
        } else if (name === "blockquote") {
          flush();
          quote++;
          rebuildPrefixes();
        } else if (name === "br") flush();
        else if (name === "code") line += "`";
        else if (BLOCK.has(name)) flush();
        if (name === "main" || name === "article") {
          if (regionDepth++ === 0) regionStart = out.length;
        }
      },
      onclosetag(name) {
        if (halted || depth-- > MAX_DEPTH) return;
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
          rebuildPrefixes();
        } else if (name === "blockquote") {
          flush();
          quote = Math.max(0, quote - 1);
          rebuildPrefixes();
        } else if (name === "code") line += "`";
        else if (name === "li" || BLOCK.has(name)) flush();
        if ((name === "main" || name === "article") && regionDepth > 0 && --regionDepth === 0) regions.push({ start: regionStart, end: out.length });
      },
      ontext(data) {
        if (halted || depth > MAX_DEPTH || skip > 0) return;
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
  if (!halted) parser.end();
  flush();

  let lines = out;
  const [only] = regions;
  // a single main or article that holds most of the text is the page body
  if (regions.length === 1 && only && out.slice(only.start, only.end).join("\n").length * 2 > out.join("\n").length) lines = out.slice(only.start, only.end);
  if (truncated) lines = [...lines, CUT_NOTE];
  return { text: tidy(lines), title: collapse(title).trim(), truncated };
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
