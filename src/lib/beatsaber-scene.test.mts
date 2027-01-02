import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DoubleSide, Mesh, MeshBasicMaterial, PerspectiveCamera, Raycaster, Scene, Vector3, Vector4 } from 'three';

import { ARC_RADIUS, createArcGeometry } from '@/components/beatsaber/scene/arcs.js';
import {
  MODEL_BASE,
  MODEL_FILES,
  loadSceneObjTexts,
  resetObjTextCache,
} from '@/components/beatsaber/scene/assets.js';
import { LiveAudioEngine } from '@/components/beatsaber/scene/audio.js';
import { BloomFogPipeline } from '@/components/beatsaber/scene/bloomfog.js';
import { readBombs, withChartBombs } from '@/components/beatsaber/scene/bombs.js';
import { buildChainLayout } from '@/components/beatsaber/scene/chains.js';
import { ScoreTimeline, describeEvent } from '@/components/beatsaber/scene/hud.js';
import { mountScene, preloadSceneAssets } from '@/components/beatsaber/scene/index.js';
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
import { emptyScore, scoreChunk, scoreEvent } from '@/components/beatsaber/scene/score.js';
import {
  PANEL_DEPTH,
  createArcMaterial,
  createChainLinkGeometry,
  createNoteGeometry,
  createNoteMaterial,
  createSharedLightUniforms,
} from '@/components/beatsaber/scene/shaders.js';
import { BeatSaberStage, readLightEvents } from '@/components/beatsaber/scene/stage.js';
import { DEFAULT_TARGET_LAG_SEC, LiveStreamState, computeTargetLag } from '@/components/beatsaber/scene/stream.js';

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

test('scene entrypoint imports without side effects and handles invalid host safely', () => {
  assert.equal(typeof mountScene, 'function');
  assert.equal(typeof preloadSceneAssets, 'function');
  const errors: string[] = [];
  const dispose = mountScene(null as unknown as HTMLElement, {
    socketUrl: '/api/beatsaber/live',
    onError: (msg) => errors.push(msg),
  });
  assert.equal(typeof dispose, 'function');
  assert.equal(errors.length, 1);
  dispose();
});

test('preloadSceneAssets fetches only 5 OBJ files with timeouts, recovers on failure, and avoids duplicates', async (t) => {
  resetObjTextCache();
  const origFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = origFetch;
    resetObjTextCache();
  });

  const calls: Array<{ url: string; hasSignal: boolean }> = [];
  let failQuestOnce = true;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, hasSignal: init?.signal instanceof AbortSignal });
    if (failQuestOnce && url.endsWith('/quest.obj')) {
      failQuestOnce = false;
      return new Response('unavailable', { status: 503 });
    }
    return new Response(`o ${url}\n`, { status: 200 });
  }) as typeof fetch;

  // First preload encounters a transient 503 on quest.obj: settles silently, keeps the 4 OK entries, evicts the failed one.
  await preloadSceneAssets();
  assert.equal(calls.length, MODEL_FILES.length);
  assert.ok(calls.every((c) => c.url.startsWith(`${MODEL_BASE}/`) && c.hasSignal));
  assert.ok(calls.every((c) => !c.url.includes('/sounds/')));

  // Subsequent mount load retries ONLY quest.obj and reuses the 4 cached entries.
  const texts = await loadSceneObjTexts();
  assert.equal(texts.length, MODEL_FILES.length);
  assert.equal(calls.length, MODEL_FILES.length + 1);
  assert.equal(calls.at(-1)?.url, `${MODEL_BASE}/quest.obj`);

  // Clean preload -> mount path makes exactly 5 OBJ requests total with zero duplicates.
  resetObjTextCache();
  calls.length = 0;
  await preloadSceneAssets();
  assert.equal(calls.length, MODEL_FILES.length);
  const reused = await loadSceneObjTexts();
  assert.equal(reused.length, MODEL_FILES.length);
  assert.equal(calls.length, MODEL_FILES.length);
});

test('LiveAudioEngine fetches hit sound bytes with timeout only when explicitly requested', async (t) => {
  const origFetch = globalThis.fetch;
  const calls: Array<{ url: string; hasSignal: boolean }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), hasSignal: init?.signal instanceof AbortSignal });
    return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = origFetch;
  });

  const audio = new LiveAudioEngine('/beatsaber/sounds-test');
  assert.equal(calls.length, 0);
  await audio._fetchHitSoundBytes();
  assert.equal(calls.length, 2);
  assert.ok(calls.every((c) => c.hasSignal));
  assert.deepEqual(
    calls.map((c) => c.url),
    ['/beatsaber/sounds-test/hit.wav', '/beatsaber/sounds-test/tick.ogg'],
  );
  audio.dispose();
});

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
});

test('cover data URL and socket URL validators enforce contract restrictions', () => {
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

test('scoring, chain layout, bombs, and English HUD descriptions match Beat Saber rules', () => {
  const s = emptyScore();
  for (let i = 1; i <= 14; ++i) {
    const maxScore = i === 13 ? 85 : i === 14 ? 20 : 115;
    scoreEvent(s, { t: i, et: 0, sc: maxScore, maxScore, c: 0, spd: 20 });
    assert.equal(s.multiplier, i < 2 ? 1 : i < 6 ? 2 : i < 14 ? 4 : 8);
  }
  assert.equal(s.score, 115 * (1 + 4 * 2 + 7 * 4) + 4 * 85 + 8 * 20);
  assert.equal(s.maximum, s.score);

  const afterErr = scoreChunk(emptyScore(), {
    notes: [
      ...Array.from({ length: 14 }, (_, i) => ({ t: i, et: 0, sc: 115, c: 0, spd: 20 })),
      { t: 15, et: 3, sc: 0, c: 3, spd: 0 },
      { t: 16, et: 0, sc: 115, c: 0, spd: 20 },
    ],
    walls: [{ time: 14 }],
  });
  assert.deepEqual([afterErr.multiplier, afterErr.combo, afterErr.misses, afterErr.bad], [2, 1, 0, 2]);

  // Translate Quest's Chinese bad-cut reason strings to English in HUD output.
  assert.equal(
    describeEvent({ et: 1, c: 0, br: '\u65b9\u5411\u9519' }),
    'BAD CUT \u00b7 Left \u00b7 Wrong direction',
  );
  assert.equal(describeEvent({ et: 2, c: 1 }), 'MISS \u00b7 Right');
  assert.equal(describeEvent({ et: 3 }), 'BOMB');
  assert.equal(describeEvent({ time: 5 }), 'WALL HIT');

  // Bomb reading with BPM changes and untouched bomb merge.
  const bombs = readBombs({ bpmEvents: [{ b: 4, m: 60 }, { m: 120 }], bombNotes: [{ b: 5, y: 1 }] }, 150);
  assert.deepEqual(bombs, [{ st: 3, x: 0, y: 1 }]);
  const withBombs = withChartBombs([], bombs);
  assert.equal(withBombs.length, 1);
  assert.equal(withBombs[0].et, undefined);

  // Chain layout without chart still infers typed head+links.
  const typedChain = [0, 1, 2].map((i) => ({
    id: i,
    st: 1 + i * 0.01,
    t: 1 + i * 0.01,
    c: 0,
    x: 2,
    y: i === 2 ? 0 : 1,
    d: i ? 8 : 1,
    maxScore: i ? 20 : 85,
    et: 0,
  }));
  const inferred = buildChainLayout(typedChain, [], 120);
  assert.equal(inferred.parts.get(typedChain[0]).link, false);
  assert.equal(inferred.parts.get(typedChain[1]).link, true);

  // ScoreTimeline rewind + late patch.
  const tl = new ScoreTimeline();
  const pending = { id: 10, t: 2, et: 0, sc: 75, c: 0, spd: 18 };
  tl.append({ notes: [pending] });
  assert.equal(tl.seek(2)?.score, 75);
  pending.sc = 110;
  tl.rewind();
  assert.equal(tl.seek(2)?.score, 110);
});

test('LiveStreamState handles v2 WSS 0.6s buffering, catchup, reconnect, song switch, pause/end, and dispose', () => {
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

  // Binary catchup (kind=2) spanning 4.0s .. 5.0s starts playhead at latest - 0.6s = 4.4s.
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
  near(stream.playhead, 4.4, 0.02);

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

test('LiveAudioEngine never autoplays and schedules hits relative to playhead when unlocked', () => {
  const audio = new LiveAudioEngine();
  assert.equal(audio.hitMode, 'off');
  assert.equal(audio.ctx, null);

  const started: Array<{ when: number; offset?: number; dur?: number }> = [];
  let closed = false;
  const mockAudio = audio as unknown as {
    ctx: unknown;
    hitBus: unknown;
    _sfxBuffers: Record<string, unknown>;
  };
  mockAudio.ctx = {
    state: 'running',
    currentTime: 10,
    createBufferSource: () => ({
      buffer: null,
      playbackRate: { value: 1 },
      connect() {},
      start(when: number, offset?: number, dur?: number) {
        started.push({ when, offset, dur });
      },
    }),
    createGain: () => ({
      gain: {
        setValueAtTime() {},
        linearRampToValueAtTime() {},
        exponentialRampToValueAtTime() {},
        setTargetAtTime() {},
      },
      connect() {},
    }),
    close() {
      closed = true;
    },
  };
  mockAudio.hitBus = { gain: { setTargetAtTime() {} } };
  mockAudio._sfxBuffers = { saber: {}, tick: {}, bad: {} };

  const sampleNotes = [
    { id: 1, t: 5.02, et: 0, x: 1, spd: 20 },
    { id: 2, t: 5.03, et: 2, x: 2, spd: 0 }, // miss -> silent
    { id: 3, t: 5.02, x: 2 }, // chart lookahead without et -> silent
  ];

  // Muted by default -> schedules nothing.
  audio.scheduleHits(5.0, sampleNotes);
  assert.equal(started.length, 0);

  audio.setHitMode('saber');
  audio.scheduleHits(5.0, sampleNotes);
  assert.equal(started.length, 1);
  near(started[0].when, 10.02, 1e-6);

  // Calling again does not double-schedule note id 1.
  audio.scheduleHits(5.0, sampleNotes);
  assert.equal(started.length, 1);

  audio.dispose();
  assert.equal(closed, true);
  assert.equal(audio.ctx, null);
});

test('Three.js note, chain link, arc geometries, BloomFog, and BeatSaberStage preserve V invariants', (t) => {
  // 1. Closed manifold note shell
  const noteGeo = createNoteGeometry();
  t.after(() => noteGeo.dispose());
  noteGeo.computeBoundingBox();
  const size = noteGeo.boundingBox!.getSize(new Vector3());
  assert.ok(size.distanceTo(new Vector3(0.3, 0.3, 0.3)) < 1e-6);
  const { position, normal } = noteGeo.attributes;
  const point = (i: number) => new Vector3().fromBufferAttribute(position, i);
  const outward = (i: number) => new Vector3().fromBufferAttribute(normal, i);
  near(point(0).z, 0.15 - PANEL_DEPTH, 1e-6);
  const edges = new Set<string>();
  const indices = noteGeo.index!.array;
  for (let i = 0; i < indices.length; i += 3) {
    const [a, b, c] = indices.subarray(i, i + 3);
    const face = point(b).sub(point(a)).cross(point(c).sub(point(a))).normalize();
    for (const [u, v] of [[a, b], [b, c], [c, a]]) {
      assert.ok(face.dot(outward(u)) > 0.95);
      edges.add(`${u}:${v}`);
    }
  }
  for (const edge of edges) {
    const [u, v] = edge.split(':');
    assert.ok(edges.has(`${v}:${u}`));
  }

  // 2. Solid chain link slab
  const linkMesh = new Mesh(createChainLinkGeometry(), new MeshBasicMaterial({ side: DoubleSide }));
  t.after(() => {
    linkMesh.geometry.dispose();
    linkMesh.material.dispose();
  });
  const hits = new Raycaster(new Vector3(0.01, 1, 0.03), new Vector3(0, -1, 0)).intersectObject(linkMesh);
  assert.equal(hits.length, 2);
  near(hits[0].point.y, 0.02, 1e-5);
  near(hits[1].point.y, -0.02, 1e-5);

  // 3. Arc geometry tangents
  const burst = { x: 2, y: 1, d: 1, tx: 0, ty: 2, tc: 0, mu: 1, tmu: 1 };
  const length = (1.5 * 60) / 193 * 17;
  const arcGeo = createArcGeometry(burst, length);
  const arcMat = createArcMaterial({ uTime: { value: 0 } }, 0xff0000);
  t.after(() => {
    arcGeo.dispose();
    arcMat.dispose();
  });
  assert.equal(arcGeo.attributes.position.count, arcGeo.attributes.arcTangent.count);
  assert.ok(arcGeo.attributes.arcTangent.array.every(Number.isFinite));
  near(ARC_RADIUS, 0.092, 1e-6);

  // 4. BloomFog reflection projection + Stage switching
  const fog = new BloomFogPipeline({
    getRenderTarget: () => null,
    getClearAlpha: () => 1,
    getClearColor() {},
    setClearColor() {},
    setRenderTarget() {},
    clear() {},
    render() {},
  });
  const noteMat = createNoteMaterial(fog.uniforms, {}, 0xff0033);
  const stage = new BeatSaberStage(new Scene(), fog, createSharedLightUniforms(), {});
  t.after(() => {
    stage.clear();
    noteMat.dispose();
    fog.dispose();
  });

  const cam = new PerspectiveCamera(79, 16 / 9, 0.1, 150);
  cam.position.set(1, 2, 3);
  cam.lookAt(0, 0, 0);
  fog.update(new Scene(), cam);
  const dir = cam.getWorldDirection(new Vector3());
  const ray = new Vector4(dir.x, dir.y, dir.z, 0).applyMatrix4(noteMat.uniforms.uStageProjection.value);
  assert.ok(ray.w > 0 && Math.hypot(ray.x, ray.y) < 1e-6);

  const events = readLightEvents({
    basicBeatmapEvents: [
      { b: 0, et: 0, i: 1, f: 0.5 },
      { b: 1, et: 1, i: 5, rgb: [0, 1, 0] },
    ],
    colorBoostBeatmapEvents: [{ b: 1, o: true }],
  });
  stage.build('BillieEnvironment');
  stage.update(1, 2, events);
  assert.equal(stage.clouds, true);
  assert.equal(stage._chCols[1].getHex(), 0x00ff00);
  near(stage._chIntensities[0], 0.5, 1e-6);

  stage.build('DefaultEnvironment');
  assert.equal(stage.clouds, false);
  assert.equal(stage.rings.length, 7);

  stage.build('BillieEnvironment', [{ geometry: { type: 'Cube' } }]);
  assert.equal(stage.hasCustomChroma, true);
  assert.equal(stage.stageMeshCount, 1);
});
