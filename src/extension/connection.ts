import { base32Decode } from "../shared/base32.js";
import { createHandshake, randomHex } from "../shared/handshake.js";
import { AUTH_CLOSE_CODE, DEFAULT_PORT, HANDSHAKE_TIMEOUT_CLOSE_CODE, REPLACED_CLOSE_CODE } from "../shared/constants.js";
import { request } from "../shared/protocol.js";

export interface SocketLike {
  readyState: number;
  onopen: (() => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number }) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface SocketCtor {
  new (url: string): SocketLike;
  readonly OPEN: number;
}

export interface Settings {
  secret?: string;
  port?: number;
  /** Stable per browser profile, created on first run. */
  instanceId: string;
  /** Profile name shown to agents; the server falls back to a short instanceId. */
  label?: string | undefined;
  /** Persisted outside the worker so a terminal failure survives suspension. */
  halted?: boolean;
}

export interface ConnectionDeps {
  WebSocket: SocketCtor;
  getSettings(): Promise<Settings>;
  setStatus(status: string): void;
  setHalted(halted: boolean): void | Promise<void>;
  setTimer: {
    after(fn: () => void, ms: number): () => void;
    every(fn: () => void, ms: number): () => void;
  };
  handle(method: string, params: unknown): Promise<unknown>;
}

const MAX_BACKOFF_MS = 20_000;
const PING_MS = 20_000;

/**
 * Keeps at most one socket alive. Terminal failures (the server failed the pairing proof, a 4401 close) set halted and schedule no retry until reconnect().
 */
export function createConnection(deps: ConnectionDeps) {
  let generation = 0;
  let starting = false;
  let current: { socket: SocketLike; stopPing: () => void } | null = null;
  let cancelRetry: (() => void) | null = null;
  let backoff = 1000;
  /** True while a 4409 retry is scheduled, so the keepalive alarm cannot bypass its delay. */
  let held = false;

  function detachCurrent(): void {
    if (!current) return;
    const { socket, stopPing } = current;
    current = null;
    stopPing();
    socket.onopen = null;
    socket.onmessage = null;
    socket.onclose = null;
    socket.close();
  }

  function teardown(): void {
    held = false;
    cancelRetry?.();
    cancelRetry = null;
    detachCurrent();
  }

  function send(socket: SocketLike, frame: unknown): void {
    if (socket.readyState === deps.WebSocket.OPEN) socket.send(JSON.stringify(frame));
  }

  function halt(status: string): void {
    void deps.setHalted(true);
    deps.setStatus(status);
  }

  async function connect(): Promise<void> {
    const gen = ++generation;
    teardown();
    starting = true;
    let settings: Settings;
    try {
      settings = await deps.getSettings();
    } finally {
      if (gen === generation) starting = false;
    }
    if (gen !== generation || settings.halted) return;
    if (!settings.secret) {
      deps.setStatus("pairing failed: no pairing code saved");
      return;
    }
    let secret: Uint8Array<ArrayBuffer>;
    try {
      secret = base32Decode(settings.secret);
      if (secret.length !== 20) throw new Error("invalid pairing code");
    } catch {
      deps.setStatus("pairing failed: invalid pairing code");
      return;
    }

    const socket = new deps.WebSocket(`ws://127.0.0.1:${settings.port ?? DEFAULT_PORT}`);
    let stopPing = (): void => {};
    const mine = { socket, stopPing: () => stopPing() };
    current = mine;
    const hs = createHandshake(secret, randomHex(16), { instanceId: settings.instanceId, label: settings.label });
    let authed = false;

    socket.onopen = () => {
      if (current !== mine) return;
      send(socket, hs.hello);
    };

    socket.onmessage = async (ev) => {
      if (current !== mine) return;
      let msg: unknown;
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        msg = undefined;
      }
      if (!authed) {
        const step = await hs.step(msg);
        if (current !== mine) return;
        if (step.action === "send") {
          send(socket, step.frame);
        } else if (step.action === "fail") {
          // Detach first so the close event cannot schedule a retry.
          detachCurrent();
          halt(`pairing failed: ${step.reason}`);
        } else {
          authed = true;
          backoff = 1000;
          deps.setStatus(settings.label ? `connected as ${settings.label}` : "connected");
          stopPing = deps.setTimer.every(() => send(socket, { type: "ping" }), PING_MS);
        }
        return;
      }
      const req = request.safeParse(msg);
      if (!req.success) return;
      let reply: unknown;
      try {
        reply = { id: req.data.id, result: await deps.handle(req.data.method, req.data.params) };
      } catch (e) {
        reply = { id: req.data.id, error: { message: e instanceof Error ? e.message : String(e) } };
      }
      send(socket, reply);
    };

    socket.onclose = (ev) => {
      if (current !== mine) return;
      stopPing();
      current = null;
      if (ev.code === AUTH_CLOSE_CODE) return halt("pairing failed: wrong pairing code");
      if (ev.code === REPLACED_CLOSE_CODE) {
        // 4409 means another socket owns this instanceId (a copied profile; old stdio servers sent it for any second profile): retry slowly
        held = true;
        deps.setStatus("replaced by another connection with the same id; retrying");
        cancelRetry = deps.setTimer.after(() => void connect(), MAX_BACKOFF_MS);
        return;
      }
      if (ev.code === HANDSHAKE_TIMEOUT_CLOSE_CODE) deps.setStatus("pairing timed out");
      else deps.setStatus("server not reachable");
      cancelRetry = deps.setTimer.after(() => void connect(), backoff);
      backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
    };
  }

  return {
    connect,
    /** True when no socket is open or connecting, so a keepalive alarm may start one. */
    idle: (): boolean => current === null && !starting && !held,
    /** Settings were saved: clear any terminal halt and retry immediately. */
    async reconnect(): Promise<void> {
      backoff = 1000;
      // detach first: an old socket failing during the await would re-halt after this clear
      teardown();
      await deps.setHalted(false);
      await connect();
    },
  };
}
