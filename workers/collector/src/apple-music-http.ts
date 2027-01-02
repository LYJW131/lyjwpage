import { APPLE_LOOKUPS } from "@shared/apple-lookups";
import { playerWrapperSubpath } from "@shared/apple-music-paths";
import { getCorsHeaders, isForeignOrigin, jsonResponse } from "@shared/http-origins";
import { withRequestState } from "@shared/request-state";
import { withPublicCors } from "@shared/status-response";

import type { Env } from "./env";
import { proxyPlayerWrapper } from "./player-proxy";

// 方法、来源与 CORS 头每次按这次请求判，这一层不能进缓存；查询本身交给开了 Workers Caching 的 AppleLookups，缓存里的响应不带 CORS 头。
export async function serveAppleMusic(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const cors = getCorsHeaders(request, env);
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

  const playerSubpath = playerWrapperSubpath(url.pathname);
  if (playerSubpath) return proxyPlayerWrapper(request, playerSubpath, env, cors);

  if (!APPLE_LOOKUPS.has(url.pathname)) return new Response("Not found", { status: 404, headers: cors });
  if (request.method !== "GET") return new Response("Method not allowed", { status: 405, headers: cors });
  if (isForeignOrigin(request, env)) return jsonResponse({ ok: false }, { status: 403, headers: cors });
  return withPublicCors(await env.APPLE_LOOKUPS.fetch(request), cors);
}

export function serveAppleLookup(request: Request): Promise<Response> {
  const lookup = APPLE_LOOKUPS.get(new URL(request.url).pathname);
  if (!lookup) return Promise.resolve(new Response("Not found", { status: 404 }));
  return withRequestState(() => lookup.GET(request));
}
