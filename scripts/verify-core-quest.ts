import assert from "node:assert/strict";
import { once } from "node:events";
import { request as httpRequest } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";

const REQUEST_TIMEOUT_MS = 10_000;
const SOCKET_TIMEOUT_MS = 10_000;

const LIVE_MAGIC = 0x42534c56;
const LIVE_VERSION = 2;
const LIVE_HEADER_BYTES = 28;
const LIVE_FRAME_STRIDE = 23;
const LIVE_KIND_BATCH = 1;
const LIVE_KIND_CATCHUP = 2;

type NodeWebSocketCtor = new (url: string, init: { headers: Record<string, string> }) => WebSocket;
const NodeWebSocket = WebSocket as unknown as NodeWebSocketCtor;

type QuestNowData = {
  available: boolean;
  playing: { name: string; platform: string } | null;
};

type LivePushEvent = {
  type: string;
  payload?: { playing?: { name?: string } | null } | null;
};

type SiteCacheNotice = {
  tags?: string[];
};

type ViewerMessage = {
  type: string;
  data?: {
    status?: string;
    t?: number;
    session?: { sessionId?: string; song?: { songName?: string } } | null;
    notes?: Array<{ id: number; sc: number; finalized: boolean }>;
  };
};

type DecodedBatch = {
  version: number;
  kind: number;
  frameCount: number;
  seq: number;
  tStart: number;
  tEnd: number;
  sentAtMs: number;
};

export type QuestVerifyContext = {
  worker: string;
  access: { headers(clientId?: string): Promise<Record<string, string>> };
  questClient: string;
  macClient: string;
  siteOriginHeaders: Record<string, string>;
  events: LivePushEvent[];
  notices: SiteCacheNotice[];
  eventually<T>(check: () => Promise<T>): Promise<T>;
};

function fetchTimed(url: string, init: RequestInit = {}): Promise<Response> {
  return fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
}

function encodePoseBatch(params: {
  seq: number;
  tStart: number;
  tEnd: number;
  sentAtMs: number;
  frames: Float32Array;
  kind?: number;
}): Uint8Array {
  const frameCount = Math.floor(params.frames.length / LIVE_FRAME_STRIDE);
  const floatCount = frameCount * LIVE_FRAME_STRIDE;
  const buf = new ArrayBuffer(LIVE_HEADER_BYTES + floatCount * 4);
  const view = new DataView(buf);
  view.setUint32(0, LIVE_MAGIC, true);
  view.setUint8(4, LIVE_VERSION);
  view.setUint8(5, params.kind ?? LIVE_KIND_BATCH);
  view.setUint16(6, frameCount, true);
  view.setUint32(8, params.seq >>> 0, true);
  view.setFloat32(12, params.tStart, true);
  view.setFloat32(16, params.tEnd, true);
  view.setFloat64(20, params.sentAtMs, true);
  new Float32Array(buf, LIVE_HEADER_BYTES, floatCount).set(params.frames.subarray(0, floatCount));
  return new Uint8Array(buf);
}

function decodePoseBatch(raw: unknown): DecodedBatch | null {
  const u8 = raw instanceof Uint8Array
    ? raw
    : raw instanceof ArrayBuffer
      ? new Uint8Array(raw)
      : ArrayBuffer.isView(raw)
        ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
        : null;
  if (!u8 || u8.byteLength < LIVE_HEADER_BYTES) return null;
  const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  if (view.getUint32(0, true) !== LIVE_MAGIC) return null;
  return {
    version: view.getUint8(4),
    kind: view.getUint8(5),
    frameCount: view.getUint16(6, true),
    seq: view.getUint32(8, true),
    tStart: view.getFloat32(12, true),
    tEnd: view.getFloat32(16, true),
    sentAtMs: view.getFloat64(20, true),
  };
}

function upgradeStatus(url: string, headers: Record<string, string> = {}): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, {
      method: "GET",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": Buffer.from("0123456789abcdef").toString("base64"),
        ...headers,
      },
    });
    req.on("response", (res) => { res.resume(); resolve(res.statusCode); });
    req.on("upgrade", (_res, sock) => { sock.destroy(); resolve(101); });
    req.on("error", reject);
    req.end();
  });
}

async function waitOpen(sock: WebSocket): Promise<void> {
  if (sock.readyState === WebSocket.OPEN) return;
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(SOCKET_TIMEOUT_MS)]);
  const onFail = () => controller.abort(new Error("WebSocket closed or errored before open"));
  sock.addEventListener("error", onFail, { once: true });
  sock.addEventListener("close", onFail, { once: true });
  try {
    await once(sock, "open", { signal });
  } finally {
    sock.removeEventListener("error", onFail);
    sock.removeEventListener("close", onFail);
  }
}

async function closeSocket(sock: WebSocket | null): Promise<void> {
  if (!sock || sock.readyState === WebSocket.CLOSED) return;
  const closed = once(sock, "close", { signal: AbortSignal.timeout(SOCKET_TIMEOUT_MS) });
  if (sock.readyState === WebSocket.CONNECTING || sock.readyState === WebSocket.OPEN) {
    sock.close();
  }
  await closed;
}

function sampleFrames(t0: number): Float32Array {
  const arr = new Float32Array(LIVE_FRAME_STRIDE * 2);
  arr[0] = t0;
  arr[1] = 90;
  arr[LIVE_FRAME_STRIDE] = t0 + 0.011;
  arr[LIVE_FRAME_STRIDE + 1] = 90;
  return arr;
}

export async function verifyQuestLive({
  worker,
  access,
  questClient,
  macClient,
  siteOriginHeaders,
  events,
  notices,
  eventually,
}: QuestVerifyContext): Promise<void> {
  const readQuestNow = async (): Promise<QuestNowData> =>
    ((await (await fetchTimed(`${worker}/api/status/quest/now`)).json()) as { data: QuestNowData }).data;

  const questHeaders = await access.headers(questClient);
  const macHeaders = await access.headers(macClient);

  assert.equal((await fetchTimed(`${worker}/api/ingest/quest`, {
    method: "POST",
    headers: { ...questHeaders, "content-type": "application/json" },
    body: JSON.stringify({ version: 1, presence: { observedAt: Date.now(), playing: null } }),
  })).status, 405, "legacy HTTP POST to /api/ingest/quest is rejected");
  assert.equal((await fetchTimed(`${worker}/api/ingest/quest`)).status, 401);
  assert.equal(await upgradeStatus(`${worker}/api/ingest/quest`), 401);
  assert.equal((await fetchTimed(`${worker}/api/ingest/quest`, { headers: macHeaders })).status, 403);
  assert.equal(await upgradeStatus(`${worker}/api/ingest/quest`, macHeaders), 403);
  assert.equal((await fetchTimed(`${worker}/api/ingest/quest`, { headers: questHeaders })).status, 426);
  for (const path of ["/api/ingest/mac", "/api/ingest/agents"]) {
    assert.equal((await fetchTimed(`${worker}${path}`, {
      method: "POST",
      headers: { ...questHeaders, "content-type": "application/json" },
      body: "{}",
    })).status, 403);
  }
  assert.equal((await fetchTimed(`${worker}/api/beatsaber/live`, { method: "POST", headers: siteOriginHeaders })).status, 405);
  assert.equal((await fetchTimed(`${worker}/api/beatsaber/live`, { headers: { Origin: "https://untrusted.invalid" } })).status, 403);
  assert.equal(await upgradeStatus(`${worker}/api/beatsaber/live`, { Origin: "https://untrusted.invalid" }), 403);
  assert.equal((await fetchTimed(`${worker}/api/beatsaber/live`)).status, 403);
  assert.equal(await upgradeStatus(`${worker}/api/beatsaber/live`), 403);
  assert.equal((await fetchTimed(`${worker}/api/beatsaber/live`, { headers: siteOriginHeaders })).status, 426);

  let questSocket: WebSocket | null = null;
  let viewerSocket: WebSocket | null = null;
  const wsBase = worker.replace("http:", "ws:");
  try {
    questSocket = new NodeWebSocket(`${wsBase}/api/ingest/quest?ignored=1`, { headers: questHeaders });
    await waitOpen(questSocket);
    await sleep(150);
    assert.equal((await readQuestNow()).playing, null, "TCP connection alone must not assert playing");

    questSocket.send(JSON.stringify({ type: "presence", data: { active: true } }));
    await eventually(async () => assert.equal(events.filter((e) => e.type === "quest-now").length, 1));
    await eventually(async () => assert.ok(notices.some((n) => n.tags?.includes("quest-now"))));
    const questActive = await readQuestNow();
    assert.equal(questActive.available, true);
    assert.equal(questActive.playing?.name, "Beat Saber");
    assert.equal(questActive.playing?.platform, "meta_quest");

    questSocket.send(JSON.stringify({ type: "presence", data: { active: true } }));
    await sleep(200);
    assert.equal(events.filter((e) => e.type === "quest-now").length, 1, "foreground heartbeat must not re-broadcast quest-now");

    const sessionId = "verify-beatsaber-1";
    const sessionAt = Date.now();
    questSocket.send(JSON.stringify({
      type: "session_start",
      data: {
        version: LIVE_VERSION,
        sessionId,
        chunkDurationMs: 50,
        transport: "ws",
        startedAtMs: sessionAt,
        player: { name: "lyjw", height: 1.75, leftHanded: false },
        song: {
          hash: "deadbeef01234567",
          songName: "Isolated Saber",
          artist: "Test Artist",
          mapper: "VerifyMapper",
          difficulty: "ExpertPlus",
          mode: "Standard",
          bpm: 180,
          njs: 20,
          jumpDistance: 18,
          durationSec: 120,
        },
        environment: { environmentName: "DefaultEnvironment" },
      },
    }));
    questSocket.send(encodePoseBatch({ seq: 1, tStart: 0.5, tEnd: 0.55, sentAtMs: sessionAt + 50, frames: sampleFrames(0.5) }));
    questSocket.send(encodePoseBatch({ seq: 2, tStart: 0.55, tEnd: 0.6, sentAtMs: sessionAt + 100, frames: sampleFrames(0.55) }));
    questSocket.send(JSON.stringify({
      type: "notes",
      data: {
        sessionId,
        seq: 1,
        sentAtMs: sessionAt + 120,
        notes: [{ id: 1, t: 0.6, st: 0.6, et: 0, x: 1, y: 0, c: 0, d: 1, sc: 85, pre: 70, post: 0, acc: 15, spd: 12, td: 0.01, br: "", cp: [0, 1, 0], finalized: false }],
      },
    }));
    questSocket.send(JSON.stringify({
      type: "notes",
      data: {
        sessionId,
        seq: 2,
        sentAtMs: sessionAt + 140,
        notePatches: [{ id: 1, sc: 115, post: 30, acc: 15, finalized: true }],
      },
    }));
    await sleep(150);

    viewerSocket = new NodeWebSocket(`${wsBase}/api/beatsaber/live`, { headers: siteOriginHeaders });
    viewerSocket.binaryType = "arraybuffer";
    const viewerMessages: ViewerMessage[] = [];
    const viewerBatches: DecodedBatch[] = [];
    viewerSocket.addEventListener("message", (event) => {
      if (typeof event.data === "string") {
        viewerMessages.push(JSON.parse(event.data) as ViewerMessage);
      } else {
        const decoded = decodePoseBatch(event.data);
        if (decoded) viewerBatches.push(decoded);
      }
    });
    await waitOpen(viewerSocket);
    await eventually(async () => {
      const snap = viewerMessages.find((m) => m.type === "snapshot");
      assert.ok(snap, "viewer must receive snapshot");
      assert.equal(snap.data?.status, "live");
      assert.equal(snap.data?.session?.sessionId, sessionId);
      assert.equal(snap.data?.session?.song?.songName, "Isolated Saber");
      const note = snap.data?.notes?.find((n) => n.id === 1);
      assert.ok(note, "snapshot must include full note history");
      assert.equal(note.sc, 115);
      assert.equal(note.finalized, true);
    });
    await eventually(async () => assert.ok(
      viewerBatches.some((b) => b.version === LIVE_VERSION && b.kind === LIVE_KIND_CATCHUP && b.frameCount >= 2),
      "late-joining viewer must receive binary catchup frames",
    ));

    questSocket.send(encodePoseBatch({ seq: 3, tStart: 0.6, tEnd: 0.65, sentAtMs: Date.now(), frames: sampleFrames(0.6) }));
    await eventually(async () => assert.ok(
      viewerBatches.some((b) => b.version === LIVE_VERSION && b.kind === LIVE_KIND_BATCH && b.seq === 3 && b.frameCount === 2),
      "viewer must receive live binary pose batches",
    ));
    viewerSocket.send(JSON.stringify({ type: "ping", t: 12345 }));
    await eventually(async () => assert.ok(viewerMessages.some((m) => m.type === "pong" && m.data?.t === 12345)));

    viewerSocket.send(JSON.stringify({ type: "presence", data: { active: false } }));
    viewerSocket.send(JSON.stringify({ type: "state", data: { sessionId, type: "end", songTime: 9, atMs: Date.now(), reason: "quit" } }));
    await sleep(150);
    assert.equal(viewerMessages.some((m) => m.type === "state" && m.data?.status === "ended"), false, "viewer socket must be read-only");
    assert.equal((await readQuestNow()).playing?.name, "Beat Saber");

    questSocket.send(JSON.stringify({ type: "state", data: { sessionId, type: "end", songTime: 4.5, atMs: Date.now(), reason: "clear", finalScore: 123456 } }));
    await eventually(async () => assert.ok(viewerMessages.some((m) => m.type === "state" && m.data?.status === "ended")));
    assert.equal((await readQuestNow()).playing?.name, "Beat Saber", "single song end keeps app playing state in Quest now");

    const questEventsBeforeExit = events.filter((e) => e.type === "quest-now").length;
    questSocket.send(JSON.stringify({ type: "presence", data: { active: false } }));
    await eventually(async () => {
      const questEvents = events.filter((e) => e.type === "quest-now");
      assert.ok(questEvents.length > questEventsBeforeExit);
      assert.equal(questEvents.at(-1)?.payload?.playing, null);
    });
    const questExited = await readQuestNow();
    assert.equal(questExited.available, true);
    assert.equal(questExited.playing, null);

    await Promise.all([closeSocket(viewerSocket), closeSocket(questSocket)]);
    console.log("PASS: Quest WSS ingest (Access-gated) → BeatSaberRoom catchup/live watch → Quest home status & read-only isolation; song end preserves app playing until exit");
  } finally {
    await Promise.allSettled([closeSocket(viewerSocket), closeSocket(questSocket)]);
  }
}
