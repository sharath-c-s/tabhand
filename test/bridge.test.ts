import { createHmac, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { base32Decode, base32Encode } from "../src/shared/base32.js";
import { loadOrCreateSecret, startBridge } from "../src/server/bridge.js";
import type { Bridge } from "../src/server/bridge.js";
import { registerTools } from "../src/server/tools.js";
import { createVerbs } from "../src/server/verbs.js";

const CODE = base32Encode(randomBytes(20));
const randCode = () => base32Encode(randomBytes(20));
const ORIGIN = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
const hmac = (code: string, msg: string) =>
  createHmac("sha256", base32Decode(code)).update(msg).digest("hex");

const bridges: Bridge[] = [];
const sockets: WebSocket[] = [];
afterEach(async () => {
  sockets.splice(0).forEach((s) => s.terminate());
  await Promise.all(bridges.splice(0).map((b) => b.close()));
  delete process.env["TABHAND_EXTENSION_IDS"];
});

async function start(opts: { timeoutMs?: number; handshakeTimeoutMs?: number; routeProbeTimeoutMs?: number; connectWaitMs?: number } = {}) {
  const b = await startBridge({ secret: CODE, port: 0, connectWaitMs: 0, ...opts });
  bridges.push(b);
  return b;
}

function open(port: number, origin: string | null = ORIGIN) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, origin ? { origin } : {});
  sockets.push(ws);
  return ws;
}

const next = (ws: WebSocket) =>
  new Promise<Record<string, unknown>>((res) => ws.once("message", (d) => res(JSON.parse(d.toString()))));
const closed = (ws: WebSocket) =>
  new Promise<{ code: number; reason: string }>((res) =>
    ws.once("close", (code, reason) => res({ code, reason: reason.toString() })),
  );
const opened = (ws: WebSocket) =>
  new Promise<void>((res, rej) => {
    ws.once("open", () => res());
    ws.once("error", rej);
  });

/** Extension side of the handshake; like the real client it sends no auth after a bad serverProof. */
async function handshake(ws: WebSocket, clientCode = CODE, who: { instanceId?: string; label?: string } = {}) {
  await opened(ws);
  const clientNonce = randomBytes(16).toString("hex");
  const ch = next(ws);
  ws.send(JSON.stringify({ type: "hello", clientNonce, ...who }));
  const c = await ch;
  const serverOk = c["serverProof"] === hmac(clientCode, "server:" + clientNonce);
  if (!serverOk) return { serverOk, reply: Promise.resolve({}) };
  const reply = next(ws);
  ws.send(JSON.stringify({ type: "auth", clientProof: hmac(clientCode, "client:" + c["serverNonce"]) }));
  return { serverOk, reply };
}

describe("bridge", () => {
  it("rejects non-extension and missing origins", async () => {
    const b = await start();
    for (const origin of ["https://evil.example", null]) {
      await expect(opened(open(b.port, origin))).rejects.toThrow(/401|Unexpected server response/);
    }
  });

  it("enforces TABHAND_EXTENSION_IDS", async () => {
    process.env["TABHAND_EXTENSION_IDS"] = "someotherid";
    const b = await start();
    await expect(opened(open(b.port))).rejects.toThrow();
    process.env["TABHAND_EXTENSION_IDS"] = "someotherid, abcdefghijklmnopabcdefghijklmnop";
    await opened(open(b.port));
  });

  it("accepts a Firefox moz-extension origin, and TABHAND_EXTENSION_IDS applies to it too", async () => {
    const moz = "moz-extension://0f1e2d3c-aaaa-bbbb-cccc-1234567890ab";
    const b = await start();
    await opened(open(b.port, moz));
    process.env["TABHAND_EXTENSION_IDS"] = "someotherid";
    await expect(opened(open(b.port, moz))).rejects.toThrow();
    process.env["TABHAND_EXTENSION_IDS"] = "0f1e2d3c-aaaa-bbbb-cccc-1234567890ab";
    await opened(open(b.port, moz));
  });

  it("completes mutual handshake and reports connected", async () => {
    const b = await start();
    const { serverOk, reply } = await handshake(open(b.port));
    expect(serverOk).toBe(true);
    expect(await reply).toEqual({ type: "ready" });
    expect(b.connected).toBe(true);
  });

  it("closes with 4401 when a deliberately wrong clientProof is sent", async () => {
    const b = await start();
    const ws = open(b.port);
    const done = closed(ws);
    await opened(ws);
    const clientNonce = randomBytes(16).toString("hex");
    const ch = next(ws);
    ws.send(JSON.stringify({ type: "hello", clientNonce }));
    const c = await ch;
    ws.send(JSON.stringify({ type: "auth", clientProof: hmac(randCode(), "client:" + c["serverNonce"]) }));
    const { code, reason } = await done;
    expect(code).toBe(4401);
    expect(reason).toContain("pairing");
    expect(b.connected).toBe(false);
  });

  it("lets the client detect a server with the wrong secret", async () => {
    const b = await start();
    const { serverOk } = await handshake(open(b.port), base32Encode(randomBytes(20)));
    expect(serverOk).toBe(false);
  });

  it("closes an unauthenticated connection after the handshake timeout", async () => {
    const b = await start({ handshakeTimeoutMs: 100 });
    const ws = open(b.port);
    await opened(ws);
    const { code, reason } = await closed(ws);
    expect(code).toBe(4408);
    expect(reason).toBe("pairing handshake timed out");
  });

  it("closes a pre-auth frame larger than 1 KiB", async () => {
    const b = await start();
    const ws = open(b.port);
    await opened(ws);
    const done = closed(ws);
    ws.send(JSON.stringify({ type: "hello", clientNonce: "x".repeat(2000) }));
    expect((await done).code).toBe(4401);
  });

  it("rejects a hello whose clientNonce is too short", async () => {
    const b = await start();
    const ws = open(b.port);
    await opened(ws);
    const done = closed(ws);
    ws.send(JSON.stringify({ type: "hello", clientNonce: "short" }));
    expect((await done).code).toBe(4401);
  });

  it("correlates concurrent requests by id", async () => {
    const b = await start();
    const ws = open(b.port);
    await (await handshake(ws)).reply;
    const seen: { id: number; method: string }[] = [];
    ws.on("message", (d) => {
      const m = JSON.parse(d.toString());
      if (m.method) seen.push(m);
      if (seen.length === 2) {
        // answer out of order
        ws.send(JSON.stringify({ id: seen[1]!.id, result: "second" }));
        ws.send(JSON.stringify({ id: seen[0]!.id, error: { message: "boom" } }));
      }
    });
    const p1 = b.request("tabs_list", {});
    const p2 = b.request("navigate", { tabId: 1, url: "https://a.test" });
    await expect(p2).resolves.toBe("second");
    await expect(p1).rejects.toThrow("boom");
  });

  it("times out requests naming the method", async () => {
    const b = await start({ timeoutMs: 100 });
    const ws = open(b.port);
    await (await handshake(ws)).reply;
    await expect(b.request("tabs_list", {})).rejects.toThrow(/timed out.*tabs_list/);
  });

  it("replaces the old connection with the same instanceId", async () => {
    const b = await start();
    const first = open(b.port);
    await (await handshake(first, CODE, { instanceId: "same-instance-1", label: "A" })).reply;
    const firstClosed = closed(first);
    await (await handshake(open(b.port), CODE, { instanceId: "same-instance-1", label: "A" })).reply;
    const { code, reason } = await firstClosed;
    expect(code).toBe(4409);
    expect(reason).toBe("replaced by another browser");
    expect(b.connected).toBe(true);
  });

  it("rejects pending requests of a replaced connection, not of the new one", async () => {
    const b = await start();
    const first = open(b.port);
    await (await handshake(first, CODE, { instanceId: "same-instance-1" })).reply;
    const stale = b.request("tabs_list", {});
    const staleResult = expect(stale).rejects.toThrow(/replaced/);
    await (await handshake(open(b.port), CODE, { instanceId: "same-instance-1" })).reply;
    await staleResult;
    const fresh = b.request("tabs_list", {});
    expect(b.connected).toBe(true);
    await b.close();
    await expect(fresh).rejects.toThrow("bridge closed");
  });

  it("rejects pending requests when their socket closes", async () => {
    const b = await start();
    const ws = open(b.port);
    await (await handshake(ws)).reply;
    const p = b.request("tabs_list", {});
    ws.close();
    await expect(p).rejects.toThrow("extension connection closed");
  });

  it("rejects a secret that does not decode to 20 bytes", async () => {
    await expect(startBridge({ secret: "", port: 0 })).rejects.toThrow(/20 bytes/);
    await expect(startBridge({ secret: "AAAA", port: 0 })).rejects.toThrow(/20 bytes/);
  });

  it("fails clearly when the port is in use", async () => {
    const b = await start();
    await expect(startBridge({ secret: CODE, port: b.port })).rejects.toThrow(
      new RegExp(`port in use.*${b.port}`),
    );
  });
});

/** Fake extension: authenticates as a profile and answers requests from `answer`. */
async function profile(b: Bridge, label: string, instanceId: string, answer: (m: { method: string; params: unknown }) => unknown) {
  const ws = open(b.port);
  await (await handshake(ws, CODE, { instanceId, label })).reply;
  const seen: { method: string; params: unknown }[] = [];
  ws.on("message", (d) => {
    const m = JSON.parse(d.toString());
    if (!m.method) return;
    seen.push(m);
    ws.send(JSON.stringify({ id: m.id, result: answer(m) }));
  });
  return { ws, seen };
}

describe("multi-profile hub", () => {
  it("keeps two instanceIds connected and lists them", async () => {
    const b = await start();
    const a = await profile(b, "personal", "aaaa1111-a", () => []);
    await profile(b, "Work", "bbbb2222-b", () => []);
    let aClosed = false;
    a.ws.on("close", () => (aClosed = true));
    await new Promise((r) => setTimeout(r, 50));
    expect(aClosed).toBe(false);
    expect(b.profiles().sort()).toEqual(["Work", "personal"]);
  });

  it("still authenticates a legacy hello without instanceId or label", async () => {
    const b = await start();
    await (await handshake(open(b.port))).reply;
    await (await handshake(open(b.port))).reply;
    expect(b.profiles()).toHaveLength(2);
    expect(b.profiles()[0]).toMatch(/^[0-9a-f]{8}$/);
  });

  it("routes by label case-insensitively, then by exact short id", async () => {
    const b = await start();
    const a = await profile(b, "personal", "aaaa1111-a", () => "a");
    const h = await profile(b, "Work", "bbbb2222-b", () => "h");
    await expect(b.request("tab_open", { url: "https://x.test" }, undefined, "work")).resolves.toBe("h");
    await expect(b.request("tab_open", { url: "https://x.test" }, undefined, "aaaa1111")).resolves.toBe("a");
    expect(h.seen).toHaveLength(1);
    expect(a.seen).toHaveLength(1);
    await expect(b.request("tab_open", { url: "https://x.test" }, undefined, "aaaa")).rejects.toThrow(/no connected profile "aaaa"/);
  });

  it("returns NOT_CONNECTED for a named profile when nothing is connected", async () => {
    const b = await start();
    await expect(b.request("tabs_list", {}, undefined, "Work")).rejects.toThrow(/extension not connected/);
  });

  it("waits for a connection that appears within connectWaitMs instead of failing", async () => {
    const b = await start({ connectWaitMs: 2000 });
    const pending = b.request("tabs_list", {});
    await new Promise((r) => setTimeout(r, 100));
    await profile(b, "late", "dddd4444-d", () => ["ok"]);
    await expect(pending).resolves.toEqual(["ok"]);
  });

  it("waits for a named profile only while no profile is connected", async () => {
    const b = await start({ connectWaitMs: 2000 });
    const named = b.request("tabs_list", {}, undefined, "later");
    await new Promise((r) => setTimeout(r, 100));
    await profile(b, "later", "eeee5555-e", () => ["named"]);
    await expect(named).resolves.toEqual(["named"]);
    const t0 = Date.now();
    await expect(b.request("tabs_list", {}, undefined, "absent")).rejects.toThrow(/no connected profile "absent"; connected: later/);
    expect(Date.now() - t0).toBeLessThan(500);
  });

  it("fails with NOT_CONNECTED once connectWaitMs passes", async () => {
    const b = await start({ connectWaitMs: 100 });
    const t0 = Date.now();
    await expect(b.request("tabs_list", {})).rejects.toThrow(/extension not connected/);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(90);
  });

  it("renames an extension labelled Safari to safari-ext", async () => {
    const b = await start();
    const x = await profile(b, "Safari", "aaaa1111-a", () => "ext");
    expect(b.profiles()).toEqual(["safari-ext"]);
    expect(await b.request("tabs_list", {}, undefined, "safari-ext")).toBe("ext");
    expect(x.seen).toHaveLength(1);
  });

  it("lists connected labels for an unknown profile and errors on an ambiguous one", async () => {
    const b = await start();
    await profile(b, "personal", "aaaa1111-a", () => []);
    await profile(b, "Work", "bbbb2222-b", () => []);
    await expect(b.request("tabs_list", {}, undefined, "side")).rejects.toThrow(
      'no connected profile "side"; connected: personal, Work',
    );
    await profile(b, "work", "cccc3333-c", () => []);
    await expect(b.request("tabs_list", {}, undefined, "Work")).rejects.toThrow(/ambiguous/);
  });

  it("merges tabs_list across profiles and tags each tab", async () => {
    const b = await start();
    await profile(b, "personal", "aaaa1111-a", () => [{ id: 1, url: "https://a.test" }]);
    await profile(b, "Work", "bbbb2222-b", () => [{ id: 2, url: "https://b.test" }]);
    const tabs = (await b.request("tabs_list", {})) as { id: number; profile: string }[];
    expect(tabs.map((t) => [t.id, t.profile]).sort()).toEqual([[1, "personal"], [2, "Work"]]);
  });

  it("reports a failing profile in tabs_list instead of hiding it, and logs it", async () => {
    const logs: string[] = [];
    const b = await startBridge({ secret: CODE, port: 0, log: (m) => logs.push(m) });
    bridges.push(b);
    await profile(b, "personal", "aaaa1111-a", () => [{ id: 1 }]);
    const bad = open(b.port);
    await (await handshake(bad, CODE, { instanceId: "bbbb2222-b", label: "Work" })).reply;
    bad.on("message", (d) => {
      const m = JSON.parse(d.toString());
      if (m.method) bad.send(JSON.stringify({ id: m.id, error: { message: "no page access" } }));
    });
    const r = (await b.request("tabs_list", {})) as { tabs: { id: number; profile: string }[]; errors: { profile: string; error: string }[] };
    expect(r.tabs).toEqual([{ id: 1, profile: "personal" }]);
    expect(r.errors).toEqual([{ profile: "Work", error: "no page access" }]);
    expect(logs.some((l) => l.includes("tabs_list failed on profile Work: no page access"))).toBe(true);
  });

  it("throws when every profile fails tabs_list", async () => {
    const b = await start({ timeoutMs: 100 });
    for (const [label, id] of [["a", "aaaa1111-a"], ["b", "bbbb2222-b"]] as const) {
      const ws = open(b.port);
      await (await handshake(ws, CODE, { instanceId: id, label })).reply;
    }
    await expect(b.request("tabs_list", {})).rejects.toThrow(/timed out/);
  });

  it("routes a tabId by asking each profile what it lists, every time", async () => {
    const b = await start();
    let workTabs: { id: number }[] = [{ id: 2 }];
    const a = await profile(b, "personal", "aaaa1111-a", (m) => (m.method === "tabs_list" ? [{ id: 1 }] : "a"));
    const h = await profile(b, "Work", "bbbb2222-b", (m) => (m.method === "tabs_list" ? workTabs : "h"));
    await expect(b.request("read_text", { tabId: 2 })).resolves.toBe("h");
    await expect(b.request("read_text", { tabId: 1 })).resolves.toBe("a");
    expect(a.seen.map((m) => m.method)).toEqual(["tabs_list", "tabs_list", "read_text"]);
    expect(h.seen.map((m) => m.method)).toEqual(["tabs_list", "read_text", "tabs_list"]);
    // a tab that moved or closed is never routed from stale state
    workTabs = [];
    await expect(b.request("read_text", { tabId: 2 })).rejects.toThrow(/tab 2 not found in any profile/);
  });

  it("routes past a hung profile within the probe timeout, not the method timeout", async () => {
    const b = await start({ timeoutMs: 10_000, routeProbeTimeoutMs: 150 });
    const hung = open(b.port);
    await (await handshake(hung, CODE, { instanceId: "aaaa1111-a", label: "hung" })).reply;
    await profile(b, "Work", "bbbb2222-b", (m) => (m.method === "tabs_list" ? [{ id: 3 }] : "h"));
    const t0 = Date.now();
    await expect(b.request("read_text", { tabId: 3 })).resolves.toBe("h");
    expect(Date.now() - t0).toBeLessThan(2_000);
  });

  it("asks for profile when a tab is owned by two profiles, and names the connected ones when none", async () => {
    const b = await start();
    await profile(b, "personal", "aaaa1111-a", () => [{ id: 5 }]);
    await profile(b, "Work", "bbbb2222-b", () => [{ id: 5 }]);
    await expect(b.request("read_text", { tabId: 5 })).rejects.toThrow(/exists in several profiles.*pass profile/);
    await expect(b.request("read_text", { tabId: 99 })).rejects.toThrow(
      "tab 99 not found in any profile (connected: personal, Work)",
    );
  });

  it("refuses tab_open without profile when several are connected", async () => {
    const b = await start();
    await profile(b, "personal", "aaaa1111-a", () => []);
    await profile(b, "Work", "bbbb2222-b", () => []);
    await expect(b.request("tab_open", { url: "https://x.test" })).rejects.toThrow(
      "several profiles are connected (personal, Work); pass profile",
    );
  });

  it("sends extension_reload to every profile and reports per-profile errors", async () => {
    const b = await start();
    const a = await profile(b, "personal", "aaaa1111-a", () => ({ reloading: true }));
    const bad = open(b.port);
    await (await handshake(bad, CODE, { instanceId: "bbbb2222-b", label: "Work" })).reply;
    bad.on("message", (d) => {
      const m = JSON.parse(d.toString());
      if (m.method) bad.send(JSON.stringify({ id: m.id, error: { message: "boom" } }));
    });
    const r = await b.request("extension_reload", {});
    expect(a.seen).toHaveLength(1);
    expect(r).toEqual([{ profile: "personal", result: { reloading: true } }, { profile: "Work", error: "boom" }]);
  });

  it("settles a request only from the socket it was sent on", async () => {
    const b = await start({ timeoutMs: 300 });
    const first = open(b.port);
    await (await handshake(first, CODE, { instanceId: "aaaa1111-a", label: "A" })).reply;
    const req = new Promise<{ id: number }>((res) => first.once("message", (d) => res(JSON.parse(d.toString()))));
    const p = b.request("tab_open", { url: "https://x.test" }, undefined, "A");
    const { id } = await req;
    const other = open(b.port);
    await (await handshake(other, CODE, { instanceId: "bbbb2222-b", label: "B" })).reply;
    other.send(JSON.stringify({ id, result: "spoofed" }));
    await expect(p).rejects.toThrow(/timed out/);
  });

  it("drops a closed profile from routing and logs connect and close", async () => {
    const logs: string[] = [];
    const b = await startBridge({ secret: CODE, port: 0, log: (m) => logs.push(m) });
    bridges.push(b);
    const a = await profile(b, "personal", "aaaa1111-a", () => []);
    await profile(b, "Work", "bbbb2222-b", () => "h");
    const gone = closed(a.ws);
    a.ws.close();
    await gone;
    await new Promise((r) => setTimeout(r, 50));
    expect(b.profiles()).toEqual(["Work"]);
    await expect(b.request("tab_open", { url: "https://x.test" })).resolves.toBe("h");
    expect(logs).toContain("profile connected: personal (aaaa1111)");
    expect(logs).toContain("profile closed: personal (aaaa1111)");
    expect(logs.join("\n")).not.toContain(CODE);
  });
});

describe("mcp tools", () => {
  async function client(b: Bridge) {
    const server = new McpServer({ name: "t", version: "0" });
    registerTools(server, createVerbs(b));
    const c = new Client({ name: "c", version: "0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), c.connect(ct)]);
    return c;
  }

  it("lists exactly the six tools: search is in, admin is not", async () => {
    const c = await client(await start());
    const names = (await c.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(["act", "open", "read", "search", "shot", "tabs"]);
    expect(names).not.toContain("admin");
  });

  it("returns 'extension not connected' when no extension is connected", async () => {
    const c = await client(await start());
    const r = await c.callTool({ name: "tabs", arguments: {} });
    expect(r.isError).toBe(true);
    const text = (r.content as { text: string }[])[0]!.text;
    expect(text).toContain("extension not connected: open the tabhand popup");
    expect(text).toContain("`tabhand pair-code`");
  });
});

describe("secret", () => {
  it("creates a 0600 file in a 0700 dir and reuses it", () => {
    const dir = join(mkdtempSync(join(tmpdir(), "tabhand-")), "cfg");
    const code = loadOrCreateSecret(dir);
    expect(code).toMatch(/^[A-Z2-7]{32}$/);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, "secret")).mode & 0o777).toBe(0o600);
    expect(loadOrCreateSecret(dir)).toBe(code);
  });

  it("throws on an empty or corrupt secret file", () => {
    const dir = join(mkdtempSync(join(tmpdir(), "tabhand-")), "cfg");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "secret");
    for (const bad of ["", "\n", "AAAA", "not base32!"]) {
      writeFileSync(file, bad);
      expect(() => loadOrCreateSecret(dir)).toThrow(`corrupt secret file ${file}, delete it and pair again`);
    }
  });
});

describe("browser identity", () => {
  const withIdentify = async (identify: (port: number) => Promise<string | undefined>) => {
    const b = await startBridge({ secret: CODE, port: 0, connectWaitMs: 0, identify });
    bridges.push(b);
    return b;
  };
  const settle = () => new Promise((r) => setTimeout(r, 20));

  it("looks the peer port up once per connection and exposes the browser per profile", async () => {
    const ports: number[] = [];
    const b = await withIdentify(async (p) => (ports.push(p), "dia"));
    await profile(b, "work", "aaaa1111-a", () => []);
    await settle();
    expect(ports).toHaveLength(1);
    expect(ports[0]).toBeGreaterThan(0);
    expect(b.browserOf("WORK")).toBe("dia");
  });

  it("an unknown or failing lookup leaves the browser unset", async () => {
    const b = await withIdentify(async () => {
      throw new Error("lsof failed");
    });
    await profile(b, "work", "aaaa1111-a", () => []);
    await settle();
    expect(b.browserOf("work")).toBeUndefined();
  });
});
