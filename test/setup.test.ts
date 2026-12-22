import { describe, expect, it } from "vitest";
import { SETUP_BROWSERS, pathLine, setupSteps } from "../src/server/setup.js";
import { parseArgv } from "../src/server/argv.js";
import { renderForm } from "../src/server/render.js";

const DIST = "/opt/tabhand/dist";

describe("setupSteps", () => {
  it("chromium family: extensions page, dist folder, pair-code, page access", () => {
    const t = setupSteps("brave", DIST);
    expect(t).toContain("brave://extensions");
    expect(t).toContain("/opt/tabhand/dist/extension");
    expect(t).not.toContain("extension-firefox");
    expect(t).toContain("tabhand pair-code");
    expect(t).toContain("Grant page access");
    expect(setupSteps("Chrome", DIST)).toContain("chrome://extensions");
    expect(setupSteps("dia", DIST)).toContain("dia://extensions");
  });

  it("firefox: temporary load, signing note, no-debugger limits", () => {
    const t = setupSteps("firefox", DIST);
    expect(t).toContain("about:debugging");
    expect(t).toContain("/opt/tabhand/dist/extension-firefox/manifest.json");
    expect(t).toContain("unlisted");
    expect(t).toContain("no debugger API");
  });

  it("safari: Develop menu toggle, positional handles", () => {
    const t = setupSteps("safari", DIST);
    expect(t).toContain("Allow JavaScript from Apple Events");
    expect(t).toContain("positional");
    expect(t).not.toContain("pair-code");
  });

  it("an unknown browser lists the choices; every listed browser has steps", () => {
    expect(() => setupSteps("netscape", DIST)).toThrow(/usage: tabhand setup </);
    expect(() => setupSteps(undefined, DIST)).toThrow(/usage/);
    for (const b of SETUP_BROWSERS) expect(setupSteps(b, DIST).length).toBeGreaterThan(50);
    expect(SETUP_BROWSERS).toEqual(["dia", "chrome", "brave", "firefox", "safari"]);
  });

  it("uses no em dashes", () => {
    for (const b of SETUP_BROWSERS) expect(setupSteps(b, DIST)).not.toContain("\u2014");
  });
});

describe("pathLine", () => {
  it("names the first executable tabhand on PATH, or says no", () => {
    expect(pathLine("/usr/bin:/opt/bin", (f) => f === "/opt/bin/tabhand")).toBe("tabhand on PATH: yes (/opt/bin/tabhand)");
    expect(pathLine("/usr/bin", () => false)).toMatch(/^tabhand on PATH: no/);
    expect(pathLine("", () => true)).toMatch(/^tabhand on PATH: no/);
  });
});

describe("cli argv for the new commands", () => {
  it("doctor is the admin doctor action", () => {
    expect(parseArgv(["doctor"])).toEqual({ verb: "admin", args: { action: "doctor" } });
    expect(() => parseArgv(["doctor", "x"])).toThrow(/takes 0 arguments/);
  });
  it("the removed space flags are rejected", () => {
    expect(() => parseArgv(["open", "https://a.test", "--space", "Work"])).toThrow(/unknown flag/);
    expect(() => parseArgv(["tabs", "--spaces"])).toThrow(/unknown flag/);
  });
});

describe("renderForm kind", () => {
  it("prints the tag-derived kind when the type is empty", () => {
    const f = (tag: string, extra: object = {}) => ({ ref: "f0e5", tag, type: "", label: "Work authorization", ...extra });
    expect(renderForm([f("select")])).toBe('e5 select "Work authorization"');
    expect(renderForm([f("textarea")])).toBe('e5 textarea "Work authorization"');
    expect(renderForm([f("div")])).toBe('e5 editable "Work authorization"');
    expect(renderForm([f("div", { role: "combobox" })])).toBe('e5 combobox "Work authorization"');
    expect(renderForm([f("input")])).toBe('e5 input "Work authorization"');
    expect(renderForm([f("input", { type: "email" })])).toBe('e5 email "Work authorization"');
  });
});
