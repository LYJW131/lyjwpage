"use client";
import { backendUrl } from "@/lib/backend-url";
import { useEffect, useState } from "react";

import type { LyricLine } from "@shared/lyrics-ttml";


const LYRICS_ENDPOINT = "/api/lyrics";
// LyricsResult 形状变更时须升级此键，避免长缓存继续返回旧形状。
const LYRICS_FORMAT = 4;

// 404 也可能是订阅身份暂不可用，空结果不能永久缓存。
const EMPTY_TTL_MS = 60 * 60 * 1000;
const FAILURE_TTL_MS = 5_000;

export type CachedLyricsData = {
  lines: LyricLine[];
  songwriters?: string[];
};

export type LyricsFallback = CachedLyricsData & { songId: string };

const lyricsCache = new Map<string, CachedLyricsData>();
const emptyUntil = new Map<string, number>();
const pending = new Map<string, Promise<CachedLyricsData | null>>();

function lyricsCacheKey(songId: string, storefront?: string): string {
  const sf = storefront?.trim().toLowerCase();
  return sf && sf !== "cn" ? `${sf}:${songId}` : songId;
}

function cachedLyrics(cacheKey: string): CachedLyricsData | null | undefined {
  const hit = lyricsCache.get(cacheKey);
  if (hit) return hit;
  const until = emptyUntil.get(cacheKey);
  if (until != null && Date.now() < until) return null;
  return undefined;
}

async function fetchLyrics(songId: string, storefront?: string): Promise<CachedLyricsData | null> {
  const cacheKey = lyricsCacheKey(songId, storefront);
  const known = cachedLyrics(cacheKey);
  if (known !== undefined) return known;
  const running = pending.get(cacheKey);
  if (running) return running;

  const sf = storefront?.trim().toLowerCase();
  const sfParam = sf && /^[a-z]{2}$/.test(sf) && sf !== "cn" ? `&sf=${encodeURIComponent(sf)}` : "";

  const promise = (async () => {
    try {
      const response = await fetch(
        backendUrl(`${LYRICS_ENDPOINT}?song=${encodeURIComponent(songId)}&format=${LYRICS_FORMAT}${sfParam}`),
      );
      if (!response.ok) {
        emptyUntil.set(cacheKey, Date.now() + FAILURE_TTL_MS);
        return null;
      }
      const data = (await response.json()) as {
        lines?: LyricLine[];
        songwriters?: string[];
      };
      const lines = Array.isArray(data.lines) ? data.lines : [];
      const payload: CachedLyricsData = {
        lines,
        songwriters:
          Array.isArray(data.songwriters) && data.songwriters.length
            ? data.songwriters
            : undefined,
      };


      if (lines.length) {
        lyricsCache.set(cacheKey, payload);
        return payload;
      }
      emptyUntil.set(cacheKey, Date.now() + EMPTY_TTL_MS);
      return null;
    } catch {
      emptyUntil.set(cacheKey, Date.now() + FAILURE_TTL_MS);
      return null;
    } finally {
      pending.delete(cacheKey);
    }
  })();

  pending.set(cacheKey, promise);
  return promise;
}

export type UseLyricsResult = {
  lyrics: LyricLine[] | null;
  songwriters?: string[];
  isLoading: boolean;
};

export function useLyrics(
  songId: string | null,
  hasLyrics: boolean,
  initialData?: LyricsFallback | null,
  storefront?: string,
): UseLyricsResult {
  const key = songId && hasLyrics ? lyricsCacheKey(songId, storefront) : null;
  const initialSongData = songId && hasLyrics && initialData?.songId === songId ? initialData : null;

  if (key && initialSongData?.lines.length && !lyricsCache.has(key)) {
    lyricsCache.set(key, initialSongData);
  }

  // 目录标了有歌词、首屏却取到空歌词也算已知结果：否则首屏先画占位，水合后收起，新歌到了又展开。
  // 空结果只定首帧、不写负缓存：首屏可能是旧的，挂载后仍回源确认一次。
  const [resolved, setResolved] = useState<{
    key: string;
    data: CachedLyricsData | null;
  } | null>(() => {
    if (!key || !initialSongData) return null;
    return { key, data: initialSongData.lines.length ? initialSongData : null };
  });

  // 同曲目 key 不变，负缓存到期须主动重触发 effect 才能恢复请求。
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!key || !songId) return;
    const known = cachedLyrics(key);
    if (known !== undefined) {
      if (known !== null) return;
      const until = emptyUntil.get(key);
      if (until == null) return;
      const timer = window.setTimeout(
        () => setAttempt((n) => n + 1),
        Math.max(0, until - Date.now()),
      );
      return () => window.clearTimeout(timer);
    }

    let active = true;
    fetchLyrics(songId, storefront).then((data) => {
      if (!active) return;
      setResolved({ key, data });
      if (data === null) setAttempt((n) => n + 1);
    });

    return () => {
      active = false;
    };
  }, [key, songId, storefront, attempt]);

  if (!key) return { lyrics: null, isLoading: false };

  const known = cachedLyrics(key);
  const data = known !== undefined ? known : resolved?.key === key ? resolved.data : null;
  const isLoading = known === undefined && resolved?.key !== key;

  return {
    lyrics: data?.lines && data.lines.length ? data.lines : null,
    songwriters: data?.songwriters,
    isLoading,
  };
}
