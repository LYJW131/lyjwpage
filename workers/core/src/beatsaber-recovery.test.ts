import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { decodePoseBatch, type RoomBroadcastMessage } from "@shared/beatsaber-protocol";
import { questMirror } from "@shared/quest";
import { installTestStorage } from "@shared/testing/fake-storage";

import {
  CLEAR_RETRY_BASE_MS,
  CLEAR_RETRY_MAX_ATTEMPTS,
  MAX_REANNOUNCE_ATTEMPTS,
  PUBLISHER_SILENCE_MS,
  QUEST_FRAME_HEARTBEAT_MS,
  REANNOUNCE_COOLDOWN_MS,
  REANNOUNCE_SETTLE_MS,
  RECONNECT_GRACE_MS,
} from "./beatsaber-lifecycle";
import { buildQuestReport, commitBeatSaberQuest } from "./beatsaber-quest";
import type { Env } from "./runtime";
import { createBeatSaberHarness, makePoseBatch, sessionStartMsg } from "./testing/beatsaber-harness";

test("暂停休眠回归：20s 前台心跳先于 resume 不清 lastDetails，引导重连恢复且新观众可重新拿到会话", async () => {
  const h = createBeatSaberHarness();
  installTestStorage(h.stateStorage);
  try {
    let ctrl = h.makeController();
    const t0 = h.now();

    const pub1 = h.addSocket("publisher");
    await ctrl.onIngestConnect(pub1);
    await ctrl.onMessage(pub1, JSON.stringify({ type: "presence", data: { active: true } }));
    await ctrl.onMessage(pub1, sessionStartMsg("paused-hib", h.now()));
    await ctrl.onMessage(pub1, makePoseBatch(1, 5.0, 5.05, h.now()));
    await ctrl.onMessage(pub1, JSON.stringify({
      type: "state",
      data: { sessionId: "paused-hib", type: "pause", songTime: 5.05, atMs: h.now() },
    }));
    await h.flush();

    ctrl = h.makeController();
    const eventsBeforeHb = h.liveEvents.filter((e) => e.type === "quest-now").length;

    h.advance(20_000);
    await ctrl.onMessage(pub1, JSON.stringify({ type: "presence", data: { active: true } }));
    await h.flush();
    assert.equal(pub1.closed, true);
    assert.equal(pub1.closeCode, 1012);
    assert.equal((await questMirror.get())?.playing?.details, "Yoru ni Kakeru");
    assert.equal((await questMirror.get())?.playing?.startedAt, t0);
    assert.equal(h.liveEvents.filter((e) => e.type === "quest-now").length, eventsBeforeHb);

    const viewer = h.addSocket("viewer");
    await ctrl.onWatchConnect(viewer);

    const pub2 = h.addSocket("publisher");
    h.advance(250);
    await ctrl.onIngestConnect(pub2);
    await ctrl.onMessage(pub2, JSON.stringify({ type: "presence", data: { active: true } }));
    assert.equal(pub2.closed, false);
    await ctrl.onMessage(pub2, sessionStartMsg("paused-hib", h.now()));
    await ctrl.onMessage(pub2, JSON.stringify({
      type: "state",
      data: { sessionId: "paused-hib", type: "resume", songTime: 5.05, atMs: h.now() },
    }));
    await ctrl.onMessage(pub2, makePoseBatch(2, 5.05, 5.1, h.now()));
    await h.flush();

    assert.equal(ctrl.room.getStatus(), "live");
    assert.ok(viewer.sentJson.some((m) => (m as RoomBroadcastMessage).type === "session_start"));
    assert.equal(decodePoseBatch(viewer.sentBinary.at(-1)!)?.seq, 2);
    assert.equal((await questMirror.get())?.playing?.startedAt, t0);
    assert.deepEqual([...h.doStorage.values.keys()], ["quest-lifecycle"]);
  } finally {
    installTestStorage(null);
  }
});

test("休眠回归：仅 binary 首达与新观众首达均引导单次重连恢复，菜单心跳不卡旧歌且无休止重连受限", async () => {
  const h = createBeatSaberHarness();
  installTestStorage(h.stateStorage);
  try {
    let ctrl = h.makeController();
    const pub1 = h.addSocket("publisher");
    await ctrl.onIngestConnect(pub1);
    await ctrl.onMessage(pub1, sessionStartMsg("bin-first", h.now()));
    await h.flush();

    ctrl = h.makeController();
    h.advance(10_000);
    await ctrl.onMessage(pub1, makePoseBatch(5, 10.0, 10.05, h.now()));
    assert.equal(pub1.closed, true);
    assert.equal(pub1.closeCode, 1012);

    const stubborn = h.addSocket("publisher");
    h.advance(250);
    await ctrl.onIngestConnect(stubborn);
    await ctrl.onMessage(stubborn, makePoseBatch(6, 10.05, 10.1, h.now()));
    assert.equal(stubborn.closed, false);
    assert.equal((stubborn.sentJson.at(-1) as { type?: string }).type, "error");

    h.advance(REANNOUNCE_COOLDOWN_MS);
    await ctrl.onMessage(stubborn, makePoseBatch(7, 10.1, 10.15, h.now()));
    assert.equal(stubborn.closed, true);
    assert.equal(stubborn.closeCode, 1012);

    const stubborn2 = h.addSocket("publisher");
    h.advance(REANNOUNCE_COOLDOWN_MS * MAX_REANNOUNCE_ATTEMPTS);
    await ctrl.onIngestConnect(stubborn2);
    await ctrl.onMessage(stubborn2, makePoseBatch(8, 10.15, 10.2, h.now()));
    assert.equal(stubborn2.closed, false);

    // 头显已回菜单仅发 presence(true)：超过静默窗后自动清旧歌回菜单，不再重连。
    await ctrl.onMessage(stubborn2, JSON.stringify({ type: "presence", data: { active: true } }));
    assert.equal(stubborn2.closed, false);
    h.advance(REANNOUNCE_SETTLE_MS);
    await ctrl.onAlarm();
    await h.flush();
    assert.equal((await questMirror.get())?.playing?.name, "Beat Saber");
    assert.equal((await questMirror.get())?.playing?.details, null);
    assert.equal((await questMirror.get())?.playing?.state, null);

    // 暂停休眠后先由多名新观众接入：只触发 1 次 1012，头显重发 session_start + pause 后观众拿到暂停态。
    await ctrl.onMessage(stubborn2, sessionStartMsg("viewer-wake", h.now()));
    await ctrl.onMessage(stubborn2, JSON.stringify({
      type: "state",
      data: { sessionId: "viewer-wake", type: "pause", songTime: 12, atMs: h.now() },
    }));
    await h.flush();

    ctrl = h.makeController();
    const v1 = h.addSocket("viewer");
    const v2 = h.addSocket("viewer");
    h.advance(1_000);
    await ctrl.onWatchConnect(v1);
    await ctrl.onWatchConnect(v2);
    assert.equal(stubborn2.closed, true);
    assert.equal(stubborn2.closeCode, 1012);

    const pubRecovered = h.addSocket("publisher");
    h.advance(250);
    await ctrl.onIngestConnect(pubRecovered);
    await ctrl.onMessage(pubRecovered, sessionStartMsg("viewer-wake", h.now()));
    await ctrl.onMessage(pubRecovered, JSON.stringify({
      type: "state",
      data: { sessionId: "viewer-wake", type: "pause", songTime: 12, atMs: h.now() },
    }));
    for (const v of [v1, v2]) {
      assert.ok(v.sentJson.some((m) => (m as RoomBroadcastMessage).type === "session_start"));
      assert.ok(v.sentJson.some((m) => {
        const msg = m as RoomBroadcastMessage;
        return msg.type === "state" && msg.data.status === "paused";
      }));
    }
    const v3 = h.addSocket("viewer");
    await ctrl.onWatchConnect(v3);
    const v3Snap = v3.sentJson[0] as Extract<RoomBroadcastMessage, { type: "snapshot" }>;
    assert.equal(v3Snap.data.status, "paused");
    assert.equal(v3Snap.data.session?.sessionId, "viewer-wake");
    assert.equal(v3.sentBinary.length, 0);
  } finally {
    installTestStorage(null);
  }
});

test("断线或休眠期间单曲结束：仅补发 state:end 且不回播旧动作，Quest 回菜单", async () => {
  const h = createBeatSaberHarness();
  installTestStorage(h.stateStorage);
  try {
    let ctrl = h.makeController();
    const t0 = h.now();
    const viewer = h.addSocket("viewer");
    await ctrl.onWatchConnect(viewer);

    const pub = h.addSocket("publisher");
    await ctrl.onIngestConnect(pub);
    await ctrl.onMessage(pub, JSON.stringify({ type: "presence", data: { active: true } }));
    await ctrl.onMessage(pub, sessionStartMsg("ended-offline", h.now()));
    await ctrl.onMessage(pub, makePoseBatch(1, 2.0, 2.05, h.now()));
    await h.flush();

    const binCountBefore = viewer.sentBinary.length;
    ctrl = h.makeController();
    const pub2 = h.addSocket("publisher");
    h.advance(2_000);
    await ctrl.onIngestConnect(pub2);
    await ctrl.onMessage(pub2, JSON.stringify({
      type: "state",
      data: { sessionId: "wrong-session", type: "end", songTime: 18, atMs: h.now(), reason: "clear" },
    }));
    assert.equal((pub2.sentJson.at(-1) as { type?: string }).type, "error");

    await ctrl.onMessage(pub2, JSON.stringify({
      type: "state",
      data: { sessionId: "ended-offline", type: "end", songTime: 18, atMs: h.now(), reason: "clear", finalScore: 77777 },
    }));
    await h.flush();

    assert.equal(viewer.sentBinary.length, binCountBefore);
    assert.ok(viewer.sentJson.some((m) => {
      const msg = m as RoomBroadcastMessage;
      return msg.type === "state" && msg.data.status === "ended" && msg.data.event.finalScore === 77777;
    }));
    const after = (await questMirror.get())?.playing;
    assert.equal(after?.name, "Beat Saber");
    assert.equal(after?.details, null);
    assert.equal(after?.startedAt, t0);

    // 未休眠场景断线期间单曲结束：重连后仅发 state:end 必须消解 graceUntil，不回播旧动作也不误清菜单态。
    await ctrl.onMessage(pub2, sessionStartMsg("ended-in-memory", h.now()));
    await ctrl.onMessage(pub2, makePoseBatch(2, 3.0, 3.05, h.now()));
    await ctrl.onClose(pub2, 1006);
    const binBeforeMemEnd = viewer.sentBinary.length;
    const pub3 = h.addSocket("publisher");
    h.advance(1_000);
    await ctrl.onIngestConnect(pub3);
    await ctrl.onMessage(pub3, JSON.stringify({
      type: "state",
      data: { sessionId: "ended-in-memory", type: "end", songTime: 22, atMs: h.now(), reason: "clear", finalScore: 88888 },
    }));
    await h.flush();
    assert.equal(viewer.sentBinary.length, binBeforeMemEnd);
    h.advance(RECONNECT_GRACE_MS + 1_000);
    await ctrl.onAlarm();
    await h.flush();
    assert.equal((await questMirror.get())?.playing?.name, "Beat Saber");
    assert.equal((await questMirror.get())?.playing?.details, null);
  } finally {
    installTestStorage(null);
  }
});

test("StateHub 失败恢复：commitBeatSaberQuest 抛错，退场清零经受限闹钟重试且可被新前台抵消", async () => {
  const broadcasts: string[] = [];
  const fakeEnv = {
    STATE: {
      idFromName: () => "global",
      get: () => ({
        commitIngest: async () => ({
          ready: true,
          ok: false,
          json: "null",
          error: "sqlite busy",
          effects: [{ kind: "event" as const, event: { type: "presence" as const, payload: null } }],
        }),
      }),
    },
    LIVE_PUSH: {
      idFromName: () => "global-apac",
      get: () => ({ broadcast: async (raw: string) => { broadcasts.push(raw); } }),
    },
  } as unknown as Env;
  const pendingEffects: Promise<unknown>[] = [];
  await assert.rejects(
    commitBeatSaberQuest(fakeEnv, { waitUntil: (p) => { pendingEffects.push(p); } }, buildQuestReport({ observedAt: 1, receivedAt: 1, playing: null })),
    /sqlite busy/,
  );
  await Promise.all(pendingEffects);
  assert.equal(broadcasts.length, 1);

  const h = createBeatSaberHarness();
  installTestStorage(h.stateStorage);
  try {
    let ctrl = h.makeController();
    const pub = h.addSocket("publisher");
    await ctrl.onIngestConnect(pub);
    await ctrl.onMessage(pub, JSON.stringify({ type: "presence", data: { active: true } }));
    await h.flush();
    assert.equal((await questMirror.get())?.playing?.name, "Beat Saber");

    h.failNextQuestCommits(2, "transient DO reset");
    h.advance(1_000);
    await ctrl.onMessage(pub, JSON.stringify({ type: "presence", data: { active: false } }));
    await h.flush();
    assert.equal((await questMirror.get())?.playing?.name, "Beat Saber");
    assert.equal(h.doStorage.alarmAt, h.now() + CLEAR_RETRY_BASE_MS);

    ctrl = h.makeController();
    h.advance(CLEAR_RETRY_BASE_MS);
    await ctrl.onAlarm();
    await h.flush();
    assert.equal(h.doStorage.alarmAt, h.now() + CLEAR_RETRY_BASE_MS * 2);

    h.advance(CLEAR_RETRY_BASE_MS * 2);
    await ctrl.onAlarm();
    await h.flush();
    assert.equal((await questMirror.get())?.playing, null);
    assert.equal(h.doStorage.alarmAt, null);

    // 清零重试挂起期间用户重回前台：新前台状态抵消旧清理。
    h.advance(5_000);
    await ctrl.onMessage(pub, JSON.stringify({ type: "presence", data: { active: true } }));
    await h.flush();
    h.failNextQuestCommits(1, "temporary fail");
    h.advance(1_000);
    await ctrl.onMessage(pub, JSON.stringify({ type: "presence", data: { active: false } }));
    await h.flush();
    assert.ok(h.doStorage.alarmAt !== null);

    h.advance(500);
    await ctrl.onMessage(pub, JSON.stringify({ type: "presence", data: { active: true } }));
    await h.flush();
    assert.equal((await questMirror.get())?.playing?.name, "Beat Saber");
    assert.equal(h.doStorage.alarmAt, h.now() + PUBLISHER_SILENCE_MS);

    // 后台帧心跳与紧随其后的退场清零串行排布，旧心跳不能覆盖清零。
    h.advance(5_000);
    await ctrl.onMessage(pub, sessionStartMsg("hb-vs-clear", h.now()));
    await h.flush();
    h.advance(QUEST_FRAME_HEARTBEAT_MS + 1_000);
    await ctrl.onMessage(pub, makePoseBatch(1, 21.0, 21.05, h.now()));
    await ctrl.onMessage(pub, JSON.stringify({ type: "presence", data: { active: false } }));
    await h.flush();
    assert.equal((await questMirror.get())?.playing, null);
    assert.equal(h.doStorage.alarmAt, null);

    // 持续失败达上限后受限停止并删除闹钟。
    await ctrl.onMessage(pub, JSON.stringify({ type: "presence", data: { active: true } }));
    await h.flush();
    h.failNextQuestCommits(CLEAR_RETRY_MAX_ATTEMPTS + 2, "permanent failure");
    h.advance(1_000);
    await ctrl.onMessage(pub, JSON.stringify({ type: "presence", data: { active: false } }));
    for (let i = 0; i < CLEAR_RETRY_MAX_ATTEMPTS; i++) {
      if (h.doStorage.alarmAt === null) break;
      h.advance(h.doStorage.alarmAt - h.now());
      await ctrl.onAlarm();
    }
    assert.equal(h.doStorage.alarmAt, null);
    assert.deepEqual([...h.doStorage.values.keys()], ["quest-lifecycle"]);
  } finally {
    installTestStorage(null);
  }
});

test("M1 非阻塞：慢 StateHub RPC 不阻塞 presence/session_start 与实时姿态批，保序且不丢最后一条", async () => {
  const h = createBeatSaberHarness();
  installTestStorage(h.stateStorage);
  try {
    const ctrl = h.makeController();
    const viewer = h.addSocket("viewer");
    await ctrl.onWatchConnect(viewer);

    const pub = h.addSocket("publisher");
    await ctrl.onIngestConnect(pub);

    // 阻塞首次 StateHub RPC，验证 presence(true)、session_start 与 5 个姿态批立即处理并广播，不队头阻塞。
    const releaseFirst = h.blockNextQuestCommit();
    await ctrl.onMessage(pub, JSON.stringify({ type: "presence", data: { active: true } }));
    h.advance(10);
    await ctrl.onMessage(pub, sessionStartMsg("slow-1", h.now(), { songName: "Slow Song 1" }));
    for (let seq = 1; seq <= 5; seq++) {
      h.advance(50);
      await ctrl.onMessage(pub, makePoseBatch(seq, seq * 0.05, seq * 0.05 + 0.04, h.now()));
    }
    assert.equal(viewer.sentBinary.length, 5);
    assert.equal(decodePoseBatch(viewer.sentBinary.at(-1)!)?.seq, 5);

    // 慢 RPC 仍在途时连续切歌：跳过过期中间态，最后一条 slow-2 绝不丢失。
    h.advance(50);
    await ctrl.onMessage(pub, JSON.stringify({
      type: "state",
      data: { sessionId: "slow-1", type: "end", songTime: 1, atMs: h.now(), reason: "clear" },
    }));
    h.advance(50);
    await ctrl.onMessage(pub, sessionStartMsg("slow-2", h.now(), { songName: "Slow Song 2" }));
    assert.equal(h.questCommits.length, 1);

    const releaseSecond = h.blockNextQuestCommit();
    releaseFirst();
    await sleep(10);
    assert.equal(h.questCommits.length, 2);
    assert.equal(h.questCommits[1]?.presence.playing?.details, "Slow Song 2");

    // 慢提交期间收到退出：立即返回并挂退场清理，待在途 RPC 完成后严格按序清零并删闹钟。
    h.advance(50);
    await ctrl.onMessage(pub, JSON.stringify({ type: "presence", data: { active: false } }));
    releaseSecond();
    await h.flush();
    assert.equal(h.questCommits.length, 3);
    assert.equal(h.questCommits[2]?.presence.playing, null);
    assert.equal((await questMirror.get())?.playing, null);
    assert.equal(h.doStorage.alarmAt, null);
  } finally {
    installTestStorage(null);
  }
});

test("M4 与 L1：重连首条 notes 清 grace 并续闹钟；hydration 失败可恢复；新观众不重复收 viewers", async () => {
  const h = createBeatSaberHarness();
  installTestStorage(h.stateStorage);
  try {
    // L1: hydration 读失败时清失败 promise，允许后续调用正常恢复。
    const ctrl = h.makeController();
    h.doStorage.failNextGets(1, "sqlite read hiccup");
    const v1 = h.addSocket("viewer");
    await assert.rejects(ctrl.onWatchConnect(v1), /sqlite read hiccup/);

    // 第二次接入正常完成 hydration；v1 只收 snapshot（含 viewers:1），不重复收 viewers。
    await ctrl.onWatchConnect(v1);
    assert.equal(v1.sentJson.length, 1);
    assert.equal((v1.sentJson[0] as RoomBroadcastMessage).type, "snapshot");
    assert.equal((v1.sentJson[0] as Extract<RoomBroadcastMessage, { type: "snapshot" }>).data.stats.viewers, 1);

    // v2 接入：v2 只收 snapshot（viewers:2），不重复收 viewers；v1 收到 viewers:2。
    const v2 = h.addSocket("viewer");
    await ctrl.onWatchConnect(v2);
    assert.equal(v2.sentJson.length, 1);
    assert.equal((v2.sentJson[0] as RoomBroadcastMessage).type, "snapshot");
    assert.equal((v2.sentJson[0] as Extract<RoomBroadcastMessage, { type: "snapshot" }>).data.stats.viewers, 2);
    assert.deepEqual((v1.sentJson.at(-1) as Extract<RoomBroadcastMessage, { type: "viewers" }>).data.viewers, 2);

    // v2 断开：v1 收到 viewers:1。
    await ctrl.onClose(v2, 1000);
    assert.deepEqual((v1.sentJson.at(-1) as Extract<RoomBroadcastMessage, { type: "viewers" }>).data.viewers, 1);

    // M4: 发布者断线挂 grace 后重连，首条合法消息是 notes，必须消解 grace、持久化并把闹钟改到 silence 窗口。
    const pub1 = h.addSocket("publisher");
    await ctrl.onIngestConnect(pub1);
    await ctrl.onMessage(pub1, JSON.stringify({ type: "presence", data: { active: true } }));
    await ctrl.onMessage(pub1, sessionStartMsg("notes-grace", h.now()));
    await h.flush();

    h.advance(1_000);
    await ctrl.onClose(pub1, 1006);
    assert.equal(h.doStorage.alarmAt, h.now() + RECONNECT_GRACE_MS);

    const pub2 = h.addSocket("publisher");
    h.advance(1_000);
    await ctrl.onIngestConnect(pub2);
    await ctrl.onMessage(pub2, JSON.stringify({
      type: "notes",
      data: {
        sessionId: "notes-grace",
        seq: 1,
        sentAtMs: h.now(),
        notes: [{ id: 1, t: 4.0, st: 4.0, et: 0, x: 1, y: 0, c: 0, d: 1, sc: 115, pre: 70, post: 30, acc: 15, spd: 18, td: 0, br: "", cp: [0, 1, 0], finalized: true }],
      },
    }));
    await h.flush();
    assert.equal(h.doStorage.alarmAt, h.now() + PUBLISHER_SILENCE_MS);
    const saved = await h.doStorage.get<{ graceUntil: number | null }>("quest-lifecycle");
    assert.equal(saved?.graceUntil, null);

    h.advance(RECONNECT_GRACE_MS + 1_000);
    await ctrl.onAlarm();
    await h.flush();
    assert.equal(ctrl.room.getStatus(), "live");
    assert.equal((await questMirror.get())?.playing?.name, "Beat Saber");
  } finally {
    installTestStorage(null);
  }
});

test("旧客户端仅 JSON ping 不能无限续在玩，真实 pause 搭配 20s presence 心跳正常保活", async () => {
  const h = createBeatSaberHarness();
  installTestStorage(h.stateStorage);
  try {
    const ctrl = h.makeController();

    // 旧 v2 客户端（无 presence）：开曲后仅每 20s 发 JSON ping，超 silence 窗必须断开并清零。
    const oldLive = h.addSocket("publisher");
    await ctrl.onIngestConnect(oldLive);
    await ctrl.onMessage(oldLive, sessionStartMsg("old-ping-live", h.now()));
    await h.flush();
    for (let i = 1; i <= 3; i++) {
      h.advance(20_000);
      await ctrl.onMessage(oldLive, JSON.stringify({ type: "ping", t: i }));
      assert.equal((oldLive.sentJson.at(-1) as { type?: string }).type, "pong");
    }
    await ctrl.onAlarm();
    await h.flush();
    assert.equal(oldLive.closed, true);
    assert.equal(oldLive.closeCode, 1001);
    assert.equal((await questMirror.get())?.playing, null);
    assert.equal(h.doStorage.alarmAt, null);

    // 旧客户端卡在 pause 仅发 JSON ping 同样不能无限续在玩。
    const oldPaused = h.addSocket("publisher");
    await ctrl.onIngestConnect(oldPaused);
    await ctrl.onMessage(oldPaused, sessionStartMsg("old-ping-paused", h.now()));
    await ctrl.onMessage(oldPaused, JSON.stringify({
      type: "state",
      data: { sessionId: "old-ping-paused", type: "pause", songTime: 5, atMs: h.now() },
    }));
    await h.flush();
    for (let i = 1; i <= 3; i++) {
      h.advance(20_000);
      await ctrl.onMessage(oldPaused, JSON.stringify({ type: "ping", t: 100 + i }));
    }
    await ctrl.onAlarm();
    await h.flush();
    assert.equal(oldPaused.closed, true);
    assert.equal((await questMirror.get())?.playing, null);

    // 真实 pause 搭配 20s presence(true) 前台心跳：超过两倍 silence 窗仍稳态保活且不误清。
    const realPub = h.addSocket("publisher");
    await ctrl.onIngestConnect(realPub);
    const t0 = h.now();
    await ctrl.onMessage(realPub, JSON.stringify({ type: "presence", data: { active: true } }));
    await ctrl.onMessage(realPub, sessionStartMsg("real-paused", h.now()));
    await ctrl.onMessage(realPub, JSON.stringify({
      type: "state",
      data: { sessionId: "real-paused", type: "pause", songTime: 12, atMs: h.now() },
    }));
    await h.flush();

    for (let i = 0; i < 6; i++) {
      h.advance(20_000);
      await ctrl.onMessage(realPub, JSON.stringify({ type: "presence", data: { active: true } }));
      await ctrl.onAlarm();
      await h.flush();
    }
    assert.equal(realPub.closed, false);
    assert.equal(ctrl.room.getStatus(), "paused");
    assert.equal((await questMirror.get())?.playing?.details, "Yoru ni Kakeru");
    assert.equal((await questMirror.get())?.playing?.startedAt, t0);
  } finally {
    installTestStorage(null);
  }
});
