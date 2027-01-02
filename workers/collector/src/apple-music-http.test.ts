import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { lyricsCacheKey } from "@shared/lyrics";

import { serveAppleLookup, serveAppleMusic } from "./apple-music-http";
import type { Env } from "./env";
import { installCollectorPorts } from "./ports";
import { bindEnv, unbindEnvForTests } from "./runtime";
import { MemoryKv } from "./testing/memory-kv";

installCollectorPorts();

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  unbindEnvForTests();
});

const SITE = "https://lyjw.me";
const LYRICS = `${SITE}/api/lyrics?song=1501`;

function gatewayEnv(forwarded: string[] = []): Env {
  return {
    ALLOWED_ORIGINS: SITE,
    APPLE_LOOKUPS: {
      fetch: async (request: Request) => {
        forwarded.push(request.url);
        return Response.json({ songId: "1501", lines: [] }, { headers: { "Cache-Control": "public, max-age=60, s-maxage=60" } });
      },
    },
  } as unknown as Env;
}

test("the gateway answers preflight, method and origin itself, then adds CORS around the cached lookup", async () => {
  const forwarded: string[] = [];
  const env = gatewayEnv(forwarded);
  const preflight = await serveAppleMusic(new Request(LYRICS, { method: "OPTIONS", headers: { Origin: SITE } }), env);
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("Access-Control-Allow-Origin"), SITE);
  assert.equal((await serveAppleMusic(new Request(LYRICS, { method: "POST", headers: { Origin: SITE } }), env)).status, 405);
  assert.equal((await serveAppleMusic(new Request(LYRICS, { headers: { Origin: "https://evil.example" } }), env)).status, 403);
  assert.deepEqual(forwarded, []);

  const response = await serveAppleMusic(new Request(LYRICS, { headers: { Origin: SITE } }), env);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), SITE);
  assert.equal(response.headers.get("Cache-Control"), "public, max-age=60, s-maxage=60");
  assert.deepEqual(await response.json(), { songId: "1501", lines: [] });
  assert.deepEqual(forwarded, [LYRICS]);
});

test("player proxy forwards allowlisted routes to hiro-manager with bearer auth and rejects disallowed origins or subpaths", async () => {
  const upstreamCalls: Array<{ url: string; auth: string | null }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const headers = new Headers(init?.headers);
    upstreamCalls.push({ url, auth: headers.get("Authorization") });
    return Response.json({ code: 0, msg: "SUCCESS", data: { ready: true, regions: ["cn", "jp"] } });
  }) as typeof fetch;

  const env = {
    ...gatewayEnv(),
    HIRO_MANAGER_URL: "https://hm.amdl.dev",
    HIRO_MANAGER_TOKEN: "hm_secret_token",
  } as Env;

  const statusRes = await serveAppleMusic(
    new Request(`${SITE}/api/player/status`, { headers: { Origin: SITE } }),
    env,
  );
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.headers.get("Access-Control-Allow-Origin"), SITE);
  assert.equal(statusRes.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(upstreamCalls[0], {
    url: "https://hm.amdl.dev/status",
    auth: "Bearer hm_secret_token",
  });

  const keyRes = await serveAppleMusic(
    new Request(`${SITE}/api/player/key?adamId=12345&uri=skd://itunes.apple.com/P1/s1/e1&format=x86&region=JP`, {
      headers: { Origin: SITE },
    }),
    env,
  );
  assert.equal(keyRes.status, 200);
  assert.equal(
    upstreamCalls[1]?.url,
    "https://hm.amdl.dev/key?adamId=12345&uri=skd%3A%2F%2Fitunes.apple.com%2FP1%2Fs1%2Fe1&format=aes128cbc&region=jp",
  );

  // 禁止 MV 密钥、外域、非 GET、以及非白名单路径（如 admin / license）
  assert.equal(
    (await serveAppleMusic(
      new Request(`${SITE}/api/player/key?adamId=12345&uri=skd://x&kind=mv`, { headers: { Origin: SITE } }),
      env,
    )).status,
    403,
  );
  assert.equal(
    (await serveAppleMusic(
      new Request(`${SITE}/api/player/status`, { headers: { Origin: "https://evil.example" } }),
      env,
    )).status,
    403,
  );
  assert.equal(
    (await serveAppleMusic(
      new Request(`${SITE}/api/player/status`, { method: "POST", headers: { Origin: SITE } }),
      env,
    )).status,
    405,
  );
  assert.equal(
    (await serveAppleMusic(
      new Request(`${SITE}/api/player/admin`, { headers: { Origin: SITE } }),
      env,
    )).status,
    404,
  );

  // 远端非回环地址缺 token 时拒绝转发
  const missingToken = await serveAppleMusic(
    new Request(`${SITE}/api/player/status`, { headers: { Origin: SITE } }),
    { ...env, HIRO_MANAGER_TOKEN: "" } as Env,
  );
  assert.equal(missingToken.status, 503);
});

test("player proxy allows local loopback hiro-manager without bearer token", async () => {
  const upstreamCalls: Array<{ url: string; auth: string | null }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const headers = new Headers(init?.headers);
    upstreamCalls.push({ url, auth: headers.get("Authorization") });
    return Response.json({ code: 0, msg: "SUCCESS", data: { m3u8: "https://cdn.example/master.m3u8" } });
  }) as typeof fetch;

  const env = {
    ...gatewayEnv(),
    HIRO_MANAGER_URL: "http://127.0.0.1:18789",
  } as Env;

  const res = await serveAppleMusic(
    new Request("http://localhost:8788/api/player/m3u8?adamId=999&region=cn", {
      headers: { Origin: "http://localhost:3211" },
    }),
    env,
  );
  assert.equal(res.status, 200);
  assert.deepEqual(upstreamCalls[0], {
    url: "http://127.0.0.1:18789/m3u8?adamId=999&region=cn",
    auth: null,
  });
});

test("the lookup entrypoint answers from APPLE_CACHE without the network and rejects bad input uncached", async () => {
  const kv = new MemoryKv();
  bindEnv({ APPLE_CACHE: kv.asKv() } as Env);
  await kv.put(`lyjwpage:${lyricsCacheKey("1501")}`, JSON.stringify({ lines: [{ startMs: 0, endMs: 1_000, text: "la" }] }));
  globalThis.fetch = (async () => { throw new Error("network disabled"); }) as typeof fetch;

  const hit = await serveAppleLookup(new Request(LYRICS));
  assert.equal(hit.status, 200);
  assert.match(hit.headers.get("Cache-Control") ?? "", /^public, max-age=\d+, s-maxage=\d+$/);
  assert.deepEqual(await hit.json(), { songId: "1501", lines: [{ startMs: 0, endMs: 1_000, text: "la" }] });

  const invalid = await serveAppleLookup(new Request(`${SITE}/api/lyrics?song=abc`));
  assert.equal(invalid.status, 400);
  assert.equal(invalid.headers.get("Cache-Control"), "no-store, no-cache, must-revalidate");

  const invalidCatalog = await serveAppleLookup(new Request(`${SITE}/api/catalog?kind=album&id=abc`));
  assert.equal(invalidCatalog.status, 400);
  assert.equal((await serveAppleLookup(new Request(`${SITE}/api/musickit/token`))).status, 404);
});
