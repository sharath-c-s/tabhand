// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildFields, buildOutline, createRefState, refFor } from "../src/extension/content/dom.js";
import { setChecked } from "../src/extension/content/act.js";
import { renderForm } from "../src/server/render.js";

// jsdom has no layout: a box for every element unless it carries data-zero, and the visually hidden class is 1x1
beforeEach(() => {
  Element.prototype.getBoundingClientRect = function (this: Element) {
    if (this.hasAttribute("data-zero")) return { width: 0, height: 0 } as DOMRect;
    return this.classList.contains("vh") ? ({ width: 1, height: 1 } as DOMRect) : ({ width: 100, height: 20 } as DOMRect);
  };
  document.documentElement.innerHTML = readFileSync(join(process.cwd(), "e2e/fixtures/switches.html"), "utf8");
  new Function(document.querySelector("script")!.textContent!)();
});
afterEach(() => {
  document.documentElement.innerHTML = "";
});

const el = (sel: string) => document.querySelector(sel)!;
const form = () => {
  const state = createRefState();
  const fields = buildFields(state, document.body);
  return { state, fields, text: renderForm(fields) };
};

describe("switches as controls", () => {
  it("lists every switch-like control in the outline with its state", () => {
    const lines = buildOutline(createRefState(), document.body).map((n) => n.text);
    expect(lines).toContain('switch "Notify network" checked=false value="on"');
    expect(lines).toContain('switch "Dark mode" checked=false');
    expect(lines).toContain('switch "Bold" checked=false');
  });

  it("lists them in the form view as on or off", () => {
    const { text } = form();
    expect(text).toMatch(/^e\d+ switch "Notify network" = off$/m);
    expect(text).toMatch(/^e\d+ switch "Dark mode" = off$/m);
    expect(text).toMatch(/^e\d+ switch "Bold" = off$/m);
  });

  it("shows an aria-pressed state of true as on", () => {
    el("#bold").setAttribute("aria-pressed", "true");
    expect(form().text).toMatch(/switch "Bold" = on/);
  });

  it("lists a zero-size switch whose visible wrapper stands in for it", () => {
    document.body.innerHTML = `<div class="w"><input id="s" type="checkbox" role="switch" data-zero aria-label="Wrapped"></div>`;
    expect(form().text).toMatch(/switch "Wrapped" = off/);
  });
});

describe("check on switches", () => {
  const run = async (sel: string, on: boolean) => {
    const state = createRefState();
    return setChecked(state, { ref: refFor(state, el(sel)), on });
  };

  it("toggles the visually hidden checkbox switch and verifies it", async () => {
    expect(await run("#notify", true)).toEqual({ checked: true });
    expect((el("#notify") as HTMLInputElement).checked).toBe(true);
    expect(await run("#notify", false)).toEqual({ checked: false });
  });

  it("clicks the visible label when the input has no box", async () => {
    el("#notify").setAttribute("data-zero", "");
    let labelClicks = 0;
    el("#notify-track").addEventListener("click", () => labelClicks++);
    expect(await run("#notify", true)).toEqual({ checked: true });
    expect(labelClicks).toBe(1);
  });

  it("toggles a role=switch button and an aria-pressed button", async () => {
    expect(await run("#dark", true)).toEqual({ checked: true });
    expect(await run("#bold", true)).toEqual({ checked: true });
    expect(el("#bold").getAttribute("aria-pressed")).toBe("true");
    expect(await run("#bold", false)).toEqual({ checked: false });
  });
});

describe("checkbox labels", () => {
  it("names the consent checkbox by its sibling text, not an ancestor", () => {
    const f = form().fields.find((x) => x.id === "consent")!;
    expect(f.label).toBe("I agree to the processing of my data");
    expect(f.label.length).toBeLessThan(200);
  });

  it("falls back to the text before the checkbox in the same parent", () => {
    document.body.innerHTML = `<div>Receive offers <input id="x" type="checkbox"></div>`;
    expect(form().fields[0]!.label).toBe("Receive offers");
  });

  it("never takes an ancestor's text over 200 characters", () => {
    const long = "word ".repeat(60);
    document.body.innerHTML = `<span id="big">${long}</span><input id="x" type="checkbox" aria-labelledby="big"><label>${long}<input id="y" type="checkbox"></label>`;
    const labels = form().fields.map((f) => f.label);
    expect(labels).toEqual(["", ""]);
  });
});
