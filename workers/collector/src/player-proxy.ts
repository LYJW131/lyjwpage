import type { PrefetchKeyPayload } from "@shared/apple-music-auth";
import { isAllowedOrigin, jsonResponse } from "@shared/http-origins";
import { object } from "@shared/json";

import type { Env } from "./env";
import { isPlayableTrackAllowed } from "./player-allowlist";

const UPSTREAM_TIMEOUT_MS = 15_000;
const ADAM_ID_RE = /^\d{1,20}$/;
const KEY_ADAM_ID_RE = /^(?:0|\d{1,20})$/;
const REGION_RE = /^[a-z]{2,3}$/i;
const MAX_KEY_URI_LEN = 512;
const INTERNAL_ORIGIN = "https://hiro-manager.internal";
export const PREFETCH_KEY_URI = "skd://itunes.apple.com/P000000000/s1/e1";

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
}

export function resolveLoopbackHiroUrl(rawUrl: string | undefined): string | null {
  const trimmed = rawUrl?.trim() ?? "";
  if (!trimmed) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== "http:" || !isLoopbackHost(parsed.hostname)) return null;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
}

function normalizedRegion(raw: string | null): string | null {
  const trimmed = raw?.trim().toLowerCase() ?? "";
  if (!trimmed) return null;
  return REGION_RE.test(trimmed) ? trimmed : null;
}

export function buildKeyUpstreamPath(
  searchParams: URLSearchParams,
): { ok: true; adamId: string; path: string } | { ok: false; status: number; msg: string } {
  const adamId = searchParams.get("adamId")?.trim() ?? "";
  const uri = searchParams.get("uri")?.trim() ?? "";
  const kind = searchParams.get("kind")?.trim().toLowerCase() ?? "";
  if (kind && kind !== "audio") return { ok: false, status: 403, msg: "Unsupported key kind" };
  if (!KEY_ADAM_ID_RE.test(adamId)) return { ok: false, status: 400, msg: "Invalid adamId" };
  if (!uri.startsWith("skd://") || uri.length > MAX_KEY_URI_LEN) {
    return { ok: false, status: 400, msg: "Invalid FairPlay key uri" };
  }
  const params = new URLSearchParams({ adamId, uri, format: "aes128cbc" });
  const region = normalizedRegion(searchParams.get("region"));
  if (region) params.set("region", region);
  return { ok: true, adamId, path: `/key?${params.toString()}` };
}

function upstreamHeaders(clientIp?: string): HeadersInit {
  const headers: Record<string, string> = {
    Accept: "application/json",
    "User-Agent": "lyjwpage-collector/1.0",
  };
  if (clientIp) headers["X-Hiro-Client-IP"] = clientIp;
  return headers;
}

async function fetchHiroInternal(
  env: Pick<Env, "HIRO_MANAGER" | "HIRO_MANAGER_URL">,
  path: string,
  clientIp?: string,
): Promise<Response | null> {
  const headers = upstreamHeaders(clientIp);
  const signal = AbortSignal.timeout(UPSTREAM_TIMEOUT_MS);

  if (env.HIRO_MANAGER) {
    return await env.HIRO_MANAGER.fetch(
      new Request(`${INTERNAL_ORIGIN}${path}`, { method: "GET", headers, signal }),
    );
  }

  const loopback = resolveLoopbackHiroUrl(env.HIRO_MANAGER_URL);
  if (!loopback) return null;

  return await fetch(`${loopback}${path}`, {
    method: "GET",
    headers,
    cache: "no-store",
    signal,
  });
}

export async function proxyPlayerKey(
  request: Request,
  env: Env,
  cors: Headers,
): Promise<Response> {
  if (request.method !== "GET") {
    return jsonResponse({ code: 405, msg: "Method not allowed" }, { status: 405, headers: cors });
  }
  if (!isAllowedOrigin(request, env)) {
    return jsonResponse({ code: 403, msg: "Origin not allowed" }, { status: 403, headers: cors });
  }

  const built = buildKeyUpstreamPath(new URL(request.url).searchParams);
  if (!built.ok) {
    return jsonResponse({ code: built.status, msg: built.msg }, { status: built.status, headers: cors });
  }

  const allowed = await isPlayableTrackAllowed(env.APPLE_CACHE, built.adamId, {
    prefix: env.STORAGE_PREFIX,
  });
  if (!allowed) {
    return jsonResponse({ code: 403, msg: "Track not available on this site" }, { status: 403, headers: cors });
  }

  const clientIp = request.headers.get("CF-Connecting-IP")?.trim() || undefined;
  let upstream: Response | null;
  try {
    upstream = await fetchHiroInternal(env, built.path, clientIp);
  } catch (error) {
    console.error("[player-proxy] upstream failed:", error instanceof Error ? error.message : String(error));
    return jsonResponse({ code: 502, msg: "Player backend unreachable" }, { status: 502, headers: cors });
  }

  if (!upstream) {
    return jsonResponse({ code: 503, msg: "Player backend is not configured" }, { status: 503, headers: cors });
  }

  const headers = new Headers(cors);
  headers.set("Content-Type", upstream.headers.get("Content-Type") || "application/json; charset=utf-8");
  headers.set("Cache-Control", upstream.ok ? "private, max-age=300" : "no-store");
  const retryAfter = upstream.headers.get("Retry-After");
  if (retryAfter) {
    headers.set("Retry-After", retryAfter);
    headers.set("Access-Control-Expose-Headers", "Retry-After");
  }

  return new Response(upstream.body, {
    status: upstream.status,
    headers,
  });
}

export async function fetchPrefetchKey(
  env: Pick<Env, "HIRO_MANAGER" | "HIRO_MANAGER_URL">,
): Promise<PrefetchKeyPayload | null> {
  const params = new URLSearchParams({
    adamId: "0",
    uri: PREFETCH_KEY_URI,
    format: "aes128cbc",
  });
  try {
    const response = await fetchHiroInternal(env, `/key?${params.toString()}`);
    if (!response || !response.ok) return null;
    const payload = object(await response.json().catch(() => null));
    if (!payload || payload.code !== 0) return null;
    const data = object(payload.data);
    const key = typeof data?.key === "string" ? data.key.trim() : "";
    const iv = typeof data?.iv === "string" ? data.iv.trim() : "";
    if (!key || !iv) return null;
    return { uri: PREFETCH_KEY_URI, arch: "aes128cbc", key, iv };
  } catch {
    return null;
  }
}

export async function fetchWrapperLyrics(
  env: Pick<Env, "HIRO_MANAGER" | "HIRO_MANAGER_URL">,
  songId: string,
  storefront?: string,
): Promise<string | null> {
  if (!ADAM_ID_RE.test(songId)) return null;

  const params = new URLSearchParams({ adamId: songId, syllable: "1" });
  const region = normalizedRegion(storefront ?? null);
  if (region) params.set("region", region);

  try {
    const response = await fetchHiroInternal(env, `/lyrics?${params.toString()}`);
    if (!response) return null;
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
