import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { installAppleCache } from "@shared/apple-cache";
import {
  catalogAlbumCacheKey,
  catalogPlaylistCacheKey,
  normalizeStorefront,
  resolveCatalogAlbumTracks,
  resolveCatalogSongAlbum,
  resolveCatalogSongs,
} from "@shared/apple-catalog";
import { invalidateWebToken } from "@shared/apple-web-token";

const originalFetch = globalThis.fetch;

function installWebTokenCache(token = "web-jwt") {
  const values = new Map<string, string>([
    ["lyjwpage:apple-web-token", JSON.stringify({ token, expiresAt: Date.now() + 3_600_000 })],
  ]);
  const kv = {
    async get(key: string) {
      return values.get(key) ?? null;
    },
    async put(key: string, value: string) {
      values.set(key, value);
    },
    async delete(key: string) {
      values.delete(key);
    },
  };
  installAppleCache(() => kv);
}

afterEach(async () => {
  globalThis.fetch = originalFetch;
  await invalidateWebToken("web-jwt");
  installAppleCache(null);
});

test("normalizeStorefront 规范合法店面并回退默认值", () => {
  assert.equal(normalizeStorefront("JP"), "jp");
  assert.equal(normalizeStorefront(" us "), "us");
  assert.equal(normalizeStorefront("invalid", "jp"), "jp");
  assert.equal(normalizeStorefront(null, "cn"), "cn");
});

test("resolveCatalogAlbumTracks 跨店面回退、保留分页 extend=extendedAssetUrls 并解析 enhancedHls", async () => {
  const seenUrls: string[] = [];
  const seenHeaders: Headers[] = [];
  installWebTokenCache();

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    seenUrls.push(url);
    seenHeaders.push(new Headers(init?.headers));
    if (url.includes("/catalog/cn/albums/1001/tracks")) {
      return new Response("not found", { status: 404 });
    }
    if (url === "https://amp-api.music.apple.com/v1/catalog/jp/albums/1001/tracks?extend=extendedAssetUrls") {
      return Response.json({
        data: [
          {
            id: "2001",
            attributes: {
              name: "Track One",
              artistName: "Artist",
              albumName: "Album",
              durationInMillis: 195_400,
              artwork: { url: "https://is1-ssl.mzstatic.com/{w}x{h}.jpg" },
              url: "https://music.apple.com/jp/album/album/1001?i=2001",
              hasLyrics: true,
              extendedAssetUrls: {
                enhancedHls: "https://play.itunes.apple.com/WebObjects/MZPlay.woa/hls/2001/master.m3u8",
              },
            },
          },
        ],
        next: "/v1/catalog/jp/albums/1001/tracks?offset=1",
      });
    }
    if (url === "https://amp-api.music.apple.com/v1/catalog/jp/albums/1001/tracks?offset=1&extend=extendedAssetUrls") {
      return Response.json({
        data: [
          {
            id: "2002",
            attributes: {
              name: "Track Two",
              artistName: "Artist",
              albumName: "Album",
              durationInMillis: 180_000,
              hasLyrics: false,
            },
          },
        ],
      });
    }
    return new Response("unexpected", { status: 500 });
  }) as typeof fetch;

  const tracks = await resolveCatalogAlbumTracks("1001", "cn");
  assert.equal(tracks.length, 2);
  assert.deepEqual(tracks[0], {
    id: "2001",
    name: "Track One",
    artistName: "Artist",
    albumName: "Album",
    durationMs: 195_400,
    artworkUrl: "https://is1-ssl.mzstatic.com/{w}x{h}.jpg",
    url: "https://music.apple.com/jp/album/album/1001?i=2001",
    hasLyrics: true,
    storefront: "jp",
    enhancedHls: "https://play.itunes.apple.com/WebObjects/MZPlay.woa/hls/2001/master.m3u8",
  });
  assert.equal(tracks[1]?.id, "2002");
  assert.equal(tracks[1]?.enhancedHls, null);
  assert.deepEqual(seenUrls, [
    "https://amp-api.music.apple.com/v1/catalog/cn/albums/1001/tracks?extend=extendedAssetUrls",
    "https://amp-api.music.apple.com/v1/catalog/jp/albums/1001/tracks?extend=extendedAssetUrls",
    "https://amp-api.music.apple.com/v1/catalog/jp/albums/1001/tracks?offset=1&extend=extendedAssetUrls",
  ]);
  assert.equal(seenHeaders[0]?.get("authorization"), "Bearer web-jwt");
  assert.equal(seenHeaders[0]?.get("origin"), "https://music.apple.com");
  assert.equal(seenHeaders[0]?.get("media-user-token"), null);
  assert.equal(catalogAlbumCacheKey("1001", "cn"), "catalog:album:v2:cn:1001");
  assert.equal(catalogPlaylistCacheKey("pl.abc", "jp"), "catalog:playlist:v2:jp:pl.abc");
});

test("resolveCatalogSongs 保留输入顺序与重复、携带 extend=extendedAssetUrls 并补齐跨区曲目", async () => {
  installWebTokenCache();

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === "https://amp-api.music.apple.com/v1/catalog/cn/songs?ids=22,11&extend=extendedAssetUrls") {
      return Response.json({
        data: [
          {
            id: "11",
            attributes: {
              name: "CN Song",
              artistName: "A",
              albumName: "Al",
              durationInMillis: 120_000,
              extendedAssetUrls: { enhancedHls: "https://cdn.example/11.m3u8" },
            },
          },
        ],
      });
    }
    if (url === "https://amp-api.music.apple.com/v1/catalog/jp/songs?ids=22&extend=extendedAssetUrls") {
      return Response.json({
        data: [
          {
            id: "22",
            attributes: {
              name: "JP Song",
              artistName: "B",
              albumName: "Bl",
              durationInMillis: 180_000,
              playParams: { catalogId: "2200" },
              extendedAssetUrls: { enhancedHls: "https://cdn.example/22.m3u8" },
            },
          },
        ],
      });
    }
    return new Response("unexpected", { status: 404 });
  }) as typeof fetch;

  const tracks = await resolveCatalogSongs(["22", "11", "22"], "cn");
  assert.deepEqual(tracks.map((t) => [t.id, t.requestedId ?? null, t.name, t.storefront, t.enhancedHls]), [
    ["2200", "22", "JP Song", "jp", "https://cdn.example/22.m3u8"],
    ["11", null, "CN Song", "cn", "https://cdn.example/11.m3u8"],
    ["2200", "22", "JP Song", "jp", "https://cdn.example/22.m3u8"],
  ]);
});

test("resolveCatalogSongAlbum 解析单曲所属专辑", async () => {
  installWebTokenCache();

  globalThis.fetch = (async () =>
    Response.json({
      data: [
        {
          id: "3001",
          attributes: {
            name: "Single",
            artistName: "Singer",
            albumName: "EP",
            url: "https://music.apple.com/jp/album/ep/9001?i=3001",
            artwork: { url: "https://img/cover.jpg" },
          },
          relationships: {
            albums: {
              data: [
                {
                  id: "9001",
                  attributes: {
                    name: "EP",
                    artistName: "Singer",
                    url: "https://music.apple.com/jp/album/ep/9001",
                  },
                },
              ],
            },
          },
        },
      ],
    })) as typeof fetch;

  const album = await resolveCatalogSongAlbum("3001", "jp");
  assert.deepEqual(album, {
    id: "9001",
    title: "EP",
    artist: "Singer",
    artwork: "https://img/cover.jpg",
    link: "https://music.apple.com/jp/album/ep/9001",
    palette: [],
    durationMs: null,
  });
});
