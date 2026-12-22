import { existsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Bridge } from "../src/server/bridge.js";
import { CONFIG_KEYS } from "../src/server/config-keys.js";
import { openStore } from "../src/server/store.js";
import { createVerbs } from "../src/server/verbs.js";
import { BACKENDS, BACKEND_NAMES, DEFAULT_BACKEND, SEARXNG_SIDECAR_URL, TAB_EMPTY_LINE, createSearcher, extractTabResults, searchDoctorLine } from "../src/server/web/search.js";

const asFetch = (f: (url: string, init: RequestInit) => Response | Promise<Response>) => ((url: string, init: RequestInit) => Promise.resolve(f(url, init))) as unknown as typeof fetch;
const cfg = (c: Record<string, string>) => (k: string) => c[k];
const row = (key: string) => CONFIG_KEYS.find((k) => k.key === key)!;

describe("one owner for search backends", () => {
  it("config's allowed values for search.backend are exactly the table names", () => {
    for (const n of BACKEND_NAMES) expect(row("search.backend").check(n)).toBe(n);
    expect(() => row("search.backend").check("bing")).toThrow(`search.backend takes ${BACKEND_NAMES.join("|")}`);
    expect(Object.keys(BACKENDS)).toEqual(BACKEND_NAMES);
  });
  it("the default is read from DEFAULT_BACKEND by config, search and doctor", async () => {
    expect(row("search.backend").default).toBe(DEFAULT_BACKEND);
    const urls: string[] = [];
    const fetched = asFetch((u) => (urls.push(u), new Response("", { status: 500 })));
    await createSearcher({ fetch: fetched, setting: cfg({}) })("q");
    expect(urls[0]).toBe("https://mcp.exa.ai/mcp");
    expect(DEFAULT_BACKEND).toBe("exa");
    expect(await searchDoctorLine({ fetch: fetched, setting: cfg({}) })).toMatch(new RegExp(`^search: ${DEFAULT_BACKEND} `));
  });
});

describe("the sidecar port", () => {
  it("every hint and config message names the shipped sidecar url", async () => {
    expect(SEARXNG_SIDECAR_URL).toBe("http://127.0.0.1:8888");
    const r = await createSearcher({ setting: cfg({ "search.backend": "searxng" }) })("q");
    expect(r.ok ? "" : r.line).toContain(`search.searxng_url ${SEARXNG_SIDECAR_URL}`);
    expect(() => row("search.searxng_url").check("not a url")).toThrow(`for example ${SEARXNG_SIDECAR_URL}`);
    expect(() => row("search.searxng_url").check("ftp://x.test")).toThrow(`for example ${SEARXNG_SIDECAR_URL}`);
    expect(row("search.searxng_url").check(`${SEARXNG_SIDECAR_URL}/`)).toBe(SEARXNG_SIDECAR_URL);
  });
});

describe("doctor sends no query", () => {
  it("exa: a tools/list call with no query, never the search tool", async () => {
    const bodies: string[] = [];
    const line = await searchDoctorLine({ setting: cfg({}), fetch: asFetch((_u, init) => (bodies.push(String(init.body)), new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [] } }), { status: 200 }))) });
    expect(line).toBe("search: exa ok");
    expect(bodies).toHaveLength(1);
    expect(JSON.parse(bodies[0]!)).toEqual({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(bodies[0]).not.toMatch(/tools\/call|web_search_exa|query/);
  });
  it("searxng: GET /config, no q parameter", async () => {
    const urls: string[] = [];
    const line = await searchDoctorLine({ setting: cfg({ "search.backend": "searxng", "search.searxng_url": SEARXNG_SIDECAR_URL }), fetch: asFetch((u) => (urls.push(u), new Response("{}", { status: 200 }))) });
    expect(line).toBe("search: searxng ok");
    expect(urls).toEqual([`${SEARXNG_SIDECAR_URL}/config`]);
  });
  it("brave: no network", async () => {
    let hit = 0;
    await searchDoctorLine({ setting: cfg({ "search.backend": "brave", "search.brave_key": "k" }), fetch: asFetch(() => (hit++, new Response(""))) });
    expect(hit).toBe(0);
  });
});

describe("search --tab with no links", () => {
  const rig = (text: string) =>
    ({
      profiles: () => ["work"],
      request: async (method: string, params: Record<string, unknown>) => (method === "tab_open" ? { id: 9, title: "t", url: String(params["url"]) } : method === "snapshot" ? { tabId: 9, url: "u", text } : {}),
    }) as unknown as Bridge;
  it("answers a typed EMPTY error, not no results", async () => {
    const store = await openStore(":memory:");
    const out = await createVerbs(rig('heading level=1 "Before you continue"\n[f0e1] button "Accept all"'), { store }).run("search", { query: "x", tab: true });
    expect(out).toBe(TAB_EMPTY_LINE);
    expect(TAB_EMPTY_LINE.startsWith("error EMPTY. hint: the search page showed no result links")).toBe(true);
  });
  it("a real empty result set from an API backend still prints no results", async () => {
    const store = await openStore(":memory:");
    store.setSetting("search.backend", "searxng");
    store.setSetting("search.searxng_url", SEARXNG_SIDECAR_URL);
    const bridge = { profiles: () => [], request: async () => [] } as unknown as Bridge;
    const out = await createVerbs(bridge, { store, searchDeps: { fetch: asFetch(() => new Response('{"results":[]}', { status: 200 })) } }).run("search", { query: "x" });
    expect(out).toContain("no results");
  });
  it("skips an href a clipping extension cut", () => {
    const outline = ['[f0e1] link "Cut" href=https://e.test/aaa...', '[f0e2] link "Whole" href=https://e.test/ok'].join("\n");
    expect(extractTabResults(outline, 5).map((i) => i.title)).toEqual(["Whole"]);
  });
});

describe("yt-dlp failure and size", () => {
  afterEach(() => vi.restoreAllMocks());
  const URL_ = "https://www.youtube.com/watch?v=abcdefghijk";
  it("logs the failure once per run with the exit code and never the output", async () => {
    vi.resetModules();
    const { readYoutubeCaptions } = await import("../src/server/web/captions.js");
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const bad = async () => {
      throw Object.assign(new Error("SECRET STDOUT"), { code: 2 });
    };
    expect(await readYoutubeCaptions(URL_, bad)).toBeUndefined();
    expect(await readYoutubeCaptions(URL_, bad)).toBeUndefined();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(String(spy.mock.calls[0]![0])).toContain("exit 2");
    expect(String(spy.mock.calls[0]![0])).not.toContain("SECRET");
  });
  it("logs a timeout as a timeout", async () => {
    vi.resetModules();
    const { readYoutubeCaptions } = await import("../src/server/web/captions.js");
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    await readYoutubeCaptions(URL_, async () => {
      throw Object.assign(new Error("x"), { killed: true });
    });
    expect(String(spy.mock.calls[0]![0])).toContain("timeout");
  });
  it("ignores a caption file over 2 MB", async () => {
    const { readYoutubeCaptions } = await import("../src/server/web/captions.js");
    let dir = "";
    const big = async (_f: string, argv: string[]) => {
      dir = dirname(argv[argv.indexOf("-o") + 1]!);
      writeFileSync(join(dir, "abc.en.vtt"), `WEBVTT\n\n00:00:00.000 --> 00:00:01.000\n${"x".repeat(2 * 1024 * 1024 + 1)}\n`);
    };
    expect(await readYoutubeCaptions(URL_, big)).toBeUndefined();
    expect(existsSync(dir)).toBe(false);
  });
  it("runs inside the web limiter for youtube.com", async () => {
    const { readYoutubeCaptions } = await import("../src/server/web/captions.js");
    let active = 0;
    let peak = 0;
    const slow = async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 10));
      active--;
    };
    await Promise.all([1, 2, 3, 4].map(() => readYoutubeCaptions(URL_, slow)));
    expect(peak).toBe(2);
  });
  it("a non-watch url is skipped without running anything", async () => {
    const { readYoutubeCaptions } = await import("../src/server/web/captions.js");
    let ran = false;
    expect(await readYoutubeCaptions("https://example.com/", async () => void (ran = true))).toBeUndefined();
    expect(ran).toBe(false);
  });
});
