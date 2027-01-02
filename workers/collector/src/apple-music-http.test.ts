import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { catalogAlbumCacheKey, catalogSongAlbumCacheKey } from "@shared/apple-catalog";
import { lyricsCacheKey } from "@shared/lyrics";

import { serveAppleLookup, serveAppleMusic } from "./apple-music-http";
import type { Env } from "./env";
import { isPlayableTrackAllowed, recordPlayableTrackIds, resetAllowlistCacheForTest } from "./player-allowlist";
import { PREFETCH_KEY_URI } from "./player-proxy";
import { installCollectorPorts } from "./ports";
import { bindEnv, unbindEnvForTests } from "./runtime";
import { MemoryKv } from "./testing/memory-kv";
import { sqliteAllowlistNamespace } from "./testing/sqlite-allowlist";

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

test("player key proxy forwards via HIRO_MANAGER Service Binding with visitor IP and blocks non-key routes", async () => {
  const bindingCalls: Array<{ url: string; clientIp: string | null }> = [];
  const env = {
    ...gatewayEnv(),
    HIRO_MANAGER: {
      fetch: async (input: RequestInfo | URL) => {
        const req = input instanceof Request ? input : new Request(input);
        bindingCalls.push({ url: req.url, clientIp: req.headers.get("X-Hiro-Client-IP") });
        return Response.json({ code: 0, msg: "SUCCESS", data: { arch: "aes128cbc", key: "k", iv: "v" } });
      },
    },
  } as unknown as Env;

  const keyRes = await serveAppleMusic(
    new Request(`${SITE}/api/player/key?adamId=12345&uri=skd://itunes.apple.com/P1/s1/e1&format=x86&region=JP`, {
      headers: { Origin: SITE, "CF-Connecting-IP": "203.0.113.42" },
    }),
    env,
  );
  assert.equal(keyRes.status, 200);
  assert.equal(keyRes.headers.get("Access-Control-Allow-Origin"), SITE);
  assert.equal(keyRes.headers.get("Cache-Control"), "private, max-age=300");
  assert.deepEqual(bindingCalls[0], {
    url: "https://hiro-manager.internal/key?adamId=12345&uri=skd%3A%2F%2Fitunes.apple.com%2FP1%2Fs1%2Fe1&format=aes128cbc&region=jp",
    clientIp: "203.0.113.42",
  });

  // 禁止 MV 密钥、外域、非 GET，以及 /status /m3u8 /classic /admin 等已收敛路由
  assert.equal(
    (await serveAppleMusic(
      new Request(`${SITE}/api/player/key?adamId=12345&uri=skd://x&kind=mv`, { headers: { Origin: SITE } }),
      env,
    )).status,
    403,
  );
  assert.equal(
    (await serveAppleMusic(
      new Request(`${SITE}/api/player/key?adamId=12345&uri=skd://x`, { headers: { Origin: "https://evil.example" } }),
      env,
    )).status,
    403,
  );
  assert.equal(
    (await serveAppleMusic(
      new Request(`${SITE}/api/player/key?adamId=12345&uri=skd://x`, { method: "POST", headers: { Origin: SITE } }),
      env,
    )).status,
    405,
  );
  for (const dropped of ["/api/player/status", "/api/player/m3u8?adamId=1", "/api/player/classic?adamId=1", "/api/player/admin"]) {
    assert.equal(
      (await serveAppleMusic(new Request(`${SITE}${dropped}`, { headers: { Origin: SITE } }), env)).status,
      404,
    );
  }

  const unconfigured = await serveAppleMusic(
    new Request(`${SITE}/api/player/key?adamId=12345&uri=skd://x`, { headers: { Origin: SITE } }),
    { ...gatewayEnv(), HIRO_MANAGER_URL: "https://hm.amdl.dev" } as Env,
  );
  assert.equal(unconfigured.status, 503);

  const limitedEnv = {
    ...gatewayEnv(),
    ALLOWED_ORIGINS: `${SITE},https://lyjw131.com`,
    HIRO_MANAGER: {
      fetch: async () =>
        new Response(JSON.stringify({ code: 429, msg: "busy" }), {
          status: 429,
          headers: { "Content-Type": "application/json; charset=utf-8", "Retry-After": "8" },
        }),
    },
  } as unknown as Env;
  const limited = await serveAppleMusic(
    new Request(`${SITE}/api/player/key?adamId=12345&uri=skd://x`, {
      headers: { Origin: "https://lyjw131.com" },
    }),
    limitedEnv,
  );
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("Access-Control-Allow-Origin"), "https://lyjw131.com");
  assert.equal(limited.headers.get("Retry-After"), "8");
  assert.equal(limited.headers.get("Access-Control-Expose-Headers"), "Retry-After");
  assert.equal(limited.headers.get("Cache-Control"), "no-store");
});

test("player key proxy falls back to local loopback HIRO_MANAGER_URL for dev", async () => {
  const upstreamCalls: Array<{ url: string; clientIp: string | null }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const headers = new Headers(init?.headers);
    upstreamCalls.push({ url, clientIp: headers.get("X-Hiro-Client-IP") });
    return Response.json({ code: 0, msg: "SUCCESS", data: { arch: "aes128cbc", key: "k", iv: "v" } });
  }) as typeof fetch;

  const env = {
    ...gatewayEnv(),
    HIRO_MANAGER_URL: "http://127.0.0.1:18789",
  } as Env;

  const res = await serveAppleMusic(
    new Request("http://localhost:8788/api/player/key?adamId=999&uri=skd://itunes.apple.com/P9/s1/e1&region=cn", {
      headers: { Origin: "http://localhost:3211" },
    }),
    env,
  );
  assert.equal(res.status, 200);
  assert.deepEqual(upstreamCalls[0], {
    url: "http://127.0.0.1:18789/key?adamId=999&uri=skd%3A%2F%2Fitunes.apple.com%2FP9%2Fs1%2Fe1&format=aes128cbc&region=cn",
    clientIp: null,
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

test("player key proxy enforces homepage DO allowlist, /api/catalog attaches prefetchKey, and song-album only enrolls allowlisted songs", async () => {
  resetAllowlistCacheForTest();
  const kv = new MemoryKv();
  const { ns } = sqliteAllowlistNamespace();
  await recordPlayableTrackIds(ns, ["12345"]);

  const hmCalls: string[] = [];
  const env = {
    ...gatewayEnv(),
    APPLE_CACHE: kv.asKv(),
    CRON_SLOTS: ns,
    HIRO_MANAGER: {
      fetch: async (input: RequestInfo | URL) => {
        const req = input instanceof Request ? input : new Request(input);
        hmCalls.push(req.url);
        return Response.json({
          code: 0,
          msg: "SUCCESS",
          data: { arch: "aes128cbc", key: "AAAAAAAAAAAAAAAAAAAAAA==", iv: "BBBBBBBBBBBBBBBBBBBBBB==" },
        });
      },
    },
  } as unknown as Env;

  const blocked = await serveAppleMusic(
    new Request(`${SITE}/api/player/key?adamId=99999&uri=skd://itunes.apple.com/P9/s1/e1`, {
      headers: { Origin: SITE },
    }),
    env,
  );
  assert.equal(blocked.status, 403);
  assert.equal(hmCalls.length, 0);

  const prefetchOk = await serveAppleMusic(
    new Request(`${SITE}/api/player/key?adamId=0&uri=${encodeURIComponent(PREFETCH_KEY_URI)}`, {
      headers: { Origin: SITE },
    }),
    env,
  );
  assert.equal(prefetchOk.status, 200);

  const allowedOk = await serveAppleMusic(
    new Request(`${SITE}/api/player/key?adamId=12345&uri=skd://itunes.apple.com/P1/s1/e1`, {
      headers: { Origin: SITE },
    }),
    env,
  );
  assert.equal(allowedOk.status, 200);
  assert.equal(hmCalls.length, 2);

  await kv.put(
    `lyjwpage:${catalogAlbumCacheKey("555", "cn")}`,
    JSON.stringify([
      {
        id: "12345",
        name: "Song 1",
        artistName: "Artist",
        albumName: "Album",
        durationMs: 180_000,
        artworkUrl: null,
        url: null,
        hasLyrics: true,
        storefront: "cn",
        enhancedHls: "https://cdn.example/master.m3u8",
      },
      {
        id: "12346",
        name: "Song 2",
        artistName: "Artist",
        albumName: "Album",
        durationMs: 190_000,
        artworkUrl: null,
        url: null,
        hasLyrics: true,
        storefront: "cn",
        enhancedHls: "https://cdn.example/master2.m3u8",
      },
    ]),
  );
  bindEnv(env);
  const catalogRes = await serveAppleLookup(new Request(`${SITE}/api/catalog?kind=album&id=555&sf=cn`));
  assert.equal(catalogRes.status, 200);
  const catalogBody = (await catalogRes.json()) as {
    tracks: Array<{ id: string }>;
    prefetchKey?: { uri: string; arch: string; key: string; iv: string };
  };
  assert.equal(catalogBody.tracks.length, 2);
  assert.deepEqual(catalogBody.prefetchKey, {
    uri: PREFETCH_KEY_URI,
    arch: "aes128cbc",
    key: "AAAAAAAAAAAAAAAAAAAAAA==",
    iv: "BBBBBBBBBBBBBBBBBBBBBB==",
  });

  await kv.put(
    `lyjwpage:${catalogSongAlbumCacheKey("12345", "cn")}`,
    JSON.stringify({ id: "555", title: "Album", artist: "Artist", artwork: null, link: "https://music.apple.com/cn/album/a/555", palette: [], durationMs: null }),
  );
  await kv.put(
    `lyjwpage:${catalogSongAlbumCacheKey("99999", "cn")}`,
    JSON.stringify({ id: "777", title: "Foreign", artist: "Other", artwork: null, link: "https://music.apple.com/cn/album/f/777", palette: [], durationMs: null }),
  );
  await kv.put(
    `lyjwpage:${catalogAlbumCacheKey("777", "cn")}`,
    JSON.stringify([{ id: "77701", name: "Foreign Track", artistName: "Other", albumName: "Foreign", durationMs: 180_000, artworkUrl: null, url: null, hasLyrics: false, storefront: "cn", enhancedHls: null }]),
  );

  assert.equal((await serveAppleLookup(new Request(`${SITE}/api/catalog?kind=song-album&id=12345&sf=cn`))).status, 200);
  assert.equal(await isPlayableTrackAllowed(ns, "12346"), true);

  assert.equal((await serveAppleLookup(new Request(`${SITE}/api/catalog?kind=song-album&id=99999&sf=cn`))).status, 200);
  assert.equal(await isPlayableTrackAllowed(ns, "77701"), false);
});
