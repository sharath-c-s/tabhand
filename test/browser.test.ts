import { describe, expect, it } from "vitest";
import { browserFromPath, browserOfPeerPort, defaultBrowserFromPlutilJson, readDefaultBrowser } from "../src/server/browser.js";
import type { RunProcess } from "../src/server/osa.js";

const DIA = "/Applications/Dia.app/Contents/Frameworks/ArcCore.framework/Helpers/Browser Helper (Aperitif).app/Contents/MacOS/Browser Helper (Aperitif)";
const CHROME = "/Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Framework.framework/Helpers/Google Chrome Helper.app/Contents/MacOS/Google Chrome Helper";
const BRAVE = "/Applications/Brave Browser.app/Contents/Frameworks/Brave Browser Framework.framework/Helpers/Brave Browser Helper.app/Contents/MacOS/Brave Browser Helper";

/** lsof lists the given pids; ps answers with the path mapped to each pid. */
const fakeRun = (paths: Record<string, string>, calls: unknown[][] = []): RunProcess => async (file, args, input, timeout) => {
  calls.push([file, args, input, timeout]);
  if (file === "lsof") return Object.keys(paths).map((pid) => `p${pid}\ncx`).join("\n");
  return paths[args[args.length - 1]!] ?? "";
};

describe("browserOfPeerPort", () => {
  it("names Dia from its Aperitif helper path, skipping the daemon's own pid, with argv arrays and 2 s timeouts", async () => {
    const calls: unknown[][] = [];
    expect(await browserOfPeerPort(5555, fakeRun({ [String(process.pid)]: "/usr/local/bin/node", "53918": DIA }, calls))).toBe("dia");
    expect(calls).toEqual([
      ["lsof", ["-nP", "-iTCP:5555", "-sTCP:ESTABLISHED", "-Fpc"], undefined, 2000],
      ["ps", ["-o", "comm=", "-p", "53918"], undefined, 2000],
    ]);
  });

  it("maps Chrome and Brave helper paths", async () => {
    expect(await browserOfPeerPort(1, fakeRun({ "10": CHROME }))).toBe("chrome");
    expect(await browserOfPeerPort(1, fakeRun({ "10": BRAVE }))).toBe("brave");
  });

  it("returns undefined for an unknown process and when the lookup fails", async () => {
    expect(await browserOfPeerPort(1, fakeRun({ "10": "/Applications/Slack.app/Contents/MacOS/Slack" }))).toBeUndefined();
    expect(await browserOfPeerPort(1, async () => { throw new Error("timeout"); })).toBeUndefined();
  });

  it("maps the outermost app segment of each browser", () => {
    expect(browserFromPath(DIA)).toBe("dia");
    expect(browserFromPath("/Applications/Firefox.app/Contents/MacOS/firefox")).toBe("firefox");
    expect(browserFromPath("/Applications/Safari.app/Contents/MacOS/Safari")).toBe("safari");
    expect(browserFromPath("/usr/bin/Diagnostics")).toBeUndefined();
    expect(browserFromPath("")).toBeUndefined();
  });
});

const plist = (id: string) => JSON.stringify({ LSHandlers: [{ LSHandlerURLScheme: "http", LSHandlerRoleAll: "x.other" }, { LSHandlerURLScheme: "https", LSHandlerRoleAll: id }] });

describe("default browser", () => {
  it("maps the https handler bundle id", () => {
    expect(defaultBrowserFromPlutilJson(plist("company.thebrowser.dia"))).toBe("dia");
    expect(defaultBrowserFromPlutilJson(plist("com.google.Chrome"))).toBe("chrome");
    expect(defaultBrowserFromPlutilJson(plist("com.brave.Browser"))).toBe("brave");
    expect(defaultBrowserFromPlutilJson(plist("org.mozilla.firefox"))).toBe("firefox");
    expect(defaultBrowserFromPlutilJson(plist("com.apple.Safari"))).toBe("safari");
  });

  it("is undefined for an unknown handler, a missing https entry or bad JSON", () => {
    expect(defaultBrowserFromPlutilJson(plist("com.example.thing"))).toBeUndefined();
    expect(defaultBrowserFromPlutilJson(JSON.stringify({ LSHandlers: [] }))).toBeUndefined();
    expect(defaultBrowserFromPlutilJson("not json")).toBeUndefined();
  });

  it("reads through plutil and survives its failure", async () => {
    let cmd = "";
    expect(await readDefaultBrowser(async (f) => ((cmd = f), plist("company.thebrowser.dia")))).toBe("dia");
    expect(cmd).toBe("plutil");
    expect(await readDefaultBrowser(async () => { throw new Error("no file"); })).toBeUndefined();
  });
});
