import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import { base32Decode, base32Encode } from "../shared/base32.js";
import { SAFARI } from "../shared/caps.js";
import { defaultConfigDir } from "../shared/config-dir.js";
import { AUTH_CLOSE_CODE, DEFAULT_PORT, HANDSHAKE_TIMEOUT_CLOSE_CODE, REPLACED_CLOSE_CODE } from "../shared/constants.js";
import { auth, hello, response } from "../shared/protocol.js";
import type { Method } from "../shared/protocol.js";

const SECRET_BYTES = 20;
const MAX_PAYLOAD = 16 * 1024 * 1024;
const MAX_PREAUTH_FRAME = 1024;
const ROUTE_PROBE_TIMEOUT_MS = 5_000;
const CONNECT_WAIT_MS = 5_000;
const NOT_CONNECTED =
  "extension not connected: open the tabhand popup in your browser and paste the code from `tabhand pair-code`.";

/** Decodes a pairing code, or returns null unless it is exactly SECRET_BYTES bytes. */
function decodeSecret(code: string): Buffer | null {
  try {
    const bytes = base32Decode(code);
    return bytes.length === SECRET_BYTES ? Buffer.from(bytes) : null;
  } catch {
    return null;
  }
}

/** Reads a config file, creating it from `generate()` (0600 in a 0700 dir) on first use; throws if existing content fails `valid`. */
export function loadOrCreateConfigFile(
  configDir: string,
  name: string,
  generate: () => string,
  valid: (content: string) => boolean,
  corruptHint: string,
): string {
  const file = join(configDir, name);
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  chmodSync(configDir, 0o700);
  const fresh = generate();
  try {
    writeFileSync(file, fresh + "\n", { flag: "wx", mode: 0o600 });
    chmodSync(file, 0o600);
    return fresh;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  chmodSync(file, 0o600);
  const existing = readFileSync(file, "utf8").trim();
  if (!valid(existing)) throw new Error(`corrupt ${name} file ${file}, ${corruptHint}`);
  return existing;
}

/** Returns the base32 pairing code, creating the secret file on first use. */
export function loadOrCreateSecret(configDir: string = defaultConfigDir()): string {
  return loadOrCreateConfigFile(
    configDir,
    "secret",
    () => base32Encode(randomBytes(SECRET_BYTES)),
    (c) => decodeSecret(c) !== null,
    "delete it and pair again",
  );
}

/** Error for a listen failure; shared by the WebSocket and HTTP servers. */
export function listenError(err: NodeJS.ErrnoException, port: number): Error {
  return err.code === "EADDRINUSE"
    ? new Error(`port in use: 127.0.0.1:${port} (is another tabhand server running?)`)
    : err;
}

const shortId = (instanceId: string): string => instanceId.slice(0, 8);

function hmacHex(secret: Buffer, msg: string): string {
  return createHmac("sha256", secret).update(msg).digest("hex");
}

function safeEqualHex(a: string, b: string): boolean {
  const ba = Buffer.from(a, "hex");
  const bb = Buffer.from(b, "hex");
  return ba.length === bb.length && ba.length > 0 && timingSafeEqual(ba, bb);
}

export interface BridgeOptions {
  /** Base32 pairing code. */
  secret: string;
  port?: number;
  timeoutMs?: number;
  handshakeTimeoutMs?: number;
  /** Timeout of the tabs_list probe that routes a tabId call; short so one hung profile cannot stall the others. */
  routeProbeTimeoutMs?: number;
  /** How long request() waits for a (named) profile to connect before failing with NOT_CONNECTED; covers an extension that is mid-reconnect. */
  connectWaitMs?: number;
  /** Operational log lines (connects, failures); never carries secrets. */
  log?: (msg: string) => void;
  /** Names the browser that owns the extension's end of a connection, from its local TCP port; called once per connection. */
  identify?: (peerPort: number) => Promise<string | undefined>;
}

export interface Bridge {
  readonly port: number;
  readonly connected: boolean;
  /** Labels of connected browser profiles, for error text and /health. */
  profiles(): string[];
  /** Browser of a connected profile as found from its process (dia, chrome, brave, firefox), undefined when not identified. */
  browserOf(profile: string): string | undefined;
  /** Resolves when every connection's browser lookup has finished (each is bounded by its own timeout); never rejects. */
  identified(): Promise<void>;
  /**
   * Routes to one profile: `profile` (label, case-insensitive, else exact 8-char short id), the only
   * connection, or for several connections the profile whose tabs_list holds params.tabId.
   * timeoutMs overrides the default for slow methods.
   */
  request(method: Method, params: unknown, timeoutMs?: number, profile?: string): Promise<unknown>;
  close(): Promise<void>;
}

/** What the verb core needs from a browser backend: the extension bridge, or the Safari osa driver. */
export type Driver = Pick<Bridge, "profiles" | "request"> & Partial<Pick<Bridge, "browserOf" | "identified">>;

interface Conn {
  label: string;
  instanceId: string;
  ws: WebSocket;
  browser?: string;
  /** Pending peer-process lookup; settles once `browser` is final. */
  lookup?: Promise<void>;
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
  ws: WebSocket;
}

/** Chromium extensions connect from chrome-extension://, Firefox from moz-extension:// (a per-install uuid). */
const ORIGIN_SCHEMES = ["chrome-extension://", "moz-extension://"];

function originAllowed(origin: string | undefined): boolean {
  const scheme = ORIGIN_SCHEMES.find((s) => origin?.startsWith(s));
  if (!origin || !scheme) return false;
  const ids = process.env["TABHAND_EXTENSION_IDS"];
  if (!ids) return true;
  const id = origin.slice(scheme.length).replace(/\/$/, "");
  return ids.split(",").map((s) => s.trim()).includes(id);
}

export function startBridge(opts: BridgeOptions): Promise<Bridge> {
  const port = opts.port ?? DEFAULT_PORT;
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const handshakeMs = opts.handshakeTimeoutMs ?? 5_000;
  const probeMs = opts.routeProbeTimeoutMs ?? ROUTE_PROBE_TIMEOUT_MS;
  const connectWaitMs = opts.connectWaitMs ?? CONNECT_WAIT_MS;
  const log = opts.log ?? (() => {});
  const secret = decodeSecret(opts.secret);
  if (!secret) return Promise.reject(new Error(`invalid pairing secret: must decode to ${SECRET_BYTES} bytes`));

  return new Promise((resolveStart, rejectStart) => {
    const wss = new WebSocketServer({
      host: "127.0.0.1",
      port,
      maxPayload: MAX_PAYLOAD,
      verifyClient: (info: { origin: string }) => originAllowed(info.origin),
    });
    const connections = new Map<string, Conn>();
    let nextId = 1;
    const pending = new Map<number, Pending>();

    const failPending = (message: string, only?: WebSocket) => {
      for (const [id, p] of pending) {
        if (only && p.ws !== only) continue;
        clearTimeout(p.timer);
        p.reject(new Error(message));
        pending.delete(id);
      }
    };

    wss.on("connection", (ws, req) => {
      let authed = false;
      let serverNonce = "";
      let identity = { label: "", instanceId: "" };
      const peerPort = req.socket.remotePort;
      const deadline = setTimeout(() => {
        if (!authed) ws.close(HANDSHAKE_TIMEOUT_CLOSE_CODE, "pairing handshake timed out");
      }, handshakeMs);
      ws.on("close", () => {
        clearTimeout(deadline);
        if (connections.get(identity.instanceId)?.ws === ws) {
          connections.delete(identity.instanceId);
          log(`profile closed: ${identity.label} (${shortId(identity.instanceId)})`);
        }
        failPending("extension connection closed", ws);
      });
      ws.on("error", () => ws.terminate());

      ws.on("message", (data, isBinary) => {
        if (!authed && (isBinary || (data as Buffer).length > MAX_PREAUTH_FRAME)) {
          ws.close(AUTH_CLOSE_CODE, "pairing handshake failed");
          return;
        }
        let msg: unknown;
        try {
          msg = JSON.parse(data.toString());
        } catch {
          ws.close(1003, "invalid json");
          return;
        }
        if (authed) {
          const r = response.safeParse(msg);
          if (!r.success) return; // pings and unknown frames are ignored
          const p = pending.get(r.data.id);
          if (!p || p.ws !== ws) return;
          pending.delete(r.data.id);
          clearTimeout(p.timer);
          if ("error" in r.data) p.reject(new Error(r.data.error.message));
          else p.resolve(r.data.result);
          return;
        }
        if (!serverNonce) {
          const h = hello.safeParse(msg);
          if (!h.success) {
            log("pairing failed: malformed hello");
            ws.close(AUTH_CLOSE_CODE, "pairing handshake failed");
            return;
          }
          const instanceId = h.data.instanceId ?? randomBytes(8).toString("hex");
          let label = h.data.label || shortId(instanceId);
          // the osa driver owns the profile name `safari`, so an extension of that name would be unreachable
          if (label.toLowerCase() === SAFARI) {
            log(`profile label "${label}" is reserved for the Safari osa driver, using "${SAFARI}-ext"`);
            label = `${SAFARI}-ext`;
          }
          identity = { instanceId, label };
          serverNonce = randomBytes(16).toString("hex");
          ws.send(
            JSON.stringify({
              type: "challenge",
              serverNonce,
              serverProof: hmacHex(secret, "server:" + h.data.clientNonce),
            }),
          );
          return;
        }
        const a = auth.safeParse(msg);
        if (!a.success || !safeEqualHex(a.data.clientProof, hmacHex(secret, "client:" + serverNonce))) {
          log(`pairing failed: wrong code from ${identity.label} (${shortId(identity.instanceId)})`);
          ws.close(AUTH_CLOSE_CODE, "pairing failed: wrong code");
          return;
        }
        authed = true;
        clearTimeout(deadline);
        const old = connections.get(identity.instanceId);
        const conn: Conn = { ...identity, ws };
        connections.set(identity.instanceId, conn);
        if (opts.identify && peerPort !== undefined) {
          conn.lookup = opts.identify(peerPort).then(
            (b) => {
              if (b) conn.browser = b;
            },
            () => undefined,
          );
        }
        log(`profile connected: ${identity.label} (${shortId(identity.instanceId)})`);
        if (old) {
          log(`profile replaced: ${identity.label} (${shortId(identity.instanceId)}) reconnected with the same id`);
          failPending("extension connection replaced by another browser", old.ws);
          old.ws.close(REPLACED_CLOSE_CODE, "replaced by another browser");
        }
        ws.send(JSON.stringify({ type: "ready" }));
      });
    });

    wss.once("error", (err: NodeJS.ErrnoException) => rejectStart(listenError(err, port)));

    wss.once("listening", () => {
      const addr = wss.address();
      const boundPort = typeof addr === "object" && addr ? addr.port : port;
      const open = (): Conn[] => [...connections.values()].filter((c) => c.ws.readyState === WebSocket.OPEN);
      const names = () => open().map((c) => c.label).sort((a, b) => a.localeCompare(b)).join(", ");

      const sendTo = (c: Conn, method: string, params: unknown, requestTimeoutMs: number): Promise<unknown> => {
        const id = nextId++;
        return new Promise<unknown>((resolve, reject) => {
          const timer = setTimeout(() => {
            pending.delete(id);
            reject(new Error(`request timed out: ${method} (${requestTimeoutMs} ms)`));
          }, requestTimeoutMs);
          pending.set(id, { resolve, reject, timer, ws: c.ws });
          c.ws.send(JSON.stringify({ id, method, params }));
        });
      };

      /** Asks every connected profile; failures are returned, and thrown only when every profile failed. */
      const fanOut = async (method: string, params: unknown, t: number) => {
        const conns = open();
        const results = await Promise.allSettled(conns.map((c) => sendTo(c, method, params, t)));
        const ok: { conn: Conn; value: unknown }[] = [];
        const errors: { profile: string; error: string }[] = [];
        results.forEach((r, i) => {
          const conn = conns[i]!;
          if (r.status === "fulfilled") return ok.push({ conn, value: r.value });
          const error = r.reason instanceof Error ? r.reason.message : String(r.reason);
          log(`${method} failed on profile ${conn.label}: ${error}`);
          errors.push({ profile: conn.label, error });
        });
        if (ok.length === 0) throw new Error(errors[0]!.error);
        return { ok, errors };
      };

      const matching = (profile: string): Conn[] => {
        const want = profile.toLowerCase();
        const conns = open();
        const byLabel = conns.filter((c) => c.label.toLowerCase() === want);
        return byLabel.length ? byLabel : conns.filter((c) => shortId(c.instanceId).toLowerCase() === want);
      };

      const present = (profile?: string): boolean => (profile ? matching(profile) : open()).length > 0;
      /** Polls so a reconnecting extension is not reported as missing; on expiry the caller raises the usual error. Only used while no profile is connected: a named profile missing among connected ones fails at once. */
      const waitForConnection = async (profile?: string): Promise<void> => {
        const deadline = Date.now() + connectWaitMs;
        while (!present(profile) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      };

      const pickProfile = (profile: string): Conn => {
        const conns = open();
        if (conns.length === 0) throw new Error(NOT_CONNECTED);
        const hits = matching(profile);
        if (hits.length === 0) throw new Error(`no connected profile "${profile}"; connected: ${names()}`);
        if (hits.length > 1) {
          throw new Error(
            `profile "${profile}" is ambiguous (${hits.map((c) => `${c.label} ${shortId(c.instanceId)}`).join(", ")}); use a unique name or short id`,
          );
        }
        return hits[0]!;
      };

      /** Tab ids are unique per browser process only (two browsers can both have tab 7), so ask each profile what it owns. */
      const routeByTab = async (tabId: number, method: string, params: unknown, t: number): Promise<unknown> => {
        const { ok, errors } = await fanOut("tabs_list", {}, probeMs);
        const hits = ok.filter(({ value }) => Array.isArray(value) && (value as { id: number }[]).some((x) => x.id === tabId));
        if (hits.length === 1) return sendTo(hits[0]!.conn, method, params, t);
        const unreachable = errors.length ? `; unreachable: ${errors.map((e) => e.profile).join(", ")}` : "";
        throw new Error(
          hits.length === 0
            ? `tab ${tabId} not found in any profile (connected: ${names()}${unreachable})`
            : `tab ${tabId} exists in several profiles (${hits.map((h) => h.conn.label).join(", ")}); pass profile`,
        );
      };

      resolveStart({
        port: boundPort,
        get connected() {
          return open().length > 0;
        },
        profiles: () => open().map((c) => c.label),
        browserOf: (profile) => matching(profile)[0]?.browser,
        identified: async () => void (await Promise.all(open().map((c) => c.lookup))),
        async request(method, params, requestTimeoutMs = timeoutMs, profile) {
          if (open().length === 0) await waitForConnection(profile);
          if (profile) return sendTo(pickProfile(profile), method, params, requestTimeoutMs);
          const conns = open();
          if (conns.length === 0) throw new Error(NOT_CONNECTED);
          if (conns.length === 1) return sendTo(conns[0]!, method, params, requestTimeoutMs);
          if (method === "tabs_list") {
            const { ok, errors } = await fanOut(method, params, requestTimeoutMs);
            const tabs = ok.flatMap(({ conn, value }) => (value as object[]).map((tab) => ({ ...tab, profile: conn.label })));
            return errors.length ? { tabs, errors } : tabs;
          }
          if (method === "extension_reload") {
            const { ok, errors } = await fanOut(method, params, requestTimeoutMs);
            return [...ok.map(({ conn, value }) => ({ profile: conn.label, result: value })), ...errors];
          }
          const tabId = (params as { tabId?: unknown } | null)?.tabId;
          if (typeof tabId === "number") return routeByTab(tabId, method, params, requestTimeoutMs);
          throw new Error(`several profiles are connected (${names()}); pass profile to choose one`);
        },
        close() {
          failPending("bridge closed");
          for (const c of wss.clients) c.terminate();
          return new Promise((res) => wss.close(() => res()));
        },
      });
    });
  });
}
