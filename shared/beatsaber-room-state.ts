import { parseBeatSaberPackHash, parseBeatSaberPackToken } from "./beatsaber-packs";
import {
  BINARY_KIND_POSE_CATCHUP,
  FRAME_STRIDE,
  encodePoseBatch,
  parseIngestPoseBatch,
  type LiveNoteEvent,
  type LiveNotePatch,
  type LiveWallHit,
  type MotionNotesPayload,
  type RoomBroadcastMessage,
  type RoomSnapshot,
  type RoomStatus,
  type RoomTelemetryStats,
  type SessionStartPayload,
  type StateEventPayload,
  type StateEventReason,
} from "./beatsaber-protocol";

export interface RoomBroadcaster {
  viewerCount(): number;
  broadcastJson(msg: RoomBroadcastMessage): void;
  broadcastBinary(buf: Uint8Array): void;
}

interface IngestSample {
  atMs: number;
  wireBytes: number;
}

interface StoredPoseBatch {
  seq: number;
  tStart: number;
  tEnd: number;
  frameCount: number;
  frames: Float32Array;
}

export interface BeatSaberRoomStateOptions {
  maxPoseHistorySec?: number;
  catchupWindowSec?: number;
  maxPoseFrames?: number;
  maxPoseBatches?: number;
  maxCatchupFrames?: number;
  maxSessionNotes?: number;
  maxSessionWalls?: number;
  maxSeqWindow?: number;
}

const DEFAULT_MAX_POSE_HISTORY_SEC = 30;
const DEFAULT_CATCHUP_WINDOW_SEC = 6;
const DEFAULT_MAX_POSE_FRAMES = 3_600;
const DEFAULT_MAX_POSE_BATCHES = 1_000;
const DEFAULT_MAX_CATCHUP_FRAMES = 1_200;
const DEFAULT_MAX_SESSION_NOTES = 20_000;
const DEFAULT_MAX_SESSION_WALLS = 2_000;
const DEFAULT_MAX_SEQ_WINDOW = 4_096;
const MAX_INGEST_SAMPLES = 512;

// 有限内存序号去重：保留最近窗口内的全部序号，滑出窗口后按高水位拒绝更旧重放。
class BoundedSeqSet {
  private readonly limit: number;
  private readonly set = new Set<number>();
  private readonly queue: number[] = [];
  private head = 0;
  private evictedHighWater = -1;

  constructor(limit: number) {
    this.limit = limit;
  }

  has(seq: number): boolean {
    return seq <= this.evictedHighWater || this.set.has(seq);
  }

  add(seq: number): void {
    if (this.has(seq)) return;
    this.set.add(seq);
    this.queue.push(seq);
    if (this.set.size > this.limit) {
      const oldest = this.queue[this.head++];
      this.set.delete(oldest);
      if (oldest > this.evictedHighWater) this.evictedHighWater = oldest;
      if (this.head >= 1024 && this.head * 2 >= this.queue.length) {
        this.queue.splice(0, this.head);
        this.head = 0;
      }
    }
  }

  clear(): void {
    this.set.clear();
    this.queue.length = 0;
    this.head = 0;
    this.evictedHighWater = -1;
  }
}

export class BeatSaberRoomState {
  readonly roomId: string;
  private readonly broadcaster: RoomBroadcaster;
  private readonly maxPoseHistorySec: number;
  private readonly catchupWindowSec: number;
  private readonly maxPoseFrames: number;
  private readonly maxPoseBatches: number;
  private readonly maxCatchupFrames: number;
  private readonly maxSessionNotes: number;
  private readonly maxSessionWalls: number;

  private status: RoomStatus = "idle";
  private session: SessionStartPayload | null = null;

  private poseBatches: StoredPoseBatch[] = [];
  private bufferedPoseFrames = 0;
  private notes: LiveNoteEvent[] = [];
  private notesById = new Map<number, LiveNoteEvent>();
  private walls: LiveWallHit[] = [];
  private seenWallKeys = new Set<string>();
  private seenPoseSeq: BoundedSeqSet;
  private seenNoteSeq: BoundedSeqSet;

  private latestSeq = -1;
  private latestSongTime = 0;
  private pausedAtSongTime: number | null = null;
  private endReason: StateEventReason | null = null;
  private finalScore: number | null = null;

  private ingestSamples: IngestSample[] = [];
  private lastChunkRawBytes = 0;
  private lastChunkWireBytes = 0;
  private lastChunkLatencyMs = 0;
  private minIngestClockDeltaMs: number | null = null;
  private chunksReceived = 0;
  private framesReceived = 0;
  private patchesApplied = 0;
  private lastStatsBroadcastMs = 0;

  constructor(roomId: string, broadcaster: RoomBroadcaster, opts: BeatSaberRoomStateOptions = {}) {
    this.roomId = roomId;
    this.broadcaster = broadcaster;
    this.maxPoseHistorySec = opts.maxPoseHistorySec ?? DEFAULT_MAX_POSE_HISTORY_SEC;
    this.catchupWindowSec = opts.catchupWindowSec ?? DEFAULT_CATCHUP_WINDOW_SEC;
    this.maxPoseFrames = opts.maxPoseFrames ?? DEFAULT_MAX_POSE_FRAMES;
    this.maxPoseBatches = opts.maxPoseBatches ?? DEFAULT_MAX_POSE_BATCHES;
    this.maxCatchupFrames = opts.maxCatchupFrames ?? DEFAULT_MAX_CATCHUP_FRAMES;
    this.maxSessionNotes = opts.maxSessionNotes ?? DEFAULT_MAX_SESSION_NOTES;
    this.maxSessionWalls = opts.maxSessionWalls ?? DEFAULT_MAX_SESSION_WALLS;
    const seqWindow = opts.maxSeqWindow ?? DEFAULT_MAX_SEQ_WINDOW;
    this.seenPoseSeq = new BoundedSeqSet(seqWindow);
    this.seenNoteSeq = new BoundedSeqSet(seqWindow);
  }

  getStatus(): RoomStatus {
    return this.status;
  }

  getSession(): SessionStartPayload | null {
    return this.session;
  }

  getLatestSongTime(): number {
    return this.latestSongTime;
  }

  getBufferedPoseFrameCount(): number {
    return this.bufferedPoseFrames;
  }

  getStats(nowMs = Date.now()): RoomTelemetryStats {
    const windowMs = 4_000;
    while (this.ingestSamples.length && nowMs - this.ingestSamples[0].atMs > windowMs) {
      this.ingestSamples.shift();
    }
    let windowBytes = 0;
    for (const sample of this.ingestSamples) windowBytes += sample.wireBytes;
    const spanSec = this.ingestSamples.length >= 2
      ? Math.max(0.5, (nowMs - this.ingestSamples[0].atMs) / 1000)
      : Math.max(0.5, (this.session?.chunkDurationMs ?? 50) / 1000);
    const packetRateHz = this.ingestSamples.length >= 2
      ? Number((this.ingestSamples.length / spanSec).toFixed(1))
      : 0;

    return {
      transport: "ws",
      viewers: this.broadcaster.viewerCount(),
      ingestBps: Math.round(windowBytes / spanSec),
      packetRateHz,
      lastChunkRawBytes: this.lastChunkRawBytes,
      lastChunkWireBytes: this.lastChunkWireBytes,
      lastChunkLatencyMs: this.lastChunkLatencyMs,
      chunksReceived: this.chunksReceived,
      framesReceived: this.framesReceived,
      patchesApplied: this.patchesApplied,
    };
  }

  getSnapshot(nowMs = Date.now()): RoomSnapshot {
    return {
      roomId: this.roomId,
      status: this.status,
      serverNowMs: nowMs,
      session: this.session,
      latestSeq: this.latestSeq,
      latestSongTime: this.latestSongTime,
      pausedAtSongTime: this.pausedAtSongTime,
      endReason: this.endReason,
      finalScore: this.finalScore,
      notes: this.notes.slice(),
      walls: this.walls.slice(),
      stats: this.getStats(nowMs),
    };
  }

  buildCatchupPoseBatch(windowSec = this.catchupWindowSec, nowMs = Date.now()): Uint8Array | null {
    if (this.status === "idle" || this.status === "ended" || !this.poseBatches.length) return null;
    const minT = Math.max(0, this.latestSongTime - windowSec);
    let totalFrames = 0;
    const selected: StoredPoseBatch[] = [];
    for (let i = this.poseBatches.length - 1; i >= 0; i--) {
      const batch = this.poseBatches[i];
      if (totalFrames > 0 && totalFrames + batch.frameCount > this.maxCatchupFrames) break;
      selected.push(batch);
      totalFrames += batch.frameCount;
      if (batch.tStart <= minT || totalFrames >= this.maxCatchupFrames) break;
    }
    if (!totalFrames) return null;
    selected.reverse();

    const merged = new Float32Array(totalFrames * FRAME_STRIDE);
    let offset = 0;
    for (const batch of selected) {
      merged.set(batch.frames, offset);
      offset += batch.frames.length;
    }

    return encodePoseBatch({
      seq: this.latestSeq >= 0 ? this.latestSeq : 0,
      tStart: selected[0].tStart,
      tEnd: selected[selected.length - 1].tEnd,
      sentAtMs: nowMs,
      frames: merged,
      kind: BINARY_KIND_POSE_CATCHUP,
    });
  }

  // 同 sessionId 在 live/paused 期间重连重发 session_start：无缝续接，不清空历史也不重复广播重置观众计分。
  // 客户端上报的 packUrl 一律剥离，仅允许由服务端校验 R2 后经 trustedPackUrl 写入。
  startSession(
    payload: SessionStartPayload,
    wireBytes = 0,
    nowMs = Date.now(),
    opts?: { trustedPackUrl?: string },
  ): { ok: true; sessionId: string; resumed: boolean; ignored?: boolean } {
    if (this.session && this.session.sessionId === payload.sessionId) {
      if (this.status === "ended") {
        return { ok: true, sessionId: payload.sessionId, resumed: false, ignored: true };
      }
      return { ok: true, sessionId: payload.sessionId, resumed: true };
    }

    const { packUrl: _untrustedPackUrl, ...cleanSong } = payload.song;
    void _untrustedPackUrl;
    const trustedPackUrl = opts?.trustedPackUrl && parseBeatSaberPackToken(opts.trustedPackUrl) !== null
      ? opts.trustedPackUrl
      : undefined;
    const sanitized: SessionStartPayload = {
      ...payload,
      song: trustedPackUrl ? { ...cleanSong, packUrl: trustedPackUrl } : cleanSong,
    };

    this.session = sanitized;
    this.status = "live";
    this.clearPoseBuffer();
    this.notes = [];
    this.notesById.clear();
    this.walls = [];
    this.seenWallKeys.clear();
    this.seenPoseSeq.clear();
    this.seenNoteSeq.clear();
    this.latestSeq = -1;
    this.latestSongTime = 0;
    this.pausedAtSongTime = null;
    this.endReason = null;
    this.finalScore = null;
    this.ingestSamples = [];
    this.lastChunkRawBytes = wireBytes;
    this.lastChunkWireBytes = wireBytes;
    this.lastChunkLatencyMs = 0;
    this.minIngestClockDeltaMs = null;
    this.chunksReceived = 0;
    this.framesReceived = 0;
    this.patchesApplied = 0;
    this.lastStatsBroadcastMs = nowMs;

    this.broadcaster.broadcastJson({
      type: "session_start",
      data: {
        session: sanitized,
        stats: this.getStats(nowMs),
        serverNowMs: nowMs,
      },
    });
    return { ok: true, sessionId: sanitized.sessionId, resumed: false };
  }

  setSessionPackUrl(
    sessionId: string,
    packUrl: string | undefined,
    nowMs = Date.now(),
    opts?: { hash?: string; broadcast?: boolean },
  ): boolean {
    if (!this.session || this.session.sessionId !== sessionId || (this.status !== "live" && this.status !== "paused")) {
      return false;
    }
    if (packUrl !== undefined && parseBeatSaberPackToken(packUrl) === null) {
      return false;
    }
    const prev = this.session.song.packUrl;
    if (packUrl === undefined) {
      if (prev !== undefined) {
        const { packUrl: _removed, ...restSong } = this.session.song;
        void _removed;
        this.session = { ...this.session, song: restSong };
      }
      return true;
    }
    if (prev !== packUrl) {
      this.session = { ...this.session, song: { ...this.session.song, packUrl } };
      if (opts?.broadcast !== false) {
        const hash = opts?.hash ?? parseBeatSaberPackHash(this.session.song.hash) ?? this.session.song.hash.toLowerCase();
        this.broadcaster.broadcastJson({
          type: "pack_ready",
          data: { sessionId, hash, packUrl, serverNowMs: nowMs },
        });
      }
    }
    return true;
  }

  ingestBinaryPoseBatch(
    rawBuf: Uint8Array,
    nowMs = Date.now(),
  ): { ok: boolean; duplicate?: boolean; error?: string } {
    if (!this.session || this.status === "ended") {
      return { ok: false, error: "Session not active" };
    }
    const decoded = parseIngestPoseBatch(rawBuf);
    if (!decoded) return { ok: false, error: "Malformed binary pose batch" };
    if (this.seenPoseSeq.has(decoded.seq)) {
      return { ok: true, duplicate: true };
    }

    this.seenPoseSeq.add(decoded.seq);
    this.latestSeq = Math.max(this.latestSeq, decoded.seq);
    this.latestSongTime = Math.max(this.latestSongTime, decoded.tEnd);
    if (this.status === "idle") this.status = "live";

    const copy = new Float32Array(decoded.frames.length);
    copy.set(decoded.frames);
    this.poseBatches.push({
      seq: decoded.seq,
      tStart: decoded.tStart,
      tEnd: decoded.tEnd,
      frameCount: decoded.frameCount,
      frames: copy,
    });
    this.bufferedPoseFrames += decoded.frameCount;
    this.trimPoseHistory();

    this.chunksReceived += 1;
    this.framesReceived += decoded.frameCount;
    this.lastChunkRawBytes = rawBuf.byteLength;
    this.lastChunkWireBytes = rawBuf.byteLength;
    this.lastChunkLatencyMs = this.computeSkewAdjustedLatencyMs(nowMs, decoded.sentAtMs);
    this.pushIngestSample(nowMs, rawBuf.byteLength);

    this.broadcaster.broadcastBinary(rawBuf);

    if (nowMs - this.lastStatsBroadcastMs >= 1_000) {
      this.lastStatsBroadcastMs = nowMs;
      this.broadcaster.broadcastJson({
        type: "stats",
        data: { stats: this.getStats(nowMs), serverNowMs: nowMs },
      });
    }
    return { ok: true };
  }

  ingestNotes(
    payload: MotionNotesPayload,
    wireBytes = 0,
    nowMs = Date.now(),
  ): { ok: boolean; duplicate?: boolean; error?: string } {
    if (!this.session || this.status === "ended" || this.session.sessionId !== payload.sessionId) {
      return { ok: false, error: "Session mismatch or not active" };
    }
    if (this.seenNoteSeq.has(payload.seq)) {
      return { ok: true, duplicate: true };
    }
    this.seenNoteSeq.add(payload.seq);

    const delta = this.applyNotesDelta(payload);
    if (!delta) return { ok: true, duplicate: true };

    if (wireBytes > 0) this.pushIngestSample(nowMs, wireBytes);

    this.broadcaster.broadcastJson({
      type: "notes",
      data: {
        payload: delta,
        stats: this.getStats(nowMs),
        serverNowMs: nowMs,
      },
    });
    return { ok: true };
  }

  handleStateEvent(
    event: StateEventPayload,
    nowMs = Date.now(),
  ): { ok: boolean; duplicate?: boolean; error?: string } {
    if (!this.session || this.session.sessionId !== event.sessionId) {
      return { ok: false, error: "Session mismatch or not started" };
    }
    if (event.type === "pause") {
      if (this.status === "ended") return { ok: false, error: "Session already ended" };
      if (this.status === "paused" && this.pausedAtSongTime === event.songTime) {
        return { ok: true, duplicate: true };
      }
      this.status = "paused";
      this.pausedAtSongTime = event.songTime;
      this.latestSongTime = Math.max(this.latestSongTime, event.songTime);
    } else if (event.type === "resume") {
      if (this.status === "ended") return { ok: false, error: "Session already ended" };
      if (this.status === "live" && this.pausedAtSongTime === null) {
        return { ok: true, duplicate: true };
      }
      this.status = "live";
      this.pausedAtSongTime = null;
      this.latestSongTime = Math.max(this.latestSongTime, event.songTime);
    } else {
      if (this.status === "ended") return { ok: true, duplicate: true };
      this.status = "ended";
      this.pausedAtSongTime = null;
      this.endReason = event.reason ?? "clear";
      this.finalScore = event.finalScore ?? null;
      this.latestSongTime = Math.max(this.latestSongTime, event.songTime);
      if (this.session.song.packUrl !== undefined) {
        const restSong = { ...this.session.song };
        delete restSong.packUrl;
        this.session = { ...this.session, song: restSong };
      }
      // 单曲结束后不再保留过期动作帧。
      this.clearPoseBuffer();
    }

    this.broadcaster.broadcastJson({
      type: "state",
      data: {
        event,
        status: this.status,
        stats: this.getStats(nowMs),
        serverNowMs: nowMs,
      },
    });
    return { ok: true };
  }

  // 断流超宽限或应用退出时收口：若仍在 live/paused 先广播 quit 结束事件，再清空会话回 idle，不留过期状态。
  endAndReset(nowMs = Date.now(), reason: StateEventReason = "quit"): boolean {
    const hadSession = this.session !== null;
    if (this.session && (this.status === "live" || this.status === "paused")) {
      const event: StateEventPayload = {
        sessionId: this.session.sessionId,
        type: "end",
        songTime: this.latestSongTime,
        atMs: nowMs,
        reason,
      };
      this.status = "ended";
      this.pausedAtSongTime = null;
      this.endReason = reason;
      this.clearPoseBuffer();
      this.broadcaster.broadcastJson({
        type: "state",
        data: {
          event,
          status: "ended",
          stats: this.getStats(nowMs),
          serverNowMs: nowMs,
        },
      });
    }
    this.resetToIdle();
    return hadSession;
  }

  resetToIdle(): void {
    this.status = "idle";
    this.session = null;
    this.clearPoseBuffer();
    this.notes = [];
    this.notesById.clear();
    this.walls = [];
    this.seenWallKeys.clear();
    this.seenPoseSeq.clear();
    this.seenNoteSeq.clear();
    this.latestSeq = -1;
    this.latestSongTime = 0;
    this.pausedAtSongTime = null;
    this.endReason = null;
    this.finalScore = null;
    this.ingestSamples = [];
    this.lastChunkRawBytes = 0;
    this.lastChunkWireBytes = 0;
    this.lastChunkLatencyMs = 0;
    this.minIngestClockDeltaMs = null;
    this.chunksReceived = 0;
    this.framesReceived = 0;
    this.patchesApplied = 0;
    this.lastStatsBroadcastMs = 0;
  }

  private applyNotesDelta(payload: MotionNotesPayload): MotionNotesPayload | null {
    const addedNotes: LiveNoteEvent[] = [];
    const appliedPatches: LiveNotePatch[] = [];
    const addedWalls: LiveWallHit[] = [];

    if (payload.notes?.length) {
      for (const note of payload.notes) {
        if (this.notesById.has(note.id) || this.notes.length >= this.maxSessionNotes) continue;
        const cloned: LiveNoteEvent = {
          ...note,
          cp: note.cp ? [...note.cp] : null,
          ...(note.cn !== undefined ? { cn: note.cn ? [...note.cn] : null } : {}),
          ...(note.sd !== undefined ? { sd: note.sd ? [...note.sd] : null } : {}),
        };
        this.notesById.set(cloned.id, cloned);
        this.notes.push(cloned);
        addedNotes.push({
          ...cloned,
          cp: cloned.cp ? [...cloned.cp] : null,
          ...(cloned.cn !== undefined ? { cn: cloned.cn ? [...cloned.cn] : null } : {}),
          ...(cloned.sd !== undefined ? { sd: cloned.sd ? [...cloned.sd] : null } : {}),
        });
        this.latestSongTime = Math.max(this.latestSongTime, cloned.t);
      }
    }

    if (payload.notePatches?.length) {
      for (const patch of payload.notePatches) {
        const existing = this.notesById.get(patch.id);
        if (!existing || existing.finalized) continue;
        existing.sc = patch.sc;
        existing.post = patch.post;
        existing.acc = patch.acc;
        existing.finalized = true;
        this.patchesApplied += 1;
        appliedPatches.push(patch);
      }
    }

    if (payload.walls?.length) {
      for (const wall of payload.walls) {
        const key = `${wall.wallID}:${wall.time}`;
        if (this.seenWallKeys.has(key) || this.walls.length >= this.maxSessionWalls) continue;
        this.seenWallKeys.add(key);
        const cloned: LiveWallHit = { ...wall };
        this.walls.push(cloned);
        addedWalls.push(cloned);
        this.latestSongTime = Math.max(this.latestSongTime, cloned.time);
      }
    }

    const heights = payload.heights?.length ? payload.heights : undefined;
    if (!addedNotes.length && !appliedPatches.length && !addedWalls.length && !heights) {
      return null;
    }

    return {
      sessionId: payload.sessionId,
      seq: payload.seq,
      sentAtMs: payload.sentAtMs,
      ...(addedNotes.length ? { notes: addedNotes } : {}),
      ...(appliedPatches.length ? { notePatches: appliedPatches } : {}),
      ...(addedWalls.length ? { walls: addedWalls } : {}),
      ...(heights ? { heights } : {}),
    };
  }

  private pushIngestSample(atMs: number, wireBytes: number): void {
    this.ingestSamples.push({ atMs, wireBytes });
    if (this.ingestSamples.length > MAX_INGEST_SAMPLES) {
      this.ingestSamples.splice(0, this.ingestSamples.length - MAX_INGEST_SAMPLES);
    }
  }

  private computeSkewAdjustedLatencyMs(arrivalNowMs: number, senderEpochMs: number): number {
    if (!Number.isFinite(senderEpochMs) || senderEpochMs <= 0) return 0;
    const rawDelta = arrivalNowMs - senderEpochMs;
    if (this.minIngestClockDeltaMs === null || rawDelta < this.minIngestClockDeltaMs) {
      this.minIngestClockDeltaMs = rawDelta;
    } else {
      this.minIngestClockDeltaMs += (rawDelta - this.minIngestClockDeltaMs) * 0.005;
    }
    return Math.max(0, Math.min(2_000, Math.round(rawDelta - this.minIngestClockDeltaMs)));
  }

  private trimPoseHistory(): void {
    const cutoff = this.latestSongTime - this.maxPoseHistorySec;
    while (
      this.poseBatches.length > 1 &&
      (this.poseBatches[0].tEnd < cutoff ||
        this.bufferedPoseFrames > this.maxPoseFrames ||
        this.poseBatches.length > this.maxPoseBatches)
    ) {
      const removed = this.poseBatches.shift()!;
      this.bufferedPoseFrames = Math.max(0, this.bufferedPoseFrames - removed.frameCount);
    }
  }

  private clearPoseBuffer(): void {
    this.poseBatches = [];
    this.bufferedPoseFrames = 0;
  }
}
