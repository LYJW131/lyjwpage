import { workerUrl } from "@/lib/worker-url";
import {
  CATALOG_PATH,
  parsePlayableCatalogSource,
  PLAYER_KEY_PATH,
  type PlayableCatalogSource,
} from "@shared/apple-music-paths";
import { object } from "@shared/json";
import type { ListeningItem } from "@shared/types";

// 客户端环境变量必须用完整字面量，构建替换不支持解构或动态取键。
export const PLAYER_KEY_ENDPOINT = workerUrl(
  process.env.PUBLIC_BACKEND_URL,
  PLAYER_KEY_PATH,
);

const CATALOG_ENDPOINT = workerUrl(process.env.PUBLIC_BACKEND_URL, CATALOG_PATH);

export const PLAYBACK_STATE = {
  none: 0,
  loading: 1,
  playing: 2,
  paused: 3,
  stopped: 4,
  ended: 5,
  seeking: 6,
  waiting: 8,
  stalled: 9,
} as const;

export type AudioQualityTier = "aac" | "he-aac";

export type AudioQualityInfo = {
  tier: AudioQualityTier;
  codec: string;
  sampleRate: number;
  bitDepth: number;
  bitRate: number;
  label: string;
  detail: string;
};

export type PlayerTrack = {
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
  enhancedHls?: string | null;
};

export type PlayableSource = PlayableCatalogSource;

export type PrefetchKeySeed = {
  uri: string;
  arch: "aes128cbc";
  key: string;
  iv: string;
};

let seededPrefetchKey: PrefetchKeySeed | null = null;

export function getSeededPrefetchKey(): PrefetchKeySeed | null {
  return seededPrefetchKey;
}

export function seedPrefetchKey(raw: unknown): PrefetchKeySeed | null {
  const candidate = object(raw);
  if (!candidate) return null;
  if (
    typeof candidate.uri !== "string" ||
    !candidate.uri.startsWith("skd://") ||
    candidate.arch !== "aes128cbc" ||
    typeof candidate.key !== "string" ||
    !candidate.key.trim() ||
    typeof candidate.iv !== "string" ||
    !candidate.iv.trim()
  ) {
    return null;
  }
  seededPrefetchKey = {
    uri: candidate.uri.trim(),
    arch: "aes128cbc",
    key: candidate.key.trim(),
    iv: candidate.iv.trim(),
  };
  return seededPrefetchKey;
}

export function clearSeededPrefetchKey(): void {
  seededPrefetchKey = null;
}

export const PLAYLIST_ROW_HEIGHT_PX = 32;
export const PLAYLIST_PADDING_Y_PX = 12;
export const PLAYLIST_BORDER_TOP_PX = 1;
export const PLAYLIST_EXTRA_HEIGHT_PX = PLAYLIST_PADDING_Y_PX + PLAYLIST_BORDER_TOP_PX;
export const PLAYLIST_MAX_VISIBLE_ROWS = 7;
export const PLAYLIST_MAX_HEIGHT_PX =
  PLAYLIST_MAX_VISIBLE_ROWS * PLAYLIST_ROW_HEIGHT_PX + PLAYLIST_EXTRA_HEIGHT_PX;

const playlistCache = new Map<string, PlayerTrack[]>();

export function getCachedPlaylist(id: string | null | undefined): PlayerTrack[] | undefined {
  if (!id) return undefined;
  return playlistCache.get(id);
}

export function setCachedPlaylist(id: string, items: PlayerTrack[]): void {
  if (!id || items.length === 0) return;
  playlistCache.set(id, items);
}

export function clearPlaylistCache(): void {
  playlistCache.clear();
}

export function computePlaylistHeight(itemCount: number): number {
  if (itemCount <= 0) return 0;
  return Math.min(
    PLAYLIST_MAX_HEIGHT_PX,
    itemCount * PLAYLIST_ROW_HEIGHT_PX + PLAYLIST_EXTRA_HEIGHT_PX,
  );
}

export function snapPlaylistScrollTop(scrollTop: number, maxScroll: number): number {
  if (maxScroll <= 0) return 0;
  const target = Math.round(scrollTop / PLAYLIST_ROW_HEIGHT_PX) * PLAYLIST_ROW_HEIGHT_PX;
  return Math.min(maxScroll, Math.max(0, target));
}

export function parsePlayableSource(
  item: Pick<ListeningItem, "id" | "link">,
  defaultStorefront = "cn",
): PlayableSource | null {
  return parsePlayableCatalogSource(item, defaultStorefront);
}

export function isPlayableItem(item: Pick<ListeningItem, "id" | "link"> | null | undefined): boolean {
  return Boolean(item && parsePlayableSource(item) !== null);
}

export async function fetchCatalogTracks(
  item: Pick<ListeningItem, "id" | "link">,
): Promise<PlayerTrack[]> {
  if (!CATALOG_ENDPOINT) return [];
  const source = parsePlayableSource(item);
  if (!source) return [];

  const params =
    source.kind === "song"
      ? new URLSearchParams({ kind: "songs", ids: source.id, sf: source.storefront })
      : new URLSearchParams({ kind: source.kind, id: source.id, sf: source.storefront });

  const response = await fetch(`${CATALOG_ENDPOINT}?${params.toString()}`);
  if (!response.ok) {
    throw new Error(`Catalog returned ${response.status}`);
  }
  const body = (await response.json()) as { tracks?: PlayerTrack[]; prefetchKey?: PrefetchKeySeed };
  if (body.prefetchKey) seedPrefetchKey(body.prefetchKey);
  return Array.isArray(body.tracks) ? body.tracks : [];
}

export async function fetchCatalogSongs(
  songIds: readonly string[],
  storefront = "cn",
): Promise<PlayerTrack[]> {
  if (!CATALOG_ENDPOINT) return [];
  const cleaned = songIds.filter((id) => /^\d{1,20}$/.test(id));
  if (cleaned.length === 0) return [];
  const params = new URLSearchParams({
    kind: "songs",
    ids: cleaned.slice(0, 50).join(","),
    sf: storefront,
  });
  const response = await fetch(`${CATALOG_ENDPOINT}?${params.toString()}`);
  if (!response.ok) {
    throw new Error(`Catalog returned ${response.status}`);
  }
  const body = (await response.json()) as { tracks?: PlayerTrack[]; prefetchKey?: PrefetchKeySeed };
  if (body.prefetchKey) seedPrefetchKey(body.prefetchKey);
  return Array.isArray(body.tracks) ? body.tracks : [];
}

export async function fetchCatalogSongAlbum(
  songId: string,
  storefront = "cn",
): Promise<ListeningItem | null> {
  if (!CATALOG_ENDPOINT) return null;
  const params = new URLSearchParams({ kind: "song-album", id: songId, sf: storefront });
  const response = await fetch(`${CATALOG_ENDPOINT}?${params.toString()}`);
  if (!response.ok) {
    throw new Error(`Catalog returned ${response.status}`);
  }
  const body = (await response.json()) as { album?: ListeningItem | null };
  return body.album ?? null;
}

export function formatClock(milliseconds: number): string {
  if (Number.isNaN(milliseconds) || milliseconds <= 0) {
    return "0:00";
  }

  const totalSeconds = Math.floor(milliseconds / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  const secondsStr = String(seconds).padStart(2, "0");
  if (hours > 0) {
    const minutesStr = String(minutes).padStart(2, "0");
    return `${hours}:${minutesStr}:${secondsStr}`;
  }

  return `${minutes}:${secondsStr}`;
}

export function resolveVisibleQueue<T>(
  loadedAlbumId: string | null | undefined,
  currentAlbumId: string | null | undefined,
  queue: T[],
): T[] {
  if (!loadedAlbumId || !currentAlbumId || loadedAlbumId !== currentAlbumId) {
    return [];
  }
  return queue;
}
