import { cached } from "@shared/apple-cache";
import { AMP_API_ORIGIN, ampFetch, AppleUpstreamError, getWebToken } from "@shared/apple-web-token";
import { object } from "@shared/json";
import type { ListeningItem } from "@shared/types";

export type CatalogTrack = {
  id: string;
  requestedId?: string;
  name: string;
  artistName: string;
  albumName: string;
  durationMs: number;
  artworkUrl: string | null;
  url: string | null;
  hasLyrics: boolean;
  storefront: string;
  enhancedHls: string | null;
};

const STOREFRONT_RE = /^[a-z]{2}$/;
const NUMERIC_ID_RE = /^\d{1,20}$/;
const PLAYLIST_ID_RE = /^pl\.[A-Za-z0-9._-]{1,80}$/;

const CATALOG_HIT_TTL_MS = 24 * 60 * 60 * 1000;
const CATALOG_MISS_TTL_MS = 10 * 60 * 1000;
const MAX_COLLECTION_PAGES = 3;
export const MAX_BATCH_SONGS = 50;

export function catalogTtlMs(found: boolean): number {
  return found ? CATALOG_HIT_TTL_MS : CATALOG_MISS_TTL_MS;
}

export function normalizeStorefront(raw: string | null | undefined, fallback?: string): string {
  const candidate = raw?.trim().toLowerCase() ?? "";
  if (STOREFRONT_RE.test(candidate)) return candidate;
  const envFallback = (fallback ?? process.env.APPLE_MUSIC_STOREFRONT ?? "cn").trim().toLowerCase();
  return STOREFRONT_RE.test(envFallback) ? envFallback : "cn";
}

function storefrontCandidates(requested?: string | null): string[] {
  const ordered = [
    normalizeStorefront(requested),
    normalizeStorefront(process.env.APPLE_MUSIC_STOREFRONT),
    "cn",
    "jp",
    "us",
  ];
  const unique: string[] = [];
  for (const sf of ordered) {
    if (!unique.includes(sf)) unique.push(sf);
  }
  return unique;
}

type RawResource = {
  id?: unknown;
  attributes?: Record<string, unknown>;
  relationships?: Record<string, unknown>;
};

function parseRawTrack(raw: unknown, storefront: string): CatalogTrack | null {
  const row = object(raw);
  if (!row || typeof row.id !== "string" || !row.id.trim()) return null;
  const attrs = object(row.attributes);
  if (!attrs) return null;
  const artwork = object(attrs.artwork);
  const playParams = object(attrs.playParams);
  const extendedAssetUrls = object(attrs.extendedAssetUrls);
  const catalogId =
    typeof playParams?.catalogId === "string" && playParams.catalogId.trim()
      ? playParams.catalogId.trim()
      : row.id.trim();

  return {
    id: catalogId,
    name: typeof attrs.name === "string" ? attrs.name : "",
    artistName: typeof attrs.artistName === "string" ? attrs.artistName : "",
    albumName: typeof attrs.albumName === "string" ? attrs.albumName : "",
    durationMs:
      typeof attrs.durationInMillis === "number" && Number.isFinite(attrs.durationInMillis)
        ? Math.max(0, Math.round(attrs.durationInMillis))
        : 0,
    artworkUrl: typeof artwork?.url === "string" && artwork.url.trim() ? artwork.url.trim() : null,
    url: typeof attrs.url === "string" && attrs.url.trim() ? attrs.url.trim() : null,
    hasLyrics: attrs.hasLyrics === true || attrs.hasTimeSyncedLyrics === true,
    storefront,
    enhancedHls:
      typeof extendedAssetUrls?.enhancedHls === "string" && extendedAssetUrls.enhancedHls.trim()
        ? extendedAssetUrls.enhancedHls.trim()
        : null,
  };
}

// 统一用公开 Web JWT 查 amp-api 目录，不带 Media-User-Token 以支持跨区店面。
async function fetchCatalogJson<T>(path: string): Promise<T | null> {
  const webToken = await getWebToken();
  try {
    return await ampFetch<T>(`${AMP_API_ORIGIN}${path}`, webToken);
  } catch (error) {
    if (error instanceof AppleUpstreamError && error.status === 404) return null;
    throw error;
  }
}

type CatalogPage = {
  data?: RawResource[];
  next?: string;
};

function withExtendedAssetUrls(path: string): string {
  const url = new URL(path, AMP_API_ORIGIN);
  const existing = url.searchParams.get("extend");
  if (!existing) {
    url.searchParams.set("extend", "extendedAssetUrls");
  } else {
    const parts = existing
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean);
    if (!parts.includes("extendedAssetUrls")) {
      parts.push("extendedAssetUrls");
      url.searchParams.set("extend", parts.join(","));
    }
  }
  return `${url.pathname}${url.search}`;
}

async function fetchCollectionTracksForStorefront(
  kind: "albums" | "playlists",
  id: string,
  storefront: string,
): Promise<CatalogTrack[]> {
  const tracks: CatalogTrack[] = [];
  let nextPath: string | null = withExtendedAssetUrls(
    `/v1/catalog/${storefront}/${kind}/${encodeURIComponent(id)}/tracks`,
  );

  for (let page = 0; page < MAX_COLLECTION_PAGES && nextPath; page++) {
    const body: CatalogPage | null = await fetchCatalogJson<CatalogPage>(nextPath);
    if (!body) break;
    const rows = Array.isArray(body.data) ? body.data : [];
    for (const row of rows) {
      const parsed = parseRawTrack(row, storefront);
      if (parsed) tracks.push(parsed);
    }
    const next: string | null =
      typeof body.next === "string" && body.next.startsWith("/v1/")
        ? withExtendedAssetUrls(body.next)
        : null;
    nextPath = next;
  }

  return tracks;
}

export function catalogAlbumCacheKey(albumId: string, storefront: string): string {
  return `catalog:album:v2:${storefront}:${albumId}`;
}

export function catalogPlaylistCacheKey(playlistId: string, storefront: string): string {
  return `catalog:playlist:v2:${storefront}:${playlistId}`;
}

export function catalogSongAlbumCacheKey(songId: string, storefront: string): string {
  return `catalog:song-album:v1:${storefront}:${songId}`;
}

export function isValidNumericCatalogId(id: string): boolean {
  return NUMERIC_ID_RE.test(id);
}

export function isValidPlaylistCatalogId(id: string): boolean {
  return PLAYLIST_ID_RE.test(id);
}

export async function resolveCatalogAlbumTracks(
  albumId: string,
  requestedStorefront?: string | null,
): Promise<CatalogTrack[]> {
  if (!NUMERIC_ID_RE.test(albumId)) throw new AppleUpstreamError("Invalid album id");
  const primarySf = normalizeStorefront(requestedStorefront);
  return cached(
    catalogAlbumCacheKey(albumId, primarySf),
    (tracks) => catalogTtlMs(tracks.length > 0),
    async () => {
      for (const sf of storefrontCandidates(primarySf)) {
        const tracks = await fetchCollectionTracksForStorefront("albums", albumId, sf);
        if (tracks.length > 0) return tracks;
      }
      return [];
    },
  );
}

export async function resolveCatalogPlaylistTracks(
  playlistId: string,
  requestedStorefront?: string | null,
): Promise<CatalogTrack[]> {
  if (!PLAYLIST_ID_RE.test(playlistId)) throw new AppleUpstreamError("Invalid playlist id");
  const primarySf = normalizeStorefront(requestedStorefront);
  return cached(
    catalogPlaylistCacheKey(playlistId, primarySf),
    (tracks) => catalogTtlMs(tracks.length > 0),
    async () => {
      for (const sf of storefrontCandidates(primarySf)) {
        const tracks = await fetchCollectionTracksForStorefront("playlists", playlistId, sf);
        if (tracks.length > 0) return tracks;
      }
      return [];
    },
  );
}

export async function resolveCatalogSongs(
  songIds: readonly string[],
  requestedStorefront?: string | null,
): Promise<CatalogTrack[]> {
  const valid = songIds.filter((id) => NUMERIC_ID_RE.test(id)).slice(0, MAX_BATCH_SONGS);
  if (valid.length === 0) return [];
  const primarySf = normalizeStorefront(requestedStorefront);
  const uniqueIds = Array.from(new Set(valid));
  const resolved = new Map<string, CatalogTrack>();

  let remaining = uniqueIds;
  for (const sf of storefrontCandidates(primarySf)) {
    if (remaining.length === 0) break;
    const body = await fetchCatalogJson<CatalogPage>(
      `/v1/catalog/${sf}/songs?ids=${remaining.join(",")}&extend=extendedAssetUrls`,
    );
    const rows = Array.isArray(body?.data) ? body.data : [];
    for (const row of rows) {
      const parsed = parseRawTrack(row, sf);
      if (!parsed) continue;
      resolved.set(parsed.id, parsed);
      const rawId = typeof row.id === "string" ? row.id.trim() : "";
      if (rawId && rawId !== parsed.id) {
        resolved.set(rawId, parsed);
      }
    }
    remaining = remaining.filter((id) => !resolved.has(id));
  }

  return valid
    .map((id) => {
      const track = resolved.get(id);
      if (!track) return undefined;
      return track.id === id ? track : { ...track, requestedId: id };
    })
    .filter((track): track is CatalogTrack => track !== undefined);
}

export async function resolveCatalogSongAlbum(
  songId: string,
  requestedStorefront?: string | null,
): Promise<ListeningItem | null> {
  if (!NUMERIC_ID_RE.test(songId)) throw new AppleUpstreamError("Invalid song id");
  const primarySf = normalizeStorefront(requestedStorefront);
  return cached(
    catalogSongAlbumCacheKey(songId, primarySf),
    (album) => catalogTtlMs(album !== null),
    async () => {
      for (const sf of storefrontCandidates(primarySf)) {
        const body = await fetchCatalogJson<CatalogPage>(
          `/v1/catalog/${sf}/songs?ids=${encodeURIComponent(songId)}&relate=albums`,
        );
        const song = body?.data?.[0];
        if (!song) continue;
        const attrs = object(song.attributes);
        const rels = object(song.relationships);
        const albumsRel = object(rels?.albums);
        const firstAlbum = Array.isArray(albumsRel?.data) ? object(albumsRel.data[0]) : null;
        const albumId = typeof firstAlbum?.id === "string" && firstAlbum.id.trim() ? firstAlbum.id.trim() : null;
        const albumAttrs = object(firstAlbum?.attributes);
        const songUrl = typeof attrs?.url === "string" && attrs.url.trim() ? attrs.url.trim() : null;
        const albumUrl =
          typeof albumAttrs?.url === "string" && albumAttrs.url.trim()
            ? albumAttrs.url.trim()
            : songUrl
              ? `https://music.apple.com/${sf}/album/${encodeURIComponent(albumId ?? "")}`
              : null;
        if (!albumId || !albumUrl) continue;
        const artwork = object(albumAttrs?.artwork) ?? object(attrs?.artwork);
        return {
          id: albumId,
          title:
            (typeof albumAttrs?.name === "string" && albumAttrs.name) ||
            (typeof attrs?.albumName === "string" && attrs.albumName) ||
            "",
          artist:
            (typeof albumAttrs?.artistName === "string" && albumAttrs.artistName) ||
            (typeof attrs?.artistName === "string" && attrs.artistName) ||
            "",
          artwork: typeof artwork?.url === "string" && artwork.url.trim() ? artwork.url.trim() : null,
          link: albumUrl,
          palette: [],
          durationMs: null,
        };
      }
      return null;
    },
  );
}
