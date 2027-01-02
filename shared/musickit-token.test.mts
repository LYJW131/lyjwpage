import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_TTL_SECONDS,
  MAX_TTL_SECONDS,
  ConfigError,
  type IssuedToken,
  issueApiDeveloperToken,
  pastHalfLife,
  resolveTtlSeconds,
} from "@shared/musickit-token";

async function generateKeyPair(): Promise<{ pem: string; publicKey: CryptoKey }> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const pkcs8 = new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer);
  const base64 = Buffer.from(pkcs8).toString("base64").replace(/(.{64})/g, "$1\n");
  return { pem: `-----BEGIN PRIVATE KEY-----\n${base64}\n-----END PRIVATE KEY-----\n`, publicKey: pair.publicKey };
}

function base64UrlDecode(text: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(Buffer.from(text.replace(/-/g, "+").replace(/_/g, "/"), "base64"));
}

function decodeJwt(token: string): { header: Record<string, unknown>; payload: Record<string, unknown>; signingInput: string; signature: Uint8Array<ArrayBuffer> } {
  const [header, payload, signature] = token.split(".");
  assert.ok(header && payload && signature, "JWT 应有三段");
  return {
    header: JSON.parse(Buffer.from(base64UrlDecode(header)).toString()),
    payload: JSON.parse(Buffer.from(base64UrlDecode(payload)).toString()),
    signingInput: `${header}.${payload}`,
    signature: base64UrlDecode(signature),
  };
}

test("resolveTtlSeconds：缺省 7 天，封顶半年，非法值回缺省", () => {
  assert.equal(resolveTtlSeconds({}), DEFAULT_TTL_SECONDS);
  assert.equal(resolveTtlSeconds({ MUSICKIT_TOKEN_TTL_SECONDS: "3600" }), 3600);
  assert.equal(resolveTtlSeconds({ MUSICKIT_TOKEN_TTL_SECONDS: "99999999" }), MAX_TTL_SECONDS);
  assert.equal(resolveTtlSeconds({ MUSICKIT_TOKEN_TTL_SECONDS: "-1" }), DEFAULT_TTL_SECONDS);
  assert.equal(resolveTtlSeconds({ MUSICKIT_TOKEN_TTL_SECONDS: "abc" }), DEFAULT_TTL_SECONDS);
});

test("pastHalfLife：中点之前不续，到中点就续", () => {
  const token: IssuedToken = { token: "", issuedAt: 1000, expiresAt: 1000 + 200 };
  assert.equal(pastHalfLife(token, 1099), false);
  assert.equal(pastHalfLife(token, 1100), true);
});

test("issueApiDeveloperToken：签出可验的 ES256 JWT、独立缓存、过半衰期重签、缺配置抛 ConfigError", async () => {
  const { pem, publicKey } = await generateKeyPair();
  const env = {
    APPLE_MUSIC_PRIVATE_KEY: pem,
    APPLE_MUSIC_TEAM_ID: "TEAM000000",
    APPLE_MUSIC_KEY_ID: "KEY0000000",
    MUSICKIT_TOKEN_TTL_SECONDS: "3600",
  };
  const cache = { current: null as IssuedToken | null };

  const issued = await issueApiDeveloperToken(env, { now: 1_700_000_000, cache });
  const { header, payload, signingInput, signature } = decodeJwt(issued.token);
  assert.deepEqual(header, { alg: "ES256", kid: "KEY0000000" });
  assert.deepEqual(payload, { iss: "TEAM000000", iat: 1_700_000_000, exp: 1_700_003_600 });
  assert.equal(signature.byteLength, 64);
  assert.ok(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, publicKey, signature, new TextEncoder().encode(signingInput)));

  assert.equal(await issueApiDeveloperToken(env, { now: 1_700_001_000, cache }), issued);

  const renewed = await issueApiDeveloperToken(env, { now: 1_700_001_800, cache });
  assert.notEqual(renewed, issued);
  assert.equal(renewed.issuedAt, 1_700_001_800);

  await assert.rejects(
    issueApiDeveloperToken({ ...env, APPLE_MUSIC_TEAM_ID: "" }, { cache: { current: null } }),
    (error: unknown) => error instanceof ConfigError && error.hint === "没有配置 APPLE_MUSIC_TEAM_ID",
  );
  await assert.rejects(
    issueApiDeveloperToken({ ...env, APPLE_MUSIC_KEY_ID: "" }, { cache: { current: null } }),
    (error: unknown) => error instanceof ConfigError && error.hint === "没有配置 APPLE_MUSIC_KEY_ID",
  );
});
