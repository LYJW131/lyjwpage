import assert from "node:assert/strict";
import test from "node:test";

import {
  buildResolveRequest,
  buildSegmentStarts,
  findSegmentIndex,
  HiroPlayerEngine,
  isTimeBuffered,
  mseMimeTypeForStream,
  requiredKeyUriForSegment,
} from "./hiro-player-engine.ts";
import { buildPlayerKeyUrl, HiroKeyClient } from "./hiro-player-key.ts";
import {
  formatAudioQuality,
  STREAM_QUALITY_DEFAULT,
  STREAM_QUALITY_PRIORITY,
} from "./hiro-player-quality.ts";
import {
  clearSeededPrefetchKey,
  PLAYBACK_STATE,
  seedPrefetchKey,
} from "./web-player.ts";

function withMockAudioDom<T>(fn: (stats: { playCalls: number }) => Promise<T>): Promise<T> {
  const originalDocument = globalThis.document;
  const stats = { playCalls: 0 };
  const fakeAudio = {
    preload: "",
    loop: false,
    volume: 1,
    currentTime: 0,
    duration: Number.NaN,
    ended: false,
    paused: true,
    buffered: { length: 0, start: () => 0, end: () => 0 },
    error: null,
    src: "",
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    pause: () => undefined,
    removeAttribute: () => undefined,
    load: () => undefined,
    play: async () => {
      stats.playCalls += 1;
      if (!fakeAudio.src) {
        throw new DOMException("No supported source", "NotSupportedError");
      }
    },
  };
  (globalThis as unknown as { document: unknown }).document = {
    createElement: () => fakeAudio,
  };
  return fn(stats).finally(() => {
    (globalThis as unknown as { document: unknown }).document = originalDocument;
  });
}

test("buildSegmentStarts 与 findSegmentIndex 准确映射播放位置到分片索引", () => {
  const segs = [{ duration: 4 }, { duration: 4.5 }, { duration: 3.5 }];
  const starts = buildSegmentStarts(segs);
  assert.deepEqual(starts, [0, 4, 8.5]);
  assert.equal(findSegmentIndex(segs, starts, -1), 0);
  assert.equal(findSegmentIndex(segs, starts, 0), 0);
  assert.equal(findSegmentIndex(segs, starts, 3.99), 0);
  assert.equal(findSegmentIndex(segs, starts, 4.0), 1);
  assert.equal(findSegmentIndex(segs, starts, 8.49), 1);
  assert.equal(findSegmentIndex(segs, starts, 8.5), 2);
  assert.equal(findSegmentIndex(segs, starts, 99), 2);
  assert.equal(findSegmentIndex([], [], 0), -1);
});

test("isTimeBuffered 判断时间点是否落在已缓冲区间内", () => {
  const ranges = {
    length: 2,
    start: (i: number) => (i === 0 ? 0 : 30),
    end: (i: number) => (i === 0 ? 12 : 45),
  };
  assert.equal(isTimeBuffered(ranges, 5), true);
  assert.equal(isTimeBuffered(ranges, 12.1), true);
  assert.equal(isTimeBuffered(ranges, 20), false);
  assert.equal(isTimeBuffered(ranges, 35), true);
  assert.equal(isTimeBuffered(null, 5), false);
});

test("mseMimeTypeForStream 根据流编码返回对应的 MP4 MIME", () => {
  assert.equal(
    mseMimeTypeForStream({ codec: "aac", variant: { codecs: "mp4a.40.2" } as never }),
    'audio/mp4; codecs="mp4a.40.2"',
  );
  assert.equal(
    mseMimeTypeForStream({ codec: "he", variant: undefined }),
    'audio/mp4; codecs="mp4a.40.5"',
  );
});

test("音质策略统一优先 AAC 256 并回退 HE-AAC，formatAudioQuality 按实际流输出标注", () => {
  assert.equal(STREAM_QUALITY_DEFAULT, "high");
  assert.deepEqual([...STREAM_QUALITY_PRIORITY], ["high", "efficient"]);

  const aac256 = formatAudioQuality({
    codec: "aac",
    sampleRate: 44_100,
    bitDepth: 16,
    bitRate: 277_123,
    variant: { audio: "audio-stereo-256" } as never,
  });
  assert.equal(aac256.tier, "aac");
  assert.equal(aac256.label, "AAC · 256 kbps");

  const heAac = formatAudioQuality({
    codec: "he",
    sampleRate: 44_100,
    bitDepth: 16,
    bitRate: 68_000,
    variant: { audio: "audio-HE-stereo-64" } as never,
  });
  assert.equal(heAac.tier, "he-aac");
  assert.equal(heAac.label, "HE-AAC · 64 kbps");
});

test("requiredKeyUriForSegment 优先返回当前分片自己的密钥 URI（首片用共用 PREFETCH_KEY 即可起播）", () => {
  const keys = ["skd://itunes.apple.com/P000000000/s1/e1", "skd://itunes.apple.com/p123/c6"];
  assert.equal(
    requiredKeyUriForSegment({ keyURI: "skd://itunes.apple.com/P000000000/s1/e1" }, keys),
    "skd://itunes.apple.com/P000000000/s1/e1",
  );
  assert.equal(
    requiredKeyUriForSegment({ keyURI: "skd://itunes.apple.com/p123/c6" }, keys),
    "skd://itunes.apple.com/p123/c6",
  );
  assert.equal(
    requiredKeyUriForSegment({ keyURI: "" }, keys),
    "skd://itunes.apple.com/P000000000/s1/e1",
  );
});

test("buildResolveRequest 仅消费目录 enhancedHls 且锁定 AAC 256 / HE-AAC 策略", () => {
  const track = {
    id: "1440893782",
    storefront: "cn",
    enhancedHls: "https://play.itunes.apple.com/WebObjects/MZPlay.woa/hls/1440893782/master.m3u8",
  };

  const primary = buildResolveRequest(track);
  assert.ok(primary);
  assert.equal(primary.enhancedHls, track.enhancedHls);
  assert.equal(primary.storefront, "cn");
  assert.equal(primary.quality, "high");
  assert.deepEqual(primary.qualityPriority, ["high", "efficient"]);

  assert.equal(buildResolveRequest({ id: "1440893782", storefront: "cn", enhancedHls: null }), null);
});

test("HiroKeyClient 直接请求 /api/player/key、解码 aes128cbc、命中缓存且支持强刷与跨区回退", async () => {
  const seenUrls: string[] = [];
  const keyB64 = Buffer.alloc(16, 0xaa).toString("base64");
  const ivB64 = Buffer.alloc(16, 0xbb).toString("base64");

  const client = new HiroKeyClient("/api/player/key", (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    seenUrls.push(url);
    if (url.includes("region=jp")) {
      return Response.json({ code: 404, msg: "not in jp" }, { status: 404 });
    }
    return Response.json({
      code: 0,
      msg: "SUCCESS",
      data: { arch: "aes128cbc", key: keyB64, iv: ivB64 },
    });
  }) as typeof fetch);

  const kv1 = await client.getKey("1001", "skd://itunes.apple.com/P1/s1/e1", { storefront: "jp" });
  assert.equal(kv1.key.length, 16);
  assert.equal(kv1.iv.length, 16);
  assert.equal(seenUrls.length, 2);
  assert.equal(
    seenUrls[0],
    buildPlayerKeyUrl("/api/player/key", "1001", "skd://itunes.apple.com/P1/s1/e1", "jp"),
  );
  assert.equal(
    seenUrls[1],
    buildPlayerKeyUrl("/api/player/key", "1001", "skd://itunes.apple.com/P1/s1/e1"),
  );

  await client.getKey("1001", "skd://itunes.apple.com/P1/s1/e1");
  assert.equal(seenUrls.length, 2);
  await client.getKey("1001", "skd://itunes.apple.com/P1/s1/e1", { forceRefresh: true });
  assert.equal(seenUrls.length, 3);
});

test("HiroKeyClient 遇到 403/503/429 不再放大跨区重打", async () => {
  let calls = 0;
  const client = new HiroKeyClient("/api/player/key", (async () => {
    calls += 1;
    return Response.json({ code: 403, msg: "Origin not allowed" }, { status: 403 });
  }) as typeof fetch);

  await assert.rejects(
    () => client.getKey("1001", "skd://itunes.apple.com/P1/s1/e1", { storefront: "jp" }),
    /Origin not allowed/,
  );
  assert.equal(calls, 1);
});

test("HiroPlayerEngine 加载失败或 cancelPendingLoad 中断后清空 currentTrackId，避免无 src 的 play 报 NotSupportedError", async () => {
  await withMockAudioDom(async (stats) => {
    const originalMediaSource = (globalThis as { MediaSource?: unknown }).MediaSource;
    (globalThis as { MediaSource?: unknown }).MediaSource = class {
      static isTypeSupported() {
        return true;
      }
    };

    try {
      const track = {
        id: "1440893782",
        name: "Test",
        artistName: "Artist",
        albumName: "Album",
        durationMs: 200_000,
        artworkUrl: null,
        url: null,
        hasLyrics: false,
        storefront: "cn",
        enhancedHls: "https://cdn.example/master.m3u8",
      };

      const failingEngine = new HiroPlayerEngine({}, "/api/player/key", {
        fetchImpl: (async () => Response.json({ code: 503, msg: "down" }, { status: 503 })) as typeof fetch,
        resolver: {
          resolve: async () => {
            throw new Error("CDN failure");
          },
        } as never,
      });

      await assert.rejects(() => failingEngine.load(track), /CDN failure/);
      assert.equal(failingEngine.currentTrackId, null);
      assert.equal(failingEngine.canResume, false);
      assert.equal(failingEngine.state, PLAYBACK_STATE.stopped);
      await failingEngine.play();
      assert.equal(stats.playCalls, 0);

      let releaseResolve!: () => void;
      const cancelEngine = new HiroPlayerEngine({}, "/api/player/key", {
        fetchImpl: (async () => Response.json({ code: 503, msg: "down" }, { status: 503 })) as typeof fetch,
        resolver: {
          resolve: () =>
            new Promise((_resolve, reject) => {
              releaseResolve = () => reject(new DOMException("Aborted", "AbortError"));
            }),
        } as never,
      });

      const inflight = cancelEngine.load(track);
      cancelEngine.cancelPendingLoad();
      releaseResolve();
      await inflight;

      assert.equal(cancelEngine.currentTrackId, null);
      assert.equal(cancelEngine.canResume, false);
      assert.equal(cancelEngine.state, PLAYBACK_STATE.stopped);
      await cancelEngine.play();
      assert.equal(stats.playCalls, 0);
    } finally {
      (globalThis as { MediaSource?: unknown }).MediaSource = originalMediaSource;
    }
  });
});

test("attachMseStream 等待 sourceopen 期间被 cancelPendingLoad 中断时不产生 unhandledRejection", async () => {
  await withMockAudioDom(async () => {
    const originalMediaSource = (globalThis as { MediaSource?: unknown }).MediaSource;
    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;
    const originalFetch = globalThis.fetch;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);

    class MockMediaSource extends EventTarget {
      readyState = "closed";
      static isTypeSupported() {
        return true;
      }
    }

    (globalThis as { MediaSource?: unknown }).MediaSource = MockMediaSource;
    URL.createObjectURL = () => "blob:mock-mse";
    URL.revokeObjectURL = () => {};
    globalThis.fetch = (async () => {
      throw new Error("seg fetch failed before sourceopen");
    }) as typeof fetch;

    try {
      const track = {
        id: "1440893782",
        name: "Test",
        artistName: "Artist",
        albumName: "Album",
        durationMs: 200_000,
        artworkUrl: null,
        url: null,
        hasLyrics: false,
        storefront: "cn",
        enhancedHls: "https://cdn.example/master.m3u8",
      };

      const engine = new HiroPlayerEngine({}, "/api/player/key", {
        fetchImpl: (async () => Response.json({ code: 503, msg: "down" }, { status: 503 })) as typeof fetch,
        resolver: {
          resolve: async () => ({
            id: track.id,
            codec: "aac",
            durationSec: 200,
            cleanInit: new Uint8Array([1, 2, 3, 4]),
            mediaPlaylist: {
              segments: [
                {
                  url: "https://cdn.example/seg0.m4s",
                  duration: 6,
                  keyURI: "skd://itunes.apple.com/P1/s1/e1",
                },
              ],
              keys: ["skd://itunes.apple.com/P1/s1/e1"],
              duration: 200,
            },
          }),
        } as never,
      });

      const pending = engine.load(track);
      await new Promise((r) => setTimeout(r, 15));
      engine.cancelPendingLoad();
      await pending;
      await new Promise((r) => setTimeout(r, 25));

      assert.equal(unhandled.length, 0);
      assert.equal(engine.currentTrackId, null);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      (globalThis as { MediaSource?: unknown }).MediaSource = originalMediaSource;
      URL.createObjectURL = originalCreateObjectURL;
      URL.revokeObjectURL = originalRevokeObjectURL;
      globalThis.fetch = originalFetch;
    }
  });
});

test("目录顺带返回 PREFETCH_KEY 种子时 warmUp 零请求完成开场密钥就绪", async () => {
  await withMockAudioDom(async () => {
    clearSeededPrefetchKey();
    const seeded = seedPrefetchKey({
      uri: "skd://itunes.apple.com/P000000000/s1/e1",
      arch: "aes128cbc",
      key: Buffer.alloc(16, 0x11).toString("base64"),
      iv: Buffer.alloc(16, 0x22).toString("base64"),
    });
    assert.ok(seeded);

    let keyCalls = 0;
    const engine = new HiroPlayerEngine({}, "/api/player/key", {
      fetchImpl: (async () => {
        keyCalls += 1;
        return new Response("unexpected", { status: 500 });
      }) as typeof fetch,
    });

    try {
      engine.warmUp("jp");
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(keyCalls, 0);
    } finally {
      engine.dispose();
      clearSeededPrefetchKey();
    }
  });
});

test("preload 传 warmPrefetchKey: false 仅拉清单与首片、零 /api/player/key 请求，并自动去重与中止旧预取", async () => {
  await withMockAudioDom(async () => {
    clearSeededPrefetchKey();
    const originalMediaSource = (globalThis as { MediaSource?: unknown }).MediaSource;
    const originalFetch = globalThis.fetch;
    (globalThis as { MediaSource?: unknown }).MediaSource = class {
      static isTypeSupported() {
        return true;
      }
    };

    let keyCalls = 0;
    let slowFetchAttempts = 0;
    const resolvedIds: string[] = [];
    const fetchedSegUrls: string[] = [];
    const abortedSignals: string[] = [];

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      fetchedSegUrls.push(url);
      if (url.includes("slow-seg0")) {
        slowFetchAttempts += 1;
        if (slowFetchAttempts === 1) {
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              abortedSignals.push(url);
              reject(new DOMException("Aborted", "AbortError"));
            });
          });
        }
      }
      return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
    }) as typeof fetch;

    const engine = new HiroPlayerEngine({}, "/api/player/key", {
      fetchImpl: (async () => {
        keyCalls += 1;
        return new Response("unexpected key fetch", { status: 500 });
      }) as typeof fetch,
      resolver: {
        resolve: async (req: { id: string; signal?: AbortSignal }) => {
          resolvedIds.push(req.id);
          if (req.id === "loading-now") {
            return await new Promise((_resolve, reject) => {
              req.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
            });
          }
          return {
            id: req.id,
            codec: "aac",
            durationSec: 200,
            cleanInit: new Uint8Array([9, 9]),
            mediaPlaylist: {
              segments: [
                {
                  uri: req.id === "slow" ? "https://cdn.example/slow-seg0.m4s" : `https://cdn.example/${req.id}-seg0.m4s`,
                  duration: 6,
                  keyURI: "skd://itunes.apple.com/P000000000/s1/e1",
                },
              ],
              keys: ["skd://itunes.apple.com/P000000000/s1/e1"],
              duration: 200,
            },
          };
        },
      } as never,
    });

    const mk = (id: string) => ({
      id,
      name: id,
      artistName: "Artist",
      albumName: "Album",
      durationMs: 200_000,
      artworkUrl: null,
      url: null,
      hasLyrics: false,
      storefront: "cn",
      enhancedHls: `https://cdn.example/${id}/master.m3u8`,
    });

    try {
      await engine.preload(mk("fast"), { warmPrefetchKey: false });
      await engine.preload(mk("fast"), { warmPrefetchKey: false });
      assert.equal(keyCalls, 0);
      assert.deepEqual(resolvedIds, ["fast"]);
      assert.deepEqual(fetchedSegUrls, ["https://cdn.example/fast-seg0.m4s"]);

      const slowTask = engine.preload(mk("slow"), { warmPrefetchKey: false });
      await new Promise((r) => setTimeout(r, 15));
      await engine.preload(mk("second"), { warmPrefetchKey: false });
      await slowTask;

      assert.equal(keyCalls, 0);
      assert.deepEqual(abortedSignals, ["https://cdn.example/slow-seg0.m4s"]);
      assert.deepEqual(resolvedIds, ["fast", "slow", "second"]);

      await engine.preload(mk("slow"), { warmPrefetchKey: false });
      assert.deepEqual(resolvedIds, ["fast", "slow", "second", "slow"]);

      const loadingTrack = mk("loading-now");
      const activeLoad = engine.load(loadingTrack);
      await new Promise((r) => setTimeout(r, 10));
      await engine.preload(loadingTrack, { warmPrefetchKey: false });
      assert.deepEqual(resolvedIds, ["fast", "slow", "second", "slow", "loading-now"]);
      engine.cancelPendingLoad();
      await activeLoad;
    } finally {
      engine.dispose();
      (globalThis as { MediaSource?: unknown }).MediaSource = originalMediaSource;
      globalThis.fetch = originalFetch;
    }
  });
});
