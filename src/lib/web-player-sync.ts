import { hostRewoundIntoTrack } from "@/lib/listen-along";
import type { PlayerTrack } from "@/lib/web-player";
import { catalogItemId, mediaItemIndex } from "@shared/playing-queue";

export const SYNC_RESYNC_THRESHOLD_MS = 5_000;
export const SYNC_TAIL_ECHO_MS = 7_000;

export function normalizeSyncUpcomingSongIds(
  ids: readonly (string | null | undefined)[] | null | undefined,
): string[] {
  return (ids ?? []).filter((id): id is string => typeof id === "string" && id.length > 0);
}

export function indexResolvedTracks<T extends Pick<PlayerTrack, "id" | "requestedId">>(
  cache: Map<string, T>,
  tracks: readonly T[],
): void {
  for (const track of tracks) {
    cache.set(track.id, track);
    if (track.requestedId && track.requestedId !== track.id) {
      cache.set(track.requestedId, track);
    }
  }
}

export function canonicalSyncSongId(
  songId: string | null | undefined,
  cache: ReadonlyMap<string, Pick<PlayerTrack, "id">>,
): string | null {
  const normalized = catalogItemId(songId);
  if (!normalized) return null;
  const hit = cache.get(normalized) ?? (songId ? cache.get(songId) : undefined);
  return catalogItemId(hit?.id) ?? normalized;
}

export function queuedUpcomingSongIds(
  items: readonly Pick<PlayerTrack, "id">[] | null | undefined,
  currentSongId: string | null,
): string[] {
  if (!currentSongId) return [];
  const list = items ?? [];
  const currentAt = mediaItemIndex([...list], currentSongId);
  if (currentAt < 0) return [];
  return list
    .slice(currentAt + 1)
    .map((item) => catalogItemId(item.id))
    .filter((id): id is string => id !== null);
}

export type SyncQueueAction = "none" | "replace-upcoming" | "clear-upcoming";

export type SyncQueuePlan = {
  currentSongId: string | null;
  desiredSongIds: string[];
  queuedSongIds: string[];
  matches: boolean;
  action: SyncQueueAction;
};

// 队列比较必须保留重复曲目并核对长度，否则缩短队列后旧尾部仍会继续播放。
export function planSyncUpcomingQueue(
  items: readonly Pick<PlayerTrack, "id">[] | null | undefined,
  currentSongId: string | null,
  desiredSongIds: readonly (string | null | undefined)[] | null | undefined,
): SyncQueuePlan {
  const desired = normalizeSyncUpcomingSongIds(desiredSongIds);
  const queued = queuedUpcomingSongIds(items, currentSongId);
  const matches =
    currentSongId !== null &&
    queued.length === desired.length &&
    queued.every((id, index) => id === desired[index]);

  let action: SyncQueueAction = "none";
  if (currentSongId && !matches) {
    action = desired.length > 0 ? "replace-upcoming" : "clear-upcoming";
  }

  return {
    currentSongId,
    desiredSongIds: desired,
    queuedSongIds: queued,
    matches,
    action,
  };
}

export type NaturalNextSyncInput = {
  queueItems: readonly Pick<PlayerTrack, "id">[] | null | undefined;
  hostSongId: string | null;
  localSongId: string | null;
  hostPositionMs: number;
  hostDurationMs: number;
  tailMs?: number;
};

export function shouldKeepNaturalNext({
  queueItems,
  hostSongId,
  localSongId,
  hostPositionMs,
  hostDurationMs,
  tailMs = SYNC_TAIL_ECHO_MS,
}: NaturalNextSyncInput): boolean {
  if (!hostSongId || !localSongId || hostSongId === localSongId || hostDurationMs <= 0) return false;
  const list = queueItems ?? [];
  const hostAt = mediaItemIndex([...list], hostSongId);
  const localAt = mediaItemIndex([...list], localSongId);
  if (hostAt < 0 || localAt <= hostAt) return false;
  return !hostRewoundIntoTrack(hostPositionMs, hostDurationMs, tailMs);
}

export type SyncEpoch = {
  generation: number;
  revision: number;
};

export function isSyncEpochCurrent(
  current: SyncEpoch,
  expected: SyncEpoch,
  syncing: boolean,
): boolean {
  return (
    syncing &&
    current.generation === expected.generation &&
    current.revision === expected.revision
  );
}
