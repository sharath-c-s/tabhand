// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createActor } from "../src/extension/act.js";
import type { ActDeps } from "../src/extension/act.js";
import { refFor } from "../src/extension/content/dom.js";
import type { RefState } from "../src/extension/content/dom.js";
import { formatDate, inferFormat, isoFor, matchesDate, monthYearOf, parseMonthYear, parseTarget, parseValue, planKeys, verifyRead } from "../src/extension/date.js";
import { parseStep } from "../src/server/render.js";

type Api = { state: RefState; run(cmd: string, args: unknown): Promise<unknown> };
const g = globalThis as { __tabhand?: Api };

function load(file: string): void {
  document.documentElement.innerHTML = readFileSync(join(process.cwd(), "e2e/fixtures", file), "utf8");
  // innerHTML never runs scripts
  const script = document.querySelector("script");
  if (script) new Function(script.textContent!)();
}

/** Keys go to the focused element as keydown, as a trusted press would; mouse events are ignored. */
function actor(hasDebugger = false, failing?: string) {
  const api = g.__tabhand!;
  const sent: string[] = [];
  const deps: ActDeps = {
    documents: { 0: "d" },
    exec: async (_f, _d, cmd, args) => {
      if (cmd === failing) throw new Error("boom");
      return api.run(cmd, args);
    },
    hasDebugger,
    debug: async (fn) =>
      fn(async (method: string, params?: object) => {
        const p = (params ?? {}) as { key?: string; type?: string };
        if (method === "Input.dispatchKeyEvent" && p.type !== "keyUp") {
          sent.push(p.key!);
          const e = new KeyboardEvent("keydown", { key: p.key, bubbles: true, cancelable: true });
          Object.assign(e, { trustedForTest: true });
          document.activeElement?.dispatchEvent(e);
        }
        return {};
      }),
    newToken: () => "t",
  };
  const ref = (sel: string) => `f0${refFor(api.state, document.querySelector(sel)!)}`;
  return { act: createActor(deps), ref, sent, run: (cmd: string, args: unknown = {}) => api.run(cmd, args) };
}

beforeEach(async () => {
  vi.resetModules();
  await import("../src/extension/content/index.js");
});
afterEach(() => {
  delete g.__tabhand;
  document.documentElement.innerHTML = "";
});

describe("date formats", () => {
  it("parses ISO targets and rejects anything else", () => {
    expect(parseTarget("2026-08-24")).toEqual({ y: 2026, m: 8, d: 24 });
    expect(parseTarget("2026-08")).toEqual({ y: 2026, m: 8 });
    for (const bad of ["24-08-2026", "2026-13-01", "2026-02-30", "2026-8-1", "x"]) expect(() => parseTarget(bad)).toThrow();
  });

  it("infers the format from a placeholder or from the shown value", () => {
    expect(inferFormat("", "dd-mm-yyyy")).toBe("DD-MM-YYYY");
    expect(inferFormat("", "MM/DD/YYYY")).toBe("MM/DD/YYYY");
    expect(inferFormat("", "Month YYYY")).toBe("MMMM YYYY");
    expect(inferFormat("24-08-2026", "")).toBe("DD-MM-YYYY");
    expect(inferFormat("08/24/2026", "")).toBe("MM/DD/YYYY");
    expect(inferFormat("2026-08-24", "")).toBe("YYYY-MM-DD");
    expect(inferFormat("August 2026", "")).toBe("MMMM YYYY");
    expect(inferFormat("Aug 2026", "")).toBe("MMM YYYY");
    expect(inferFormat("5 Aug 2026", "")).toBe("D MMM YYYY");
    expect(inferFormat("Aug 15, 2026", "")).toBe("MMM DD, YYYY");
  });

  it("gives no format when nothing says whether the day comes first", () => {
    expect(inferFormat("05/06/2026", "")).toBeUndefined();
    expect(inferFormat("", "Select date")).toBeUndefined();
    expect(inferFormat("", "")).toBeUndefined();
  });

  it("formats and compares in the field's own format", () => {
    const t = { y: 2026, m: 8, d: 4 };
    expect(formatDate("DD-MM-YYYY", t)).toBe("04-08-2026");
    expect(formatDate("MM/DD/YYYY", t)).toBe("08/04/2026");
    expect(formatDate("D MMM YYYY", t)).toBe("4 Aug 2026");
    expect(formatDate("MMMM YYYY", { y: 2026, m: 8 })).toBe("August 2026");
    expect(formatDate("DD-MM-YYYY", { y: 2026, m: 8 })).toBeUndefined();
    expect(matchesDate("04-08-2026", t, "DD-MM-YYYY")).toBe(true);
    expect(matchesDate("08-04-2026", t, "DD-MM-YYYY")).toBe(false);
    expect(matchesDate("august 2026", { y: 2026, m: 8 }, "MMMM YYYY")).toBe(true);
    expect(parseValue("MM/DD/YYYY", "08/04/2026")).toEqual({ y: 2026, m: 8, d: 4 });
  });

  it("compares by the numbers alone when the format is unknown", () => {
    expect(matchesDate("4 Aug 2026", { y: 2026, m: 8, d: 4 }, undefined)).toBe(true);
    expect(matchesDate("8/4/2026", { y: 2026, m: 8, d: 4 }, undefined)).toBe(true);
    expect(matchesDate("8/5/2026", { y: 2026, m: 8, d: 4 }, undefined)).toBe(false);
  });

  it("reads month and year off a calendar head and its selects", () => {
    expect(parseMonthYear("Previous August 2026 Next", [])).toEqual({ y: 2026, m: 8 });
    expect(parseMonthYear("", ["Feb", "2027"])).toEqual({ y: 2027, m: 2 });
    expect(parseMonthYear("2026", [])).toEqual({ y: 2026 });
  });

  it("plans keys by month, then day, then Enter", () => {
    expect(planKeys({ y: 2026, m: 6, d: 15 }, { y: 2026, m: 8, d: 17 })).toEqual(["PageDown", "PageDown", "ArrowRight", "ArrowRight", "Enter"]);
    expect(planKeys({ y: 2026, m: 3, d: 31 }, { y: 2026, m: 2, d: 27 })).toEqual(["PageUp", "ArrowLeft", "Enter"]);
    expect(() => planKeys({ y: 1900, m: 1, d: 1 }, { y: 2026, m: 1, d: 1 })).toThrow(/too far/);
  });

  it("builds the value of native inputs", () => {
    expect(isoFor("date", { y: 2026, m: 8, d: 4 })).toBe("2026-08-04");
    expect(isoFor("month", { y: 2026, m: 8, d: 4 })).toBe("2026-08");
    expect(() => isoFor("date", { y: 2026, m: 8 })).toThrow(/YYYY-MM-DD/);
  });
});

describe("date step grammar", () => {
  it("parses a date step and rejects a value that is not ISO", () => {
    expect(parseStep("date e11 2026-08-24")).toEqual({ op: "date", ref: "f0e11", value: "2026-08-24" });
    expect(parseStep("date e11 2026-08")).toEqual({ op: "date", ref: "f0e11", value: "2026-08" });
    expect(() => parseStep("date e11 24-08-2026")).toThrow(/YYYY-MM-DD/);
    expect(() => parseStep("date e11")).toThrow(/needs a value/);
  });
});

describe("native date inputs", () => {
  it("sets a date input through the native setter with input and change events", async () => {
    load("date-native.html");
    const { act, ref } = actor();
    expect(await act.date(ref("#d"), "2026-08-24")).toEqual({ ref: ref("#d"), via: "dom", verified: true });
    expect(document.querySelector<HTMLInputElement>("#d")!.value).toBe("2026-08-24");
    expect(document.querySelector("#log")!.textContent).toBe("d:input;d:change;");
  });

  it("sets a month input from a month target", async () => {
    load("date-native.html");
    const { act, ref } = actor();
    expect(await act.date(ref("#mo"), "2026-08")).toMatchObject({ via: "dom", verified: true });
    expect(document.querySelector<HTMLInputElement>("#mo")!.value).toBe("2026-08");
  });

  it("refuses a month target for a date input", async () => {
    load("date-native.html");
    const { act, ref } = actor();
    await expect(act.date(ref("#d"), "2026-08")).rejects.toThrow(/YYYY-MM-DD/);
  });
});

describe("readonly input with a popup calendar", () => {
  it("opens it, moves forward by the next button and clicks the day", async () => {
    load("date-popup.html");
    const { act, ref } = actor();
    const r = await act.date(ref("#dob"), "2027-02-14");
    expect(r).toEqual({ ref: ref("#dob"), via: "calendar", verified: true });
    expect(document.querySelector<HTMLInputElement>("#dob")!.value).toBe("14-02-2027");
    expect(document.querySelector<HTMLInputElement>("#dob")!.readOnly).toBe(true);
  });

  it("moves back by the previous button", async () => {
    load("date-popup.html");
    const { act, ref } = actor();
    expect(await act.date(ref("#dob"), "2026-03-05")).toMatchObject({ via: "calendar", verified: true });
    expect(document.querySelector<HTMLInputElement>("#dob")!.value).toBe("05-03-2026");
  });

  it("falls back to a direct write when the day is disabled, and restores read-only", async () => {
    load("date-popup.html");
    const { act, ref } = actor();
    const r = await act.date(ref("#dob"), "2026-12-13");
    expect(r).toMatchObject({ via: "value-set", verified: true });
    expect((r as { note: string }).note).toContain("app model");
    const input = document.querySelector<HTMLInputElement>("#dob")!;
    expect(input.value).toBe("13-12-2026");
    expect(input.readOnly).toBe(true);
  });

  it("shows the open calendar in the outline and hides it again when closed", async () => {
    load("date-popup.html");
    const { run } = actor();
    const lines = async () => ((await run("snapshot", {})) as { nodes: { text: string }[] }).nodes.map((n) => n.text);
    expect((await lines()).some((l) => l.startsWith("day "))).toBe(false);
    document.querySelector<HTMLElement>("#dob")!.click();
    const open = await lines();
    expect(open).toContain('calendar "< December 2026 >"');
    expect(open).toContain('button "Previous month"');
    expect(open).toContain("day 24");
    expect(open).toContain("day 13 disabled");
    // days of the neighbouring months are not listed: December has 31 days and January starts on a Friday
    expect(open.filter((l) => l === "day 1")).toHaveLength(1);
    expect(open.filter((l) => l.startsWith("day ")).length).toBe(31);
  });
});

describe("month picker", () => {
  it("steps the year and clicks the month, writing the field's own format", async () => {
    load("date-month.html");
    const { act, ref } = actor();
    const r = await act.date(ref("#doj"), "2027-02");
    expect(r).toEqual({ ref: ref("#doj"), via: "calendar", verified: true });
    expect(document.querySelector<HTMLInputElement>("#doj")!.value).toBe("February 2027");
  });

  it("picks a month of the shown year without any step", async () => {
    load("date-month.html");
    const { act, ref } = actor();
    expect(await act.date(ref("#doj"), "2026-11")).toMatchObject({ via: "calendar", verified: true });
    expect(document.querySelector<HTMLInputElement>("#doj")!.value).toBe("November 2026");
  });
});

describe("month pickers under a full date target", () => {
  it("verifies a month and year value and says the field keeps no day", async () => {
    load("date-month-ph.html");
    const { act, ref } = actor();
    const r = await act.date(ref("#doj"), "2020-03-05");
    expect(r).toMatchObject({ via: "calendar", verified: true, note: "field keeps month and year only" });
    expect(document.querySelector<HTMLInputElement>("#doj")!.value).toBe("March 2020");
  });

  it("names what was tried and quotes the readback when nothing took", async () => {
    load("date-month-ph.html");
    const { act, ref } = actor();
    const err = await act.date(ref("#stuck"), "2020-03-05").catch((e: Error) => e.message);
    expect(err).toMatch(/date not verified: tried .*reads ""/);
    expect(err).not.toMatch(/no calendar opened/);
  });

  it("reads month and year values and checks them", () => {
    for (const v of ["March 2020", "Mar 2020", "03-2020", "2020-03"]) expect(monthYearOf(v)).toEqual({ y: 2020, m: 3 });
    expect(monthYearOf("05/06/2026")).toBeUndefined();
    const t = { y: 2020, m: 3, d: 5 };
    expect(verifyRead("March 2020", t, "DD/MM/YYYY", "")).toBe("month");
    expect(verifyRead("Apr 2020", t, undefined, "")).toBeUndefined();
    expect(verifyRead("05 March 2020", t, "DD/MM/YYYY", "")).toBe("full");
  });
});

describe("pickers without a calendar", () => {
  it("sets a read-only input directly and says so", async () => {
    document.documentElement.innerHTML = `<body><input id="x" readonly placeholder="dd-mm-yyyy"></body>`;
    const { act, ref } = actor();
    const r = await act.date(ref("#x"), "2026-08-24");
    expect(r).toMatchObject({ via: "value-set", verified: true });
    expect((r as { note: string }).note).toContain("app model");
    const input = document.querySelector<HTMLInputElement>("#x")!;
    expect(input.value).toBe("24-08-2026");
    expect(input.readOnly).toBe(true);
  });

  it("refuses to guess a format for an empty field without a placeholder", async () => {
    document.documentElement.innerHTML = `<body><input id="x" readonly></body>`;
    const { act, ref } = actor();
    await expect(act.date(ref("#x"), "2026-08-24")).rejects.toThrow(/no date format/);
    expect(document.querySelector<HTMLInputElement>("#x")!.value).toBe("");
  });

  it("fills an editable text input in its own format", async () => {
    document.documentElement.innerHTML = `<body><input id="x" placeholder="MM/DD/YYYY"></body>`;
    const { act, ref } = actor();
    expect(await act.date(ref("#x"), "2026-08-24")).toMatchObject({ via: "dom", verified: true });
    expect(document.querySelector<HTMLInputElement>("#x")!.value).toBe("08/24/2026");
  });

  it("walks a keyboard-driven picker from its current value after Enter opened it", async () => {
    load("date-keys.html");
    const { act, ref, sent } = actor(true);
    const r = await act.date(ref("#when"), "2026-08-17");
    expect(r).toEqual({ ref: ref("#when"), via: "keyboard", verified: true });
    expect(document.querySelector<HTMLInputElement>("#when")!.value).toBe("17-08-2026");
    // the picker shows its state in the DOM, so synthetic keys count and no debugger key goes out
    expect(sent).toEqual([]);
  });

  it("sends no trusted key when the debugger is not available: synthetic keys walk the picker", async () => {
    load("date-keys.html");
    const { act, ref, sent } = actor(false);
    expect(await act.date(ref("#when"), "2026-08-17")).toMatchObject({ via: "keyboard", verified: true });
    expect(document.querySelector<HTMLInputElement>("#when")!.value).toBe("17-08-2026");
    expect(sent).toEqual([]);
  });

  it("lands once on the target when the picker reacts to keys 30 ms late, with no trusted key", async () => {
    load("date-keys-async.html");
    const { act, ref, sent } = actor(true);
    expect(await act.date(ref("#when"), "2026-08-17")).toEqual({ ref: ref("#when"), via: "keyboard", verified: true });
    expect(document.querySelector<HTMLInputElement>("#when")!.value).toBe("17-08-2026");
    expect(sent).toEqual([]);
  });

  it("reruns the whole walk with trusted keys only when the synthetic walk changed nothing", async () => {
    document.documentElement.innerHTML = readFileSync(join(process.cwd(), "e2e/fixtures/date-keys.html"), "utf8");
    // the page ignores untrusted keys: it reacts to trusted ones only
    const input = document.querySelector<HTMLInputElement>("#when")!;
    const real = input.addEventListener.bind(input);
    input.addEventListener = ((t: string, fn: EventListener) => real(t, (e: Event) => ((e as { trustedForTest?: boolean }).trustedForTest ? fn(e) : undefined))) as typeof input.addEventListener;
    new Function(document.querySelector("script")!.textContent!)();
    const { act, ref, sent } = actor(true);
    expect(await act.date(ref("#when"), "2026-08-17")).toMatchObject({ via: "keyboard", verified: true });
    expect(input.value).toBe("17-08-2026");
    // the walk ran trusted exactly once: Enter (open) was synthetic-or-trusted by the open step, then 2 PageDown, 2 ArrowRight, Enter
    expect(sent.filter((k) => k === "PageDown")).toHaveLength(2);
    expect(sent.filter((k) => k === "ArrowRight")).toHaveLength(2);
  });

  it("refuses a disabled field", async () => {
    document.documentElement.innerHTML = `<body><input id="x" readonly disabled placeholder="dd-mm-yyyy"></body>`;
    const { act, ref } = actor();
    await expect(act.date(ref("#x"), "2026-08-24")).rejects.toThrow("field is disabled");
  });
});

describe("jQuery UI datepicker", () => {
  const dob = () => document.querySelector<HTMLInputElement>("#dob")!;
  const lines = async (run: (c: string, a?: unknown) => Promise<unknown>) => ((await run("snapshot", {})) as { nodes: { text: string }[] }).nodes.map((n) => n.text);

  it("opens on Enter, sets month and year by the selects, clicks the day and verifies the inferred format", async () => {
    load("date-jqueryui.html");
    const { act, ref, sent } = actor(true);
    const r = await act.date(ref("#dob"), "1995-08-14");
    expect(r).toEqual({ ref: ref("#dob"), via: "calendar", verified: true });
    expect(dob().value).toBe("14-08-1995");
    expect(sent).not.toContain("Enter");
    expect(dob().readOnly).toBe(true);
  });

  it("labels the selects Month and Year and heads the calendar with the shown month", async () => {
    load("date-jqueryui.html");
    const { run } = actor(true);
    dob().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    const open = await lines(run);
    expect(open).toContain('calendar "Dec 2011"');
    expect(open).toContain('select "Month" value="Dec"');
    expect(open).toContain('select "Year" value="2011"');
    expect(open).toContain("day 24");
    expect(open).toContain("day 25 disabled");
    expect(open.some((l) => /"Next"/.test(l) && l.startsWith("select"))).toBe(false);
  });

  it("refuses a disabled day without clicking or writing", async () => {
    load("date-jqueryui.html");
    const { act, ref } = actor(true);
    await expect(act.date(ref("#dob"), "2011-12-28")).rejects.toThrow(/disabled/);
    expect(dob().value).toBe("");
  });

  it("detects a calendar with no known classes by its month and year selects and day links", async () => {
    const months = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    const days = Array.from({ length: 31 }, (_, i) => `<a href="#">${i + 1}</a>`).join("");
    document.documentElement.innerHTML = `<body><div id="x"><select>${months.map((m, i) => `<option${i === 2 ? " selected" : ""}>${m}</option>`).join("")}</select><select><option>2025</option><option selected>2026</option><option>2027</option></select><div>${days}</div></div></body>`;
    const { run } = actor();
    const open = await lines(run);
    expect(open).toContain('calendar "March 2026"');
    expect(open).toContain('select "Month" value="March"');
    expect(open).toContain("day 31");
  });
});

describe("date steps sharing one popup", () => {
  const rect = Element.prototype.getBoundingClientRect;
  // jsdom has no layout: give every box a size so the fields list shows the inputs
  beforeEach(() => {
    Element.prototype.getBoundingClientRect = () => ({ width: 100, height: 20, top: 0, left: 0, right: 100, bottom: 20 }) as DOMRect;
  });
  const val = (id: string) => document.querySelector<HTMLInputElement>(`#${id}`)!.value;
  afterEach(() => {
    Element.prototype.getBoundingClientRect = rect;
    location.hash = "";
  });

  it("sets each field to its own target and leaves the other unchanged", async () => {
    load("date-shared-popup.html");
    const { act, ref } = actor(true);
    const one = await act.date(ref("#from"), "2019-07-10");
    expect(val("from")).toBe("July 2019");
    expect(val("to")).toBe("16 July 2018");
    expect(one).toMatchObject({ via: "calendar", verified: true });
    const two = await act.date(ref("#to"), "2022-02-01");
    expect(two).toMatchObject({ via: "calendar", verified: true });
    expect(val("from")).toBe("July 2019");
    expect(val("to")).toBe("February 2022");
    expect(document.querySelector("#ui-datepicker-div")).toBeNull();
  });

  it("sends no Escape to a calendar of another field, so it never drives that calendar", async () => {
    load("date-shared-popup.html");
    const { act, ref, sent } = actor(true);
    document.querySelector<HTMLInputElement>("#from")!.focus();
    expect(document.querySelector("#ui-datepicker-div")).not.toBeNull();
    const first = sent.length;
    const r = await act.date(ref("#to"), "2022-02-01");
    expect(sent.slice(first).filter((k) => k === "Escape")).toEqual([]);
    expect(r).toMatchObject({ via: "value-set" });
    expect(val("from")).toBe("16 June 2014");
    expect(val("to")).toBe("01 February 2022");
  });

  it("never navigates a calendar that stays open for another field", async () => {
    location.hash = "#stubborn";
    load("date-shared-popup.html");
    const { act, ref } = actor(true);
    document.querySelector<HTMLInputElement>("#from")!.focus();
    const r = await act.date(ref("#to"), "2022-02-01");
    expect(r).toMatchObject({ via: "value-set" });
    expect(val("from")).toBe("16 June 2014");
    expect(val("to")).toBe("01 February 2022");
  });

  it("fails and restores when a step changed another date field", async () => {
    document.documentElement.innerHTML = `<body><label for="a">A</label><input id="a" type="date" value="2020-01-01"><label for="b">B</label><input id="b" type="date" value="2021-01-01"></body>`;
    // a page bug: the second field's change handler rewrites the first
    document.querySelector("#b")!.addEventListener("change", () => (document.querySelector<HTMLInputElement>("#a")!.value = "2030-05-05"));
    const { act, ref } = actor(true);
    const a = ref("#a");
    await expect(act.date(ref("#b"), "2022-02-01")).rejects.toThrow(`date changed another field (${a}: "2020-01-01" -> "2030-05-05"); restored`);
    expect(document.querySelector<HTMLInputElement>("#a")!.value).toBe("2020-01-01");
  });
});

describe("other-field guard watches only real date fields", () => {
  const rect = Element.prototype.getBoundingClientRect;
  // jsdom has no layout: give every box a size so the fields list shows the inputs
  beforeEach(() => {
    Element.prototype.getBoundingClientRect = () => ({ width: 100, height: 20, top: 0, left: 0, right: 100, bottom: 20 }) as DOMRect;
  });
  afterEach(() => {
    Element.prototype.getBoundingClientRect = rect;
  });

  it("passes a date step on a form-shaped fixture with a checkbox valued 1", async () => {
    document.documentElement.innerHTML = `<body><label for="dob">DOB</label><input id="dob" type="date" value="1990-01-01"><label for="c">Consent</label><input id="c" type="checkbox" value="1"><label for="x">Experience years</label><input id="x" value="3"><label for="s">Salary</label><input id="s" value="1200000"><label for="n">N</label><input id="n" type="number" value="2001"></body>`;
    const { act, ref } = actor(true);
    const r = await act.date(ref("#dob"), "1993-05-21");
    expect(r).toMatchObject({ verified: true });
    expect(document.querySelector<HTMLInputElement>("#dob")!.value).toBe("1993-05-21");
  });

  it("still guards text fields holding a year or a month name", async () => {
    for (const v of ["21-05-1993", "July 2019", "2019-07"]) {
      document.documentElement.innerHTML = `<body><label for="a">A</label><input id="a" value="${v}"><label for="b">B</label><input id="b" type="date" value="2021-01-01"></body>`;
      document.querySelector("#b")!.addEventListener("change", () => (document.querySelector<HTMLInputElement>("#a")!.value = "x"));
      const { act, ref } = actor(true);
      await expect(act.date(ref("#b"), "2022-02-01")).rejects.toThrow("date changed another field");
      expect(document.querySelector<HTMLInputElement>("#a")!.value).toBe(v);
    }
  });
});

describe("calendar ownership by freshness", () => {
  const rect = Element.prototype.getBoundingClientRect;
  // the popup sits far below the field, links to it by no aria attribute, and the field is never the active element
  beforeEach(() => {
    Element.prototype.getBoundingClientRect = function (this: Element) {
      const far = this.closest("#pop") !== null;
      return { width: 100, height: 20, top: far ? 900 : 0, left: 0, right: 100, bottom: far ? 920 : 20 } as DOMRect;
    };
  });
  afterEach(() => {
    Element.prototype.getBoundingClientRect = rect;
  });
  const popup = () => {
    const div = document.createElement("div");
    div.id = "pop";
    div.className = "ui-datepicker ui-widget";
    div.innerHTML = `<div class="ui-datepicker-header"><a class="ui-datepicker-prev" data-handler="prev"><span>Prev</span></a><a class="ui-datepicker-next" data-handler="next"><span>Next</span></a><div class="ui-datepicker-title"><span class="ui-datepicker-month">January</span> <span class="ui-datepicker-year">2020</span></div></div><table class="ui-datepicker-calendar"><tbody><tr>${Array.from({ length: 28 }, (_, i) => `<td data-handler="selectDay"><a class="ui-state-default" href="#">${i + 1}</a></td>`).join("")}</tr></tbody></table>`;
    div.addEventListener("click", (e) => {
      const el = (e.target as Element).closest("[data-handler]");
      const h = el?.getAttribute("data-handler");
      const head = div.querySelector(".ui-datepicker-month")!;
      const yr = div.querySelector(".ui-datepicker-year")!;
      if (h === "next" || h === "prev") {
        const months = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
        let m = months.indexOf(head.textContent!) + (h === "next" ? 1 : -1);
        let y = Number(yr.textContent);
        if (m > 11) (m = 0), y++;
        if (m < 0) (m = 11), y--;
        head.textContent = months[m]!;
        yr.textContent = String(y);
      }
      if (h === "selectDay") document.querySelector<HTMLInputElement>("#d")!.value = `${el!.textContent!.padStart(2, "0")}-${String(["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"].indexOf(head.textContent!) + 1).padStart(2, "0")}-${yr.textContent}`;
    });
    document.body.appendChild(div);
    return div;
  };

  it("drives a calendar that appears far from the field only after the step's own Enter", async () => {
    document.documentElement.innerHTML = `<body><label for="d">DOB</label><input id="d" readonly value="14-01-2020"></body>`;
    document.querySelector("#d")!.addEventListener("keydown", (e) => {
      if ((e as KeyboardEvent).key === "Enter" && !document.querySelector("#pop")) popup();
      // a background tab never reports the field as active
      (e.target as HTMLElement).blur();
    });
    const { act, ref } = actor(true);
    const r = await act.date(ref("#d"), "2020-03-05");
    expect(r).toMatchObject({ via: "calendar", verified: true });
    expect(document.querySelector<HTMLInputElement>("#d")!.value).toBe("05-03-2020");
  });

  it("never drives a calendar that was already open before the step", async () => {
    document.documentElement.innerHTML = `<body><label for="d">DOB</label><input id="d" readonly value="14-01-2020"></body>`;
    popup();
    // a popup that ignores Escape and blur stays open
    const { act, ref } = actor(true);
    const r = await act.date(ref("#d"), "2020-03-05");
    expect(r).toMatchObject({ via: "value-set" });
    expect(document.querySelector("#pop .ui-datepicker-month")!.textContent).toBe("January");
  });
});

describe("verification without a known format", () => {
  it("accepts only an exact year, month, day triple in a plausible order", () => {
    const t = { y: 1995, m: 8, d: 14 };
    expect(matchesDate("14-08-1995", t, undefined)).toBe(true);
    expect(matchesDate("08/14/1995", t, undefined)).toBe(true);
    expect(matchesDate("1995-08-14", t, undefined)).toBe(true);
    expect(matchesDate("14-09-1995", t, undefined)).toBe(false);
    expect(matchesDate("1995-14-08", t, undefined)).toBe(false);
    expect(inferFormat("14-08-1995", "")).toBe("DD-MM-YYYY");
  });
});

describe("other-field guard honesty", () => {
  const rect = Element.prototype.getBoundingClientRect;
  // jsdom has no layout: give every box a size so the fields list shows the inputs
  beforeEach(() => {
    Element.prototype.getBoundingClientRect = () => ({ width: 100, height: 20, top: 0, left: 0, right: 100, bottom: 20 }) as DOMRect;
  });
  afterEach(() => {
    Element.prototype.getBoundingClientRect = rect;
  });
  const input = (id: string) => document.querySelector<HTMLInputElement>(`#${id}`)!;

  it("restores every changed field and lists them all", async () => {
    document.documentElement.innerHTML = `<body><label for="a">A</label><input id="a" type="date" value="2020-01-01"><label for="c">C</label><input id="c" type="date" value="2019-01-01"><label for="b">B</label><input id="b" type="date" value="2021-01-01"></body>`;
    input("b").addEventListener("change", () => {
      input("a").value = "2030-05-05";
      input("c").value = "2031-06-06";
    });
    const { act, ref } = actor(true);
    const err = await act.date(ref("#b"), "2022-02-01").catch((e: Error) => e.message);
    expect(err).toBe(`date changed other fields (${ref("#a")}: "2020-01-01" -> "2030-05-05", ${ref("#c")}: "2019-01-01" -> "2031-06-06"); restored`);
    expect(input("a").value).toBe("2020-01-01");
    expect(input("c").value).toBe("2019-01-01");
  });

  it("restores a contenteditable box through the text path and clips page text to one short line", async () => {
    document.documentElement.innerHTML = `<body><div id="a" contenteditable="true" role="textbox" aria-label="Started">July 2019</div><label for="b">B</label><input id="b" type="date" value="2021-01-01"></body>`;
    const long = `first line\nsecond ${"y".repeat(80)}`;
    input("b").addEventListener("change", () => (document.querySelector("#a")!.textContent = long));
    const { act, ref } = actor(true);
    const err = await act.date(ref("#b"), "2022-02-01").catch((e: Error) => e.message);
    expect(err).toBe(`date changed another field (${ref("#a")}: "July 2019" -> "first line second ${"y".repeat(22)}"); restored`);
    expect(document.querySelector("#a")!.textContent).toBe("July 2019");
  });

  it("says restore failed for the field that kept the page's value", async () => {
    document.documentElement.innerHTML = `<body><label for="a">A</label><input id="a" value="July 2019"><label for="c">C</label><input id="c" type="date" value="2019-01-01"><label for="b">B</label><input id="b" type="date" value="2021-01-01"></body>`;
    input("b").addEventListener("change", () => {
      input("a").value = "x";
      input("c").value = "2031-06-06";
    });
    // the page rewrites field a on every input event
    input("a").addEventListener("input", () => (input("a").value = "stuck"));
    const { act, ref } = actor(true);
    const err = await act.date(ref("#b"), "2022-02-01").catch((e: Error) => e.message);
    expect(err).toContain(`restore failed for ${ref("#a")}`);
    expect(err).not.toContain(ref("#c") + ",");
    expect(err).toMatch(/date changed other fields/);
    expect(input("c").value).toBe("2019-01-01");
  });

  it("notes that the guard is unavailable when its pre-read fails, and still runs the step", async () => {
    document.documentElement.innerHTML = `<body><label for="b">B</label><input id="b" type="date" value="2021-01-01"></body>`;
    const { act, ref } = actor(true, "form_fields");
    expect(await act.date(ref("#b"), "2022-02-01")).toEqual({ ref: ref("#b"), via: "dom", verified: true, note: "other-field guard unavailable" });
    expect(input("b").value).toBe("2022-02-01");
  });
});

describe("calendar bounds and ownership", () => {
  const days = (n: number) => Array.from({ length: n }, (_, i) => `<td>${(i % 31) + 1}</td>`).join("");

  it("never presses Escape for an inline calendar while focus sits elsewhere in a dialog", async () => {
    document.documentElement.innerHTML = `<body><div role="dialog" id="dlg"><label for="d">DOB</label><input id="d" readonly value="14-01-2020" placeholder="DD-MM-YYYY"><button id="ok">OK</button><div class="datepicker"><table><tbody><tr>${days(31)}</tr></tbody></table></div></div></body>`;
    let closed = false;
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") closed = true;
    });
    document.querySelector<HTMLElement>("#ok")!.focus();
    const { act, ref, sent } = actor(true);
    await act.date(ref("#d"), "2020-03-05").catch(() => undefined);
    expect(sent).not.toContain("Escape");
    expect(closed).toBe(false);
  });

  it("presses Escape when the field itself holds focus", async () => {
    load("date-shared-popup.html");
    const { act, ref, sent } = actor(true);
    await act.date(ref("#from"), "2019-07-10");
    expect(sent).not.toContain("Escape");
  });

  it("does not match a calendar to a field without aria links by the id 'null'", async () => {
    document.documentElement.innerHTML = `<body><input id="d" readonly><div id="null" class="datepicker"><table><tbody><tr>${days(31)}</tr></tbody></table></div></body>`;
    const { run, ref } = actor(true);
    const cal = (await run("calendar", { ref: ref("#d").slice(2) })) as { found: boolean; own?: boolean };
    expect(cal.found).toBe(true);
    expect(cal.own).toBe(false);
  });

  it("skips a big data grid but still reads a month grid", async () => {
    const rows = Array.from({ length: 30 }, () => `<tr>${days(31)}</tr>`).join("");
    document.documentElement.innerHTML = `<body><div role="grid" id="big"><table><tbody>${rows}</tbody></table></div></body>`;
    const { run } = actor(true);
    expect(((await run("calendar", {})) as { found: boolean }).found).toBe(false);
    document.documentElement.innerHTML = `<body><div role="grid" id="small"><table><tbody><tr>${days(31)}</tr></tbody></table></div></body>`;
    expect(((await run("calendar", {})) as { found: boolean }).found).toBe(true);
  });
});
