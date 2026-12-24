import { describe, expect, it, vi } from "vitest";
import { NOT_CLICKABLE, STALE_REF } from "../src/extension/content/act.js";
import { STALE_DOCUMENT, createActor, keyEvents, parseRef, pollUntil, runPinned } from "../src/extension/act.js";
import { NO_PAGE_ACCESS } from "../src/shared/constants.js";
import type { ActDeps } from "../src/extension/act.js";
import { methods } from "../src/shared/protocol.js";

type ReplyFn = (cmd: string, args: Record<string, unknown>) => unknown;
type Reply = ReplyFn | object;

function setup(reply: Reply, over: Partial<ActDeps> = {}) {
  const sent: { method: string; params?: object }[] = [];
  const calls: { frameId: number; documentId: string; cmd: string; args: Record<string, unknown> }[] = [];
  const deps: ActDeps = {
    documents: { 0: "doc0", 3: "doc3" },
    exec: vi.fn(async (frameId, documentId, cmd, args) => {
      calls.push({ frameId, documentId, cmd, args: args as Record<string, unknown> });
      return typeof reply === "function" ? reply(cmd, args as Record<string, unknown>) : reply;
    }),
    debug: vi.fn(async (fn) =>
      fn(async (method: string, params?: object) => {
        sent.push({ method, params });
        return {};
      }),
    ),
    newToken: () => "tok",
    ...over,
  };
  return { actor: createActor(deps), deps, sent, calls };
}

describe("refs", () => {
  it("parses frame-prefixed refs", () => {
    expect(parseRef("f0e12")).toEqual({ frameId: 0, local: "e12" });
    expect(parseRef("f7e3")).toEqual({ frameId: 7, local: "e3" });
    expect(() => parseRef("e12")).toThrow(/invalid ref/);
  });

  it("schemas reject malformed refs and bad wait_for combinations", () => {
    expect(methods.click.params.safeParse({ tabId: 1, ref: "e1" }).success).toBe(false);
    expect(methods.click.params.safeParse({ tabId: 1, ref: "f0e1" }).success).toBe(true);
    expect(methods.wait_for.params.safeParse({ tabId: 1 }).success).toBe(false);
    expect(methods.wait_for.params.safeParse({ tabId: 1, text: "a", selector: "b" }).success).toBe(false);
    expect(methods.wait_for.params.safeParse({ tabId: 1, text: "a", timeoutMs: 999_999 }).success).toBe(false);
    expect(methods.wait_for.params.safeParse({ tabId: 1, selector: "#a" }).success).toBe(true);
  });

  it("rejects a ref whose frame is not in the last snapshot, or when there is no snapshot at all", async () => {
    const a = setup({});
    await expect(a.actor.click("f9e1")).rejects.toThrow(STALE_DOCUMENT);
    const b = setup({}, { documents: undefined });
    await expect(b.actor.click("f0e1")).rejects.toThrow(STALE_DOCUMENT);
    expect(a.deps.exec).not.toHaveBeenCalled();
    expect(b.deps.exec).not.toHaveBeenCalled();
  });

  it("pins each command to the frame and document of the ref and strips the prefix", async () => {
    const { actor, calls } = setup({ clicked: true, isSubmit: false });
    await actor.click("f3e5");
    expect(calls[0]).toEqual({ frameId: 3, documentId: "doc3", cmd: "click", args: { ref: "e5" } });
  });

  it("turns a page-reported failure into an error", async () => {
    const { actor } = setup({ error: "stale ref: the element is gone, take a new snapshot" });
    await expect(actor.click("f0e1")).rejects.toThrow(/element is gone/);
  });
});

describe("fill", () => {
  it("returns via dom when the value stuck and never touches the debugger", async () => {
    const { actor, deps } = setup({ stuck: true, actual: "Ada" });
    expect(await actor.fill("f0e1", "Ada")).toEqual({ ref: "f0e1", via: "dom", verified: true });
    expect(deps.debug).not.toHaveBeenCalled();
  });

  it("escalates to Input.insertText after focusing when the read-back fails", async () => {
    const { actor, sent, calls } = setup((cmd) => (cmd === "fill" ? { stuck: false, actual: "" } : cmd === "readback" ? { stuck: true, actual: "Ada" } : { focused: true }));
    expect(await actor.fill("f0e1", "Ada")).toEqual({ ref: "f0e1", via: "debugger", verified: true });
    expect(calls.map((c) => c.cmd)).toEqual(["fill", "focus", "readback", "readback"]);
    expect(calls[1]!.args).toMatchObject({ select: true });
    expect(calls[2]!.args).toMatchObject({ value: "" });
    expect(calls[3]!.args).toMatchObject({ value: "Ada", blur: true });
    expect(sent.at(-1)).toEqual({ method: "Input.insertText", params: { text: "Ada" } });
  });

  it("clears the field before typing: select all, Backspace, then insertText", async () => {
    const { actor, sent } = setup((cmd) => (cmd === "fill" ? { stuck: false, actual: "$30.00" } : cmd === "readback" ? { stuck: true, actual: "$45.00" } : { focused: true }));
    await actor.fill("f0e1", "$45.00");
    const selectAll = (type: string) => ({ method: "Input.dispatchKeyEvent", params: expect.objectContaining({ type, key: "a", code: "KeyA", modifiers: expect.any(Number) }) });
    expect(sent).toEqual([
      selectAll("rawKeyDown"),
      selectAll("keyUp"),
      { method: "Input.dispatchKeyEvent", params: expect.objectContaining({ key: "Backspace", type: "rawKeyDown" }) },
      { method: "Input.dispatchKeyEvent", params: expect.objectContaining({ key: "Backspace", type: "keyUp" }) },
      { method: "Input.insertText", params: { text: "$45.00" } },
    ]);
  });

  it("uses Meta on mac and Control elsewhere for select all", async () => {
    const run = async (platform: string) => {
      vi.stubGlobal("navigator", { platform });
      const { actor, sent } = setup((cmd) => (cmd === "fill" ? { stuck: false, actual: "x" } : cmd === "readback" ? { stuck: true, actual: "" } : { focused: true }));
      await actor.fill("f0e1", "y");
      return (sent[0]!.params as { modifiers: number }).modifiers;
    };
    expect(await run("MacIntel")).toBe(4);
    expect(await run("Win32")).toBe(2);
    vi.unstubAllGlobals();
  });

  it("falls back to the DOM setter when Backspace leaves text behind", async () => {
    let readbacks = 0;
    const { actor, calls } = setup((cmd) => {
      if (cmd === "fill") return { stuck: false, actual: "x" };
      if (cmd === "readback") return { stuck: ++readbacks > 1, actual: "" };
      return { focused: true };
    });
    await actor.fill("f0e1", "y");
    expect(calls.map((c) => c.cmd)).toEqual(["fill", "focus", "readback", "fill", "focus", "readback"]);
    expect(calls[3]!.args).toMatchObject({ value: "" });
  });

  it("reports verified:false with a note when the control was re-rendered away", async () => {
    const { actor, deps } = setup({ stuck: false, actual: "", note: "element re-rendered" });
    expect(await actor.fill("f0e1", "Ada")).toEqual({ ref: "f0e1", via: "dom", verified: false, note: "element re-rendered" });
    expect(deps.debug).not.toHaveBeenCalled();
  });

  it("reports verified:false when the debugger retry also fails, without leaking page text", async () => {
    const { actor } = setup((cmd) => (cmd === "focus" ? { focused: true } : { stuck: false, actual: "secret page text" }));
    const r = await actor.fill("f0e1", "Ada");
    expect(r).toEqual({ ref: "f0e1", via: "debugger", verified: false });
  });

  it("clears with Backspace instead of an empty insertText", async () => {
    const { actor, sent } = setup((cmd) => (cmd === "fill" ? { stuck: false, actual: "x" } : cmd === "readback" ? { stuck: true, actual: "" } : { focused: true }));
    await actor.fill("f0e1", "");
    expect(sent.map((s) => s.method)).toEqual(Array(4).fill("Input.dispatchKeyEvent"));
  });

  it("refuses passwords with the page's error and never reaches the debugger", async () => {
    const { actor, deps } = setup({ error: "refusing to fill a password field" });
    await expect(actor.fill("f0e1", "x")).rejects.toThrow(/password/);
    expect(deps.debug).not.toHaveBeenCalled();
  });

  it("surfaces a debugger failure (for example DevTools open)", async () => {
    const { actor } = setup((cmd) => (cmd === "fill" ? { stuck: false, actual: "" } : { focused: true }), {
      debug: async () => {
        throw new Error("tab is being debugged");
      },
    });
    await expect(actor.fill("f0e1", "x")).rejects.toThrow(/being debugged/);
  });
});

describe("select, check, click", () => {
  it("select keeps option text out of the result", async () => {
    const { actor, calls } = setup({ value: "n", text: "No <script>" });
    expect(await actor.select("f0e2", "No")).toEqual({ ref: "f0e2", selected: true });
    expect(calls[0]).toMatchObject({ cmd: "select", args: { ref: "e2", option: "No" } });
  });
  it("native select makes no custom-path calls", async () => {
    const { actor, calls, sent } = setup({ value: "n", text: "No" });
    await actor.select("f0e2", "No");
    expect(calls.map((c) => c.cmd)).toEqual(["select"]);
    expect(sent).toEqual([]);
  });
  it("native select errors other than not-native still surface", async () => {
    await expect(setup({ error: "select is disabled" }).actor.select("f0e2", "No")).rejects.toThrow("select is disabled");
  });
  it("check passes the wanted state and returns the result", async () => {
    const { actor, calls } = setup({ checked: true });
    expect(await actor.check("f0e3", true)).toEqual({ ref: "f0e3", checked: true });
    expect(calls[0]!.args).toEqual({ ref: "e3", on: true });
  });
  it("click returns isSubmit", async () => {
    expect(await setup({ clicked: true, isSubmit: true }).actor.click("f0e4")).toEqual({ ref: "f0e4", clicked: true, isSubmit: true });
  });
  it("click on a listbox option that stays put falls back to keys scoped to it", async () => {
    let states = 0;
    // the page reacts only to the trusted key: the option is gone once a debugger key went out
    let out: unknown[] = [];
    const { actor, sent, calls } = setup((cmd) => {
      if (cmd === "click") return { clicked: true, isSubmit: false, option: true };
      if (cmd === "optionState") return states++ === 0 || out.length === 0 ? { live: true, selected: false, highlighted: true, owner: "e7" } : { live: false, selected: false, highlighted: false };
      if (cmd === "key") return { effect: false };
      return { focused: true };
    });
    out = sent;
    expect(await actor.click("f0e4")).toEqual({ ref: "f0e4", clicked: true, isSubmit: false, via: "keyboard", verified: true });
    expect(calls.filter((c) => c.cmd === "focus")[0]!.args).toEqual({ ref: "e7" });
    expect(sent.map((s) => (s.params as { key: string }).key)).toEqual(["Enter", "Enter"]);
  });
  it("click on a listbox option uses a synthetic key and no debugger key when the page reacts to it", async () => {
    let states = 0;
    const { actor, sent, calls } = setup((cmd) => {
      if (cmd === "click") return { clicked: true, isSubmit: false, option: true };
      if (cmd === "optionState") return states++ === 0 ? { live: true, selected: false, highlighted: true, owner: "e7" } : { live: false, selected: false, highlighted: false };
      if (cmd === "key") return { effect: true };
      return { focused: true };
    });
    expect(await actor.click("f0e4")).toMatchObject({ via: "keyboard", verified: true });
    expect(calls.filter((c) => c.cmd === "key").map((c) => c.args.key)).toEqual(["Enter"]);
    expect(sent).toEqual([]);
  });
  it("press in a background tab falls back to the debugger key when the synthetic key had no effect", async () => {
    const { actor, sent } = setup((cmd) => (cmd === "key" ? { effect: false } : {}), { inBackground: async () => true });
    expect(await actor.press("Enter")).toEqual({ key: "Enter", via: "debugger" });
    expect(sent).toHaveLength(2);
  });
  it("press with a ref in a background tab sends the synthetic key to the frame of the ref", async () => {
    const { actor, calls, sent } = setup((cmd) => (cmd === "key" ? { effect: true } : {}), { inBackground: async () => true });
    expect(await actor.press("Enter", "f3e5")).toEqual({ key: "Enter", ref: "f3e5", via: "dom" });
    expect(calls.filter((c) => c.cmd === "key")).toEqual([{ frameId: 3, documentId: "doc3", cmd: "key", args: expect.objectContaining({ key: "Enter" }) }]);
    expect(sent).toEqual([]);
  });
  it("press with a ref whose document id is unknown after focus skips the synthetic key and uses the trusted path", async () => {
    const documents: Record<number, string> = { 0: "doc0", 3: "doc3" };
    const { actor, calls, sent } = setup(
      (cmd) => {
        if (cmd === "focus") delete documents[3];
        return cmd === "key" ? { effect: true } : {};
      },
      { documents, inBackground: async () => true },
    );
    expect(await actor.press("Enter", "f3e5")).toEqual({ key: "Enter", ref: "f3e5", via: "debugger" });
    expect(calls.filter((c) => c.cmd === "key")).toEqual([]);
    expect(sent).toHaveLength(2);
  });
  it("press in a background tab reports via dom when the page reacted", async () => {
    const { actor, sent } = setup((cmd) => (cmd === "key" ? { effect: true } : {}), { inBackground: async () => true });
    expect(await actor.press("Enter")).toEqual({ key: "Enter", via: "dom" });
    expect(sent).toEqual([]);
  });
  it("click on an option with no popup input or trigger tied to it sends no key and says unverified", async () => {
    const { actor, sent } = setup((cmd) => (cmd === "click" ? { clicked: true, isSubmit: false, option: true } : { live: true, selected: false, highlighted: true }));
    expect(await actor.click("f0e4")).toEqual({
      ref: "f0e4",
      clicked: true,
      isSubmit: false,
      verified: false,
      note: "no popup input or trigger tied to the option to send keys to",
    });
    expect(sent).toEqual([]);
  });
  it("click on an option the widget already took makes no key press", async () => {
    const { actor, sent } = setup((cmd) => (cmd === "click" ? { clicked: true, isSubmit: false, option: true } : { live: false, selected: false, highlighted: false }));
    expect(await actor.click("f0e4")).toEqual({ ref: "f0e4", clicked: true, isSubmit: false });
    expect(sent).toEqual([]);
  });
  it("check surfaces a page failure", async () => {
    await expect(setup({ error: "state did not change: still unchecked" }).actor.check("f0e3", true)).rejects.toThrow(/did not change/);
  });
});

describe("press", () => {
  it("sends keyDown and keyUp for Enter with text", async () => {
    const { actor, sent } = setup({});
    expect(await actor.press("Enter")).toEqual({ key: "Enter", via: "debugger" });
    expect(sent).toEqual([
      { method: "Input.dispatchKeyEvent", params: { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" } },
      { method: "Input.dispatchKeyEvent", params: { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 } },
    ]);
  });
  it("focuses the ref first and rejects a stale ref before attaching", async () => {
    const { actor, calls, deps } = setup({ focused: true });
    await actor.press("Tab", "f0e1");
    expect(calls[0]!.cmd).toBe("focus");
    expect(calls[0]!.args).not.toHaveProperty("select");
    expect(deps.debug).toHaveBeenCalledTimes(1);
    const stale = setup({}, { documents: {} });
    await expect(stale.actor.press("Tab", "f0e1")).rejects.toThrow(STALE_DOCUMENT);
    expect(stale.deps.debug).not.toHaveBeenCalled();
  });
  it("errors and sends no key event when the focus command refuses the field", async () => {
    const { actor, sent, deps } = setup({ error: "refusing to fill a password field" });
    await expect(actor.press("a", "f0e1")).rejects.toThrow(/password/);
    expect(deps.debug).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
  });
  it("types single characters and rejects unknown multi-character keys", () => {
    expect(keyEvents("a")[0]).toMatchObject({ type: "keyDown", key: "a", text: "a" });
    expect(keyEvents("Escape")[0]).toMatchObject({ type: "rawKeyDown", windowsVirtualKeyCode: 27 });
    expect(() => keyEvents("Ctrl+A")).toThrow(/unsupported key/);
  });
});

describe("upload", () => {
  const p = { ref: "f0e7", name: "resume.pdf", mime: "application/pdf", data: "aGk=", path: "/tmp/resume.pdf" };

  it("uses the content script when files stick", async () => {
    const { actor, deps } = setup({ files: ["resume.pdf"] });
    expect(await actor.upload(p)).toEqual({ ref: "f0e7", via: "dom", files: ["resume.pdf"] });
    expect(deps.debug).not.toHaveBeenCalled();
  });

  it("falls back to DOM.setFileInputFiles with the marked node and always unmarks", async () => {
    const sent: { method: string; params?: object }[] = [];
    const { actor, calls } = setup((cmd) => (cmd === "upload" ? { viaDebugger: true } : cmd === "unmark" ? { files: ["resume.pdf"] } : { marked: true }), {
      debug: async (fn) =>
        fn(async (method, params) => {
          sent.push({ method, params });
          if (method === "DOM.performSearch") return { searchId: "s1", resultCount: 1 };
          if (method === "DOM.getSearchResults") return { nodeIds: [42] };
          return {};
        }),
    });
    expect(await actor.upload(p)).toEqual({ ref: "f0e7", via: "debugger", files: ["resume.pdf"] });
    expect(sent.find((s) => s.method === "DOM.performSearch")!.params).toEqual({ query: '[data-tabhand-upload="tok"]' });
    expect(sent.find((s) => s.method === "DOM.setFileInputFiles")!.params).toEqual({ files: ["/tmp/resume.pdf"], nodeId: 42 });
    expect(calls.map((c) => c.cmd)).toEqual(["upload", "mark", "unmark"]);
  });

  it("unmarks and fails when the debugger cannot find the input", async () => {
    const { actor, calls } = setup((cmd) => (cmd === "upload" ? { viaDebugger: true } : { marked: true, files: [] }), {
      debug: async (fn) => fn(async (method) => (method === "DOM.performSearch" ? { searchId: "s", resultCount: 0 } : {})),
    });
    await expect(actor.upload(p)).rejects.toThrow(/not found through the debugger/);
    expect(calls.at(-1)!.cmd).toBe("unmark");
  });

  it("clicks an upload button with the file chooser intercepted and sets the reported input", async () => {
    const sent: { method: string; params?: object }[] = [];
    const { actor, calls } = setup((cmd) => (cmd === "upload" ? { viaChooser: true } : { x: 10, y: 20 }), {
      debug: async (fn) =>
        fn(
          async (method, params) => {
            sent.push({ method, params });
            return {};
          },
          async (method) => {
            sent.push({ method: `wait:${method}` });
            return { backendNodeId: 99, mode: "selectSingle" };
          },
        ),
    });
    expect(await actor.upload(p)).toEqual({ ref: "f0e7", via: "chooser", files: ["resume.pdf"], verified: false });
    expect(calls.map((c) => c.cmd)).toEqual(["upload", "optionCenter"]);
    expect(calls[1]!.args.ref).toBe("e7");
    expect(sent.map((s) => s.method)).toEqual([
      "Page.enable",
      "Page.setInterceptFileChooserDialog",
      "wait:Page.fileChooserOpened",
      "Input.dispatchMouseEvent",
      "Input.dispatchMouseEvent",
      "Input.dispatchMouseEvent",
      "DOM.setFileInputFiles",
      "Page.setInterceptFileChooserDialog",
    ]);
    expect(sent.find((s) => s.method === "DOM.setFileInputFiles")!.params).toEqual({ files: ["/tmp/resume.pdf"], backendNodeId: 99 });
    expect(sent.at(-1)!.params).toEqual({ enabled: false });
  });

  it("fails and turns interception off when the click opens no chooser", async () => {
    const sent: string[] = [];
    const { actor } = setup((cmd) => (cmd === "upload" ? { viaChooser: true } : { x: 1, y: 1 }), {
      debug: async (fn) =>
        fn(
          async (method, params) => {
            sent.push(`${method}${JSON.stringify(params ?? {})}`);
            return {};
          },
          () => Promise.reject(new Error("timed out")),
        ),
    });
    await expect(actor.upload(p)).rejects.toThrow(/opened no file chooser/);
    expect(sent.at(-1)).toBe('Page.setInterceptFileChooserDialog{"enabled":false}');
  });

  it("fails when no file is present after the fallback", async () => {
    const { actor } = setup((cmd) => (cmd === "upload" ? { viaDebugger: true } : { marked: true, files: [] }), {
      debug: async (fn) => fn(async (method) => (method === "DOM.performSearch" ? { searchId: "s", resultCount: 1 } : { nodeIds: [1] })),
    });
    await expect(actor.upload(p)).rejects.toThrow(/did not stick/);
  });
});

describe("pollUntil", () => {
  it("resolves once the check passes", async () => {
    let n = 0;
    const r = await pollUntil(async () => ++n >= 3, "x", 1000, 5);
    expect(n).toBe(3);
    expect(r.waitedMs).toBeGreaterThanOrEqual(0);
  });
  it("times out with the target in the message", async () => {
    await expect(pollUntil(async () => false, 'text "Saved"', 40, 10)).rejects.toThrow(/timed out after 40 ms waiting for text "Saved"/);
  });
  it("aborts at once when the check throws", async () => {
    const check = vi.fn(async () => {
      throw new Error("invalid selector: [[");
    });
    await expect(pollUntil(check, "s", 1000, 5)).rejects.toThrow(/invalid selector/);
    expect(check).toHaveBeenCalledTimes(1);
  });
});

describe("select on a custom dropdown", () => {
  type Script = { verify: { verified: boolean; noEffect?: boolean }[]; find?: (n: number) => object; center?: object; state?: (n: number) => object };
  function custom(script: Script) {
    let finds = 0;
    let verifies = 0;
    let states = 0;
    return setup((cmd) => {
      if (cmd === "optionState" && script.state) return script.state(states++);
      if (cmd === "select") return { notNative: true };
      if (cmd === "pointerClick") return { clicked: true, before: "Select" };
      if (cmd === "findOption") return script.find ? script.find(finds++) : { ref: "e9", shown: 2 };
      if (cmd === "readChoice") {
        const v = script.verify[Math.min(verifies++, script.verify.length - 1)]!;
        return { noEffect: false, ...v };
      }
      if (cmd === "optionCenter") return script.center ?? { x: 5, y: 6 };
      return { focused: true };
    });
  }
  const ok = { verified: true };
  const none = { verified: false, noEffect: true };

  it("opens, finds, clicks and verifies without the debugger", async () => {
    const { actor, calls, sent } = custom({ verify: [ok] });
    expect(await actor.select("f0e2", "Dev")).toEqual({ ref: "f0e2", selected: true, via: "dom", verified: true });
    expect(calls.map((c) => c.cmd)).toEqual(["select", "blockSubmits", "pointerClick", "findOption", "pointerClick", "readChoice", "blockSubmits"]);
    expect(calls[2]!.args).toEqual({ ref: "e2", open: true });
    expect(calls[4]!.args).toEqual({ ref: "e9" });
    expect(calls[5]!.args).toEqual({ ref: "e2", option: "Dev", before: "Select", optionRef: "e9", typedInto: false, shown: 2 });
    expect(sent).toEqual([]);
  });

  it("types the normalized option through Input.insertText when only a search input is there, then picks", async () => {
    const { actor, calls, sent } = custom({ verify: [ok], find: (n) => (n === 0 ? { found: false, count: 0, searchable: "e7" } : { ref: "e9", shown: 0 }) });
    expect(await actor.select("f0e2", "  Type   Script ")).toMatchObject({ via: "dom", verified: true });
    expect(calls.find((c) => c.cmd === "focus")!.args).toEqual({ ref: "e7", select: true });
    expect(sent).toEqual([{ method: "Input.insertText", params: { text: "Type Script" } }]);
  });

  it("flags typedInto when the search input is the trigger itself", async () => {
    const { actor, calls } = custom({ verify: [ok], find: (n) => (n === 0 ? { found: false, count: 0, searchable: "e2" } : { ref: "e9", shown: 0 }) });
    await actor.select("f0e2", "TypeScript");
    expect(calls.find((c) => c.cmd === "readChoice")!.args).toMatchObject({ typedInto: true });
  });

  it("retries once with a trusted click in frame 0 when the first click had no effect", async () => {
    const { actor, sent, calls } = custom({ verify: [none, ok] });
    expect(await actor.select("f0e2", "Dev")).toEqual({ ref: "f0e2", selected: true, via: "debugger", verified: true });
    expect(sent.map((s) => (s.params as { type: string }).type)).toEqual(["mouseMoved", "mousePressed", "mouseReleased"]);
    expect(sent[1]!.params).toMatchObject({ x: 5, y: 6 });
    expect(calls.filter((c) => c.cmd === "optionCenter")).toHaveLength(1);
  });

  it("no second click when unverified but the first click changed something", async () => {
    const { actor, sent } = custom({ verify: [{ verified: false, noEffect: false }] });
    expect(await actor.select("f0e2", "Dev")).toEqual({ ref: "f0e2", selected: false, via: "dom", verified: false });
    expect(sent).toEqual([]);
  });

  it("reports selected false after a failed trusted retry", async () => {
    expect(await custom({ verify: [none] }).actor.select("f0e2", "Dev")).toEqual({ ref: "f0e2", selected: false, via: "debugger", verified: false });
  });

  it("skips the trusted retry in a subframe", async () => {
    const { actor, sent } = custom({ verify: [none] });
    expect(await actor.select("f3e2", "Dev")).toEqual({ ref: "f3e2", selected: false, via: "dom", verified: false });
    expect(sent).toEqual([]);
  });

  it("skips the trusted click when the option is covered or gone", async () => {
    for (const error of [NOT_CLICKABLE, STALE_REF]) {
      const { actor, sent } = custom({ verify: [none], center: { error } });
      expect(await actor.select("f0e2", "Dev")).toMatchObject({ via: "dom", verified: false });
      expect(sent).toEqual([]);
    }
  });

  it("rethrows an unexpected optionCenter failure", async () => {
    await expect(custom({ verify: [none], center: { error: "boom" } }).actor.select("f0e2", "Dev")).rejects.toThrow("boom");
  });

  it("times out with only a generic message, nothing from the page", async () => {
    vi.useFakeTimers();
    try {
      const { actor, calls } = custom({ verify: [ok], find: () => ({ found: false, count: 3 }) });
      const p = actor.select("f0e2", "Secret Option").catch((e: Error) => e);
      await vi.advanceTimersByTimeAsync(4000);
      const err = (await p) as Error;
      expect(err.message).toMatch(/timed out after 3000 ms waiting for an option/);
      expect(err.message).not.toContain("Secret");
      expect(calls.filter((c) => c.cmd === "pointerClick")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  const kinds = (sent: { params?: object }[]) => sent.map((s) => `${(s.params as { type: string; key: string }).type}:${(s.params as { key: string }).key}`);
  const cantClick = { error: NOT_CLICKABLE };

  it("picks by ArrowDown then Enter on the owner when clicks do nothing", async () => {
    const { actor, sent, calls } = custom({
      verify: [none, ok],
      center: cantClick,
      state: (n) => ({ live: true, selected: false, highlighted: n >= 2, owner: "e7" }),
    });
    expect(await actor.select("f0e2", "Dev")).toEqual({ ref: "f0e2", selected: true, via: "keyboard", verified: true });
    // the state mock highlights on its third read, whatever was pressed: the second ArrowDown already counts as seen
    expect(kinds(sent)).toEqual(["rawKeyDown:ArrowDown", "keyUp:ArrowDown", "keyDown:Enter", "keyUp:Enter"]);
    expect(calls.filter((c) => c.cmd === "focus").map((c) => c.args)).toEqual([{ ref: "e7" }]);
    expect(calls.filter((c) => c.cmd === "readChoice").at(-1)!.args).toMatchObject({ typedInto: true });
  });

  it("reports verified false with a note naming what was tried when the keyboard pick changes nothing", async () => {
    const { actor } = custom({ verify: [none], center: cantClick, state: () => ({ live: true, selected: false, highlighted: true, owner: "e7" }) });
    expect(await actor.select("f0e2", "Dev")).toEqual({
      ref: "f0e2",
      selected: false,
      via: "keyboard",
      verified: false,
      note: "tried click, trusted click, keyboard ArrowDown then Enter; the combobox value did not change",
    });
  });

  it("presses no key when the option already left or is chosen", async () => {
    for (const st of [{ live: false }, { live: true, selected: true, owner: "e7" }]) {
      const { actor, sent } = custom({ verify: [none], center: cantClick, state: () => st });
      expect(await actor.select("f0e2", "Dev")).toMatchObject({ via: "dom", verified: false });
      expect(sent).toEqual([]);
    }
  });

  it("presses Enter, then ArrowDown, when the popup stays shut after the click", async () => {
    const { actor, sent } = custom({ verify: [ok], find: (n) => (n < 5 ? { found: false, count: 0, popup: false } : { ref: "e9", shown: 0 }) });
    expect(await actor.select("f0e2", "Dev")).toMatchObject({ via: "dom", verified: true });
    expect(kinds(sent)).toEqual(["keyDown:Enter", "keyUp:Enter", "rawKeyDown:ArrowDown", "keyUp:ArrowDown"]);
  });

  it("names the keys tried when the popup never opens", async () => {
    vi.useFakeTimers();
    try {
      const { actor } = custom({ verify: [ok], find: () => ({ found: false, count: 0, popup: false }) });
      const p = actor.select("f0e2", "Dev").catch((e: Error) => e);
      await vi.advanceTimersByTimeAsync(4000);
      expect(((await p) as Error).message).toMatch(/timed out after 3000 ms waiting for an option.*\(tried click, Enter, ArrowDown, Space\)/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not press keys to open when a popup is already showing", async () => {
    const { actor, sent } = custom({ verify: [ok], find: (n) => (n < 3 ? { found: false, count: 0, popup: true } : { ref: "e9", shown: 0 }) });
    await actor.select("f0e2", "Dev");
    expect(sent).toEqual([]);
  });

  it("surfaces an ambiguity failure at once", async () => {
    const { actor } = custom({ verify: [ok], find: () => ({ error: "ambiguous: 2 options match" }) });
    await expect(actor.select("f0e2", "x")).rejects.toThrow("ambiguous: 2 options match");
  });
});

describe("runPinned", () => {
  const ensure = async () => {};
  const scripting = (impl: () => Promise<{ result?: unknown }[]>) => ({ executeScript: vi.fn((_inj: unknown) => impl()) });

  it("returns the content result and pins the document", async () => {
    const s = scripting(async () => [{ result: { ok: 1 } }]);
    expect(await runPinned(s, ensure, 7, 0, "doc0", "click", { a: 1 })).toEqual({ ok: 1 });
    expect(s.executeScript.mock.calls[0]![0]).toMatchObject({ target: { tabId: 7, documentIds: ["doc0"] }, args: ["click", { a: 1 }, null] });
  });

  it("throws STALE_DOCUMENT when a url-pinned frame reports stale", async () => {
    const s = scripting(async () => [{ result: { stale: true } }]);
    await expect(runPinned(s, ensure, 7, 2, "url:https://x.test/", "click", {})).rejects.toThrow(STALE_DOCUMENT);
  });

  it("keeps a stale-looking result from a document-pinned call", async () => {
    const s = scripting(async () => [{ result: { stale: true } }]);
    expect(await runPinned(s, ensure, 7, 0, "doc0", "click", {})).toEqual({ stale: true });
  });

  it("maps a Cannot access error to NO_PAGE_ACCESS", async () => {
    const s = scripting(async () => {
      throw new Error("Cannot access contents of url https://secret.test/");
    });
    await expect(runPinned(s, ensure, 7, 0, "doc0", "click", {})).rejects.toThrow(NO_PAGE_ACCESS);
  });
});
