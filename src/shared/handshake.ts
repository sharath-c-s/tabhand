import { challenge, ready } from "./protocol.js";

export type HandshakeStep =
  | { action: "send"; frame: unknown }
  | { action: "authed" }
  | { action: "fail"; reason: string };

export interface ClientHandshake {
  readonly hello: { type: "hello"; clientNonce: string; instanceId: string; label?: string | undefined };
  /** Feed every frame received before auth; any frame the protocol does not expect fails the handshake. */
  step(frame: unknown): Promise<HandshakeStep>;
}

const hex = (buf: ArrayBuffer): string =>
  [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

export async function hmacHex(secret: Uint8Array<ArrayBuffer>, msg: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(msg)));
}

export function randomHex(bytes: number): string {
  return hex(crypto.getRandomValues(new Uint8Array(bytes)).buffer);
}

export function createHandshake(
  secret: Uint8Array<ArrayBuffer>,
  clientNonce: string,
  identity: { instanceId: string; label?: string | undefined },
): ClientHandshake {
  // "verifying" is entered synchronously so a frame arriving mid-HMAC cannot slip through.
  let state: "challenge" | "verifying" | "ready" | "done" | "failed" = "challenge";
  const fail = (reason: string): HandshakeStep => {
    state = "failed";
    return { action: "fail", reason };
  };

  return {
    hello: {
      type: "hello",
      clientNonce,
      instanceId: identity.instanceId,
      label: identity.label || undefined,
    },
    async step(frame) {
      if (state === "failed") return { action: "fail", reason: "handshake already failed" };
      if (state === "challenge") {
        const c = challenge.safeParse(frame);
        if (!c.success) return fail("unexpected frame before challenge");
        state = "verifying";
        const expected = await hmacHex(secret, "server:" + clientNonce);
        if (state !== "verifying") return fail("handshake aborted");
        if (c.data.serverProof !== expected) return fail("server did not prove the pairing code");
        const clientProof = await hmacHex(secret, "client:" + c.data.serverNonce);
        if (state !== "verifying") return fail("handshake aborted");
        state = "ready";
        return { action: "send", frame: { type: "auth", clientProof } };
      }
      if (state === "ready" && ready.safeParse(frame).success) {
        state = "done";
        return { action: "authed" };
      }
      return fail(state === "verifying" ? "duplicate challenge" : "unexpected frame during handshake");
    },
  };
}
