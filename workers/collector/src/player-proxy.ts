import { isAllowedOrigin, jsonResponse } from "@shared/http-origins";
import { object } from "@shared/json";

import type { Env } from "./env";

const UPSTREAM_TIMEOUT_MS = 15_000;
const ADAM_ID_RE = /^\d{1,20}$/;
const KEY_ADAM_ID_RE = /^(?:0|\d{1,20})$/;
const REGION_RE = /^[a-z]{2,3}$/i;
const MAX_KEY_URI_LEN = 512;

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
}

export type UpstreamTarget =
  | { ok: true; baseUrl: string; token: string }
  | { ok: false; status: number; msg: string };

export function resolveHiroManagerTarget(env: Pick<Env, "HIRO_MANAGER_URL" | "HIRO_MANAGER_TOKEN">): UpstreamTarget {
  const rawUrl = env.HIRO_MANAGER_URL?.trim() ?? "";
  if (!rawUrl) {
    return { ok: false, status: 503, msg: "Player backend is not configured" };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, status: 503, msg: "Player backend URL is invalid" };
  }

  const loopback = isLoopbackHost(parsed.hostname);
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) {
    return { ok: false, status: 503, msg: "Player backend URL must use https" };
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return { ok: false, status: 503, msg: "Player backend URL must not include credentials or query" };
  }

  const token = env.HIRO_MANAGER_TOKEN?.trim() ?? "";
  if (!loopback && !token) {
    return { ok: false, status: 503, msg: "Player backend token is not configured" };
  }

  return {
    ok: true,
    baseUrl: `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`,
    token,
  };
}

function normalizedRegion(raw: string | null): string | null {
  const trimmed = raw?.trim().toLowerCase() ?? "";
  if (!trimmed) return null;
  return REGION_RE.test(trimmed) ? trimmed : null;
}

export function buildUpstreamPath(subpath: string, searchParams: URLSearchParams): { ok: true; path: string } | { ok: false; status: number; msg: string } {
  if (subpath === "/status") {
    return { ok: true, path: "/status" };
  }

  const region = normalizedRegion(searchParams.get("region"));

  if (subpath === "/m3u8") {
    const adamId = searchParams.get("adamId")?.trim() ?? "";
    if (!ADAM_ID_RE.test(adamId)) return { ok: false, status: 400, msg: "Invalid adamId" };
    const params = new URLSearchParams({ adamId });
    if (region) params.set("region", region);
    return { ok: true, path: `/m3u8?${params.toString()}` };
  }

  if (subpath === "/key") {
    const adamId = searchParams.get("adamId")?.trim() ?? "";
    const uri = searchParams.get("uri")?.trim() ?? "";
    const kind = searchParams.get("kind")?.trim().toLowerCase() ?? "";
    if (kind && kind !== "audio") return { ok: false, status: 403, msg: "Unsupported key kind" };
    if (!KEY_ADAM_ID_RE.test(adamId)) return { ok: false, status: 400, msg: "Invalid adamId" };
    if (!uri.startsWith("skd://") || uri.length > MAX_KEY_URI_LEN) {
      return { ok: false, status: 400, msg: "Invalid FairPlay key uri" };
    }
    const params = new URLSearchParams({ adamId, uri, format: "aes128cbc" });
    if (region) params.set("region", region);
    return { ok: true, path: `/key?${params.toString()}` };
  }

  if (subpath === "/classic") {
    const adamId = searchParams.get("adamId")?.trim() ?? "";
    if (!ADAM_ID_RE.test(adamId)) return { ok: false, status: 400, msg: "Invalid adamId" };
    const params = new URLSearchParams({ adamId, media: "audio", includeSubtitles: "0" });
    if (region) params.set("region", region);
    return { ok: true, path: `/classic?${params.toString()}` };
  }

  return { ok: false, status: 404, msg: "Not found" };
}

function upstreamHeaders(token: string): HeadersInit {
  const headers: Record<string, string> = {
    Accept: "application/json",
    "User-Agent": "lyjwpage-collector/1.0",
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

export async function proxyPlayerWrapper(
  request: Request,
  subpath: string,
  env: Env,
  cors: Headers,
): Promise<Response> {
  if (request.method !== "GET") {
    return jsonResponse({ code: 405, msg: "Method not allowed" }, { status: 405, headers: cors });
  }
  if (!isAllowedOrigin(request, env)) {
    return jsonResponse({ code: 403, msg: "Origin not allowed" }, { status: 403, headers: cors });
  }

  const target = resolveHiroManagerTarget(env);
  if (!target.ok) {
    return jsonResponse({ code: target.status, msg: target.msg }, { status: target.status, headers: cors });
  }

  const built = buildUpstreamPath(subpath, new URL(request.url).searchParams);
  if (!built.ok) {
    return jsonResponse({ code: built.status, msg: built.msg }, { status: built.status, headers: cors });
  }

  let upstream: Response;
  try {
    upstream = await fetch(`${target.baseUrl}${built.path}`, {
      method: "GET",
      headers: upstreamHeaders(target.token),
      cache: "no-store",
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch (error) {
    console.error("[player-proxy] upstream failed:", subpath, error instanceof Error ? error.message : String(error));
    return jsonResponse({ code: 502, msg: "Player backend unreachable" }, { status: 502, headers: cors });
  }

  const headers = new Headers(cors);
  headers.set("Content-Type", upstream.headers.get("Content-Type") || "application/json; charset=utf-8");
  headers.set(
    "Cache-Control",
    upstream.ok && subpath !== "/status" ? "private, max-age=300" : "no-store",
  );
  const retryAfter = upstream.headers.get("Retry-After");
  if (retryAfter) headers.set("Retry-After", retryAfter);

  return new Response(upstream.body, {
    status: upstream.status,
    headers,
  });
}

export async function fetchWrapperLyrics(
  env: Pick<Env, "HIRO_MANAGER_URL" | "HIRO_MANAGER_TOKEN">,
  songId: string,
  storefront?: string,
): Promise<string | null> {
  if (!ADAM_ID_RE.test(songId)) return null;
  const target = resolveHiroManagerTarget(env);
  if (!target.ok) return null;

  const params = new URLSearchParams({ adamId: songId, syllable: "1" });
  const region = normalizedRegion(storefront ?? null);
  if (region) params.set("region", region);

  try {
    const response = await fetch(`${target.baseUrl}/lyrics?${params.toString()}`, {
      method: "GET",
      headers: upstreamHeaders(target.token),
      cache: "no-store",
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    if (response.status === 404) return "";
    if (!response.ok) return null;
    const payload = object(await response.json().catch(() => null));
    if (!payload || payload.code !== 0) return null;
    const data = object(payload.data);
    return typeof data?.lyrics === "string" ? data.lyrics : "";
  } catch {
    return null;
  }
}
