import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  BINARY_FRAME_MAGIC,
  BINARY_HEADER_BYTES,
  BINARY_KIND_POSE_BATCH,
  BINARY_KIND_POSE_CATCHUP,
  FRAME_STRIDE,
  LIVE_PROTOCOL_VERSION,
  MAX_COVER_DATA_URL_BYTES,
  buildVisualLayout,
  createBeatClock,
  decodePoseBatch,
  extractChartData,
  resolveSocketUrl,
  validateCoverDataUrl,
} from '@/components/beatsaber/scene/protocol.js';
import {
  DEFAULT_TARGET_LAG_SEC,
  LiveStreamState,
  MAX_ADAPTIVE_TARGET_LAG_SEC,
  computeTargetLag,
} from '@/components/beatsaber/scene/stream.js';
import {
  ADAPTIVE_DECAY_RATE_SEC_PER_SEC,
  ADAPTIVE_STABLE_DECAY_DELAY_SEC,
  audioResumeMarginSec,
} from '@/components/beatsaber/scene/stream-clock.js';

import { BeatSaberRenderer } from '@/components/beatsaber/scene/renderer.js';

const near = (a: number, b: number, eps = 1e-5) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

function encodePoseBatch(params: {
  seq: number;
  tStart: number;
  tEnd: number;
  sentAtMs: number;
  frames: number[];
  kind?: number;
}) {
  const frameCount = Math.floor(params.frames.length / FRAME_STRIDE);
  const floatCount = frameCount * FRAME_STRIDE;
  const buf = new ArrayBuffer(BINARY_HEADER_BYTES + floatCount * 4);
  const view = new DataView(buf);
  view.setUint32(0, BINARY_FRAME_MAGIC, true);
  view.setUint8(4, LIVE_PROTOCOL_VERSION);
  view.setUint8(5, params.kind ?? BINARY_KIND_POSE_BATCH);
  view.setUint16(6, frameCount, true);
  view.setUint32(8, params.seq >>> 0, true);
  view.setFloat32(12, params.tStart, true);
  view.setFloat32(16, params.tEnd, true);
  view.setFloat64(20, params.sentAtMs, true);
  new Float32Array(buf, BINARY_HEADER_BYTES, floatCount).set(params.frames.slice(0, floatCount));
  return buf;
}

function makePoseFrame(t: number): number[] {
  // [t, fps, head(7), left(7), right(7)]
  return [t, 90, 0, 1.5, 0, 0, 0, 0, 1, -0.3, 1.0, 0.2, 0, 0, 0, 1, 0.3, 1.0, 0.2, 0, 0, 0, 1];
}

function makeSession(overrides: Record<string, unknown> = {}) {
  return {
    version: 2,
    sessionId: 'sess-1',
    chunkDurationMs: 50,
    transport: 'ws',
    startedAtMs: 1_700_000_000_000,
    player: { name: 'lyjw', height: 1.75, leftHanded: false },
    song: {
      hash: 'ABCDEF1234',
      songName: 'Test Track',
      artist: 'Test Artist',
      mapper: 'Test Mapper',
      difficulty: 'ExpertPlus',
      mode: 'Standard',
      bpm: 120,
      njs: 18,
      jumpDistance: 18,
      durationSec: 120,
    },
    environment: {
      environmentName: 'DefaultEnvironment',
    },
    ...overrides,
  };
}

class MockWebSocket {
  url: string;
  binaryType = 'blob';
  readyState = 0;
  sent: string[] = [];
  closed = false;
  listeners = new Map<string, Set<(ev: { data?: unknown }) => void>>();

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(type: string, fn: (ev: { data?: unknown }) => void) {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: (ev: { data?: unknown }) => void) {
    this.listeners.get(type)?.delete(fn);
  }

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.closed = true;
    this.readyState = 3;
  }

  emit(type: string, ev: { data?: unknown } = {}) {
    if (type === 'open') this.readyState = 1;
    if (type === 'close') this.readyState = 3;
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(ev);
  }
}

test('decodePoseBatch decodes live and catchup batches including unaligned slices', () => {
  const f0 = makePoseFrame(1.25);
  const f1 = makePoseFrame(1.3);
  const raw = encodePoseBatch({
    seq: 42,
    tStart: 1.25,
    tEnd: 1.3,
    sentAtMs: 1700000001234,
    frames: [...f0, ...f1],
    kind: BINARY_KIND_POSE_CATCHUP,
  });

  const direct = decodePoseBatch(raw);
  assert.ok(direct);
  assert.equal(direct.version, 2);
  assert.equal(direct.kind, BINARY_KIND_POSE_CATCHUP);
  assert.equal(direct.frameCount, 2);
  assert.equal(direct.seq, 42);
  near(direct.tStart, 1.25, 1e-4);
  near(direct.tEnd, 1.3, 1e-4);
  near(direct.frames[0], 1.25, 1e-4);
  near(direct.frames[FRAME_STRIDE], 1.3, 1e-4);

  // Unaligned view (byteOffset = 1) must still decode safely.
  const padded = new Uint8Array(raw.byteLength + 1);
  padded.set(new Uint8Array(raw), 1);
  const unaligned = decodePoseBatch(padded.subarray(1));
  assert.ok(unaligned);
  assert.equal(unaligned.frameCount, 2);
  near(unaligned.frames[FRAME_STRIDE], 1.3, 1e-4);

  // Reject bad magic, wrong version, wrong kind, and truncated buffers.
  const badMagic = new Uint8Array(raw.slice(0));
  badMagic[0] = 0;
  assert.equal(decodePoseBatch(badMagic), null);
  const badVersion = new Uint8Array(raw.slice(0));
  badVersion[4] = 1;
  assert.equal(decodePoseBatch(badVersion), null);
  const badKind = new Uint8Array(raw.slice(0));
  badKind[5] = 9;
  assert.equal(decodePoseBatch(badKind), null);
  assert.equal(decodePoseBatch(raw.slice(0, raw.byteLength - 4)), null);
  assert.equal(decodePoseBatch(padded), null);
  const trailing = new Uint8Array(raw.byteLength + 1);
  trailing.set(new Uint8Array(raw));
  assert.equal(decodePoseBatch(trailing), null);
});

test('cover data URL and socket URL validators enforce contract restrictions', () => {
  const jpeg = Buffer.alloc(96 * 1024);
  jpeg.set([0xff, 0xd8, 0xff]);
  const limit = 'data:image/jpeg;base64,' + jpeg.toString('base64');
  assert.equal(validateCoverDataUrl(limit), limit);
  assert.equal(validateCoverDataUrl('data:image/jpeg;base64,AAAA'), null);
  const okCover = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';
  assert.equal(validateCoverDataUrl(okCover), okCover);
  assert.equal(validateCoverDataUrl('https://example.com/cover.jpg'), null);
  assert.equal(validateCoverDataUrl('/local/path/cover.jpg'), null);
  assert.equal(validateCoverDataUrl('data:image/png;base64,iVBORw0KGgo='), null);
  assert.equal(validateCoverDataUrl('data:image/svg+xml;base64,PHN2Zz4='), null);
  assert.equal(
    validateCoverDataUrl('data:image/jpeg;base64,' + 'A'.repeat(MAX_COVER_DATA_URL_BYTES)),
    null,
  );

  assert.equal(
    resolveSocketUrl('/api/beatsaber/live', 'https://lyjw.me/beatsaber'),
    'wss://lyjw.me/api/beatsaber/live',
  );
  assert.equal(
    resolveSocketUrl('/api/beatsaber/live', 'http://localhost:3211/beatsaber'),
    'ws://localhost:3211/api/beatsaber/live',
  );
  assert.equal(resolveSocketUrl('wss://lyjw.me/api/beatsaber/live'), 'wss://lyjw.me/api/beatsaber/live');
  assert.equal(resolveSocketUrl('javascript:alert(1)', 'https://lyjw.me/beatsaber'), null);
  assert.equal(resolveSocketUrl('', 'https://lyjw.me/beatsaber'), null);
});

test('beat clock, chart lookahead, Quest leftHanded coordinates, and real judgment precedence', () => {
  const clock = createBeatClock(150, [{ b: 4, m: 60 }, { b: 0, m: 120 }]);
  near(clock.beatToTime(0), 0);
  near(clock.beatToTime(4), 2);
  near(clock.beatToTime(5), 3);
  near(clock.timeToBeat(2), 4);
  near(clock.timeToBeat(3), 5);

  // Quest sends chart coordinates already transformed for leftHanded; never mirror again.
  const session = makeSession({
    player: { name: 'lyjw', height: 1.75, leftHanded: true },
    song: {
      hash: 'ABC',
      songName: 'Lefty Map',
      mapper: 'Mapper',
      difficulty: 'ExpertPlus',
      mode: 'Standard',
      bpm: 120,
      njs: 18,
      jumpDistance: 18,
      durationSec: 60,
    },
    environment: {
      environmentName: 'DefaultEnvironment',
      chart: {
        colorNotes: [
          { b: 2, x: 0, y: 1, c: 1, d: 2 },
          { b: 4, x: 3, y: 0, c: 0, d: 1 },
          // Duplicate of burstSlider head below must not double-render.
          { b: 6, x: 2, y: 1, c: 0, d: 1 },
        ],
        bombNotes: [{ b: 3, x: 1, y: 0 }],
        sliders: [{ b: 2, x: 0, y: 1, c: 1, d: 2, mu: 1, tb: 4, tx: 1, ty: 2, tc: 0, tmu: 1 }],
        burstSliders: [{ b: 6, x: 2, y: 1, c: 0, d: 1, tb: 6.5, tx: 2, ty: 0, sc: 4, s: 1 }],
        obstacles: [{ b: 5, x: 0, y: 0, d: 2, w: 1, h: 3 }],
        basicBeatmapEvents: [{ b: 1, et: 0, i: 1, f: 0.75 }],
        colorBoostBeatmapEvents: [{ b: 2, o: true }],
        bpmEvents: [],
      },
    },
  });

  const chart = extractChartData(session);
  assert.equal(chart.hasChart, true);
  assert.equal(chart.colorNotes.length, 2);
  assert.equal(chart.colorNotes[0].x, 0);
  assert.equal(chart.bombs[0].x, 1);
  assert.equal(chart.sliders.length, 1);
  assert.equal(chart.obstacles.length, 1);
  near(chart.obstacles[0].tStart, 2.5);
  near(chart.obstacles[0].tEnd, 3.5);
  assert.equal(chart.events[0].f, 0.75);

  // Before any judgments arrive, chart provides lookahead cubes, chain slots, and bomb with NO `et`.
  const preLayout = buildVisualLayout([], chart);
  assert.equal(preLayout.notes.length, 2 + 4 + 1);
  assert.ok(preLayout.notes.every((n) => !('et' in n)));

  // Real judgment replaces only the matched note and preserves its exact cut time & score.
  const realHit = {
    id: 1,
    t: 0.98,
    st: 1.001,
    et: 0 as const,
    x: 0,
    y: 1,
    c: 1,
    d: 2,
    sc: 112,
    maxScore: 115 as const,
    pre: 70,
    post: 30,
    acc: 12,
    spd: 22,
    td: 20,
    br: '',
    cp: null,
    finalized: true,
  };
  const postLayout = buildVisualLayout([realHit], chart);
  assert.equal(postLayout.notes.length, 2 + 4 + 1);
  assert.equal(postLayout.notes.filter((n) => n.et != null).length, 1);
  assert.ok(postLayout.notes.includes(realHit));
});

test('LiveStreamState handles v2 WSS adaptive buffering, catchup, reconnect, song switch, pause/end, and dispose', () => {
  let wallMs = 10_000;
  let epochMs = 1_700_000_000_000;
  const sockets: MockWebSocket[] = [];
  const timeouts: Array<{ id: number; fn: () => void; ms: number; cleared: boolean }> = [];
  const intervals: Array<{ id: number; fn: () => void; ms: number; cleared: boolean }> = [];
  const appendedWalls: unknown[] = [];
  let patchCallbacks = 0;
  let sessionResets = 0;
  let idleCalls = 0;

  const stream = new LiveStreamState({
    now: () => wallMs,
    epoch: () => epochMs,
    createWebSocket: (url: string) => {
      const ws = new MockWebSocket(url);
      sockets.push(ws);
      return ws as unknown as WebSocket;
    },
    setTimeoutFn: (fn: () => void, ms: number) => {
      const entry = { id: timeouts.length + 1, fn, ms, cleared: false };
      timeouts.push(entry);
      return entry.id;
    },
    clearTimeoutFn: (id: number) => {
      const entry = timeouts.find((t) => t.id === id);
      if (entry) entry.cleared = true;
    },
    setIntervalFn: (fn: () => void, ms: number) => {
      const entry = { id: intervals.length + 1, fn, ms, cleared: false };
      intervals.push(entry);
      return entry.id;
    },
    clearIntervalFn: (id: number) => {
      const entry = intervals.find((t) => t.id === id);
      if (entry) entry.cleared = true;
    },
    callbacks: {
      onSessionReset: () => sessionResets++,
      onIdle: () => idleCalls++,
      onEventsAppended: (chunk: { walls?: unknown[] }) => appendedWalls.push(...(chunk.walls ?? [])),
      onNotesPatched: () => patchCallbacks++,
    },
  });

  assert.equal(computeTargetLag({ chunkDurationMs: 50 }), DEFAULT_TARGET_LAG_SEC);
  assert.equal(stream.connect('wss://lyjw.me/api/beatsaber/live'), true);
  assert.equal(sockets.length, 1);
  sockets[0].emit('open');
  assert.equal(stream.wsState, 'open');
  assert.equal(sockets[0].sent.length, 1); // initial ping

  // Pong updates RTT.
  epochMs += 42;
  sockets[0].emit('message', {
    data: JSON.stringify({ type: 'pong', data: { t: epochMs - 42, serverNowMs: epochMs } }),
  });
  assert.equal(stream.rttMs, 42);

  // Snapshot with active session, unsettled note, and wall hit.
  const sess1 = makeSession({ sessionId: 's1' });
  sockets[0].emit('message', {
    data: JSON.stringify({
      type: 'snapshot',
      data: {
        roomId: 'default',
        status: 'live',
        serverNowMs: epochMs,
        session: sess1,
        latestSeq: 10,
        latestSongTime: 5.0,
        pausedAtSongTime: null,
        endReason: null,
        finalScore: null,
        notes: [
          {
            id: 1,
            t: 4.5,
            st: 4.5,
            et: 0,
            x: 1,
            y: 0,
            c: 0,
            d: 1,
            sc: 80,
            pre: 70,
            post: 0,
            acc: 10,
            spd: 20,
            td: 0,
            br: '',
            cp: null,
            finalized: false,
          },
        ],
        walls: [{ wallID: 7, time: 4.2, energy: 0.4 }],
        stats: { viewers: 3, ingestBps: 4096 },
      },
    }),
  });
  assert.equal(sessionResets, 1);
  assert.equal(appendedWalls.length, 1);

  // Binary catchup (kind=2) spanning 4.0s .. 5.0s starts playhead at latest - 0.35s = 4.65s.
  const catchupFrames: number[] = [];
  for (let t = 4.0; t <= 5.001; t += 0.05) catchupFrames.push(...makePoseFrame(t));
  sockets[0].emit('message', {
    data: encodePoseBatch({
      seq: 10,
      tStart: 4.0,
      tEnd: 5.0,
      sentAtMs: epochMs,
      frames: catchupFrames,
      kind: BINARY_KIND_POSE_CATCHUP,
    }),
  });
  assert.equal(stream.hasPlayhead, true);
  near(stream.playhead, 4.65, 0.02);

  // Duplicate live batch seq 11 is ignored after first ingestion.
  const batch11 = encodePoseBatch({
    seq: 11,
    tStart: 5.05,
    tEnd: 5.1,
    sentAtMs: epochMs,
    frames: [...makePoseFrame(5.05), ...makePoseFrame(5.1)],
    kind: BINARY_KIND_POSE_BATCH,
  });
  sockets[0].emit('message', { data: batch11 });
  const countAfter11 = stream.frameCount;
  sockets[0].emit('message', { data: batch11 });
  assert.equal(stream.frameCount, countAfter11);

  // Reconnect on socket close keeps session frames and applies settled note score without duplicating wall hits.
  sockets[0].emit('close');
  assert.equal(stream.wsState, 'reconnecting');
  assert.equal(timeouts.length, 1);
  timeouts[0].fn();
  assert.equal(sockets.length, 2);
  sockets[1].emit('open');
  sockets[1].emit('message', {
    data: JSON.stringify({
      type: 'snapshot',
      data: {
        roomId: 'default',
        status: 'live',
        serverNowMs: epochMs,
        session: sess1,
        latestSeq: 11,
        latestSongTime: 5.1,
        pausedAtSongTime: null,
        endReason: null,
        finalScore: null,
        notes: [
          {
            id: 1,
            t: 4.5,
            st: 4.5,
            et: 0,
            x: 1,
            y: 0,
            c: 0,
            d: 1,
            sc: 110,
            pre: 70,
            post: 30,
            acc: 10,
            spd: 20,
            td: 0,
            br: '',
            cp: null,
            finalized: true,
          },
        ],
        walls: [{ wallID: 7, time: 4.2, energy: 0.4 }],
        stats: { viewers: 3, ingestBps: 4096 },
      },
    }),
  });
  assert.equal(sessionResets, 1); // same session preserved!
  assert.equal(stream.frameCount, countAfter11);
  assert.equal(appendedWalls.length, 1); // wall hit deduplicated!
  assert.equal(stream.notesById.get(1)?.sc, 110);
  assert.equal(patchCallbacks, 1);

  // Pause & resume.
  sockets[1].emit('message', {
    data: JSON.stringify({
      type: 'state',
      data: { event: { sessionId: 's1', type: 'pause', songTime: 4.6, atMs: epochMs }, status: 'paused' },
    }),
  });
  wallMs += 50;
  assert.equal(stream.advancePlayhead(wallMs).still, true);

  sockets[1].emit('message', {
    data: JSON.stringify({
      type: 'state',
      data: { event: { sessionId: 's1', type: 'resume', songTime: 4.6, atMs: epochMs }, status: 'live' },
    }),
  });
  wallMs += 50;
  assert.equal(stream.advancePlayhead(wallMs).still, false);

  // End drains remaining buffer then settles.
  sockets[1].emit('message', {
    data: JSON.stringify({
      type: 'state',
      data: {
        event: { sessionId: 's1', type: 'end', songTime: 5.1, atMs: epochMs, reason: 'clear', finalScore: 99999 },
        status: 'ended',
      },
    }),
  });
  for (let i = 0; i < 20; i++) {
    wallMs += 50;
    stream.advancePlayhead(wallMs);
  }
  assert.equal(stream.endedSettled, true);
  assert.equal(stream.finalScore, 99999);
  near(stream.playhead, 5.1, 1e-4);

  // Song switch resets session cleanly.
  sockets[1].emit('message', {
    data: JSON.stringify({
      type: 'session_start',
      data: { session: makeSession({ sessionId: 's2' }), stats: { viewers: 4 }, serverNowMs: epochMs },
    }),
  });
  assert.equal(sessionResets, 2);
  assert.equal(stream.frameCount, 0);
  assert.equal(stream.status, 'live');

  // Idle snapshot clears active session.
  sockets[1].emit('message', {
    data: JSON.stringify({
      type: 'snapshot',
      data: { roomId: 'default', status: 'idle', serverNowMs: epochMs, session: null, notes: [], stats: { viewers: 1 } },
    }),
  });
  assert.equal(idleCalls, 1);
  assert.equal(stream.session, null);

  // Dispose closes WS, clears timers, and prevents future reconnects.
  stream.dispose();
  assert.equal(sockets[1].closed, true);
  assert.ok(intervals.every((i) => i.cleared));
  const socketCountAfterDispose = sockets.length;
  sockets[1].emit('close');
  assert.equal(sockets.length, socketCountAfterDispose);
});

test('repeated drops recover without a fatal error or a stuck offline notice', () => {
  const sockets: MockWebSocket[] = [];
  const retries: Array<() => void> = [];
  const errors: string[] = [];
  const stream = new LiveStreamState({
    createWebSocket: (url: string) => {
      const socket = new MockWebSocket(url);
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
    setTimeoutFn: (retry: () => void) => retries.push(retry),
    clearTimeoutFn: () => {},
    callbacks: { onError: (message: string) => errors.push(message) },
  });
  try {
    stream.connect('wss://lyjw.me/api/beatsaber/live');
    for (let index = 0; index < 3; index++) {
      sockets[index].emit('close');
      assert.equal(stream.isStreamOffline, index === 2);
      retries[index]();
    }
    sockets[3].emit('open');
    assert.equal(stream.wsState, 'open');
    assert.equal(stream.isStreamOffline, false);
    assert.deepEqual(errors, []);
  } finally {
    stream.dispose();
  }
});

test('late viewers see the paused time or final result before receiving any poses', () => {
  const calls: unknown[][] = [];
  const stream = new LiveStreamState();
  const renderer = {
    avatar: { setVisible() {} },
    stage: { update() {} },
    scene: { updateMatrixWorld() {} },
  };
  const hud = { render: (...args: unknown[]) => calls.push(args) };
  for (const status of ['paused', 'ended']) {
    stream.handleJsonMessage(JSON.stringify({
      type: 'snapshot',
      data: {
        status,
        session: makeSession({ sessionId: status }),
        latestSongTime: status === 'paused' ? 51 : 120,
        pausedAtSongTime: status === 'paused' ? 50 : null,
        finalScore: status === 'ended' ? 391357 : null,
        notes: [], walls: [],
      },
    }));
    assert.equal(stream.frameCount, 0);
    BeatSaberRenderer.prototype.renderSessionFrame.call(renderer, stream, hud, {}, 0.016);
  }
  stream.dispose();
  assert.deepEqual(calls, [[50, 0, 120, null], [120, 0, 120, 391357]]);
});

test('adaptive target lag starts at 0.35s, widens to 0.6s on underrun, and decays back after sustained stability', () => {
  assert.equal(DEFAULT_TARGET_LAG_SEC, 0.35);
  assert.equal(MAX_ADAPTIVE_TARGET_LAG_SEC, 0.6);
  near(audioResumeMarginSec(0.35), 0.2625, 1e-6);
  near(audioResumeMarginSec(0.6), 0.45, 1e-6);

  let wallMs = 10_000;
  const stream = new LiveStreamState({ now: () => wallMs, epoch: () => wallMs });
  stream.resetSession(makeSession({ sessionId: 'adaptive-visual' }));
  stream.status = 'live';
  assert.equal(stream.targetLagSec, 0.35);

  const initial: number[] = [];
  for (let t = 1.0; t <= 2.001; t += 0.05) initial.push(...makePoseFrame(t));
  stream._appendRawFrames(initial, Math.floor(initial.length / 23));
  stream._maybeStartPlayhead();
  near(stream.playhead, 1.65, 0.01);

  for (let i = 0; i < 8; i++) {
    wallMs += 50;
    stream.advancePlayhead(wallMs);
  }
  assert.equal(stream.targetLagSec, 0.6);

  const nextEdge = () => {
    const t = Number((stream.latestSongTime + 0.05).toFixed(3));
    stream._appendRawFrames(makePoseFrame(t), 1);
  };
  for (let i = 0; i < 20; i++) nextEdge();

  const stableStepsBeforeDecay = Math.floor((ADAPTIVE_STABLE_DECAY_DELAY_SEC * 1000) / 50) - 2;
  for (let i = 0; i < stableStepsBeforeDecay; i++) {
    nextEdge();
    wallMs += 50;
    stream.advancePlayhead(wallMs);
  }
  assert.equal(stream.targetLagSec, 0.6);

  const decaySteps = Math.ceil(((0.6 - 0.35) / ADAPTIVE_DECAY_RATE_SEC_PER_SEC + 2) / 0.05);
  for (let i = 0; i < decaySteps; i++) {
    nextEdge();
    wallMs += 50;
    stream.advancePlayhead(wallMs);
  }
  near(stream.targetLagSec, 0.35, 1e-6);

  stream.audioReady = true;
  let audioSongTime = stream.playhead;
  const mockEngine = {
    playing: false,
    startAt(sec: number) {
      this.playing = true;
      audioSongTime = sec;
    },
    stop() {
      this.playing = false;
    },
    getSongTime() {
      return audioSongTime;
    },
  };
  wallMs += 16;
  stream.advancePlayhead(wallMs, { enabled: true, engine: mockEngine });
  assert.equal(mockEngine.playing, true);

  audioSongTime = stream.latestSongTime + 0.1;
  wallMs += 16;
  stream.advancePlayhead(wallMs, { enabled: true, engine: mockEngine });
  assert.equal(stream.audioWaitingForBuffer, true);
  assert.equal(stream.targetLagSec, 0.6);

  stream.resetSession(makeSession({ sessionId: 'adaptive-fresh' }));
  assert.equal(stream.targetLagSec, 0.35);
  stream.dispose();
});
