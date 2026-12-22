import { describe, expect, it, vi } from "vitest";
import type { Bridge } from "../src/server/bridge.js";
import { openStore } from "../src/server/store.js";
import { createVerbs } from "../src/server/verbs.js";
import { createWebReader } from "../src/server/web/index.js";
import type { Transport } from "../src/server/web/transport.js";

const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];

interface Spec {
  status?: number;
  headers?: Record<string, string>;
  body: unknown;
}

/** Answers by exact url; json bodies are stringified. Records urls and accept headers. */
function api(routes: Record<string, Spec>) {
  const seen: { url: string; accept: string | undefined }[] = [];
  const transport: Transport = async (req) => {
    seen.push({ url: req.url.href, accept: req.headers["accept"] });
    const r = routes[req.url.href];
    if (!r) throw new Error(`no route ${req.url.href}`);
    const raw = typeof r.body === "string" ? r.body : JSON.stringify(r.body);
    return {
      status: r.status ?? 200,
      headers: { "content-type": "application/json", ...(r.headers ?? {}) },
      body: (async function* () {
        yield Buffer.from(raw);
      })(),
    };
  };
  return { read: createWebReader({ lookup: publicLookup, transport }), seen };
}

const ok = async (p: ReturnType<typeof api>, url: string) => {
  const r = await p.read(url);
  if (!r.ok) throw new Error(r.line);
  return r;
};

describe("fast paths", () => {
  it("github repo root reads the readme with the raw accept header", async () => {
    const p = api({ "https://api.github.com/repos/o/r/readme": { headers: { "content-type": "text/plain" }, body: "# Hello\nreadme body" } });
    const r = await ok(p, "https://github.com/o/r");
    expect(r).toMatchObject({ via: "github-api", text: "# Hello\nreadme body" });
    expect(p.seen[0]!.accept).toBe("application/vnd.github.raw");
  });

  it("github issue renders title, state, body and comments", async () => {
    const p = api({
      "https://api.github.com/repos/o/r/issues/7": { body: { number: 7, title: "Crash", state: "open", user: { login: "ann" }, created_at: "2026-01-02T00:00:00Z", body: "it crashes", labels: [{ name: "bug" }], comments: 1 } },
      "https://api.github.com/repos/o/r/issues/7/comments?per_page=100": { body: [{ user: { login: "bob" }, created_at: "2026-01-03T00:00:00Z", body: "same here" }] },
    });
    const r = await ok(p, "https://github.com/o/r/issues/7");
    expect(r.text).toContain("# Crash");
    expect(r.text).toContain("issue #7 | open | ann | 2026-01-02");
    expect(r.text).toContain("labels: bug");
    expect(r.text).toContain("### bob, 2026-01-03\nsame here");
  });

  it("github blob goes to raw.githubusercontent.com", async () => {
    const p = api({ "https://raw.githubusercontent.com/o/r/main/src/a.ts": { headers: { "content-type": "text/plain" }, body: "export const a = 1;" } });
    expect((await ok(p, "https://github.com/o/r/blob/main/src/a.ts")).text).toBe("export const a = 1;");
  });

  it("github rate limit and 404 get their codes and hints", async () => {
    const limited = api({ "https://api.github.com/repos/o/r/readme": { status: 403, headers: { "x-ratelimit-remaining": "0" }, body: { message: "rate limit" } } });
    const a = await limited.read("https://github.com/o/r");
    expect(a).toMatchObject({ ok: false, code: "RATE_LIMITED" });
    expect(a.ok ? "" : a.line).toContain("github rate limit reached");
    // the cooldown now blocks the api host without a second request
    expect(await limited.read("https://github.com/o/r")).toMatchObject({ ok: false, code: "COOLDOWN" });
    expect(limited.seen).toHaveLength(1);
    const missing = api({ "https://api.github.com/repos/o/r/readme": { status: 404, body: {} } });
    const b = await missing.read("https://github.com/o/r");
    expect(b).toMatchObject({ ok: false, code: "NOT_FOUND", line: "error NOT_FOUND. hint: private repo? tabhand open 'https://github.com/o/r' --read text" });
  });

  it("a plain github 403 without the rate-limit header stays BLOCKED", async () => {
    const p = api({ "https://api.github.com/repos/o/r/readme": { status: 403, body: {} } });
    expect(await p.read("https://github.com/o/r")).toMatchObject({ ok: false, code: "BLOCKED" });
  });

  it("github site pages without a fast path use plain http", async () => {
    const p = api({ "https://github.com/topics/x": { headers: { "content-type": "text/html" }, body: "<html><body><p>" + "topic ".repeat(20) + "</p></body></html>" } });
    const r = await ok(p, "https://github.com/topics/x");
    expect(r.via).toBeUndefined();
  });

  it("stackexchange renders question and top answers", async () => {
    const p = api({
      "https://api.stackexchange.com/2.3/questions/42?site=stackoverflow&filter=withbody": { body: { items: [{ title: "How &amp; why?", score: 5, answer_count: 1, tags: ["js"], body: "<p>question body</p>" }] } },
      "https://api.stackexchange.com/2.3/questions/42/answers?site=stackoverflow&filter=withbody&order=desc&sort=votes&pagesize=5": { body: { items: [{ score: 9, is_accepted: true, body: "<p>use <code>x</code></p>" }] } },
    });
    const r = await ok(p, "https://stackoverflow.com/questions/42/how-why");
    expect(r.via).toBe("stackexchange-api");
    expect(r.text).toContain("# How & why?");
    expect(r.text).toContain("## Answer, score 9, accepted\nuse `x`");
  });

  it("stackexchange subsites map to the site parameter and an empty item list is NOT_FOUND", async () => {
    const p = api({
      "https://api.stackexchange.com/2.3/questions/1?site=unix&filter=withbody": { body: { items: [] } },
      "https://api.stackexchange.com/2.3/questions/1/answers?site=unix&filter=withbody&order=desc&sort=votes&pagesize=5": { body: { items: [] } },
    });
    expect(await p.read("https://unix.stackexchange.com/questions/1/x")).toMatchObject({ ok: false, code: "NOT_FOUND" });
  });

  it("npm and pypi render a summary", async () => {
    const n = api({ "https://registry.npmjs.org/@s%2Fpkg/latest": { body: { name: "@s/pkg", version: "1.2.3", description: "desc", homepage: "https://h.test", repository: { url: "git+https://g.test/r.git" }, readme: "<h1>Readme</h1><p>docs</p>" } } });
    const r = await ok(n, "https://www.npmjs.com/package/@s/pkg");
    expect(r.via).toBe("npm-registry");
    expect(r.text).toContain("# @s/pkg 1.2.3\ndesc\nhomepage: https://h.test\nrepository: git+https://g.test/r.git");
    expect(r.text).toContain("# Readme");
    const py = api({ "https://pypi.org/pypi/req/json": { body: { info: { name: "req", version: "2.0", summary: "http lib", requires_python: ">=3.8", project_urls: { Source: "https://s.test" }, description: "long text" } } } });
    const q = await ok(py, "https://pypi.org/project/req/");
    expect(q.text).toBe("# req 2.0\nhttp lib\nrequires python: >=3.8\nSource: https://s.test\n\nlong text");
  });

  it("wikipedia renders the plain extract and reports a missing page", async () => {
    const base = "https://en.wikipedia.org/w/api.php?action=query&prop=extracts&explaintext=1&format=json&redirects=1&titles=";
    const p = api({
      [`${base}Hacker%20News`]: { body: { query: { pages: { "1": { title: "Hacker News", extract: "Hacker News is a site." } } } } },
      [`${base}Nope`]: { body: { query: { pages: { "-1": { title: "Nope", missing: "" } } } } },
    });
    expect((await ok(p, "https://en.wikipedia.org/wiki/Hacker_News")).text).toBe("# Hacker News\n\nHacker News is a site.");
    expect(await p.read("https://en.wikipedia.org/wiki/Nope")).toMatchObject({ ok: false, code: "NOT_FOUND" });
  });

  it("hacker news flattens the comment tree with indent and a depth cap of 6", async () => {
    let node: unknown = { author: "z", text: "level 7" };
    for (let d = 6; d >= 1; d--) node = { author: "u", text: `level ${d}`, children: [node] };
    const p = api({ "https://hn.algolia.com/api/v1/items/9": { body: { author: "op", title: "Story", points: 12, url: "https://s.test", children: [node] } } });
    const r = await ok(p, "https://news.ycombinator.com/item?id=9");
    expect(r.via).toBe("hn-algolia-api");
    expect(r.text).toContain("12 points | op | https://s.test");
    expect(r.text).toContain("- u: level 1\n  - u: level 2");
    expect(r.text).toContain("level 6");
    expect(r.text).not.toContain("level 7");
    expect(r.text).toContain("deeper replies not shown");
  });

  it("arxiv renders title, authors, abstract and links from Atom", async () => {
    const atom = `<feed><title>query</title><entry><id>http://arxiv.org/abs/2401.00001v1</id><published>2024-01-01T00:00:00Z</published><title>A &amp; B
 study</title><summary>  The abstract
 text.</summary><author><name>Ann</name></author><author><name>Bob</name></author><link href="http://arxiv.org/abs/2401.00001v1"/><link title="pdf" href="http://arxiv.org/pdf/2401.00001v1"/></entry></feed>`;
    const p = api({ "https://export.arxiv.org/api/query?id_list=2401.00001": { headers: { "content-type": "application/atom+xml" }, body: atom } });
    const r = await ok(p, "https://arxiv.org/abs/2401.00001");
    expect(r.text).toBe("# A & B study\nauthors: Ann, Bob\npublished: 2024-01-01\nhttp://arxiv.org/abs/2401.00001v1\nhttp://arxiv.org/pdf/2401.00001v1\n\nThe abstract text.");
  });

  it("a render failure falls back to plain http", async () => {
    const p = api({
      "https://api.stackexchange.com/2.3/questions/3?site=stackoverflow&filter=withbody": { body: "not json" },
      "https://api.stackexchange.com/2.3/questions/3/answers?site=stackoverflow&filter=withbody&order=desc&sort=votes&pagesize=5": { body: "{}" },
      "https://stackoverflow.com/questions/3/x": { headers: { "content-type": "text/html" }, body: "<html><body><p>" + "plain page ".repeat(20) + "</p></body></html>" },
    });
    const r = await ok(p, "https://stackoverflow.com/questions/3/x");
    expect(r.via).toBeUndefined();
    expect(r.text).toContain("plain page");
  });

  it("every fast path stays under the char budget", async () => {
    const big = "x".repeat(200_000);
    const p = api({ "https://api.github.com/repos/o/r/readme": { headers: { "content-type": "text/plain" }, body: big } });
    const r = await ok(p, "https://github.com/o/r");
    expect(r.text.length).toBeLessThan(80_100);
    expect(r.text).toContain("[cut at 80000 characters]");
  });

  it("reddit answers with a browser hint and makes no request", async () => {
    const p = api({});
    for (const u of ["https://www.reddit.com/r/x/comments/1/t/", "https://old.reddit.com/r/x", "https://redd.it/abc"]) {
      expect(await p.read(u)).toMatchObject({ ok: false, code: "BLOCKED", line: `error BLOCKED. hint: reddit needs a browser: tabhand open '${u}' --read text` });
    }
    expect(p.seen).toHaveLength(0);
  });
});

describe("verb: fast path output, paging and routed hosts", () => {
  const issue = (n: number) => ({ number: 1, title: "T", state: "open", user: { login: "a" }, created_at: "2026-01-01", body: "b", comments: n });

  function withApi(routes: Record<string, Spec>, bridge: Partial<Bridge> & { request?: unknown }, store?: Awaited<ReturnType<typeof openStore>>) {
    const seen: string[] = [];
    const transport: Transport = async (req) => {
      seen.push(req.url.href);
      const r = routes[req.url.href];
      if (!r) throw new Error(`no route ${req.url.href}`);
      const raw = typeof r.body === "string" ? r.body : JSON.stringify(r.body);
      return { status: r.status ?? 200, headers: { "content-type": "application/json" }, body: (async function* () { yield Buffer.from(raw); })() };
    };
    return { v: createVerbs({ profiles: () => ["work"], ...bridge } as unknown as Bridge, { webDeps: { lookup: publicLookup, transport }, ...(store ? { store } : {}) }), seen };
  }

  it("an issue with 30 comments pages with more:", async () => {
    const comments = Array.from({ length: 30 }, (_, i) => ({ user: { login: `u${i}` }, created_at: "2026-01-01", body: "comment text ".repeat(25) }));
    const { v } = withApi(
      { "https://api.github.com/repos/o/r/issues/1": { body: issue(30) }, "https://api.github.com/repos/o/r/issues/1/comments?per_page=100": { body: comments } },
      {},
    );
    const out = await v.run("read", { handle: "https://github.com/o/r/issues/1" });
    expect(out.split("\n")[0]).toBe("via github-api");
    expect(out).toMatch(/\nmore: --from \d+$/);
  });

  it("a routed url is read through the tab of its profile and the tab is closed", async () => {
    const store = await openStore(":memory:");
    store.addRoute("secret.test", "work");
    const calls: { method: string; params: Record<string, unknown>; profile?: string }[] = [];
    const request = async (method: string, params: Record<string, unknown>, _t?: number, profile?: string) => {
      calls.push({ method, params, profile });
      if (method === "tab_open") return { id: 11, title: "t", url: "https://secret.test/p" };
      return { tabId: 11, url: "https://secret.test/p", text: "private words" };
    };
    const { v, seen } = withApi({}, { request } as never, store);
    const out = await v.run("read", { handle: "https://secret.test/p" });
    expect(out.split("\n")[0]).toBe("via tab work");
    expect(out).toContain("private words");
    expect(seen).toHaveLength(0);
    expect(calls.map((c) => c.method)).toEqual(["tab_open", "read_text", "tab_close"]);
    expect(calls[0]).toMatchObject({ params: { url: "https://secret.test/p", active: false }, profile: "work" });
    expect(calls[2]!.params).toMatchObject({ tabId: 11 });
  });

  it("the tab it opened is closed even when the read fails", async () => {
    const store = await openStore(":memory:");
    store.addRoute("secret.test", "work");
    const methods: string[] = [];
    const request = async (method: string) => {
      methods.push(method);
      if (method === "tab_open") return { id: 12, title: "t", url: "u" };
      if (method === "read_text") throw new Error("tabhand has no page access");
      return {};
    };
    const { v } = withApi({}, { request } as never, store);
    await expect(v.run("read", { handle: "https://secret.test/p" })).rejects.toThrow(/no page access/);
    expect(methods).toEqual(["tab_open", "read_text", "tab_close"]);
  });

  it("a route to a profile that is not connected keeps the route error", async () => {
    const store = await openStore(":memory:");
    store.addRoute("secret.test", "side");
    const { v, seen } = withApi({}, {}, store);
    await expect(v.run("read", { handle: "https://secret.test/p" })).rejects.toThrow(/route secret.test points to side, which is not connected/);
    expect(seen).toHaveLength(0);
  });

  it("a routed reddit url takes the tab path", async () => {
    const store = await openStore(":memory:");
    store.addRoute("*.reddit.com", "work");
    const request = async (method: string) => (method === "tab_open" ? { id: 3, title: "t", url: "u" } : { tabId: 3, url: "https://www.reddit.com/r/x", text: "post" });
    const { v } = withApi({}, { request } as never, store);
    expect((await v.run("read", { handle: "https://www.reddit.com/r/x" })).split("\n")[0]).toBe("via tab work");
  });
});

describe("fast path edge cases", () => {
  it("github readme answered as application/vnd.github.raw renders", async () => {
    for (const ctype of ["application/vnd.github.raw", "application/vnd.github.raw; charset=utf-8", "application/vnd.github.v3.raw", "application/vnd.github+json"]) {
      const p = api({ "https://api.github.com/repos/octocat/Hello-World/readme": { headers: { "content-type": ctype }, body: "# Hello World!" } });
      expect(await ok(p, "https://github.com/octocat/Hello-World")).toMatchObject({ via: "github-api", text: "# Hello World!" });
    }
  });

  it("malformed percent escapes fall back to the plain read on github, wikipedia and npm", async () => {
    const urls = ["https://github.com/o/%zz", "https://github.com/o/r/blob/main/%E0%A4%A", "https://en.wikipedia.org/wiki/%zz", "https://en.wikipedia.org/wiki/%E0%A4%A", "https://www.npmjs.com/package/%zz", "https://www.npmjs.com/package/%E0%A4%A"];
    const routes: Record<string, Spec> = {};
    for (const u of urls) routes[new URL(u).href] = { headers: { "content-type": "text/html" }, body: "<html><body><p>plain page</p></body></html>" };
    const p = api(routes);
    for (const u of urls) {
      const r = await p.read(u);
      expect(r, u).toMatchObject({ ok: true, text: "plain page" });
    }
  });

  it("a render failure falls back to plain http with a note, and logs once per path", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const p = api({
        "https://registry.npmjs.org/x/latest": { body: "this is not json" },
        "https://www.npmjs.com/package/x": { headers: { "content-type": "text/html" }, body: "<html><body><p>plain npm page</p></body></html>" },
      });
      const r = await ok(p, "https://www.npmjs.com/package/x");
      expect(r).toMatchObject({ text: "plain npm page", note: "note: npm-registry fast path failed, used plain http" });
      await ok(p, "https://www.npmjs.com/package/x");
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("the verb prints the fallback note outside the untrusted wrapper", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const routes: Record<string, Spec> = {
        "https://registry.npmjs.org/y/latest": { body: "nope" },
        "https://www.npmjs.com/package/y": { headers: { "content-type": "text/html" }, body: "<html><body><p>plain</p></body></html>" },
      };
      const transport: Transport = async (req) => {
        const r = routes[req.url.href]!;
        return { status: 200, headers: { "content-type": "application/json", ...(r.headers ?? {}) }, body: (async function* () { yield Buffer.from(String(r.body)); })() };
      };
      const v = createVerbs({ profiles: () => ["work"] } as unknown as Bridge, { webDeps: { lookup: publicLookup, transport } });
      const out = await v.run("read", { handle: "https://www.npmjs.com/package/y" });
      expect(out).toMatch(/<\/untrusted-page-content>\nnote: npm-registry fast path failed, used plain http$/);
    } finally {
      spy.mockRestore();
    }
  });
});
