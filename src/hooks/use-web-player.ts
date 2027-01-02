"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { HiroPlayerEngine } from "@/lib/hiro-player-engine";
import {
  followTargetMs,
  isHostSeek,
  needsResync,
  playbackLagMs,
  shouldSeekAfterTrackChange,
} from "@/lib/listen-along";
import { trackPositionMs } from "@/lib/track-position";
import {
  fetchCatalogSongs,
  fetchCatalogTracks,
  getCachedPlaylist,
  getSeededPrefetchKey,
  isPlayableItem,
  parsePlayableSource,
  PLAYBACK_STATE,
  PLAYER_KEY_ENDPOINT,
  setCachedPlaylist,
  type AudioQualityInfo,
  type PlayerTrack,
} from "@/lib/web-player";
import {
  canonicalSyncSongId,
  indexResolvedTracks,
  isSyncEpochCurrent,
  normalizeSyncUpcomingSongIds,
  planSyncUpcomingQueue,
  shouldKeepNaturalNext,
} from "@/lib/web-player-sync";
import { catalogItemId, mediaItemIndex } from "@shared/playing-queue";
import type { ListeningItem, LocalNowPlaying } from "@shared/types";

export type WebPlayerStatus = "unavailable" | "idle" | "starting" | "ready" | "error";

export type SyncSource = {
  track: LocalNowPlaying | null;
  songId: string | null;
  upcomingSongIds?: string[];
  enhancedHls?: string | null;
  storefront?: string | null;
  upcomingEnhancedHls?: Record<string, string>;
};

export type TimeListener = (positionMs: number, durationMs: number) => void;

export type WebPlayer = {
  status: WebPlayerStatus;
  error: string | null;
  item: ListeningItem | null;
  activeItem: ListeningItem | null;
  isItemActive: boolean;
  open: boolean;
  playbackState: number;
  nowPlaying: PlayerTrack | null;
  audioQuality: AudioQualityInfo | null;
  queue: PlayerTrack[];
  active: boolean;
  openWith: (item: ListeningItem) => void;
  openDialog: () => void;
  closeDialog: () => void;
  play: () => void;
  pause: () => void;
  toggle: () => void;
  next: () => void;
  previous: () => void;
  seekTo: (ms: number) => Promise<void>;
  playAt: (index: number) => void;
  preloadTrack: (track: PlayerTrack) => void;
  stop: () => void;
  subscribeTime: (listener: TimeListener) => () => void;
  getTimeSnapshot: () => { positionMs: number; durationMs: number };
  setSyncSource: (source: SyncSource) => void;
  toggleSync: () => void;
  startSync: () => void;
  syncing: boolean;
  syncAvailable: boolean;
  syncWaiting: boolean;
};

const PRELOAD_AFTER_PLAY_MS = 3_000;
const PRELOAD_BEFORE_END_MS = 15_000;
const PREVIOUS_RESTART_THRESHOLD_MS = 3_000;

function describe(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === "string" ? error : "Unknown error";
}

function isPlaybackActiveState(state: number): boolean {
  return (
    state === PLAYBACK_STATE.playing ||
    state === PLAYBACK_STATE.loading ||
    state === PLAYBACK_STATE.waiting ||
    state === PLAYBACK_STATE.seeking
  );
}

function syncItemForSource(source: SyncSource, previous?: ListeningItem | null): ListeningItem {
  const track = source.track;
  const songId = source.songId;
  const previousTrack = previous?.id === "listen-along" ? previous : null;
  return {
    id: "listen-along",
    title: track?.album || track?.title || previousTrack?.title || "Listen Along",
    artist: track?.artist || previousTrack?.artist || "",
    artwork: track?.artworkUrl ?? previousTrack?.artwork ?? null,
    link:
      songId != null
        ? `https://music.apple.com/song/${encodeURIComponent(songId)}`
        : (previousTrack?.link ?? null),
    palette: previousTrack?.palette ?? [],
    durationMs: track?.durationMs || previousTrack?.durationMs || null,
  };
}

function sameSyncItem(a: ListeningItem | null, b: ListeningItem): boolean {
  return Boolean(
    a &&
      a.id === b.id &&
      a.title === b.title &&
      a.artist === b.artist &&
      a.artwork === b.artwork &&
      a.link === b.link &&
      a.durationMs === b.durationMs,
  );
}

function fallbackTrackForSync(songId: string, source: SyncSource): PlayerTrack {
  const isCurrent = source.songId === songId;
  const enhancedHls = isCurrent
    ? (source.enhancedHls ?? null)
    : (source.upcomingEnhancedHls?.[songId] ?? null);
  return {
    id: songId,
    name: isCurrent && source.track?.title ? source.track.title : `Track ${songId}`,
    artistName: isCurrent && source.track?.artist ? source.track.artist : "",
    albumName: isCurrent && source.track?.album ? source.track.album : "",
    durationMs: isCurrent && source.track?.durationMs ? source.track.durationMs : 0,
    artworkUrl: isCurrent ? (source.track?.artworkUrl ?? null) : null,
    url: `https://music.apple.com/song/${encodeURIComponent(songId)}`,
    hasLyrics: true,
    storefront: (isCurrent ? source.storefront ?? source.track?.storefront : source.storefront) || "cn",
    enhancedHls,
  };
}

export function useWebPlayerState(): WebPlayer {
  const [status, setStatus] = useState<WebPlayerStatus>(
    PLAYER_KEY_ENDPOINT ? "idle" : "unavailable",
  );
  const [error, setError] = useState<string | null>(null);
  const [item, setItem] = useState<ListeningItem | null>(null);
  const [activeItem, setActiveItem] = useState<ListeningItem | null>(null);
  const [open, setOpen] = useState(false);
  const [playbackState, setPlaybackState] = useState<number>(PLAYBACK_STATE.none);
  const [nowPlaying, setNowPlaying] = useState<PlayerTrack | null>(null);
  const [audioQuality, setAudioQuality] = useState<AudioQualityInfo | null>(null);
  const [queue, setQueue] = useState<PlayerTrack[]>([]);
  const [active, setActive] = useState(false);
  const [syncSource, setSyncSourceState] = useState<SyncSource>({
    track: null,
    songId: null,
    upcomingSongIds: [],
  });
  const [syncing, setSyncing] = useState(false);

  const engineRef = useRef<HiroPlayerEngine | null>(null);
  const enginePromiseRef = useRef<Promise<HiroPlayerEngine> | null>(null);
  const unmountedRef = useRef(false);
  const itemRef = useRef<ListeningItem | null>(null);
  const activeItemRef = useRef<ListeningItem | null>(null);
  const activeRef = useRef(false);
  const openRef = useRef(false);
  const activeQueueRef = useRef<PlayerTrack[]>([]);
  const activeIndexRef = useRef(-1);
  const preloadedForRef = useRef<string | null>(null);
  const trackMetaCacheRef = useRef<Map<string, PlayerTrack>>(new Map());
  const timeListenersRef = useRef<Set<TimeListener>>(new Set());
  const timeSnapshotRef = useRef<{ positionMs: number; durationMs: number }>({
    positionMs: 0,
    durationMs: 0,
  });

  const syncingRef = useRef(false);
  const syncSourceRef = useRef<SyncSource>(syncSource);
  const syncRevisionRef = useRef(0);
  const syncGenerationRef = useRef(0);
  const syncItemRef = useRef<ListeningItem | null>(null);
  const syncReadySongIdRef = useRef<string | null>(null);
  const syncHasFollowedRef = useRef(false);
  const syncAlignedSongIdRef = useRef<string | null>(null);
  const syncLagMsRef = useRef(0);
  const syncPendingHostStopRef = useRef<number | null>(null);

  const actionRefs = useRef<{
    onEnded: () => void;
    onPlay: () => void;
    onPause: () => void;
    onNext: () => void;
    onPrevious: () => void;
    onSeek: (ms: number) => void;
  }>({
    onEnded: () => {},
    onPlay: () => {},
    onPause: () => {},
    onNext: () => {},
    onPrevious: () => {},
    onSeek: () => {},
  });

  useEffect(() => {
    itemRef.current = item;
  }, [item]);

  useEffect(() => {
    activeItemRef.current = activeItem;
  }, [activeItem]);

  useEffect(() => {
    activeRef.current = active;
  }, [active]);

  useEffect(() => {
    openRef.current = open;
  }, [open]);

  const isItemActive = Boolean(active && item && activeItem && item.id === activeItem.id);

  const opChain = useRef(Promise.resolve());
  const runExclusive = useCallback((fn: () => Promise<void>) => {
    const next = opChain.current.then(fn, fn).catch((caught: unknown) => {
      setError(describe(caught));
      setStatus("error");
    });
    opChain.current = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }, []);

  const notifyTime = useCallback((positionMs: number, durationMs: number) => {
    timeSnapshotRef.current = { positionMs, durationMs };
    for (const listener of timeListenersRef.current) {
      listener(positionMs, durationMs);
    }

    // 满足 PRELOAD_AFTER_PLAY_MS 或 PRELOAD_BEFORE_END_MS 后静默预取下一首的清单与首片，切歌与自然续播几乎零停顿。
    const engine = engineRef.current;
    const idx = activeIndexRef.current;
    const nextTrack = idx >= 0 ? activeQueueRef.current[idx + 1] : undefined;
    if (
      engine &&
      nextTrack &&
      durationMs > 0 &&
      (positionMs >= PRELOAD_AFTER_PLAY_MS || durationMs - positionMs <= PRELOAD_BEFORE_END_MS) &&
      preloadedForRef.current !== nextTrack.id
    ) {
      preloadedForRef.current = nextTrack.id;
      void engine.preload(nextTrack);
    }
  }, []);

  const subscribeTime = useCallback((listener: TimeListener) => {
    timeListenersRef.current.add(listener);
    return () => {
      timeListenersRef.current.delete(listener);
    };
  }, []);

  const getTimeSnapshot = useCallback(() => timeSnapshotRef.current, []);

  // 引擎含解密与流媒体逻辑，仅在首次打开或播放时懒加载，保持首页零首屏负担。
  const ensureEngine = useCallback((): Promise<HiroPlayerEngine> => {
    if (engineRef.current) return Promise.resolve(engineRef.current);
    if (enginePromiseRef.current) return enginePromiseRef.current;

    enginePromiseRef.current = import("@/lib/hiro-player-engine")
      .then(({ HiroPlayerEngine: Engine }) => {
        const engine = new Engine({
          onStateChange: (state) => {
            setPlaybackState(state);
          },
          onTimeUpdate: (posMs, durMs) => {
            notifyTime(posMs, durMs);
          },
          onQualityChange: (quality) => {
            setAudioQuality(quality);
          },
          onEnded: () => {
            actionRefs.current.onEnded();
          },
          onError: (err) => {
            setError(describe(err));
            setStatus("error");
          },
          onMediaAction: (action, seekMs) => {
            if (action === "play") actionRefs.current.onPlay();
            else if (action === "pause") actionRefs.current.onPause();
            else if (action === "next") actionRefs.current.onNext();
            else if (action === "previous") actionRefs.current.onPrevious();
            else if (action === "seek" && typeof seekMs === "number") actionRefs.current.onSeek(seekMs);
          },
        });
        if (unmountedRef.current) {
          engine.dispose();
          enginePromiseRef.current = null;
          throw new Error("Player unmounted");
        }
        engineRef.current = engine;
        return engine;
      })
      .catch((caught: unknown) => {
        enginePromiseRef.current = null;
        throw caught;
      });

    return enginePromiseRef.current;
  }, [notifyTime]);

  const syncIsCurrent = useCallback((generation: number, revision: number) => {
    return isSyncEpochCurrent(
      { generation: syncGenerationRef.current, revision: syncRevisionRef.current },
      { generation, revision },
      syncingRef.current,
    );
  }, []);

  const clearSyncTimers = useCallback(() => {
    if (syncPendingHostStopRef.current != null) {
      window.clearTimeout(syncPendingHostStopRef.current);
      syncPendingHostStopRef.current = null;
    }
  }, []);

  const resetSyncSession = useCallback(() => {
    clearSyncTimers();
    syncReadySongIdRef.current = null;
    syncHasFollowedRef.current = false;
    syncAlignedSongIdRef.current = null;
    syncLagMsRef.current = 0;
  }, [clearSyncTimers]);

  const cancelSyncFollow = useCallback(
    (reset = true) => {
      syncGenerationRef.current += 1;
      syncingRef.current = false;
      setSyncing(false);
      if (reset) resetSyncSession();
      const engine = engineRef.current;
      if (engine) {
        engine.setRepeatOne(false);
        setPlaybackState(engine.state);
        setStatus(
          activeRef.current || engine.currentTrackId
            ? "ready"
            : PLAYER_KEY_ENDPOINT
              ? "idle"
              : "unavailable",
        );
      } else {
        setStatus(PLAYER_KEY_ENDPOINT ? "idle" : "unavailable");
      }
    },
    [resetSyncSession],
  );

  const updateSyncItem = useCallback((source: SyncSource) => {
    const next = syncItemForSource(source, syncItemRef.current);
    syncItemRef.current = next;
    if (
      syncingRef.current &&
      (itemRef.current?.id === "listen-along" || itemRef.current == null) &&
      !sameSyncItem(itemRef.current, next)
    ) {
      setItem(next);
      itemRef.current = next;
    }
    if (syncingRef.current && activeItemRef.current?.id === "listen-along") {
      if (!sameSyncItem(activeItemRef.current, next)) {
        setActiveItem(next);
        activeItemRef.current = next;
      }
    }
  }, []);

  const setSyncSource = useCallback(
    (next: SyncSource) => {
      const normalized: SyncSource = {
        track: next.track ?? null,
        songId: next.songId ?? null,
        upcomingSongIds: normalizeSyncUpcomingSongIds(next.upcomingSongIds),
        enhancedHls: next.enhancedHls ?? null,
        storefront: next.storefront ?? null,
        upcomingEnhancedHls: next.upcomingEnhancedHls,
      };
      syncSourceRef.current = normalized;
      syncRevisionRef.current += 1;
      setSyncSourceState(normalized);
      if (syncingRef.current) updateSyncItem(normalized);
    },
    [updateSyncItem],
  );

  const resolveTracksForItem = useCallback(async (targetItem: ListeningItem): Promise<PlayerTrack[]> => {
    const cached = getCachedPlaylist(targetItem.id);
    if (cached && cached.length > 0) return cached;
    const tracks = await fetchCatalogTracks(targetItem);
    if (tracks.length > 0) {
      setCachedPlaylist(targetItem.id, tracks);
      indexResolvedTracks(trackMetaCacheRef.current, tracks);
    }
    return tracks;
  }, []);

  const resolveTracksByIds = useCallback(
    async (songIds: readonly string[], source: SyncSource): Promise<PlayerTrack[]> => {
      const cache = trackMetaCacheRef.current;
      // 实时状态已随采集补全带回当前曲目 enhancedHls 时直接入缓存，跳过一轮 /api/catalog 往返。
      if (source.songId && source.enhancedHls && !cache.has(source.songId)) {
        cache.set(source.songId, fallbackTrackForSync(source.songId, source));
      }
      const missing = Array.from(new Set(songIds.filter((id) => !cache.has(id))));
      if (missing.length > 0) {
        try {
          const fetched = await fetchCatalogSongs(missing, source.storefront ?? undefined);
          indexResolvedTracks(cache, fetched);
        } catch {
          // 目录查询失败不阻断一起听，回退到广播元数据占位。
        }
      }
      return songIds.map((id) => cache.get(id) ?? fallbackTrackForSync(id, source));
    },
    [],
  );

  const startTrackAt = useCallback(
    async (
      engine: HiroPlayerEngine,
      targetItem: ListeningItem,
      tracks: PlayerTrack[],
      index: number,
      opts: { autoPlay?: boolean; startTimeSec?: number } = {},
    ) => {
      const clamped = Math.max(0, Math.min(tracks.length - 1, index));
      const track = tracks[clamped];
      if (!track) return;

      activeQueueRef.current = tracks;
      activeIndexRef.current = clamped;
      preloadedForRef.current = null;
      setActiveItem(targetItem);
      activeItemRef.current = targetItem;
      setActive(true);
      activeRef.current = true;
      setNowPlaying(track);
      if (itemRef.current?.id === targetItem.id) {
        setQueue(tracks);
      }

      await engine.load(track, opts);
      setStatus("ready");
    },
    [],
  );

  const stop = useCallback(() => {
    cancelSyncFollow();
    setActive(false);
    activeRef.current = false;
    setActiveItem(null);
    activeItemRef.current = null;
    activeQueueRef.current = [];
    activeIndexRef.current = -1;
    preloadedForRef.current = null;
    setPlaybackState(PLAYBACK_STATE.none);
    setNowPlaying(null);
    setAudioQuality(null);
    notifyTime(0, 0);
    const engine = engineRef.current;
    if (!engine) return;
    engine.cancelPendingLoad();
    void runExclusive(async () => {
      engine.stop();
    });
  }, [cancelSyncFollow, notifyTime, runExclusive]);

  const openWith = useCallback(
    (targetItem: ListeningItem) => {
      setItem(targetItem);
      itemRef.current = targetItem;
      setOpen(true);
      openRef.current = true;
      setError(null);
      const source = parsePlayableSource(targetItem);
      const isCurrentActive = activeRef.current && activeItemRef.current?.id === targetItem.id;
      const cached = getCachedPlaylist(targetItem.id);
      const playable = isPlayableItem(targetItem);

      const loadEngine = PLAYER_KEY_ENDPOINT
        ? ensureEngine().catch(() => null)
        : Promise.resolve(null);

      const warmAndPreloadLeadTrack = (tracks: PlayerTrack[]) => {
        const first = tracks[0];
        void loadEngine.then((engine) => {
          if (!engine) return;
          // 优先使用 /api/catalog 顺带返回的共用 PREFETCH_KEY，避免多打一趟 /api/player/key?adamId=0。
          engine.seedPrefetchKey(getSeededPrefetchKey());
          engine.warmUp(source?.storefront);
          if (
            first &&
            itemRef.current?.id === targetItem.id &&
            !(activeRef.current && activeItemRef.current?.id === targetItem.id)
          ) {
            void engine.preload(first);
          }
        });
      };

      if (cached && cached.length > 0) {
        setQueue(cached);
        setNowPlaying(
          isCurrentActive ? (activeQueueRef.current[activeIndexRef.current] ?? cached[0] ?? null) : null,
        );
        setStatus("ready");
        warmAndPreloadLeadTrack(cached);
        return;
      }

      setQueue([]);
      setNowPlaying(null);
      setStatus(playable ? "starting" : "idle");
      if (!playable) return;

      void (async () => {
        try {
          const tracks = await resolveTracksForItem(targetItem);
          if (itemRef.current?.id !== targetItem.id) return;
          setQueue(tracks);
          const activeNow = activeRef.current && activeItemRef.current?.id === targetItem.id;
          setNowPlaying(
            activeNow ? (activeQueueRef.current[activeIndexRef.current] ?? tracks[0] ?? null) : null,
          );
          setStatus("ready");
          warmAndPreloadLeadTrack(tracks);
        } catch (err) {
          if (itemRef.current?.id === targetItem.id) {
            setError(describe(err));
            setStatus("error");
          }
        }
      })();
    },
    [ensureEngine, resolveTracksForItem],
  );

  const openDialog = useCallback(() => {
    setOpen(true);
    openRef.current = true;
    if (PLAYER_KEY_ENDPOINT) {
      void ensureEngine()
        .then((engine) => engine.warmUp())
        .catch(() => {});
    }
  }, [ensureEngine]);

  const closeDialog = useCallback(() => {
    setOpen(false);
    openRef.current = false;
  }, []);

  const play = useCallback(() => {
    cancelSyncFollow();
    engineRef.current?.cancelPendingLoad();
    void runExclusive(async () => {
      const currentItem =
        !openRef.current && activeItemRef.current ? activeItemRef.current : itemRef.current;
      if (!currentItem) return;

      setStatus("starting");
      setError(null);
      const engine = await ensureEngine();
      engine.setRepeatOne(false);

      if (
        activeRef.current &&
        activeItemRef.current?.id === currentItem.id &&
        engine.canResume &&
        activeIndexRef.current >= 0
      ) {
        await engine.play();
        setStatus("ready");
        return;
      }

      const existingTracks =
        activeItemRef.current?.id === currentItem.id && activeQueueRef.current.length > 0
          ? activeQueueRef.current
          : null;
      const tracks = existingTracks ?? (await resolveTracksForItem(currentItem));
      if (tracks.length === 0) {
        throw new Error("No playable tracks found");
      }
      const startIndex =
        existingTracks && activeIndexRef.current >= 0 && activeIndexRef.current < tracks.length
          ? activeIndexRef.current
          : 0;
      await startTrackAt(engine, currentItem, tracks, startIndex, { autoPlay: true });
    });
  }, [cancelSyncFollow, ensureEngine, resolveTracksForItem, runExclusive, startTrackAt]);

  const pause = useCallback(() => {
    cancelSyncFollow();
    void runExclusive(async () => {
      engineRef.current?.pause();
    });
  }, [cancelSyncFollow, runExclusive]);

  const toggle = useCallback(() => {
    const engine = engineRef.current;
    if (engine && activeRef.current && engine.state === PLAYBACK_STATE.playing) {
      if (openRef.current && itemRef.current?.id !== activeItemRef.current?.id) {
        play();
        return;
      }
      pause();
      return;
    }
    play();
  }, [pause, play]);

  const next = useCallback(() => {
    cancelSyncFollow();
    engineRef.current?.cancelPendingLoad();
    void runExclusive(async () => {
      const engine = engineRef.current;
      const targetItem = activeItemRef.current;
      const tracks = activeQueueRef.current;
      if (!engine || !targetItem || tracks.length === 0) return;
      const nextIndex = activeIndexRef.current + 1;
      if (nextIndex >= tracks.length) {
        engine.stop();
        setPlaybackState(PLAYBACK_STATE.ended);
        return;
      }
      setStatus("starting");
      setError(null);
      await startTrackAt(engine, targetItem, tracks, nextIndex, { autoPlay: true });
    });
  }, [cancelSyncFollow, runExclusive, startTrackAt]);

  const previous = useCallback(() => {
    cancelSyncFollow();
    engineRef.current?.cancelPendingLoad();
    void runExclusive(async () => {
      const engine = engineRef.current;
      const targetItem = activeItemRef.current;
      const tracks = activeQueueRef.current;
      if (!engine || !targetItem || tracks.length === 0) return;
      if (engine.currentPositionMs > PREVIOUS_RESTART_THRESHOLD_MS || activeIndexRef.current <= 0) {
        await engine.seekTo(0);
        return;
      }
      setStatus("starting");
      setError(null);
      await startTrackAt(engine, targetItem, tracks, activeIndexRef.current - 1, { autoPlay: true });
    });
  }, [cancelSyncFollow, runExclusive, startTrackAt]);

  const seekTo = useCallback(
    (ms: number): Promise<void> => {
      cancelSyncFollow();
      return runExclusive(async () => {
        const engine = engineRef.current;
        if (!engine) return;
        await engine.seekTo(Math.max(0, ms) / 1000);
      });
    },
    [cancelSyncFollow, runExclusive],
  );

  const playAt = useCallback(
    (index: number) => {
      cancelSyncFollow();
      engineRef.current?.cancelPendingLoad();
      void runExclusive(async () => {
        const currentItem = itemRef.current;
        if (!currentItem) return;
        setStatus("starting");
        setError(null);
        const engine = await ensureEngine();
        engine.setRepeatOne(false);
        const tracks = await resolveTracksForItem(currentItem);
        if (index < 0 || index >= tracks.length) return;
        await startTrackAt(engine, currentItem, tracks, index, { autoPlay: true });
      });
    },
    [cancelSyncFollow, ensureEngine, resolveTracksForItem, runExclusive, startTrackAt],
  );

  const preloadTrack = useCallback((track: PlayerTrack) => {
    if (!PLAYER_KEY_ENDPOINT || !track.enhancedHls?.trim()) return;
    if (
      activeRef.current &&
      activeItemRef.current?.id === itemRef.current?.id &&
      catalogItemId(activeQueueRef.current[activeIndexRef.current]?.id) === catalogItemId(track.id)
    ) {
      return;
    }
    const engine = engineRef.current;
    if (engine) {
      void engine.preload(track, { warmPrefetchKey: false });
      return;
    }
    if (!enginePromiseRef.current) return;
    const targetItemId = itemRef.current?.id;
    void enginePromiseRef.current
      .then((loaded) => {
        if (!openRef.current || itemRef.current?.id !== targetItemId) return;
        void loaded.preload(track, { warmPrefetchKey: false });
      })
      .catch(() => {});
  }, []);

  const handleTrackEnded = useCallback(() => {
    void runExclusive(async () => {
      const engine = engineRef.current;
      const targetItem = activeItemRef.current;
      const tracks = activeQueueRef.current;
      if (!engine || !targetItem) return;
      const nextIndex = activeIndexRef.current + 1;
      if (nextIndex >= tracks.length) {
        setPlaybackState(PLAYBACK_STATE.ended);
        return;
      }
      await startTrackAt(engine, targetItem, tracks, nextIndex, { autoPlay: true });
    });
  }, [runExclusive, startTrackAt]);

  useEffect(() => {
    actionRefs.current = {
      onEnded: handleTrackEnded,
      onPlay: play,
      onPause: pause,
      onNext: next,
      onPrevious: previous,
      onSeek: (ms) => void seekTo(ms),
    };
  }, [handleTrackEnded, next, pause, play, previous, seekTo]);

  const syncReconcile = useCallback(
    (generation: number, revision: number): Promise<void> =>
      runExclusive(async () => {
        if (!syncIsCurrent(generation, revision)) return;

        setStatus("starting");
        setError(null);
        try {
          const engine = await ensureEngine();
          if (!syncIsCurrent(generation, revision)) return;

          const source = syncSourceRef.current;
          const track = source.track;
          const hostSongId = source.songId;
          updateSyncItem(source);
          engine.setRepeatOne(track?.repeatOne === true);

          const publishSyncQueue = (tracks: PlayerTrack[], currentIdx: number) => {
            activeQueueRef.current = tracks;
            activeIndexRef.current = currentIdx;
            if (tracks.length > 0) setCachedPlaylist("listen-along", tracks);
            if (itemRef.current?.id === "listen-along") {
              setQueue(tracks);
            }
            if (currentIdx >= 0 && tracks[currentIdx]) {
              setNowPlaying(tracks[currentIdx]);
            }
          };

          const schedulePause = () => {
            if (syncPendingHostStopRef.current != null) {
              window.clearTimeout(syncPendingHostStopRef.current);
            }
            const hostPosition = track ? trackPositionMs(track, Date.now()) : 0;
            const edgeMs = 2_000 + 5_000;
            const midSong = Boolean(
              hostSongId &&
                track &&
                track.durationMs > 0 &&
                hostPosition > edgeMs &&
                track.durationMs - hostPosition > edgeMs,
            );

            if (midSong) {
              syncPendingHostStopRef.current = null;
              engine.pause();
              return;
            }

            syncPendingHostStopRef.current = window.setTimeout(() => {
              syncPendingHostStopRef.current = null;
              void runExclusive(async () => {
                if (!syncIsCurrent(generation, revision)) return;
                const latest = syncSourceRef.current;
                if (latest.track?.state === "playing" && latest.songId) return;
                const local = catalogItemId(engine.currentTrackId);
                const latestCanonical = canonicalSyncSongId(latest.songId, trackMetaCacheRef.current);
                if (latestCanonical && local && latestCanonical !== local) return;
                if (isPlaybackActiveState(engine.state)) engine.pause();
              });
            }, 3_500);
          };

          if (!hostSongId || !track) {
            schedulePause();
            setStatus("ready");
            return;
          }

          if (track.state !== "playing") {
            clearSyncTimers();
          }

          const hostPosition = trackPositionMs(track, Date.now());
          const local = catalogItemId(engine.currentTrackId);
          const joining = !syncHasFollowedRef.current;
          const initialCanonicalHostId =
            canonicalSyncSongId(hostSongId, trackMetaCacheRef.current) ?? hostSongId;

          // 本地可能沿预排队列先切歌，不能让晚到的歌尾旧锚点把它拉回上一首。
          if (local && local !== initialCanonicalHostId && !track.repeatOne) {
            const staleTail = shouldKeepNaturalNext({
              queueItems: activeQueueRef.current,
              hostSongId: initialCanonicalHostId,
              localSongId: local,
              hostPositionMs: hostPosition,
              hostDurationMs: track.durationMs,
            });
            if (staleTail) {
              setStatus("ready");
              return;
            }
          }

          const desiredUpcoming = track.repeatOne
            ? []
            : normalizeSyncUpcomingSongIds(source.upcomingSongIds);
          const desiredIds = [hostSongId, ...desiredUpcoming];
          const canonicalUpcoming = desiredUpcoming.map(
            (id) => canonicalSyncSongId(id, trackMetaCacheRef.current) ?? id,
          );

          let syncTracks = activeQueueRef.current;
          const needsQueueRebuild =
            local !== initialCanonicalHostId ||
            !planSyncUpcomingQueue(syncTracks, initialCanonicalHostId, canonicalUpcoming).matches ||
            mediaItemIndex(syncTracks, initialCanonicalHostId) < 0;

          if (needsQueueRebuild) {
            syncTracks = await resolveTracksByIds(desiredIds, source);
            if (!syncIsCurrent(generation, revision)) return;
          }

          const canonicalHostId =
            canonicalSyncSongId(hostSongId, trackMetaCacheRef.current) ?? hostSongId;
          const hostIdx = Math.max(0, mediaItemIndex(syncTracks, canonicalHostId));
          const hostTrack = syncTracks[hostIdx] ?? fallbackTrackForSync(hostSongId, source);
          const syncItem = syncItemRef.current ?? syncItemForSource(source);

          if (local !== canonicalHostId) {
            syncReadySongIdRef.current = null;
            const wantPlay = track.state === "playing";
            const songChanged = syncAlignedSongIdRef.current !== canonicalHostId;
            const latestHostPos = trackPositionMs(syncSourceRef.current.track ?? track, Date.now());
            const startAtPos =
              !wantPlay ||
              joining ||
              (songChanged && shouldSeekAfterTrackChange(track.positionMs, 5_000));
            const startSec = startAtPos ? latestHostPos / 1000 : 0;

            publishSyncQueue(syncTracks, hostIdx);
            setActiveItem(syncItem);
            activeItemRef.current = syncItem;
            setActive(true);
            activeRef.current = true;

            await engine.load(hostTrack, { autoPlay: wantPlay, startTimeSec: startSec });
            if (!syncIsCurrent(generation, revision)) return;

            if (wantPlay) {
              const afterHostPos = trackPositionMs(syncSourceRef.current.track ?? track, Date.now());
              if (startAtPos) {
                syncLagMsRef.current = 0;
              } else {
                syncLagMsRef.current = playbackLagMs(afterHostPos, engine.currentPositionMs);
              }
            } else {
              syncLagMsRef.current = 0;
            }

            syncReadySongIdRef.current = canonicalHostId;
            syncHasFollowedRef.current = true;
            syncAlignedSongIdRef.current = canonicalHostId;
            setStatus("ready");
            return;
          }

          publishSyncQueue(syncTracks, hostIdx);
          setActiveItem(syncItem);
          activeItemRef.current = syncItem;
          setActive(true);
          activeRef.current = true;

          if (track.state !== "playing") {
            if (isPlaybackActiveState(engine.state)) engine.pause();
            const targetMs = trackPositionMs(syncSourceRef.current.track ?? track, Date.now());
            if (
              needsResync(
                engine.currentPositionMs,
                targetMs,
                5_000,
                track.repeatOne ? track.durationMs : 0,
              )
            ) {
              await engine.seekTo(targetMs / 1000);
            }
            if (!syncIsCurrent(generation, revision)) return;
            syncReadySongIdRef.current = canonicalHostId;
            syncHasFollowedRef.current = true;
            syncAlignedSongIdRef.current = canonicalHostId;
            syncLagMsRef.current = 0;
            setStatus("ready");
            return;
          }

          if (!isPlaybackActiveState(engine.state)) {
            await engine.play();
            if (!syncIsCurrent(generation, revision)) return;
          }

          const localNow = engine.currentPositionMs;
          const latestHostPosition = trackPositionMs(
            syncSourceRef.current.track ?? track,
            Date.now(),
          );
          const songChanged = syncAlignedSongIdRef.current !== canonicalHostId;
          const mustAlign =
            joining ||
            (songChanged && shouldSeekAfterTrackChange(track.positionMs, 5_000)) ||
            (!songChanged &&
              isHostSeek(
                localNow,
                syncLagMsRef.current,
                latestHostPosition,
                5_000,
                track.repeatOne ? track.durationMs : 0,
              ));

          if (mustAlign) {
            await engine.seekTo(latestHostPosition / 1000);
            syncLagMsRef.current = 0;
          } else if (songChanged) {
            syncLagMsRef.current = playbackLagMs(latestHostPosition, localNow);
          }
          if (!syncIsCurrent(generation, revision)) return;

          syncReadySongIdRef.current = canonicalHostId;
          syncHasFollowedRef.current = true;
          syncAlignedSongIdRef.current = canonicalHostId;
          setStatus("ready");
        } catch (caught) {
          if (!syncIsCurrent(generation, revision)) return;
          cancelSyncFollow();
          setError(describe(caught));
          setStatus("error");
        }
      }),
    [
      cancelSyncFollow,
      clearSyncTimers,
      ensureEngine,
      resolveTracksByIds,
      runExclusive,
      syncIsCurrent,
      updateSyncItem,
    ],
  );

  useEffect(() => {
    if (!syncing) return;
    void syncReconcile(syncGenerationRef.current, syncRevisionRef.current);
  }, [syncReconcile, syncSource, syncing]);

  useEffect(() => {
    if (!syncing) return;
    const generation = syncGenerationRef.current;
    const timer = window.setInterval(() => {
      const engine = engineRef.current;
      const revision = syncRevisionRef.current;
      if (!engine || !syncIsCurrent(generation, revision)) return;
      const source = syncSourceRef.current;
      const track = source.track;
      const songId = canonicalSyncSongId(source.songId, trackMetaCacheRef.current);
      if (!track || !songId || track.state !== "playing") return;
      if (syncReadySongIdRef.current !== songId) return;
      if (catalogItemId(engine.currentTrackId) !== songId) return;
      if (engine.state !== PLAYBACK_STATE.playing) return;

      const host = trackPositionMs(track, Date.now());
      const target = followTargetMs(host, syncLagMsRef.current);
      if (
        !needsResync(
          engine.currentPositionMs,
          target,
          5_000,
          track.repeatOne ? track.durationMs : 0,
        )
      ) {
        return;
      }

      void runExclusive(async () => {
        if (!syncIsCurrent(generation, revision)) return;
        const latest = syncSourceRef.current;
        const latestSongId = canonicalSyncSongId(latest.songId, trackMetaCacheRef.current);
        if (
          !latest.track ||
          !latestSongId ||
          latest.track.state !== "playing" ||
          syncReadySongIdRef.current !== latestSongId ||
          catalogItemId(engine.currentTrackId) !== latestSongId
        ) {
          return;
        }
        await engine.seekTo(
          followTargetMs(trackPositionMs(latest.track, Date.now()), syncLagMsRef.current) / 1000,
        );
      }).catch(() => {});
    }, 20_000);

    return () => window.clearInterval(timer);
  }, [runExclusive, syncIsCurrent, syncing]);

  const startSync = useCallback(() => {
    if (!PLAYER_KEY_ENDPOINT) return;
    if (syncingRef.current) {
      const current = syncItemRef.current;
      if (current) {
        setItem(current);
        itemRef.current = current;
      }
      const loaded = activeItemRef.current?.id === "listen-along";
      setQueue(loaded ? activeQueueRef.current : []);
      setNowPlaying(loaded ? (activeQueueRef.current[activeIndexRef.current] ?? null) : null);
      setOpen(true);
      openRef.current = true;
      return;
    }

    syncGenerationRef.current += 1;
    resetSyncSession();
    syncingRef.current = true;
    setSyncing(true);
    setError(null);
    setStatus("starting");
    const virtual = syncItemForSource(syncSourceRef.current, syncItemRef.current);
    syncItemRef.current = virtual;
    setItem(virtual);
    itemRef.current = virtual;
    setOpen(true);
    openRef.current = true;
    setQueue([]);
    setNowPlaying(null);
  }, [resetSyncSession]);

  const toggleSync = useCallback(() => {
    if (syncingRef.current) {
      cancelSyncFollow();
    } else {
      startSync();
    }
  }, [cancelSyncFollow, startSync]);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      syncingRef.current = false;
      syncGenerationRef.current += 1;
      clearSyncTimers();
      engineRef.current?.dispose();
      engineRef.current = null;
      enginePromiseRef.current = null;
    };
  }, [clearSyncTimers]);

  const visibleNowPlaying = isItemActive ? nowPlaying : null;
  const visibleAudioQuality = isItemActive ? audioQuality : null;

  return useMemo<WebPlayer>(
    () => ({
      status,
      error,
      item,
      activeItem,
      isItemActive,
      open,
      playbackState,
      nowPlaying: visibleNowPlaying,
      audioQuality: visibleAudioQuality,
      queue,
      active,
      openWith,
      openDialog,
      closeDialog,
      play,
      pause,
      toggle,
      next,
      previous,
      seekTo,
      playAt,
      preloadTrack,
      stop,
      subscribeTime,
      getTimeSnapshot,
      setSyncSource,
      toggleSync,
      startSync,
      syncing,
      syncAvailable: Boolean(PLAYER_KEY_ENDPOINT && syncSource.songId),
      syncWaiting:
        syncing &&
        (!syncSource.songId || !syncSource.track || syncSource.track.state !== "playing"),
    }),
    [
      status,
      error,
      item,
      activeItem,
      isItemActive,
      open,
      playbackState,
      visibleNowPlaying,
      visibleAudioQuality,
      queue,
      active,
      openWith,
      openDialog,
      closeDialog,
      play,
      pause,
      toggle,
      next,
      previous,
      seekTo,
      playAt,
      preloadTrack,
      stop,
      subscribeTime,
      getTimeSnapshot,
      setSyncSource,
      toggleSync,
      startSync,
      syncing,
      syncSource,
    ],
  );
}
