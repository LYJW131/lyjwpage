import {
  BINARY_KIND_POSE_CATCHUP,
  FRAME_STRIDE,
  buildVisualLayout,
  decodePoseBatch,
  extractChartData,
  mergeSessionPack,
} from './protocol.js';
import { advanceStreamPlayhead, audioResumeMarginSec } from './stream-clock.js';
import { LiveSocketTransport, OFFLINE_AFTER_FAILURES } from './stream-socket.js';

export const DEFAULT_TARGET_LAG_SEC = 0.35;
export const MAX_ADAPTIVE_TARGET_LAG_SEC = 0.6;

export function computeTargetLag(session) {
  const batchSec = (session?.chunkDurationMs || 50) / 1000;
  if (batchSec >= 1.0) {
    return Math.max(2.6, batchSec + 1.0);
  }
  return Math.max(DEFAULT_TARGET_LAG_SEC, batchSec + 0.24);
}

export class LiveStreamState {
  constructor(opts = {}) {
    this.now = opts.now ?? (() => performance.now());
    this.epoch = opts.epoch ?? (() => Date.now());
    this.callbacks = opts.callbacks ?? {};

    this.status = 'idle';
    this.wsState = 'closed';
    this.wsFailures = 0;
    this.session = null;
    this.chartData = extractChartData(null);
    this.stats = {
      transport: 'ws',
      viewers: 1,
      ingestBps: 0,
      packetRateHz: 0,
      lastChunkWireBytes: 0,
      lastChunkLatencyMs: 0,
      chunksReceived: 0,
      framesReceived: 0,
      patchesApplied: 0,
    };

    this.seenSeq = new Set();
    this.latestSeq = -1;
    this.latestSongTime = 0;
    this.lastFrameTime = -Infinity;
    this.pausedAtSongTime = null;
    this.endReason = null;
    this.finalScore = null;
    this.endedSettled = false;

    this.frames = [];
    this.frameCount = 0;
    this.notes = [];
    this.notesById = new Map();
    this.wallKeys = new Set();
    this.patchesAppliedLocal = 0;
    this.packetsReceived = 0;
    this.binaryBytesReceived = 0;
    this.layout = null;

    this.bpm = 130;
    this.njs = 18;
    this.jumpDistance = 18;
    this.songTimeOffset = 0;

    this.playhead = 0;
    this.hasPlayhead = false;
    this.audioReady = false;
    this.audioWaitingForBuffer = false;
    this.firstFrameWallMs = 0;
    this.lastWallMs = this.now();
    this.liveEdgeSongTime = 0;
    this.liveEdgeWallMs = this.now();
    this.baseTargetLagSec = DEFAULT_TARGET_LAG_SEC;
    this.maxTargetLagSec = MAX_ADAPTIVE_TARGET_LAG_SEC;
    this.targetLagSec = DEFAULT_TARGET_LAG_SEC;
    this.lastUnderrunWallMs = 0;
    this.rttMs = 0;

    this._transport = new LiveSocketTransport({
      epoch: this.epoch,
      createWebSocket: opts.createWebSocket,
      setTimeoutFn: opts.setTimeoutFn,
      clearTimeoutFn: opts.clearTimeoutFn,
      setIntervalFn: opts.setIntervalFn,
      clearIntervalFn: opts.clearIntervalFn,
      onBinary: (buf) => this.handleBinaryPoseBatch(buf),
      onText: (text) => this.handleJsonMessage(text),
      onStateChange: (state, failures = 0) => {
        this.wsState = state;
        this.wsFailures = failures;
        this.callbacks.onConnectionChange?.(state, failures);
      },
      onError: (msg) => this.callbacks.onError?.(msg),
    });
  }

  get isStreamOffline() {
    return this.wsState === 'reconnecting' && this.wsFailures >= OFFLINE_AFTER_FAILURES;
  }

  getStaticHudState() {
    if (!this.session) return null;
    if (this.status !== 'ended' && this.status !== 'paused') return null;
    const durationSec = this.session.song?.durationSec || 0;
    if (this.status === 'paused') {
      const time = this.pausedAtSongTime ?? (this.hasPlayhead ? this.playhead : this.latestSongTime);
      return { time, durationSec, finalScore: null };
    }
    const settled = this.endedSettled || this.frameCount === 0;
    const time = this.hasPlayhead && !settled ? this.playhead : this.latestSongTime;
    return { time, durationSec, finalScore: settled ? this.finalScore : null };
  }

  connect(socketUrl) {
    return this._transport.connect(socketUrl);
  }

  resetSession(session, scoreBefore) {
    this.session = session;
    this.chartData = extractChartData(session);
    this.seenSeq.clear();
    this.latestSeq = -1;
    this.latestSongTime = 0;
    this.lastFrameTime = -Infinity;
    this.pausedAtSongTime = null;
    this.endReason = null;
    this.finalScore = null;
    this.endedSettled = false;

    this.frames = [];
    this.frameCount = 0;
    this.notes = [];
    this.notesById.clear();
    this.wallKeys.clear();
    this.patchesAppliedLocal = 0;
    this.packetsReceived = 0;
    this.binaryBytesReceived = 0;
    this.layout = null;

    this.bpm = this.chartData.bpm;
    this.njs = Number(session?.song?.njs) > 0 ? Number(session.song.njs) : 18;
    this.jumpDistance = Number(session?.song?.jumpDistance) > 0 ? Number(session.song.jumpDistance) : 18;
    this.songTimeOffset = 0;

    this.playhead = 0;
    this.hasPlayhead = false;
    this.audioReady = false;
    this.audioWaitingForBuffer = false;
    this.firstFrameWallMs = 0;
    this.lastWallMs = this.now();
    this.liveEdgeSongTime = 0;
    this.liveEdgeWallMs = this.now();
    this.baseTargetLagSec = computeTargetLag(session);
    this.maxTargetLagSec = Math.max(this.baseTargetLagSec, MAX_ADAPTIVE_TARGET_LAG_SEC);
    this.targetLagSec = this.baseTargetLagSec;
    this.lastUnderrunWallMs = 0;

    this.callbacks.onSessionReset?.(session, this.chartData, scoreBefore ?? session?.scoreBefore);
  }

  clearToIdle() {
    this.status = 'idle';
    this.session = null;
    this.chartData = extractChartData(null);
    this.seenSeq.clear();
    this.latestSeq = -1;
    this.latestSongTime = 0;
    this.lastFrameTime = -Infinity;
    this.pausedAtSongTime = null;
    this.endReason = null;
    this.finalScore = null;
    this.endedSettled = false;
    this.frames = [];
    this.frameCount = 0;
    this.notes = [];
    this.notesById.clear();
    this.wallKeys.clear();
    this.layout = null;
    this.playhead = 0;
    this.hasPlayhead = false;
    this.songTimeOffset = 0;
    this.audioReady = false;
    this.audioWaitingForBuffer = false;
    this.baseTargetLagSec = DEFAULT_TARGET_LAG_SEC;
    this.maxTargetLagSec = MAX_ADAPTIVE_TARGET_LAG_SEC;
    this.targetLagSec = DEFAULT_TARGET_LAG_SEC;
    this.lastUnderrunWallMs = 0;
    this.callbacks.onIdle?.();
  }

  applyPackChartData(packResult) {
    if (!this.session || !packResult) return null;
    if (packResult.sessionId && packResult.sessionId !== this.session.sessionId) return null;

    if (Number.isFinite(packResult.songTimeOffset)) {
      this.songTimeOffset = packResult.songTimeOffset;
    }
    this.session = mergeSessionPack(this.session, packResult);
    this.chartData = extractChartData(this.session);
    this.bpm = this.chartData.bpm;
    if (Number(this.session.song?.njs) > 0) {
      this.njs = Number(this.session.song.njs);
    }
    this.layout = null;
    return this.chartData;
  }

  recordBufferUnderrun(nowMs = this.now()) {
    this.lastUnderrunWallMs = nowMs;
    if (this.targetLagSec < this.maxTargetLagSec) {
      this.targetLagSec = this.maxTargetLagSec;
    }
  }

  _maybeClearAudioBufferWait() {
    if (this.audioWaitingForBuffer && this.latestSongTime - this.playhead >= audioResumeMarginSec(this.targetLagSec)) {
      this.audioWaitingForBuffer = false;
    }
  }

  getVisualLayout() {
    if (!this.layout) {
      this.layout = buildVisualLayout(this.notes, this.chartData);
    }
    return this.layout;
  }

  getEstimatedLiveEdge(nowMs = this.now()) {
    if (!this.liveEdgeSongTime) return this.latestSongTime;
    const batchSec = (this.session?.chunkDurationMs || 50) / 1000;
    const maxExtrapolate = Math.max(0.25, batchSec * 1.5);
    const elapsedSec = Math.max(0, Math.min(maxExtrapolate, (nowMs - this.liveEdgeWallMs) / 1000));
    return this.liveEdgeSongTime + elapsedSec;
  }

  getEffectiveLagMs(nowMs = this.now()) {
    if (!this.hasPlayhead) return 0;
    const bufferLagMs = Math.max(0, (this.getEstimatedLiveEdge(nowMs) - this.playhead) * 1000);
    const batchHalfMs = (this.session?.chunkDurationMs || 50) * 0.5;
    const netTransitMs = Math.min(800, (this.stats.lastChunkLatencyMs || 0) + this.rttMs * 0.5);
    return Math.round(bufferLagMs + netTransitMs + batchHalfMs);
  }

  handleBinaryPoseBatch(raw) {
    if (!this.session) return false;
    const decoded = decodePoseBatch(raw);
    if (!decoded) return false;

    if (decoded.kind !== BINARY_KIND_POSE_CATCHUP) {
      if (this.seenSeq.has(decoded.seq)) return false;
      this.seenSeq.add(decoded.seq);
    }
    this.latestSeq = Math.max(this.latestSeq, decoded.seq);

    const addedCount = this._appendRawFrames(decoded.frames, decoded.frameCount);
    this.packetsReceived++;
    this.binaryBytesReceived += raw.byteLength;

    if (Number.isFinite(decoded.tEnd) && decoded.tEnd > this.latestSongTime) {
      this.latestSongTime = decoded.tEnd;
      this.liveEdgeSongTime = decoded.tEnd;
      this.liveEdgeWallMs = this.now();
    }

    if (addedCount > 0) {
      this.callbacks.onFramesAppended?.(this.frames, FRAME_STRIDE);
    }
    this._maybeStartPlayhead();
    return true;
  }

  _appendRawFrames(flat, count) {
    let added = 0;
    const wallNow = this.now();
    for (let i = 0; i < count; i++) {
      const base = i * FRAME_STRIDE;
      const ft = flat[base];
      if (!Number.isFinite(ft) || ft <= this.lastFrameTime + 1e-5) continue;
      let valid = true;
      for (let j = 1; j < FRAME_STRIDE; j++) {
        if (!Number.isFinite(flat[base + j])) {
          valid = false;
          break;
        }
      }
      if (!valid) continue;
      this.lastFrameTime = ft;
      for (let j = 0; j < FRAME_STRIDE; j++) {
        this.frames.push(flat[base + j]);
      }
      added++;
      if (ft > this.latestSongTime) {
        this.latestSongTime = ft;
        this.liveEdgeSongTime = ft;
        this.liveEdgeWallMs = wallNow;
      }
    }
    if (added > 0) {
      if (!this.firstFrameWallMs) this.firstFrameWallMs = wallNow;
      this.frameCount = Math.floor(this.frames.length / FRAME_STRIDE);
      this._maybeClearAudioBufferWait();
    }
    return added;
  }

  _appendNotesAndPatches(notesList, patchesList, wallsList) {
    const addedNotes = [];
    const addedWalls = [];
    let patched = false;

    if (Array.isArray(notesList)) {
      for (const raw of notesList) {
        if (!raw || typeof raw.id !== 'number') continue;
        const existing = this.notesById.get(raw.id);
        if (!existing) {
          const copy = { ...raw };
          this.notesById.set(copy.id, copy);
          this.notes.push(copy);
          addedNotes.push(copy);
        } else if (
          raw.sc !== existing.sc ||
          raw.post !== existing.post ||
          raw.acc !== existing.acc ||
          (raw.finalized && !existing.finalized)
        ) {
          existing.sc = raw.sc;
          existing.post = raw.post;
          existing.acc = raw.acc;
          existing.finalized = Boolean(raw.finalized);
          patched = true;
        }
      }
    }

    if (Array.isArray(patchesList)) {
      for (const p of patchesList) {
        if (!p || typeof p.id !== 'number') continue;
        const existing = this.notesById.get(p.id);
        if (existing) {
          existing.sc = p.sc;
          existing.post = p.post;
          existing.acc = p.acc;
          existing.finalized = true;
          this.patchesAppliedLocal++;
          patched = true;
        }
      }
    }

    if (Array.isArray(wallsList)) {
      for (const w of wallsList) {
        if (!w || !Number.isFinite(w.time)) continue;
        const key = `${w.wallID ?? 0}:${w.time.toFixed(4)}`;
        if (this.wallKeys.has(key)) continue;
        this.wallKeys.add(key);
        addedWalls.push({ ...w });
      }
    }

    if (addedNotes.length > 0) {
      this.layout = null;
    }
    if (addedNotes.length > 0 || addedWalls.length > 0) {
      this.callbacks.onEventsAppended?.({ notes: addedNotes, walls: addedWalls });
    }
    if (patched) {
      this.callbacks.onNotesPatched?.();
    }
  }

  _maybeStartPlayhead() {
    if (this.hasPlayhead || this.frameCount === 0) return;
    const firstT = this.frames[0];
    const bufferedSpan = this.latestSongTime - firstT;
    const readyThreshold = Math.min(this.targetLagSec * 0.55, 0.32);
    const waitedLongEnough = this.firstFrameWallMs > 0 && this.now() - this.firstFrameWallMs >= 450;

    if (this.status === 'ended') {
      this.playhead = this.latestSongTime;
      this.hasPlayhead = true;
      this.endedSettled = true;
      this.lastWallMs = this.now();
      this.callbacks.onStatusUpdate?.();
    } else if (this.status === 'paused') {
      this.playhead =
        this.pausedAtSongTime != null
          ? Math.max(firstT, Math.min(this.latestSongTime, this.pausedAtSongTime))
          : this.latestSongTime;
      this.hasPlayhead = true;
      this.lastWallMs = this.now();
      this.callbacks.onStatusUpdate?.();
    } else if (bufferedSpan >= readyThreshold || waitedLongEnough) {
      this.playhead = Math.max(firstT, this.latestSongTime - this.targetLagSec);
      this.hasPlayhead = true;
      this.lastWallMs = this.now();
      this.callbacks.onStatusUpdate?.();
    }
  }

  handleJsonMessage(rawText) {
    let msg;
    try {
      msg = JSON.parse(rawText);
    } catch {
      return;
    }
    if (!msg || typeof msg.type !== 'string') return;
    const data = msg.data;

    if (msg.type === 'pong') {
      if (data && Number.isFinite(data.t)) {
        const rtt = Math.max(0, this.epoch() - data.t);
        this.rttMs = this.rttMs ? Math.round(this.rttMs * 0.7 + rtt * 0.3) : rtt;
      }
      return;
    }

    if (msg.type === 'snapshot' && data) {
      this.status = data.status || 'idle';
      if (data.stats) this.stats = { ...this.stats, ...data.stats };
      if (data.session) {
        const isFresh = !this.session || this.session.sessionId !== data.session.sessionId;
        if (isFresh) {
          this.resetSession(data.session, data.scoreBefore);
        } else {
          const nextPackUrl = typeof data.session.song?.packUrl === 'string' ? data.session.song.packUrl.trim() : '';
          if (nextPackUrl && nextPackUrl !== this.session.song?.packUrl && this.session.song) {
            this.session = {
              ...this.session,
              song: { ...this.session.song, packUrl: nextPackUrl },
            };
            this.callbacks.onPackReady?.(this.session, {
              sessionId: this.session.sessionId,
              hash: this.session.song.hash,
              packUrl: nextPackUrl,
            });
          }
        }
        if (Number.isFinite(data.latestSongTime) && data.latestSongTime > this.latestSongTime) {
          this.latestSongTime = data.latestSongTime;
          this.liveEdgeSongTime = data.latestSongTime;
          this.liveEdgeWallMs = this.now();
        }
        if (typeof data.latestSeq === 'number') {
          this.latestSeq = Math.max(this.latestSeq, data.latestSeq);
        }
        this._appendNotesAndPatches(data.notes, null, data.walls);
        if (Array.isArray(data.chunks)) {
          for (const ch of data.chunks) this._applyChunk(ch);
        }
        if (this.status === 'paused' && data.pausedAtSongTime != null) {
          this.pausedAtSongTime = data.pausedAtSongTime;
          if (this.hasPlayhead) this.playhead = Math.min(this.playhead, data.pausedAtSongTime);
        } else if (this.status === 'ended') {
          this.endReason = data.endReason ?? null;
          this.finalScore = data.finalScore ?? null;
          this.endedSettled = true;
          if (this.hasPlayhead) this.playhead = this.latestSongTime;
        }
        this._maybeStartPlayhead();
      } else {
        this.clearToIdle();
      }
      this.callbacks.onStatusUpdate?.();
      return;
    }

    if (msg.type === 'session_start' && data?.session) {
      this.status = 'live';
      if (data.stats) this.stats = { ...this.stats, ...data.stats };
      this.resetSession(data.session, data.session.scoreBefore);
      this.callbacks.onStatusUpdate?.();
      return;
    }

    if (msg.type === 'pack_ready' && data) {
      if (this.session && data.sessionId === this.session.sessionId) {
        const nextPackUrl = typeof data.packUrl === 'string' ? data.packUrl.trim() : '';
        if (nextPackUrl && this.session.song) {
          const nextHash =
            typeof data.hash === 'string' && data.hash.trim() && !this.session.song.hash
              ? data.hash.trim()
              : this.session.song.hash;
          this.session = {
            ...this.session,
            song: {
              ...this.session.song,
              hash: nextHash,
              packUrl: nextPackUrl,
            },
          };
          this.callbacks.onPackReady?.(this.session, data);
          this.callbacks.onStatusUpdate?.();
        }
      }
      return;
    }

    if (msg.type === 'notes' && data) {
      if (data.stats) this.stats = { ...this.stats, ...data.stats };
      const payload = data.payload ?? data;
      if (this.session && payload.sessionId === this.session.sessionId) {
        this._appendNotesAndPatches(payload.notes, payload.notePatches, payload.walls);
      }
      this.callbacks.onStatusUpdate?.();
      return;
    }

    if (msg.type === 'chunk' && data?.chunk) {
      if (data.stats) this.stats = { ...this.stats, ...data.stats };
      this._applyChunk(data.chunk);
      this.callbacks.onStatusUpdate?.();
      return;
    }

    if (msg.type === 'state' && data?.event) {
      if (data.stats) this.stats = { ...this.stats, ...data.stats };
      const ev = data.event;
      if (!this.session || ev.sessionId !== this.session.sessionId) return;
      this.status = data.status || (ev.type === 'pause' ? 'paused' : ev.type === 'end' ? 'ended' : 'live');
      if (ev.type === 'pause') {
        if (Number.isFinite(ev.songTime) && ev.songTime > this.latestSongTime) {
          this.latestSongTime = ev.songTime;
        }
        this.pausedAtSongTime = Number.isFinite(ev.songTime)
          ? ev.songTime
          : this.hasPlayhead
            ? this.playhead
            : this.latestSongTime;
        this.audioWaitingForBuffer = false;
        this.callbacks.onStateChange?.('pause', ev);
      } else if (ev.type === 'resume') {
        if (Number.isFinite(ev.songTime) && ev.songTime > this.latestSongTime) {
          this.latestSongTime = ev.songTime;
        }
        this.pausedAtSongTime = null;
        this.audioWaitingForBuffer = false;
        this.lastWallMs = this.now();
        this.liveEdgeWallMs = this.now();
        this.callbacks.onStateChange?.('resume', ev);
      } else if (ev.type === 'end') {
        if (Number.isFinite(ev.songTime) && ev.songTime > this.latestSongTime) {
          this.latestSongTime = ev.songTime;
        }
        this.pausedAtSongTime = null;
        this.audioWaitingForBuffer = false;
        this.endReason = ev.reason ?? 'clear';
        this.finalScore = ev.finalScore ?? null;
        if (!this.hasPlayhead || this.playhead >= this.latestSongTime - 0.02) {
          this.endedSettled = true;
          if (this.hasPlayhead) this.playhead = this.latestSongTime;
        }
        this.callbacks.onStateChange?.('end', ev);
      }
      this.callbacks.onStatusUpdate?.();
      return;
    }

    if (msg.type === 'stats' && data?.stats) {
      this.stats = { ...this.stats, ...data.stats };
      this.callbacks.onStatusUpdate?.();
      return;
    }

    if (msg.type === 'viewers' && data && typeof data.viewers === 'number') {
      this.stats = { ...this.stats, viewers: data.viewers };
      this.callbacks.onStatusUpdate?.();
    }
  }

  _applyChunk(chunk) {
    if (!this.session || chunk.sessionId !== this.session.sessionId) return;
    if (this.seenSeq.has(chunk.seq)) return;
    this.seenSeq.add(chunk.seq);
    this.latestSeq = Math.max(this.latestSeq, chunk.seq);

    if (Array.isArray(chunk.frames) && chunk.frames.length > 0) {
      const added = this._appendRawFrames(chunk.frames, Math.floor(chunk.frames.length / FRAME_STRIDE));
      if (added > 0) this.callbacks.onFramesAppended?.(this.frames, FRAME_STRIDE);
    }
    if (Number.isFinite(chunk.tEnd) && chunk.tEnd > this.latestSongTime) {
      this.latestSongTime = chunk.tEnd;
      this.liveEdgeSongTime = chunk.tEnd;
      this.liveEdgeWallMs = this.now();
    }
    this._appendNotesAndPatches(chunk.notes, chunk.notePatches, chunk.walls);
    this._maybeStartPlayhead();
  }

  advancePlayhead(nowMs = this.now(), audioSync) {
    return advanceStreamPlayhead(this, nowMs, audioSync);
  }

  dispose() {
    this._transport.dispose();
    this.wsFailures = 0;
    this.wsState = 'closed';
  }
}
