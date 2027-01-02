import { isForeignOrigin, type OriginEnv } from "@shared/http-origins";
import type { PreparedQuestReport } from "@shared/ingest/quest";
import { BEAT_SABER_COVER_URL, BEAT_SABER_SONG_COVER_PREFIX, type QuestPlaying } from "@shared/quest";
import { withRequestState } from "@shared/request-state";
import { sha256Hex } from "@shared/sha256";

import { dispatchIngestEffects } from "./ingest-effects";
import { requestStore, type Env } from "./runtime";

export const BEAT_SABER_GAME_NAME = "Beat Saber";
export const BEAT_SABER_COVER_TOKEN_RE = /^[0-9a-f]{32}$/;
export const BEAT_SABER_COVER_CACHE_CONTROL = "private, max-age=60";

const ENCODER = new TextEncoder();

export function parseBeatSaberCoverToken(pathname: string): string | null {
  if (!pathname.startsWith(BEAT_SABER_SONG_COVER_PREFIX)) return null;
  const token = pathname.slice(BEAT_SABER_SONG_COVER_PREFIX.length);
  return BEAT_SABER_COVER_TOKEN_RE.test(token) ? token : null;
}

export function beatSaberSongCoverPath(token: string): string {
  return `${BEAT_SABER_SONG_COVER_PREFIX}${token}`;
}

export function safeBeatSaberLargeImageUrl(value: unknown): string {
  if (typeof value !== "string" || !value) return BEAT_SABER_COVER_URL;
  return parseBeatSaberCoverToken(value) !== null ? value : BEAT_SABER_COVER_URL;
}

// 结合 sessionId 与封面字节生成确定性 32 位小写 hex：同曲重连/休眠恢复复用同路径不反复推送，换曲或重开新局自动换路径防串图。
export async function beatSaberCoverToken(sessionId: string, jpegBytes: Uint8Array): Promise<string> {
  const prefix = ENCODER.encode(`${sessionId}\0`);
  const combined = new Uint8Array(prefix.byteLength + jpegBytes.byteLength);
  combined.set(prefix, 0);
  combined.set(jpegBytes, prefix.byteLength);
  return (await sha256Hex(combined)).slice(0, 32);
}

export function coverErrorResponse(status: number, message: string): Response {
  return new Response(message, {
    status,
    headers: {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export function coverImageResponse(jpegBytes: Uint8Array<ArrayBuffer>): Response {
  return new Response(jpegBytes, {
    status: 200,
    headers: {
      "Content-Type": "image/jpeg",
      "Content-Length": String(jpegBytes.byteLength),
      "Cache-Control": BEAT_SABER_COVER_CACHE_CONTROL,
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export function validateBeatSaberCoverRequest(
  request: Request,
  env: OriginEnv,
): { ok: true; token: string } | { ok: false; response: Response } {
  if (request.method !== "GET") {
    return { ok: false, response: coverErrorResponse(405, "Method not allowed") };
  }
  const url = new URL(request.url);
  if (url.search !== "" || request.url.includes("?")) {
    return { ok: false, response: coverErrorResponse(400, "Query parameters are not allowed") };
  }
  // 允许无 Origin 的同源 <img> 请求，只拒绝明确的外部非法 Origin。
  if (isForeignOrigin(request, env)) {
    return { ok: false, response: coverErrorResponse(403, "Forbidden") };
  }
  const token = parseBeatSaberCoverToken(url.pathname);
  if (!token) {
    return { ok: false, response: coverErrorResponse(404, "Not found") };
  }
  return { ok: true, token };
}

export async function serveBeatSaberCoverRequest(
  request: Request,
  env: OriginEnv,
  fetchRoomCover: (token: string) => Promise<Response>,
): Promise<Response> {
  const parsed = validateBeatSaberCoverRequest(request, env);
  if (!parsed.ok) return parsed.response;
  return fetchRoomCover(parsed.token);
}

export async function serveRoomCoverRequest(
  request: Request,
  readCover: (token: string) => Promise<Uint8Array<ArrayBuffer> | null>,
): Promise<Response> {
  if (request.method !== "GET") return coverErrorResponse(405, "Method not allowed");
  const url = new URL(request.url);
  if (url.search !== "" || request.url.includes("?")) {
    return coverErrorResponse(400, "Query parameters are not allowed");
  }
  const token = url.pathname.startsWith("/cover/") ? url.pathname.slice("/cover/".length) : "";
  if (!BEAT_SABER_COVER_TOKEN_RE.test(token)) return coverErrorResponse(404, "Not found");
  const jpeg = await readCover(token);
  return jpeg ? coverImageResponse(jpeg) : coverErrorResponse(404, "Not found");
}

export function buildBeatSaberPlaying(params: {
  startedAt: number;
  details: string | null;
  state: string | null;
  largeImageUrl?: string | null;
}): QuestPlaying {
  return {
    name: BEAT_SABER_GAME_NAME,
    platform: "meta_quest",
    details: params.details,
    state: params.state,
    startedAt: params.startedAt,
    applicationId: null,
    parentApplicationId: null,
    largeImageUrl: safeBeatSaberLargeImageUrl(params.largeImageUrl),
  };
}

export function buildQuestReport(params: {
  observedAt: number;
  receivedAt: number;
  playing: QuestPlaying | null;
}): PreparedQuestReport {
  return {
    source: "quest",
    receivedAt: params.receivedAt,
    presence: {
      observedAt: params.observedAt,
      receivedAt: params.receivedAt,
      playing: params.playing,
    },
  };
}

export async function commitBeatSaberQuest(
  env: Env,
  ctx: Pick<ExecutionContext, "waitUntil">,
  command: PreparedQuestReport,
): Promise<void> {
  await withRequestState(() => requestStore.run({ env, ctx }, async () => {
    const hub = env.STATE.get(env.STATE.idFromName("global"));
    const result = await hub.commitIngest(command);
    await dispatchIngestEffects(result.effects);
    if (!result.ok) {
      throw new Error(result.error || "StateHub rejected quest commit");
    }
  }));
}
