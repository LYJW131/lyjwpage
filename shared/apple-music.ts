import { readAppleMusicCredentials } from "@shared/apple-music-auth";
import {
  catalogSearchTerms,
  extractEnhancedHls,
  normalizeForMatch,
  pickCatalogHit,
  type CatalogSong,
} from "@shared/apple-music-lookup";
import { cached } from "@shared/apple-cache";
import {
  AMP_API_ORIGIN,
  APPLE_UPSTREAM_TIMEOUT_MS,
  APPLE_WEB_USER_AGENT,
  ampFetch,
  AppleUpstreamError,
  getWebToken,
  invalidateWebToken,
} from "@shared/apple-web-token";
import { parseAppleMusicUrl } from "@shared/motion-artwork-url";
import type { LocalNowPlaying } from "@shared/types";
import { createHash } from "node:crypto";

export type Credentials = {
  webToken: string;
  userToken: string;
};

export function appleStorefront(): string {
  return (process.env.APPLE_MUSIC_STOREFRONT?.trim() || "cn").toLowerCase();
}

export async function resolveCredentials(): Promise<Credentials> {
  const result = await readAppleMusicCredentials();
  if (!result.ok) {
    throw new Error(
      result.reason === "storage-unreachable"
        ? "读不到 Apple Music 凭据 —— Storage 连不上，凭据本身可能还在"
        : "没有收到 Mac 上报器的 Apple Music 凭据 —— 在上报器的设置里授权 Apple Music",
    );
  }
  return {
    webToken: await getWebToken(),
    userToken: result.credentials.musicUserToken,
  };
}

export async function appleFetchRaw<T>(url: string, credentials: Credentials): Promise<T> {
  const response = await fetch(url, {
    headers: {
      Authorization: `Bearer ${credentials.webToken}`,
      "Media-User-Token": credentials.userToken,
      Origin: "https://music.apple.com",
      "User-Agent": APPLE_WEB_USER_AGENT,
      Accept: "application/json",
    },
    cache: "no-store",
    signal: AbortSignal.timeout(APPLE_UPSTREAM_TIMEOUT_MS),
  });

  if (!response.ok) {
    const body = (await response.text()).slice(0, 300);
    // 401 是公开 Web JWT 过期或被拒（清缓存待重抓），403 是 Mac 推来的 user token 不再有效。
    if (response.status === 401) {
      await invalidateWebToken(credentials.webToken);
      throw new Error(`Apple Music 拒绝了公开 Web JWT（401，已清除缓存待重抓）：${body}`);
    }
    if (response.status === 403) {
      throw new Error(`Media-User-Token 已失效，需要在 Mac 上报器里重新授权 Apple Music（403）：${body}`);
    }
    throw new Error(`Apple Music 返回 ${response.status}：${body}`);
  }

  return (await response.json()) as T;
}

// 跨区目录查只带公开 Web JWT：附带本区 Media-User-Token 在非本区店面会被 Apple 拒成 403。
async function appleFetchCatalog<T>(url: string, webToken: string): Promise<T | null> {
  try {
    return await ampFetch<T>(url, webToken, { Accept: "application/json" });
  } catch (error) {
    if (error instanceof AppleUpstreamError && error.status === 404) return null;
    throw error;
  }
}

const TRACK_LINK_TTL_MS = 30 * 24 * 60 * 60 * 1000;
// 新歌发行当天目录常搜不到、歌词也常晚几天才上，「没查到」「没歌词」不是定论，短存。
const TRACK_MISS_TTL_MS = 7 * 24 * 60 * 60 * 1000;
// 同一曲目可能在多个专辑中重复收录；截短候选会漏掉正确版本。
const SEARCH_LIMIT = 25;
const CATALOG_SONG_ID_REGEX = /^\d{1,20}$/;
const STOREFRONT_REGEX = /^[a-z]{2}$/;

export type TrackLookup = {
  link: string;
  artwork: string | null;
  id: string | null;
  songId: string | null;
  hasLyrics: boolean;
  enhancedHls?: string | null;
  storefront?: string;
};

// 专辑名必须进 key：同名同艺人但不同专辑是完全不同的链接
// 缓存形状或匹配策略变化必须换键；旧字符串的 .link 是内建方法，不能当作新对象读取。
export function trackLookupTtlMs(lookup: TrackLookup): number {
  return lookup.link && lookup.hasLyrics ? TRACK_LINK_TTL_MS : TRACK_MISS_TTL_MS;
}

// KV 键上限 512 字节（还要加存储前缀）；超长的歌名换成摘要，否则写不进 KV、每次都重查。
const TRACK_LOOKUP_IDENTITY_MAX_BYTES = 320;

export function trackLookupCacheKey(track: { title: string | null; artist: string | null; album: string | null }): string {
  const identity = [track.title, track.artist, track.album].map(normalizeForMatch).join(":");
  const fitted = new TextEncoder().encode(identity).length <= TRACK_LOOKUP_IDENTITY_MAX_BYTES
    ? identity
    : `sha256=${createHash("sha256").update(identity).digest("hex")}`;
  return "apple-music:track-lookup:v12:" + fitted;
}

export function trackIdLookupCacheKey(songId: string, storefront = appleStorefront()): string {
  return `apple-music:track-id-lookup:v2:${storefront.toLowerCase()}:${songId}`;
}

type TrackIdentity = { title: string | null; artist: string | null; album: string | null };

export type TrackLookupInput = TrackIdentity & {
  source?: LocalNowPlaying["source"];
  trackId?: string | null;
  storefront?: string | null;
};

export function trackLookupFallback(track: TrackIdentity): TrackLookup {
  if (!track.title) return { link: "", artwork: null, id: null, songId: null, hasLyrics: false };
  const terms = catalogSearchTerms(track.title, track.artist, track.album);
  const link = `https://music.apple.com/search?term=${encodeURIComponent(terms.at(-1) ?? track.title)}`;
  return { link, artwork: null, id: null, songId: null, hasLyrics: false };
}

// 只有播放器（Ringo，source 为 mac / omarchy）报的纯数字 trackId 是 Apple Music 目录单曲 ID；
// Mac Hub（apple-music）和 HomePod 的 trackId 不是目录 ID，资料库私有 ID（i.xxx）也不走目录直查。
function playerCatalogSongId(track: TrackLookupInput): string | null {
  if (track.source !== "mac" && track.source !== "omarchy") return null;
  const id = track.trackId?.trim();
  return id && CATALOG_SONG_ID_REGEX.test(id) ? id : null;
}

function idLookupStorefronts(hinted: string | null | undefined): string[] {
  const fallback = appleStorefront();
  const normalized = hinted?.trim().toLowerCase();
  if (normalized && STOREFRONT_REGEX.test(normalized) && normalized !== fallback) {
    return [normalized, fallback];
  }
  return [fallback];
}

async function lookupTrackById(songId: string, storefront: string): Promise<TrackLookup> {
  return cached<TrackLookup>(trackIdLookupCacheKey(songId, storefront), trackLookupTtlMs, async () => {
    const webToken = await getWebToken();
    // ids= 在该店面不存在或已下架时回 200 空列表（单曲路径会回 404），relate=albums 一次带回专辑 ID，extend=extendedAssetUrls 同请求带回 M3U8。
    const json = await appleFetchCatalog<{ data?: CatalogSong[] }>(
      `${AMP_API_ORIGIN}/v1/catalog/${storefront}/songs?ids=${songId}&relate=albums&extend=extendedAssetUrls`,
      webToken,
    );
    const hit = json?.data?.[0];
    const link = hit?.attributes?.url ?? "";
    const albumId =
      hit?.relationships?.albums?.data?.[0]?.id ??
      (link ? parseAppleMusicUrl(link)?.albumId ?? null : null);
    const enhancedHls = extractEnhancedHls(hit);
    return {
      link,
      artwork: hit?.attributes?.artwork?.url ?? null,
      id: albumId,
      songId: hit?.id ?? null,
      hasLyrics: hit?.attributes?.hasLyrics === true,
      ...(enhancedHls ? { enhancedHls, storefront } : {}),
    };
  });
}

// 查询失败时抛出，与「查过、目录里没有」区分开：后者会缓存，前者值得重试。
export async function lookupTrack(track: TrackLookupInput): Promise<TrackLookup> {
  if (!track.title) return trackLookupFallback(track);
  const songId = playerCatalogSongId(track);
  if (songId) {
    for (const storefront of idLookupStorefronts(track.storefront)) {
      const byId = await lookupTrackById(songId, storefront);
      if (byId.songId) {
        return byId.link ? byId : { ...byId, link: trackLookupFallback(track).link };
      }
    }
  }
  const terms = catalogSearchTerms(track.title, track.artist, track.album);
  const exact = await cached<TrackLookup>(trackLookupCacheKey(track), trackLookupTtlMs, async () => {
    const webToken = await getWebToken();
    const storefront = appleStorefront();
    let hit: CatalogSong | undefined;

    for (const term of terms) {
      const url =
        `${AMP_API_ORIGIN}/v1/catalog/${storefront}/search` +
        `?term=${encodeURIComponent(term)}&types=songs&limit=${SEARCH_LIMIT}&relate=albums&extend=extendedAssetUrls`;
      const json = await appleFetchCatalog<{
        results?: { songs?: { data?: CatalogSong[] } };
      }>(url, webToken);
      hit = pickCatalogHit(json?.results?.songs?.data ?? [], {
        title: track.title!,
        artist: track.artist,
        album: track.album,
      });
      if (hit) break;
    }

    let albumId = hit?.relationships?.albums?.data?.[0]?.id ?? null;
    let enhancedHls = extractEnhancedHls(hit);
    if (hit?.id && !albumId) {
      const detail = await appleFetchCatalog<{ data?: CatalogSong[] }>(
        `${AMP_API_ORIGIN}/v1/catalog/${storefront}/songs/${hit.id}?relate=albums&extend=extendedAssetUrls`,
        webToken,
      );
      const song = detail?.data?.[0];
      albumId = song?.relationships?.albums?.data?.[0]?.id ?? null;
      if (!enhancedHls) enhancedHls = extractEnhancedHls(song);
    }

    // link 存空串而不是 null：cached 用 undefined 判未命中，空串才能把
    // 「搜过了但没匹配上」这个结论也缓存住，不然每次都会重搜一遍
    return {
      link: hit?.attributes?.url ?? "",
      artwork: hit?.attributes?.artwork?.url ?? null,
      id: albumId,
      songId: hit?.id ?? null,
      hasLyrics: hit?.attributes?.hasLyrics === true,
      ...(enhancedHls ? { enhancedHls, storefront } : {}),
    };
  });
  return exact.link ? exact : { ...exact, link: trackLookupFallback(track).link };
}
