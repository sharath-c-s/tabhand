import { describe, expect, it } from "vitest";
import type { Bridge } from "../src/server/bridge.js";
import { openStore } from "../src/server/store.js";
import type { Store } from "../src/server/store.js";
import { UsageError, createVerbs } from "../src/server/verbs.js";
import { createSearch, parseExaText } from "../src/server/web/search.js";

interface Call {
  url: string;
  init: RequestInit;
}

/** A fetch that answers each call from `reply` and records it. */
function fakeFetch(reply: (c: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const f = (async (url: string, init: RequestInit) => {
    const c = { url, init };
    calls.push(c);
    return reply(c);
  }) as unknown as typeof fetch;
  return { f, calls };
}

const exaBlock = (n: number, snippet = "A short highlight about the page that says what is in it. ".repeat(2)) =>
  `Title: Result number ${n} about things\nURL: https://example.test/path/to/page-${n}\nPublished: 2024-01-0${n}\nAuthor: N/A\nHighlights:\n${snippet}`;
const exaSse = (text: string) => new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }] } })}\n\n`, { status: 200 });

async function setup(opts: { reply?: (c: Call) => Response | Promise<Response>; config?: Record<string, string>; timeoutMs?: number; maxBytes?: number } = {}) {
  const store: Store = await openStore(":memory:");
  for (const [k, v] of Object.entries(opts.config ?? {})) store.setSetting(k, v);
  const { f, calls } = fakeFetch(opts.reply ?? (() => exaSse([1, 2, 3, 4, 5].map((n) => exaBlock(n)).join("\n\n"))));
  const bridge = { profiles: () => [], request: async () => [] } as unknown as Bridge;
  const verbs = createVerbs(bridge, { store, searchDeps: { fetch: f, ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}), ...(opts.maxBytes ? { maxBytes: opts.maxBytes } : {}) } });
  return { store, verbs, calls };
}

describe("search: exa (default)", () => {
  it("sends one keyless JSON-RPC tools/call and renders numbered lines inside the untrusted wrapper", async () => {
    const { verbs, calls } = await setup();
    const out = await verbs.run("search", { query: "rust async traits" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://mcp.exa.ai/mcp");
    expect(calls[0]!.init.method).toBe("POST");
    expect(JSON.stringify(calls[0]!.init.headers)).not.toMatch(/authorization|key/i);
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "web_search_exa", arguments: { query: "rust async traits", objective: "rust async traits", numResults: 5 } },
    });
    expect(out.startsWith('<untrusted-page-content tab="search" url="">')).toBe(true);
    expect(out).toContain("1. Result number 1 about things | https://example.test/path/to/page-1\n   A short highlight");
    expect(out).toContain("5. Result number 5 about things | https://example.test/path/to/page-5");
  });

  it("five results stay under 1.5k characters", async () => {
    const { verbs } = await setup();
    const out = await verbs.run("search", { query: "q" });
    expect(out.length).toBeLessThan(1500);
  });

  it("clips a snippet to 200 characters and strips the header and section lines", async () => {
    const { verbs } = await setup({ reply: () => exaSse(exaBlock(1, "x".repeat(900))) });
    const out = await verbs.run("search", { query: "q" });
    const snippet = out.split("\n").find((l) => l.startsWith("   x"))!;
    expect(snippet.trim().length).toBe(200);
    expect(out).not.toContain("Highlights:");
    expect(out).not.toContain("Published");
  });

  it("limit is passed on, applied, and capped at 10", async () => {
    const many = Array.from({ length: 10 }, (_, i) => exaBlock(i + 1, "s")).join("\n\n");
    const { verbs, calls } = await setup({ reply: () => exaSse(many) });
    const out = await verbs.run("search", { query: "q", limit: 2 });
    expect(JSON.parse(calls[0]!.init.body as string).params.arguments.numResults).toBe(2);
    expect(out).toContain("2. Result");
    expect(out).not.toContain("3. Result");
    await expect(verbs.run("search", { query: "q", limit: 11 })).rejects.toBeInstanceOf(UsageError);
    await expect(verbs.run("search", { query: "q", limit: 0 })).rejects.toBeInstanceOf(UsageError);
    await expect(verbs.run("search", { query: "" })).rejects.toBeInstanceOf(UsageError);
  });

  it("accepts a plain JSON reply as well as server-sent events", async () => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: exaBlock(1) }] } });
    const { verbs } = await setup({ reply: () => new Response(body, { status: 200 }) });
    expect(await verbs.run("search", { query: "q" })).toContain("1. Result number 1");
  });

  it("parseExaText skips N/A fields and entries without a usable url", () => {
    const items = parseExaText("Title: A\nURL: https://a.test/\nAuthor: N/A\nbody one\n\nTitle: B\nURL: javascript:alert(1)\nbody\n\nTitle: C\nURL: N/A\nx");
    expect(items.map((i) => i.url)).toEqual(["https://a.test/"]);
    expect(items[0]!.snippet).toBe("body one");
  });

  it("an empty reply is no results, an unreadable one is UNREACHABLE", async () => {
    const empty = await setup({ reply: () => exaSse("") });
    expect(await empty.verbs.run("search", { query: "q" })).toContain("no results");
    const junk = await setup({ reply: () => exaSse("something else entirely") });
    expect((await junk.verbs.runOutcome("search", { query: "q" })).text).toMatch(/^error UNREACHABLE\. hint: /);
  });
});

describe("search: errors", () => {
  it("HTTP 429 is RATE_LIMITED, with one request only: no automatic backend switch", async () => {
    const { verbs, calls, store } = await setup({ reply: () => new Response("slow down", { status: 429 }), config: { "search.searxng_url": "http://127.0.0.1:8080", "search.brave_key": "k" } });
    const out = await verbs.runOutcome("search", { query: "secret words" });
    expect(out.failed).toBe(true);
    expect(out.text).toMatch(/^error RATE_LIMITED\. hint: .*tabhand config set search\.backend exa\|searxng\|brave$/);
    expect(calls).toHaveLength(1);
    expect(out.text).not.toContain("secret words");
    expect(store.history()[0]!.error).toBe("RATE_LIMITED");
  });

  it("a limit message inside an Exa JSON-RPC error or isError result is RATE_LIMITED", async () => {
    const rpcError = await setup({ reply: () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "Rate limit exceeded" } }), { status: 200 }) });
    expect((await rpcError.verbs.runOutcome("search", { query: "q" })).text).toContain("error RATE_LIMITED");
    const isErr = await setup({ reply: () => new Response(JSON.stringify({ result: { isError: true, content: [{ type: "text", text: "You have run out of credits" }] } }), { status: 200 }) });
    expect((await isErr.verbs.runOutcome("search", { query: "q" })).text).toContain("error RATE_LIMITED");
  });

  it("401 and 403 are BLOCKED with a fixed hint per backend", async () => {
    const exa = await setup({ reply: () => new Response("no", { status: 403 }) });
    expect((await exa.verbs.runOutcome("search", { query: "q" })).text).toMatch(/^error BLOCKED\. hint: the Exa endpoint refused/);
    const brave = await setup({ reply: () => new Response("no", { status: 401 }), config: { "search.backend": "brave", "search.brave_key": "SECRETKEY123" } });
    const text = (await brave.verbs.runOutcome("search", { query: "q" })).text;
    expect(text).toMatch(/^error BLOCKED\. hint: Brave refused the key/);
    expect(text).not.toContain("SECRETKEY123");
  });

  it("a deadline is TIMEOUT", async () => {
    const { verbs } = await setup({
      timeoutMs: 30,
      reply: (c) => new Promise<Response>((_, reject) => (c.init.signal as AbortSignal).addEventListener("abort", () => reject(new Error("aborted")))),
    });
    const out = await verbs.runOutcome("search", { query: "q" });
    expect(out).toEqual({ text: "error TIMEOUT. hint: the search backend did not answer within 15 s", failed: true });
  });

  it("a network failure and a body over the cap are UNREACHABLE", async () => {
    const down = await setup({ reply: () => Promise.reject(new Error("ECONNREFUSED 10.0.0.1")) });
    const text = (await down.verbs.runOutcome("search", { query: "q" })).text;
    expect(text).toMatch(/^error UNREACHABLE\. hint: /);
    expect(text).not.toContain("10.0.0.1");
    const big = await setup({ reply: () => exaSse(exaBlock(1, "y".repeat(5000))), maxBytes: 1000 });
    expect((await big.verbs.runOutcome("search", { query: "q" })).text).toContain("error UNREACHABLE");
  });

  it("backend off, or a backend without its setting, is NEED_SETUP with a fixed hint and no request", async () => {
    const off = await setup({ config: { "search.backend": "off" } });
    expect(await off.verbs.runOutcome("search", { query: "q" })).toEqual({ text: "error NEED_SETUP. hint: tabhand config set search.backend exa|searxng|brave", failed: true });
    expect(off.calls).toHaveLength(0);
    const sx = await setup({ config: { "search.backend": "searxng" } });
    expect((await sx.verbs.runOutcome("search", { query: "q" })).text).toContain("tabhand config set search.searxng_url");
    const br = await setup({ config: { "search.backend": "brave" } });
    expect((await br.verbs.runOutcome("search", { query: "q" })).text).toContain("tabhand config set search.brave_key");
    expect(sx.calls.length + br.calls.length).toBe(0);
  });
});

describe("search: searxng and brave", () => {
  it("searxng: GET <base>/search?q=&format=json on the configured local url, results[] title url content", async () => {
    const body = { results: [{ title: "One", url: "https://one.test/", content: "first <b>snippet</b>" }, { title: "Two", url: "https://two.test/", content: "second" }, { title: "Bad", url: "ftp://x", content: "z" }] };
    const { verbs, calls } = await setup({ reply: () => new Response(JSON.stringify(body), { status: 200 }), config: { "search.backend": "searxng", "search.searxng_url": "http://127.0.0.1:8080/sx/" } });
    const out = await verbs.run("search", { query: "a b&c" });
    expect(calls[0]!.url).toBe("http://127.0.0.1:8080/sx/search?q=a+b%26c&format=json");
    expect(out).toContain("1. One | https://one.test/\n   first snippet");
    expect(out).toContain("2. Two | https://two.test/");
    expect(out).not.toContain("Bad");
  });

  it("brave: sends the key as X-Subscription-Token, count=limit, reads web.results[]", async () => {
    const body = { web: { results: [{ title: "<strong>Hit</strong> one", url: "https://hit.test/1", description: "about <strong>hit</strong>" }] } };
    const { verbs, calls } = await setup({ reply: () => new Response(JSON.stringify(body), { status: 200 }), config: { "search.backend": "brave", "search.brave_key": "KEY-1" } });
    const out = await verbs.run("search", { query: "hit", limit: 3 });
    const u = new URL(calls[0]!.url);
    expect(u.origin + u.pathname).toBe("https://api.search.brave.com/res/v1/web/search");
    expect(u.searchParams.get("count")).toBe("3");
    expect((calls[0]!.init.headers as Record<string, string>)["x-subscription-token"]).toBe("KEY-1");
    expect(out).toContain("1. Hit one | https://hit.test/1\n   about hit");
  });

  it("no results from searxng is `no results`; bad json is UNREACHABLE", async () => {
    const empty = await setup({ reply: () => new Response('{"results":[]}', { status: 200 }), config: { "search.backend": "searxng", "search.searxng_url": "http://127.0.0.1:8080" } });
    expect(await empty.verbs.run("search", { query: "q" })).toContain("no results");
    const bad = await setup({ reply: () => new Response("<html>", { status: 200 }), config: { "search.backend": "searxng", "search.searxng_url": "http://127.0.0.1:8080" } });
    expect((await bad.verbs.runOutcome("search", { query: "q" })).text).toContain("error UNREACHABLE");
  });

  it("an unknown backend value in the db is NEED_SETUP, never a request", async () => {
    const search = createSearch({ setting: (k) => (k === "search.backend" ? "bing" : undefined), fetch: (() => Promise.reject(new Error("no network in tests"))) as unknown as typeof fetch });
    const r = await search("q");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("NEED_SETUP");
  });
});

describe("search history", () => {
  it("writes one row per search with verb search, profile web, empty url and no query text", async () => {
    const { verbs, store } = await setup();
    await verbs.run("search", { query: "my private question about taxes" });
    const rows = store.history();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ verb: "search", profile: "web", url: "", ok: true, error: "" });
    expect(JSON.stringify(rows)).not.toContain("taxes");
    expect(JSON.stringify(rows)).not.toContain("private");
  });

  it("a failed search records the code", async () => {
    const { verbs, store } = await setup({ config: { "search.backend": "off" } });
    await verbs.run("search", { query: "q" });
    expect(store.history()[0]).toMatchObject({ verb: "search", ok: false, error: "NEED_SETUP" });
  });
});

describe("config verb", () => {
  it("list shows defaults, get reads one key, set validates and stores", async () => {
    const { verbs, store } = await setup();
    expect(await verbs.run("config", { action: "list" })).toBe("search.backend = exa (default)\nsearch.searxng_url = (unset)\nsearch.tab_engine = google (default)\nsearch.brave_key = (unset)\nfetch.escalate = routed (default)");
    expect(await verbs.run("config", { action: "set", key: "search.backend", value: "Brave" })).toBe("search.backend = brave");
    expect(await verbs.run("config", { action: "get", key: "search.backend" })).toBe("search.backend = brave");
    expect(store.getSetting("search.backend")).toBe("brave");
    expect(await verbs.run("config", { action: "set", key: "search.searxng_url", value: "http://127.0.0.1:8080/" })).toBe("search.searxng_url = http://127.0.0.1:8080");
  });

  it("masks the brave key in set, get and list, but stores it whole", async () => {
    const { verbs, store } = await setup();
    const key = "BSA-abcdefghijklmnop1234";
    expect(await verbs.run("config", { action: "set", key: "search.brave_key", value: key })).toBe("search.brave_key = ****1234");
    expect(await verbs.run("config", { action: "get", key: "search.brave_key" })).toBe("search.brave_key = ****1234");
    expect(await verbs.run("config", { action: "list" })).not.toContain("abcdefgh");
    expect(store.getSetting("search.brave_key")).toBe(key);
    await verbs.run("config", { action: "set", key: "search.brave_key", value: "short" });
    expect(await verbs.run("config", { action: "get", key: "search.brave_key" })).toBe("search.brave_key = ****");
  });

  it("rejects an unknown key, a bad value and a missing value; an empty value clears the key", async () => {
    const { verbs, store } = await setup();
    await expect(verbs.run("config", { action: "get", key: "default_profile" })).rejects.toThrow(/search\.backend/);
    await expect(verbs.run("config", { action: "set", key: "search.backend", value: "bing" })).rejects.toThrow(/exa\|searxng\|brave\|off/);
    await expect(verbs.run("config", { action: "set", key: "search.searxng_url", value: "ftp://x" })).rejects.toThrow(/http\(s\) url/);
    await expect(verbs.run("config", { action: "set", key: "search.backend" })).rejects.toBeInstanceOf(UsageError);
    await verbs.run("config", { action: "set", key: "search.backend", value: "off" });
    await verbs.run("config", { action: "set", key: "search.backend", value: "" });
    expect(store.getSetting("search.backend")).toBeUndefined();
  });

  it("a set value is what the next search uses", async () => {
    const { verbs, calls } = await setup({ reply: () => new Response('{"results":[{"title":"T","url":"https://t.test/","content":"c"}]}', { status: 200 }) });
    await verbs.run("config", { action: "set", key: "search.backend", value: "searxng" });
    await verbs.run("config", { action: "set", key: "search.searxng_url", value: "http://localhost:9999" });
    await verbs.run("search", { query: "q" });
    expect(calls[0]!.url).toBe("http://localhost:9999/search?q=q&format=json");
  });
});
