import assert from "node:assert/strict";
import test from "node:test";

import {
  BEATSABER_INGEST_INTERNAL_PATH,
  BEATSABER_LIVE_PATH,
  BINARY_KIND_POSE_BATCH,
  BINARY_KIND_POSE_CATCHUP,
  decodePoseBatch,
  type RoomBroadcastMessage,
} from "@shared/beatsaber-protocol";
import { preparePlaystationReport } from "@shared/ingest/playstation";
import { BEAT_SABER_COVER_URL, BEAT_SABER_SONG_COVER_PREFIX, questMirror, questNow } from "@shared/quest";
import { installTestStorage } from "@shared/testing/fake-storage";

import {
  ENDED_SESSION_LINGER_MS,
  PUBLISHER_SILENCE_MS,
  QUEST_FRAME_HEARTBEAT_MS,
  QUEST_HEARTBEAT_MIN_MS,
  RECONNECT_GRACE_MS,
  rejectBeatSaberIngestRequest,
  rejectBeatSaberWatchRequest,
} from "./beatsaber-lifecycle";
import { parseBeatSaberCoverToken } from "./beatsaber-quest";
import { commitPreparedPlaystationReport } from "./stores/playstation";
import {
  VALID_JPEG_COVER,
  createBeatSaberHarness,
  makePoseBatch,
  sessionStartMsg,
} from "./testing/beatsaber-harness";
import { closed, open } from "./testing/pulse-ingest-harness";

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
  const h = createBeatSaberHarness();
  installTestStorage(h.stateStorage);
  try {
    const ctrl = h.makeController();

    await h.runInScope(() => commitPreparedPlaystationReport(preparePlaystationReport({
      version: 1,
      presence: { observedAt: h.now() - 60_000, online: true, availability: null, platform: "PS5", lastOnlineAt: null, playing: null },
    }, h.now() - 60_000)));
    await h.flush();

    const pub = h.addSocket("publisher");
    await ctrl.onIngestConnect(pub);
    await ctrl.onMessage(pub, JSON.stringify({ type: "ping", t: 77 }));
    assert.deepEqual(pub.sentJson.at(-1), { type: "pong", data: { t: 77, serverNowMs: h.now() } });
    assert.equal(h.questCommits.length, 0);
    assert.equal(h.doStorage.alarmAt, null);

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

    h.advance(1_000);
    await ctrl.onMessage(pub, JSON.stringify({ type: "presence", data: { active: true } }));
    assert.equal(h.questCommits.length, 1);

    h.advance(QUEST_HEARTBEAT_MIN_MS + 5_000);
    await ctrl.onMessage(pub, JSON.stringify({ type: "presence", data: { active: true } }));
    await h.flush();
    assert.equal(h.questCommits.length, 2);
    assert.equal(h.liveEvents.filter((e) => e.type === "quest-now").length, 1);
    assert.equal(h.invalidatedTags.length, 1);
    assert.equal((await questMirror.get())?.playing?.startedAt, tStart);

    await h.runInScope(() => commitPreparedPlaystationReport(preparePlaystationReport({
      version: 1,
      presence: { observedAt: h.now(), online: true, availability: null, platform: "PS5", lastOnlineAt: null, playing: null },
    }, h.now())));
    assert.equal((await open(h.stateStorage, "gaming")).title, "Beat Saber");

    h.advance(5_000);
    await ctrl.onMessage(pub, sessionStartMsg("song-1", h.now()));
    await h.flush();
    assert.equal(h.questCommits.length, 3);
    assert.equal(h.invalidatedTags.length, 1);
    const playingSong = (await questMirror.get())?.playing;
    assert.equal(playingSong?.startedAt, tStart);
    assert.equal(playingSong?.details, "Yoru ni Kakeru");
    assert.equal(playingSong?.state, "ExpertPlus");
    assert.ok(playingSong?.largeImageUrl?.startsWith(BEAT_SABER_SONG_COVER_PREFIX));
    const songCoverToken = parseBeatSaberCoverToken(playingSong?.largeImageUrl ?? "");
    assert.ok(songCoverToken);
    assert.equal(playingSong?.largeImageUrl?.startsWith("data:"), false);
    assert.deepEqual(await ctrl.getActiveCover(songCoverToken), new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));

    const commitsBeforeFrames = h.questCommits.length;
    const alarmWritesBeforeFrames = h.doStorage.alarmWrites;
    for (let seq = 1; seq <= 100; seq++) {
      h.advance(50);
      await ctrl.onMessage(pub, makePoseBatch(seq, seq * 0.05, seq * 0.05 + 0.04, h.now()));
    }
    await h.flush();
    assert.equal(h.questCommits.length, commitsBeforeFrames);
    assert.equal(h.doStorage.alarmWrites, alarmWritesBeforeFrames);

    const eventsBeforeFrameHb = h.liveEvents.filter((e) => e.type === "quest-now").length;
    h.advance(QUEST_FRAME_HEARTBEAT_MS);
    await ctrl.onMessage(pub, makePoseBatch(101, 25, 25.04, h.now()));
    await h.flush();
    assert.equal(h.questCommits.length, commitsBeforeFrames + 1);
    assert.equal(h.liveEvents.filter((e) => e.type === "quest-now").length, eventsBeforeFrameHb);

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

    await ctrl.onMessage(viewer, JSON.stringify({ type: "ping", t: 999 }));
    assert.deepEqual(viewer.sentJson.at(-1), { type: "pong", data: { t: 999, serverNowMs: h.now() } });
    await ctrl.onMessage(viewer, JSON.stringify({ type: "presence", data: { active: false } }));
    await ctrl.onMessage(viewer, JSON.stringify({ type: "state", data: { sessionId: "song-1", type: "end", songTime: 30, atMs: h.now(), reason: "quit" } }));
    await ctrl.onMessage(viewer, makePoseBatch(200, 30, 30.04, h.now()));
    assert.equal(ctrl.room.getStatus(), "live");
    assert.equal((await questMirror.get())?.playing?.name, "Beat Saber");

    await ctrl.onMessage(pub, makePoseBatch(102, 25.05, 25.09, h.now()));
    assert.equal(decodePoseBatch(viewer.sentBinary.at(-1)!)?.kind, BINARY_KIND_POSE_BATCH);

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
    assert.equal(backToMenu?.largeImageUrl, BEAT_SABER_COVER_URL);
    assert.equal(backToMenu?.startedAt, tStart);
    assert.equal(await ctrl.getActiveCover(songCoverToken), null);

    h.advance(ENDED_SESSION_LINGER_MS);
    await ctrl.onAlarm();
    assert.equal(ctrl.room.getStatus(), "idle");
    assert.equal(ctrl.room.getSession(), null);
    assert.equal((await questMirror.get())?.playing?.name, "Beat Saber");

    h.advance(2_000);
    await ctrl.onMessage(pub, JSON.stringify({ type: "presence", data: { active: false } }));
    await h.flush();
    assert.equal((await questMirror.get())?.playing, null);
    assert.deepEqual(h.invalidatedTags, [["quest-now"], ["quest-now"]]);
    assert.equal((await open(h.stateStorage, "gaming")).state, "online");
    assert.ok((await closed(h.stateStorage, "gaming")).some((row) => row.titleId === "quest:Beat Saber"));
    assert.equal(h.doStorage.alarmAt, null);
    assert.deepEqual([...h.doStorage.values.keys()], ["quest-lifecycle"]);
  } finally {
    installTestStorage(null);
  }
});

test("单写顶替旧发布者，以及同 sessionId 处于 pause 重连后补发 header + pause/resume", async () => {
  const h = createBeatSaberHarness();
  installTestStorage(h.stateStorage);
  try {
    const ctrl = h.makeController();
    const t0 = h.now();
    const viewer = h.addSocket("viewer");
    await ctrl.onWatchConnect(viewer);

    const pub1 = h.addSocket("publisher");
    await ctrl.onIngestConnect(pub1);
    await ctrl.onMessage(pub1, JSON.stringify({ type: "presence", data: { active: true } }));
    await ctrl.onMessage(pub1, sessionStartMsg("song-paused", h.now()));
    await ctrl.onMessage(pub1, makePoseBatch(1, 1.0, 1.05, h.now()));
    await ctrl.onMessage(pub1, JSON.stringify({
      type: "state",
      data: { sessionId: "song-paused", type: "pause", songTime: 1.05, atMs: h.now() },
    }));
    await h.flush();

    h.advance(500);
    const pub2 = h.addSocket("publisher");
    await ctrl.onIngestConnect(pub2);
    assert.equal(pub1.closed, true);
    assert.equal(pub1.closeCode, 4000);

    await ctrl.onClose(pub1, 4000);
    await ctrl.onMessage(pub1, JSON.stringify({ type: "presence", data: { active: false } }));
    await h.flush();
    assert.equal(ctrl.room.getStatus(), "paused");
    assert.equal((await questMirror.get())?.playing?.name, "Beat Saber");

    const sessionStartsBefore = viewer.sentJson.filter((m) => (m as RoomBroadcastMessage).type === "session_start").length;
    const stateMsgsBefore = viewer.sentJson.filter((m) => (m as RoomBroadcastMessage).type === "state").length;
    h.advance(300);
    await ctrl.onMessage(pub2, sessionStartMsg("song-paused", h.now()));
    await ctrl.onMessage(pub2, JSON.stringify({
      type: "state",
      data: { sessionId: "song-paused", type: "pause", songTime: 1.05, atMs: h.now() },
    }));
    assert.equal(viewer.sentJson.filter((m) => (m as RoomBroadcastMessage).type === "session_start").length, sessionStartsBefore);
    assert.equal(viewer.sentJson.filter((m) => (m as RoomBroadcastMessage).type === "state").length, stateMsgsBefore);
    assert.equal(ctrl.room.getStatus(), "paused");

    h.advance(300);
    await ctrl.onMessage(pub2, JSON.stringify({
      type: "state",
      data: { sessionId: "song-paused", type: "resume", songTime: 1.05, atMs: h.now() },
    }));
    await ctrl.onMessage(pub2, makePoseBatch(2, 1.05, 1.1, h.now()));
    await h.flush();
    assert.equal(ctrl.room.getStatus(), "live");
    assert.equal((await questMirror.get())?.playing?.startedAt, t0);
  } finally {
    installTestStorage(null);
  }
});

test("断线重连宽限、空 TCP 不取消宽限、静默超时与观众上限", async () => {
  const h = createBeatSaberHarness();
  installTestStorage(h.stateStorage);
  try {
    let ctrl = h.makeController({ maxViewers: 2 });
    const t0 = h.now();

    assert.equal(ctrl.canAcceptViewer(), true);
    const v1 = h.addSocket("viewer");
    await ctrl.onWatchConnect(v1);
    assert.equal(ctrl.canAcceptViewer(), true);
    const v2 = h.addSocket("viewer");
    await ctrl.onWatchConnect(v2);
    assert.equal(ctrl.canAcceptViewer(), false);
    await ctrl.onClose(v2, 1000);
    assert.equal(ctrl.canAcceptViewer(), true);
    assert.equal(h.doStorage.alarmAt, null);

    const pub = h.addSocket("publisher");
    await ctrl.onIngestConnect(pub);
    await ctrl.onMessage(pub, JSON.stringify({ type: "presence", data: { active: true } }));
    await h.flush();

    h.advance(1_000);
    await ctrl.onClose(pub, 1006);
    const graceAt = h.doStorage.alarmAt!;
    assert.equal(graceAt, h.now() + RECONNECT_GRACE_MS);

    const silentTcp = h.addSocket("publisher");
    h.advance(2_000);
    await ctrl.onIngestConnect(silentTcp);
    assert.equal(h.doStorage.alarmAt, graceAt);

    ctrl = h.makeController();
    h.advance(RECONNECT_GRACE_MS);
    await ctrl.onAlarm();
    await h.flush();
    assert.equal((await questMirror.get())?.playing, null);
    assert.equal(h.doStorage.alarmAt, null);
    assert.equal(ctrl.room.getSnapshot(h.now()).stats.viewers, 1);

    await ctrl.onMessage(silentTcp, sessionStartMsg("legacy-v2", h.now()));
    await h.flush();
    assert.equal((await questMirror.get())?.playing?.name, "Beat Saber");
    assert.notEqual((await questMirror.get())?.playing?.startedAt, t0);

    h.advance(PUBLISHER_SILENCE_MS);
    await ctrl.onAlarm();
    await h.flush();
    assert.equal(silentTcp.closed, true);
    assert.equal(silentTcp.closeCode, 1001);
    assert.equal((await questMirror.get())?.playing, null);
    assert.equal(h.doStorage.alarmAt, null);
  } finally {
    installTestStorage(null);
  }
});
