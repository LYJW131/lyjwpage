import {
  catalogTtlMs,
  isValidNumericCatalogId,
  isValidPlaylistCatalogId,
  MAX_BATCH_SONGS,
  normalizeStorefront,
  resolveCatalogAlbumTracks,
  resolveCatalogPlaylistTracks,
  resolveCatalogSongAlbum,
  resolveCatalogSongs,
  type CatalogTrack,
} from "@shared/apple-catalog";
import { notifySongAlbumResolved, readPrefetchKey, type PrefetchKeyPayload } from "@shared/apple-music-auth";
import { CATALOG_PATH, LYRICS_PATH, MOTION_ARTWORK_PATH, parsePlayableCatalogSource } from "@shared/apple-music-paths";
import { lyricsTtlMs, resolveLyrics } from "@shared/lyrics";
import type { LyricsResult } from "@shared/lyrics-ttml";
import { motionTtlMs, NO_MOTION, resolveMotionArtwork, type MotionResult } from "@shared/motion-artwork";
import { parseAppleMusicUrl } from "@shared/motion-artwork-url";
import type { ListeningItem } from "@shared/types";

export type LyricsResponse = LyricsResult & { songId: string | null };
export type MotionResponse = MotionResult & { link: string | null };
export type CatalogResponse =
  | { tracks: CatalogTrack[]; prefetchKey?: PrefetchKeyPayload; error?: string }
  | { album: ListeningItem | null; error?: string };

export type AppleLookup = {
  GET(request: Request): Promise<Response>;
};

function requestedSong(request: Request): string {
  return new URL(request.url).searchParams.get("song")?.trim() ?? "";
}

const validSong = (song: string): boolean => /^\d{1,20}$/.test(song);

const lyrics: AppleLookup = {
  async GET(request) {
    const url = new URL(request.url);
    const requested = requestedSong(request);
    const sf = url.searchParams.get("sf")?.trim() || undefined;
    if (!validSong(requested)) {
      return jsonResponse(
        { songId: null, lines: [], error: 'Missing or invalid "song" query parameter' },
        400,
      );
    }
    try {
      const result = await resolveLyrics(requested, sf);
      return jsonResponse(
        { songId: requested, ...result },
        200,
        Math.round(lyricsTtlMs(result) / 1000),
      );
    } catch (error) {
      console.error("[lyrics]", error);
      return jsonResponse({ songId: requested, lines: [] }, 500);
    }
  },
};

function requestedLink(request: Request): string {
  return new URL(request.url).searchParams.get("url")?.trim() ?? "";
}

const motionArtwork: AppleLookup = {
  async GET(request) {
    const requested = requestedLink(request);
    const parsed = requested ? parseAppleMusicUrl(requested) : null;
    if (!parsed) {
      return jsonResponse(
        { link: requested || null, ...NO_MOTION, error: "Missing or invalid Apple Music URL" },
        400,
      );
    }
    try {
      const result = await resolveMotionArtwork(parsed);
      return jsonResponse({ link: requested, ...result }, 200, Math.round(motionTtlMs(result) / 1000));
    } catch (error) {
      console.error("[motion-artwork]", error);
      return jsonResponse({ link: requested, ...NO_MOTION }, 500);
    }
  },
};

const catalog: AppleLookup = {
  async GET(request) {
    const url = new URL(request.url);
    const kind = url.searchParams.get("kind")?.trim() ?? "";
    const sf = normalizeStorefront(url.searchParams.get("sf"));

    try {
      if (kind === "album") {
        const id = url.searchParams.get("id")?.trim() ?? "";
        if (!isValidNumericCatalogId(id)) {
          return jsonResponse({ tracks: [], error: "Missing or invalid album id" }, 400);
        }
        const [tracks, prefetchKey] = await Promise.all([
          resolveCatalogAlbumTracks(id, sf),
          readPrefetchKey().catch(() => null),
        ]);
        return jsonResponse(
          { tracks, ...(tracks.length > 0 && prefetchKey ? { prefetchKey } : {}) },
          200,
          Math.round(catalogTtlMs(tracks.length > 0) / 1000),
        );
      }

      if (kind === "playlist") {
        const id = url.searchParams.get("id")?.trim() ?? "";
        if (!isValidPlaylistCatalogId(id)) {
          return jsonResponse({ tracks: [], error: "Missing or invalid playlist id" }, 400);
        }
        const [tracks, prefetchKey] = await Promise.all([
          resolveCatalogPlaylistTracks(id, sf),
          readPrefetchKey().catch(() => null),
        ]);
        return jsonResponse(
          { tracks, ...(tracks.length > 0 && prefetchKey ? { prefetchKey } : {}) },
          200,
          Math.round(catalogTtlMs(tracks.length > 0) / 1000),
        );
      }

      if (kind === "songs") {
        const raw = url.searchParams.get("ids")?.trim() ?? "";
        const ids = raw
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean);
        if (ids.length === 0 || ids.length > MAX_BATCH_SONGS || !ids.every(isValidNumericCatalogId)) {
          return jsonResponse({ tracks: [], error: "Missing or invalid song ids" }, 400);
        }
        const [tracks, prefetchKey] = await Promise.all([
          resolveCatalogSongs(ids, sf),
          readPrefetchKey().catch(() => null),
        ]);
        return jsonResponse(
          { tracks, ...(tracks.length > 0 && prefetchKey ? { prefetchKey } : {}) },
          200,
          Math.round(catalogTtlMs(tracks.length > 0) / 1000),
        );
      }

      if (kind === "song-album") {
        const id = url.searchParams.get("id")?.trim() ?? "";
        if (!isValidNumericCatalogId(id)) {
          return jsonResponse({ album: null, error: "Missing or invalid song id" }, 400);
        }
        const album = await resolveCatalogSongAlbum(id, sf);
        if (album && isValidNumericCatalogId(album.id)) {
          const albumSf = parsePlayableCatalogSource(album, sf)?.storefront ?? sf;
          await notifySongAlbumResolved(id, album.id, albumSf).catch(() => {});
        }
        return jsonResponse({ album }, 200, Math.round(catalogTtlMs(album !== null) / 1000));
      }

      return jsonResponse({ tracks: [], error: "Missing or invalid catalog kind" }, 400);
    } catch (error) {
      console.error("[catalog]", kind, error);
      return jsonResponse(kind === "song-album" ? { album: null } : { tracks: [] }, 500);
    }
  },
};

function jsonResponse(
  data: LyricsResponse | MotionResponse | CatalogResponse,
  status = 200,
  cacheTtl = 0,
): Response {
  return Response.json(data, {
    status,
    headers: {
      "Cache-Control":
        cacheTtl > 0
          ? `public, max-age=${cacheTtl}, s-maxage=${cacheTtl}`
          : "no-store, no-cache, must-revalidate",
    },
  });
}

export const APPLE_LOOKUPS: ReadonlyMap<string, AppleLookup> = new Map([
  [LYRICS_PATH, lyrics],
  [MOTION_ARTWORK_PATH, motionArtwork],
  [CATALOG_PATH, catalog],
]);
