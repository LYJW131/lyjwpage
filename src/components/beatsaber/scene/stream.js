/* global window */
// WebSocket v2 viewer transport and 0.6s jitter-buffered playback state machine.
// Handles binary pose batches (kind 1 live, kind 2 catchup), JSON control messages
// (snapshot, session_start, notes, state, stats, viewers, pong), reconnect backoff,
// song switches, pause/resume, end drain, and clean teardown.

import {
  BINARY_KIND_POSE_CATCHUP,
  FRAME_STRIDE,
  buildVisualLayout,
  decodePoseBatch,
  extractChartData,
  resolveSocketUrl,
} from './protocol.js';

export const DEFAULT_TARGET_LAG_SEC = 0.6;
const PING_INTERVAL_MS = 5000;
const MAX_BACKOFF_MS = 4000;
const BASE_BACKOFF_MS = 600;
const ERROR_NOTIFY_AFTER_FAILURES = 3;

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
    this.createWebSocket =
      opts.createWebSocket ?? ((url) => new WebSocket(url));
    this.setTimeoutFn = opts.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimeoutFn = opts.clearTimeoutFn ?? ((id) => clearTimeout(id));
    this.setIntervalFn = opts.setIntervalFn ?? ((fn, ms) => setInterval(fn, ms));
    this.clearIntervalFn = opts.clearIntervalFn ?? ((id) => clearInterval(id));
    this.callbacks = opts.callbacks ?? {};

    this.status = 'idle'; // 'idle' | 'live' | 'paused' | 'ended'
    this.wsState = 'closed'; // 'connecting' | 'open' | 'reconnecting' | 'closed'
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

    this.playhead = 0;
    this.hasPlayhead = false;
    this.firstFrameWallMs = 0;
    this.lastWallMs = this.now();
    this.liveEdgeSongTime = 0;
    this.liveEdgeWallMs = this.now();
    this.targetLagSec = DEFAULT_TARGET_LAG_SEC;
    this.rttMs = 0;

    this._ws = null;
    this._detachWs = null;
    this._pingTimer = null;
    this._reconnectTimer = null;
    this._reconnectAttempt = 0;
    this._consecutiveFailures = 0;
    this._openedAtLeastOnce = false;
    this._resolvedUrl = null;
    this._disposed = false;
  }

  connect(socketUrl) {
    if (this._disposed) return false;
    const baseHref = typeof window !== 'undefined' ? window.location?.href : undefined;
    const resolved = resolveSocketUrl(socketUrl, baseHref);
    if (!resolved) {
      this.wsState = 'closed';
      this.callbacks.onError?.('Invalid live stream URL.');
      return false;
    }
    this._resolvedUrl = resolved;
    this._openSocket();
    return true;
  }

  _clearTimers() {
    if (this._reconnectTimer != null) {
      this.clearTimeoutFn(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    if (this._pingTimer != null) {
      this.clearIntervalFn(this._pingTimer);
      this._pingTimer = null;
    }
  }

  _closeCurrentSocket() {
    if (this._detachWs) {
      this._detachWs();
      this._detachWs = null;
    }
    if (this._ws) {
      const old = this._ws;
      this._ws = null;
      try {
        old.close();
      } catch {}
    }
  }

  _openSocket() {
    if (this._disposed || !this._resolvedUrl) return;
    this._clearTimers();
    this._closeCurrentSocket();

    this.wsState = this._openedAtLeastOnce ? 'reconnecting' : 'connecting';
    this.callbacks.onConnectionChange?.(this.wsState);

    let ws;
    try {
      ws = this.createWebSocket(this._resolvedUrl);
    } catch {
      this.wsState = 'closed';
      this.callbacks.onError?.('Unable to open live stream connection.');
      return;
    }

    ws.binaryType = 'arraybuffer';
    this._ws = ws;

    const sendPing = () => {
      if (this._disposed || this._ws !== ws || ws.readyState !== 1) return;
      try {
        ws.send(JSON.stringify({ type: 'ping', t: this.epoch() }));
      } catch {}
    };

    const onOpen = () => {
      if (this._disposed || this._ws !== ws) return;
      this.wsState = 'open';
      this._openedAtLeastOnce = true;
      this._reconnectAttempt = 0;
      this._consecutiveFailures = 0;
      sendPing();
      this._pingTimer = this.setIntervalFn(sendPing, PING_INTERVAL_MS);
      this.callbacks.onConnectionChange?.(this.wsState);
    };

    const onMessage = (ev) => {
      if (this._disposed || this._ws !== ws) return;
      const payload = ev.data;
      if (payload instanceof ArrayBuffer || ArrayBuffer.isView(payload)) {
        this.handleBinaryPoseBatch(payload);
        return;
      }
      if (typeof Blob !== 'undefined' && payload instanceof Blob) {
        void payload.arrayBuffer().then((buf) => {
          if (!this._disposed && this._ws === ws) this.handleBinaryPoseBatch(buf);
        });
        return;
      }
      if (typeof payload === 'string') {
        this.handleJsonMessage(payload);
      }
    };

    const onClose = () => {
      if (this._disposed || this._ws !== ws) return;
      if (this._detachWs) {
        this._detachWs();
        this._detachWs = null;
      }
      this._ws = null;
      this._clearTimers();
      this.wsState = 'reconnecting';
      this._consecutiveFailures++;
      if (this._consecutiveFailures === ERROR_NOTIFY_AFTER_FAILURES) {
        this.callbacks.onError?.('Unable to connect to the live stream. Retrying...');
      }
      this.callbacks.onConnectionChange?.(this.wsState);
      const delayMs = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * Math.pow(1.6, this._reconnectAttempt++));
      this._reconnectTimer = this.setTimeoutFn(() => {
        this._reconnectTimer = null;
        this._openSocket();
      }, delayMs);
    };

    ws.addEventListener('open', onOpen);
    ws.addEventListener('message', onMessage);
    ws.addEventListener('close', onClose);
    this._detachWs = () => {
      ws.removeEventListener('open', onOpen);
      ws.removeEventListener('message', onMessage);
      ws.removeEventListener('close', onClose);
    };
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

    this.playhead = 0;
    this.hasPlayhead = false;
    this.firstFrameWallMs = 0;
    this.lastWallMs = this.now();
    this.liveEdgeSongTime = 0;
    this.liveEdgeWallMs = this.now();
    this.targetLagSec = computeTargetLag(session);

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
    this.callbacks.onIdle?.();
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
        this.pausedAtSongTime = ev.songTime ?? this.playhead;
        this.callbacks.onStateChange?.('pause', ev);
      } else if (ev.type === 'resume') {
        this.pausedAtSongTime = null;
        this.lastWallMs = this.now();
        this.liveEdgeWallMs = this.now();
        this.callbacks.onStateChange?.('resume', ev);
      } else if (ev.type === 'end') {
        this.pausedAtSongTime = null;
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

  advancePlayhead(nowMs = this.now()) {
    const dt = Math.min(0.1, Math.max(0, (nowMs - this.lastWallMs) / 1000));
    this.lastWallMs = nowMs;

    if (!this.hasPlayhead && this.frameCount > 0) {
      this._maybeStartPlayhead();
    }

    if (!this.hasPlayhead) {
      return { dt, jumped: false, still: false };
    }

    if (this.status === 'paused') {
      return { dt, jumped: false, still: true };
    }

    if (this.status === 'ended') {
      if (!this.endedSettled && this.playhead < this.latestSongTime - 0.015) {
        this.playhead = Math.min(this.latestSongTime, this.playhead + dt);
        if (this.playhead >= this.latestSongTime - 0.015) {
          this.playhead = this.latestSongTime;
          this.endedSettled = true;
        }
        return { dt, jumped: false, still: false };
      }
      this.endedSettled = true;
      return { dt, jumped: false, still: true };
    }

    if (this.status === 'live') {
      const firstT = this.frames[0] || 0;
      const maxSafeT = Math.max(firstT, this.latestSongTime - 0.04);
      const estLiveEdge = this.getEstimatedLiveEdge(nowMs);
      const targetT = Math.max(firstT, estLiveEdge - this.targetLagSec);
      const drift = targetT - this.playhead;

      if (Math.abs(drift) > 1.8) {
        this.playhead = Math.min(maxSafeT, targetT);
        return { dt, jumped: true, still: false };
      }

      const rate = drift > 0.14 ? 1.025 : drift < -0.14 ? 0.975 : 1.0;
      this.playhead = Math.min(maxSafeT, this.playhead + dt * rate);
      return { dt, jumped: false, still: false };
    }

    return { dt, jumped: false, still: false };
  }

  dispose() {
    this._disposed = true;
    this._clearTimers();
    this._closeCurrentSocket();
    this.wsState = 'closed';
  }
}
