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
import { ScoreTimeline, describeEvent, formatBpm } from '@/components/beatsaber/scene/hud.js';
import { mountScene, preloadSceneAssets } from '@/components/beatsaber/scene/index.js';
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
const near = (a: number, b: number, eps = 1e-5) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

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

test('Three.js note, chain link, arc geometries, BloomFog, and BeatSaberStage keep their dimensions and material properties', (t) => {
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

test('formatBpm trims float32 precision tails while keeping clean decimals', () => {
  assert.equal(formatBpm(192.031005859375), '192');
  assert.equal(formatBpm(130), '130');
  assert.equal(formatBpm(172.500001), '172.5');
  assert.equal(formatBpm(0), '');
  assert.equal(formatBpm(NaN), '');
  assert.equal(formatBpm(undefined), '');
});
