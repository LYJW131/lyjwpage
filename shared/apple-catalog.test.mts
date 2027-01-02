import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { installAppleCache } from "@shared/apple-cache";
import {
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

test("resolveCatalogAlbumTracks 跨店面回退并解析曲目字段", async () => {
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
    if (url.includes("/catalog/jp/albums/1001/tracks")) {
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
            },
          },
        ],
      });
    }
    return new Response("unexpected", { status: 500 });
  }) as typeof fetch;

  const tracks = await resolveCatalogAlbumTracks("1001", "cn");
  assert.equal(tracks.length, 1);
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
  });
  assert.equal(seenUrls[0], "https://amp-api.music.apple.com/v1/catalog/cn/albums/1001/tracks");
  assert.equal(seenUrls[1], "https://amp-api.music.apple.com/v1/catalog/jp/albums/1001/tracks");
  assert.equal(seenHeaders[0]?.get("authorization"), "Bearer web-jwt");
  assert.equal(seenHeaders[0]?.get("origin"), "https://music.apple.com");
  assert.equal(seenHeaders[0]?.get("media-user-token"), null);
});

test("resolveCatalogSongs 保留输入顺序与重复并补齐跨区曲目", async () => {
  installWebTokenCache();

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("/catalog/cn/songs?ids=22,11")) {
      return Response.json({
        data: [
          { id: "11", attributes: { name: "CN Song", artistName: "A", albumName: "Al", durationInMillis: 120_000 } },
        ],
      });
    }
    if (url.includes("/catalog/jp/songs?ids=22")) {
      return Response.json({
        data: [
          { id: "22", attributes: { name: "JP Song", artistName: "B", albumName: "Bl", durationInMillis: 180_000 } },
        ],
      });
    }
    return new Response("unexpected", { status: 404 });
  }) as typeof fetch;

  const tracks = await resolveCatalogSongs(["22", "11", "22"], "cn");
  assert.deepEqual(tracks.map((t) => [t.id, t.name, t.storefront]), [
    ["22", "JP Song", "jp"],
    ["11", "CN Song", "cn"],
    ["22", "JP Song", "jp"],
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
