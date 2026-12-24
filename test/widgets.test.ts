// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createActor } from "../src/extension/act.js";
import type { ActDeps } from "../src/extension/act.js";
import { refFor } from "../src/extension/content/dom.js";
import type { RefState } from "../src/extension/content/dom.js";

type Api = { state: RefState; run(cmd: string, args: unknown): Promise<unknown> };
const g = globalThis as { __tabhand?: Api };

function load(file: string): void {
  const html = readFileSync(join(process.cwd(), "e2e/fixtures", file), "utf8");
  document.documentElement.innerHTML = html;
  // innerHTML never runs scripts
  new Function(document.querySelector("script")!.textContent!)();
}

const keyLog = () => (window as unknown as { keyLog: boolean[] }).keyLog;

/** Trusted input as the debugger would deliver it: keys and text go to the focused element only; `trustedForTest` marks those keydowns, since jsdom cannot set isTrusted. */
function actor(opts: { debugger?: boolean; background?: boolean } = {}) {
  const api = g.__tabhand!;
  const sent: string[] = [];
  const deps: ActDeps = {
    documents: { 0: "d" },
    exec: async (_f, _d, cmd, args) => api.run(cmd, args),
    ...(opts.debugger === false ? { hasDebugger: false } : {}),
    inBackground: async () => opts.background === true,
    debug: async (fn) => {
      if (opts.debugger === false) throw new Error("no debugger");
      return fn(async (method: string, params?: object) => {
        const p = (params ?? {}) as { key?: string; text?: string; type?: string };
        const active = document.activeElement as HTMLInputElement;
        if (method === "Input.insertText") {
          active.value += p.text;
          active.dispatchEvent(new Event("input", { bubbles: true }));
          sent.push(`text:${p.text}`);
        }
        if (method === "Input.dispatchKeyEvent" && p.type !== "keyUp") {
          sent.push(`key:${p.key}`);
          const e = new KeyboardEvent("keydown", { key: p.key, bubbles: true, cancelable: true });
          Object.assign(e, { trustedForTest: true });
          active.dispatchEvent(e);
        }
        return {};
      });
    },
    newToken: () => "t",
  };
  const ref = (sel: string) => `f0${refFor(api.state, document.querySelector(sel)!)}`;
  return { act: createActor(deps), ref, sent };
}

beforeEach(async () => {
  vi.resetModules();
  await import("../src/extension/content/index.js");
});
afterEach(() => {
  delete g.__tabhand;
  document.documentElement.innerHTML = "";
});

describe("ng-select like fixture", () => {
  it("click on the combobox does not open it, which is why select needs keys", () => {
    load("ng-select-like.html");
    document.querySelector<HTMLElement>("#cc")!.click();
    expect(document.querySelector<HTMLElement>("#panel")!.hidden).toBe(true);
  });

  it("select opens it with a synthetic Enter and picks the option by keyboard although clicks are ignored", async () => {
    load("ng-select-like.html");
    const { act, ref, sent } = actor();
    const r = await act.select(ref("#cc"), "United Kingdom");
    expect(r).toMatchObject({ selected: true, via: "keyboard", verified: true });
    expect(document.querySelector("#value")!.textContent).toBe("United Kingdom");
    expect(sent).toEqual([]);
    expect(keyLog().length).toBeGreaterThan(0);
    expect(keyLog().every((t) => !t)).toBe(true);
    expect(document.querySelector<HTMLElement>("#panel")!.hidden).toBe(true);
  });

  it("picks the first option without an extra ArrowDown", async () => {
    load("ng-select-like.html");
    const { act, ref, sent } = actor();
    expect(await act.select(ref("#cc"), "India")).toMatchObject({ verified: true });
    expect(document.querySelector("#value")!.textContent).toBe("India");
    expect(sent).toEqual([]);
  });

  it("keyPick works with synthetic keys only when the debugger is unavailable", async () => {
    load("ng-select-like.html");
    document.querySelector<HTMLElement>("#cc")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    const { act, ref, sent } = actor({ debugger: false });
    const r = await act.click(ref("#o-id"));
    expect(r).toMatchObject({ clicked: true, via: "keyboard", verified: true });
    expect(document.querySelector("#value")!.textContent).toBe("Indonesia");
    expect(sent).toEqual([]);
    expect(keyLog().every((t) => !t)).toBe(true);
  });

  it("select works without the debugger too: synthetic open and synthetic keys", async () => {
    load("ng-select-like.html");
    const { act, ref } = actor({ debugger: false });
    expect(await act.select(ref("#cc"), "India")).toMatchObject({ selected: true, via: "keyboard", verified: true });
    expect(document.querySelector("#value")!.textContent).toBe("India");
  });

  it("press in a background tab sends a synthetic key first and reports via dom", async () => {
    load("ng-select-like.html");
    const { act, ref, sent } = actor({ background: true });
    expect(await act.press("Enter", ref("#cc"))).toEqual({ key: "Enter", ref: ref("#cc"), via: "dom" });
    expect(document.querySelector<HTMLElement>("#panel")!.hidden).toBe(false);
    expect(sent).toEqual([]);
  });

  it("press in the foreground stays a trusted key and reports via debugger", async () => {
    load("ng-select-like.html");
    const { act, ref, sent } = actor();
    expect(await act.press("Enter", ref("#cc"))).toEqual({ key: "Enter", ref: ref("#cc"), via: "debugger" });
    expect(sent).toEqual(["key:Enter"]);
    expect(keyLog()).toEqual([true]);
  });

  it("a widget that ignores untrusted keys still gets the trusted ones", async () => {
    history.replaceState(null, "", "#strict");
    try {
      load("ng-select-like.html");
      const { act, ref, sent } = actor();
      expect(await act.select(ref("#cc"), "India")).toMatchObject({ selected: true, via: "keyboard", verified: true });
      expect(document.querySelector("#value")!.textContent).toBe("India");
      expect(sent).toContain("key:Enter");
      expect(keyLog()).toContain(false);
      expect(keyLog()).toContain(true);
    } finally {
      history.replaceState(null, "", "#");
    }
  });

  it("click on an option of the open listbox falls back to keys inside that listbox", async () => {
    load("ng-select-like.html");
    document.querySelector<HTMLElement>("#cc")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    const { act, ref, sent } = actor();
    const r = await act.click(ref("#o-id"));
    expect(r).toMatchObject({ clicked: true, via: "keyboard", verified: true });
    expect(document.querySelector("#value")!.textContent).toBe("Indonesia");
    expect(sent).toEqual([]);
  });

  it("click on a page button presses no key", async () => {
    load("ng-select-like.html");
    const { act, ref, sent } = actor();
    expect(await act.click(ref("#cancel"))).toEqual({ ref: ref("#cancel"), clicked: true, isSubmit: false });
    expect(sent).toEqual([]);
  });
});

describe("select2 like fixture", () => {
  it("opens on mousedown and picks by keyboard because options ignore the mouse", async () => {
    load("select2-like.html");
    const { act, ref } = actor();
    const r = await act.select(ref("#s2"), "Germany");
    expect(r).toMatchObject({ selected: true, via: "keyboard", verified: true });
    expect(document.querySelector("#rendered")!.textContent).toBe("Germany");
    expect(document.querySelector("#r-de")!.getAttribute("aria-selected")).toBe("true");
  });
});

describe("keys never submit the form", () => {
  const submits = () => document.querySelector("#submits")!.textContent;

  it("control: the fixture submits on a bare Enter in the date field", () => {
    load("submit-form.html");
    document.querySelector<HTMLInputElement>("#when")!.focus();
    document.querySelector("#when")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    expect(submits()).toBe("1");
  });

  it("date presses Enter to open and commit, blocks both submits and still sets the value", async () => {
    load("submit-form.html");
    const { act, ref, sent } = actor();
    const r = await act.date(ref("#when"), "2026-08-17");
    expect(r).toEqual({ ref: ref("#when"), via: "keyboard", verified: true, note: "blocked a form submit" });
    expect(document.querySelector<HTMLInputElement>("#when")!.value).toBe("17-08-2026");
    expect(sent).toEqual([]);
    expect(keyLog().length).toBeGreaterThanOrEqual(2);
    expect(keyLog().every((t) => !t)).toBe(true);
    expect(submits()).toBe("0");
    // the guard is gone afterwards
    document.querySelector<HTMLInputElement>("#when")!.focus();
    document.querySelector("#when")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    expect(submits()).toBe("1");
  });

  it("select picks by keys in the same form and the counter stays 0", async () => {
    load("submit-form.html");
    const { act, ref } = actor();
    const r = await act.select(ref("#cc"), "United Kingdom");
    expect(r).toMatchObject({ selected: true, via: "keyboard", verified: true, note: "blocked a form submit" });
    expect(document.querySelector("#value")!.textContent).toBe("United Kingdom");
    expect(submits()).toBe("0");
  });

  it("click on an option falls back to keys and blocks the submit", async () => {
    load("submit-form.html");
    document.querySelector<HTMLElement>("#cc")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    const { act, ref } = actor();
    const r = await act.click(ref("#o-uk"));
    expect(r).toMatchObject({ clicked: true, via: "keyboard", verified: true, note: "blocked a form submit" });
    expect(document.querySelector("#value")!.textContent).toBe("United Kingdom");
    expect(submits()).toBe("0");
  });

  it("an unrelated focused Name input never gets the keys", async () => {
    load("submit-form.html");
    document.querySelector<HTMLElement>("#cc")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    const name = document.querySelector<HTMLInputElement>("#name")!;
    name.focus();
    const got: string[] = [];
    name.addEventListener("keydown", (e) => got.push(e.key));
    const { act, ref } = actor();
    expect(await act.click(ref("#o-uk"))).toMatchObject({ verified: true });
    expect(got).toEqual([]);
    expect(document.querySelector("#value")!.textContent).toBe("United Kingdom");
  });
});

describe("click fallback only for options of a listbox", () => {
  it("a menu item that closes late is not re-activated by keys", async () => {
    document.documentElement.innerHTML = `<body><div role="menu" id="m"><div role="menuitem" id="x" tabindex="-1" class="active">Remove</div></div></body>`;
    document.querySelector("#x")!.addEventListener("click", () => setTimeout(() => ((document.querySelector("#m") as HTMLElement).hidden = true), 200));
    const { act, ref, sent } = actor();
    expect(await act.click(ref("#x"))).toEqual({ ref: ref("#x"), clicked: true, isSubmit: false });
    expect(sent).toEqual([]);
  });
});

describe("submit guard auto release", () => {
  const submitOnce = () => {
    const e = new Event("submit", { bubbles: true, cancelable: true });
    document.body.dispatchEvent(e);
    return e.defaultPrevented;
  };

  it("lifts itself after 10 s without a release call, and still reports what it blocked", async () => {
    vi.useFakeTimers();
    try {
      const api = g.__tabhand!;
      await api.run("blockSubmits", { on: true });
      expect(submitOnce()).toBe(true);
      vi.advanceTimersByTime(9_999);
      expect(submitOnce()).toBe(true);
      vi.advanceTimersByTime(1);
      expect(submitOnce()).toBe(false);
      expect(await api.run("blockSubmits", { on: false })).toEqual({ blocked: 2 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("lifts itself on pagehide", async () => {
    const api = g.__tabhand!;
    await api.run("blockSubmits", { on: true });
    window.dispatchEvent(new Event("pagehide"));
    expect(submitOnce()).toBe(false);
    await api.run("blockSubmits", { on: false });
  });

  it("logs a failed release once", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const deps: ActDeps = {
        documents: { 0: "d" },
        exec: async (_f, _d, cmd) => {
          if (cmd === "blockSubmits" && off) throw new Error("gone");
          if (cmd === "blockSubmits") off = true;
          return {};
        },
        debug: async (fn) => fn(async () => ({})),
        newToken: () => "t",
      };
      let off = false;
      const actor = createActor(deps);
      document.documentElement.innerHTML = `<body><input id="x"></body>`;
      const ref = `f0${refFor(g.__tabhand!.state, document.querySelector("#x")!)}`;
      for (let i = 0; i < 2; i++) {
        off = false;
        await actor.date(ref, "2026-08-24").catch(() => undefined);
      }
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });
});
