import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { Bridge } from "../src/server/bridge.js";
import { parseArgv } from "../src/server/argv.js";
import { setupSteps } from "../src/server/setup.js";
import { openStore } from "../src/server/store.js";
import { createVerbs } from "../src/server/verbs.js";
import { isYoutubeWatch, pickSubtitle, vttToText, readYoutubeCaptions } from "../src/server/web/captions.js";
import type { RunYtDlp } from "../src/server/web/captions.js";
import { searchDoctorLine, extractTabResults, tabSearchUrl } from "../src/server/web/search.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const exaOk = () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "Title: T\nURL: https://e.test/a\nPublished: x\nAuthor: N/A\nHighlights:\nhi" }] } }), { status: 200 });
const asFetch = (f: (url: string) => Response | Promise<Response>) => ((url: string) => Promise.resolve(f(url))) as unknown as typeof fetch;

describe("docker/searxng", () => {
  const compose = readFileSync(join(ROOT, "docker/searxng/compose.yml"), "utf8");
  const settings = readFileSync(join(ROOT, "docker/searxng/settings.yml"), "utf8");
  it("runs only the official image, bound to loopback 8888, with a mounted settings file", () => {
    expect(compose).toMatch(/^\s+image: searxng\/searxng:\d{4}\.\d+\.\d+-[0-9a-f]+\s*$/m);
    expect(compose).toMatch(/^\s+SEARXNG_SECRET: "\$\{SEARXNG_SECRET:\?/m);
    expect(compose).toMatch(/^\s+- "127\.0\.0\.1:8888:8080"\s*$/m);
    expect(compose).not.toMatch(/0\.0\.0\.0|build:/);
    expect(compose).toContain("./settings.yml:/etc/searxng/settings.yml");
  });
  it("settings keep default engines, enable json and turn the limiter and image proxy off", () => {
    expect(settings).toMatch(/^use_default_settings: true$/m);
    expect(settings).toMatch(/^\s+limiter: false$/m);
    expect(settings).toMatch(/^\s+image_proxy: false$/m);
    expect(settings).toMatch(/^\s+- json$/m);
    expect(settings).not.toMatch(/^engines:/m);
    expect(settings).not.toMatch(/secret_key/);
  });
});

describe("tabhand setup search", () => {
  it("prints the compose command and the two config commands", () => {
    const t = setupSteps("search", "/opt/tabhand/dist");
    expect(t).toContain("docker compose -f /opt/tabhand/docker/searxng/compose.yml up -d");
    expect(t).toContain("export SEARXNG_SECRET=$(openssl rand -hex 32)");
    expect(t).toContain("tabhand config set search.backend searxng");
    expect(t).toContain("tabhand config set search.searxng_url http://127.0.0.1:8888");
  });
});

describe("doctor search line", () => {
  const cfg = (c: Record<string, string>) => (k: string) => c[k];
  it("exa: ok on an answer, a problem on a failure", async () => {
    expect(await searchDoctorLine({ setting: cfg({}), fetch: asFetch(exaOk) })).toBe("search: exa ok");
    expect(await searchDoctorLine({ setting: cfg({}), fetch: asFetch(() => new Response("", { status: 500 })) })).toMatch(/^search: exa error UNREACHABLE/);
  });
  it("searxng: ok when it answers, NEED_SETUP with the setup hint when stopped, missing url is NEED_SETUP", async () => {
    const c = cfg({ "search.backend": "searxng", "search.searxng_url": "http://127.0.0.1:8888" });
    expect(await searchDoctorLine({ setting: c, fetch: asFetch(() => new Response(JSON.stringify({ results: [] }), { status: 200 })) })).toBe("search: searxng ok");
    const down = (() => Promise.reject(new TypeError("fetch failed"))) as unknown as typeof fetch;
    const line = await searchDoctorLine({ setting: c, fetch: down });
    expect(line).toMatch(/^search: searxng error NEED_SETUP/);
    expect(line).toContain("tabhand setup search");
    expect(await searchDoctorLine({ setting: cfg({ "search.backend": "searxng" }), fetch: down })).toMatch(/NEED_SETUP/);
  });
  it("brave: no network, only the key", async () => {
    let hit = 0;
    const f = asFetch(() => (hit++, new Response("")));
    expect(await searchDoctorLine({ setting: cfg({ "search.backend": "brave", "search.brave_key": "k" }), fetch: f })).toMatch(/^search: brave ok/);
    expect(await searchDoctorLine({ setting: cfg({ "search.backend": "brave" }), fetch: f })).toMatch(/^search: brave error NEED_SETUP/);
    expect(hit).toBe(0);
  });
  it("shows up in the doctor verb", async () => {
    const bridge = { profiles: () => [], request: async () => [] } as unknown as Bridge;
    const out = await createVerbs(bridge, { searchDeps: { fetch: asFetch(exaOk) } }).run("admin", { action: "doctor" });
    expect(out).toContain("search: exa ok");
  });
});

const OUTLINE = [
  'heading level=1 "Results"',
  '[f0e1] link "Images" href=https://www.google.com/imghp',
  '[f0e2] link "Rust async book" href=https://rust-lang.github.io/async-book/',
  '[f0e3] link "Wrapped result" href=https://www.google.com/url?q=https%3A%2F%2Fwrapped.test%2Fx&sa=U',
  '[f0e4] link "Rust async book" href=https://rust-lang.github.io/async-book/',
  '[f0e5] link "DDG help" href=https://duckduckgo.com/about',
  '[f0e6] link "Mail" href=mailto:a@b.test',
  '[f0e7] button "Search"',
  '[f0e8] link "Second" href=https://second.test/p?a=1',
].join("\n");

describe("search --tab", () => {
  it("extracts external result links once, skips engine-internal and non-http links", () => {
    expect(extractTabResults(OUTLINE, 10).map((i) => `${i.title}|${i.url}`)).toEqual([
      "Rust async book|https://rust-lang.github.io/async-book/",
      "Wrapped result|https://wrapped.test/x",
      "Second|https://second.test/p?a=1",
    ]);
    expect(extractTabResults(OUTLINE, 1)).toHaveLength(1);
  });
  it("picks the page by search.tab_engine", () => {
    expect(tabSearchUrl(undefined, "a b")).toBe("https://www.google.com/search?q=a%20b");
    expect(tabSearchUrl("duckduckgo", "a b")).toBe("https://duckduckgo.com/?q=a%20b");
  });
  it("the CLI takes --tab and --profile", () => {
    expect(parseArgv(["search", "rust", "async", "--tab", "--profile", "work"]).args).toEqual({ query: "rust async", tab: true, profile: "work" });
  });

  function rig(snapshot: () => unknown) {
    const calls: { method: string; params: Record<string, unknown>; profile?: string }[] = [];
    const bridge = {
      profiles: () => ["work"],
      request: async (method: string, params: Record<string, unknown>, _t?: number, profile?: string) => {
        calls.push({ method, params, ...(profile ? { profile } : {}) });
        if (method === "tab_open") return { id: 9, title: "t", url: String(params["url"]) };
        if (method === "snapshot") return snapshot();
        return {};
      },
    } as unknown as Bridge;
    return { calls, bridge };
  }

  it("opens a background tab, reads with hrefs, closes it, marks the profile", async () => {
    const { calls, bridge } = rig(() => ({ tabId: 9, url: "https://www.google.com/search?q=x", text: OUTLINE }));
    const store = await openStore(":memory:");
    const out = await createVerbs(bridge, { store }).run("search", { query: "x", tab: true, profile: "work" });
    expect(out.startsWith("via tab work\n")).toBe(true);
    expect(out).toContain("1. Rust async book | https://rust-lang.github.io/async-book/");
    expect(calls.find((c) => c.method === "tab_open")!.params).toEqual({ url: "https://www.google.com/search?q=x", active: false });
    expect(calls.find((c) => c.method === "snapshot")!.params).toMatchObject({ hrefs: true });
    expect(calls.map((c) => c.method)).toEqual(["tab_open", "snapshot", "tab_close"]);
  });
  it("closes its tab when the read fails, and honours search.tab_engine", async () => {
    const { calls, bridge } = rig(() => {
      throw new Error("boom");
    });
    const store = await openStore(":memory:");
    store.setSetting("search.tab_engine", "duckduckgo");
    await expect(createVerbs(bridge, { store }).run("search", { query: "x", tab: true })).rejects.toThrow("boom");
    expect(calls.at(-1)!.method).toBe("tab_close");
    expect(String(calls[0]!.params["url"])).toBe("https://duckduckgo.com/?q=x");
  });
  it("profile without --tab is a usage error", async () => {
    const { bridge } = rig(() => ({}));
    await expect(createVerbs(bridge).run("search", { query: "x", profile: "work" })).rejects.toThrow(/--tab/);
  });
});

const VTT = `WEBVTT
Kind: captions
Language: en

1
00:00:00.000 --> 00:00:02.000 align:start position:0%
hello <00:00:00.500><c>there</c>

00:00:02.000 --> 00:00:04.000
hello there
how are you &amp; me

00:00:04.000 --> 00:00:06.000
how are you &amp; me
fine
`;

describe("youtube captions", () => {
  it("strips timing and tags and dedupes repeated lines", () => {
    expect(vttToText(VTT)).toBe("hello there\nhow are you & me\nfine");
  });
  it("recognises only watch urls", () => {
    expect(isYoutubeWatch("https://www.youtube.com/watch?v=dQw4w9WgXcQ")).toBe(true);
    expect(isYoutubeWatch("https://youtu.be/dQw4w9WgXcQ")).toBe(false);
    expect(isYoutubeWatch("https://evil.test/watch?v=dQw4w9WgXcQ")).toBe(false);
  });
  it("prefers a manual file over an -orig auto file", () => {
    expect(pickSubtitle(["a.en-orig.vtt", "a.en.vtt"])).toBe("a.en.vtt");
  });
  const fakeRun = (seen: { argv?: string[]; dir?: string }): RunYtDlp => async (file, argv, timeoutMs) => {
    expect(file).toBe("yt-dlp");
    expect(timeoutMs).toBe(60_000);
    seen.argv = argv;
    seen.dir = dirname(argv[argv.indexOf("-o") + 1]!);
    writeFileSync(join(seen.dir, "abc.en.vtt"), VTT);
  };
  const URL_ = "https://www.youtube.com/watch?v=abcdefghijk";
  it("runs yt-dlp with an argv array and removes the temp dir", async () => {
    const seen: { argv?: string[]; dir?: string } = {};
    expect(await readYoutubeCaptions(URL_, fakeRun(seen))).toBe("hello there\nhow are you & me\nfine");
    expect(seen.argv).toEqual(expect.arrayContaining(["--skip-download", "--write-subs", "--write-auto-subs", "--sub-langs", "en.*", "--sub-format", "vtt"]));
    expect(seen.argv!.at(-1)).toBe(URL_);
    expect(existsSync(seen.dir!)).toBe(false);
  });
  it("read of a watch url starts with `via yt-dlp captions`", async () => {
    const bridge = { profiles: () => [], request: async () => [] } as unknown as Bridge;
    const out = await createVerbs(bridge, { captionsRun: fakeRun({}) }).run("read", { handle: URL_ });
    expect(out.split("\n")[0]).toBe("via yt-dlp captions");
    expect(out).toContain("how are you & me");
  });
  it("without yt-dlp the call yields nothing and the temp dir is gone", async () => {
    let dir = "";
    const missing: RunYtDlp = async (_f, argv) => {
      dir = dirname(argv[argv.indexOf("-o") + 1]!);
      throw Object.assign(new Error("spawn yt-dlp ENOENT"), { code: "ENOENT" });
    };
    expect(await readYoutubeCaptions(URL_, missing)).toBeUndefined();
    expect(existsSync(dir)).toBe(false);
  });
  it("without yt-dlp the normal web path runs", async () => {
    const bridge = { profiles: () => [], request: async () => [] } as unknown as Bridge;
    const missing: RunYtDlp = async () => {
      throw new Error("ENOENT");
    };
    const lookup = async () => {
      throw new Error("no dns");
    };
    const out = await createVerbs(bridge, { captionsRun: missing, webDeps: { lookup: lookup as never } }).run("read", { handle: URL_ });
    expect(out).not.toContain("yt-dlp captions");
  });
});
