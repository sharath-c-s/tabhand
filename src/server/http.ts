import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { defaultConfigDir } from "../shared/config-dir.js";
import { DEFAULT_MCP_PORT } from "../shared/constants.js";
import { listenError, loadOrCreateConfigFile } from "./bridge.js";
import type { Bridge } from "./bridge.js";
import { readDefaultBrowser } from "./browser.js";
import { createSafari, withSafari } from "./osa.js";
import { registerTools } from "./tools.js";
import type { Store } from "./store.js";
import { UsageError, createVerbs } from "./verbs.js";

/** Returns the bearer token, creating the file (0600 in a 0700 dir) on first use. */
export function loadOrCreateToken(configDir: string = defaultConfigDir()): string {
  return loadOrCreateConfigFile(
    configDir,
    "mcp-token",
    () => randomBytes(32).toString("hex"),
    (c) => /^[0-9a-f]{64}$/.test(c),
    "delete it to create a new one",
  );
}

function tokenMatches(header: string | undefined, token: string): boolean {
  const given = Buffer.from(header?.startsWith("Bearer ") ? header.slice(7) : "");
  const want = Buffer.from(token);
  return given.length === want.length && timingSafeEqual(given, want);
}

const RPC_MAX_BODY = 1024 * 1024;

export interface HttpOptions {
  bridge: Bridge;
  token: string;
  port?: number;
  /** Operational log lines (rejected requests); never carries the token. */
  log?: (msg: string) => void;
  /** Add Safari through osascript and read the macOS default browser (macOS only); off by default so tests never script a browser. */
  osa?: boolean;
  /** Local store for routes, default profile and history; absent in tests that do not need it. */
  store?: Store;
}

export interface HttpServer {
  readonly port: number;
  close(): Promise<void>;
}

const send = (res: ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
};

export function startHttp(opts: HttpOptions): Promise<HttpServer> {
  const { bridge, token } = opts;
  const log = opts.log ?? (() => {});
  let boundPort = opts.port ?? DEFAULT_MCP_PORT;
  const driver = opts.osa ? withSafari(bridge, createSafari()) : bridge;
  // one instance for every request: the per-tab queue and read caches must outlive a single call
  const verbs = createVerbs(driver, {
    ...(opts.osa ? { defaultBrowser: () => readDefaultBrowser() } : {}),
    info: () => ({ wsPort: bridge.port, mcpPort: boundPort }),
    ...(opts.store ? { store: opts.store } : {}),
    log,
  });

  /** POST /rpc: body {"verb","args"}; plain-text reply, non-200 carries the error text; header X-Tabhand-Failed: 1 marks a 200 whose act step failed. */
  async function handleRpc(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const text = (status: number, body: string): void => {
      res.writeHead(status, { "content-type": "text/plain; charset=utf-8" }).end(body);
    };
    if (req.method !== "POST") return void text(405, "method not allowed");
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req as AsyncIterable<Buffer>) {
      size += c.length;
      if (size > RPC_MAX_BODY) return void text(413, "body too large");
      chunks.push(c);
    }
    let body: { verb?: unknown; args?: unknown };
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      return void text(400, "body must be JSON");
    }
    if (typeof body?.verb !== "string") return void text(400, "body needs a verb");
    try {
      const { text: out, failed } = await verbs.runOutcome(body.verb, body.args);
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8", ...(failed ? { "x-tabhand-failed": "1" } : {}) }).end(out);
    } catch (e) {
      text(e instanceof UsageError ? 400 : 500, e instanceof Error ? e.message : String(e));
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // DNS rebinding guard: the Host must name the loopback address we listen on.
    const path = (req.url ?? "").split("?")[0]!.slice(0, 100);
    const reject = (status: number, reason: string) => {
      log(`${status} ${req.method} ${path}: ${reason}`);
      send(res, status, { error: reason });
    };
    const host = req.headers.host;
    if (host !== `127.0.0.1:${boundPort}` && host !== `localhost:${boundPort}`) return reject(403, "bad host");
    // Browsers always send Origin on cross-site requests; CLI MCP clients never do.
    if (req.headers.origin !== undefined) return reject(403, "origin not allowed");
    if (path === "/health" && req.method === "GET") {
      return send(res, 200, { ok: true, profiles: driver.profiles() });
    }
    if (path !== "/mcp" && path !== "/rpc") return send(res, 404, { error: "not found" });
    if (!tokenMatches(req.headers.authorization, token)) return reject(401, "unauthorized");
    if (path === "/rpc") return handleRpc(req, res);
    // Stateless: no server-initiated stream or sessions, so only POST is meaningful.
    if (req.method !== "POST") return send(res, 405, { error: "method not allowed" });

    const server = new McpServer({ name: "tabhand", version: "0.0.1" });
    registerTools(server, verbs);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res);
  }

  const http = createServer((req, res) => {
    handle(req, res).catch((e: unknown) => {
      if (res.headersSent) res.end();
      else send(res, 500, { error: e instanceof Error ? e.message : String(e) });
    });
  });

  return new Promise((resolve, reject) => {
    http.once("error", (err: NodeJS.ErrnoException) => reject(listenError(err, boundPort)));
    http.listen(boundPort, "127.0.0.1", () => {
      const addr = http.address();
      if (typeof addr === "object" && addr) boundPort = addr.port;
      resolve({
        port: boundPort,
        close: () =>
          new Promise((res) => {
            http.close(() => res());
            http.closeAllConnections();
          }),
      });
    });
  });
}
