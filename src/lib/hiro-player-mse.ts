import { PREFETCH_KEY, type Segment } from "amcore-hiro-ts/hls";
import type { PlaybackRequest, ResolvedStream } from "amcore-hiro-ts/playback";

import {
  STREAM_QUALITY_DEFAULT,
  STREAM_QUALITY_PRIORITY,
} from "@/lib/hiro-player-quality";
import type { PlayerTrack } from "@/lib/web-player";

export type MediaSourceCtor = {
  new (): MediaSource;
  isTypeSupported(type: string): boolean;
};

type ManagedMediaSourceGlobal = typeof globalThis & {
  MediaSource?: MediaSourceCtor;
  ManagedMediaSource?: MediaSourceCtor;
};

export function resolveMediaSourceCtor(): { ctor: MediaSourceCtor; managed: boolean } | null {
  const g = globalThis as ManagedMediaSourceGlobal;
  if (typeof g.MediaSource === "function") {
    return { ctor: g.MediaSource, managed: false };
  }
  if (typeof g.ManagedMediaSource === "function") {
    return { ctor: g.ManagedMediaSource, managed: true };
  }
  return null;
}

export function mseMimeTypeForStream(stream: Pick<ResolvedStream, "codec" | "variant">): string {
  const raw = stream.variant?.codecs?.split(",")[0]?.trim() ?? "";
  if (raw.startsWith("mp4a.")) return `audio/mp4; codecs="${raw}"`;
  switch (stream.codec.toLowerCase()) {
    case "he":
    case "he-binaural":
    case "he-downmix":
      return 'audio/mp4; codecs="mp4a.40.5"';
    default:
      return 'audio/mp4; codecs="mp4a.40.2"';
  }
}

export function buildSegmentStarts(segments: readonly Pick<Segment, "duration">[]): number[] {
  const starts: number[] = [];
  let acc = 0;
  for (const seg of segments) {
    starts.push(acc);
    acc += seg.duration > 0 ? seg.duration : 0;
  }
  return starts;
}

export function findSegmentIndex(
  segments: readonly Pick<Segment, "duration">[],
  starts: readonly number[],
  timeSec: number,
): number {
  if (segments.length === 0) return -1;
  if (timeSec <= 0) return 0;
  for (let i = 0; i < segments.length; i++) {
    const start = starts[i] ?? 0;
    const end = start + (segments[i]?.duration ?? 0);
    if (timeSec < end) return i;
  }
  return segments.length - 1;
}

export function isTimeBuffered(
  buffered: Pick<TimeRanges, "length" | "start" | "end"> | null | undefined,
  timeSec: number,
  toleranceSec = 0.25,
): boolean {
  if (!buffered || buffered.length === 0) return false;
  for (let i = 0; i < buffered.length; i++) {
    if (timeSec >= buffered.start(i) - toleranceSec && timeSec <= buffered.end(i) + toleranceSec) {
      return true;
    }
  }
  return false;
}

export function requiredKeyUriForSegment(
  segment: Pick<Segment, "keyURI"> | undefined,
  playlistKeys: readonly string[],
): string {
  return segment?.keyURI || playlistKeys[0] || PREFETCH_KEY;
}

export function buildResolveRequest(
  track: Pick<PlayerTrack, "id" | "storefront" | "enhancedHls">,
  opts: { ahead?: boolean; signal?: AbortSignal } = {},
): PlaybackRequest | null {
  const enhancedHls = track.enhancedHls?.trim() ?? "";
  if (!enhancedHls) return null;

  return {
    id: track.id,
    kind: "catalog",
    quality: STREAM_QUALITY_DEFAULT,
    qualityPriority: [...STREAM_QUALITY_PRIORITY],
    storefront: track.storefront || undefined,
    enhancedHls,
    ahead: opts.ahead,
    signal: opts.signal,
  };
}

export function isAbortError(error: unknown): boolean {
  if (error instanceof DOMException && error.name === "AbortError") return true;
  if (error instanceof Error && error.name === "AbortError") return true;
  const msg = error instanceof Error ? error.message : String(error);
  return (
    msg.includes("interrupted by a new load request") ||
    msg.includes("interrupted by a call to pause") ||
    /operation was aborted/i.test(msg)
  );
}

export function waitForEvent(target: EventTarget, eventName: string, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      return;
    }
    const onEvent = () => {
      cleanup();
      resolve();
    };
    const onAbort = () => {
      cleanup();
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    const cleanup = () => {
      target.removeEventListener(eventName, onEvent);
      signal?.removeEventListener("abort", onAbort);
    };
    target.addEventListener(eventName, onEvent, { once: true });
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export function asArrayBufferSlice(bytes: Uint8Array): ArrayBuffer {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
}
