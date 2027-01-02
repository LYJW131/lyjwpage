import type { PlayerTrack } from "@/lib/web-player";

export const TRACK_HOVER_PRELOAD_DELAY_MS = 150;

type NavigatorWithConnection = {
  connection?: { saveData?: boolean } | null;
};

export function isSaveDataEnabled(nav?: NavigatorWithConnection | null): boolean {
  const source =
    nav !== undefined
      ? nav
      : typeof navigator !== "undefined"
        ? (navigator as NavigatorWithConnection)
        : null;
  return source?.connection?.saveData === true;
}

export type TrackRowPreloader = {
  onPointerEnter: (track: PlayerTrack, pointerType: string, isCurrent: boolean) => void;
  onPointerLeave: () => void;
  onPointerDown: (track: PlayerTrack, pointerType: string, isCurrent: boolean) => void;
  cancel: () => void;
};

type TimerHandle = ReturnType<typeof setTimeout>;

export function createTrackRowPreloader(opts: {
  onPreload: (track: PlayerTrack) => void;
  delayMs?: number;
  isSaveData?: () => boolean;
  setTimer?: (fn: () => void, ms: number) => TimerHandle;
  clearTimer?: (handle: TimerHandle) => void;
}): TrackRowPreloader {
  const delayMs = opts.delayMs ?? TRACK_HOVER_PRELOAD_DELAY_MS;
  const checkSaveData = opts.isSaveData ?? isSaveDataEnabled;
  const schedule = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const cancelTimer = opts.clearTimer ?? ((handle) => clearTimeout(handle));

  let hoverTimer: TimerHandle | null = null;

  const cancel = () => {
    if (hoverTimer !== null) {
      cancelTimer(hoverTimer);
      hoverTimer = null;
    }
  };

  const canPreload = (track: PlayerTrack, isCurrent: boolean): boolean => {
    if (isCurrent) return false;
    if (!track.enhancedHls?.trim()) return false;
    if (checkSaveData()) return false;
    return true;
  };

  return {
    onPointerEnter(track, pointerType, isCurrent) {
      cancel();
      if (pointerType !== "mouse") return;
      if (!canPreload(track, isCurrent)) return;
      hoverTimer = schedule(() => {
        hoverTimer = null;
        if (!checkSaveData()) opts.onPreload(track);
      }, delayMs);
    },
    onPointerLeave() {
      cancel();
    },
    onPointerDown(track, pointerType, isCurrent) {
      cancel();
      if (pointerType === "mouse") return;
      if (!canPreload(track, isCurrent)) return;
      opts.onPreload(track);
    },
    cancel,
  };
}
