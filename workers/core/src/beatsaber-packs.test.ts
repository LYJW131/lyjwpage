import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import {
  BEATSABER_PACK_PREFIX,
  beatSaberPackObjectKey,
  parseBeatSaberPackToken,
} from "@shared/beatsaber-packs";
import type { RoomBroadcastMessage } from "@shared/beatsaber-protocol";
import { buildSampleBeatSaberPack } from "@shared/testing/beatsaber-pack-zip";
import { installTestStorage } from "@shared/testing/fake-storage";

import { PUBLISHER_SILENCE_MS, RECONNECT_GRACE_MS } from "./beatsaber-lifecycle";
import {
  BEAT_SABER_PACK_CACHE_CONTROL,
  hasBeatSaberPack,
  serveBeatSaberPackRequest,
  serveRoomPackRequest,
  validateBeatSaberPackRequest,
  type PackBucket,
} from "./beatsaber-packs";
import { createBeatSaberHarness, makePoseBatch, sessionStartMsg } from "./testing/beatsaber-harness";

function makeFakePackBucket(initial: Record<string, Uint8Array> = {}): PackBucket & {
  store: Map<string, Uint8Array>;
  headCalls: string[];
  delayHeadMs: number;
} {
  const store = new Map<string, Uint8Array>(Object.entries(initial));
  const headCalls: string[] = [];
  const bucket = {
    store,
    headCalls,
    delayHeadMs: 0,
    async head(key: string): Promise<R2Object | null> {
      headCalls.push(key);
      if (bucket.delayHeadMs > 0) await sleep(bucket.delayHeadMs);
      const bytes = store.get(key);
      return bytes ? ({ key, size: bytes.byteLength, etag: "e1", httpEtag: '"e1"' } as unknown as R2Object) : null;
    },
    async get(key: string): Promise<R2ObjectBody | null> {
      const bytes = store.get(key);
      if (!bytes) return null;
      const copy = new Uint8Array(bytes);
      return {
        key,
        size: copy.byteLength,
        etag: "e1",
        httpEtag: '"e1"',
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(copy);
            controller.close();
          },
        }),
      } as unknown as R2ObjectBody;
    },
  };
  return bucket;
}

test("公开 /api/beatsaber/packs/<token> 守卫、流式读取、CORS、未绑定 R2 降级与 DO /pack 路由", async () => {
  const sample = buildSampleBeatSaberPack();
  const bucket = makeFakePackBucket({ [beatSaberPackObjectKey(sample.hash)]: sample.zip });
  const env = {
    ALLOWED_ORIGINS: "https://lyjw.me,https://*.preview.lyjw.dev",
    BEATSABER_PACKS: bucket,
  };
  const validToken = "0123456789abcdef0123456789abcdef";
  const validUrl = `https://lyjw.me${BEATSABER_PACK_PREFIX}${validToken}`;

  const noOrigin = validateBeatSaberPackRequest(new Request(validUrl), env);
  assert.equal(noOrigin.ok, true);
  if (noOrigin.ok) assert.equal(noOrigin.token, validToken);

  assert.equal(validateBeatSaberPackRequest(new Request(validUrl, { headers: { Origin: "https://lyjw.me" } }), env).ok, true);
  assert.equal(validateBeatSaberPackRequest(new Request(validUrl, { headers: { Origin: "https://pr.preview.lyjw.dev" } }), env).ok, true);

  for (const method of ["POST", "HEAD", "OPTIONS", "PUT", "DELETE"]) {
    const res = validateBeatSaberPackRequest(new Request(validUrl, { method }), env);
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.response.status, 405);
  }

  for (const withQuery of [`${validUrl}?v=1`, `${validUrl}?`]) {
    const res = validateBeatSaberPackRequest(new Request(withQuery), env);
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.response.status, 400);
  }

  const foreign = validateBeatSaberPackRequest(new Request(validUrl, { headers: { Origin: "https://evil.invalid" } }), env);
  assert.equal(foreign.ok, false);
  if (!foreign.ok) assert.equal(foreign.response.status, 403);

  for (const badPath of [
    BEATSABER_PACK_PREFIX,
    `${BEATSABER_PACK_PREFIX}${"A".repeat(32)}`,
    `${BEATSABER_PACK_PREFIX}${"a".repeat(31)}`,
    `${BEATSABER_PACK_PREFIX}${validToken}.zip`,
    `${BEATSABER_PACK_PREFIX}../etc/passwd`,
  ]) {
    const res = validateBeatSaberPackRequest(new Request(`https://lyjw.me${badPath}`), env);
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.response.status, 404);
  }

  // 未绑定 R2 优雅降级为 404，不触发 DO 请求。
  let doCalls = 0;
  const noR2 = await serveBeatSaberPackRequest(
    new Request(validUrl),
    { ALLOWED_ORIGINS: env.ALLOWED_ORIGINS },
    async () => { doCalls += 1; return new Response("should not call"); },
  );
  assert.equal(noR2.status, 404);
  assert.equal(doCalls, 0);

  // 正常流式返回 .zip 与安全头、允许源 CORS 头。
  const serve = (request: Request) =>
    serveBeatSaberPackRequest(request, env, (token) =>
      serveRoomPackRequest(
        new Request(`https://beatsaber/pack/${token}`),
        async (t) => (t === validToken ? sample.hash : null),
      ),
    );

  const okRes = await serve(new Request(validUrl, { headers: { Origin: "https://lyjw.me" } }));
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers.get("Content-Type"), "application/zip");
  assert.equal(okRes.headers.get("Content-Length"), String(sample.zip.byteLength));
  assert.equal(okRes.headers.get("Cache-Control"), BEAT_SABER_PACK_CACHE_CONTROL);
  assert.equal(okRes.headers.get("X-Content-Type-Options"), "nosniff");
  assert.equal(okRes.headers.get("Access-Control-Allow-Origin"), "https://lyjw.me");
  assert.deepEqual(new Uint8Array(await okRes.arrayBuffer()), sample.zip);

  const missRes = await serve(new Request(`https://lyjw.me${BEATSABER_PACK_PREFIX}${"f".repeat(32)}`));
  assert.equal(missRes.status, 404);

  // DO 内部 /pack/<token> 守卫。
  assert.equal((await serveRoomPackRequest(new Request(`https://beatsaber/pack/${validToken}`, { method: "POST" }), async () => sample.hash)).status, 405);
  assert.equal((await serveRoomPackRequest(new Request(`https://beatsaber/pack/${validToken}?a=1`), async () => sample.hash)).status, 400);
  assert.equal((await serveRoomPackRequest(new Request("https://beatsaber/pack/not-hex"), async () => sample.hash)).status, 404);
});

test("曲库包短时令牌完整生命周期：首次 session_start 直带、剥离伪造、切歌/结束/退出/超时立刻 404", async () => {
  const h = createBeatSaberHarness();
  installTestStorage(h.stateStorage);
  try {
    const packA = buildSampleBeatSaberPack({ songName: "Song A" });
    const packB = buildSampleBeatSaberPack({ songName: "Song B" });
    const bucket = makeFakePackBucket({
      [beatSaberPackObjectKey(packA.hash)]: packA.zip,
      [beatSaberPackObjectKey(packB.hash)]: packB.zip,
    });
    const hasPack = (hash: string, timeoutMs: number) => hasBeatSaberPack(bucket, hash, timeoutMs);
    const ctrl = h.makeController({ hasPack });

    const viewer = h.addSocket("viewer");
    await ctrl.onWatchConnect(viewer);

    const pub = h.addSocket("publisher");
    await ctrl.onIngestConnect(pub);
    await ctrl.onMessage(pub, JSON.stringify({ type: "presence", data: { active: true } }));

    // 即使客户端在 session_start 里伪造 packUrl，也必须被剥离并改由服务端签发可信令牌。
    const forgedToken = "ffffffffffffffffffffffffffffffff";
    await ctrl.onMessage(pub, sessionStartMsg("song-a", h.now(), {
      hash: packA.hash.toUpperCase(),
      songName: "Song A",
      packUrl: `${BEATSABER_PACK_PREFIX}${forgedToken}`,
    }));
    await h.flush();

    const startMsgA = viewer.sentJson.find((m) => (m as RoomBroadcastMessage).type === "session_start") as Extract<RoomBroadcastMessage, { type: "session_start" }>;
    assert.ok(startMsgA);
    const packUrlA = startMsgA.data.session.song.packUrl;
    assert.ok(packUrlA && packUrlA.startsWith(BEATSABER_PACK_PREFIX));
    const tokenA = parseBeatSaberPackToken(packUrlA);
    assert.ok(tokenA && tokenA !== forgedToken);
    assert.equal(await ctrl.getActivePack(tokenA), packA.hash);
    assert.equal(await ctrl.getActivePack(forgedToken), null);

    // 切歌到 Song B：旧令牌 tokenA 立即 404，新令牌 tokenB 生效。
    h.advance(2_000);
    await ctrl.onMessage(pub, sessionStartMsg("song-b", h.now(), {
      hash: packB.hash,
      songName: "Song B",
    }));
    await h.flush();
    const tokenB = parseBeatSaberPackToken(ctrl.room.getSession()?.song.packUrl ?? "");
    assert.ok(tokenB && tokenB !== tokenA);
    assert.equal(await ctrl.getActivePack(tokenA), null);
    assert.equal(await ctrl.getActivePack(tokenB), packB.hash);

    // 单曲结束 state:end：tokenB 立即 404。
    h.advance(1_000);
    await ctrl.onMessage(pub, JSON.stringify({
      type: "state",
      data: { sessionId: "song-b", type: "end", songTime: 10, atMs: h.now(), reason: "clear" },
    }));
    await h.flush();
    assert.equal(await ctrl.getActivePack(tokenB), null);

    // 开新曲后显式退后台 presence:false：立即 404。
    h.advance(1_000);
    await ctrl.onMessage(pub, sessionStartMsg("song-exit", h.now(), { hash: packA.hash, songName: "Song Exit" }));
    await h.flush();
    const tokenExit = parseBeatSaberPackToken(ctrl.room.getSession()?.song.packUrl ?? "");
    assert.ok(tokenExit);
    assert.equal(await ctrl.getActivePack(tokenExit), packA.hash);

    await ctrl.onMessage(pub, JSON.stringify({ type: "presence", data: { active: false } }));
    await h.flush();
    assert.equal(await ctrl.getActivePack(tokenExit), null);

    // 断线宽限内仍有效，超过宽限立刻 404。
    await ctrl.onMessage(pub, JSON.stringify({ type: "presence", data: { active: true } }));
    await ctrl.onMessage(pub, sessionStartMsg("song-grace", h.now(), { hash: packA.hash, songName: "Song Grace" }));
    await h.flush();
    const tokenGrace = parseBeatSaberPackToken(ctrl.room.getSession()?.song.packUrl ?? "");
    assert.ok(tokenGrace);
    await ctrl.onClose(pub, 1006);
    h.advance(RECONNECT_GRACE_MS - 1_000);
    assert.equal(await ctrl.getActivePack(tokenGrace), packA.hash);
    h.advance(1_000);
    assert.equal(await ctrl.getActivePack(tokenGrace), null);
    await ctrl.onAlarm();
    await h.flush();

    // 发布端静默超时立刻 404。
    const pubSilent = h.addSocket("publisher");
    await ctrl.onIngestConnect(pubSilent);
    await ctrl.onMessage(pubSilent, sessionStartMsg("song-silent", h.now(), { hash: packA.hash, songName: "Song Silent" }));
    await h.flush();
    const tokenSilent = parseBeatSaberPackToken(ctrl.room.getSession()?.song.packUrl ?? "");
    assert.ok(tokenSilent);
    assert.equal(await ctrl.getActivePack(tokenSilent), packA.hash);
    h.advance(PUBLISHER_SILENCE_MS);
    assert.equal(await ctrl.getActivePack(tokenSilent), null);
  } finally {
    installTestStorage(null);
  }
});

test("DO 休眠恢复不丢失当前曲目短时令牌，且重连重发 session_start 复用同一令牌", async () => {
  const h = createBeatSaberHarness();
  installTestStorage(h.stateStorage);
  try {
    const pack = buildSampleBeatSaberPack({ songName: "Hibernated Song" });
    const bucket = makeFakePackBucket({ [beatSaberPackObjectKey(pack.hash)]: pack.zip });
    const hasPack = (hash: string, timeoutMs: number) => hasBeatSaberPack(bucket, hash, timeoutMs);

    let ctrl = h.makeController({ hasPack });
    const pub1 = h.addSocket("publisher");
    await ctrl.onIngestConnect(pub1);
    await ctrl.onMessage(pub1, JSON.stringify({ type: "presence", data: { active: true } }));
    await ctrl.onMessage(pub1, sessionStartMsg("hib-pack", h.now(), { hash: pack.hash, songName: "Hibernated Song" }));
    await h.flush();

    const token = parseBeatSaberPackToken(ctrl.room.getSession()?.song.packUrl ?? "");
    assert.ok(token);
    const headsBeforeHib = bucket.headCalls.length;

    // 模拟 DO 休眠后新实例醒来（内存会话已清空，但 SQLite 持久化保留 activePack）。
    ctrl = h.makeController({ hasPack });
    assert.equal(ctrl.room.getSession(), null);
    assert.equal(await ctrl.getActivePack(token), pack.hash);

    // 发布端重连重发同 sessionId 的 session_start：复用原令牌且不重复发 R2 HEAD。
    const pub2 = h.addSocket("publisher");
    h.advance(1_000);
    await ctrl.onIngestConnect(pub2);
    await ctrl.onMessage(pub2, sessionStartMsg("hib-pack", h.now(), { hash: pack.hash, songName: "Hibernated Song" }));
    await h.flush();
    assert.equal(ctrl.room.getSession()?.song.packUrl, `${BEATSABER_PACK_PREFIX}${token}`);
    assert.equal(bucket.headCalls.length, headsBeforeHib);
    assert.equal(await ctrl.getActivePack(token), pack.hash);
  } finally {
    installTestStorage(null);
  }
});

test("pack_ready 延迟补发、HEAD 超时不阻塞开局、并发姿态不丢帧、未绑定 R2 优雅降级", async () => {
  const h = createBeatSaberHarness();
  installTestStorage(h.stateStorage);
  try {
    const pack = buildSampleBeatSaberPack({ songName: "Uploaded Later" });
    const bucket = makeFakePackBucket();
    // 故意让 R2 HEAD 慢于超时阈值，验证开局不被阻塞且无 packUrl。
    bucket.delayHeadMs = 60;
    const hasPack = (hash: string, timeoutMs: number) => hasBeatSaberPack(bucket, hash, timeoutMs);
    const ctrl = h.makeController({ hasPack, packHeadTimeoutMs: 15 });

    const viewer = h.addSocket("viewer");
    await ctrl.onWatchConnect(viewer);

    const pub = h.addSocket("publisher");
    await ctrl.onIngestConnect(pub);
    await ctrl.onMessage(pub, JSON.stringify({ type: "presence", data: { active: true } }));

    // 模拟发布端紧接着 session_start 立即发二进制姿态帧，并发进入 onMessage。
    const startPromise = ctrl.onMessage(pub, sessionStartMsg("late-pack", h.now(), {
      hash: pack.hash,
      songName: "Uploaded Later",
    }));
    const posePromise = ctrl.onMessage(pub, makePoseBatch(1, 0.1, 0.15, h.now()));
    await Promise.all([startPromise, posePromise]);
    await h.flush();

    assert.equal(ctrl.room.getSession()?.song.packUrl, undefined);
    assert.equal(viewer.sentBinary.length, 1);

    // 曲目尚未入桶时发 pack_ready：不报错、不广播 pack_ready。
    bucket.delayHeadMs = 0;
    await ctrl.onMessage(pub, JSON.stringify({
      type: "pack_ready",
      data: { sessionId: "late-pack", hash: pack.hash },
    }));
    assert.equal(ctrl.room.getSession()?.song.packUrl, undefined);

    // 传错误哈希或错误 sessionId 的 pack_ready 被拒并回 error。
    await ctrl.onMessage(pub, JSON.stringify({
      type: "pack_ready",
      data: { sessionId: "late-pack", hash: "0".repeat(40) },
    }));
    assert.equal((pub.sentJson.at(-1) as { type?: string }).type, "error");

    // 曲目上传进 R2 后发布端发 pack_ready：校验 HEAD 命中、写入快照并广播 pack_ready。
    bucket.store.set(beatSaberPackObjectKey(pack.hash), pack.zip);
    h.advance(1_000);
    await ctrl.onMessage(pub, JSON.stringify({
      type: "pack_ready",
      data: { sessionId: "late-pack", hash: pack.hash.toUpperCase() },
    }));
    await h.flush();

    const packReadyEvents = viewer.sentJson.filter((m) => (m as RoomBroadcastMessage).type === "pack_ready") as Array<
      Extract<RoomBroadcastMessage, { type: "pack_ready" }>
    >;
    assert.equal(packReadyEvents.length, 1);
    const packUrl = packReadyEvents[0].data.packUrl;
    const token = parseBeatSaberPackToken(packUrl);
    assert.ok(token);
    assert.equal(packReadyEvents[0].data.hash, pack.hash);
    assert.equal(packReadyEvents[0].data.sessionId, "late-pack");
    assert.equal(await ctrl.getActivePack(token), pack.hash);

    // 晚到观众的 snapshot 直接携带 packUrl。
    const lateViewer = h.addSocket("viewer");
    await ctrl.onWatchConnect(lateViewer);
    const snap = lateViewer.sentJson[0] as Extract<RoomBroadcastMessage, { type: "snapshot" }>;
    assert.equal(snap.data.session?.song.packUrl, packUrl);

    // 重复发 pack_ready 幂等，不重复广播。
    await ctrl.onMessage(pub, JSON.stringify({
      type: "pack_ready",
      data: { sessionId: "late-pack", hash: pack.hash },
    }));
    assert.equal(viewer.sentJson.filter((m) => (m as RoomBroadcastMessage).type === "pack_ready").length, 1);

    // 未绑定 R2（无 hasPack）的控制器：客户端伪造 packUrl 仍被剥离，pack_ready 静默降级不抛错。
    const hNoR2 = createBeatSaberHarness();
    const ctrlNoR2 = hNoR2.makeController();
    const pubNoR2 = hNoR2.addSocket("publisher");
    await ctrlNoR2.onIngestConnect(pubNoR2);
    await ctrlNoR2.onMessage(pubNoR2, sessionStartMsg("no-r2", hNoR2.now(), {
      hash: pack.hash,
      packUrl: `${BEATSABER_PACK_PREFIX}${token}`,
    }));
    assert.equal(ctrlNoR2.room.getSession()?.song.packUrl, undefined);
    await ctrlNoR2.onMessage(pubNoR2, JSON.stringify({
      type: "pack_ready",
      data: { sessionId: "no-r2", hash: pack.hash },
    }));
    assert.equal(ctrlNoR2.room.getSession()?.song.packUrl, undefined);
    await hNoR2.flush();
  } finally {
    installTestStorage(null);
  }
});

test("BeatSaberRoomController：开曲 R2 HEAD 期间发布端 onError 断连不会误标 live 或清掉宽限", async () => {
  const h = createBeatSaberHarness();
  installTestStorage(h.stateStorage);
  try {
    const pack = buildSampleBeatSaberPack({ songName: "RaceDrop" });
    let releaseHead!: () => void;
    const headPending = new Promise<boolean>((resolve) => {
      releaseHead = () => resolve(true);
    });
    const ctrl = h.makeController({ hasPack: () => headPending });
    const pub = h.addSocket("publisher");
    await ctrl.onIngestConnect(pub);
    await ctrl.onMessage(pub, JSON.stringify({ type: "presence", data: { active: true } }));

    const startTask = ctrl.onMessage(pub, sessionStartMsg("drop-during-head", h.now(), { hash: pack.hash }));
    await Promise.resolve();
    // HEAD 尚未返回时发布端异常出错。
    await ctrl.onError(pub);
    releaseHead();
    await startTask;

    assert.equal(ctrl.room.getSession(), null);
    assert.equal(ctrl.room.getStatus(), "idle");
    await h.flush();
  } finally {
    installTestStorage(null);
  }
});
