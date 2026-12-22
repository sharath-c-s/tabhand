import { describe, expect, it } from "vitest";
import { base32Decode } from "../src/shared/base32.js";
import { createHandshake, hmacHex } from "../src/shared/handshake.js";

const secret = base32Decode("ABCDEFGHIJKLMNOPQRSTUVWXYZ234567");
const nonce = "0123456789abcdef0123456789abcdef";
const ident = { instanceId: "11111111-2222-3333-4444-555555555555", label: "Work" };

const goodChallenge = async () => ({
  type: "challenge",
  serverNonce: "feedfeedfeedfeedfeedfeedfeedfeed",
  serverProof: await hmacHex(secret, "server:" + nonce),
});

describe("client handshake", () => {
  it("puts instanceId and label in hello, omitting an empty label", () => {
    expect(createHandshake(secret, nonce, ident).hello).toEqual({ type: "hello", clientNonce: nonce, ...ident });
    expect(createHandshake(secret, nonce, { instanceId: ident.instanceId, label: "" }).hello).toEqual({
      type: "hello",
      clientNonce: nonce,
      instanceId: ident.instanceId,
    });
  });

  it("fails on ready before any challenge", async () => {
    const hs = createHandshake(secret, nonce, ident);
    expect(await hs.step({ type: "ready" })).toMatchObject({ action: "fail" });
  });

  it("fails on a bad serverProof", async () => {
    const hs = createHandshake(secret, nonce, ident);
    const c = { ...(await goodChallenge()), serverProof: "00".repeat(32) };
    expect(await hs.step(c)).toMatchObject({ action: "fail", reason: expect.stringContaining("prove") });
    expect(await hs.step({ type: "ready" })).toMatchObject({ action: "fail" });
  });

  it("sends auth for a good challenge, then authes on ready", async () => {
    const hs = createHandshake(secret, nonce, ident);
    const c = await goodChallenge();
    const sent = await hs.step(c);
    expect(sent).toEqual({
      action: "send",
      frame: { type: "auth", clientProof: await hmacHex(secret, "client:" + c.serverNonce) },
    });
    expect(await hs.step({ type: "ready" })).toEqual({ action: "authed" });
  });

  it("fails on a duplicate challenge", async () => {
    const hs = createHandshake(secret, nonce, ident);
    const c = await goodChallenge();
    const [first, second] = await Promise.all([hs.step(c), hs.step(c)]);
    expect(second).toMatchObject({ action: "fail", reason: "duplicate challenge" });
    expect(first).toMatchObject({ action: "fail" });
    const hs2 = createHandshake(secret, nonce, ident);
    await hs2.step(c);
    expect(await hs2.step(c)).toMatchObject({ action: "fail" });
  });

  it("makes a concurrent failure terminal for the in-flight step and later frames", async () => {
    const hs = createHandshake(secret, nonce, ident);
    const c = await goodChallenge();
    const results = await Promise.all([hs.step(c), hs.step({ type: "garbage" })]);
    expect(results.map((r) => r.action)).toEqual(["fail", "fail"]);
    expect(await hs.step({ type: "ready" })).toMatchObject({ action: "fail" });
  });

  it("fails on garbage frames", async () => {
    expect(await createHandshake(secret, nonce, ident).step(undefined)).toMatchObject({ action: "fail" });
  });
});
