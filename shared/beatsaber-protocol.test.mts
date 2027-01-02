import assert from "node:assert/strict";
import test from "node:test";

import {
  BINARY_HEADER_BYTES,
  BINARY_KIND_POSE_BATCH,
  BINARY_KIND_POSE_CATCHUP,
  FRAME_STRIDE,
  LIVE_PROTOCOL_VERSION,
  MAX_BINARY_BATCH_FRAMES,
  MAX_CONTROL_MESSAGE_BYTES,
  MAX_COVER_DATA_URL_BYTES,
  MAX_SESSION_START_BYTES,
  decodePoseBatch,
  encodePoseBatch,
  parseIngestPoseBatch,
  sanitizeCoverDataUrl,
} from "./beatsaber-protocol.ts";
import {
  decodeCoverJpegBytes,
  parseIngestControlMessage,
  parseViewerControlMessage,
} from "./beatsaber-validate.ts";

function makeFrames(count: number, t0 = 1.0): Float32Array {
  const out = new Float32Array(count * FRAME_STRIDE);
  for (let i = 0; i < count; i++) {
    const base = i * FRAME_STRIDE;
    out[base] = t0 + i * 0.011;
    out[base + 1] = 90;
    out[base + 5] = 1;
    out[base + 12] = 1;
    out[base + 19] = 1;
  }
  return out;
}

const VALID_JPEG_COVER = `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString("base64")}`;

function validSessionStart(overrides: Record<string, unknown> = {}) {
  return {
    type: "session_start",
    data: {
      version: LIVE_PROTOCOL_VERSION,
      sessionId: "q3-1700000000000-abc1",
      chunkDurationMs: 50,
      transport: "ws",
      startedAtMs: 1_800_000_000_000,
      player: { name: "lyjw", height: 1.75, leftHanded: false },
      song: {
        hash: "79AFBC844DFFBF8ED6A42ECBAEF1963DAD093221",
        songName: "Yoru ni Kakeru",
        artist: "YOASOBI",
        mapper: "Mapper",
        difficulty: "ExpertPlus",
        mode: "Standard",
        bpm: 130,
        njs: 18,
        jumpDistance: 20,
        durationSec: 260,
      },
      environment: { environmentName: "BigMirrorEnvironment" },
      ...overrides,
    },
  };
}

test("二进制位姿批编解码支持任意偏移并严格校验上行头与浮点", () => {
  const frames = makeFrames(3, 12.5);
  const encoded = encodePoseBatch({ seq: 42, tStart: 12.5, tEnd: 12.522, sentAtMs: 1_800_000_000_123, frames });
  assert.equal(encoded.byteLength, BINARY_HEADER_BYTES + 3 * FRAME_STRIDE * 4);

  // 放在非 4 字节对齐的偏移中也能安全解码。
  const unaligned = new Uint8Array(encoded.byteLength + 1);
  unaligned.set(encoded, 1);
  const decoded = parseIngestPoseBatch(unaligned.subarray(1));
  assert.ok(decoded);
  assert.equal(decoded.version, LIVE_PROTOCOL_VERSION);
  assert.equal(decoded.kind, BINARY_KIND_POSE_BATCH);
  assert.equal(decoded.seq, 42);
  assert.equal(decoded.frameCount, 3);
  assert.equal(decoded.frames.length, 3 * FRAME_STRIDE);
  assert.ok(Math.abs(decoded.frames[0] - 12.5) < 1e-4);

  // 追帧类型 2 可以用 decodePoseBatch 解，但不允许作为发布端上行。
  const catchup = encodePoseBatch({ seq: 42, tStart: 12.5, tEnd: 12.522, sentAtMs: 1_800_000_000_123, frames, kind: BINARY_KIND_POSE_CATCHUP });
  assert.equal(decodePoseBatch(catchup)?.kind, BINARY_KIND_POSE_CATCHUP);
  assert.equal(parseIngestPoseBatch(catchup), null);

  const badMagic = encoded.slice();
  badMagic[0] ^= 0xff;
  assert.equal(parseIngestPoseBatch(badMagic), null);

  const trailing = new Uint8Array(encoded.byteLength + 4);
  trailing.set(encoded);
  assert.equal(parseIngestPoseBatch(trailing), null);

  const empty = encodePoseBatch({ seq: 1, tStart: 0, tEnd: 0, sentAtMs: 1, frames: [] });
  assert.equal(parseIngestPoseBatch(empty), null);

  const nanFrames = makeFrames(1);
  nanFrames[4] = Number.NaN;
  const nanBuf = encodePoseBatch({ seq: 2, tStart: 1, tEnd: 1, sentAtMs: 1, frames: nanFrames });
  assert.equal(parseIngestPoseBatch(nanBuf), null);

  const tooMany = encodePoseBatch({
    seq: 3,
    tStart: 0,
    tEnd: 5,
    sentAtMs: 1,
    frames: new Float32Array((MAX_BINARY_BATCH_FRAMES + 1) * FRAME_STRIDE),
  });
  assert.equal(parseIngestPoseBatch(tooMany), null);
});

test("session_start 兼容原版 v2 与扩展 chart/chromaPatch/cover，并剥离 audioHash/mapUrl", () => {
  const base = validSessionStart();
  const resLegacy = parseIngestControlMessage(JSON.stringify(base));
  assert.equal(resLegacy.ok, true);

  const rich = validSessionStart({
    song: {
      ...base.data.song,
      audioHash: "SHOULD_BE_STRIPPED",
      mapUrl: "/api/maps/local.zip",
      packUrl: "/api/beatsaber/packs/0123456789abcdef0123456789abcdef",
      cover: VALID_JPEG_COVER,
      extraSecret: "nope",
    },
    environment: {
      environmentName: "DefaultEnvironment",
      colorScheme: {
        saberLeft: { r: 1, g: 0.1, b: 0.2 },
        envRightBoost: { r: 0.2, g: 0.8, b: 1 },
      },
      chromaPatch: {
        version: "3.3.0",
        materials: {
          glow: { color: [1, 0.5, 0.2, 1], shader: "OpaqueLight", shaderKeywords: [] },
          __proto__: { shader: "Standard" },
        },
        environment: [{
          geometry: { type: "Cube", material: "glow" },
          position: [0, 2, 10],
          rotation: [0, 45, 0],
          scale: [1, 2, 3],
          components: { ILightWithId: { type: 4 } },
        }],
        basicBeatmapEvents: [{ b: 4, et: 0, i: 5, f: 1, rgb: [1, 0, 0] }],
        colorBoostBeatmapEvents: [{ b: 8, o: true }],
        obstacles: [{ b: 12, x: 0, y: 0, d: 2, w: 1, h: 4 }],
      },
      chart: {
        colorNotes: [{ b: 1.5, x: 1, y: 0, c: 0, d: 1, customData: { leaked: "/sdcard/a" } }],
        bombNotes: [{ b: 2, x: 2, y: 1 }],
        sliders: [{ b: 3, x: 0, y: 0, c: 0, d: 1, mu: 1, tb: 5, tx: 1, ty: 2, tc: 0, tmu: 1 }],
        burstSliders: [{ b: 6, x: 3, y: 1, c: 1, d: 1, tb: 6.5, tx: 3, ty: 0, sc: 4, s: 0.8 }],
        obstacles: [{ b: 8, x: 0, y: 2, d: 1.5, w: 4, h: 2 }],
        basicBeatmapEvents: [{ b: 0, et: 4, i: 1, f: 0.75, rgb: [0.2, 0.5, 1] }],
        colorBoostBeatmapEvents: [{ b: 16, o: true }],
        bpmEvents: [{ b: 32, m: 150 }],
      },
    },
  });
  const resRich = parseIngestControlMessage(JSON.stringify(rich));
  assert.equal(resRich.ok, true);
  if (!resRich.ok || resRich.value.type !== "session_start") throw new Error("expected session_start");
  const session = resRich.value.data;
  assert.equal("audioHash" in session.song, false);
  assert.equal("mapUrl" in session.song, false);
  assert.equal("packUrl" in session.song, false);
  assert.equal("extraSecret" in session.song, false);
  assert.equal(session.song.artist, "YOASOBI");
  assert.equal(session.song.cover, VALID_JPEG_COVER);
  assert.deepEqual(session.environment.chart?.colorNotes, [{ b: 1.5, x: 1, y: 0, c: 0, d: 1 }]);
  assert.equal(session.environment.chart?.sliders?.length, 1);
  assert.equal(session.environment.chart?.burstSliders?.length, 1);
  assert.equal(session.environment.chart?.bpmEvents?.[0]?.m, 150);
  assert.equal(session.environment.chromaPatch?.environment?.length, 1);
  assert.equal(Object.prototype.hasOwnProperty.call(session.environment.chromaPatch?.materials, "__proto__"), false);
});

test("cover 校验拒绝任意 URL、非 JPEG 与超过 96 KiB 的数据", () => {
  assert.equal(sanitizeCoverDataUrl(VALID_JPEG_COVER), VALID_JPEG_COVER);
  assert.deepEqual(decodeCoverJpegBytes(VALID_JPEG_COVER), new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));
  assert.equal(decodeCoverJpegBytes("https://evil.example/cover.jpg"), null);
  assert.equal(decodeCoverJpegBytes("data:image/jpeg;base64,!!!invalid!!!"), null);
  assert.equal(sanitizeCoverDataUrl("https://evil.example/cover.jpg"), undefined);
  assert.equal(sanitizeCoverDataUrl("file:///sdcard/cover.jpg"), undefined);
  assert.equal(sanitizeCoverDataUrl("data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="), undefined);
  assert.equal(sanitizeCoverDataUrl(`data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64")}`), undefined);
  assert.equal(sanitizeCoverDataUrl(`data:image/jpeg;base64,${Buffer.from([0x00, 0x00, 0x00, 0x00]).toString("base64")}`), undefined);

  const prefix = "data:image/jpeg;base64,";
  const maxBytes = Buffer.alloc(96 * 1024, 0x41);
  maxBytes[0] = 0xff;
  maxBytes[1] = 0xd8;
  maxBytes[2] = 0xff;
  const atLimit = prefix + maxBytes.toString("base64");
  assert.ok(atLimit.length <= MAX_COVER_DATA_URL_BYTES);
  assert.equal(sanitizeCoverDataUrl(atLimit), atLimit);

  const overBytes = Buffer.alloc(maxBytes.length + 1, 0x41);
  overBytes[0] = 0xff;
  overBytes[1] = 0xd8;
  overBytes[2] = 0xff;
  const overLimit = prefix + overBytes.toString("base64");
  assert.ok(overLimit.length > MAX_COVER_DATA_URL_BYTES);
  assert.equal(sanitizeCoverDataUrl(overLimit), undefined);

  const payload = validSessionStart({ song: { ...validSessionStart().data.song, cover: overLimit } });
  const parsed = parseIngestControlMessage(JSON.stringify(payload));
  assert.equal(parsed.ok, true);
  if (parsed.ok && parsed.value.type === "session_start") {
    assert.equal(parsed.value.data.song.cover, undefined);
  }
});

test("超限消息、本地路径、URL 与 HTTP 模式均被拒绝", () => {
  const huge = "a".repeat(MAX_SESSION_START_BYTES + 1);
  assert.equal(parseIngestControlMessage(huge).ok, false);

  const bigNotes = JSON.stringify({
    type: "notes",
    data: { sessionId: "s1", seq: 1, sentAtMs: 1000, padding: "x".repeat(MAX_CONTROL_MESSAGE_BYTES) },
  });
  assert.equal(parseIngestControlMessage(bigNotes).ok, false);

  const base = validSessionStart().data;
  for (const bad of [
    { ...base, version: 1 },
    { ...base, transport: "http" },
    { ...base, sessionId: "s".repeat(129) },
    { ...base, song: { ...base.song, hash: "/sdcard/ModData/map" } },
    { ...base, song: { ...base.song, songName: "file:///etc/passwd" } },
    { ...base, song: { ...base.song, songName: "https://evil.example/x" } },
    { ...base, environment: { environmentName: "<script>alert(1)</script>" } },
  ]) {
    assert.equal(parseIngestControlMessage(JSON.stringify({ type: "session_start", data: bad })).ok, false);
  }
});

test("Chroma 的旧版 RGB 灯光值可以随开曲包上报，越界和小数仍拒绝", () => {
  function withEvent(i: number) {
    const basicBeatmapEvents = [{ b: 1.25, et: 4, i }];
    return parseIngestControlMessage(JSON.stringify(validSessionStart({
      environment: {
        environmentName: "DefaultEnvironment",
        chart: { basicBeatmapEvents },
        chromaPatch: { version: "3.3.0", basicBeatmapEvents },
      },
    })));
  }
  const rgb = 2_000_000_000 + 0xff_00_ff;
  const result = withEvent(rgb);
  assert.ok(result.ok && result.value.type === "session_start");
  assert.equal(result.value.data.environment.chart?.basicBeatmapEvents?.[0]?.i, rgb);
  assert.equal(result.value.data.environment.chromaPatch?.basicBeatmapEvents?.[0]?.i, rgb);
  for (const invalid of [2 ** 31, -(2 ** 31) - 1, 1.25]) assert.equal(withEvent(invalid).ok, false);
});

test("真机炸弹的 maxScore 为零，同批普通切块和补分仍送达", () => {
  const base = {
    t: 3.4, st: 3.4, x: 1, y: 0, d: 8, pre: 0, post: 0, acc: 0, spd: 11,
    td: 0, br: "", cp: [0.1, 1.1, 0.2], cn: [0, 1, 0], sd: [0, -1, 0], finalized: true,
  };
  const result = parseIngestControlMessage(JSON.stringify({
    type: "notes",
    data: {
      sessionId: "quest", seq: 3, sentAtMs: 1_800_000_000_000,
      notes: [
        { ...base, id: 1, et: 3, c: 3, sc: 0, maxScore: 0 },
        { ...base, id: 2, et: 0, c: 1, sc: 82, maxScore: 115, pre: 69, acc: 13, finalized: false },
      ],
      notePatches: [{ id: 2, sc: 112, post: 30, acc: 13, finalized: true }],
    },
  }));
  assert.ok(result.ok && result.value.type === "notes");
  assert.deepEqual(result.value.data.notes?.map((note) => note.maxScore), [0, 115]);
  assert.equal(result.value.data.notePatches?.[0]?.sc, 112);
});

test("notes 支持切面、挥动方向、最高分与墙，viewer 仅接受合法 ping", () => {
  const notesMsg = parseIngestControlMessage(JSON.stringify({
    type: "notes",
    data: {
      sessionId: "s1",
      seq: 7,
      sentAtMs: 1_800_000_000_000,
      notes: [{
        id: 1, t: 3.1, st: 3.0, et: 0, x: 1, y: 0, c: 0, d: 1, sc: 85, maxScore: 115,
        pre: 70, post: 0, acc: 15, spd: 21.5, td: 0.012, br: "",
        cp: [0.1, 1.1, 0.2], cn: [0, 1, 0], sd: [0, -1, 0], finalized: false,
      }],
      notePatches: [{ id: 1, sc: 115, post: 30, acc: 15, finalized: true }],
      walls: [{ wallID: 2, time: 4.5, energy: 0.7 }],
      heights: [{ t: 3.0, height: 1.75 }],
    },
  }));
  assert.equal(notesMsg.ok, true);
  if (!notesMsg.ok || notesMsg.value.type !== "notes") throw new Error("expected notes");
  assert.equal(notesMsg.value.data.notes?.[0]?.maxScore, 115);
  assert.deepEqual(notesMsg.value.data.notes?.[0]?.cn, [0, 1, 0]);
  assert.deepEqual(notesMsg.value.data.walls, [{ wallID: 2, time: 4.5, energy: 0.7 }]);

  assert.equal(parseIngestControlMessage(JSON.stringify({
    type: "notes",
    data: {
      sessionId: "s1", seq: 8, sentAtMs: 1,
      notes: [{ id: 2, t: 1, st: 1, et: 0, x: 0, y: 0, c: 0, d: 0, sc: 100, maxScore: 99, pre: 70, post: 20, acc: 10, spd: 10, td: 0, br: "", cp: null, finalized: true }],
    },
  })).ok, false);

  assert.deepEqual(parseViewerControlMessage(JSON.stringify({ type: "ping", t: 12345 })), { type: "ping", t: 12345 });
  assert.equal(parseViewerControlMessage(JSON.stringify({ type: "presence", data: { active: false } })), null);
  assert.equal(parseViewerControlMessage(JSON.stringify({ type: "state", data: { sessionId: "s1", type: "end", songTime: 1, atMs: 1 } })), null);
  assert.equal(parseViewerControlMessage("x".repeat(2048)), null);
});

test("pack_ready 控制消息校验 sessionId 与 40 位 hex 并归一为小写", () => {
  const hashUpper = "79AFBC844DFFBF8ED6A42ECBAEF1963DAD093221";
  const ok = parseIngestControlMessage(JSON.stringify({
    type: "pack_ready",
    data: { sessionId: "sess-pack-1", hash: hashUpper },
  }));
  assert.equal(ok.ok, true);
  if (ok.ok && ok.value.type === "pack_ready") {
    assert.deepEqual(ok.value.data, { sessionId: "sess-pack-1", hash: hashUpper.toLowerCase() });
  }

  for (const bad of [
    { sessionId: "", hash: hashUpper },
    { sessionId: "../escape", hash: hashUpper },
    { sessionId: "sess-1", hash: "not-a-sha1" },
    { sessionId: "sess-1", hash: `${hashUpper}00` },
  ]) {
    assert.equal(parseIngestControlMessage(JSON.stringify({ type: "pack_ready", data: bad })).ok, false);
  }
});
