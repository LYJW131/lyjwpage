"use client";

import { useReducedMotion } from "motion/react";
import { useEffect, useRef, useState } from "react";

import { HeroLyrics, HeroLyricsSkeleton } from "@/components/live/hero-lyrics";
import { useLyrics } from "@/hooks/use-lyrics";
import type { WebPlayer } from "@/hooks/use-web-player";
import { trackPositionMs } from "@/lib/track-position";
import { PLAYBACK_STATE, type PlayerTrack } from "@/lib/web-player";
import { catalogItemId } from "@shared/playing-queue";
import type { LocalNowPlaying } from "@shared/types";

export function PlayerLyrics({
  player,
  nowPlaying,
  active,
  seekEvent,
}: {
  player: Pick<WebPlayer, "playbackState" | "subscribeTime" | "getTimeSnapshot">;
  nowPlaying: PlayerTrack | null;
  active: boolean;
  seekEvent?: { targetMs: number; at: number } | null;
}) {
  const { playbackState, subscribeTime, getTimeSnapshot } = player;
  const songId = active ? catalogItemId(nowPlaying?.id) : null;
  const hasLyrics = nowPlaying?.hasLyrics ?? true;
  const { lyrics, songwriters, isLoading } = useLyrics(
    songId,
    hasLyrics,
    undefined,
    nowPlaying?.storefront,
  );
  const reduced = useReducedMotion();
  const [anchor, setAnchor] = useState<LocalNowPlaying | null>(null);
  const anchorRef = useRef<LocalNowPlaying | null>(null);

  useEffect(() => {
    anchorRef.current = anchor;
  }, [anchor]);

  const [prevSeekEvent, setPrevSeekEvent] = useState(seekEvent);
  if (seekEvent !== prevSeekEvent) {
    setPrevSeekEvent(seekEvent);
    if (seekEvent && songId) {
      const { durationMs } = getTimeSnapshot();
      setAnchor({
        source: "apple-music",
        state: playbackState === PLAYBACK_STATE.playing ? "playing" : "paused",
        title: nowPlaying?.name ?? null,
        artist: nowPlaying?.artistName ?? null,
        album: nowPlaying?.albumName ?? null,
        trackId: songId,
        artworkUrl: null,
        positionMs: Math.max(0, seekEvent.targetMs),
        durationMs: Math.max(0, durationMs || nowPlaying?.durationMs || 0),
        repeatOne: false,
        observedAt: seekEvent.at,
      });
    }
  }

  useEffect(() => {
    if (!songId) return;
    const isPlaying = playbackState === PLAYBACK_STATE.playing;

    const syncAnchor = (posMs: number, durMs: number) => {
      setAnchor({
        source: "apple-music",
        state: isPlaying ? "playing" : "paused",
        title: nowPlaying?.name ?? null,
        artist: nowPlaying?.artistName ?? null,
        album: nowPlaying?.albumName ?? null,
        trackId: songId,
        artworkUrl: null,
        positionMs: Math.max(0, posMs),
        durationMs: Math.max(0, durMs || nowPlaying?.durationMs || 0),
        repeatOne: false,
        observedAt: Date.now(),
      });
    };

    const initial = getTimeSnapshot();
    syncAnchor(initial.positionMs, initial.durationMs);

    // 正常播放不重建歌词锚点，避免音频时间戳抖动打断平滑推进。
    return subscribeTime((currentMs, durMs) => {
      if (!anchorRef.current || !isPlaying) return;
      const estimatedMs = trackPositionMs(anchorRef.current, Date.now());
      if (Math.abs(currentMs - estimatedMs) > 1500) {
        syncAnchor(currentMs, durMs);
      }
    });
  }, [playbackState, subscribeTime, getTimeSnapshot, songId, nowPlaying]);

  if (!songId) return null;
  if (!lyrics && !isLoading) return null;
  const track = anchor?.trackId === songId ? anchor : null;

  return (
    <div className="mt-3 border-t border-line pt-2">
      {lyrics && track ? (
        <HeroLyrics
          lyrics={lyrics}
          track={track}
          songwriters={songwriters}
          reduced={Boolean(reduced)}
        />
      ) : (
        <HeroLyricsSkeleton />
      )}
    </div>
  );
}
