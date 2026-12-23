import { describe, expect, it, vi } from "vitest";
import { computeCaps, detectBrowser } from "../src/extension/detect-browser.js";
import { DEFAULT_CAPS, noDebugger, normalizeCaps } from "../src/shared/caps.js";
import { createActor } from "../src/extension/act.js";
import type { ActDeps } from "../src/extension/act.js";
import { methods } from "../src/shared/protocol.js";
import { createVerbs } from "../src/server/verbs.js";
import type { Driver } from "../src/server/bridge.js";

const brands = (...b: string[]) => ({ userAgentData: { brands: b.map((brand) => ({ brand })) }, userAgent: "Mozilla/5.0 Chrome/130" });

describe("detectBrowser", () => {
  it("maps brands and user agents", () => {
    expect(detectBrowser(brands("Chromium", "Google Chrome"))).toBe("chrome");
    expect(detectBrowser(brands("Chromium", "Microsoft Edge"))).toBe("edge");
    expect(detectBrowser(brands("Chromium", "Brave"))).toBe("brave");
    expect(detectBrowser(brands("Chromium", "Dia"))).toBe("dia");
    expect(detectBrowser({ userAgent: "Mozilla/5.0 (Macintosh) Gecko/20100101 Firefox/128.0" })).toBe("firefox");
    expect(detectBrowser({ userAgent: "Mozilla/5.0 Chrome/130 Safari/537 Edg/130" })).toBe("edge");
    expect(detectBrowser({ userAgent: "curl" })).toBe("other");
    expect(detectBrowser({})).toBe("other");
  });
});

describe("computeCaps", () => {
  it("detects the debugger by feature and documentIds by evidence, assuming from the browser until seen", () => {
    const chrome = brands("Google Chrome");
    expect(computeCaps(chrome, { debugger: { attach: () => 1 } })).toEqual({ browser: "chrome", debugger: true, documentIds: true, groups: false, groupNames: false });
    const ff = { userAgent: "Firefox/128.0" };
    expect(computeCaps(ff, {})).toEqual({ browser: "firefox", debugger: false, documentIds: false, groups: false, groupNames: false });
    expect(computeCaps(ff, {}, true).documentIds).toBe(true);
    expect(computeCaps(chrome, { debugger: { attach: () => 1 } }, false).documentIds).toBe(false);
  });

  it("caps is a known extension method with no params", () => {
    expect(methods.caps.params.safeParse({}).success).toBe(true);
  });
});

describe("normalizeCaps", () => {
  it("fills anything missing from the old-extension default", () => {
    expect(normalizeCaps(undefined)).toEqual(DEFAULT_CAPS);
    expect(normalizeCaps({ browser: "firefox", debugger: false })).toEqual({ browser: "firefox", debugger: false, documentIds: true, groups: false, groupNames: false });
    expect(normalizeCaps({ browser: 5, debugger: "x" })).toEqual(DEFAULT_CAPS);
  });
});

describe("old extensions in doctor", () => {
  it("an unknown caps method counts as default chromium caps", async () => {
    const bridge: Driver = {
      profiles: () => ["Work", "FF"],
      request: async (method, _p, _t, profile) => {
        if (method !== "caps") throw new Error("unexpected");
        if (profile === "Work") throw new Error("unknown method: caps");
        if (profile === "FF") return { browser: "firefox", debugger: false, documentIds: false };
        throw new Error("x");
      },
    };
    const out = await createVerbs(bridge, { searchDeps: { fetch: (async () => new Response("", { status: 500 })) as unknown as typeof fetch } }).run("admin", { action: "doctor" });
    expect(out).toContain("work chromium? debugger:y documentIds:y groups:n names:n ok");
    expect(out).toContain("ff firefox? debugger:n documentIds:n groups:n names:n ok");
  });

  it("prints version, build id and ports first, and says when nothing is connected", async () => {
    const bridge: Driver = { profiles: () => [], request: async () => [] };
    const out = await createVerbs(bridge, { searchDeps: { fetch: (async () => new Response("", { status: 500 })) as unknown as typeof fetch }, info: () => ({ wsPort: 18765, mcpPort: 18766 }) }).run("admin", { action: "doctor" });
    expect(out.split("\n")[0]).toMatch(/^tabhand \S+ build \S+ ports ws:18765 mcp:18766$/);
    expect(out).toContain("no browser connected");
  });

  it("a failing profile is reported as a problem on its line", async () => {
    const bridge: Driver = { profiles: () => ["A"], request: async () => { throw new Error("request timed out: caps (5000 ms)"); } };
    expect(await createVerbs(bridge, { searchDeps: { fetch: (async () => new Response("", { status: 500 })) as unknown as typeof fetch } }).run("admin", { action: "doctor" })).toContain("a ? debugger:? documentIds:? groups:? names:? request timed out");
  });
});

describe("act without the debugger", () => {
  function setup(reply: (cmd: string) => unknown, hasDebugger: boolean) {
    const deps: ActDeps = {
      documents: { 0: "doc0" },
      exec: vi.fn(async (_f, _d, cmd) => reply(cmd)),
      debug: vi.fn(async () => {
        throw new Error(noDebugger("firefox"));
      }),
      hasDebugger,
      newToken: () => "t",
    };
    return { actor: createActor(deps), deps };
  }

  it("fill reports verified: false instead of escalating", async () => {
    const { actor, deps } = setup((cmd) => (cmd === "fill" ? { stuck: false, actual: "" } : {}), false);
    expect(await actor.fill("f0e1", "x")).toMatchObject({ via: "dom", verified: false });
    expect(deps.debug).not.toHaveBeenCalled();
  });

  it("press and the upload fallback fail with the not-supported error", async () => {
    const { actor } = setup((cmd) => (cmd === "upload" ? { viaDebugger: true } : cmd === "mark" ? { marked: true } : { focused: true }), false);
    await expect(actor.press("Enter", "f0e1")).rejects.toThrow("not supported in firefox: needs the debugger API");
    await expect(actor.upload({ ref: "f0e1", name: "a", mime: "x", data: "", path: "/a" })).rejects.toThrow("not supported in firefox");
  });

  it("with the debugger available fill still escalates", async () => {
    const calls: string[] = [];
    const deps: ActDeps = {
      documents: { 0: "doc0" },
      exec: async (_f, _d, cmd) => {
        calls.push(cmd);
        return cmd === "fill" ? { stuck: false, actual: "" } : cmd === "readback" ? { stuck: true, actual: "x" } : {};
      },
      debug: async (fn) => fn(async () => ({})),
      hasDebugger: true,
      newToken: () => "t",
    };
    expect(await createActor(deps).fill("f0e1", "x")).toMatchObject({ via: "debugger", verified: true });
    expect(calls).toContain("focus");
  });
});
