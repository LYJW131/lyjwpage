import { PREFETCH_KEY, type Segment } from "amcore-hiro-ts/hls";
import {
  decryptClassicMp4,
  decryptFragmentDetailed,
  plausibilityChecker,
  type FragmentKeyset,
  type KeyIV,
} from "amcore-hiro-ts/mp4";
import { DirectFetchHttpClient } from "amcore-hiro-ts/net";
import { PlaybackResolver, type PlaybackRequest, type ResolvedStream } from "amcore-hiro-ts/playback";
import { computeSoundCheck, volumeToLinearGain } from "amcore-hiro-ts/player";
import { WrapperClient } from "amcore-hiro-ts/wrapper";

import {
  formatAudioQuality,
  STREAM_QUALITY_DEFAULT,
  STREAM_QUALITY_PRIORITY,
} from "@/lib/hiro-player-quality";
import {
  PLAYBACK_STATE,
  PLAYER_WRAPPER_ENDPOINT,
  type AudioQualityInfo,
  type PlayerTrack,
} from "@/lib/web-player";

const BUFFER_AHEAD_SEC = 28;
const EVICT_BEHIND_SEC = 45;
const STREAM_CACHE_MAX = 12;
const STREAM_CACHE_TTL_MS = 10 * 60 * 1000;

type MediaSourceCtor = {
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
  opts: {
    classicOnly?: boolean;
    ahead?: boolean;
    fallbackWithoutRegion?: boolean;
    signal?: AbortSignal;
  } = {},
): PlaybackRequest {
  const quality = opts.classicOnly ? "aac-classic" : STREAM_QUALITY_DEFAULT;
  const qualityPriority = opts.classicOnly ? undefined : [...STREAM_QUALITY_PRIORITY];
  const region = !opts.fallbackWithoutRegion && track.storefront ? track.storefront : undefined;
  const enhancedHls =
    !opts.classicOnly && !opts.fallbackWithoutRegion && track.enhancedHls?.trim()
      ? track.enhancedHls.trim()
      : undefined;

  return {
    id: track.id,
    kind: "catalog",
    quality,
    qualityPriority,
    storefront: region,
    enhancedHls,
    ahead: opts.ahead,
    signal: opts.signal,
  };
}

function isAbortError(error: unknown): boolean {
  if (error instanceof DOMException && error.name === "AbortError") return true;
  if (error instanceof Error && error.name === "AbortError") return true;
  const msg = error instanceof Error ? error.message : String(error);
  return (
    msg.includes("interrupted by a new load request") ||
    msg.includes("interrupted by a call to pause") ||
    /operation was aborted/i.test(msg)
  );
}

function waitForEvent(target: EventTarget, eventName: string, signal?: AbortSignal): Promise<void> {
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

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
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

function asArrayBufferSlice(bytes: Uint8Array): ArrayBuffer {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
}

export type EngineCallbacks = {
  onStateChange?: (state: number) => void;
  onTimeUpdate?: (positionMs: number, durationMs: number) => void;
  onQualityChange?: (quality: AudioQualityInfo | null) => void;
  onEnded?: () => void;
  onError?: (error: Error) => void;
  onMediaAction?: (action: "play" | "pause" | "next" | "previous" | "seek", seekMs?: number) => void;
};

type CachedPreparedTrack = {
  stream: ResolvedStream;
  seg0Bytes: Uint8Array | null;
  cachedAt: number;
};

type ActiveMseSession = {
  stream: ResolvedStream;
  keysByUri: Map<string, KeyIV>;
  keyPromises: Map<string, Promise<KeyIV>>;
  verifiedKeyUris: Set<string>;
  storefront: string;
  starts: number[];
  mediaSource: MediaSource;
  sourceBuffer: SourceBuffer;
  objectUrl: string;
  appended: Set<number>;
  eosCalled: boolean;
  pumpRunning: boolean;
  pumpRequested: boolean;
  pumpAbort: AbortController | null;
  seekAbort: AbortController | null;
  keyBgAbort: AbortController;
  targetAnchorSec: number | null;
};

export class HiroPlayerEngine {
  private readonly wrapper: WrapperClient;
  private readonly directHttp: DirectFetchHttpClient;
  private readonly resolver: PlaybackResolver;
  private readonly audio: HTMLAudioElement;
  private readonly callbacks: EngineCallbacks;

  private statusPromise: Promise<void> | null = null;
  private sharedPrefetchKey: KeyIV | null = null;
  private sharedPrefetchPromise: Promise<KeyIV> | null = null;
  private readonly preparedCache = new Map<string, CachedPreparedTrack>();
  private readonly preparedInflight = new Map<string, Promise<CachedPreparedTrack>>();
  private preloadAbort: AbortController | null = null;

  private loadGen = 0;
  private loadAbort: AbortController | null = null;
  private mse: ActiveMseSession | null = null;
  private classicUrl: string | null = null;

  private currentTrack: PlayerTrack | null = null;
  private currentQuality: AudioQualityInfo | null = null;
  private playbackState: number = PLAYBACK_STATE.none;
  private durationMs = 0;
  private soundCheckGain = 1;
  private volume = 1;
  private repeatOne = false;
  private disposed = false;

  constructor(callbacks: EngineCallbacks = {}, endpoint = PLAYER_WRAPPER_ENDPOINT) {
    if (!endpoint) {
      throw new Error("Player backend endpoint is not configured");
    }
    this.callbacks = callbacks;
    this.directHttp = new DirectFetchHttpClient();
    this.wrapper = new WrapperClient({
      address: endpoint,
      httpClient: this.directHttp,
    });
    this.resolver = new PlaybackResolver({
      wrapper: this.wrapper,
      directHttp: this.directHttp,
    });
    this.audio = document.createElement("audio");
    this.audio.preload = "auto";
    this.bindAudioEvents();
  }

  get state(): number {
    return this.playbackState;
  }

  get currentTrackId(): string | null {
    return this.currentTrack?.id ?? null;
  }

  get audioQuality(): AudioQualityInfo | null {
    return this.currentQuality;
  }

  get currentPositionMs(): number {
    const t = this.audio.currentTime;
    return Number.isFinite(t) && t > 0 ? t * 1000 : 0;
  }

  get currentDurationMs(): number {
    const d = this.audio.duration;
    if (Number.isFinite(d) && d > 0) return d * 1000;
    return this.durationMs;
  }

  setVolume(next: number): void {
    this.volume = Math.max(0, Math.min(1, Number.isFinite(next) ? next : 1));
    this.applyGain();
  }

  setRepeatOne(enabled: boolean): void {
    this.repeatOne = enabled;
    this.audio.loop = enabled;
  }

  // 打开弹窗时静默预热 /status 与全站共用的开场 PREFETCH_KEY（adamId=0），避免首播冷启动等待密钥。
  warmUp(storefront?: string): void {
    if (this.disposed) return;
    void this.ensureStatus()
      .then(() => this.ensureSharedPrefetchKey(storefront))
      .catch(() => undefined);
  }

  // 用户在上一首仍在加载时连点切歌，立刻中止旧加载，不让旧请求卡住操作队列。
  cancelPendingLoad(): void {
    if (this.loadAbort) {
      this.loadGen++;
      this.loadAbort.abort();
      this.loadAbort = null;
    }
  }

  private applyGain(): void {
    // 流行曲的 Sound Check 目标 -16 LKFS 绝大多数为衰减，直接乘在 audio.volume 上兼顾响度均衡与零延迟。
    const effective = volumeToLinearGain(this.volume) * Math.min(1, this.soundCheckGain);
    this.audio.volume = Math.max(0, Math.min(1, effective));
  }

  private setQuality(next: AudioQualityInfo | null): void {
    this.currentQuality = next;
    this.callbacks.onQualityChange?.(next);
  }

  private setState(next: number): void {
    if (this.playbackState === next) return;
    this.playbackState = next;
    this.callbacks.onStateChange?.(next);
  }

  private emitTime(): void {
    this.callbacks.onTimeUpdate?.(this.currentPositionMs, this.currentDurationMs);
  }

  private bindAudioEvents(): void {
    this.audio.addEventListener("playing", () => {
      this.setState(PLAYBACK_STATE.playing);
      this.emitTime();
    });
    this.audio.addEventListener("pause", () => {
      if (this.audio.ended || this.playbackState === PLAYBACK_STATE.stopped || this.playbackState === PLAYBACK_STATE.none) {
        return;
      }
      this.setState(PLAYBACK_STATE.paused);
      this.emitTime();
    });
    this.audio.addEventListener("waiting", () => {
      if (this.playbackState !== PLAYBACK_STATE.none && this.playbackState !== PLAYBACK_STATE.stopped) {
        this.setState(PLAYBACK_STATE.waiting);
      }
      this.kickPump();
    });
    this.audio.addEventListener("seeking", () => {
      if (this.playbackState === PLAYBACK_STATE.playing || this.playbackState === PLAYBACK_STATE.waiting) {
        this.setState(PLAYBACK_STATE.seeking);
      }
      this.kickPump();
    });
    this.audio.addEventListener("seeked", () => {
      if (this.audio.paused) {
        if (this.playbackState !== PLAYBACK_STATE.none && this.playbackState !== PLAYBACK_STATE.stopped) {
          this.setState(PLAYBACK_STATE.paused);
        }
      } else {
        this.setState(PLAYBACK_STATE.playing);
      }
      this.emitTime();
      this.kickPump();
    });
    this.audio.addEventListener("timeupdate", () => {
      this.emitTime();
      this.kickPump();
    });
    this.audio.addEventListener("ended", () => {
      if (this.repeatOne) return;
      this.setState(PLAYBACK_STATE.ended);
      this.emitTime();
      this.callbacks.onEnded?.();
    });
    this.audio.addEventListener("error", () => {
      if (this.playbackState === PLAYBACK_STATE.none || this.playbackState === PLAYBACK_STATE.stopped) return;
      const err = this.audio.error;
      const message = err ? `Audio playback error (code ${err.code})` : "Audio playback error";
      this.callbacks.onError?.(new Error(message));
    });
  }

  private ensureStatus(signal?: AbortSignal): Promise<void> {
    if (!this.statusPromise) {
      this.statusPromise = this.wrapper
        .status()
        .then(() => undefined)
        .catch((error: unknown) => {
          this.statusPromise = null;
          throw error;
        });
    }
    return signal ? raceAbort(this.statusPromise, signal) : this.statusPromise;
  }

  private async fetchSingleKey(
    adamId: string,
    uri: string,
    storefront: string | undefined,
    forceRefresh: boolean,
    signal?: AbortSignal,
  ): Promise<KeyIV> {
    await this.ensureStatus(signal);
    const reqAdam = uri === PREFETCH_KEY ? "0" : adamId;
    if (forceRefresh && uri !== PREFETCH_KEY) {
      this.wrapper.invalidateKey(uri);
    }
    let fetched: { key: Uint8Array; iv: Uint8Array };
    try {
      fetched = await this.wrapper.key(reqAdam, uri, {
        region: storefront || undefined,
        signal,
      });
    } catch (error) {
      if (signal?.aborted || !storefront) throw error;
      fetched = await this.wrapper.key(reqAdam, uri, { signal });
    }
    return { key: fetched.key, iv: fetched.iv };
  }

  private ensureSharedPrefetchKey(storefront?: string, forceRefresh = false): Promise<KeyIV> {
    if (!forceRefresh && this.sharedPrefetchKey) {
      return Promise.resolve(this.sharedPrefetchKey);
    }
    if (!forceRefresh && this.sharedPrefetchPromise) {
      return this.sharedPrefetchPromise;
    }
    const promise = this.ensureStatus()
      .then(() => this.fetchSingleKey("0", PREFETCH_KEY, storefront, forceRefresh))
      .then((kv) => {
        this.sharedPrefetchKey = kv;
        return kv;
      })
      .finally(() => {
        if (this.sharedPrefetchPromise === promise) {
          this.sharedPrefetchPromise = null;
        }
      });
    this.sharedPrefetchPromise = promise;
    return promise;
  }

  private getCachedPrepared(trackId: string): CachedPreparedTrack | null {
    const hit = this.preparedCache.get(trackId);
    if (!hit) return null;
    if (Date.now() - hit.cachedAt > STREAM_CACHE_TTL_MS) {
      this.preparedCache.delete(trackId);
      return null;
    }
    // 命中后移至末尾保持 LRU 顺序。
    this.preparedCache.delete(trackId);
    this.preparedCache.set(trackId, hit);
    return hit;
  }

  private storePrepared(trackId: string, entry: CachedPreparedTrack): void {
    this.preparedCache.delete(trackId);
    this.preparedCache.set(trackId, entry);
    while (this.preparedCache.size > STREAM_CACHE_MAX) {
      const oldest = this.preparedCache.keys().next().value;
      if (oldest !== undefined) this.preparedCache.delete(oldest);
      else break;
    }
  }

  private async resolveStreamWithFallback(
    track: PlayerTrack,
    opts: { classicOnly?: boolean; ahead?: boolean; signal?: AbortSignal } = {},
  ): Promise<ResolvedStream> {
    const primary = buildResolveRequest(track, opts);
    if (!primary.enhancedHls) {
      await this.ensureStatus(opts.signal);
    }

    try {
      return await this.resolver.resolve(primary);
    } catch (error) {
      if (opts.signal?.aborted || !primary.storefront) throw error;
      await this.ensureStatus(opts.signal);
      return await this.resolver.resolve(
        buildResolveRequest(track, { ...opts, fallbackWithoutRegion: true }),
      );
    }
  }

  private async fetchSegmentBytes(seg: Segment, signal?: AbortSignal): Promise<Uint8Array> {
    const headers: Record<string, string> = {};
    if (seg.byteRange) {
      const start = seg.byteRange.offset;
      const end = start + seg.byteRange.length - 1;
      headers.Range = `bytes=${start}-${end}`;
    }
    const resp = await this.directHttp.do({
      method: "GET",
      url: seg.uri,
      headers,
      signal,
    });
    if (resp.status < 200 || resp.status >= 300) {
      throw new Error(`Audio segment returned ${resp.status}`);
    }
    return resp.body;
  }

  // 预取只拿流清单与首片加密分片并预热共用 PREFETCH_KEY，不提前消耗曲目专属 /key 额度。
  async preload(track: PlayerTrack): Promise<void> {
    if (this.disposed) return;
    if (this.getCachedPrepared(track.id) || this.preparedInflight.has(track.id)) return;
    this.preloadAbort?.abort();
    const ac = new AbortController();
    this.preloadAbort = ac;

    const task = (async (): Promise<CachedPreparedTrack> => {
      const mse = resolveMediaSourceCtor();
      const [stream] = await Promise.all([
        this.resolveStreamWithFallback(track, {
          classicOnly: !mse,
          ahead: true,
          signal: ac.signal,
        }),
        this.ensureSharedPrefetchKey(track.storefront).catch(() => undefined),
      ]);
      if (ac.signal.aborted) {
        throw ac.signal.reason ?? new DOMException("Aborted", "AbortError");
      }
      let seg0Bytes: Uint8Array | null = null;
      const seg0 = stream.mediaPlaylist?.segments[0];
      if (seg0) {
        seg0Bytes = await this.fetchSegmentBytes(seg0, ac.signal).catch(() => null);
      }
      const entry: CachedPreparedTrack = { stream, seg0Bytes, cachedAt: Date.now() };
      this.storePrepared(track.id, entry);
      return entry;
    })();

    this.preparedInflight.set(track.id, task);
    try {
      await task;
    } catch {
      // 预取失败不影响当前播放，切歌时按常规路径重拉。
    } finally {
      if (this.preparedInflight.get(track.id) === task) {
        this.preparedInflight.delete(track.id);
      }
    }
  }

  private ensureSessionKey(
    session: ActiveMseSession,
    uri: string,
    forceRefresh: boolean,
    signal?: AbortSignal,
  ): Promise<KeyIV> {
    if (!forceRefresh) {
      const existing = session.keysByUri.get(uri);
      if (existing) return Promise.resolve(existing);
      if (uri === PREFETCH_KEY && this.sharedPrefetchKey) {
        session.keysByUri.set(uri, this.sharedPrefetchKey);
        return Promise.resolve(this.sharedPrefetchKey);
      }
      const inflight = session.keyPromises.get(uri);
      if (inflight) return inflight;
    }

    const promise = (
      uri === PREFETCH_KEY
        ? this.ensureSharedPrefetchKey(session.storefront, forceRefresh)
        : this.fetchSingleKey(session.stream.id, uri, session.storefront, forceRefresh, signal)
    )
      .then((kv) => {
        session.keysByUri.set(uri, kv);
        return kv;
      })
      .finally(() => {
        if (session.keyPromises.get(uri) === promise) {
          session.keyPromises.delete(uri);
        }
      });

    session.keyPromises.set(uri, promise);
    return promise;
  }

  private buildKeyset(session: ActiveMseSession, fallbackKey: KeyIV): FragmentKeyset {
    const media = session.stream.mediaPlaylist!;
    const uris = media.keys.length > 0 ? media.keys : [PREFETCH_KEY];
    const byDescIndex = new Map<number, KeyIV>();
    for (let i = 0; i < uris.length; i++) {
      const kv = session.keysByUri.get(uris[i]!);
      if (kv) byDescIndex.set(i + 1, kv);
    }
    return {
      byDescIndex,
      fallback: fallbackKey,
      defaultDescIndex: session.stream.initDefaults?.defaultSampleDescIndex ?? 1,
      tencByDescIndex: session.stream.tencByDescIndex,
    };
  }

  private prefetchRemainingSessionKeys(session: ActiveMseSession, skipUri: string): void {
    const media = session.stream.mediaPlaylist;
    if (!media) return;
    for (const uri of media.keys) {
      if (uri === skipUri || session.keysByUri.has(uri) || session.keyPromises.has(uri)) continue;
      void this.ensureSessionKey(session, uri, false, session.keyBgAbort.signal).catch(() => undefined);
    }
  }

  async load(
    track: PlayerTrack,
    opts: { autoPlay?: boolean; startTimeSec?: number } = {},
  ): Promise<void> {
    if (this.disposed) return;
    const autoPlay = opts.autoPlay ?? true;
    const startSec = Math.max(0, opts.startTimeSec ?? 0);

    const gen = ++this.loadGen;
    this.teardownMedia();
    this.currentTrack = track;
    this.durationMs = track.durationMs;
    this.setQuality(null);
    this.setState(PLAYBACK_STATE.loading);
    this.emitTime();

    const ac = new AbortController();
    this.loadAbort = ac;

    try {
      const mseInfo = resolveMediaSourceCtor();
      let stream: ResolvedStream;
      let cachedSeg0: Uint8Array | null = null;

      // 首段几乎总用共用 PREFETCH_KEY，解析流的同时并行确保 PREFETCH_KEY 已就绪。
      const prefetchKeyWarm = this.ensureSharedPrefetchKey(track.storefront).catch(() => undefined);

      const cached = this.getCachedPrepared(track.id);
      if (cached) {
        stream = cached.stream;
        cachedSeg0 = cached.seg0Bytes;
      } else {
        const inflight = this.preparedInflight.get(track.id);
        let prepared: CachedPreparedTrack | null = null;
        if (inflight) {
          prepared = await raceAbort(inflight, ac.signal).catch(() => null);
        } else {
          this.preloadAbort?.abort();
          this.preloadAbort = null;
        }
        if (gen !== this.loadGen || ac.signal.aborted) return;

        if (prepared) {
          stream = prepared.stream;
          cachedSeg0 = prepared.seg0Bytes;
        } else {
          stream = await this.resolveStreamWithFallback(track, {
            classicOnly: !mseInfo,
            signal: ac.signal,
          });
          if (gen === this.loadGen && !ac.signal.aborted) {
            this.storePrepared(track.id, { stream, seg0Bytes: null, cachedAt: Date.now() });
          }
        }
      }

      if (gen !== this.loadGen || ac.signal.aborted) return;

      if (stream.durationSec > 0) {
        this.durationMs = Math.round(stream.durationSec * 1000);
      }
      this.soundCheckGain = computeSoundCheck(stream.loudness, "track").linearGain;
      this.applyGain();
      this.setQuality(formatAudioQuality(stream));
      this.updateMediaSession(track);

      if (stream.classic) {
        await this.attachClassicStream(stream, gen, ac.signal, startSec, autoPlay);
        return;
      }

      if (!stream.mediaPlaylist || !stream.cleanInit) {
        throw new Error(`Track ${track.id} has no playable stream`);
      }

      const mime = mseMimeTypeForStream(stream);
      if (!mseInfo || !mseInfo.ctor.isTypeSupported(mime)) {
        const classicStream = await this.resolveStreamWithFallback(track, {
          classicOnly: true,
          signal: ac.signal,
        });
        if (gen !== this.loadGen || ac.signal.aborted) return;
        if (classicStream.classic) {
          this.setQuality(formatAudioQuality(classicStream));
          await this.attachClassicStream(classicStream, gen, ac.signal, startSec, autoPlay);
          return;
        }
        throw new Error(`Browser does not support ${mime}`);
      }

      void prefetchKeyWarm;
      await this.attachMseStream(
        stream,
        track.storefront,
        mime,
        mseInfo,
        gen,
        ac.signal,
        startSec,
        autoPlay,
        cachedSeg0,
      );
    } catch (error) {
      if (gen !== this.loadGen || isAbortError(error) || ac.signal.aborted) return;
      this.setState(PLAYBACK_STATE.stopped);
      throw error;
    }
  }

  private async attachClassicStream(
    stream: ResolvedStream,
    gen: number,
    signal: AbortSignal,
    startSec: number,
    autoPlay: boolean,
  ): Promise<void> {
    const classic = stream.classic!;
    const resp = await this.directHttp.do({
      method: "GET",
      url: classic.asset.url,
      headers: classic.cdnHeaders,
      signal,
    });
    if (gen !== this.loadGen || signal.aborted) return;
    if (resp.status < 200 || resp.status >= 300) {
      throw new Error(`Audio CDN returned ${resp.status}`);
    }
    const decrypted = decryptClassicMp4(resp.body, classic.keysByTrack);
    const blob = new Blob([asArrayBufferSlice(decrypted.data)], { type: "audio/mp4" });
    const url = URL.createObjectURL(blob);
    this.classicUrl = url;
    this.audio.src = url;
    this.audio.load();

    if (startSec > 0) {
      await waitForEvent(this.audio, "loadedmetadata", signal);
      if (gen !== this.loadGen || signal.aborted) return;
      const dur = Number.isFinite(this.audio.duration) ? this.audio.duration : stream.durationSec;
      this.audio.currentTime = dur > 0 ? Math.min(startSec, dur) : startSec;
    }

    if (autoPlay) {
      await this.safePlay();
    } else {
      this.setState(PLAYBACK_STATE.paused);
    }
    this.emitTime();
  }

  private async attachMseStream(
    stream: ResolvedStream,
    storefront: string,
    mime: string,
    mseInfo: { ctor: MediaSourceCtor; managed: boolean },
    gen: number,
    signal: AbortSignal,
    startSec: number,
    autoPlay: boolean,
    cachedSeg0: Uint8Array | null,
  ): Promise<void> {
    const media = stream.mediaPlaylist!;
    const starts = buildSegmentStarts(media.segments);
    const initialIdx = findSegmentIndex(media.segments, starts, startSec);
    const initialSeg = initialIdx >= 0 ? media.segments[initialIdx] : undefined;
    const neededUri = requiredKeyUriForSegment(initialSeg, media.keys);

    // 并行拉取首片加密分片、打开 MediaSource、准备首片所需密钥，并后台提前拉取后续分段密钥。
    const segBytesPromise: Promise<Uint8Array | null> =
      initialIdx === 0 && cachedSeg0
        ? Promise.resolve(cachedSeg0)
        : initialSeg
          ? this.fetchSegmentBytes(initialSeg, signal)
          : Promise.resolve(null);

    const mediaSource = new mseInfo.ctor();
    const objectUrl = URL.createObjectURL(mediaSource);
    const openPromise = waitForEvent(mediaSource, "sourceopen", signal);

    if (mseInfo.managed && "disableRemotePlayback" in this.audio) {
      (this.audio as HTMLAudioElement & { disableRemotePlayback: boolean }).disableRemotePlayback = true;
    }
    this.audio.src = objectUrl;
    this.audio.load();

    const keyBgAbort = new AbortController();
    const session: ActiveMseSession = {
      stream,
      keysByUri: new Map(),
      keyPromises: new Map(),
      verifiedKeyUris: new Set(),
      storefront,
      starts,
      mediaSource,
      sourceBuffer: null as unknown as SourceBuffer,
      objectUrl,
      appended: new Set<number>(),
      eosCalled: false,
      pumpRunning: false,
      pumpRequested: false,
      pumpAbort: null,
      seekAbort: null,
      keyBgAbort,
      targetAnchorSec: startSec > 0 ? startSec : 0,
    };

    const neededKeyPromise = this.ensureSessionKey(session, neededUri, false, signal);
    // 首片用共用 PREFETCH_KEY 即可立刻起播，曲目专属密钥放后台并行拉取，不阻塞首帧出声。
    this.prefetchRemainingSessionKeys(session, neededUri);

    try {
      await openPromise;
    } catch (error) {
      keyBgAbort.abort();
      URL.revokeObjectURL(objectUrl);
      throw error;
    }

    if (gen !== this.loadGen || signal.aborted) {
      keyBgAbort.abort();
      URL.revokeObjectURL(objectUrl);
      return;
    }

    const sourceBuffer = mediaSource.addSourceBuffer(mime);
    session.sourceBuffer = sourceBuffer;
    if (media.duration > 0) {
      try {
        mediaSource.duration = media.duration;
      } catch {
        // 部分浏览器要求先追加 init 段才能写 duration，由 init 段里的 mvhd/mdhd 兜底。
      }
    }
    this.mse = session;

    const initPromise = this.appendToBuffer(session, stream.cleanInit!, gen, signal);
    const [segBytes, neededKey] = await Promise.all([segBytesPromise, neededKeyPromise, initPromise]);
    if (gen !== this.loadGen || this.mse !== session || signal.aborted) return;

    if (initialIdx === 0 && segBytes && !cachedSeg0) {
      const hit = this.preparedCache.get(stream.id);
      if (hit) hit.seg0Bytes = segBytes;
    }

    if (initialIdx >= 0 && segBytes) {
      await this.decryptAndAppendSegment(session, initialIdx, segBytes, neededUri, neededKey, gen, signal);
      if (gen !== this.loadGen || this.mse !== session || signal.aborted) return;
    }

    const clampedStart = media.duration > 0 ? Math.min(startSec, Math.max(0, media.duration - 0.1)) : startSec;
    if (clampedStart > 0) {
      this.audio.currentTime = clampedStart;
    } else if (this.audio.buffered.length > 0 && this.audio.buffered.start(0) > 0 && this.audio.buffered.start(0) < 0.5) {
      // 首段因 AAC priming 的 tfdt 略大于 0 时对齐到真实可播起点，避免卡在 0.000s。
      this.audio.currentTime = this.audio.buffered.start(0);
    }

    if (autoPlay) {
      await this.safePlay();
    } else {
      this.setState(PLAYBACK_STATE.paused);
    }
    this.emitTime();

    this.kickPump();
  }

  private async appendToBuffer(
    session: ActiveMseSession,
    bytes: Uint8Array,
    gen: number,
    signal: AbortSignal,
  ): Promise<void> {
    if (gen !== this.loadGen || this.mse !== session || signal.aborted) return;
    const sb = session.sourceBuffer;
    if (sb.updating) {
      await waitForEvent(sb, "updateend", signal);
    }
    if (gen !== this.loadGen || this.mse !== session || signal.aborted) return;

    try {
      sb.appendBuffer(asArrayBufferSlice(bytes));
      await waitForEvent(sb, "updateend", signal);
    } catch (error) {
      if (error instanceof DOMException && error.name === "QuotaExceededError") {
        await this.evictOldBuffer(session, gen, signal);
        if (gen !== this.loadGen || this.mse !== session || signal.aborted) return;
        sb.appendBuffer(asArrayBufferSlice(bytes));
        await waitForEvent(sb, "updateend", signal);
        return;
      }
      throw error;
    }
  }

  private async evictOldBuffer(
    session: ActiveMseSession,
    gen: number,
    signal: AbortSignal,
  ): Promise<void> {
    const sb = session.sourceBuffer;
    if (sb.buffered.length === 0) return;
    const cutBefore = Math.max(0, this.audio.currentTime - EVICT_BEHIND_SEC);
    if (cutBefore <= sb.buffered.start(0) + 1) return;

    if (sb.updating) await waitForEvent(sb, "updateend", signal);
    if (gen !== this.loadGen || this.mse !== session || signal.aborted) return;
    sb.remove(0, cutBefore);
    await waitForEvent(sb, "updateend", signal);

    const segs = session.stream.mediaPlaylist!.segments;
    for (let i = 0; i < segs.length; i++) {
      const segEnd = (session.starts[i] ?? 0) + (segs[i]?.duration ?? 0);
      if (segEnd <= cutBefore + 0.5) {
        session.appended.delete(i);
      }
    }
  }

  private async decryptAndAppendSegment(
    session: ActiveMseSession,
    index: number,
    body: Uint8Array,
    neededUri: string,
    neededKey: KeyIV,
    gen: number,
    signal: AbortSignal,
  ): Promise<void> {
    const shouldVerify = !session.verifiedKeyUris.has(neededUri);
    const decryptOpts = {
      extractSamples: shouldVerify,
      emitFragmentBytes: true,
      trexDefaultDuration: session.stream.initDefaults?.defaultSampleDuration,
      trexDefaultSize: session.stream.initDefaults?.defaultSampleSize,
    };
    let dec = decryptFragmentDetailed(body, this.buildKeyset(session, neededKey), decryptOpts);

    if (shouldVerify) {
      session.verifiedKeyUris.add(neededUri);
      const check = plausibilityChecker(session.stream.codec);
      if (check && dec.samples.length > 0 && !check(dec.samples.map((s) => s.data))) {
        const refreshed = await this.ensureSessionKey(session, neededUri, true, signal);
        // 若分片实际引用了另一把密钥，把清单其余密钥一并补齐后重解。
        for (const uri of session.stream.mediaPlaylist?.keys ?? []) {
          if (uri !== neededUri) {
            await this.ensureSessionKey(session, uri, false, signal);
          }
        }
        if (gen !== this.loadGen || this.mse !== session || signal.aborted) return;
        dec = decryptFragmentDetailed(body, this.buildKeyset(session, refreshed), {
          extractSamples: false,
          emitFragmentBytes: true,
          trexDefaultDuration: session.stream.initDefaults?.defaultSampleDuration,
          trexDefaultSize: session.stream.initDefaults?.defaultSampleSize,
        });
      }
    }

    if (!dec.fragmentBytes || dec.fragmentBytes.byteLength === 0) {
      throw new Error("Decrypted fragment was empty");
    }

    await this.appendToBuffer(session, dec.fragmentBytes, gen, signal);
    if (gen !== this.loadGen || this.mse !== session || signal.aborted) return;
    session.appended.add(index);
  }

  private async fetchAndAppendSegment(
    session: ActiveMseSession,
    index: number,
    gen: number,
    signal: AbortSignal,
  ): Promise<void> {
    if (session.appended.has(index)) return;
    const media = session.stream.mediaPlaylist!;
    const seg = media.segments[index];
    if (!seg) return;

    const neededUri = requiredKeyUriForSegment(seg, media.keys);
    const [body, neededKey] = await Promise.all([
      this.fetchSegmentBytes(seg, signal),
      this.ensureSessionKey(session, neededUri, false, signal),
    ]);
    if (gen !== this.loadGen || this.mse !== session || signal.aborted) return;

    await this.decryptAndAppendSegment(session, index, body, neededUri, neededKey, gen, signal);
  }

  private kickPump(): void {
    const session = this.mse;
    if (!session) return;
    if (session.pumpRunning) {
      session.pumpRequested = true;
      return;
    }
    const gen = this.loadGen;
    void this.runPump(session, gen);
  }

  private async runPump(session: ActiveMseSession, gen: number): Promise<void> {
    session.pumpRunning = true;
    const ac = new AbortController();
    session.pumpAbort = ac;

    try {
      do {
        session.pumpRequested = false;
        if (gen !== this.loadGen || this.mse !== session || ac.signal.aborted) return;

        const media = session.stream.mediaPlaylist!;
        const segs = media.segments;
        if (segs.length === 0) return;

        const anchorSec = session.targetAnchorSec ?? Math.max(0, this.audio.currentTime || 0);
        session.targetAnchorSec = null;

        const startIdx = Math.max(0, findSegmentIndex(segs, session.starts, anchorSec));
        const endSec = anchorSec + BUFFER_AHEAD_SEC;
        let endIdx = startIdx;
        while (endIdx + 1 < segs.length && (session.starts[endIdx + 1] ?? 0) < endSec) {
          endIdx++;
        }

        for (let i = startIdx; i <= endIdx; i++) {
          if (gen !== this.loadGen || this.mse !== session || ac.signal.aborted) return;
          if (session.appended.has(i)) continue;
          await this.fetchAndAppendSegment(session, i, gen, ac.signal);
          if (session.pumpRequested) break;
        }

        if (gen !== this.loadGen || this.mse !== session || ac.signal.aborted) return;

        if (!session.eosCalled && endIdx === segs.length - 1 && session.appended.has(segs.length - 1)) {
          let allTailBuffered = true;
          for (let i = startIdx; i < segs.length; i++) {
            if (!session.appended.has(i)) {
              allTailBuffered = false;
              break;
            }
          }
          if (allTailBuffered && session.mediaSource.readyState === "open") {
            if (session.sourceBuffer.updating) {
              await waitForEvent(session.sourceBuffer, "updateend", ac.signal);
            }
            if (gen === this.loadGen && this.mse === session && session.mediaSource.readyState === "open") {
              session.mediaSource.endOfStream();
              session.eosCalled = true;
            }
          }
        }
      } while (session.pumpRequested);
    } catch (error) {
      if (gen !== this.loadGen || this.mse !== session || isAbortError(error) || ac.signal.aborted) return;
      this.callbacks.onError?.(error instanceof Error ? error : new Error(String(error)));
    } finally {
      if (session.pumpAbort === ac) session.pumpAbort = null;
      session.pumpRunning = false;
      if (session.pumpRequested && gen === this.loadGen && this.mse === session) {
        this.kickPump();
      }
    }
  }

  private async safePlay(): Promise<void> {
    try {
      await this.audio.play();
    } catch (error) {
      if (isAbortError(error)) return;
      throw error;
    }
  }

  async play(): Promise<void> {
    if (!this.currentTrack) return;
    if (this.audio.ended) {
      await this.seekTo(0);
    }
    await this.safePlay();
  }

  pause(): void {
    this.audio.pause();
    if (this.playbackState !== PLAYBACK_STATE.none && this.playbackState !== PLAYBACK_STATE.stopped) {
      this.setState(PLAYBACK_STATE.paused);
    }
  }

  async seekTo(seconds: number): Promise<void> {
    const durationSec = this.currentDurationMs / 1000;
    const clamped = Math.max(0, durationSec > 0 ? Math.min(seconds, Math.max(0, durationSec - 0.1)) : seconds);
    const session = this.mse;

    if (!session) {
      this.audio.currentTime = clamped;
      this.emitTime();
      return;
    }

    if (isTimeBuffered(this.audio.buffered, clamped)) {
      this.audio.currentTime = clamped;
      this.emitTime();
      this.kickPump();
      return;
    }

    const gen = this.loadGen;
    session.pumpAbort?.abort();
    session.seekAbort?.abort();
    session.eosCalled = false;
    session.targetAnchorSec = clamped;

    const ac = new AbortController();
    session.seekAbort = ac;
    const prevLoadAbort = this.loadAbort;
    const onLoadAbort = () => ac.abort(prevLoadAbort?.signal.reason);
    prevLoadAbort?.signal.addEventListener("abort", onLoadAbort, { once: true });

    try {
      const idx = findSegmentIndex(session.stream.mediaPlaylist!.segments, session.starts, clamped);
      if (idx >= 0) {
        await this.fetchAndAppendSegment(session, idx, gen, ac.signal);
      }
      if (gen !== this.loadGen || this.mse !== session || ac.signal.aborted) return;
      this.audio.currentTime = clamped;
      this.emitTime();
      this.kickPump();
    } catch (error) {
      if (isAbortError(error) || gen !== this.loadGen || ac.signal.aborted) return;
      throw error;
    } finally {
      if (session.seekAbort === ac) session.seekAbort = null;
      prevLoadAbort?.signal.removeEventListener("abort", onLoadAbort);
    }
  }

  stop(): void {
    this.loadGen++;
    this.teardownMedia();
    this.currentTrack = null;
    this.durationMs = 0;
    this.setQuality(null);
    this.setState(PLAYBACK_STATE.none);
    this.emitTime();
  }

  dispose(): void {
    this.disposed = true;
    this.preloadAbort?.abort();
    this.preparedCache.clear();
    this.preparedInflight.clear();
    this.stop();
    this.wrapper.close();
  }

  private teardownMedia(): void {
    this.loadAbort?.abort();
    this.loadAbort = null;

    if (this.mse) {
      const old = this.mse;
      this.mse = null;
      old.pumpAbort?.abort();
      old.seekAbort?.abort();
      old.keyBgAbort.abort();
      try {
        if (old.mediaSource.readyState === "open") {
          old.mediaSource.endOfStream();
        }
      } catch {
      }
      URL.revokeObjectURL(old.objectUrl);
    }

    if (this.classicUrl) {
      URL.revokeObjectURL(this.classicUrl);
      this.classicUrl = null;
    }

    this.audio.pause();
    this.audio.removeAttribute("src");
    this.audio.load();
  }

  private updateMediaSession(track: PlayerTrack): void {
    if (typeof navigator === "undefined" || !("mediaSession" in navigator) || typeof MediaMetadata === "undefined") {
      return;
    }
    const ms = navigator.mediaSession;
    const art = track.artworkUrl
      ? track.artworkUrl.replace(/\{w\}x\{h\}/gi, "512x512").replace(/\{f\}/gi, "jpg")
      : null;
    ms.metadata = new MediaMetadata({
      title: track.name,
      artist: track.artistName,
      album: track.albumName,
      artwork: art ? [{ src: art, sizes: "512x512" }] : [],
    });
    try {
      ms.setActionHandler("play", () => this.callbacks.onMediaAction?.("play"));
      ms.setActionHandler("pause", () => this.callbacks.onMediaAction?.("pause"));
      ms.setActionHandler("nexttrack", () => this.callbacks.onMediaAction?.("next"));
      ms.setActionHandler("previoustrack", () => this.callbacks.onMediaAction?.("previous"));
      ms.setActionHandler("seekto", (detail) => {
        if (typeof detail.seekTime === "number") {
          this.callbacks.onMediaAction?.("seek", detail.seekTime * 1000);
        }
      });
    } catch {
    }
  }
}
