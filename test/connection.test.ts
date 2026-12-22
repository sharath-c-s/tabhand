import { describe, expect, it } from "vitest";
import { base32Decode } from "../src/shared/base32.js";
import { createConnection } from "../src/extension/connection.js";
import type { ConnectionDeps, Settings, SocketLike } from "../src/extension/connection.js";
import { hmacHex } from "../src/shared/handshake.js";

const CODE = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

class FakeSocket implements SocketLike {
  static OPEN = 1;
  static instances: FakeSocket[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  sent: Record<string, unknown>[] = [];
  closed = false;
  constructor(public url: string) {
    FakeSocket.instances.push(this);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close(code?: number) {
    this.closed = true;
    this.readyState = 3;
    this.onclose?.({ code: code ?? 1005 });
  }
  open() {
    this.readyState = 1;
    if (this.readyState === FakeSocket.OPEN) this.onopen?.();
  }
  async receive(frame: unknown) {
    await this.onmessage?.({ data: JSON.stringify(frame) });
  }
  serverClose(code: number) {
    this.readyState = 3;
    this.onclose?.({ code });
  }
  /** Plays the server side of the handshake up to the challenge; serverCode lets tests use a wrong secret. */
  async challenge(serverCode = CODE) {
    this.open();
    const nonce = this.sent[0]!["clientNonce"] as string;
    await this.receive({
      type: "challenge",
      serverNonce: "ab".repeat(16),
      serverProof: await hmacHex(base32Decode(serverCode), "server:" + nonce),
    });
  }
  /** Plays the server side of a successful handshake. */
  async authenticate() {
    await this.challenge();
    await this.receive({ type: "ready" });
  }
}

const ID = "11111111-2222-3333-4444-555555555555";

function setup(settings: Settings = { secret: CODE, instanceId: ID }) {
  FakeSocket.instances = [];
  const statuses: string[] = [];
  const intervals = new Set<number>();
  const timeouts = new Map<number, { fn: () => void; ms: number }>();
  let n = 0;
  let halted = settings.halted ?? false;
  const deps: ConnectionDeps = {
    WebSocket: FakeSocket,
    getSettings: async () => {
      await Promise.resolve();
      return { ...settings, halted };
    },
    setStatus: (s) => statuses.push(s),
    setHalted: (h) => {
      halted = h;
    },
    setTimer: {
      after(fn, ms) {
        const id = ++n;
        timeouts.set(id, { fn, ms });
        return () => timeouts.delete(id);
      },
      every() {
        const id = ++n;
        intervals.add(id);
        return () => intervals.delete(id);
      },
    },
    handle: async () => [],
  };
  return { conn: createConnection(deps), deps, statuses, intervals, timeouts, isHalted: () => halted };
}

describe("connection manager", () => {
  it("keeps one live socket and no leaked interval across concurrent connect() calls", async () => {
    const { conn, intervals } = setup();
    await Promise.all([conn.connect(), conn.connect()]);
    expect(FakeSocket.instances).toHaveLength(1);
    await FakeSocket.instances[0]!.authenticate();
    expect(intervals.size).toBe(1);

    await conn.connect();
    const [old, fresh] = FakeSocket.instances as [FakeSocket, FakeSocket];
    expect(old.closed).toBe(true);
    expect(old.onclose).toBeNull();
    expect(old.onmessage).toBeNull();
    expect(intervals.size).toBe(0);
    await fresh.authenticate();
    expect(intervals.size).toBe(1);
  });

  it("is idle only when no socket exists or is connecting", async () => {
    const { conn } = setup();
    expect(conn.idle()).toBe(true);
    const p = conn.connect();
    expect(conn.idle()).toBe(false);
    await p;
    expect(conn.idle()).toBe(false);
    FakeSocket.instances[0]!.serverClose(1006);
    expect(conn.idle()).toBe(true);
  });

  it("treats a server 4401 close as terminal and does not retry until reconnect()", async () => {
    for (const [code, status] of [
      [4401, "pairing failed: wrong pairing code"],
    ] as const) {
      const { conn, statuses, timeouts, isHalted } = setup();
      await conn.connect();
      FakeSocket.instances.at(-1)!.serverClose(code);
      expect(statuses.at(-1)).toBe(status);
      expect(timeouts.size).toBe(0);
      expect(isHalted()).toBe(true);
      const before = FakeSocket.instances.length;
      await conn.connect();
      expect(FakeSocket.instances).toHaveLength(before);
      await conn.reconnect();
      expect(isHalted()).toBe(false);
      expect(FakeSocket.instances).toHaveLength(before + 1);
    }
  });

  it("recovers on reconnect() even if the old socket fails while the halt is being cleared", async () => {
    const { conn, deps, isHalted } = setup();
    await conn.connect();
    const old = FakeSocket.instances[0]!;
    old.open();
    const clear = deps.setHalted;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    deps.setHalted = async (h) => {
      await clear(h);
      if (!h) await gate;
    };
    const saving = conn.reconnect();
    await old.challenge("A".repeat(32));
    release();
    await saving;
    expect(isHalted()).toBe(false);
    expect(FakeSocket.instances).toHaveLength(2);
  });

  it("retries after 4408 with capped backoff", async () => {
    const { conn, statuses, timeouts } = setup();
    await conn.connect();
    FakeSocket.instances[0]!.serverClose(4408);
    expect(statuses.at(-1)).toBe("pairing timed out");
    const delays: number[] = [];
    for (let i = 0; i < 7; i++) {
      const [id, t] = [...timeouts][0]!;
      delays.push(t.ms);
      timeouts.delete(id);
      t.fn();
      await Promise.resolve();
      await Promise.resolve();
      FakeSocket.instances.at(-1)!.serverClose(1006);
    }
    expect(delays).toEqual([1000, 2000, 4000, 8000, 16000, 20000, 20000]);
  });

  it("closes the socket when ready arrives before the server proved itself", async () => {
    const { conn, statuses } = setup();
    await conn.connect();
    const s = FakeSocket.instances[0]!;
    s.open();
    await s.receive({ type: "ready" });
    expect(s.closed).toBe(true);
    expect(statuses).not.toContain("connected");
  });

  it("halts without a retry when the server proves a different pairing code", async () => {
    const { conn, statuses, timeouts, isHalted } = setup();
    await conn.connect();
    const s = FakeSocket.instances[0]!;
    await s.challenge("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
    expect(s.closed).toBe(true);
    expect(isHalted()).toBe(true);
    expect(statuses.at(-1)).toBe("pairing failed: server did not prove the pairing code");
    expect(timeouts.size).toBe(0);
    expect(s.sent.map((f) => f["type"])).toEqual(["hello"]);
    const before = FakeSocket.instances.length;
    await conn.connect();
    expect(FakeSocket.instances).toHaveLength(before);
  });

  it("keeps the failure text after a client-side handshake fail", async () => {
    const { conn, statuses } = setup();
    await conn.connect();
    const s = FakeSocket.instances[0]!;
    s.open();
    await s.receive({ type: "ready" });
    expect(statuses.at(-1)).toBe("pairing failed: unexpected frame before challenge");
    expect(statuses).not.toContain("server not reachable");
  });

  it("treats a pairing code that does not decode to 20 bytes as invalid", async () => {
    const { conn, statuses } = setup({ secret: "====", instanceId: ID });
    await conn.connect();
    expect(statuses.at(-1)).toBe("pairing failed: invalid pairing code");
    expect(FakeSocket.instances).toHaveLength(0);
  });

  it("does not send a reply on a socket that is closing", async () => {
    const { conn } = setup();
    await conn.connect();
    const s = FakeSocket.instances[0]!;
    await s.authenticate();
    s.readyState = 2;
    await s.receive({ id: 1, method: "tabs_list", params: {} });
    expect(s.sent.map((f) => f["type"] ?? "reply")).toEqual(["hello", "auth"]);
  });

  it("sends instanceId and label in hello and reports connected as the label", async () => {
    const { conn, statuses } = setup({ secret: CODE, instanceId: ID, label: "Work" });
    await conn.connect();
    const s = FakeSocket.instances[0]!;
    await s.authenticate();
    expect(s.sent[0]).toMatchObject({ type: "hello", instanceId: "11111111-2222-3333-4444-555555555555", label: "Work" });
    expect(statuses.at(-1)).toBe("connected as Work");
  });

  it("omits label from hello and says plain connected when none is set", async () => {
    const { conn, statuses } = setup({ secret: CODE, instanceId: ID });
    await conn.connect();
    const s = FakeSocket.instances[0]!;
    await s.authenticate();
    expect(s.sent[0]).not.toHaveProperty("label");
    expect(statuses.at(-1)).toBe("connected");
  });

  it("retries a 4409 close at the capped delay instead of halting", async () => {
    const { conn, statuses, timeouts, isHalted } = setup();
    await conn.connect();
    FakeSocket.instances[0]!.serverClose(4409);
    expect(statuses.at(-1)).toBe("replaced by another connection with the same id; retrying");
    expect(isHalted()).toBe(false);
    expect([...timeouts.values()].map((t) => t.ms)).toEqual([20_000]);
  });

  it("stays non-idle after 4409 until the retry fires, so the keepalive cannot bypass it", async () => {
    const { conn, timeouts } = setup();
    await conn.connect();
    FakeSocket.instances[0]!.serverClose(4409);
    expect(conn.idle()).toBe(false);
    const [id, t] = [...timeouts][0]!;
    timeouts.delete(id);
    t.fn();
    await Promise.resolve();
    await Promise.resolve();
    expect(FakeSocket.instances).toHaveLength(2);
    expect(conn.idle()).toBe(false);
  });
});
