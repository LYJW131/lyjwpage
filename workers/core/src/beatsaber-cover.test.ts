import assert from "node:assert/strict";
import test from "node:test";

import { BEAT_SABER_COVER_URL, BEAT_SABER_SONG_COVER_PREFIX, questMirror } from "@shared/quest";
import { installTestStorage } from "@shared/testing/fake-storage";

import {
  PUBLISHER_SILENCE_MS,
  QUEST_HEARTBEAT_MIN_MS,
  REANNOUNCE_SETTLE_MS,
  RECONNECT_GRACE_MS,
} from "./beatsaber-lifecycle";
import {
  BEAT_SABER_COVER_CACHE_CONTROL,
  buildBeatSaberPlaying,
  parseBeatSaberCoverToken,
  serveBeatSaberCoverRequest,
  serveRoomCoverRequest,
  validateBeatSaberCoverRequest,
} from "./beatsaber-quest";
import { createBeatSaberHarness, makePoseBatch, sessionStartMsg } from "./testing/beatsaber-harness";

const JPEG_A = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
const JPEG_B = new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x20, 0x45, 0x78]);
const COVER_A = `data:image/jpeg;base64,${Buffer.from(JPEG_A).toString("base64")}`;
const COVER_B = `data:image/jpeg;base64,${Buffer.from(JPEG_B).toString("base64")}`;

test("封面路由守卫与 core 入口：严格 GET、拒 query、无 Origin 可用、拒外部 Origin、不返回任意路径", async () => {
  const env = { ALLOWED_ORIGINS: "https://lyjw.me,https://*.preview.lyjw.dev" };
  const validToken = "0123456789abcdef0123456789abcdef";
  const validUrl = `https://lyjw.me${BEAT_SABER_SONG_COVER_PREFIX}${validToken}`;

  const noOrigin = validateBeatSaberCoverRequest(new Request(validUrl), env);
  assert.equal(noOrigin.ok, true);
  if (noOrigin.ok) assert.equal(noOrigin.token, validToken);

  assert.equal(validateBeatSaberCoverRequest(new Request(validUrl, { headers: { Origin: "https://lyjw.me" } }), env).ok, true);
  assert.equal(validateBeatSaberCoverRequest(new Request(validUrl, { headers: { Origin: "https://pr.preview.lyjw.dev" } }), env).ok, true);

  for (const method of ["POST", "HEAD", "OPTIONS", "PUT", "DELETE"]) {
    const res = validateBeatSaberCoverRequest(new Request(validUrl, { method }), env);
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.response.status, 405);
      assert.equal(res.response.headers.get("X-Content-Type-Options"), "nosniff");
      assert.equal(res.response.headers.get("Cache-Control"), "no-store");
    }
  }

  for (const withQuery of [`${validUrl}?v=1`, `${validUrl}?`]) {
    const res = validateBeatSaberCoverRequest(new Request(withQuery), env);
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.response.status, 400);
      assert.equal(res.response.headers.get("X-Content-Type-Options"), "nosniff");
      assert.equal(res.response.headers.get("Cache-Control"), "no-store");
    }
  }

  const foreign = validateBeatSaberCoverRequest(new Request(validUrl, { headers: { Origin: "https://evil.invalid" } }), env);
  assert.equal(foreign.ok, false);
  if (!foreign.ok) {
    assert.equal(foreign.response.status, 403);
    assert.equal(foreign.response.headers.get("X-Content-Type-Options"), "nosniff");
    assert.equal(foreign.response.headers.get("Cache-Control"), "no-store");
  }

  for (const badPath of [
    BEAT_SABER_SONG_COVER_PREFIX,
    `${BEAT_SABER_SONG_COVER_PREFIX}${"A".repeat(32)}`,
    `${BEAT_SABER_SONG_COVER_PREFIX}${"a".repeat(31)}`,
    `${BEAT_SABER_SONG_COVER_PREFIX}${"a".repeat(33)}`,
    `${BEAT_SABER_SONG_COVER_PREFIX}${validToken}.jpg`,
    `${BEAT_SABER_SONG_COVER_PREFIX}..%2f..%2fetc%2fpasswd`,
    `${BEAT_SABER_SONG_COVER_PREFIX}https://evil.invalid/a.jpg`,
  ]) {
    const res = validateBeatSaberCoverRequest(new Request(`https://lyjw.me${badPath}`), env);
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.response.status, 404);
      assert.equal(res.response.headers.get("X-Content-Type-Options"), "nosniff");
      assert.equal(res.response.headers.get("Cache-Control"), "no-store");
    }
  }

  // buildBeatSaberPlaying 永不接受 data: 或任意外链，只认同源 32 位 hex 封面路径或原游戏封面。
  assert.equal(buildBeatSaberPlaying({ startedAt: 1, details: "A", state: "Hard", largeImageUrl: COVER_A }).largeImageUrl, BEAT_SABER_COVER_URL);
  assert.equal(buildBeatSaberPlaying({ startedAt: 1, details: "A", state: "Hard", largeImageUrl: "https://evil.invalid/x.jpg" }).largeImageUrl, BEAT_SABER_COVER_URL);
  assert.equal(
    buildBeatSaberPlaying({ startedAt: 1, details: "A", state: "Hard", largeImageUrl: `${BEAT_SABER_SONG_COVER_PREFIX}${validToken}` }).largeImageUrl,
    `${BEAT_SABER_SONG_COVER_PREFIX}${validToken}`,
  );

  // 验证 core 路由与 DO 内部 /cover/<token> 端到端响应头、状态码与拦截行为。
  const fetchedUrls: string[] = [];
  const serve = (request: Request) =>
    serveBeatSaberCoverRequest(request, env, (token) => {
      const internal = new Request(`https://beatsaber/cover/${token}`);
      fetchedUrls.push(internal.url);
      return serveRoomCoverRequest(internal, async (t) => (t === validToken ? new Uint8Array(JPEG_A) : null));
    });

  const okRes = await serve(new Request(validUrl));
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers.get("Content-Type"), "image/jpeg");
  assert.equal(okRes.headers.get("Content-Length"), String(JPEG_A.byteLength));
  assert.equal(okRes.headers.get("X-Content-Type-Options"), "nosniff");
  assert.equal(okRes.headers.get("Cache-Control"), BEAT_SABER_COVER_CACHE_CONTROL);
  assert.deepEqual(new Uint8Array(await okRes.arrayBuffer()), JPEG_A);
  assert.deepEqual(fetchedUrls, [`https://beatsaber/cover/${validToken}`]);

  const optRes = await serve(new Request(validUrl, { method: "OPTIONS" }));
  assert.equal(optRes.status, 405);
  const missRes = await serve(new Request(`https://lyjw.me${BEAT_SABER_SONG_COVER_PREFIX}${"f".repeat(32)}`));
  assert.equal(missRes.status, 404);
  assert.equal(missRes.headers.get("Cache-Control"), "no-store");
  assert.equal(missRes.headers.get("X-Content-Type-Options"), "nosniff");

  // DO 内部 /cover/ 同样防御非法方法、query 与畸形 token。
  assert.equal((await serveRoomCoverRequest(new Request(`https://beatsaber/cover/${validToken}`, { method: "HEAD" }), async () => new Uint8Array(JPEG_A))).status, 405);
  assert.equal((await serveRoomCoverRequest(new Request(`https://beatsaber/cover/${validToken}?x=1`), async () => new Uint8Array(JPEG_A))).status, 400);
  assert.equal((await serveRoomCoverRequest(new Request("https://beatsaber/cover/not-hex"), async () => new Uint8Array(JPEG_A))).status, 404);
});

test("歌曲封面完整生命周期：开曲、暂停、同曲重连、切歌、缺图、回菜单、退出及推送与缓存节流", async () => {
  const h = createBeatSaberHarness();
  installTestStorage(h.stateStorage);
  try {
    const ctrl = h.makeController();
    const pub = h.addSocket("publisher");
    await ctrl.onIngestConnect(pub);

    const tStart = h.now();
    await ctrl.onMessage(pub, JSON.stringify({ type: "presence", data: { active: true } }));
    await h.flush();
    assert.equal((await questMirror.get())?.playing?.largeImageUrl, BEAT_SABER_COVER_URL);
    assert.equal(h.liveEvents.filter((e) => e.type === "quest-now").length, 1);
    assert.deepEqual(h.invalidatedTags, [["quest-now"]]);

    // 1. 开曲 A（带合法 JPEG）：下发同源 32 位小写 hex 路径，不落库 base64，推送 1 次 quest-now，不误清首页缓存。
    h.advance(2_000);
    await ctrl.onMessage(pub, sessionStartMsg("song-a", h.now(), { songName: "Song A", cover: COVER_A }));
    await h.flush();
    const playingA = (await questMirror.get())?.playing;
    assert.equal(playingA?.startedAt, tStart);
    assert.equal(playingA?.details, "Song A");
    const tokenA = parseBeatSaberCoverToken(playingA?.largeImageUrl ?? "");
    assert.ok(tokenA);
    assert.equal(JSON.stringify(h.doStorage.values.get("quest-lifecycle")).includes("data:image"), false);
    assert.equal(JSON.stringify(playingA).includes("data:image"), false);
    assert.deepEqual(await ctrl.getActiveCover(tokenA), JPEG_A);
    assert.equal(await ctrl.getActiveCover("f".repeat(32)), null);
    assert.equal(h.liveEvents.filter((e) => e.type === "quest-now").length, 2);
    assert.equal(h.invalidatedTags.length, 1);

    // 2. 暂停与暂停期间心跳：封面仍可读、路径不变、不重复推、不误清缓存、保留 startedAt。
    h.advance(1_000);
    await ctrl.onMessage(pub, JSON.stringify({
      type: "state",
      data: { sessionId: "song-a", type: "pause", songTime: 10, atMs: h.now() },
    }));
    assert.deepEqual(await ctrl.getActiveCover(tokenA), JPEG_A);

    h.advance(QUEST_HEARTBEAT_MIN_MS + 5_000);
    await ctrl.onMessage(pub, JSON.stringify({ type: "presence", data: { active: true } }));
    await h.flush();
    assert.equal((await questMirror.get())?.playing?.largeImageUrl, `${BEAT_SABER_SONG_COVER_PREFIX}${tokenA}`);
    assert.equal((await questMirror.get())?.playing?.startedAt, tStart);
    assert.equal(h.liveEvents.filter((e) => e.type === "quest-now").length, 2);
    assert.equal(h.invalidatedTags.length, 1);
    assert.deepEqual(await ctrl.getActiveCover(tokenA), JPEG_A);

    // 3. 同曲未休眠重连：重发 session_start + pause 不换封面路径、不重复推、保留 startedAt。
    const pub2 = h.addSocket("publisher");
    h.advance(500);
    await ctrl.onIngestConnect(pub2);
    await ctrl.onMessage(pub2, sessionStartMsg("song-a", h.now(), { songName: "Song A", cover: COVER_A }));
    await ctrl.onMessage(pub2, JSON.stringify({
      type: "state",
      data: { sessionId: "song-a", type: "pause", songTime: 10, atMs: h.now() },
    }));
    await h.flush();
    assert.equal((await questMirror.get())?.playing?.largeImageUrl, `${BEAT_SABER_SONG_COVER_PREFIX}${tokenA}`);
    assert.equal((await questMirror.get())?.playing?.startedAt, tStart);
    assert.equal(h.liveEvents.filter((e) => e.type === "quest-now").length, 2);
    assert.equal(h.invalidatedTags.length, 1);
    assert.deepEqual(await ctrl.getActiveCover(tokenA), JPEG_A);

    // 4. 切歌 B（带新封面 B）：换新 token、旧图 A 立即 404 不串图、保留 startedAt、推送 1 次、不误清首页缓存。
    h.advance(2_000);
    await ctrl.onMessage(pub2, sessionStartMsg("song-b", h.now(), { songName: "Song B", cover: COVER_B }));
    await h.flush();
    const playingB = (await questMirror.get())?.playing;
    const tokenB = parseBeatSaberCoverToken(playingB?.largeImageUrl ?? "");
    assert.ok(tokenB && tokenB !== tokenA);
    assert.equal(await ctrl.getActiveCover(tokenA), null);
    assert.deepEqual(await ctrl.getActiveCover(tokenB), JPEG_B);
    assert.equal(playingB?.startedAt, tStart);
    assert.equal(h.liveEvents.filter((e) => e.type === "quest-now").length, 3);
    assert.equal(h.invalidatedTags.length, 1);

    // 5. 切歌 C（缺图或非法封面）：回原游戏 URL、旧图 B 立即 404、保留 startedAt。
    h.advance(2_000);
    await ctrl.onMessage(pub2, sessionStartMsg("song-c", h.now(), { songName: "Song C", cover: "https://evil.invalid/c.jpg" }));
    await h.flush();
    const playingC = (await questMirror.get())?.playing;
    assert.equal(playingC?.largeImageUrl, BEAT_SABER_COVER_URL);
    assert.equal(playingC?.startedAt, tStart);
    assert.equal(await ctrl.getActiveCover(tokenB), null);
    assert.equal(h.liveEvents.filter((e) => e.type === "quest-now").length, 4);
    assert.equal(h.invalidatedTags.length, 1);

    // 6. 开曲 D 后单曲结束回菜单：旧图 D 立即 404（即便在 30s ended linger 内）、切回游戏 URL、保留 startedAt。
    h.advance(2_000);
    await ctrl.onMessage(pub2, sessionStartMsg("song-d", h.now(), { songName: "Song D", cover: COVER_A }));
    await h.flush();
    const tokenD = parseBeatSaberCoverToken((await questMirror.get())?.playing?.largeImageUrl ?? "");
    assert.ok(tokenD && tokenD !== tokenA);
    assert.deepEqual(await ctrl.getActiveCover(tokenD), JPEG_A);

    h.advance(1_000);
    await ctrl.onMessage(pub2, JSON.stringify({
      type: "state",
      data: { sessionId: "song-d", type: "end", songTime: 15, atMs: h.now(), reason: "clear" },
    }));
    await h.flush();
    assert.equal(await ctrl.getActiveCover(tokenD), null);
    const menuAgain = (await questMirror.get())?.playing;
    assert.equal(menuAgain?.details, null);
    assert.equal(menuAgain?.largeImageUrl, BEAT_SABER_COVER_URL);
    assert.equal(menuAgain?.startedAt, tStart);
    assert.equal(h.invalidatedTags.length, 1);

    // 7. 退出游戏：playing: null、封面 404、触发第二次首页缓存失效。
    h.advance(1_000);
    await ctrl.onMessage(pub2, JSON.stringify({ type: "presence", data: { active: false } }));
    await h.flush();
    assert.equal((await questMirror.get())?.playing, null);
    assert.deepEqual(h.invalidatedTags, [["quest-now"], ["quest-now"]]);
    assert.deepEqual([...h.doStorage.values.keys()], ["quest-lifecycle"]);
    assert.equal(h.doStorage.alarmAt, null);
  } finally {
    installTestStorage(null);
  }
});

test("DO 休眠与过期保护：休眠心跳不误回菜单且重连复用同封面路径，断线超宽限/静默立即失效封面", async () => {
  const h = createBeatSaberHarness();
  installTestStorage(h.stateStorage);
  try {
    let ctrl = h.makeController();
    const tStart = h.now();
    const pub1 = h.addSocket("publisher");
    await ctrl.onIngestConnect(pub1);
    await ctrl.onMessage(pub1, JSON.stringify({ type: "presence", data: { active: true } }));
    await ctrl.onMessage(pub1, sessionStartMsg("hib-cover", h.now(), { songName: "Hib Song", cover: COVER_A }));
    await ctrl.onMessage(pub1, JSON.stringify({
      type: "state",
      data: { sessionId: "hib-cover", type: "pause", songTime: 8, atMs: h.now() },
    }));
    await h.flush();

    const token = parseBeatSaberCoverToken((await questMirror.get())?.playing?.largeImageUrl ?? "");
    assert.ok(token);
    const pushesBeforeHib = h.liveEvents.filter((e) => e.type === "quest-now").length;

    // 模拟 DO 休眠：不持久化封面字节，内存图立即消失（404），但 20s 心跳不能把状态错回菜单。
    ctrl = h.makeController();
    assert.equal(await ctrl.getActiveCover(token), null);
    assert.equal(JSON.stringify(h.doStorage.values.get("quest-lifecycle")).includes("data:image"), false);

    h.advance(20_000);
    await ctrl.onMessage(pub1, JSON.stringify({ type: "presence", data: { active: true } }));
    await h.flush();
    assert.equal(pub1.closed, true);
    assert.equal(pub1.closeCode, 1012);
    const duringHib = (await questMirror.get())?.playing;
    assert.equal(duringHib?.details, "Hib Song");
    assert.equal(duringHib?.largeImageUrl, `${BEAT_SABER_SONG_COVER_PREFIX}${token}`);
    assert.equal(duringHib?.startedAt, tStart);
    assert.equal(h.liveEvents.filter((e) => e.type === "quest-now").length, pushesBeforeHib);

    // 头显重连重发同曲 session_start + resume：复用同 32 位 hex，内存封面恢复 200，不重复推、不误清缓存。
    const pub2 = h.addSocket("publisher");
    h.advance(250);
    await ctrl.onIngestConnect(pub2);
    await ctrl.onMessage(pub2, sessionStartMsg("hib-cover", h.now(), { songName: "Hib Song", cover: COVER_A }));
    await ctrl.onMessage(pub2, JSON.stringify({
      type: "state",
      data: { sessionId: "hib-cover", type: "resume", songTime: 8, atMs: h.now() },
    }));
    await ctrl.onMessage(pub2, makePoseBatch(1, 8.0, 8.05, h.now()));
    await h.flush();
    assert.equal((await questMirror.get())?.playing?.largeImageUrl, `${BEAT_SABER_SONG_COVER_PREFIX}${token}`);
    assert.deepEqual(await ctrl.getActiveCover(token), JPEG_A);
    assert.equal(h.liveEvents.filter((e) => e.type === "quest-now").length, pushesBeforeHib);
    assert.equal(h.invalidatedTags.length, 1);

    // 休眠后若实际已回菜单，超过静默窗正确回落原游戏 URL。
    ctrl = h.makeController();
    h.advance(20_000);
    await ctrl.onMessage(pub2, JSON.stringify({ type: "presence", data: { active: true } }));
    const pubMenu = h.addSocket("publisher");
    h.advance(250);
    await ctrl.onIngestConnect(pubMenu);
    await ctrl.onMessage(pubMenu, JSON.stringify({ type: "presence", data: { active: true } }));
    h.advance(REANNOUNCE_SETTLE_MS);
    await ctrl.onAlarm();
    await h.flush();
    assert.equal((await questMirror.get())?.playing?.largeImageUrl, BEAT_SABER_COVER_URL);
    assert.equal((await questMirror.get())?.playing?.details, null);
    assert.equal(await ctrl.getActiveCover(token), null);

    // 断线宽限内仍可读封面，超宽限未等 alarm 立即返回 404。
    await ctrl.onMessage(pubMenu, sessionStartMsg("grace-cover", h.now(), { songName: "Grace", cover: COVER_B }));
    await h.flush();
    const graceToken = parseBeatSaberCoverToken((await questMirror.get())?.playing?.largeImageUrl ?? "");
    assert.ok(graceToken);
    await ctrl.onClose(pubMenu, 1006);
    h.advance(RECONNECT_GRACE_MS - 1_000);
    assert.deepEqual(await ctrl.getActiveCover(graceToken), JPEG_B);
    h.advance(1_000);
    assert.equal(await ctrl.getActiveCover(graceToken), null);
    await ctrl.onAlarm();
    await h.flush();
    assert.equal((await questMirror.get())?.playing, null);

    // 静默超窗未等 alarm 立即返回 404。
    const pubSilent = h.addSocket("publisher");
    await ctrl.onIngestConnect(pubSilent);
    await ctrl.onMessage(pubSilent, sessionStartMsg("silent-cover", h.now(), { songName: "Silent", cover: COVER_A }));
    await h.flush();
    const silentToken = parseBeatSaberCoverToken((await questMirror.get())?.playing?.largeImageUrl ?? "");
    assert.ok(silentToken);
    assert.deepEqual(await ctrl.getActiveCover(silentToken), JPEG_A);
    h.advance(PUBLISHER_SILENCE_MS);
    assert.equal(await ctrl.getActiveCover(silentToken), null);
  } finally {
    installTestStorage(null);
  }
});
