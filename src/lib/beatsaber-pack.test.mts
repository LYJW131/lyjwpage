import assert from 'node:assert/strict';
import { test } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { Scene } from 'three';

import { LiveAudioEngine } from '@/components/beatsaber/scene/audio.js';
import { BloomFogPipeline } from '@/components/beatsaber/scene/bloomfog.js';
import { createPackCache, normalizePackHash } from '@/components/beatsaber/scene/pack-cache.js';
import { createPackController } from '@/components/beatsaber/scene/pack-controller.js';
import {
  isValidPackUrl,
  loadMapPack,
  mirrorCutDirection,
  parseDifficultyDat,
  parseMapPackBytes,
  pickDifficultyFile,
} from '@/components/beatsaber/scene/pack-loader.js';
import { BeatSaberRenderer } from '@/components/beatsaber/scene/renderer.js';
import { createSharedLightUniforms } from '@/components/beatsaber/scene/shaders.js';
import { BeatSaberStage } from '@/components/beatsaber/scene/stage.js';
import { LiveStreamState } from '@/components/beatsaber/scene/stream.js';

const near = (a: number, b: number, eps = 1e-4) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

const HASH_A = 'a'.repeat(40);
const HASH_B = 'b'.repeat(40);
const HASH_C = 'c'.repeat(40);

function makeFakeIndexedDB() {
  const stores = new Map<string, Map<string, Map<string, Record<string, unknown>>>>();

  function makeReq<T>(executor: () => T) {
    const req: {
      result?: T;
      error?: Error;
      onsuccess?: (() => void) | null;
      onerror?: (() => void) | null;
      onupgradeneeded?: (() => void) | null;
      onblocked?: (() => void) | null;
    } = {};
    queueMicrotask(() => {
      try {
        req.result = executor();
        req.onsuccess?.();
      } catch (err) {
        req.error = err as Error;
        req.onerror?.();
      }
    });
    return req;
  }

  const factory = {
    stores,
    open(dbName: string) {
      let dbStores = stores.get(dbName);
      const needsUpgrade = !dbStores;
      if (!dbStores) {
        dbStores = new Map();
        stores.set(dbName, dbStores);
      }
      const req: {
        result?: unknown;
        error?: Error;
        onsuccess?: (() => void) | null;
        onerror?: (() => void) | null;
        onupgradeneeded?: (() => void) | null;
        onblocked?: (() => void) | null;
      } = {};

      const db = {
        objectStoreNames: {
          contains: (name: string) => dbStores!.has(name),
        },
        createObjectStore(name: string) {
          if (!dbStores!.has(name)) dbStores!.set(name, new Map());
          return { createIndex() {} };
        },
        transaction(storeName: string) {
          const map = dbStores!.get(storeName)!;
          const tx: {
            oncomplete?: (() => void) | null;
            onerror?: (() => void) | null;
            onabort?: (() => void) | null;
            objectStore: () => unknown;
          } = {
            objectStore() {
              return {
                get(key: string) {
                  return makeReq(() => map.get(key));
                },
                put(val: Record<string, unknown>) {
                  const key = String(val.hash);
                  map.set(key, { ...val });
                  return makeReq(() => key);
                },
                delete(key: string) {
                  map.delete(key);
                  return makeReq(() => undefined);
                },
                openCursor() {
                  const items = [...map.values()];
                  let idx = 0;
                  const cursorReq: {
                    result?: unknown;
                    onsuccess?: (() => void) | null;
                    onerror?: (() => void) | null;
                  } = {};
                  const emitNext = () => {
                    queueMicrotask(() => {
                      if (idx >= items.length) {
                        cursorReq.result = null;
                        cursorReq.onsuccess?.();
                        return;
                      }
                      const value = items[idx++];
                      cursorReq.result = {
                        value,
                        continue: emitNext,
                      };
                      cursorReq.onsuccess?.();
                    });
                  };
                  emitNext();
                  return cursorReq;
                },
              };
            },
          };
          // Fire transaction complete after pending microtasks drain.
          setTimeout(() => tx.oncomplete?.(), 0);
          return tx;
        },
        close() {},
      };

      queueMicrotask(() => {
        req.result = db;
        if (needsUpgrade) req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    },
  };

  return factory;
}

function buildSamplePackZip(opts: {
  version?: '2' | '3';
  bom?: boolean;
  prefixDir?: string;
  chromaCount?: number;
  materialCount?: number;
  includeCover?: boolean;
} = {}) {
  const version = opts.version ?? '3';
  const bom = opts.bom ? '\uFEFF' : '';
  const dir = opts.prefixDir ?? '';
  const diffFilename = version === '3' ? 'ExpertPlusStandard.dat' : 'HardStandard.dat';
  const difficulty = version === '3' ? 'ExpertPlus' : 'Hard';

  const info = {
    _version: '2.0.0',
    _songName: 'Neon Test',
    _beatsPerMinute: 140,
    _songTimeOffset: 0.125,
    _songFilename: 'song.egg',
    _coverImageFilename: 'cover.jpg',
    _environmentName: 'DefaultEnvironment',
    _environmentNames: ['DefaultEnvironment', 'BillieEnvironment'],
    _difficultyBeatmapSets: [
      {
        _beatmapCharacteristicName: 'Standard',
        _difficultyBeatmaps: [
          {
            _difficulty: difficulty,
            _beatmapFilename: diffFilename,
            _noteJumpMovementSpeed: 19,
            _environmentNameIdx: 1,
            _customData: {
              _colorLeft: { r: 1, g: 0.2, b: 0.4 },
              _colorRight: { r: 0.1, g: 0.8, b: 1 },
              _envColorLeft: { r: 0.9, g: 0.1, b: 0.5 },
              _envColorRight: { r: 0.2, g: 0.9, b: 0.8 },
              _envColorLeftBoost: { r: 1, g: 0.4, b: 0.6 },
              _envColorRightBoost: { r: 0.4, g: 1, b: 1 },
              _obstacleColor: { r: 0.8, g: 0.1, b: 0.2 },
            },
          },
        ],
      },
    ],
  };

  const materialCount = opts.materialCount ?? 2;
  const chromaCount = opts.chromaCount ?? 2;
  const materials: Record<string, unknown> = {};
  for (let i = 0; i < materialCount; i++) {
    materials[`mat_${i}`] = {
      color: [0.2 + (i % 5) * 0.15, 0.5, 0.9, 1],
      shader: i % 2 === 0 ? 'OpaqueLight' : 'Standard',
    };
  }
  const environment = Array.from({ length: chromaCount }, (_, i) => ({
    geometry: { type: i % 3 === 0 ? 'Quad' : 'Cube', material: `mat_${i % materialCount}` },
    position: [i * 0.1, 2, 15 + i * 0.05],
    rotation: [0, 0, i % 90],
    scale: [1, 1, 1],
    ...(i % 4 === 0 ? { components: { ILightWithId: { type: i % 5 } } } : {}),
  }));

  const diff =
    version === '3'
      ? {
          version: '3.3.0',
          bpmEvents: [{ b: 4, m: 160 }],
          colorNotes: [
            { b: 2, x: 0, y: 1, c: 0, d: 2 },
            { b: 3, x: 3, y: 2, c: 1, d: 5 },
          ],
          bombNotes: [{ b: 2.5, x: 1, y: 0 }],
          sliders: [{ c: 0, b: 2, x: 0, y: 1, d: 2, mu: 1, tb: 4, tx: 3, ty: 2, tc: 7, tmu: 1 }],
          burstSliders: [{ c: 1, b: 5, x: 2, y: 1, d: 4, tb: 5.5, tx: 0, ty: 0, sc: 4, s: 1 }],
          obstacles: [{ b: 6, x: 0, y: 0, d: 2, w: 1, h: 3 }],
          basicBeatmapEvents: [{ b: 1, et: 0, i: 1, f: 0.8, customData: { color: [0, 1, 0.5] } }],
          colorBoostBeatmapEvents: [{ b: 2, o: true }],
          customData: { materials, environment },
        }
      : {
          _version: '2.2.0',
          _notes: [
            { _time: 2, _lineIndex: 0, _lineLayer: 1, _type: 0, _cutDirection: 2 },
            { _time: 2.5, _lineIndex: 2, _lineLayer: 0, _type: 3, _cutDirection: 0 },
          ],
          _obstacles: [
            { _time: 4, _lineIndex: 0, _type: 0, _duration: 2, _width: 1 },
            { _time: 6, _lineIndex: 1, _type: 1, _duration: 1, _width: 2 },
          ],
          _events: [{ _time: 1, _type: 1, _value: 5, _customData: { _color: [1, 0, 0.5] } }],
          _customData: {
            _BPMChanges: [{ _time: 8, _BPM: 150 }],
            _materials: { neon: { _color: [1, 0.2, 0.6, 1], _shader: 'OpaqueLight' } },
            _environment: [
              {
                _geometry: { _type: 'Cube', _material: 'neon' },
                _position: [0, 3, 20],
                _scale: [4, 0.5, 0.5],
              },
            ],
          },
        };

  const entries: Record<string, Uint8Array> = {
    [`${dir}Info.dat`]: strToU8(bom + JSON.stringify(info)),
    [`${dir}${diffFilename}`]: strToU8(bom + JSON.stringify(diff)),
    [`${dir}song.egg`]: new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0, 2, 0, 0]),
  };
  if (opts.includeCover) {
    entries[`${dir}cover.jpg`] = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1]);
  }
  return zipSync(entries);
}

test('pack-cache persists to IndexedDB, promotes hits, evicts LRU by count & byte budget, and degrades safely', async () => {
  assert.equal(normalizePackHash(HASH_A.toUpperCase()), HASH_A);
  assert.equal(normalizePackHash('OST_100Bills'), null);
  assert.equal(normalizePackHash('not-a-hex-' + 'g'.repeat(30)), null);

  let clock = 1000;
  const fakeIdb = makeFakeIndexedDB();
  const cache = createPackCache({
    indexedDB: fakeIdb as unknown as IDBFactory,
    now: () => ++clock,
    maxPersistedEntries: 2,
    maxPersistedBytes: 25,
    maxMemoryEntries: 2,
  });

  const bytesA = new Uint8Array(10).fill(1);
  const bytesB = new Uint8Array(10).fill(2);
  const bytesC = new Uint8Array(10).fill(3);

  assert.equal(await cache.get(HASH_A), null);
  await cache.put(HASH_A, bytesA);
  await cache.put(HASH_B, bytesB);

  // Clear memory LRU so A must be read back from IndexedDB and have its lastUsedAt refreshed.
  cache.clearMemory();
  const restoredA = await cache.get(HASH_A);
  assert.deepEqual(restoredA, bytesA);

  // Inserting C exceeds both maxPersistedEntries (2) and maxPersistedBytes (25):
  // B is older than A (because A was just touched), so B is evicted and A + C remain.
  await cache.put(HASH_C, bytesC);
  cache.clearMemory();
  assert.deepEqual(await cache.get(HASH_A), bytesA);
  assert.equal(await cache.get(HASH_B), null);
  assert.deepEqual(await cache.get(HASH_C), bytesC);

  // Memory AudioBuffer cache follows memory LRU bounds (max 2).
  const bufA = { duration: 100 };
  const bufC = { duration: 120 };
  cache.setAudioBuffer(HASH_A, bufA);
  cache.setAudioBuffer(HASH_C, bufC);
  assert.equal(cache.getAudioBuffer(HASH_A), bufA);
  assert.equal(cache.getAudioBuffer(HASH_C), bufC);

  // Byte-budget eviction: adding a 20-byte entry when limit is 25 evicts older entries.
  const bigBytes = new Uint8Array(20).fill(9);
  await cache.put(HASH_B, bigBytes);
  cache.clearMemory();
  assert.deepEqual(await cache.get(HASH_B), bigBytes);
  const remaining = (await Promise.all([cache.get(HASH_A), cache.get(HASH_C)])).filter(Boolean);
  assert.equal(remaining.length, 0);

  // Graceful degradation when IndexedDB is unavailable or throws SecurityError.
  const noIdbCache = createPackCache({ indexedDB: null });
  await noIdbCache.put(HASH_A, bytesA);
  assert.deepEqual(await noIdbCache.get(HASH_A), bytesA);
  assert.equal(noIdbCache.getStats().persistedAvailable, false);

  const throwingCache = createPackCache({
    indexedDB: {
      open() {
        throw new Error('SecurityError: blocked in private mode');
      },
    } as unknown as IDBFactory,
  });
  await throwingCache.put(HASH_A, bytesA);
  assert.deepEqual(await throwingCache.get(HASH_A), bytesA);
  assert.equal(throwingCache.getStats().persistedAvailable, false);
});

test('pack-loader validates URLs, reuses cache across rotating packUrl, blocks zip bombs, and parses v2/v3 + Chroma + leftHanded', async () => {
  assert.equal(isValidPackUrl('/api/beatsaber/packs/0123456789abcdef0123456789abcdef'), true);
  assert.equal(isValidPackUrl('https://evil.example/api/beatsaber/packs/abc'), false);
  assert.equal(isValidPackUrl('//evil.example/api/beatsaber/packs/abc'), false);
  assert.equal(isValidPackUrl('/api/beatsaber/packs/../secret'), false);
  assert.equal(isValidPackUrl('/api/other/abc'), false);

  // 795 Chroma objects + 20 materials (Neon Rooftop scale) + BOM + nested folder.
  const v3Zip = buildSamplePackZip({
    version: '3',
    bom: true,
    prefixDir: 'NeonRooftop/',
    chromaCount: 795,
    materialCount: 20,
    includeCover: true,
  });
  const cache = createPackCache({ indexedDB: null });
  let fetchCalls = 0;
  const fetchFn = async (url: string) => {
    fetchCalls++;
    assert.equal(url, '/api/beatsaber/packs/shortlivedtoken1');
    return new Response(v3Zip, { status: 200 });
  };

  // First load downloads and caches by lowercase hash.
  const first = await loadMapPack({
    hash: HASH_A.toUpperCase(),
    packUrl: '/api/beatsaber/packs/shortlivedtoken1',
    difficulty: 'ExpertPlus',
    mode: 'Standard',
    leftHanded: false,
    cache,
    fetchFn,
  });
  assert.ok(first);
  assert.equal(fetchCalls, 1);
  assert.equal(first.fromCache, false);
  assert.equal(first.hash, HASH_A);
  assert.equal(first.environmentName, 'BillieEnvironment');
  near(first.songTimeOffset, 0.125);
  assert.equal(first.bpm, 140);
  assert.equal(first.njs, 19);
  assert.equal(first.chromaPatch?.environment?.length, 795);
  assert.equal(Object.keys(first.chromaPatch?.materials ?? {}).length, 20);
  assert.equal((first.mapColorScheme as Record<string, { r: number }> | null)?.envLeft?.r, 0.9);
  assert.equal(first.audioBytes?.byteLength, 8);
  assert.equal(first.coverBytes?.byteLength, 12);

  // Stage renders all 795 Chroma objects cleanly.
  const fog = new BloomFogPipeline({
    getRenderTarget: () => null,
    getClearAlpha: () => 1,
    getClearColor() {},
    setClearColor() {},
    setRenderTarget() {},
    clear() {},
    render() {},
  });
  const stage = new BeatSaberStage(new Scene(), fog, createSharedLightUniforms(), {});
  stage.build(first.environmentName!, first.chromaPatch!.environment, first.chromaPatch!.materials);
  assert.equal(stage.hasCustomChroma, true);
  assert.equal(stage.stageMeshCount, 795);
  stage.clear();
  fog.dispose();

  // Second load with a DIFFERENT short-lived packUrl hits cache with ZERO network calls!
  const second = await loadMapPack({
    hash: HASH_A,
    packUrl: '/api/beatsaber/packs/shortlivedtoken2',
    difficulty: 'ExpertPlus',
    mode: 'Standard',
    leftHanded: true,
    cache,
    fetchFn: async () => {
      throw new Error('Network should not be called on cache hit');
    },
  });
  assert.ok(second);
  assert.equal(second.fromCache, true);
  assert.equal(fetchCalls, 1);

  // Verify Beat Saber leftHanded mirroring on v3 chart (notes, bombs, sliders, chains, obstacles).
  assert.deepEqual(second.chart?.colorNotes[0], { b: 2, x: 3, y: 1, c: 1, d: 3 });
  assert.deepEqual(second.chart?.colorNotes[1], { b: 3, x: 0, y: 2, c: 0, d: 4 });
  assert.deepEqual(second.chart?.bombNotes[0], { b: 2.5, x: 2, y: 0 });
  assert.deepEqual(second.chart?.sliders[0], {
    c: 1,
    b: 2,
    x: 3,
    y: 1,
    d: 3,
    mu: 1,
    tb: 4,
    tx: 0,
    ty: 2,
    tc: 6,
    tmu: 1,
  });
  assert.deepEqual(second.chart?.burstSliders[0], {
    c: 0,
    b: 5,
    x: 1,
    y: 1,
    d: 5,
    tb: 5.5,
    tx: 3,
    ty: 0,
    sc: 4,
    s: 1,
  });
  assert.deepEqual(second.chart?.obstacles[0], { b: 6, x: 3, y: 0, d: 2, w: 1, h: 3 });
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 7, 8].map(mirrorCutDirection), [0, 1, 3, 2, 5, 4, 7, 6, 8]);

  // Reject external packUrl on cache miss without touching fetch.
  const rejected = await loadMapPack({
    hash: HASH_B,
    packUrl: 'https://cdn.beatsaver.com/map.zip',
    cache,
    fetchFn: async () => {
      throw new Error('Must not fetch external packUrl');
    },
  });
  assert.equal(rejected, null);

  // Beat Saber v2 parsing + leftHanded mirroring + v2 Chroma normalization.
  const v2Zip = buildSamplePackZip({ version: '2', bom: true });
  const parsedV2 = parseMapPackBytes(v2Zip, { difficulty: 'Hard', mode: 'Standard', leftHanded: true });
  assert.deepEqual(parsedV2.chart?.colorNotes, [{ b: 2, x: 3, y: 1, c: 1, d: 3 }]);
  assert.deepEqual(parsedV2.chart?.bombNotes, [{ b: 2.5, x: 1, y: 0 }]);
  assert.deepEqual(parsedV2.chart?.obstacles, [
    { b: 4, x: 3, y: 0, d: 2, w: 1, h: 4 },
    { b: 6, x: 1, y: 2, d: 1, w: 2, h: 2 },
  ]);
  assert.deepEqual(parsedV2.chart?.bpmEvents, [{ b: 8, m: 150 }]);
  assert.equal(parsedV2.chromaPatch?.environment?.length, 1);
  assert.equal((parsedV2.chromaPatch?.materials as Record<string, { shader?: string }>)?.neon?.shader, 'OpaqueLight');

  // Zip bomb / size boundary checks reject oversized entries & entry count.
  assert.throws(
    () => parseMapPackBytes(v3Zip, { maxTotalUncompressedBytes: 64 }),
    /maximum uncompressed size/,
  );
  assert.throws(
    () => parseMapPackBytes(v3Zip, { maxZipEntries: 1 }),
    /maximum file count/,
  );

  // pickDifficultyFile handles Expert+ alias and fallback.
  assert.equal(
    pickDifficultyFile(
      { _difficultyBeatmapSets: [{ _beatmapCharacteristicName: 'Standard', _difficultyBeatmaps: [{ _difficulty: 'ExpertPlus' }] }] },
      'Expert+',
      'Standard',
    )?._difficulty,
    'ExpertPlus',
  );
  assert.deepEqual(parseDifficultyDat(null), { chart: null, chromaPatch: null });
});

test('LiveAudioEngine skips Ogg WASM on native decode, uses & frees OggVorbisDecoder on Safari fallback, and anchors SFX to hardware clock', async () => {
  let ctxTime = 10;
  let oggImportCalls = 0;
  let decoderFreed = 0;
  const startedSources: Array<{ when: number; offset?: number; duration?: number }> = [];

  function createMockCtx(nativeSucceeds: boolean) {
    return {
      state: 'running',
      sampleRate: 44100,
      get currentTime() {
        return ctxTime;
      },
      async decodeAudioData() {
        if (!nativeSucceeds) throw new Error('EncodingError: Ogg Vorbis unsupported');
        return { duration: 120, numberOfChannels: 2, sampleRate: 44100 };
      },
      createBuffer(channels: number, length: number, sampleRate: number) {
        const data = Array.from({ length: channels }, () => new Float32Array(length));
        return {
          numberOfChannels: channels,
          length,
          sampleRate,
          duration: length / sampleRate,
          getChannelData: (ch: number) => data[ch],
        };
      },
      createBufferSource: () => ({
        buffer: null,
        playbackRate: { value: 1 },
        onended: null,
        connect() {},
        start(when: number, offset?: number, duration?: number) {
          startedSources.push({ when, offset, duration });
        },
        stop() {},
      }),
      createGain: () => ({
        gain: {
          value: 0,
          cancelScheduledValues() {},
          setValueAtTime() {},
          linearRampToValueAtTime() {},
          exponentialRampToValueAtTime() {},
          setTargetAtTime() {},
        },
        connect() {},
      }),
      close() {},
    };
  }

  // 1. Chrome/Firefox native path: decodeAudioData succeeds -> Ogg WASM import NEVER invoked.
  const nativeAudio = new LiveAudioEngine('/beatsaber/sounds', {
    loadOggDecoder: async () => {
      oggImportCalls++;
      throw new Error('Should not import Ogg WASM on native path');
    },
  });
  const nativeMock = nativeAudio as unknown as { ctx: unknown; musicGain: unknown; hitBus: unknown; _sfxBuffers: Record<string, unknown> };
  const nativeCtx = createMockCtx(true);
  nativeMock.ctx = nativeCtx;
  nativeMock.musicGain = nativeCtx.createGain();
  nativeMock.hitBus = nativeCtx.createGain();
  nativeMock._sfxBuffers = { saber: {}, tick: {}, bad: {} };

  const nativeBuf = await nativeAudio.decodeMusic(new Uint8Array([0x4f, 0x67, 0x67, 0x53, 1, 2]));
  assert.ok(nativeBuf);
  assert.equal(oggImportCalls, 0);

  // 2. Safari/WebKit fallback: native fails -> dynamic import -> decodeFile -> AudioBuffer -> free().
  const safariAudio = new LiveAudioEngine('/beatsaber/sounds', {
    loadOggDecoder: async () => {
      oggImportCalls++;
      return {
        OggVorbisDecoder: class {
          ready = Promise.resolve();
          async decodeFile() {
            return {
              channelData: [new Float32Array([0.25, -0.5, 0.75, 0]), new Float32Array([-0.25, 0.5, -0.75, 0])],
              samplesDecoded: 4,
              sampleRate: 48000,
              errors: [],
            };
          }
          free() {
            decoderFreed++;
          }
        },
      };
    },
  });
  const safariMock = safariAudio as unknown as { ctx: unknown; musicGain: unknown; hitBus: unknown; _sfxBuffers: Record<string, unknown> };
  const safariCtx = createMockCtx(false);
  safariMock.ctx = safariCtx;
  safariMock.musicGain = safariCtx.createGain();
  safariMock.hitBus = safariCtx.createGain();
  safariMock._sfxBuffers = { saber: {}, tick: {}, bad: {} };

  const decoded = await safariAudio.decodeMusic(new Uint8Array([0x4f, 0x67, 0x67, 0x53, 9, 9]));
  assert.ok(decoded);
  assert.equal(oggImportCalls, 1);
  assert.equal(decoderFreed, 1);
  assert.equal(decoded.numberOfChannels, 2);
  assert.equal(decoded.sampleRate, 48000);
  near(decoded.getChannelData(0)[2], 0.75);
  near(decoded.getChannelData(1)[1], 0.5);

  // 3. Even when Ogg decodeFile throws, decoder.free() MUST still run.
  let freedOnError = 0;
  const errAudio = new LiveAudioEngine('/beatsaber/sounds', {
    loadOggDecoder: async () => ({
      OggVorbisDecoder: class {
        ready = Promise.resolve();
        async decodeFile() {
          throw new Error('Corrupt vorbis stream');
        }
        free() {
          freedOnError++;
        }
      },
    }),
  });
  (errAudio as unknown as { ctx: unknown }).ctx = createMockCtx(false);
  await assert.rejects(() => errAudio.decodeMusic(new Uint8Array([1, 2, 3, 4])), /Corrupt vorbis/);
  assert.equal(freedOnError, 1);

  // 4. Hardware-clock music playback + SFX anchoring.
  startedSources.length = 0;
  nativeAudio.musicBuffer = nativeBuf;
  assert.equal(nativeAudio.startAt(5.0), true);
  assert.equal(nativeAudio.playing, true);
  assert.equal(nativeAudio.startCount, 1);
  near(nativeAudio.startCtxTime, 10.018, 1e-6);
  near(nativeAudio.startOffsetSec, 5.018, 1e-6);

  ctxTime = 10.118;
  near(nativeAudio.getSongTime(), 5.118, 1e-6);

  // With music playing and songTimeOffset = 0.1, note at t=5.04 fires at audio clock 5.14 -> ctxTime 10.14.
  nativeAudio.setHitMode('saber');
  startedSources.length = 0;
  nativeAudio.scheduleHits(5.02, [{ id: 77, t: 5.04, et: 0, x: 2, spd: 20 }], 0.1);
  assert.equal(startedSources.length, 1);
  near(startedSources[0].when, 10.14, 1e-6);

  nativeAudio.stop(0.02);
  assert.equal(nativeAudio.playing, false);
  nativeAudio.dispose();
  safariAudio.dispose();
  errAudio.dispose();
});

test('LiveStreamState handles pack_ready, applyPackChartData, zero-rewind audio lock-phase, and buffer wait recovery', () => {
  let wallMs = 1000;
  const packReadyEvents: unknown[] = [];
  const stream = new LiveStreamState({
    now: () => wallMs,
    callbacks: {
      onPackReady: (session: unknown, data: unknown) => packReadyEvents.push({ session, data }),
    },
  });

  // Session starts with Quest chart colorNotes + saber colors, but NO packUrl yet.
  stream.handleJsonMessage(
    JSON.stringify({
      type: 'session_start',
      data: {
        session: {
          version: 2,
          sessionId: 'sess-live',
          chunkDurationMs: 50,
          transport: 'ws',
          startedAtMs: 1_700_000_000_000,
          player: { name: 'lyjw', height: 1.75, leftHanded: false },
          song: {
            hash: HASH_A,
            songName: 'Neon Rooftop',
            mapper: 'Mapper',
            difficulty: 'ExpertPlus',
            mode: 'Standard',
            bpm: 140,
            njs: 19,
            jumpDistance: 18,
            durationSec: 180,
          },
          environment: {
            environmentName: 'DefaultEnvironment',
            colorScheme: { saberLeft: { r: 0.99, g: 0.01, b: 0.01 } },
            chart: {
              colorNotes: [{ b: 4, x: 1, y: 0, c: 0, d: 1 }],
            },
          },
        },
      },
    }),
  );

  // Mismatched sessionId pack_ready is ignored.
  stream.handleJsonMessage(
    JSON.stringify({
      type: 'pack_ready',
      data: { sessionId: 'other-sess', hash: HASH_A, packUrl: '/api/beatsaber/packs/wrong', serverNowMs: 1005 },
    }),
  );
  assert.equal(packReadyEvents.length, 0);
  assert.equal(stream.session?.song?.packUrl, undefined);

  // Matching pack_ready updates session.song.packUrl and invokes onPackReady.
  stream.handleJsonMessage(
    JSON.stringify({
      type: 'pack_ready',
      data: { sessionId: 'sess-live', hash: HASH_A, packUrl: '/api/beatsaber/packs/abcdef01', serverNowMs: 1010 },
    }),
  );
  assert.equal(packReadyEvents.length, 1);
  assert.equal(stream.session?.song?.packUrl, '/api/beatsaber/packs/abcdef01');

  // Record a live judged note before pack finishes hydrating.
  stream.handleJsonMessage(
    JSON.stringify({
      type: 'notes',
      data: {
        payload: {
          sessionId: 'sess-live',
          seq: 1,
          sentAtMs: 1020,
          notes: [{ id: 10, t: 1.7, st: 1.714, et: 0, x: 1, y: 0, c: 0, d: 1, sc: 114, pre: 70, post: 30, acc: 14, spd: 20, td: 0, br: '', cp: null, finalized: true }],
        },
      },
    }),
  );

  // Apply hydrated pack: preserves Quest's judged note, Quest's chart.colorNotes, and Quest's saberLeft override,
  // while hot-upgrading Chroma environment, lighting events, map env colors, and songTimeOffset!
  const parsedPack = parseMapPackBytes(buildSamplePackZip({ version: '3', chromaCount: 12, materialCount: 3 }), {
    difficulty: 'ExpertPlus',
    mode: 'Standard',
    leftHanded: false,
  });
  stream.applyPackChartData({ ...parsedPack, sessionId: 'sess-live' });

  assert.equal(stream.notesById.get(10)?.sc, 114);
  assert.equal(stream.session.environment.chart.colorNotes.length, 1);
  assert.equal(stream.session.environment.colorScheme.saberLeft.r, 0.99);
  assert.equal(stream.session.environment.colorScheme.envLeft.r, 0.9);
  assert.equal(stream.session.environment.chromaPatch.environment.length, 12);
  assert.equal(stream.chartData.events.length, 2);
  near(stream.songTimeOffset, 0.125);

  // Seed pose frames 10.0s .. 11.0s so playhead starts at 10.65s (0.35s default lag).
  const frames: number[] = [];
  for (let t = 10.0; t <= 11.001; t += 0.05) {
    frames.push(t, 90, 0, 1.5, 0, 0, 0, 0, 1, -0.3, 1, 0.2, 0, 0, 0, 1, 0.3, 1, 0.2, 0, 0, 0, 1);
  }
  stream._appendRawFrames(frames, Math.floor(frames.length / 23));
  stream._maybeStartPlayhead();
  assert.equal(stream.hasPlayhead, true);
  near(stream.playhead, 10.65, 0.01);

  // Mock audio engine to test lock-phase clock sync.
  let audioSongTime = 0;
  const mockEngine = {
    playing: false,
    starts: [] as number[],
    stops: 0,
    startAt(offset: number) {
      this.starts.push(offset);
      this.playing = true;
      audioSongTime = offset;
      return true;
    },
    stop() {
      this.playing = false;
      this.stops++;
    },
    getSongTime() {
      return audioSongTime;
    },
  };

  stream.audioReady = true;

  // Tick 1: starts audio ONCE at next + songTimeOffset (10.65 + 0.016 + 0.125 = 10.791).
  wallMs += 16;
  const r1 = stream.advancePlayhead(wallMs, { enabled: true, engine: mockEngine });
  assert.equal(mockEngine.starts.length, 1);
  near(mockEngine.starts[0], 10.65 + 0.016 + 0.125, 1e-4);
  assert.equal(r1.jumped, false);

  // Tick 2: audio slightly behind next -> visual playhead NEVER rewinds (strictly monotonic!).
  const prevPlayhead = stream.playhead;
  audioSongTime -= 0.08;
  wallMs += 16;
  stream.advancePlayhead(wallMs, { enabled: true, engine: mockEngine });
  assert.ok(stream.playhead >= prevPlayhead, `playhead rewound: ${stream.playhead} < ${prevPlayhead}`);

  // Tick 3: audio reaches maxSafeT (11.0 - 0.04 = 10.96) -> enters audioWaitingForBuffer and stops audio.
  audioSongTime = 11.0 + stream.songTimeOffset;
  wallMs += 16;
  stream.advancePlayhead(wallMs, { enabled: true, engine: mockEngine });
  assert.equal(stream.audioWaitingForBuffer, true);
  assert.equal(mockEngine.playing, false);
  assert.equal(mockEngine.stops, 1);

  // While waiting for buffer, playhead holds still.
  wallMs += 16;
  assert.equal(stream.advancePlayhead(wallMs, { enabled: true, engine: mockEngine }).still, true);

  // New frames refill buffer past resume margin -> audioWaitingForBuffer clears and audio resumes smoothly!
  const refill: number[] = [];
  for (let t = 11.05; t <= 11.651; t += 0.05) {
    refill.push(t, 90, 0, 1.5, 0, 0, 0, 0, 1, -0.3, 1, 0.2, 0, 0, 0, 1, 0.3, 1, 0.2, 0, 0, 0, 1);
  }
  stream._appendRawFrames(refill, Math.floor(refill.length / 23));
  assert.equal(stream.audioWaitingForBuffer, false);
  wallMs += 16;
  stream.advancePlayhead(wallMs, { enabled: true, engine: mockEngine });
  assert.equal(mockEngine.playing, true);
  assert.equal(mockEngine.starts.length, 2);

  stream.dispose();
});

test('renderer.applySessionPack rebuilds stage & colors without clearing dynamic entities, and packController guards races & keeps music preference', async () => {
  // 1. Verify BeatSaberRenderer.applySessionPack does NOT call clearDynamicEntities.
  let clearedDynamic = 0;
  let appliedScheme: unknown = null;
  let builtStageArgs: unknown[] | null = null;
  let redraws = 0;
  const fakeRenderer = {
    disposed: false,
    clearDynamicEntities() {
      clearedDynamic++;
    },
    applyColorScheme(cs: unknown) {
      appliedScheme = cs;
    },
    stage: {
      build(...args: unknown[]) {
        builtStageArgs = args;
      },
    },
    requestRedraw() {
      redraws++;
    },
  };
  BeatSaberRenderer.prototype.applySessionPack.call(
    fakeRenderer,
    {
      environment: {
        environmentName: 'DefaultEnvironment',
        colorScheme: { saberLeft: { r: 1, g: 0, b: 0 } },
      },
    },
    {
      environmentName: 'BillieEnvironment',
      mapColorScheme: { saberLeft: { r: 0.2, g: 0.2, b: 0.2 }, envRight: { r: 0, g: 0.8, b: 1 } },
      chromaPatch: {
        environment: [{ geometry: { type: 'Cube', material: 'm1' } }],
        materials: { m1: { color: [1, 1, 1, 1], shader: 'OpaqueLight' } },
      },
    },
  );
  assert.equal(clearedDynamic, 0);
  assert.equal(redraws, 1);
  assert.deepEqual(appliedScheme, {
    saberLeft: { r: 1, g: 0, b: 0 },
    envRight: { r: 0, g: 0.8, b: 1 },
  });
  assert.equal(builtStageArgs?.[0], 'BillieEnvironment');
  assert.equal((builtStageArgs?.[1] as unknown[]).length, 1);

  // 2. Verify packController race protection across rapid song switches + persistent musicEnabled + OST tooltip.
  const stream = new LiveStreamState();
  const stageUpgrades: string[] = [];
  const appliedPacks: string[] = [];
  const button = {
    textContent: 'Music: Off',
    title: '',
    attrs: new Map<string, string>(),
    classes: new Set<string>(),
    classList: {
      add(c: string) {
        button.classes.add(c);
      },
      remove(c: string) {
        button.classes.delete(c);
      },
    },
    setAttribute(k: string, v: string) {
      button.attrs.set(k, v);
    },
    removeAttribute(k: string) {
      button.attrs.delete(k);
    },
    addEventListener() {},
    removeEventListener() {},
  };

  let resolveFirstPack!: (val: unknown) => void;
  const firstPackPromise = new Promise((r) => {
    resolveFirstPack = r;
  });

  const audioMock = {
    musicBuffer: null as unknown,
    stopped: 0,
    unlocked: 0,
    stop() {
      this.stopped++;
    },
    async unlock() {
      this.unlocked++;
    },
    async decodeMusic(bytes: Uint8Array) {
      return { duration: bytes.byteLength };
    },
  };

  const controller = createPackController({
    stream: Object.assign(stream, {
      applyPackChartData(pack: { sessionId: string }) {
        appliedPacks.push(pack.sessionId);
        return stream.chartData;
      },
    }),
    audioEngine: audioMock,
    sceneRenderer: {
      applySessionPack(sess: { sessionId: string }) {
        stageUpgrades.push(sess.sessionId);
      },
    },
    hud: { coverBytes() {} },
    button,
    cache: createPackCache({ indexedDB: null }),
    loadPack: (async (params?: { hash?: string }) => {
      const hash = params?.hash ?? '';
      if (hash === HASH_A) return firstPackPromise;
      return {
        hash,
        fromCache: false,
        songTimeOffset: 0,
        bpm: 120,
        njs: 18,
        audioBytes: new Uint8Array([1, 2, 3, 4]),
        coverBytes: null,
        environmentName: 'DefaultEnvironment',
        mapColorScheme: null,
        chromaPatch: null,
        chart: null,
      };
    }) as never,
  });

  // Default musicEnabled is false (no autoplay).
  assert.equal(controller.musicEnabled, false);
  assert.equal(button.textContent, 'Music: Off');

  // Enable Music: preference must survive song switches.
  await controller.toggleMusic();
  assert.equal(controller.musicEnabled, true);
  assert.equal(audioMock.unlocked, 1);

  // Start song A (slow pack load), then immediately switch to song B before A resolves.
  const sessA = { sessionId: 'sess-A', song: { hash: HASH_A, packUrl: '/api/beatsaber/packs/aaa' }, environment: {} };
  const sessB = { sessionId: 'sess-B', song: { hash: HASH_B, packUrl: '/api/beatsaber/packs/bbb' }, environment: {} };
  stream.session = sessA;
  const pA = controller.resetSession(sessA);

  stream.session = sessB;
  await controller.resetSession(sessB);

  // Now resolve stale song A pack: MUST be completely discarded!
  resolveFirstPack({
    hash: HASH_A,
    fromCache: false,
    songTimeOffset: 99,
    audioBytes: new Uint8Array(999),
    environmentName: 'StaleEnv',
    chromaPatch: null,
    chart: null,
  });
  await pA;

  assert.deepEqual(appliedPacks, ['sess-B']);
  assert.deepEqual(stageUpgrades, ['sess-B']);
  assert.equal((audioMock.musicBuffer as { duration: number })?.duration, 4);
  assert.equal(button.textContent, 'Music: On');
  assert.equal(controller.musicEnabled, true);

  // Switching to an OST song (non-hex hash) shows clear unavailable title without throwing and keeps preference.
  const sessOst = { sessionId: 'sess-OST', song: { hash: '100Bills' }, environment: {} };
  stream.session = sessOst;
  await controller.resetSession(sessOst);
  assert.equal(controller.musicEnabled, true);
  assert.equal(button.title, 'No track audio available');
  assert.equal(button.attrs.get('data-unavailable'), 'true');

  controller.dispose();
  stream.dispose();
});

test('advanceStreamPlayhead catches up to live edge after audio stall and reconnect gap', () => {
  let wallMs = 1000;
  const stream = new LiveStreamState({ now: () => wallMs, epoch: () => wallMs });
  stream.resetSession({
    version: 2,
    sessionId: 'stall-catchup',
    chunkDurationMs: 50,
    startedAtMs: 1000,
    player: { name: 'lyjw', height: 1.7, leftHanded: false },
    song: { hash: HASH_A, songName: 'Test', mapper: 'M', difficulty: 'Expert', mode: 'Standard', bpm: 120, njs: 18, jumpDistance: 18, durationSec: 120 },
    environment: { environmentName: 'DefaultEnvironment' },
  });
  stream.status = 'live';
  stream.audioReady = true;
  stream.hasPlayhead = true;
  stream.frames = [10, 90, ...new Array(21).fill(0), 20, 90, ...new Array(21).fill(0)];
  stream.frameCount = 2;
  stream.playhead = 10.0;
  stream.latestSongTime = 20.0;
  stream.liveEdgeSongTime = 20.0;
  stream.liveEdgeWallMs = wallMs;

  const starts: number[] = [];
  let audioSongTime = 10.0;
  const engine = {
    playing: false,
    startAt(sec: number) {
      this.playing = true;
      audioSongTime = sec;
      starts.push(sec);
      return true;
    },
    stop() {
      this.playing = false;
    },
    getSongTime() {
      return audioSongTime;
    },
  };

  wallMs += 16;
  const step = stream.advancePlayhead(wallMs, { enabled: true, engine });
  assert.equal(step.jumped, true);
  assert.ok(stream.playhead >= 19.0, `expected catchup near live edge, got ${stream.playhead}`);
  assert.equal(starts.length, 1);
  assert.ok(starts[0] >= 19.0);
  stream.dispose();
});

test('parseMapPackBytes extracts audio and bpm from Beat Saber v4 Info.dat', () => {
  const infoV4 = {
    version: '4.0.0',
    song: { title: 'V4 Track', author: 'Artist' },
    audio: { songFilename: 'track.ogg', bpm: 145 },
    coverImageFilename: 'cover.jpg',
    difficultyBeatmaps: [],
  };
  const zip = zipSync({
    'Info.dat': strToU8(JSON.stringify(infoV4)),
    'track.ogg': new Uint8Array([0x4f, 0x67, 0x67, 0x53, 1, 2, 3]),
  });
  const parsed = parseMapPackBytes(zip);
  assert.equal(parsed.bpm, 145);
  assert.ok(parsed.audioBytes && parsed.audioBytes.byteLength === 7);
});
