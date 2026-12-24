import { MAX_FIELDS, MAX_OUTLINE_NODES } from "../../shared/constants.js";

export interface OutlineNode {
  depth: number;
  /** Frame-local ref such as "e12"; the service worker prefixes the frame id. */
  ref?: string;
  text: string;
}

export interface Field {
  ref: string;
  tag: string;
  type: string;
  role: string;
  label: string;
  name: string;
  id: string;
  required: boolean;
  value: string;
  options?: string[];
  /** Total option count of a select; `options` is capped. */
  optionCount?: number;
  checked?: boolean;
  disabled: boolean;
  description?: string;
  invalid?: boolean;
}

export interface RefState {
  byEl: WeakMap<Element, string>;
  byRef: Map<string, WeakRef<Element>>;
  next: number;
  /** Elements ever seen with type=password stay redacted after the page flips the type to text. */
  passwords: WeakSet<Element>;
  /** Elements visible just before a dropdown trigger was opened; cleared when no open click was made. */
  preOpen?: WeakSet<Element>;
}

export interface WalkOptions {
  /** Max elements visited per call; defaults to NODE_LIMIT. */
  limit?: number;
  onTruncate?: () => void;
  /** Link lines also carry `href=<absolute url>`; the `search --tab` result extraction needs it. */
  hrefs?: boolean;
  /** Renders an open calendar widget as outline lines; undefined means the element is not one. */
  calendar?: (state: RefState, el: Element, depth: number) => OutlineNode[] | undefined;
}

export const REDACTED = "[redacted]";
export const NODE_LIMIT = 20_000;
export const TRUNCATED_NODES = "[truncated: node limit]";
const MAX_LABEL = 100;
const MAX_VALUE = 200;
const MAX_DESCRIPTION = 200;
const MAX_OPTIONS = 25;
const SKIP_TAGS = new Set(["script", "style", "noscript", "template", "svg", "head"]);
const BUTTON_INPUTS = new Set(["button", "submit", "reset", "image"]);
const CONTROL_ROLES = new Set([
  "checkbox", "radio", "switch", "combobox", "textbox", "searchbox", "slider", "spinbutton", "listbox",
]);
const OPTION_LIKE = new Set(["option", "menuitem", "menuitemradio", "treeitem"]);
const STATE_ROLES = new Set(["checkbox", "radio", "switch"]);
const TOGGLE_ROLES = new Set(["checkbox", "switch"]);
/** Label text longer than this is a container's text, not a checkbox's name. */
const MAX_TOGGLE_LABEL = 200;
const LABEL_NOISE = "input, select, textarea, button, [role=combobox], [role=listbox], [role=option], [aria-hidden=true]";
const REQUIRED_MARK = /\s*[*✱]\s*$/;
const TOKEN = /^[a-z-]{1,40}$/;
const BLOCK_TAGS = new Set([
  "dialog", "p", "div", "section", "article", "main", "header", "footer", "nav", "aside", "ul", "ol", "li", "dl",
  "dt", "dd", "tr", "table", "form", "fieldset", "blockquote", "pre", "h1", "h2", "h3", "h4", "h5", "h6",
]);

export function createRefState(): RefState {
  return { byEl: new WeakMap(), byRef: new Map(), next: 1, passwords: new WeakSet() };
}

/** Refs are stable per element for the life of the document, which satisfies "valid until the next snapshot". */
export function refFor(state: RefState, el: Element): string {
  let ref = state.byEl.get(el);
  if (!ref) {
    ref = `e${state.next++}`;
    state.byEl.set(el, ref);
    state.byRef.set(ref, new WeakRef(el));
  }
  return ref;
}

export function resolveRef(state: RefState, ref: string): Element | null {
  const el = state.byRef.get(ref)?.deref();
  if (!el) state.byRef.delete(ref);
  return el ?? null;
}

const norm = (s: string | null | undefined): string => (s ?? "").replace(/\s+/g, " ").trim();
const clip = (s: string, max: number): string => (s.length > max ? s.slice(0, max) + "..." : s);
const quote = (s: string): string => JSON.stringify(clip(s, MAX_LABEL));
const cssEscape = (s: string): string => globalThis.CSS?.escape?.(s) ?? s.replace(/["\\]/g, "\\$&");

/** Cheap attribute-only checks, safe to use for pruning a whole subtree. */
const hiddenByAttr = (el: Element): boolean =>
  el.hasAttribute("hidden") || el.hasAttribute("inert") || el.getAttribute("aria-hidden") === "true";

/** Full check for one element; callers only use it for elements they would emit. */
export function isVisible(el: Element): boolean {
  if (hiddenByAttr(el)) return false;
  const v = el.checkVisibility?.({ visibilityProperty: true });
  if (v === true) return true;
  const style = el.ownerDocument.defaultView?.getComputedStyle(el);
  const shown = !!style && style.visibility !== "hidden" && style.visibility !== "collapse";
  if (v === undefined) return shown && style!.display !== "none";
  // checkVisibility reports display:contents as invisible, but its children render
  if (!shown || style!.display !== "contents") return false;
  const parent = el.parentElement ?? (el.getRootNode() as ShadowRoot).host;
  return !parent || isVisible(parent);
}

export function hasSize(el: Element): boolean {
  const r = el.getBoundingClientRect();
  return r.width > 0 || r.height > 0;
}

const boxed = (el: Element): boolean => isVisible(el) && hasSize(el);

/** Styled-checkbox pattern: the control is 0x0 but a visible label stands in for it. */
export function visibleLabel(el: Element): Element | undefined {
  const labels: Element[] = Array.from((el as HTMLInputElement).labels ?? []);
  const wrapping = el.closest("label");
  if (wrapping) labels.push(wrapping);
  const root = el.getRootNode() as Document | ShadowRoot;
  for (const id of norm(el.getAttribute("aria-labelledby")).split(" ")) {
    const target = id ? root.getElementById?.(id) : null;
    if (target) labels.push(target);
  }
  return labels.find(boxed);
}

/** Controls pass on their own box or a visible label's; callers have already checked isVisible. */
const controlShown = (el: Element): boolean =>
  hasSize(el) || !!visibleLabel(el) || (TOGGLE_ROLES.has(roleOf(el)) && !!el.parentElement && boxed(el.parentElement));

interface Budget {
  left: number;
  truncated: boolean;
}

/** `visit` returns the child depth, or null to skip the subtree. Iterative: page depth is unbounded. */
function walk(
  parent: ParentNode,
  depth: number,
  visit: (el: Element, depth: number) => number | null,
  budget: Budget,
): void {
  const stack: { next: Element | null; depth: number }[] = [{ next: parent.firstElementChild, depth }];
  while (stack.length) {
    const top = stack[stack.length - 1]!;
    const el = top.next;
    if (!el) {
      stack.pop();
      continue;
    }
    top.next = el.nextElementSibling;
    if (budget.left-- <= 0) {
      budget.truncated = true;
      return;
    }
    if (SKIP_TAGS.has(el.localName) || hiddenByAttr(el)) continue;
    const childDepth = visit(el, top.depth);
    if (budget.truncated) return;
    if (childDepth === null) continue;
    stack.push({ next: el.firstElementChild, depth: childDepth });
    if (el.shadowRoot) stack.push({ next: el.shadowRoot.firstElementChild, depth: childDepth });
  }
}

const isEditable = (el: Element): boolean => {
  const v = el.getAttribute("contenteditable");
  return v === "" || v === "true" || v === "plaintext-only";
};

function inputType(el: Element): string {
  // localName, not tagName: XHTML keeps tagName lowercase, which would skip password redaction
  if (el.localName !== "input") return "";
  const t = (el.getAttribute("type") ?? "text").toLowerCase();
  return TOKEN.test(t) ? t : "text";
}

function isFormControl(el: Element): boolean {
  const tag = el.localName;
  if (tag === "input") {
    const t = inputType(el);
    return t !== "hidden" && !BUTTON_INPUTS.has(t);
  }
  return tag === "textarea" || tag === "select" || isEditable(el) || CONTROL_ROLES.has(el.getAttribute("role") ?? "") || isToggleButton(el);
}

/** A button that carries on/off state in aria-pressed or aria-checked. */
function isToggleButton(el: Element): boolean {
  const r = el.getAttribute("role");
  return (r === "button" || (r === null && el.localName === "button")) && (el.hasAttribute("aria-pressed") || el.hasAttribute("aria-checked"));
}

export function roleOf(el: Element): string {
  if (isToggleButton(el)) return "switch";
  const explicit = el.getAttribute("role");
  if (explicit && TOKEN.test(explicit)) return explicit;
  const tag = el.localName;
  if (tag === "a") return "link";
  if (tag === "button" || (tag === "input" && BUTTON_INPUTS.has(inputType(el)))) return "button";
  if (tag === "select") return "combobox";
  if (tag === "dialog") return "dialog";
  if (tag === "input") {
    const t = inputType(el);
    if (t === "checkbox" || t === "radio") return t;
    if (t === "range") return "slider";
    if (t === "file") return "file";
    return "textbox";
  }
  return tag === "textarea" || isEditable(el) ? "textbox" : "";
}

const legendText = (fieldset: Element): string => norm(fieldset.querySelector(":scope > legend")?.textContent);

function textOf(label: Element): string {
  const clone = label.cloneNode(true) as Element;
  for (const c of Array.from(clone.querySelectorAll(LABEL_NOISE))) c.remove();
  return norm(clone.textContent);
}

function nearestLabelText(el: Element, stop: Element): string {
  for (let cur: Element | null = el; cur && cur !== stop; cur = cur.parentElement) {
    for (let s = cur.previousElementSibling; s; s = s.previousElementSibling) {
      if (s.localName === "label") return textOf(s);
    }
  }
  return "";
}

/** First text beside a toggle, after it then before it, in the same parent; text over the cap belongs to a container and is skipped. */
function siblingText(el: Element): string {
  for (const dir of ["nextSibling", "previousSibling"] as const) {
    for (let n = el[dir]; n; n = n[dir]) {
      if ((n.nodeType !== 3 && n.nodeType !== 1) || (n.nodeType === 1 && (n as Element).matches(LABEL_NOISE))) continue;
      const t = norm(n.textContent);
      if (t) {
        if (t.length <= MAX_TOGGLE_LABEL) return t;
        break;
      }
    }
  }
  return "";
}

function precedingText(el: Element): string {
  for (let cur: Element | null = el, i = 0; cur?.parentElement && i < 2; cur = cur.parentElement, i++) {
    for (let n = cur.previousSibling; n; n = n.previousSibling) {
      if (n.nodeType === 1 && (n as Element).matches("input, select, textarea, button, script, style")) continue;
      const t = norm(n.textContent);
      if (t) return t;
    }
  }
  return "";
}

/** Text of the elements named by a space-separated id list attribute, resolved in the element's own tree. */
function textByIds(el: Element, attr: string): string {
  const ids = norm(el.getAttribute(attr));
  if (!ids) return "";
  const root = el.getRootNode() as Document | ShadowRoot;
  return norm(ids.split(" ").map((id) => root.getElementById?.(id)?.textContent ?? "").join(" "));
}

const labelledBy = (el: Element): string => textByIds(el, "aria-labelledby");

/** Explicit `label[for]` elements: `el.labels` for native controls, a targeted query otherwise. */
function forLabels(el: Element): Element[] {
  const labels = (el as HTMLInputElement).labels;
  if (labels) return Array.from(labels).filter((l) => l.hasAttribute("for"));
  const id = el.getAttribute("id");
  const found = id ? (el.getRootNode() as Document | ShadowRoot).querySelector(`label[for="${cssEscape(id)}"]`) : null;
  return found ? [found] : [];
}

function rawLabel(el: Element): string {
  if (el.localName === "button" || isToggleButton(el)) {
    const own = accessibleName(el);
    if (own) return own;
  }
  const toggle = TOGGLE_ROLES.has(roleOf(el));
  const cap = toggle ? MAX_TOGGLE_LABEL : Infinity;
  const named = labelledBy(el);
  if (named && named.length <= cap) return named;
  const aria = norm(el.getAttribute("aria-label"));
  if (aria) return aria;
  for (const l of forLabels(el)) {
    const t = textOf(l);
    if (t && t.length <= cap) return t;
  }
  const wrapping = el.closest("label");
  if (wrapping) {
    const t = textOf(wrapping);
    if (t && t.length <= (toggle ? MAX_TOGGLE_LABEL : 3 * MAX_LABEL)) return t;
  }
  const beside = toggle ? siblingText(el) : "";
  if (beside) return beside;
  const fieldset = el.closest("fieldset");
  const legend = fieldset ? legendText(fieldset) : "";
  if (fieldset && legend) return `${legend} ${nearestLabelText(el, fieldset)}`.trim();
  return (
    norm(el.getAttribute("placeholder")) || norm(el.getAttribute("title")) || (toggle ? "" : precedingText(el))
  );
}

/** Label rules, first hit wins: aria-labelledby, aria-label, label[for], wrapping label, fieldset legend + nearest label, placeholder, title, preceding text. */
export const labelFor = (el: Element): string => clip(rawLabel(el), MAX_LABEL);

/** Outline name for containers: never text content, which would dump the whole form into one line. */
function explicitName(el: Element): string {
  return norm(el.getAttribute("aria-label")) || labelledBy(el) || norm(el.getAttribute("name"));
}

function accessibleName(el: Element): string {
  const named = norm(el.getAttribute("aria-label"));
  if (named) return named;
  const byIds = labelledBy(el);
  if (byIds) return byIds;
  if (el.localName === "input") return norm(el.getAttribute("value")) || norm(el.getAttribute("alt")) || norm(el.getAttribute("title"));
  return norm(el.textContent) || norm(el.querySelector("img")?.getAttribute("alt")) || norm(el.getAttribute("title"));
}

/** Strips a trailing required marker; an all-marker label is kept as is. */
function stripRequired(s: string): { text: string; marked: boolean } {
  const text = s.replace(REQUIRED_MARK, "");
  return text && text !== s ? { text, marked: true } : { text: s, marked: false };
}

/** Name of the nearest `fieldset > legend` or labelled role=group|radiogroup ancestor. */
function groupName(el: Element): string {
  for (let cur = el.parentElement; cur; cur = cur.parentElement) {
    if (cur.localName === "fieldset") {
      const legend = legendText(cur);
      if (legend) return legend;
    }
    const role = cur.getAttribute("role");
    if (role === "group" || role === "radiogroup") {
      const name = labelledBy(cur) || norm(cur.getAttribute("aria-label"));
      if (name) return name;
    }
  }
  return "";
}

export function isPassword(state: RefState, el: Element): boolean {
  if (state.passwords.has(el)) return true;
  if (inputType(el) === "password") {
    state.passwords.add(el);
    return true;
  }
  return /password/i.test(el.getAttribute("autocomplete") ?? "");
}

const OTHER_CONTROLS =
  "input:not([type=hidden]), select, textarea, [contenteditable], [role=combobox], [role=listbox], [role=textbox], [role=searchbox]";

/**
 * react-select keeps the input empty: the shown choice is in a sibling "single-value"/"multi-value" node, else a hidden input holds it.
 * The widget scope stops at a form, a fieldset or any ancestor holding another control.
 * A hidden input is used only when its name matches the combobox's name or id, so an unrelated CSRF or session token is never borrowed.
 */
function comboValue(el: Element): string {
  const shown = '[class*="single-value"], [class*="multi-value"]';
  const ancestors: Element[] = [];
  const widget: Element[] = [];
  let bounded = true;
  for (let cur: Element | null = el, i = 0; cur && i <= 4; cur = cur.parentElement, i++) {
    if (bounded && (cur.localName === "form" || cur.localName === "fieldset" || Array.from(cur.querySelectorAll(OTHER_CONTROLS)).some((c) => c !== el))) {
      bounded = false;
    }
    if (bounded) widget.push(cur);
    ancestors.push(cur);
  }
  for (const a of widget) {
    const text = Array.from(a.querySelectorAll(shown))
      .filter((n) => !n.parentElement?.closest(shown))
      .map((n) => norm(n.textContent))
      .filter(Boolean);
    if (text.length) return text.join(", ");
  }
  const name = el.getAttribute("name");
  if (name) {
    for (const a of ancestors) {
      const hidden = Array.from(a.querySelectorAll<HTMLInputElement>("input[type=hidden]")).find((h) => h.name === name);
      if (hidden?.value) return hidden.value;
    }
    return "";
  }
  // react-select sets the input id to the hidden input's name; a nameless, id-less widget gets nothing
  const id = el.getAttribute("id");
  for (const a of id ? widget : []) {
    const hidden = Array.from(a.querySelectorAll<HTMLInputElement>("input[type=hidden]")).find((h) => h.name === id);
    if (hidden) return hidden.value;
  }
  return "";
}

function valueOf(state: RefState, el: Element, role: string): string {
  if (isPassword(state, el)) return REDACTED;
  const own = (el as HTMLInputElement).value;
  let v = "";
  if (el.localName === "select") {
    v = Array.from((el as HTMLSelectElement).selectedOptions)
      .map((o) => clip(norm(o.textContent), MAX_LABEL))
      .join(", ");
  } else if (isEditable(el)) {
    v = norm(el.textContent);
  } else if (typeof own === "string") {
    v = own;
  } else if (role === "textbox" || role === "searchbox") {
    v = norm(el.textContent);
  }
  if (!v) v = el.getAttribute("aria-valuetext") ?? el.getAttribute("aria-valuenow") ?? "";
  if (!v && role === "combobox") v = comboValue(el);
  return clip(v, MAX_VALUE);
}

function describeControl(state: RefState, el: Element): Field {
  const tag = el.localName;
  const type = inputType(el);
  const role = roleOf(el);
  const own = stripRequired(rawLabel(el));
  let label = own.text;
  let marked = own.marked;
  if (role === "checkbox" || role === "radio") {
    const group = stripRequired(groupName(el));
    marked ||= group.marked;
    if (group.text && !label.startsWith(group.text)) label = label ? `${group.text}: ${label}` : group.text;
  }
  const field: Field = {
    ref: refFor(state, el),
    tag,
    type: clip(type, MAX_LABEL),
    role,
    label: clip(label, MAX_LABEL),
    name: clip(el.getAttribute("name") ?? "", MAX_LABEL),
    id: clip(el.getAttribute("id") ?? "", MAX_LABEL),
    required: marked || el.hasAttribute("required") || el.getAttribute("aria-required") === "true",
    value: valueOf(state, el, role),
    disabled: el.matches(":disabled") || el.getAttribute("aria-disabled") === "true",
  };
  if (tag === "select") {
    const opts = (el as HTMLSelectElement).options;
    field.options = Array.from({ length: Math.min(opts.length, MAX_OPTIONS) }, (_, i) =>
      clip(norm(opts[i]!.textContent), MAX_LABEL),
    );
    field.optionCount = opts.length;
  }
  if (type === "checkbox" || type === "radio") field.checked = (el as HTMLInputElement).checked;
  else if (STATE_ROLES.has(role)) field.checked = el.getAttribute("aria-checked") === "true" || el.getAttribute("aria-pressed") === "true";
  const description = clip(textByIds(el, "aria-describedby"), MAX_DESCRIPTION);
  if (description) field.description = description;
  if (el.getAttribute("aria-invalid") === "true") field.invalid = true;
  return field;
}

function controlLine(f: Field, el: Element): string {
  const parts = [f.role, quote(f.label)];
  if (f.required) parts.push("required");
  if (f.invalid) parts.push("invalid");
  if (f.disabled) parts.push("disabled");
  if (f.tag === "input" && !["text", "checkbox", "radio"].includes(f.type)) parts.push(`type=${f.type}`);
  if (isEditable(el)) parts.push("contenteditable");
  if (f.checked !== undefined) parts.push(`checked=${f.checked}`);
  if (f.optionCount !== undefined) parts.push(`options=${f.optionCount}`);
  if (f.value) parts.push(`value=${JSON.stringify(f.value)}`);
  return parts.join(" ");
}

const MODAL = "dialog[open], [role=dialog], [role=alertdialog], [aria-modal=true]";
const HIDDEN_ATTR = "[hidden], [inert], [aria-hidden=true]";
const LANDMARK_CONTROLS = "input:not([type=hidden]):not([type=button]):not([type=submit]):not([type=reset]):not([type=image]), select, textarea, [contenteditable], [role=combobox], [role=textbox], [role=searchbox]";

/** Outermost visible modals under `root`; nested ones render inside their parent. */
export function openModals(root: ParentNode): Element[] {
  const hits = Array.from(root.querySelectorAll(MODAL)).filter((el) => isVisible(el) && !el.closest(HIDDEN_ATTR));
  return hits.filter((h) => !hits.some((o) => o !== h && o.contains(h)));
}

function dialogName(el: Element): string {
  const named = explicitName(el) || norm(el.querySelector("h1, h2, h3, [role=heading]")?.textContent);
  return clip(named || accessibleName(el) || labelFor(el), MAX_LABEL);
}

/** A listbox is closed when it is hidden or its trigger (aria-controls or aria-owns) says aria-expanded=false. */
export function isClosedListbox(el: Element): boolean {
  if (!isVisible(el)) return true;
  const id = el.getAttribute("id");
  if (!id) return false;
  const esc = cssEscape(id);
  const root = el.getRootNode() as Document | ShadowRoot;
  return root.querySelector(`[aria-expanded="false"][aria-controls~="${esc}"], [aria-expanded="false"][aria-owns~="${esc}"]`) !== null;
}

/** Only the footer collapses: a nav holds the links an agent needs (pagination, tabs, menus). */
const isFooter = (el: Element): boolean => el.localName === "footer" || el.getAttribute("role") === "contentinfo";

const newBudget = (opts: WalkOptions): Budget => ({ left: opts.limit ?? NODE_LIMIT, truncated: false });

export function buildOutline(state: RefState, root: ParentNode, opts: WalkOptions = {}): OutlineNode[] {
  const nodes: OutlineNode[] = [];
  const budget = newBudget(opts);
  const modals = new Set(openModals(root));
  const visit = (el: Element, depth: number): number | null => {
    if (nodes.length >= MAX_OUTLINE_NODES) {
      budget.truncated = true;
      return null;
    }
    if (modals.has(el)) return null;
    const tag = el.localName;
    const role = roleOf(el);
    if (isFooter(el)) {
      if (!isVisible(el)) return null;
      if (el.querySelector(LANDMARK_CONTROLS)) return depth;
      nodes.push({ depth, text: `footer: ${el.querySelectorAll("a[href], [role=link]").length} links` });
      return null;
    }
    if (role === "listbox" && isClosedListbox(el)) return null;
    const cal = opts.calendar?.(state, el, depth);
    if (cal) {
      nodes.push(...cal);
      return null;
    }
    const heading = /^h[1-6]$/.test(tag);
    if (heading || role === "heading") {
      if (!isVisible(el)) return null;
      const attr = el.getAttribute("aria-level");
      const parsed = attr === null ? 2 : parseInt(attr, 10);
      const level = heading ? ` level=${tag[1]}` : parsed >= 1 && parsed <= 9 ? ` level=${parsed}` : "";
      nodes.push({ depth, text: `heading${level} ${quote(norm(el.textContent))}` });
      return depth;
    }
    if (role === "dialog" || role === "alertdialog") {
      if (!isVisible(el)) return null;
      nodes.push({ depth, text: `dialog: ${dialogName(el)}` });
      return depth + 1;
    }
    if (isFormControl(el)) {
      if (!isVisible(el)) return null;
      if (controlShown(el)) nodes.push({ depth, ref: refFor(state, el), text: controlLine(describeControl(state, el), el) });
      return depth;
    }
    if (OPTION_LIKE.has(role)) {
      if (!isVisible(el)) return null;
      if (hasSize(el)) {
        const selected = el.getAttribute("aria-selected") === "true" ? " selected=true" : "";
        nodes.push({ depth, ref: refFor(state, el), text: `${role} ${quote(accessibleName(el))}${selected}` });
      }
      return depth;
    }
    if (role === "button" || (tag === "a" && el.hasAttribute("href")) || role === "link") {
      if (!isVisible(el)) return null;
      if (hasSize(el)) {
        // a requested href is never clipped (a clipped address would be wrong); a link with an address over 2048 characters is left out
        const href = opts.hrefs && tag === "a" ? (el as HTMLAnchorElement).href : undefined;
        if (href === undefined || href.length <= 2048) nodes.push({ depth, ref: refFor(state, el), text: `${role} ${quote(accessibleName(el))}${href === undefined ? "" : ` href=${href}`}` });
      }
      return depth;
    }
    if (tag === "form" || tag === "fieldset") {
      if (!isVisible(el)) return null;
      const name = tag === "fieldset" ? legendText(el) || explicitName(el) : explicitName(el);
      nodes.push({ depth, text: name ? `${tag} ${quote(name)}` : tag });
      return depth + 1;
    }
    return depth;
  };
  for (const m of modals) {
    if (budget.truncated) break;
    nodes.push({ depth: 0, text: `dialog: ${dialogName(m)}` });
    walk(m, 1, visit, budget);
  }
  if (!budget.truncated) walk(root, 0, visit, budget);
  if (budget.truncated) {
    nodes.push({ depth: 0, text: TRUNCATED_NODES });
    opts.onTruncate?.();
  }
  return nodes;
}

export function buildFields(state: RefState, root: ParentNode, opts: WalkOptions = {}): Field[] {
  const fields: Field[] = [];
  const budget = newBudget(opts);
  walk(root, 0, (el, depth) => {
    if (fields.length >= MAX_FIELDS) {
      budget.truncated = true;
      return null;
    }
    if (!isFormControl(el)) return depth;
    if (!isVisible(el)) return null;
    if (controlShown(el)) fields.push(describeControl(state, el));
    return depth;
  }, budget);
  if (budget.truncated) opts.onTruncate?.();
  return fields;
}

export function extractText(doc: Document, maxChars: number): string {
  const body = doc.body;
  if (!body) return "";
  let root: Element = body;
  for (const sel of ["main", "article", "[role=main]"]) {
    const found = doc.querySelector(sel);
    if (found && isVisible(found)) {
      root = found;
      break;
    }
  }
  const lines: string[] = [];
  let cur = "";
  let size = 0;
  let done = false;
  const flush = () => {
    const t = norm(cur);
    if (t) {
      lines.push(t);
      size += t.length + 1;
      if (size - 1 > maxChars) done = true;
    }
    cur = "";
  };
  type Task = Node | (() => void);
  const stack: Task[] = [];
  const modals = openModals(body);
  const rendered = new Set<Element>();
  const pushAll = (nodes: ArrayLike<Node>): void => {
    for (let i = nodes.length - 1; i >= 0; i--) stack.push(nodes[i]!);
  };
  const visit = (node: Node): void => {
    if (node.nodeType === 3) {
      cur += node.nodeValue ?? "";
      if (cur.length > maxChars) {
        cur = norm(cur);
        if (size + cur.length - 1 > maxChars) done = true;
      }
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node as Element;
    const tag = el.localName;
    if (SKIP_TAGS.has(tag) || tag === "textarea" || tag === "select" || tag === "datalist" || hiddenByAttr(el) || rendered.has(el)) return;
    if (tag === "dialog" && !el.hasAttribute("open")) return;
    if (tag === "br") {
      flush();
      return;
    }
    if (tag === "slot") {
      const assigned = (el as HTMLSlotElement).assignedNodes({ flatten: true });
      pushAll(assigned.length ? assigned : el.childNodes);
      return;
    }
    const block = BLOCK_TAGS.has(tag) || modals.includes(el);
    // blocks, shadow hosts and custom elements get the full style check; checking every inline element is too slow on large pages
    if ((block || el.shadowRoot || tag.includes("-")) && !isVisible(el)) return;
    if (block) flush();
    stack.push(() => {
      if (tag === "td" || tag === "th") cur += " ";
      if (block) flush();
    });
    pushAll((el.shadowRoot ?? el).childNodes);
  };
  const drain = (): void => {
    while (stack.length && !done) {
      const t = stack.pop()!;
      if (typeof t === "function") t();
      else visit(t);
    }
  };
  // an open dialog is what the user is looking at, so its text comes before the page's
  for (const m of modals) {
    stack.push(m);
    drain();
    flush();
    rendered.add(m);
  }
  if (isVisible(root)) {
    stack.push(root);
    drain();
  }
  flush();
  const text = lines.join("\n");
  return text.length > maxChars ? text.slice(0, maxChars) + "\n[truncated]" : text;
}
