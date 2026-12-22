import { randomBytes } from "node:crypto";
import { mkdtempSync, statSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { createHmac } from "node:crypto";
import { base32Decode, base32Encode } from "../src/shared/base32.js";
import { startBridge } from "../src/server/bridge.js";
import type { Bridge } from "../src/server/bridge.js";
import { openStore } from "../src/server/store.js";
import { loadOrCreateToken, startHttp } from "../src/server/http.js";
import type { HttpServer } from "../src/server/http.js";
import { LAUNCHD_LABEL, buildPlist, mergeEnv, resolveNode } from "../src/server/launchd.js";

const CODE = base32Encode(randomBytes(20));
const ORIGIN = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
const hmac = (msg: string) => createHmac("sha256", base32Decode(CODE)).update(msg).digest("hex");

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});

/** Hub + HTTP on port 0 with a fake extension that answers tabs_list. */
async function stack(tabs: unknown[] = [{ id: 1, url: "https://a.test" }], log?: (m: string) => void, answer?: (method: string) => unknown) {
  const configDir = join(mkdtempSync(join(tmpdir(), "tabhand-http-")), "cfg");
  const token = loadOrCreateToken(configDir);
  const bridge: Bridge = await startBridge({ secret: CODE, port: 0 });
  cleanup.push(() => bridge.close());
  const offStore = await openStore(":memory:");
  offStore.setSetting("search.backend", "off");
  const http: HttpServer = await startHttp({ bridge, token, port: 0, store: offStore, ...(log ? { log } : {}) });
  cleanup.push(() => http.close());

  const ws = new WebSocket(`ws://127.0.0.1:${bridge.port}`, { origin: ORIGIN });
  cleanup.push(() => ws.terminate());
  await new Promise<void>((res, rej) => {
    ws.once("open", () => res());
    ws.once("error", rej);
  });
  ws.on("message", (d) => {
    const m = JSON.parse(d.toString());
    if (m.type === "challenge") {
      ws.send(JSON.stringify({ type: "auth", clientProof: hmac("client:" + m.serverNonce) }));
    } else if (m.method) {
      ws.send(JSON.stringify({ id: m.id, result: answer ? answer(m.method) : tabs }));
    }
  });
  const ready = new Promise<void>((res) => ws.on("message", (d) => JSON.parse(d.toString()).type === "ready" && res()));
  ws.send(JSON.stringify({ type: "hello", clientNonce: randomBytes(16).toString("hex"), instanceId: "instance-aaaa", label: "Work" }));
  await ready;
  return { bridge, http, token, url: new URL(`http://127.0.0.1:${http.port}/mcp`), configDir };
}

async function mcpClient(url: URL, token: string) {
  const c = new Client({ name: "c", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  cleanup.push(() => c.close());
  return c;
}

const headersOf = (port: number, auth: string, body: unknown) =>
  new Promise<{ status: number; failed: string | undefined }>((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, path: "/rpc", method: "POST", headers: { host: `127.0.0.1:${port}`, authorization: auth } },
      (res) => {
        res.resume();
        res.on("end", () => resolve({ status: res.statusCode!, failed: res.headers["x-tabhand-failed"] as string | undefined }));
      },
    );
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });

/** node:http, because fetch refuses to set Host or Origin freely. */
function raw(port: number, headers: Record<string, string>, path = "/mcp", method = "POST") {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, method, headers }, (res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("end", () => resolve({ status: res.statusCode!, body }));
    });
    req.on("error", reject);
    req.end("{}");
  });
}

describe("http mcp server", () => {
  it("lists tools and calls tabs_list through the hub", async () => {
    const { url, token } = await stack();
    const c = await mcpClient(url, token);
    expect((await c.listTools()).tools).toHaveLength(6);
    const r = await c.callTool({ name: "tabs", arguments: {} });
    expect((r.content as { text: string }[])[0]!.text).toContain("https://a.test");
  });

  it("serves two clients concurrently", async () => {
    const { url, token } = await stack();
    const [a, b] = await Promise.all([mcpClient(url, token), mcpClient(url, token)]);
    const results = await Promise.all([
      a.callTool({ name: "tabs", arguments: {} }),
      b.callTool({ name: "tabs", arguments: { profile: "work" } }),
    ]);
    for (const r of results) expect(r.isError).toBeFalsy();
  });

  it("accepts a localhost Host with the token and no Origin", async () => {
    const { http, token } = await stack();
    const c = await mcpClient(new URL(`http://localhost:${http.port}/mcp`), token);
    expect((await c.listTools()).tools).toHaveLength(6);
  });

  it("logs rejections by path and reason, never the token", async () => {
    const logs: string[] = [];
    const { http, token } = await stack(undefined, (m) => logs.push(m));
    await raw(http.port, { host: `127.0.0.1:${http.port}`, authorization: "Bearer wrong" });
    await raw(http.port, { host: "evil.test", authorization: `Bearer ${token}` });
    expect(logs).toEqual(["401 POST /mcp: unauthorized", "403 POST /mcp: bad host"]);
  });

  it("rejects a missing or wrong token with 401", async () => {
    const { http, token } = await stack();
    const host = `127.0.0.1:${http.port}`;
    expect((await raw(http.port, { host })).status).toBe(401);
    expect((await raw(http.port, { host, authorization: "Bearer nope" })).status).toBe(401);
    expect((await raw(http.port, { host, authorization: token })).status).toBe(401);
  });

  it("rejects a foreign Host or any Origin with 403, even with the right token", async () => {
    const { http, token } = await stack();
    const auth = { authorization: `Bearer ${token}` };
    expect((await raw(http.port, { ...auth, host: "evil.test" })).status).toBe(403);
    expect((await raw(http.port, { ...auth, host: `127.0.0.1:${http.port}`, origin: "https://evil.test" })).status).toBe(403);
    expect((await raw(http.port, { host: `localhost:${http.port}`, origin: "http://localhost" }, "/health", "GET")).status).toBe(403);
  });

  it("rejects GET and unknown paths", async () => {
    const { http, token } = await stack();
    const h = { host: `127.0.0.1:${http.port}`, authorization: `Bearer ${token}` };
    expect((await raw(http.port, h, "/mcp", "GET")).status).toBe(405);
    expect((await raw(http.port, h, "/mcp", "DELETE")).status).toBe(405);
    expect((await raw(http.port, h, "/nope")).status).toBe(404);
  });

  it("answers /health without a token and lists profile labels", async () => {
    const { http } = await stack();
    const r = await raw(http.port, { host: `127.0.0.1:${http.port}` }, "/health", "GET");
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toEqual({ ok: true, profiles: ["Work"] });
  });

  it("creates the token 0600 in a 0700 dir and reuses it", async () => {
    const { configDir, token } = await stack();
    expect(statSync(configDir).mode & 0o777).toBe(0o700);
    expect(statSync(join(configDir, "mcp-token")).mode & 0o777).toBe(0o600);
    expect(loadOrCreateToken(configDir)).toBe(token);
  });

  it("fails clearly when the port is in use", async () => {
    const { bridge, http } = await stack();
    await expect(startHttp({ bridge, token: "x".repeat(64), port: http.port })).rejects.toThrow(/port in use/);
  });
});

describe("launchd plist", () => {
  it("runs `serve` with KeepAlive and escapes values", () => {
    const p = buildPlist({ node: "/usr/bin/node", script: "/a & b/server.js", log: "/l/daemon.log", env: { TABHAND_PORT: "1" } });
    expect(p).toContain(`<string>${LAUNCHD_LABEL}</string>`);
    expect(p).toContain("<string>/a &amp; b/server.js</string>\n    <string>serve</string>");
    expect(p).toContain("<key>KeepAlive</key><true/>");
    expect(p).toContain("<key>TABHAND_PORT</key><string>1</string>");
    expect(p).toContain("<key>StandardErrorPath</key><string>/l/daemon.log</string>");
  });
});

describe("install helpers", () => {
  it("resolveNode returns the first executable node on PATH without realpath, else null", () => {
    const ok = new Set(["/opt/homebrew/bin/node", "/usr/local/bin/node"]);
    expect(resolveNode("/nope::/opt/homebrew/bin/:/usr/local/bin", (f) => ok.has(f))).toBe("/opt/homebrew/bin/node");
    expect(resolveNode("/nope:/also", (f) => ok.has(f))).toBeNull();
    expect(resolveNode("", () => true)).toBeNull();
  });

  it("mergeEnv prefers shell, then the old plist, and reports what it kept", () => {
    const r = mergeEnv(
      { TABHAND_PORT: "1111", HOME: "/x" },
      { TABHAND_PORT: "9", TABHAND_EXTENSION_IDS: "plistids", TABHAND_MCP_PORT: "2222", XDG_CONFIG_HOME: "/cfg" },
    );
    expect(r.env).toEqual({ TABHAND_PORT: "1111", TABHAND_EXTENSION_IDS: "plistids", TABHAND_MCP_PORT: "2222", XDG_CONFIG_HOME: "/cfg" });
    expect(r.keptFromPlist).toEqual(["TABHAND_MCP_PORT", "TABHAND_EXTENSION_IDS", "XDG_CONFIG_HOME"]);
    expect(mergeEnv({}, { TABHAND_EXTENSION_IDS: "plistids" }).env).toEqual({ TABHAND_EXTENSION_IDS: "plistids" });
  });
});

describe("/rpc", () => {
  const post = (port: number, headers: Record<string, string>, body: unknown) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port, path: "/rpc", method: "POST", headers }, (res) => {
        let out = "";
        res.on("data", (d) => (out += d));
        res.on("end", () => resolve({ status: res.statusCode!, body: out }));
      });
      req.on("error", reject);
      req.end(typeof body === "string" ? body : JSON.stringify(body));
    });

  it("rejects a missing token with 401, a foreign Host or any Origin with 403", async () => {
    const { http, token } = await stack();
    const host = `127.0.0.1:${http.port}`;
    expect((await post(http.port, { host }, { verb: "tabs" })).status).toBe(401);
    expect((await post(http.port, { host, authorization: "Bearer nope" }, { verb: "tabs" })).status).toBe(401);
    expect((await post(http.port, { host: "evil.test", authorization: `Bearer ${token}` }, { verb: "tabs" })).status).toBe(403);
    expect((await post(http.port, { host, authorization: `Bearer ${token}`, origin: "https://evil.test" }, { verb: "tabs" })).status).toBe(403);
  });

  it("runs a verb and answers plain text", async () => {
    const { http, token } = await stack([{ id: 1, title: "Hi", url: "https://a.test", active: true }]);
    const r = await post(http.port, { host: `127.0.0.1:${http.port}`, authorization: `Bearer ${token}` }, { verb: "tabs", args: {} });
    expect(r.status).toBe(200);
    expect(r.body).toContain("work:1  Hi  https://a.test *");
  });

  it("marks an act with a failed step by X-Tabhand-Failed with status 200", async () => {
    const { http, token } = await stack();
    const auth = `Bearer ${token}`;
    const bad = await headersOf(http.port, auth, { verb: "act", args: { handle: "work:1", steps: ["upload e1 rel.pdf"] } });
    expect(bad).toEqual({ status: 200, failed: "1" });
    const good = await headersOf(http.port, auth, { verb: "act", args: { handle: "work:1", steps: ["click e1"] } });
    expect(good).toEqual({ status: 200, failed: undefined });
  });

  it("admin stays on /rpc after it left the MCP tools: doctor, watch and reload_extension", async () => {
    const { http, token } = await stack([{ id: 1, title: "Hi", url: "https://a.test", active: true }], undefined, (method) =>
      method === "observe" ? { tabId: 1, url: "https://a.test", console: [{ level: "error", text: "boom" }], network: [], dropped: { console: 0, network: 0 } } : method === "tabs_list" ? [{ id: 1, title: "Hi", url: "https://a.test", active: true }] : {},
    );
    const h = { host: `127.0.0.1:${http.port}`, authorization: `Bearer ${token}` };
    const doctor = await post(http.port, h, { verb: "admin", args: { action: "doctor" } });
    expect(doctor.status).toBe(200);
    expect(doctor.body).toContain("work");
    const watch = await post(http.port, h, { verb: "admin", args: { action: "watch", handle: "work:1", ms: 100 } });
    expect(watch.body).toContain("console error boom");
    const reload = await post(http.port, h, { verb: "admin", args: { action: "reload_extension" } });
    expect(reload.status).toBe(200);
    expect(reload.body).toContain("reload requested");
    const mcp = await mcpClient(new URL(`http://127.0.0.1:${http.port}/mcp`), token);
    expect((await mcp.listTools()).tools.map((t) => t.name)).not.toContain("admin");
  });

  it("answers 400 for bad json, an unknown verb or bad args, and GET is 405", async () => {
    const { http, token } = await stack();
    const h = { host: `127.0.0.1:${http.port}`, authorization: `Bearer ${token}` };
    expect((await post(http.port, h, "{nope")).status).toBe(400);
    expect((await post(http.port, h, { verb: "nope" })).status).toBe(400);
    expect((await post(http.port, h, { verb: "read", args: {} })).status).toBe(400);
    expect((await raw(http.port, h, "/rpc", "GET")).status).toBe(405);
  });
});
