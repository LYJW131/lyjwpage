import assert from "node:assert/strict";
import test from "node:test";

import {
  BINARY_KIND_POSE_CATCHUP,
  FRAME_STRIDE,
  LIVE_PROTOCOL_VERSION,
  decodePoseBatch,
  encodePoseBatch,
  type LiveNoteEvent,
  type RoomBroadcastMessage,
  type SessionStartPayload,
} from "./beatsaber-protocol.ts";
import { BeatSaberRoomState } from "./beatsaber-room-state.ts";

function makeSession(sessionId = "sess-1"): SessionStartPayload {
  return {
    version: LIVE_PROTOCOL_VERSION,
    sessionId,
    chunkDurationMs: 50,
    transport: "ws",
    startedAtMs: 1_800_000_000_000,
    player: { name: "lyjw", height: 1.75, leftHanded: false },
    song: {
      hash: "ABC123",
      songName: "Catch the Moment",
      artist: "LiSA",
      mapper: "Mapper",
      difficulty: "ExpertPlus",
      mode: "Standard",
      bpm: 192,
      njs: 20,
      jumpDistance: 18,
      durationSec: 200,
    },
    environment: { environmentName: "DefaultEnvironment" },
  };
}

function makePoseBuf(seq: number, tStart: number, tEnd: number, frameCount = 4, sentAtMs = 1_800_000_000_000): Uint8Array {
  const frames = new Float32Array(frameCount * FRAME_STRIDE);
  for (let i = 0; i < frameCount; i++) {
    const base = i * FRAME_STRIDE;
    const ratio = frameCount > 1 ? i / (frameCount - 1) : 0;
    frames[base] = tStart + (tEnd - tStart) * ratio;
    frames[base + 1] = 90;
    frames[base + 5] = 1;
    frames[base + 12] = 1;
    frames[base + 19] = 1;
  }
  return encodePoseBatch({ seq, tStart, tEnd, sentAtMs, frames });
}

function makeNote(id: number, t: number, finalized = false): LiveNoteEvent {
  return {
    id, t, st: t, et: 0, x: 1, y: 0, c: 0, d: 1,
    sc: finalized ? 115 : 85, pre: 70, post: finalized ? 30 : 0, acc: 15,
    spd: 18, td: 0.01, br: "", cp: [0, 1, 0], finalized,
  };
}

function createRoom(opts = {}) {
  const json: RoomBroadcastMessage[] = [];
  const binary: Uint8Array[] = [];
  let viewers = 1;
  const room = new BeatSaberRoomState("global-apac", {
    viewerCount: () => viewers,
    broadcastJson: (msg) => json.push(msg),
    broadcastBinary: (buf) => binary.push(buf),
  }, opts);
  return { room, json, binary, setViewers: (n: number) => { viewers = n; } };
}

test("完整对局：补分、墙撞、追帧、去重、同 session 重连续接与结算清动作", () => {
  const { room, json, binary } = createRoom();
  const t0 = 1_800_000_000_000;

  // 开局。
  assert.equal(room.startSession(makeSession("s1"), 200, t0).resumed, false);
  assert.equal(json.length, 1);
  assert.equal(json[0].type, "session_start");

  // 二进制位姿与 notes 共用同一 seq=1，不互相吞掉。
  assert.deepEqual(room.ingestBinaryPoseBatch(makePoseBuf(1, 0.5, 0.55, 4, t0 + 50), t0 + 50), { ok: true });
  assert.deepEqual(room.ingestBinaryPoseBatch(makePoseBuf(1, 0.5, 0.55, 4, t0 + 55), t0 + 55), { ok: true, duplicate: true });
  assert.equal(binary.length, 1);

  assert.deepEqual(room.ingestNotes({
    sessionId: "s1",
    seq: 1,
    sentAtMs: t0 + 60,
    notes: [makeNote(10, 0.55, false)],
    walls: [{ wallID: 7, time: 0.6, energy: 0.8 }],
  }, 150, t0 + 60), { ok: true });

  // 重复 note seq 不再广播。
  assert.deepEqual(room.ingestNotes({
    sessionId: "s1",
    seq: 1,
    sentAtMs: t0 + 60,
    notes: [makeNote(10, 0.55, false)],
  }, 150, t0 + 65), { ok: true, duplicate: true });

  // 模拟 Quest 断线重连后重发相同 sessionId 的 session_start 与未结算的 open note。
  const resumed = room.startSession(makeSession("s1"), 200, t0 + 200);
  assert.equal(resumed.resumed, true);
  assert.equal(json.filter((m) => m.type === "session_start").length, 1, "同 session 重连不重复广播重置观众");
  assert.equal(room.getSnapshot(t0 + 200).notes.length, 1, "同 session 重连保留已有判定");

  const replayedOpen = room.ingestNotes({
    sessionId: "s1",
    seq: 2,
    sentAtMs: t0 + 210,
    notes: [makeNote(10, 0.55, false)],
    walls: [{ wallID: 7, time: 0.6, energy: 0.8 }],
  }, 150, t0 + 210);
  assert.deepEqual(replayedOpen, { ok: true, duplicate: true });

  // 随后补分 notePatch 正常生效并只应用一次。
  assert.deepEqual(room.ingestNotes({
    sessionId: "s1",
    seq: 3,
    sentAtMs: t0 + 400,
    notePatches: [{ id: 10, sc: 115, post: 30, acc: 15, finalized: true }],
  }, 80, t0 + 400), { ok: true });
  assert.deepEqual(room.ingestNotes({
    sessionId: "s1",
    seq: 4,
    sentAtMs: t0 + 420,
    notePatches: [{ id: 10, sc: 115, post: 30, acc: 15, finalized: true }],
  }, 80, t0 + 420), { ok: true, duplicate: true });

  // 新观众中途加入：拿到全量已结算 notes + walls + 二进制 kind=2 追帧。
  const snap = room.getSnapshot(t0 + 450);
  assert.equal(snap.status, "live");
  assert.equal(snap.notes.length, 1);
  assert.equal(snap.notes[0].sc, 115);
  assert.equal(snap.notes[0].finalized, true);
  assert.deepEqual(snap.walls, [{ wallID: 7, time: 0.6, energy: 0.8 }]);
  assert.equal(snap.stats.patchesApplied, 1);

  const catchup = room.buildCatchupPoseBatch(6, t0 + 450);
  assert.ok(catchup);
  const decodedCatchup = decodePoseBatch(catchup);
  assert.ok(decodedCatchup);
  assert.equal(decodedCatchup.kind, BINARY_KIND_POSE_CATCHUP);
  assert.equal(decodedCatchup.frameCount, 4);

  // 暂停/恢复幂等。
  assert.deepEqual(room.handleStateEvent({ sessionId: "s1", type: "pause", songTime: 0.8, atMs: t0 + 500 }, t0 + 500), { ok: true });
  assert.deepEqual(room.handleStateEvent({ sessionId: "s1", type: "pause", songTime: 0.8, atMs: t0 + 510 }, t0 + 510), { ok: true, duplicate: true });
  assert.equal(room.getSnapshot(t0 + 520).pausedAtSongTime, 0.8);
  assert.deepEqual(room.handleStateEvent({ sessionId: "s1", type: "resume", songTime: 0.8, atMs: t0 + 600 }, t0 + 600), { ok: true });
  assert.deepEqual(room.handleStateEvent({ sessionId: "s1", type: "resume", songTime: 0.8, atMs: t0 + 610 }, t0 + 610), { ok: true, duplicate: true });

  // 结算：立即清空动作帧缓冲，且拒绝后续动作与重复结算。
  assert.deepEqual(
    room.handleStateEvent({ sessionId: "s1", type: "end", songTime: 120, atMs: t0 + 700, reason: "clear", finalScore: 987654 }, t0 + 700),
    { ok: true },
  );
  assert.deepEqual(
    room.handleStateEvent({ sessionId: "s1", type: "end", songTime: 120, atMs: t0 + 710, reason: "clear", finalScore: 987654 }, t0 + 710),
    { ok: true, duplicate: true },
  );
  assert.equal(room.getBufferedPoseFrameCount(), 0);
  assert.equal(room.buildCatchupPoseBatch(6, t0 + 720), null, "单曲结束不保留过期动作帧");
  assert.equal(room.ingestBinaryPoseBatch(makePoseBuf(9, 121, 121.05, 2, t0 + 750), t0 + 750).ok, false);
  assert.equal(room.startSession(makeSession("s1"), 200, t0 + 760).ignored, true);
  assert.equal(room.getSnapshot(t0 + 770).finalScore, 987654);
});

test("有限内存：位姿按时间与帧数双上限裁剪，序号去重窗口滑出后仍拒重放，断流收口归零", () => {
  const { room, json } = createRoom({
    maxPoseHistorySec: 5,
    maxPoseFrames: 20,
    maxSeqWindow: 8,
    maxSessionNotes: 3,
    maxSessionWalls: 2,
  });
  const t0 = 1_800_000_000_000;
  room.startSession(makeSession("bounded"), 100, t0);

  for (let seq = 1; seq <= 15; seq++) {
    const start = seq * 0.5;
    assert.equal(room.ingestBinaryPoseBatch(makePoseBuf(seq, start, start + 0.4, 5, t0 + seq * 50), t0 + seq * 50).ok, true);
  }
  assert.ok(room.getBufferedPoseFrameCount() <= 20, "位姿帧数受硬上限约束");
  // seq=1 已滑出 8 格窗口，按高水位仍被视为重复并拒绝。
  assert.deepEqual(room.ingestBinaryPoseBatch(makePoseBuf(1, 0.5, 0.9, 5, t0 + 900), t0 + 900), { ok: true, duplicate: true });

  // notes / walls 超上限安全截断不抛错。
  room.ingestNotes({
    sessionId: "bounded",
    seq: 1,
    sentAtMs: t0 + 1000,
    notes: [makeNote(1, 1, true), makeNote(2, 2, true), makeNote(3, 3, true), makeNote(4, 4, true)],
    walls: [
      { wallID: 1, time: 1, energy: 0.9 },
      { wallID: 2, time: 2, energy: 0.8 },
      { wallID: 3, time: 3, energy: 0.7 },
    ],
  }, 300, t0 + 1000);
  const snap = room.getSnapshot(t0 + 1000);
  assert.equal(snap.notes.length, 3);
  assert.equal(snap.walls.length, 2);

  // 断流收口：先广播 quit end，再归零回 idle。
  assert.equal(room.endAndReset(t0 + 2000, "quit"), true);
  assert.equal(json.at(-1)?.type, "state");
  const after = room.getSnapshot(t0 + 2000);
  assert.equal(after.status, "idle");
  assert.equal(after.session, null);
  assert.deepEqual(after.notes, []);
  assert.deepEqual(after.walls, []);
  assert.equal(room.getBufferedPoseFrameCount(), 0);
});
