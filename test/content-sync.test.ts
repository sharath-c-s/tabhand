// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Sync = (cmd: string, args: unknown) => string;

beforeEach(() => {
  vi.resetModules();
  // jsdom has no layout: give every element a box so visibility checks pass
  Element.prototype.getBoundingClientRect = () => ({ width: 100, height: 20, top: 0, left: 0, right: 100, bottom: 20, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
});
afterEach(() => {
  Reflect.deleteProperty(globalThis, "__tabhandSync");
  Reflect.deleteProperty(globalThis, "__tabhandSyncState");
  document.body.innerHTML = "";
});

async function load(): Promise<Sync> {
  await import("../src/extension/content/sync.js");
  return (globalThis as { __tabhandSync: Sync }).__tabhandSync;
}

const run = (sync: Sync, cmd: string, args: unknown = {}) => JSON.parse(sync(cmd, args)) as Record<string, any>;

describe("__tabhandSync", () => {
  it("answers snapshot with refs that later commands can use, in the same state across calls", async () => {
    document.body.innerHTML = '<label>Name <input id="n"></label><button>Go</button>';
    const sync = await load();
    const snap = run(sync, "snapshot");
    const input = (snap["nodes"] as { ref?: string; text: string }[]).find((n) => n.text.includes("textbox") || n.text.includes("input") || n.ref)!;
    expect(input.ref).toBeTruthy();
    const r = run(sync, "fill", { ref: input.ref, value: "Ada" });
    expect(r).toEqual({ via: "osa", verified: true });
    expect((document.querySelector("#n") as HTMLInputElement).value).toBe("Ada");
  });

  it("form_fields and read_text work without any settle wait", async () => {
    document.body.innerHTML = "<main><h1>Hi</h1><input name=a></main>";
    const sync = await load();
    expect(run(sync, "form_fields")["fields"]).toHaveLength(1);
    expect(run(sync, "read_text", { maxChars: 100 })["text"]).toContain("Hi");
  });

  it("select picks a native option and refuses a custom dropdown with a clear error", async () => {
    document.body.innerHTML = '<select id="s"><option>One</option><option>Two</option></select><div role="combobox" id="c">x</div>';
    const sync = await load();
    const fields = run(sync, "form_fields")["fields"] as { ref: string; tag: string }[];
    const sel = fields.find((f) => f.tag === "select")!;
    expect(run(sync, "select", { ref: sel.ref, option: "Two" })).toEqual({ selected: true });
    expect((document.querySelector("#s") as HTMLSelectElement).value).toBe("Two");
    const combo = fields.find((f) => f.tag === "div")!;
    expect(run(sync, "select", { ref: combo.ref, option: "x" })["error"]).toContain("not supported in safari");
  });

  it("check flips a box, click clicks, probe finds text, and a state that did not move is unverified", async () => {
    document.body.innerHTML = '<input type="checkbox" id="c"><button id="b">Go</button>';
    const sync = await load();
    let clicks = 0;
    document.querySelector("#b")!.addEventListener("click", () => clicks++);
    const nodes = (run(sync, "snapshot")["nodes"] as { ref?: string; text: string }[]).filter((n) => n.ref);
    const box = nodes.find((n) => n.text.includes("checkbox"))!;
    const btn = nodes.find((n) => n.text.includes("button"))!;
    expect(run(sync, "check", { ref: box.ref, on: true })).toEqual({ checked: true });
    expect(run(sync, "click", { ref: btn.ref })).toMatchObject({ clicked: true });
    expect(clicks).toBe(1);
    expect(run(sync, "probe", { text: "Go" })).toEqual({ found: true });
    // a framework that flips the box back after the click: the sync read-back says unverified
    document.querySelector("#c")!.addEventListener("click", (e) => e.preventDefault());
    expect(run(sync, "check", { ref: box.ref, on: false })).toMatchObject({ verified: false });
  });

  it("reports unknown commands and stale refs as errors, never throws", async () => {
    document.body.innerHTML = "<p>x</p>";
    const sync = await load();
    expect(run(sync, "nope")["error"]).toContain("unknown content command");
    expect(run(sync, "click", { ref: "e99" })["error"]).toContain("stale ref");
  });

  it("an unverified fill says verified: false", async () => {
    document.body.innerHTML = '<input id="n">';
    const sync = await load();
    const ref = (run(sync, "form_fields")["fields"] as { ref: string }[])[0]!.ref;
    const el = document.querySelector<HTMLInputElement>("#n")!;
    el.addEventListener("input", () => {
      el.value = "";
    });
    expect(run(sync, "fill", { ref, value: "Ada" })).toMatchObject({ verified: false });
  });
});
