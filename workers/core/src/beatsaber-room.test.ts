import assert from "node:assert/strict";
import test from "node:test";

import {
  BEATSABER_INGEST_INTERNAL_PATH,
  BEATSABER_LIVE_PATH,
  BINARY_KIND_POSE_BATCH,
  BINARY_KIND_POSE_CATCHUP,
  FRAME_STRIDE,
  LIVE_PROTOCOL_VERSION,
  decodePoseBatch,
  encodePoseBatch,
  type RoomBroadcastMessage,
} from "@shared/beatsaber-protocol";
import { preparePlaystationReport } from "@shared/ingest/playstation";
import type { PreparedQuestReport } from "@shared/ingest/quest";
import type { LiveEvent } from "@shared/live-events";
import { questMirror, questNow } from "@shared/quest";
import { withRequestState } from "@shared/request-state";
import { FakeStorage, installTestStorage } from "@shared/testing/fake-storage";

import {
  BeatSaberRoomController,
  ENDED_SESSION_LINGER_MS,
  PUBLISHER_SILENCE_MS,
  QUEST_FRAME_HEARTBEAT_MS,
  QUEST_HEARTBEAT_MIN_MS,
  RECONNECT_GRACE_MS,
  rejectBeatSaberIngestRequest,
  rejectBeatSaberWatchRequest,
  type LifecycleStorage,
  type RoomSocket,
  type SocketTag,
} from "./beatsaber-controller";
import { BEAT_SABER_COVER_URL } from "./beatsaber-quest";
import { collectIngestEffects, dispatchIngestEffects } from "./ingest-effects";
import { requestStore, type Env } from "./runtime";
import { commitPreparedPlaystationReport } from "./stores/playstation";
import { commitPreparedQuestReport } from "./stores/quest";
import { immediatePurgeHub } from "./testing/ingest-harness";
import { closed, open } from "./testing/pulse-ingest-harness";

const VALID_JPEG_COVER = `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString("base64")}`;

class FakeRoomSocket implements RoomSocket {
  readonly tag: SocketTag;
  readonly sentJson: unknown[] = [];
  readonly sentBinary: Uint8Array[] = [];
  closed = false;
  closeCode?: number;
  closeReason?: string;
  private attachment: unknown = null;

  constructor(tag: SocketTag) {
    this.tag = tag;
  }

  send(data: string | ArrayBuffer | Uint8Array): void {
    if (this.closed) throw new Error("Socket closed");
    if (typeof data === "string") {
      this.sentJson.push(JSON.parse(data));
    } else {
      this.sentBinary.push(data instanceof Uint8Array ? new Uint8Array(data) : new Uint8Array(data));
    }
  }

  close(code?: number, reason?: string): void {
    this.closed = true;
    this.closeCode = code;
    this.closeReason = reason;
  }

  serializeAttachment(value: unknown): void {
    this.attachment = structuredClone(value);
  }

  deserializeAttachment(): unknown {
    return structuredClone(this.attachment);
  }
}

class FakeDoStorage implements LifecycleStorage {
  readonly values = new Map<string, unknown>();
  alarmAt: number | null = null;
  alarmWrites = 0;

  async get<T>(key: string): Promise<T | undefined> {
    const val = this.values.get(key);
    return val === undefined ? undefined : (structuredClone(val) as T);
  }

  async put(key: string, value: unknown): Promise<void> {
    this.values.set(key, structuredClone(value));
  }

  async getAlarm(): Promise<number | null> {
    return this.alarmAt;
  }

  async setAlarm(scheduledTime: number): Promise<void> {
    this.alarmAt = scheduledTime;
    this.alarmWrites += 1;
  }

  async deleteAlarm(): Promise<void> {
    this.alarmAt = null;
  }
}

function makePoseBatch(seq: number, tStart: number, tEnd: number, sentAtMs: number): Uint8Array {
  const frames = new Float32Array(FRAME_STRIDE * 2);
  frames[0] = tStart;
  frames[1] = 90;
  frames[5] = 1;
  frames[12] = 1;
  frames[19] = 1;
  frames[FRAME_STRIDE] = tEnd;
  frames[FRAME_STRIDE + 1] = 90;
  frames[FRAME_STRIDE + 5] = 1;
  frames[FRAME_STRIDE + 12] = 1;
  frames[FRAME_STRIDE + 19] = 1;
  return encodePoseBatch({ seq, tStart, tEnd, sentAtMs, frames });
}

function sessionStartMsg(sessionId: string, now: number, extraSong: Record<string, unknown> = {}) {
  return JSON.stringify({
    type: "session_start",
    data: {
      version: LIVE_PROTOCOL_VERSION,
      sessionId,
      chunkDurationMs: 50,
      transport: "ws",
      startedAtMs: now,
      player: { name: "lyjw", height: 1.75, leftHanded: false },
      song: {
        hash: "DEADBEEF01234567",
        audioHash: "STRIP_ME",
        mapUrl: "/local/secret.zip",
        songName: "Yoru ni Kakeru",
        artist: "YOASOBI",
        mapper: "Mapper",
        difficulty: "ExpertPlus",
        mode: "Standard",
        bpm: 130,
        njs: 18,
        jumpDistance: 18,
        durationSec: 200,
        cover: VALID_JPEG_COVER,
        ...extraSong,
      },
      environment: {
        environmentName: "DefaultEnvironment",
        chart: {
          colorNotes: [{ b: 2, x: 1, y: 0, c: 0, d: 1 }],
          obstacles: [{ b: 4, x: 0, y: 0, d: 1, w: 1, h: 4 }],
        },
      },
    },
  });
}

function createHarness(initialNow = 1_800_000_000_000) {
  let clock = initialNow;
  let idSeq = 0;
  const doStorage = new FakeDoStorage();
  const stateStorage = new FakeStorage();
  const sockets: FakeRoomSocket[] = [];
  const pending: Promise<unknown>[] = [];
  const liveEvents: LiveEvent[] = [];
  const invalidatedTags: string[][] = [];
  const questCommits: PreparedQuestReport[] = [];

  const env = {
    LIVE_PUSH: {
      idFromName: () => "global-apac",
      get: () => ({
        broadcast: async (raw: string) => {
          liveEvents.push(JSON.parse(raw) as LiveEvent);
        },
      }),
    },
    SITE_CACHE: {
      invalidate: async (tags: readonly string[]) => {
        invalidatedTags.push([...tags]);
      },
    },
    STATE: immediatePurgeHub(),
  } as unknown as Env;

  async function runInScope<T>(work: () => Promise<T>): Promise<T> {
    return requestStore.run(
      { env, ctx: { waitUntil: (promise) => { pending.push(promise); } } },
      () => withRequestState(work),
    );
  }

  async function commitQuest(command: PreparedQuestReport): Promise<void> {
    questCommits.push(structuredClone(command));
    await runInScope(async () => {
      const collected = await collectIngestEffects(() => commitPreparedQuestReport(command));
      assert.equal(collected.ok, true, collected.ok ? "" : collected.error);
      await dispatchIngestEffects(collected.effects);
    });
  }

  const makeController = (opts: { maxViewers?: number } = {}) => new BeatSaberRoomController({
    runtime: {
      getSockets: (tag?: SocketTag) => sockets.filter((s) => !s.closed && (!tag || s.tag === tag)),
      waitUntil: (promise) => { pending.push(promise); },
      randomId: () => `sock-${++idSeq}`,
    },
    storage: doStorage,
    commitQuest,
    now: () => clock,
    ...opts,
  });

  async function flush() {
    while (pending.length) {
      const batch = pending.splice(0, pending.length);
      await Promise.all(batch);
    }
  }

  function addSocket(tag: SocketTag): FakeRoomSocket {
    const ws = new FakeRoomSocket(tag);
    sockets.push(ws);
    return ws;
  }

  return {
    doStorage,
    stateStorage,
    liveEvents,
    invalidatedTags,
    questCommits,
    makeController,
    addSocket,
    flush,
    runInScope,
    now: () => clock,
    advance: (ms: number) => { clock += ms; },
  };
}

test("入口守卫严格校验公开 /api/beatsaber/live 与私有 StateCore /quest", () => {
  const env = { ALLOWED_ORIGINS: "https://lyjw.me,https://*.preview.lyjw.dev" };
  const ws = { Upgrade: "websocket" };

  assert.equal(rejectBeatSaberWatchRequest(new Request(`https://lyjw.me${BEATSABER_LIVE_PATH}`, { method: "POST", headers: { ...ws, Origin: "https://lyjw.me" } }), env)?.status, 405);
  assert.equal(rejectBeatSaberWatchRequest(new Request(`https://lyjw.me${BEATSABER_LIVE_PATH}`, { method: "OPTIONS", headers: { Origin: "https://lyjw.me" } }), env)?.status, 405);
  assert.equal(rejectBeatSaberWatchRequest(new Request(`https://lyjw.me${BEATSABER_LIVE_PATH}?room=x`, { headers: { ...ws, Origin: "https://lyjw.me" } }), env)?.status, 400);
  assert.equal(rejectBeatSaberWatchRequest(new Request(`https://lyjw.me${BEATSABER_LIVE_PATH}?`, { headers: { ...ws, Origin: "https://lyjw.me" } }), env)?.status, 400);
  assert.equal(rejectBeatSaberWatchRequest(new Request(`https://lyjw.me${BEATSABER_LIVE_PATH}`, { headers: { ...ws, Origin: "https://evil.invalid" } }), env)?.status, 403);
  assert.equal(rejectBeatSaberWatchRequest(new Request(`https://lyjw.me${BEATSABER_LIVE_PATH}`, { headers: ws }), env)?.status, 403);
  assert.equal(rejectBeatSaberWatchRequest(new Request(`https://lyjw.me${BEATSABER_LIVE_PATH}`, { headers: { Origin: "https://lyjw.me" } }), env)?.status, 426);
  assert.equal(rejectBeatSaberWatchRequest(new Request(`https://lyjw.me${BEATSABER_LIVE_PATH}`, { headers: { ...ws, Origin: "https://lyjw.me" } }), env), null);
  assert.equal(rejectBeatSaberWatchRequest(new Request(`https://foo.preview.lyjw.dev${BEATSABER_LIVE_PATH}`, { headers: { ...ws, Origin: "https://foo.preview.lyjw.dev" } }), env), null);

  assert.equal(rejectBeatSaberIngestRequest(new Request(`https://core${BEATSABER_INGEST_INTERNAL_PATH}`, { method: "POST", headers: ws }))?.status, 405);
  assert.equal(rejectBeatSaberIngestRequest(new Request("https://core/other", { headers: ws }))?.status, 404);
  assert.equal(rejectBeatSaberIngestRequest(new Request(`https://core${BEATSABER_INGEST_INTERNAL_PATH}?role=a`, { headers: ws }))?.status, 400);
  assert.equal(rejectBeatSaberIngestRequest(new Request(`https://core${BEATSABER_INGEST_INTERNAL_PATH}`))?.status, 426);
  assert.equal(rejectBeatSaberIngestRequest(new Request(`https://core${BEATSABER_INGEST_INTERNAL_PATH}`, { headers: ws })), null);
});

test("完整端到端行为：菜单、心跳静默、不每帧写状态、保留 startedAt、观众追帧只读、单曲回菜单、Pulse 互斥与退出清零", async () => {
  const h = createHarness();
  installTestStorage(h.stateStorage);
  try {
    const ctrl = h.makeController();

    // 先让 PlayStation 在线，验证 Pulse 游戏道互斥与交还。
    await h.runInScope(() => commitPreparedPlaystationReport(preparePlaystationReport({
      version: 1,
      presence: { observedAt: h.now() - 60_000, online: true, availability: null, platform: "PS5", lastOnlineAt: null, playing: null },
    }, h.now() - 60_000)));
    await h.flush();

    // 仅建连 TCP 不得断言在玩，且空闲无闹钟。
    const pub = h.addSocket("publisher");
    await ctrl.onIngestConnect(pub);
    await ctrl.onMessage(pub, JSON.stringify({ type: "ping", t: 77 }));
    assert.deepEqual(pub.sentJson.at(-1), { type: "pong", data: { t: 77, serverNowMs: h.now() } });
    assert.equal(h.questCommits.length, 0);
    assert.equal(h.doStorage.alarmAt, null, "空闲建连不得挂常驻定时器");

    // 进前台菜单：提交 Quest Beat Saber，推送 1 次 quest-now，失效 1 次 quest-now 缓存。
    const tStart = h.now();
    await ctrl.onMessage(pub, JSON.stringify({ type: "presence", data: { active: true } }));
    await h.flush();
    assert.equal(h.questCommits.length, 1);
    assert.equal(h.liveEvents.filter((e) => e.type === "quest-now").length, 1);
    assert.deepEqual(h.invalidatedTags, [["quest-now"]]);

    const menuState = questNow(await questMirror.get(), h.now());
    assert.equal(menuState.available, true);
    assert.equal("discordStatus" in menuState, false);
    assert.deepEqual(menuState.playing, {
      name: "Beat Saber",
      platform: "meta_quest",
      details: null,
      state: null,
      startedAt: tStart,
      applicationId: null,
      parentApplicationId: null,
      largeImageUrl: BEAT_SABER_COVER_URL,
    });

    // 短时间重复心跳直接节流，20s 心跳落盘但不重复推首页也不失效缓存。
    h.advance(1_000);
    await ctrl.onMessage(pub, JSON.stringify({ type: "presence", data: { active: true } }));
    assert.equal(h.questCommits.length, 1);

    h.advance(QUEST_HEARTBEAT_MIN_MS + 5_000);
    await ctrl.onMessage(pub, JSON.stringify({ type: "presence", data: { active: true } }));
    await h.flush();
    assert.equal(h.questCommits.length, 2);
    assert.equal(h.liveEvents.filter((e) => e.type === "quest-now").length, 1, "心跳不重复推首页");
    assert.equal(h.invalidatedTags.length, 1, "心跳不失效首页缓存");
    assert.equal((await questMirror.get())?.playing?.startedAt, tStart);

    // Beat Saber 在玩期间 PlayStation 上报在线不得截断 Pulse 游戏道。
    await h.runInScope(() => commitPreparedPlaystationReport(preparePlaystationReport({
      version: 1,
      presence: { observedAt: h.now(), online: true, availability: null, platform: "PS5", lastOnlineAt: null, playing: null },
    }, h.now())));
    assert.equal((await open(h.stateStorage, "gaming")).title, "Beat Saber");

    // 开曲：保留应用 startedAt，更新 details/state，不失效首屏标签，且绝不把 cover data URL 带入主页。
    h.advance(5_000);
    await ctrl.onMessage(pub, sessionStartMsg("song-1", h.now()));
    await h.flush();
    assert.equal(h.questCommits.length, 3);
    assert.equal(h.invalidatedTags.length, 1, "菜单进单曲不失效首屏标签");
    const playingSong = (await questMirror.get())?.playing;
    assert.equal(playingSong?.startedAt, tStart);
    assert.equal(playingSong?.details, "Yoru ni Kakeru");
    assert.equal(playingSong?.state, "ExpertPlus");
    assert.equal(playingSong?.largeImageUrl, BEAT_SABER_COVER_URL);

    // 连发 100 批 50ms 位姿帧（共 5s）：绝不每帧写 StateHub，闹钟也不反复重写。
    const commitsBeforeFrames = h.questCommits.length;
    const alarmWritesBeforeFrames = h.doStorage.alarmWrites;
    for (let seq = 1; seq <= 100; seq++) {
      h.advance(50);
      await ctrl.onMessage(pub, makePoseBatch(seq, seq * 0.05, seq * 0.05 + 0.04, h.now()));
    }
    await h.flush();
    assert.equal(h.questCommits.length, commitsBeforeFrames, "高频动作帧不得每帧写状态");
    assert.equal(h.doStorage.alarmWrites, alarmWritesBeforeFrames, "高频动作帧不得反复写闹钟");

    // 跨过 20s 帧流节流窗口后触发一次静默心跳，仍不推 quest-now。
    const eventsBeforeFrameHb = h.liveEvents.filter((e) => e.type === "quest-now").length;
    h.advance(QUEST_FRAME_HEARTBEAT_MS);
    await ctrl.onMessage(pub, makePoseBatch(101, 25, 25.04, h.now()));
    await h.flush();
    assert.equal(h.questCommits.length, commitsBeforeFrames + 1);
    assert.equal(h.liveEvents.filter((e) => e.type === "quest-now").length, eventsBeforeFrameHb);

    // 判定 + 补分 + 墙撞。
    await ctrl.onMessage(pub, JSON.stringify({
      type: "notes",
      data: {
        sessionId: "song-1", seq: 1, sentAtMs: h.now(),
        notes: [{ id: 1, t: 25.0, st: 25.0, et: 0, x: 1, y: 0, c: 0, d: 1, sc: 85, pre: 70, post: 0, acc: 15, spd: 19, td: 0.01, br: "", cp: [0, 1, 0], finalized: false }],
        walls: [{ wallID: 3, time: 25.1, energy: 0.7 }],
      },
    }));
    await ctrl.onMessage(pub, JSON.stringify({
      type: "notes",
      data: { sessionId: "song-1", seq: 2, sentAtMs: h.now(), notePatches: [{ id: 1, sc: 115, post: 30, acc: 15, finalized: true }] },
    }));

    // 新观众中途加入：拿到 snapshot（含 chart/cover/全量已结算 notes/walls，无 audioHash/mapUrl）+ kind=2 追帧。
    const viewer = h.addSocket("viewer");
    await ctrl.onWatchConnect(viewer);
    const snap = viewer.sentJson[0] as Extract<RoomBroadcastMessage, { type: "snapshot" }>;
    assert.equal(snap.type, "snapshot");
    assert.equal(snap.data.status, "live");
    assert.equal(snap.data.session?.song.cover, VALID_JPEG_COVER);
    assert.equal("audioHash" in (snap.data.session?.song ?? {}), false);
    assert.equal("mapUrl" in (snap.data.session?.song ?? {}), false);
    assert.equal(snap.data.session?.environment.chart?.colorNotes?.length, 1);
    assert.equal(snap.data.notes[0]?.sc, 115);
    assert.equal(snap.data.notes[0]?.finalized, true);
    assert.equal(snap.data.walls.length, 1);
    assert.equal(viewer.sentBinary.length, 1);
    assert.equal(decodePoseBatch(viewer.sentBinary[0])?.kind, BINARY_KIND_POSE_CATCHUP);

    // 观众只读：ping 回 pong，写入与二进制全忽略。
    await ctrl.onMessage(viewer, JSON.stringify({ type: "ping", t: 999 }));
    assert.deepEqual(viewer.sentJson.at(-1), { type: "pong", data: { t: 999, serverNowMs: h.now() } });
    await ctrl.onMessage(viewer, JSON.stringify({ type: "presence", data: { active: false } }));
    await ctrl.onMessage(viewer, JSON.stringify({ type: "state", data: { sessionId: "song-1", type: "end", songTime: 30, atMs: h.now(), reason: "quit" } }));
    await ctrl.onMessage(viewer, makePoseBatch(200, 30, 30.04, h.now()));
    assert.equal(ctrl.room.getStatus(), "live");
    assert.equal((await questMirror.get())?.playing?.name, "Beat Saber");

    // 直播实时转发 kind=1 二进制帧。
    await ctrl.onMessage(pub, makePoseBatch(102, 25.05, 25.09, h.now()));
    assert.equal(decodePoseBatch(viewer.sentBinary.at(-1)!)?.kind, BINARY_KIND_POSE_BATCH);

    // 单曲结束：清掉动作帧缓冲，Quest 仍保持在玩（回菜单、保留 startedAt），不失效首屏标签。
    h.advance(1_000);
    await ctrl.onMessage(pub, JSON.stringify({
      type: "state",
      data: { sessionId: "song-1", type: "end", songTime: 26, atMs: h.now(), reason: "clear", finalScore: 54321 },
    }));
    await h.flush();
    assert.equal(ctrl.room.getStatus(), "ended");
    assert.equal(ctrl.room.buildCatchupPoseBatch(), null);
    assert.equal(h.invalidatedTags.length, 1);
    const backToMenu = (await questMirror.get())?.playing;
    assert.equal(backToMenu?.name, "Beat Saber");
    assert.equal(backToMenu?.details, null);
    assert.equal(backToMenu?.state, null);
    assert.equal(backToMenu?.startedAt, tStart);

    // 停留超过 linger 后闹钟清掉已结束单曲的谱面内存，同时 Quest 仍在菜单。
    h.advance(ENDED_SESSION_LINGER_MS);
    await ctrl.onAlarm();
    assert.equal(ctrl.room.getStatus(), "idle");
    assert.equal(ctrl.room.getSession(), null);
    assert.equal((await questMirror.get())?.playing?.name, "Beat Saber");

    // 明确退后台/退出：清 Quest playing=null，失效首屏标签，Pulse 交还 PlayStation，且删除闹钟！
    h.advance(2_000);
    await ctrl.onMessage(pub, JSON.stringify({ type: "presence", data: { active: false } }));
    await h.flush();
    assert.equal((await questMirror.get())?.playing, null);
    assert.deepEqual(h.invalidatedTags, [["quest-now"], ["quest-now"]]);
    assert.equal((await open(h.stateStorage, "gaming")).state, "online");
    assert.ok((await closed(h.stateStorage, "gaming")).some((row) => row.titleId === "quest:Beat Saber"));
    assert.equal(h.doStorage.alarmAt, null, "退出回空闲后不得保留常驻定时器");

    // 确认 DO 存储里从未落盘任何原始动作帧或谱面。
    assert.deepEqual([...h.doStorage.values.keys()], ["quest-lifecycle"]);
  } finally {
    installTestStorage(null);
  }
});

test("单写顶替旧发布者：旧连接异步 close 与迟到消息绝不误清新会话", async () => {
  const h = createHarness();
  installTestStorage(h.stateStorage);
  try {
    const ctrl = h.makeController();
    const t0 = h.now();

    const pub1 = h.addSocket("publisher");
    await ctrl.onIngestConnect(pub1);
    await ctrl.onMessage(pub1, JSON.stringify({ type: "presence", data: { active: true } }));
    await ctrl.onMessage(pub1, sessionStartMsg("song-takeover", h.now()));
    await ctrl.onMessage(pub1, makePoseBatch(1, 1.0, 1.05, h.now()));
    await h.flush();

    // 新连接顶替旧连接：旧连接以 4000 关闭并标记 superseded。
    h.advance(500);
    const pub2 = h.addSocket("publisher");
    await ctrl.onIngestConnect(pub2);
    assert.equal(pub1.closed, true);
    assert.equal(pub1.closeCode, 4000);

    // 旧连接触发异步 close 与迟到 presence:false 均被忽略。
    await ctrl.onClose(pub1, 4000);
    await ctrl.onMessage(pub1, JSON.stringify({ type: "presence", data: { active: false } }));
    await h.flush();
    assert.equal(ctrl.room.getStatus(), "live");
    assert.equal((await questMirror.get())?.playing?.name, "Beat Saber");

    // 新连接重发同一 sessionId 无缝接续，startedAt 保留。
    h.advance(500);
    await ctrl.onMessage(pub2, sessionStartMsg("song-takeover", h.now()));
    await ctrl.onMessage(pub2, makePoseBatch(2, 1.05, 1.1, h.now()));
    await h.flush();
    assert.equal(ctrl.room.getStatus(), "live");
    assert.equal((await questMirror.get())?.playing?.startedAt, t0);
  } finally {
    installTestStorage(null);
  }
});

test("断线重连保护与超时清除，以及跨休眠恢复状态与观众计数", async () => {
  const h = createHarness();
  installTestStorage(h.stateStorage);
  try {
    let ctrl = h.makeController();
    const t0 = h.now();

    const viewer = h.addSocket("viewer");
    await ctrl.onWatchConnect(viewer);

    const pub = h.addSocket("publisher");
    await ctrl.onIngestConnect(pub);
    await ctrl.onMessage(pub, JSON.stringify({ type: "presence", data: { active: true } }));
    await h.flush();

    // 模拟 DO 休眠后新建实例：菜单心跳恢复 appStartedAt 且不重复推 quest-now。
    ctrl = h.makeController();
    h.advance(QUEST_HEARTBEAT_MIN_MS + 5_000);
    const eventsBefore = h.liveEvents.filter((e) => e.type === "quest-now").length;
    await ctrl.onMessage(pub, JSON.stringify({ type: "presence", data: { active: true } }));
    await h.flush();
    assert.equal((await questMirror.get())?.playing?.startedAt, t0);
    assert.equal(h.liveEvents.filter((e) => e.type === "quest-now").length, eventsBefore);

    // 模拟意外断线 -> 进入 12s 宽限；宽限内重连并发 presence:true 保留 startedAt。
    h.advance(1_000);
    await ctrl.onClose(pub, 1006);
    assert.equal(h.doStorage.alarmAt, h.now() + RECONNECT_GRACE_MS);

    const pubReconnected = h.addSocket("publisher");
    h.advance(3_000);
    await ctrl.onIngestConnect(pubReconnected);
    await ctrl.onMessage(pubReconnected, JSON.stringify({ type: "presence", data: { active: true } }));
    await ctrl.onMessage(pubReconnected, sessionStartMsg("song-drop", h.now()));
    await h.flush();
    assert.equal((await questMirror.get())?.playing?.startedAt, t0);

    // 再次意外断线，且宽限期间只建了一个空 TCP 连接（不发 presence/session_start）。
    h.advance(1_000);
    await ctrl.onClose(pubReconnected, 1006);
    const graceAt = h.doStorage.alarmAt!;
    const silentTcp = h.addSocket("publisher");
    h.advance(2_000);
    await ctrl.onIngestConnect(silentTcp);
    assert.equal(h.doStorage.alarmAt, graceAt, "空 TCP 建连不得取消或推后断线宽限");

    // 模拟 DO 休眠后闹钟到点唤醒：清 Quest 为 null 并删除闹钟；观众数仍从 surviving sockets 恢复。
    ctrl = h.makeController();
    h.advance(RECONNECT_GRACE_MS);
    await ctrl.onAlarm();
    await h.flush();
    assert.equal((await questMirror.get())?.playing, null);
    assert.equal(h.doStorage.alarmAt, null);
    assert.equal(ctrl.room.getSnapshot(h.now()).stats.viewers, 1);

    // 空闲期间观众连接/断开不设任何定时器。
    const viewer2 = h.addSocket("viewer");
    await ctrl.onWatchConnect(viewer2);
    assert.equal(h.doStorage.alarmAt, null);
    await ctrl.onClose(viewer2, 1000);
    assert.equal(h.doStorage.alarmAt, null);
  } finally {
    installTestStorage(null);
  }
});

test("旧版 v2 无 presence 通过 session_start 开始，静默超时与暂停休眠均可自愈", async () => {
  const h = createHarness();
  installTestStorage(h.stateStorage);
  try {
    let ctrl = h.makeController();
    const pub = h.addSocket("publisher");
    await ctrl.onIngestConnect(pub);

    // 无 presence 直接 session_start。
    await ctrl.onMessage(pub, sessionStartMsg("legacy-v2", h.now()));
    await h.flush();
    assert.equal((await questMirror.get())?.playing?.name, "Beat Saber");

    // 模拟暂停后 DO 休眠丢失内存会话：resume 触发 1012 引导重连，同时挂宽限保住 Quest。
    ctrl = h.makeController();
    h.advance(10_000);
    await ctrl.onMessage(pub, JSON.stringify({
      type: "state",
      data: { sessionId: "legacy-v2", type: "resume", songTime: 10, atMs: h.now() },
    }));
    assert.equal(pub.closed, true);
    assert.equal(pub.closeCode, 1012);
    assert.equal((await questMirror.get())?.playing?.name, "Beat Saber");
    assert.ok(h.doStorage.alarmAt !== null);

    // 新连接接上后模拟半开静默超时（60s 无任何消息）：闹钟关闭僵死连接并清除 Quest。
    const pub2 = h.addSocket("publisher");
    await ctrl.onIngestConnect(pub2);
    await ctrl.onMessage(pub2, sessionStartMsg("legacy-v2-2", h.now()));
    await h.flush();

    h.advance(PUBLISHER_SILENCE_MS);
    await ctrl.onAlarm();
    await h.flush();
    assert.equal(pub2.closed, true);
    assert.equal(pub2.closeCode, 1001);
    assert.equal((await questMirror.get())?.playing, null);
    assert.equal(h.doStorage.alarmAt, null);
  } finally {
    installTestStorage(null);
  }
});

test("观众数上限受保护", async () => {
  const h = createHarness();
  const ctrl = h.makeController({ maxViewers: 2 });
  assert.equal(ctrl.canAcceptViewer(), true);
  await ctrl.onWatchConnect(h.addSocket("viewer"));
  await ctrl.onWatchConnect(h.addSocket("viewer"));
  assert.equal(ctrl.canAcceptViewer(), false);
});
