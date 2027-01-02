import { readAppleMusicCredentials, readWrapperLyrics } from "@shared/apple-music-auth";
import { ampFetch, AppleUpstreamError, getWebToken } from "@shared/apple-web-token";
import { cached } from "@shared/apple-cache";
import { parseLyricsTtml, type LyricsResult } from "@shared/lyrics-ttml";

export const NO_LYRICS: LyricsResult = { lines: [] };

const LYRICS_TTL_MS = 30 * 24 * 60 * 60 * 1000;
// amp-api 的 404 无法区分无歌词与订阅身份暂不可用，负缓存不能按成功结果长期保存。
const NO_LYRICS_TTL_MS = 60 * 60 * 1000;
const STOREFRONT_RE = /^[a-z]{2}$/;

export function lyricsTtlMs(result: LyricsResult): number {
  return result.lines.length ? LYRICS_TTL_MS : NO_LYRICS_TTL_MS;
}

function defaultStorefront(): string {
  return (process.env.APPLE_MUSIC_STOREFRONT?.trim() || "cn").toLowerCase();
}

function resolvedStorefront(raw?: string): string {
  const candidate = raw?.trim().toLowerCase() ?? "";
  return STOREFRONT_RE.test(candidate) ? candidate : defaultStorefront();
}

export function lyricsCacheKey(songId: string, storefront?: string): string {
  return `lyrics:v4:${resolvedStorefront(storefront)}:${songId}`;
}

export async function resolveLyrics(songId: string, storefront?: string): Promise<LyricsResult> {
  if (!/^\d{1,20}$/.test(songId)) throw new AppleUpstreamError("songId 不是目录 ID");
  const sf = resolvedStorefront(storefront);
  return cached(lyricsCacheKey(songId, sf), lyricsTtlMs, () => loadLyrics(songId, sf));
}

async function loadLyrics(songId: string, sf: string): Promise<LyricsResult> {
  const sameStorefront = sf === defaultStorefront();
  const credentials = sameStorefront ? await readAppleMusicCredentials() : null;
  let rejectedByUpstream = false;

  if (credentials?.ok) {
    const token = await getWebToken();
    const headers = { "Media-User-Token": credentials.credentials.musicUserToken };

    for (const kind of ["syllable-lyrics", "lyrics"] as const) {
      let json: { data?: Array<{ attributes?: { ttml?: string } }> };
      try {
        json = await ampFetch(
          `https://amp-api.music.apple.com/v1/catalog/${sf}/songs/${songId}/${kind}`,
          token,
          headers,
        );
      } catch (error) {
        if (error instanceof AppleUpstreamError && error.status === 404) continue;
        if (error instanceof AppleUpstreamError && error.status === 403) {
          rejectedByUpstream = true;
          break;
        }
        throw error;
      }
      const ttml = json?.data?.[0]?.attributes?.ttml;
      if (!ttml) continue;
      const { lines, songwriters } = parseLyricsTtml(ttml);
      if (lines.length) return { lines, songwriters };
    }
    if (!rejectedByUpstream) return NO_LYRICS;
  }

  // 非默认店面、本区凭据缺失或被拒时退回 hiro-manager 的 /lyrics 端点；仍无可用后端时抛出避免写入负缓存。
  const wrapperTtml = await readWrapperLyrics(songId, sf);
  if (wrapperTtml !== null) {
    if (!wrapperTtml.trim()) return NO_LYRICS;
    const { lines, songwriters } = parseLyricsTtml(wrapperTtml);
    return lines.length ? { lines, songwriters } : NO_LYRICS;
  }

  if (!sameStorefront) {
    throw new AppleUpstreamError(`跨区歌词（${sf}）需要可用的 hiro-manager 后端`);
  }
  if (rejectedByUpstream) {
    throw new AppleUpstreamError("Apple Music 歌词接口拒绝当前凭据且 hiro-manager 不可用", 403);
  }
  throw new AppleUpstreamError(
    credentials && !credentials.ok && credentials.reason === "storage-unreachable"
      ? "读不到 Apple Music 凭据 —— Storage 连不上"
      : "没有 Mac 上报器推来的 Apple Music 凭据",
  );
}
