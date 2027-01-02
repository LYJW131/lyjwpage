import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { installAppleCache } from "@shared/apple-cache";
import { installAppleMusicAuth } from "@shared/apple-music-auth";
import { invalidateWebToken } from "@shared/apple-web-token";
import { resolveLyrics } from "@shared/lyrics";

const originalFetch = globalThis.fetch;
const originalStorefront = process.env.APPLE_MUSIC_STOREFRONT;

const SAMPLE_TTML =
  `<tt xmlns="http://www.w3.org/ns/ttml" xmlns:itunes="http://music.apple.com/lyric-ttml-internal" ` +
  `xmlns:ttm="http://www.w3.org/ns/ttml#metadata" itunes:timing="Line">` +
  `<body><div><p begin="1.000" end="3.000">Hello World</p></div></body></tt>`;

function installWebTokenCache(token = "web-jwt") {
  const values = new Map<string, string>([
    ["lyjwpage:apple-web-token", JSON.stringify({ token, expiresAt: Date.now() + 3_600_000 })],
  ]);
  installAppleCache(() => ({
    async get(key: string) {
      return values.get(key) ?? null;
    },
    async put(key: string, value: string) {
      values.set(key, value);
    },
    async delete(key: string) {
      values.delete(key);
    },
  }));
}

afterEach(async () => {
  globalThis.fetch = originalFetch;
  if (originalStorefront === undefined) delete process.env.APPLE_MUSIC_STOREFRONT;
  else process.env.APPLE_MUSIC_STOREFRONT = originalStorefront;
  await invalidateWebToken("web-jwt");
  installAppleMusicAuth(null);
  installAppleCache(null);
});

test("resolveLyrics 跨区店面跳过本区 Media-User-Token 并直接走 wrapper 歌词回退", async () => {
  process.env.APPLE_MUSIC_STOREFRONT = "cn";
  installWebTokenCache();

  let ampCalls = 0;
  const wrapperCalls: Array<{ songId: string; sf?: string }> = [];
  globalThis.fetch = (async () => {
    ampCalls += 1;
    return new Response("should not call amp-api with CN user token", { status: 403 });
  }) as typeof fetch;

  installAppleMusicAuth({
    credentials: async () => ({
      ok: true,
      credentials: { musicUserToken: "cn-mut", receivedAt: Date.now() },
    }),
    wrapperLyrics: async (songId, storefront) => {
      wrapperCalls.push({ songId, sf: storefront });
      return SAMPLE_TTML;
    },
  });

  const result = await resolveLyrics("123456", "jp");
  assert.equal(ampCalls, 0);
  assert.deepEqual(wrapperCalls, [{ songId: "123456", sf: "jp" }]);
  assert.equal(result.lines.length, 1);
  assert.equal(result.lines[0]?.text, "Hello World");
});

test("resolveLyrics 本区凭据被 403 拒绝时回退 wrapper 而不是直接抛错", async () => {
  process.env.APPLE_MUSIC_STOREFRONT = "cn";
  installWebTokenCache();

  globalThis.fetch = (async () => new Response("forbidden", { status: 403 })) as typeof fetch;

  installAppleMusicAuth({
    credentials: async () => ({
      ok: true,
      credentials: { musicUserToken: "expired-cn-mut", receivedAt: Date.now() },
    }),
    wrapperLyrics: async () => SAMPLE_TTML,
  });

  const result = await resolveLyrics("654321", "cn");
  assert.equal(result.lines.length, 1);
  assert.equal(result.lines[0]?.text, "Hello World");
});
