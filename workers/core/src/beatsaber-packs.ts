import { setTimeout as sleep } from "node:timers/promises";

import {
  BEATSABER_PACK_TOKEN_RE,
  beatSaberPackObjectKey,
  parseBeatSaberPackHash,
  parseBeatSaberPackToken,
} from "@shared/beatsaber-packs";
import { getCorsHeaders, isForeignOrigin, jsonResponse, type OriginEnv } from "@shared/http-origins";
import { object } from "@shared/json";
import { sha256Hex } from "@shared/sha256";

import { PACK_HEAD_TIMEOUT_MS } from "./beatsaber-lifecycle";

export const BEAT_SABER_PACK_CACHE_CONTROL = "private, no-store";

export type PackBucket = Pick<R2Bucket, "head" | "get">;

export async function beatSaberPackToken(sessionId: string, hash: string, salt: string): Promise<string> {
  return (await sha256Hex(`${sessionId}\0${hash.toLowerCase()}\0${salt}`)).slice(0, 32);
}

export async function hasBeatSaberPack(
  bucket: Pick<R2Bucket, "head">,
  hash: string,
  timeoutMs = PACK_HEAD_TIMEOUT_MS,
): Promise<boolean> {
  const normalized = parseBeatSaberPackHash(hash);
  if (!normalized) return false;
  const ac = new AbortController();
  const headPromise = bucket
    .head(beatSaberPackObjectKey(normalized))
    .then((meta) => meta !== null, () => false);
  const timeoutPromise = sleep(timeoutMs, false, { signal: ac.signal }).catch(() => false);
  try {
    return await Promise.race([headPromise, timeoutPromise]);
  } finally {
    ac.abort();
  }
}

function allowedOriginHeaders(request: Request, env: OriginEnv): Headers {
  const out = new Headers();
  if (!request.headers.get("Origin")) return out;
  const cors = getCorsHeaders(request, env);
  const allowOrigin = cors.get("Access-Control-Allow-Origin");
  if (allowOrigin) {
    out.set("Access-Control-Allow-Origin", allowOrigin);
    const vary = cors.get("Vary");
    if (vary) out.set("Vary", vary);
  }
  return out;
}

export function packErrorResponse(status: number, message: string, extraHeaders?: Headers): Response {
  const headers = new Headers(extraHeaders);
  headers.set("Cache-Control", "no-store");
  headers.set("X-Content-Type-Options", "nosniff");
  return new Response(message, { status, headers });
}

export function validateBeatSaberPackRequest(
  request: Request,
  env: OriginEnv,
): { ok: true; token: string } | { ok: false; response: Response } {
  if (request.method !== "GET") {
    return { ok: false, response: packErrorResponse(405, "Method not allowed") };
  }
  const url = new URL(request.url);
  if (url.search !== "" || request.url.includes("?")) {
    return { ok: false, response: packErrorResponse(400, "Query parameters are not allowed") };
  }
  if (isForeignOrigin(request, env)) {
    return { ok: false, response: packErrorResponse(403, "Forbidden") };
  }
  const token = parseBeatSaberPackToken(url.pathname);
  if (!token) {
    return { ok: false, response: packErrorResponse(404, "Not found") };
  }
  return { ok: true, token };
}

export async function serveRoomPackRequest(
  request: Request,
  readPackHash: (token: string) => Promise<string | null>,
): Promise<Response> {
  if (request.method !== "GET") return packErrorResponse(405, "Method not allowed");
  const url = new URL(request.url);
  if (url.search !== "" || request.url.includes("?")) {
    return packErrorResponse(400, "Query parameters are not allowed");
  }
  const token = url.pathname.startsWith("/pack/") ? url.pathname.slice("/pack/".length) : "";
  if (!BEATSABER_PACK_TOKEN_RE.test(token)) return packErrorResponse(404, "Not found");
  const hash = await readPackHash(token);
  if (!hash) return packErrorResponse(404, "Not found");
  return jsonResponse({ hash });
}

export async function serveBeatSaberPackRequest(
  request: Request,
  env: OriginEnv & { BEATSABER_PACKS?: PackBucket },
  fetchRoomPack: (token: string) => Promise<Response>,
): Promise<Response> {
  const parsed = validateBeatSaberPackRequest(request, env);
  if (!parsed.ok) return parsed.response;

  const cors = allowedOriginHeaders(request, env);
  const bucket = env.BEATSABER_PACKS;
  if (!bucket) return packErrorResponse(404, "Not found", cors);

  const roomRes = await fetchRoomPack(parsed.token);
  if (!roomRes.ok) {
    await roomRes.body?.cancel().catch(() => {});
    return packErrorResponse(404, "Not found", cors);
  }

  let body: unknown;
  try {
    body = await roomRes.json();
  } catch {
    return packErrorResponse(404, "Not found", cors);
  }
  const row = object(body);
  const hash = typeof row?.hash === "string" ? parseBeatSaberPackHash(row.hash) : null;
  if (!hash) return packErrorResponse(404, "Not found", cors);

  const obj = await bucket.get(beatSaberPackObjectKey(hash));
  if (!obj) return packErrorResponse(404, "Not found", cors);

  const headers = new Headers(cors);
  headers.set("Content-Type", "application/zip");
  headers.set("Content-Length", String(obj.size));
  headers.set("Cache-Control", BEAT_SABER_PACK_CACHE_CONTROL);
  headers.set("X-Content-Type-Options", "nosniff");
  return new Response(obj.body, { status: 200, headers });
}
