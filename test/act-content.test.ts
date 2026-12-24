// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  NOT_CLICKABLE, STALE_REF, clickEl, fillEl, findOption, focusEl, isSubmitControl, markEl, optionCenter, optionState, pointerClick, probe, readBack, readChoice, selectOption,
  setChecked, unmarkEl, uploadEl,
} from "../src/extension/content/act.js";
import { createRefState, refFor } from "../src/extension/content/dom.js";

afterEach(() => {
  Reflect.deleteProperty(document, "elementFromPoint");
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

function setup(html: string) {
  document.body.innerHTML = html;
  const state = createRefState();
  const ref = (sel: string) => refFor(state, document.querySelector(sel)!);
  return { state, ref };
}

describe("fillEl", () => {
  it("sets an input through the native setter, fires input, change and blur, and reads back", async () => {
    const { state, ref } = setup('<input id="a">');
    const el = document.querySelector<HTMLInputElement>("#a")!;
    const seen: string[] = [];
    for (const t of ["input", "change", "blur"]) el.addEventListener(t, () => seen.push(t));
    el.focus();
    expect(await fillEl(state, { ref: ref("#a"), value: "Ada" })).toEqual({ stuck: true, actual: "Ada" });
    expect(el.value).toBe("Ada");
    expect(seen).toEqual(["input", "change", "blur"]);
  });

  it("bypasses an instance-level value tracker the way React needs", async () => {
    const { state, ref } = setup('<input id="a">');
    const el = document.querySelector<HTMLInputElement>("#a")!;
    let tracked = "";
    Object.defineProperty(el, "value", { configurable: true, get: () => tracked, set: (v: string) => void (tracked = "swallowed:" + v) });
    const proto = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!;
    el.addEventListener("input", () => (tracked = proto.get!.call(el)));
    expect(await fillEl(state, { ref: ref("#a"), value: "x" })).toEqual({ stuck: true, actual: "x" });
  });

  it("fills a textarea and a contenteditable", async () => {
    const { state, ref } = setup('<textarea id="t"></textarea><div id="c" contenteditable="true">old</div>');
    expect(await fillEl(state, { ref: ref("#t"), value: "line1\nline2" })).toMatchObject({ stuck: true });
    expect(await fillEl(state, { ref: ref("#c"), value: "new text" })).toEqual({ stuck: true, actual: "new text" });
    expect(document.querySelector("#c")!.textContent).toBe("new text");
  });

  it("reports stuck:false when the page rewrites the value", async () => {
    const { state, ref } = setup('<input id="a">');
    const el = document.querySelector<HTMLInputElement>("#a")!;
    Object.defineProperty(el, "value", { configurable: true, get: () => "", set: () => undefined });
    expect(await fillEl(state, { ref: ref("#a"), value: "Ada" })).toEqual({ stuck: false, actual: "" });
  });

  it("refuses password fields, including ones that flipped their type", async () => {
    const { state, ref } = setup('<input id="p" type="password" value="hunter2">');
    expect(await fillEl(state, { ref: ref("#p"), value: "x" })).toEqual({ error: "refusing to fill a password field" });
    expect((document.querySelector("#p") as HTMLInputElement).value).toBe("hunter2");
  });

  it("refuses disabled, read-only and non-text elements", async () => {
    const { state, ref } = setup('<input id="d" disabled><input id="r" readonly><button id="b">x</button>');
    expect(await fillEl(state, { ref: ref("#d"), value: "x" })).toMatchObject({ error: expect.stringContaining("disabled") });
    expect(await fillEl(state, { ref: ref("#r"), value: "x" })).toMatchObject({ error: expect.stringContaining("read-only") });
    expect(await fillEl(state, { ref: ref("#b"), value: "x" })).toMatchObject({ error: expect.stringContaining("not a text field") });
  });

  it("rejects an unknown or detached ref as stale", async () => {
    const { state, ref } = setup('<input id="a">');
    const r = ref("#a");
    expect(await fillEl(state, { ref: "e999", value: "x" })).toEqual({ error: STALE_REF });
    document.querySelector("#a")!.remove();
    expect(await fillEl(state, { ref: r, value: "x" })).toEqual({ error: STALE_REF });
  });
});

describe("focusEl and readBack", () => {
  it("focuses with the text selected, and read-back can blur", () => {
    const { state, ref } = setup('<input id="a" value="abc">');
    const el = document.querySelector<HTMLInputElement>("#a")!;
    expect(focusEl(state, { ref: ref("#a"), select: true })).toEqual({ focused: true });
    expect(document.activeElement).toBe(el);
    expect(el.selectionStart).toBe(0);
    expect(el.selectionEnd).toBe(3);
    expect(readBack(state, { ref: ref("#a"), value: "abc", blur: true })).toEqual({ stuck: true, actual: "abc" });
    expect(document.activeElement).not.toBe(el);
  });
});

describe("selectOption", () => {
  const html = '<select id="s"><option value="y">Yes</option><option value="n">No thanks</option></select>';
  it("matches by value or visible text and fires change", () => {
    const { state, ref } = setup(html);
    const onChange = vi.fn();
    document.querySelector("#s")!.addEventListener("change", onChange);
    expect(selectOption(state, { ref: ref("#s"), option: "no thanks" })).toEqual({ value: "n", text: "No thanks" });
    expect(selectOption(state, { ref: ref("#s"), option: "y" })).toEqual({ value: "y", text: "Yes" });
    expect(onChange).toHaveBeenCalledTimes(2);
  });
  it("reports only a count when none match and rejects non-selects without the tag name", () => {
    const { state, ref } = setup(html + "<div id='d'></div>");
    const miss = selectOption(state, { ref: ref("#s"), option: "maybe" }) as { error: string };
    expect(miss.error).toBe('no option "maybe" matched; 2 options');
    expect(miss.error).not.toContain("Yes");
    expect(miss.error).not.toContain("No thanks");
    expect((selectOption(state, { ref: ref("#s"), option: "x".repeat(300) }) as { error: string }).error.length).toBeLessThan(160);
    const notSelect = selectOption(state, { ref: ref("#d"), option: "x" }) as { error: string };
    expect(notSelect.error).toContain("not a native select");
    expect(notSelect.error).not.toContain("div");
  });
});

describe("setChecked", () => {
  it("toggles a checkbox only when needed and verifies the result", async () => {
    const { state, ref } = setup('<input id="c" type="checkbox">');
    expect(await setChecked(state, { ref: ref("#c"), on: true })).toEqual({ checked: true });
    expect(await setChecked(state, { ref: ref("#c"), on: true })).toEqual({ checked: true });
    expect(await setChecked(state, { ref: ref("#c"), on: false })).toEqual({ checked: false });
  });
  it("handles aria switches and refuses to uncheck a radio", async () => {
    const { state, ref } = setup('<div id="s" role="switch" aria-checked="false"></div><input id="r" type="radio" checked>');
    document.querySelector("#s")!.addEventListener("click", (e) => (e.currentTarget as Element).setAttribute("aria-checked", "true"));
    expect(await setChecked(state, { ref: ref("#s"), on: true })).toEqual({ checked: true });
    expect(await setChecked(state, { ref: ref("#r"), on: false })).toMatchObject({ error: expect.stringContaining("radio") });
  });
  it("fails when the page reverts the click and rejects other elements", async () => {
    const { state, ref } = setup('<input id="c" type="checkbox"><p id="p"></p>');
    document.querySelector("#c")!.addEventListener("click", (e) => e.preventDefault());
    expect(await setChecked(state, { ref: ref("#c"), on: true })).toMatchObject({ error: expect.stringContaining("did not change") });
    expect(await setChecked(state, { ref: ref("#p"), on: true })).toMatchObject({ error: expect.stringContaining("not a checkbox") });
  });
});

describe("click and isSubmit", () => {
  it.each([
    ['<form><button id="x" type="submit">Go</button></form>', true],
    ['<form><button id="x">Go</button></form>', true],
    ['<form><input id="x" type="submit"></form>', true],
    ['<form><input id="x" type="image" src="a.png"></form>', true],
    ['<form><button id="x" type="button">Go</button></form>', false],
    ['<form><button id="x" type="reset">Go</button></form>', false],
    ['<button id="x">Go</button>', false],
    ['<a id="x" href="#">Go</a>', false],
  ])("%s -> %s", (html, expected) => {
    setup(html);
    expect(isSubmitControl(document.querySelector("#x")!)).toBe(expected);
  });

  it("clicks and reports isSubmit without submitting anything itself", () => {
    const { state, ref } = setup('<form><button id="x">Go</button></form>');
    const onClick = vi.fn((e: Event) => e.preventDefault());
    document.querySelector("#x")!.addEventListener("click", onClick);
    expect(clickEl(state, { ref: ref("#x") })).toEqual({ clicked: true, isSubmit: true });
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("refuses disabled controls and stale refs", () => {
    const { state, ref } = setup('<button id="x" disabled>Go</button>');
    expect(clickEl(state, { ref: ref("#x") })).toMatchObject({ error: expect.stringContaining("disabled") });
    expect(clickEl(state, { ref: "e404" })).toEqual({ error: STALE_REF });
  });
});

describe("upload", () => {
  class FakeDT {
    files: File[] = [];
    items = { add: (f: File) => void this.files.push(f) };
  }
  const data = Buffer.from("hello").toString("base64");

  it("sets files through DataTransfer and fires change", () => {
    vi.stubGlobal("DataTransfer", FakeDT);
    const { state, ref } = setup('<input id="f" type="file">');
    const el = document.querySelector<HTMLInputElement>("#f")!;
    Object.defineProperty(el, "files", { configurable: true, writable: true, value: [] });
    const onChange = vi.fn();
    el.addEventListener("change", onChange);
    expect(uploadEl(state, { ref: ref("#f"), name: "resume.pdf", mime: "application/pdf", data })).toEqual({ files: ["resume.pdf"] });
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("asks for the debugger when DataTransfer is missing or the input drops the file", () => {
    const { state, ref } = setup('<input id="f" type="file">');
    const a = { ref: ref("#f"), name: "resume.pdf", mime: "application/pdf", data };
    expect(uploadEl(state, a)).toEqual({ viaDebugger: true });
    vi.stubGlobal("DataTransfer", FakeDT);
    expect(uploadEl(state, a)).toEqual({ viaDebugger: true });
  });

  it("rejects non-file inputs, and mark/unmark tag and clean the input", () => {
    const { state, ref } = setup('<input id="t"><input id="f" type="file">');
    expect(uploadEl(state, { ref: ref("#t"), name: "a", mime: "x", data })).toMatchObject({ error: expect.stringContaining("not a file input") });
    expect(markEl(state, { ref: ref("#f"), token: "tok" })).toEqual({ marked: true });
    expect(document.querySelector('[data-tabhand-upload="tok"]')).not.toBeNull();
    expect(unmarkEl(state, { ref: ref("#f") })).toEqual({ files: [] });
    expect(document.querySelector("[data-tabhand-upload]")).toBeNull();
  });

  it("resolves the hidden file input behind an upload button or label", () => {
    vi.stubGlobal("DataTransfer", FakeDT);
    const { state, ref } = setup(
      '<div><span><button id="b">Upload resume</button></span><input id="f" type="file" hidden></div>' +
        '<label id="l" for="g">Attach</label><input id="g" type="file" hidden>',
    );
    for (const id of ["#f", "#g"]) Object.defineProperty(document.querySelector(id)!, "files", { configurable: true, writable: true, value: [] });
    const a = { name: "resume.pdf", mime: "application/pdf", data };
    expect(uploadEl(state, { ref: ref("#b"), ...a })).toEqual({ files: ["resume.pdf"] });
    expect(document.querySelector<HTMLInputElement>("#f")!.files?.[0]?.name).toBe("resume.pdf");
    expect(uploadEl(state, { ref: ref("#l"), ...a })).toEqual({ files: ["resume.pdf"] });
    expect(markEl(state, { ref: ref("#b"), token: "tok" })).toEqual({ marked: true });
    expect(document.querySelector("#f")!.getAttribute("data-tabhand-upload")).toBe("tok");
  });

  it("sends an upload button with no single input behind it to the file chooser path", () => {
    const { state, ref } = setup(
      '<div><button id="b">Upload</button><input type="file"><input type="file"></div><button id="n">Upload</button><div id="d">x</div>',
    );
    const a = { name: "a", mime: "x", data };
    expect(uploadEl(state, { ref: ref("#b"), ...a })).toEqual({ viaChooser: true });
    expect(uploadEl(state, { ref: ref("#n"), ...a })).toEqual({ viaChooser: true });
    expect(uploadEl(state, { ref: ref("#d"), ...a })).toMatchObject({ error: expect.stringContaining("no single file input") });
  });
});

describe("probe", () => {
  it("finds text or a selector and reports an invalid selector", () => {
    setup("<p id='p'>Saved successfully</p>");
    expect(probe({ text: "Saved" })).toEqual({ found: true });
    expect(probe({ text: "Nope" })).toEqual({ found: false });
    expect(probe({ selector: "#p" })).toEqual({ found: true });
    expect(probe({ selector: "#zzz" })).toEqual({ found: false });
    expect(probe({ selector: "[[" })).toMatchObject({ error: expect.stringContaining("invalid selector") });
  });
});

describe("focusEl", () => {
  it("plain focus keeps the content and puts the caret at the end, so a key appends", () => {
    const { state, ref } = setup('<input id="a" value="xy">');
    const el = document.querySelector<HTMLInputElement>("#a")!;
    expect(focusEl(state, { ref: ref("#a") })).toEqual({ focused: true });
    expect(document.activeElement).toBe(el);
    expect([el.selectionStart, el.selectionEnd]).toEqual([2, 2]);
    el.setRangeText("a", el.selectionStart!, el.selectionEnd!, "end");
    expect(el.value).toBe("xya");
  });

  it("select mode selects everything so insertText replaces the value", () => {
    const { state, ref } = setup('<input id="a" value="xy">');
    const el = document.querySelector<HTMLInputElement>("#a")!;
    focusEl(state, { ref: ref("#a"), select: true });
    expect([el.selectionStart, el.selectionEnd]).toEqual([0, 2]);
  });

  it("refuses password and disabled fields in both modes", () => {
    const { state, ref } = setup('<input id="p" type="password"><input id="d" disabled>');
    for (const select of [false, true]) {
      expect(focusEl(state, { ref: ref("#p"), select })).toEqual({ error: "refusing to fill a password field" });
      expect(focusEl(state, { ref: ref("#d"), select })).toEqual({ error: "field is disabled or read-only" });
    }
    expect(document.activeElement).toBe(document.body);
  });

  it("plain focus accepts a read-only input (combobox keys) but select mode refuses it", () => {
    const { state, ref } = setup('<input id="r" readonly role="combobox">');
    expect(focusEl(state, { ref: ref("#r") })).toEqual({ focused: true });
    expect(document.activeElement).toBe(document.querySelector("#r"));
    (document.activeElement as HTMLElement).blur();
    expect(focusEl(state, { ref: ref("#r"), select: true })).toEqual({ error: "field is disabled or read-only" });
    expect(document.activeElement).toBe(document.body);
  });

  it("plain focus on a contenteditable collapses the caret at the end and keeps the text", () => {
    const { state, ref } = setup('<div id="c" contenteditable>hello</div>');
    const el = document.querySelector<HTMLElement>("#c")!;
    expect(focusEl(state, { ref: ref("#c") })).toEqual({ focused: true });
    const range = window.getSelection()!.getRangeAt(0);
    expect(range.collapsed).toBe(true);
    expect(range.endContainer === el || el.contains(range.endContainer)).toBe(true);
    expect(range.endOffset).toBe(range.endContainer === el ? el.childNodes.length : 5);
    expect(el.textContent).toBe("hello");
  });

  it("plain focus on an email input does not throw when selection is unsupported", () => {
    const { state, ref } = setup('<input id="e" type="email" value="a@b.c">');
    const el = document.querySelector<HTMLInputElement>("#e")!;
    expect(focusEl(state, { ref: ref("#e") })).toEqual({ focused: true });
    expect(document.activeElement).toBe(el);
    expect(el.value).toBe("a@b.c");
  });
});

describe("error strings carry no page-derived tag names", () => {
  it("omits the tag name for fill, check and upload targets", async () => {
    const { state, ref } = setup('<custom-widget id="w"></custom-widget>');
    const r = ref("#w");
    for (const out of [await fillEl(state, { ref: r, value: "x" }), await setChecked(state, { ref: r, on: true }), markEl(state, { ref: r, token: "t" })]) {
      expect((out as { error: string }).error).not.toContain("custom-widget");
    }
  });
});

type Found = { ref: string } | { found: false; count: number; popup: boolean; searchable?: string } | { error: string };
const find = (state: ReturnType<typeof setup>["state"], ref: string, option: string) => findOption(state, { ref, option }) as Found;
const idOf = (state: ReturnType<typeof setup>["state"], r: Found): string | undefined =>
  "ref" in r ? findById(state, r.ref) : undefined;
function findById(state: ReturnType<typeof setup>["state"], ref: string): string | undefined {
  return [...document.querySelectorAll("[id]")].find((e) => state.byEl.get(e) === ref)?.id;
}

describe("findOption", () => {
  it("finds ARIA options, ignoring hidden ones and the trigger's own text", () => {
    const { state, ref } = setup(
      `<div id="t" role="combobox">Dev</div><ul role="listbox"><li id="a" role="option">Design</li><li id="b" role="option" hidden>Dev</li><li id="c" role="option">Dev</li></ul>`,
    );
    expect(idOf(state, find(state, ref("#t"), "dev"))).toBe("c");
  });

  it("scopes to aria-controls when several lists carry the same text", () => {
    const { state, ref } = setup(
      `<div id="t" role="combobox" aria-controls="m"></div><ul id="o"><li id="x" role="option">Same</li></ul><ul id="m"><li id="y" role="option">Same</li></ul>`,
    );
    expect(idOf(state, find(state, ref("#t"), "Same"))).toBe("y");
  });

  it("finds role-less li and div items of a popover (marketplace shape)", () => {
    const { state, ref } = setup(
      `<div id="t" role="combobox">Select a category</div><div class="pop"><input id="q"><ul><li id="a">Admin &amp; Customer Support</li><li id="b">Consulting &amp; HR</li><li><span id="c">Development &amp; IT</span></li></ul></div>`,
    );
    expect(idOf(state, find(state, ref("#t"), "Development & IT"))).toBe("c");
    expect(idOf(state, find(state, ref("#t"), "consulting & hr"))).toBe("b");
  });

  it("prefers exact over prefix, takes a unique prefix, refuses ambiguity and bare substrings", () => {
    const { state, ref } = setup(
      `<div id="t" role="combobox"></div><ul role="listbox"><li id="a" role="option">Java</li><li id="b" role="option">JavaScript</li><li id="c" role="option">TypeScript</li><li id="d" role="option">Type Theory</li></ul>`,
    );
    expect(idOf(state, find(state, ref("#t"), "java"))).toBe("a");
    expect(idOf(state, find(state, ref("#t"), "Typesc"))).toBe("c");
    const amb = find(state, ref("#t"), "Type") as { error: string };
    expect(amb.error).toBe("ambiguous: 2 options match");
    expect(find(state, ref("#t"), "Script")).toMatchObject({ found: false, count: 4 });
  });

  it("does not prefix-match page text outside any popup", () => {
    const { state, ref } = setup(`<div id="t" role="combobox"></div><div>Python developer needed</div>`);
    expect(find(state, ref("#t"), "Python")).toMatchObject({ found: false, count: 1 });
  });

  it("takes the first exact match after the trigger when several tie", () => {
    const { state, ref } = setup(
      `<div id="a" role="option">Same</div><div id="t" role="combobox"></div><div id="b" role="option">Same</div><div id="c" role="option">Same</div>`,
    );
    expect(idOf(state, find(state, ref("#t"), "Same"))).toBe("b");
  });

  it("fails with a count, not page text, when exact matches all precede the trigger", () => {
    const { state, ref } = setup(`<div role="option">Same</div><div role="option">Same</div><div id="t" role="combobox"></div>`);
    const r = find(state, ref("#t"), "Same") as { error: string };
    expect(r.error).toBe("ambiguous: 2 options match");
  });

  it("reports searchable when the focused text input is the trigger itself", () => {
    const { state, ref } = setup(`<input id="t" role="combobox">`);
    document.querySelector<HTMLInputElement>("#t")!.focus();
    expect(find(state, ref("#t"), "Anything")).toMatchObject({ found: false, count: 0, searchable: ref("#t") });
  });

  it("reports searchable for a focused input inside the controlled popup", () => {
    const { state, ref } = setup(`<div id="t" role="combobox" aria-controls="p"></div><div id="p"><input id="q"></div>`);
    document.querySelector<HTMLInputElement>("#q")!.focus();
    expect(find(state, ref("#t"), "Anything")).toMatchObject({ searchable: ref("#q") });
  });

  it("is not searchable without a focused text input", () => {
    const { state, ref } = setup(`<div id="t" role="combobox"></div>`);
    expect(find(state, ref("#t"), "x")).toMatchObject({ found: false, count: 0 });
  });

  it("fails on a stale ref and an empty option", () => {
    const { state, ref } = setup(`<div id="t"></div>`);
    expect((find(state, ref("#t"), "  ") as { error: string }).error).toContain("empty");
    expect((find(state, "e99", "x") as { error: string }).error).toBe(STALE_REF);
  });
});

describe("pointerClick", () => {
  it("fires the five events in order", () => {
    const { state, ref } = setup(`<div id="o">Item</div>`);
    const seen: string[] = [];
    for (const t of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) document.querySelector("#o")!.addEventListener(t, () => seen.push(t));
    expect(pointerClick(state, { ref: ref("#o") })).toEqual({ clicked: true, before: "Item" });
    expect(seen).toEqual(["pointerdown", "mousedown", "pointerup", "mouseup", "click"]);
  });

  it("open leaves an expanded trigger alone and focuses a collapsed one", () => {
    const { state, ref } = setup(`<input id="t" aria-expanded="true"><input id="u">`);
    let clicks = 0;
    for (const id of ["#t", "#u"]) document.querySelector(id)!.addEventListener("click", () => clicks++);
    expect(pointerClick(state, { ref: ref("#t"), open: true })).toMatchObject({ clicked: false });
    expect(pointerClick(state, { ref: ref("#u"), open: true })).toMatchObject({ clicked: true });
    expect(clicks).toBe(1);
    expect(document.activeElement).toBe(document.querySelector("#u"));
  });

  it("refuses a disabled element", () => {
    const { state, ref } = setup(`<div id="o" aria-disabled="true">x</div>`);
    expect(pointerClick(state, { ref: ref("#o") })).toEqual({ error: "element is disabled" });
  });
});

describe("optionCenter", () => {
  it("returns the center of a sized element and fails when it has no box", () => {
    const { state, ref } = setup(`<div id="o">x</div>`);
    const o = document.querySelector("#o")!;
    o.getBoundingClientRect = () => ({ left: 10, top: 20, width: 100, height: 40 }) as DOMRect;
    document.elementFromPoint = () => o;
    expect(optionCenter(state, { ref: ref("#o") })).toEqual({ x: 60, y: 40 });
    document.elementFromPoint = () => document.body;
    expect(optionCenter(state, { ref: ref("#o") })).toEqual({ error: NOT_CLICKABLE });
    o.getBoundingClientRect = () => ({ left: 0, top: 0, width: 0, height: 0 }) as DOMRect;
    expect(optionCenter(state, { ref: ref("#o") })).toHaveProperty("error");
  });
});

type St = ReturnType<typeof setup>["state"];
const choice = (state: St, a: Parameters<typeof readChoice>[1]) => readChoice(state, a) as { verified: boolean; noEffect: boolean };

describe("readChoice", () => {
  it("true when the trigger text or value shows the option", () => {
    const { state, ref } = setup(`<div id="t">  development &amp; it </div><input id="i" value="Done">`);
    expect(choice(state, { ref: ref("#t"), option: "Development & IT" }).verified).toBe(true);
    expect(choice(state, { ref: ref("#i"), option: "done" }).verified).toBe(true);
  });

  it("true through aria-activedescendant or a selected option in the clicked option's popup", () => {
    const { state, ref } = setup(
      `<div id="t" aria-activedescendant="o1"></div><div id="o1">Pick</div><ul id="pop"><li id="x" aria-selected="true">Other</li></ul>`,
    );
    expect(choice(state, { ref: ref("#t"), option: "Pick" }).verified).toBe(true);
    expect(choice(state, { ref: ref("#t"), option: "Other", optionRef: ref("#x") }).verified).toBe(true);
  });

  it("ignores an aria-selected element outside the option's popup and the controlled element", () => {
    const { state, ref } = setup(`<div id="t">Select</div><div aria-selected="true">Other</div><ul role="listbox"><li id="x">Other</li></ul>`);
    expect(choice(state, { ref: ref("#t"), option: "Other", optionRef: ref("#x") }).verified).toBe(false);
  });

  it("true when the popup closed and the text changed to include the option", () => {
    const { state, ref } = setup(`<div id="t" aria-expanded="false">Cat: Development &amp; IT</div>`);
    expect(choice(state, { ref: ref("#t"), option: "Development & IT", before: "Select" }).verified).toBe(true);
  });

  it("true when the trigger shows a distinctive part of the option that it did not show before", () => {
    const { state, ref } = setup(`<input id="t" value="+91"><input id="u" value="India"><input id="v" value="+44"><input id="w" value="+1">`);
    const opt = "India (+91)";
    expect(choice(state, { ref: ref("#t"), option: opt, before: "" }).verified).toBe(true);
    expect(choice(state, { ref: ref("#u"), option: opt, before: "Select" }).verified).toBe(true);
    expect(choice(state, { ref: ref("#v"), option: opt, before: "+44" }).verified).toBe(false);
    expect(choice(state, { ref: ref("#w"), option: opt, before: "+1" }).verified).toBe(false);
    expect(choice(state, { ref: ref("#w"), option: opt, before: "Select" }).verified).toBe(false);
  });

  it("an option part that the trigger already showed before proves nothing", () => {
    const { state, ref } = setup(`<input id="t" value="+91 India">`);
    expect(choice(state, { ref: ref("#t"), option: "India (+91)", before: "India +91" }).verified).toBe(false);
  });

  it("false when nothing changed, or the popup is still open", () => {
    const { state, ref } = setup(`<div id="t">Select</div><div id="u" aria-expanded="true">Cat: Dev</div>`);
    expect(choice(state, { ref: ref("#t"), option: "Dev", before: "Select" }).verified).toBe(false);
    expect(choice(state, { ref: ref("#u"), option: "Dev", before: "Select" }).verified).toBe(false);
  });

  it("noEffect only when the option is still shown and the trigger text is unchanged", () => {
    const { state, ref } = setup(`<div id="t" aria-expanded="true">Select</div><ul><li id="o">Dev</li></ul>`);
    const base = { ref: ref("#t"), option: "Dev", before: "Select", optionRef: ref("#o") };
    expect(choice(state, base).noEffect).toBe(true);
    expect(choice(state, { ...base, before: "Other" }).noEffect).toBe(false);
    document.querySelector("#o")!.remove();
    expect(choice(state, base).noEffect).toBe(false);
  });

  it("noEffect is false for an option in a multi-select listbox, so no second click un-picks it", () => {
    const { state, ref } = setup(`<div id="t" aria-expanded="true">Select</div><ul role="listbox" aria-multiselectable="true"><li id="o">Dev</li></ul>`);
    expect(choice(state, { ref: ref("#t"), option: "Dev", before: "Select", optionRef: ref("#o"), shown: 0 }).noEffect).toBe(false);
  });

  it("noEffect is false for a checkbox-row option", () => {
    const { state, ref } = setup(`<div id="t" aria-expanded="true">Select</div><ul><li id="o"><input type="checkbox">Dev</li></ul>`);
    expect(choice(state, { ref: ref("#t"), option: "Dev", before: "Select", optionRef: ref("#o"), shown: 0 }).noEffect).toBe(false);
  });

  it("noEffect is false when a chip with the option text appeared", () => {
    const { state, ref } = setup(`<div id="t" aria-expanded="true">Select</div><span class="chip">Dev</span><ul><li id="o">Dev</li></ul>`);
    expect(choice(state, { ref: ref("#t"), option: "Dev", before: "Select", optionRef: ref("#o"), shown: 0 }).noEffect).toBe(false);
  });

  it("noEffect is true for a plain option when nothing changed", () => {
    const { state, ref } = setup(`<div id="t" aria-expanded="true">Select</div><ul><li id="o">Dev</li></ul>`);
    expect(choice(state, { ref: ref("#t"), option: "Dev", before: "Select", optionRef: ref("#o"), shown: 0 }).noEffect).toBe(true);
  });

  it("noEffect is false when the first click closed the popup", () => {
    const { state, ref } = setup(`<div id="t" aria-expanded="false">Select</div><ul><li id="o">Dev</li></ul>`);
    expect(choice(state, { ref: ref("#t"), option: "Dev", before: "Select", optionRef: ref("#o") }).noEffect).toBe(false);
  });
});

describe("readChoice after typing into the trigger", () => {
  const typed = (state: St, r: string, extra: Partial<Parameters<typeof readChoice>[1]> = {}) =>
    choice(state, { ref: r, option: "TypeScript", before: "", typedInto: true, shown: 0, ...extra }).verified;

  it("true when the label was written and the picked option is gone", () => {
    const { state, ref } = setup(`<input id="i" value="TypeScript"><ul><li id="o" hidden>TypeScript</li></ul>`);
    expect(typed(state, ref("#i"), { optionRef: ref("#o") })).toBe(true);
  });

  it("true when a chip was added and the input cleared", () => {
    const { state, ref } = setup(`<input id="i" value=""><ul><li id="o">TypeScript</li></ul><span class="chip">TypeScript</span>`);
    expect(typed(state, ref("#i"), { optionRef: ref("#o") })).toBe(true);
  });

  it("false when the input was cleared but no chip appeared", () => {
    const { state, ref } = setup(`<input id="i" value=""><ul><li id="o">TypeScript</li></ul>`);
    expect(typed(state, ref("#i"), { optionRef: ref("#o") })).toBe(false);
  });

  it("false when the input still holds the typed text and the popup is open", () => {
    const { state, ref } = setup(`<input id="i" value="TypeScript"><ul><li id="o">TypeScript</li></ul>`);
    expect(typed(state, ref("#i"), { optionRef: ref("#o") })).toBe(false);
  });

  it("false when the chip was already there before the pick", () => {
    const { state, ref } = setup(`<input id="i" value=""><ul><li id="o">TypeScript</li></ul><span class="chip">TypeScript</span>`);
    expect(typed(state, ref("#i"), { optionRef: ref("#o"), shown: 1 })).toBe(false);
  });
});

describe("custom dropdown fixture", () => {
  /** Marketplace shape: a role=combobox trigger that renders a plain div popover with a focused search input on mousedown. */
  function marketplace(opens = true) {
    const out = setup(`<div id="t" role="combobox">Select a category</div><button id="cancel">Cancel</button>`);
    const t = document.querySelector<HTMLElement>("#t")!;
    t.addEventListener("mousedown", () => {
      if (!opens) return;
      const pop = document.createElement("div");
      pop.innerHTML = `<input id="q"><ul><li id="a">Admin</li><li id="b">Development &amp; IT</li><li id="c">Cancel</li></ul>`;
      for (const li of pop.querySelectorAll("li")) {
        li.addEventListener("mousedown", () => {
          t.textContent = li.textContent;
          pop.remove();
        });
      }
      document.body.append(pop);
      pop.querySelector<HTMLInputElement>("#q")!.focus();
    });
    return out;
  }

  it("opens, finds a plain li that appeared with the popup, picks it and verifies", () => {
    const { state, ref } = marketplace();
    expect(pointerClick(state, { ref: ref("#t"), open: true })).toEqual({ clicked: true, before: "Select a category" });
    const hit = find(state, ref("#t"), "development & it") as { ref: string };
    expect(pointerClick(state, { ref: hit.ref })).toMatchObject({ clicked: true });
    expect(document.querySelector("#t")!.textContent).toBe("Development & IT");
    expect(readChoice(state, { ref: ref("#t"), option: "Development & IT", before: "Select a category", optionRef: hit.ref })).toEqual({
      verified: true,
      noEffect: false,
    });
  });

  it("reports the search input that appeared with the popup as searchable", () => {
    const { state, ref } = marketplace();
    pointerClick(state, { ref: ref("#t"), open: true });
    expect(find(state, ref("#t"), "Nothing like it")).toMatchObject({ found: false, searchable: ref("#q") });
  });

  it("does not click a page button when the dropdown did not open", () => {
    const { state, ref } = marketplace(false);
    pointerClick(state, { ref: ref("#t"), open: true });
    expect(find(state, ref("#t"), "Cancel")).toMatchObject({ found: false, count: 0 });
  });

  it("never offers buttons without an open snapshot", () => {
    const { state, ref } = marketplace(false);
    expect(find(state, ref("#t"), "Cancel")).toMatchObject({ found: false, count: 0 });
  });

  it("does not offer a pre-existing focused input as searchable", () => {
    const { state, ref } = setup(`<div id="t" role="combobox"></div><input id="q">`);
    pointerClick(state, { ref: ref("#t"), open: true });
    document.querySelector<HTMLInputElement>("#q")!.focus();
    expect(find(state, ref("#t"), "x")).toMatchObject({ found: false, count: 0 });
  });

  it("fails as ambiguous on two exact fallback hits instead of guessing", () => {
    const { state, ref } = setup(`<div id="t" role="combobox"></div>`);
    pointerClick(state, { ref: ref("#t"), open: true });
    const root = document.createElement("div");
    root.innerHTML = `<div>Dup</div><div>Dup</div>`;
    document.body.append(root);
    expect(find(state, ref("#t"), "Dup")).toEqual({ error: "ambiguous: 2 options match" });
  });
});

describe("verify after re-render", () => {
  const nativeSet = (el: HTMLInputElement, v: string) => Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, v);

  it("re-resolves a replaced input by id and re-points the ref", async () => {
    const { state, ref } = setup('<div id="host"><input id="a"></div>');
    const r = ref("#a");
    document.querySelector("#a")!.addEventListener("input", () => {
      document.querySelector("#host")!.innerHTML = '<input id="a">';
      setTimeout(() => nativeSet(document.querySelector<HTMLInputElement>("#a")!, "Ada"), 5);
    });
    expect(await fillEl(state, { ref: r, value: "Ada" })).toEqual({ stuck: true, actual: "Ada" });
    expect(state.byEl.get(document.querySelector("#a")!)).toBe(r);
  });

  it("re-resolves by name and type, then by role and label", async () => {
    const byName = setup('<div id="host"><input name="n" type="text"></div>');
    const input = document.querySelector("input")!;
    input.addEventListener("input", () => (document.querySelector("#host")!.innerHTML = '<input name="n" type="text">'));
    expect(await fillEl(byName.state, { ref: byName.ref("input"), value: "" })).toMatchObject({ stuck: true });
    expect(byName.state.byEl.get(document.querySelector("input")!)).toBeDefined();

    const byLabel = setup('<div id="host"><input aria-label="Email"></div>');
    document.querySelector("input")!.addEventListener("input", () => {
      document.querySelector("#host")!.innerHTML = '<input aria-label="Email" value="a@b.c">';
    });
    expect(await fillEl(byLabel.state, { ref: byLabel.ref("input"), value: "a@b.c" })).toEqual({ stuck: true, actual: "a@b.c" });
  });

  it("reports element re-rendered when the control cannot be found again", async () => {
    const { state, ref } = setup('<div id="host"><input id="a"></div>');
    document.querySelector("#a")!.addEventListener("input", () => (document.querySelector("#host")!.innerHTML = ""));
    expect(await fillEl(state, { ref: ref("#a"), value: "x" })).toEqual({ stuck: false, actual: "", note: "element re-rendered" });
  });

  it("sees a value the page reverts a tick later as not stuck", async () => {
    const { state, ref } = setup('<input id="a">');
    const el = document.querySelector<HTMLInputElement>("#a")!;
    el.addEventListener("input", () => setTimeout(() => nativeSet(el, ""), 10));
    expect(await fillEl(state, { ref: ref("#a"), value: "Ada" })).toEqual({ stuck: false, actual: "" });
  });

  it("check re-resolves a replaced checkbox and reports not found as unverified", async () => {
    const found = setup('<div id="host"><input id="c" type="checkbox"></div>');
    document.querySelector("#c")!.addEventListener("click", () => {
      document.querySelector("#host")!.innerHTML = '<input id="c" type="checkbox" checked>';
    });
    expect(await setChecked(found.state, { ref: found.ref("#c"), on: true })).toEqual({ checked: true });

    const gone = setup('<div id="host"><input id="c" type="checkbox"></div>');
    document.querySelector("#c")!.addEventListener("click", () => (document.querySelector("#host")!.innerHTML = ""));
    expect(await setChecked(gone.state, { ref: gone.ref("#c"), on: true })).toEqual({ verified: false, note: "element re-rendered" });
  });

  it("treats formatted numbers as equal and other text as before", () => {
    const { state, ref } = setup('<input id="a" value="$55.00"><input id="b" value="$1,234.50"><input id="c" value="abc"><input id="d" value="1-2"><input id="e" value="Invoice 2024"><input id="f" value="abc1"><input id="g" value="02134"><input id="h" value="1234567890123456">');
    expect(readBack(state, { ref: ref("#a"), value: "55" })).toEqual({ stuck: true, actual: "$55.00" });
    expect(readBack(state, { ref: ref("#b"), value: "1234.5" })).toMatchObject({ stuck: true });
    expect(readBack(state, { ref: ref("#a"), value: "56" })).toMatchObject({ stuck: false });
    expect(readBack(state, { ref: ref("#c"), value: "abd" })).toMatchObject({ stuck: false });
    expect(readBack(state, { ref: ref("#d"), value: "12" })).toMatchObject({ stuck: false });
    expect(readBack(state, { ref: ref("#e"), value: "2024" })).toMatchObject({ stuck: false });
    expect(readBack(state, { ref: ref("#f"), value: "1" })).toMatchObject({ stuck: false });
    expect(readBack(state, { ref: ref("#g"), value: "2134" })).toMatchObject({ stuck: false });
    expect(readBack(state, { ref: ref("#g"), value: "02134" })).toMatchObject({ stuck: true });
    expect(readBack(state, { ref: ref("#h"), value: "1234567890123457" })).toMatchObject({ stuck: false });
  });
});

describe("optionState", () => {
  const list = `<div id="t" role="combobox" aria-controls="lb"></div><input id="q"><ul id="lb" role="listbox"><li id="a" role="option">A</li><li id="b" role="option" class="x-marked">B</li><li id="c" role="option" aria-selected="true">C</li></ul>`;

  it("reports highlight by class, selection by aria-selected, and the focused search input of the popup as owner", () => {
    const { state, ref } = setup(`<div id="t" role="combobox" aria-controls="lb"></div><input id="q" aria-controls="lb"><ul id="lb" role="listbox"><li id="a" role="option">A</li><li id="b" role="option" class="x-marked">B</li><li id="c" role="option" aria-selected="true">C</li></ul>`);
    document.querySelector<HTMLInputElement>("#q")!.focus();
    expect(optionState(state, { ref: ref("#a") })).toEqual({ live: true, selected: false, highlighted: false, owner: ref("#q") });
    expect(optionState(state, { ref: ref("#b") })).toMatchObject({ highlighted: true, selected: false });
    expect(optionState(state, { ref: ref("#c") })).toMatchObject({ selected: true });
  });

  it("follows aria-activedescendant of the trigger and falls back to it as owner", () => {
    const { state, ref } = setup(list);
    document.querySelector("#t")!.setAttribute("aria-activedescendant", "a");
    expect(optionState(state, { ref: ref("#a") })).toEqual({ live: true, selected: false, highlighted: true, owner: ref("#t") });
  });

  it("never takes an unrelated focused field as owner: the trigger, else nobody", () => {
    const { state, ref } = setup(list);
    document.querySelector<HTMLInputElement>("#q")!.focus();
    expect(optionState(state, { ref: ref("#a") })).toEqual({ live: true, selected: false, highlighted: false, owner: ref("#t") });
    const bare = setup(`<input id="name"><ul role="listbox"><li id="a" role="option">A</li></ul>`);
    document.querySelector<HTMLInputElement>("#name")!.focus();
    expect(optionState(bare.state, { ref: bare.ref("#a") })).toEqual({ live: true, selected: false, highlighted: false });
  });

  it("takes an input inside the popup, or the combobox wrapping it, as owner", () => {
    const inside = setup(`<input id="name"><div role="listbox"><input id="s"><li id="a" role="option">A</li></div>`);
    document.querySelector<HTMLInputElement>("#name")!.focus();
    expect(optionState(inside.state, { ref: inside.ref("#a") })).toMatchObject({ owner: inside.ref("#s") });
    const wrapped = setup(`<div id="w" role="combobox" tabindex="0"><ul role="listbox"><li id="a" role="option">A</li></ul></div>`);
    expect(optionState(wrapped.state, { ref: wrapped.ref("#a") })).toMatchObject({ owner: wrapped.ref("#w") });
  });

  it("is not live once the option is hidden or unknown, and never drives a multi-select", () => {
    const { state, ref } = setup(`<ul role="listbox" aria-multiselectable="true"><li id="a" role="option">A</li><li id="b" role="option" hidden>B</li></ul>`);
    expect(optionState(state, { ref: ref("#a") })).toMatchObject({ live: true, selected: true });
    expect(optionState(state, { ref: ref("#b") })).toEqual({ live: false, selected: false, highlighted: false });
    expect(optionState(state, { ref: "e404" })).toEqual({ live: false, selected: false, highlighted: false });
  });

  it("clickEl marks a listbox option and findOption reports whether a popup shows", () => {
    const { state, ref } = setup(list + `<button id="x">X</button>`);
    expect(clickEl(state, { ref: ref("#a") })).toEqual({ clicked: true, isSubmit: false, option: true });
    expect(clickEl(state, { ref: ref("#x") })).toEqual({ clicked: true, isSubmit: false });
    expect(findOption(state, { ref: ref("#t"), option: "nope" })).toMatchObject({ found: false, popup: true });
    document.querySelector("#lb")!.setAttribute("hidden", "");
    expect(findOption(state, { ref: ref("#t"), option: "nope" })).toMatchObject({ found: false, popup: false });
  });
});
