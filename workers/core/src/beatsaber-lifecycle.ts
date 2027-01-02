// BeatSaberRoom 入口请求守卫、连接 attachment 解析与生命周期元数据模型。

import { BEATSABER_INGEST_INTERNAL_PATH, BEATSABER_LIVE_PATH } from "@shared/beatsaber-protocol";
import { isAllowedOrigin, type OriginEnv } from "@shared/http-origins";
import { object } from "@shared/json";

export const BEATSABER_ROOM_ID = "global-apac";
export const RECONNECT_GRACE_MS = 12_000;
export const PUBLISHER_SILENCE_MS = 60_000;
export const ENDED_SESSION_LINGER_MS = 30_000;
export const QUEST_HEARTBEAT_MIN_MS = 15_000;
export const QUEST_FRAME_HEARTBEAT_MS = 20_000;
export const PUBLISHER_MARK_PERSIST_MS = 10_000;
export const MAX_VIEWERS = 200;

export const LIFECYCLE_STORAGE_KEY = "quest-lifecycle";

export type SocketTag = "publisher" | "viewer";

export interface PublisherAttachment {
  role: "publisher";
  id: string;
  connectedAt: number;
  lastSeenAt: number;
  active: boolean;
  superseded?: boolean;
}

export interface ViewerAttachment {
  role: "viewer";
  connectedAt: number;
}

export type SocketAttachment = PublisherAttachment | ViewerAttachment;

export interface RoomSocket {
  send(data: string | ArrayBuffer | Uint8Array): void;
  close(code?: number, reason?: string): void;
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
}

export interface LifecycleStorage {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  getAlarm(): Promise<number | null>;
  setAlarm(scheduledTime: number): Promise<void>;
  deleteAlarm(): Promise<void>;
}

export interface RoomRuntime {
  getSockets(tag?: SocketTag): RoomSocket[];
  waitUntil(promise: Promise<unknown>): void;
  randomId(): string;
}

export interface QuestLifecycleMeta {
  active: boolean;
  appStartedAt: number | null;
  lastObservedAt: number;
  lastCommittedAt: number;
  graceUntil: number | null;
  lastDetails: string | null;
  lastState: string | null;
  endedAt: number | null;
}

// 公开观战入口严格限制 GET、无任意 query、允许 Origin 与 WebSocket 升级。
export function rejectBeatSaberWatchRequest(request: Request, env: OriginEnv): Response | null {
  if (request.method !== "GET") {
    return new Response("Method not allowed", { status: 405 });
  }
  const url = new URL(request.url);
  if (url.pathname !== BEATSABER_LIVE_PATH) {
    return new Response("Not found", { status: 404 });
  }
  if (url.search !== "" || request.url.includes("?")) {
    return new Response("Query parameters are not allowed", { status: 400 });
  }
  if (!isAllowedOrigin(request, env)) {
    return new Response("Forbidden", { status: 403 });
  }
  if (request.headers.get("Upgrade")?.trim().toLowerCase() !== "websocket") {
    return new Response("Expected WebSocket upgrade", { status: 426 });
  }
  return null;
}

// 私有发布入口仅承接 ingress 经 StateCore.fetch 转发的 /quest WebSocket 升级。
export function rejectBeatSaberIngestRequest(request: Request): Response | null {
  if (request.method !== "GET") {
    return new Response("Method not allowed", { status: 405 });
  }
  const url = new URL(request.url);
  if (url.pathname !== BEATSABER_INGEST_INTERNAL_PATH) {
    return new Response("Not found", { status: 404 });
  }
  if (url.search !== "" || request.url.includes("?")) {
    return new Response("Query parameters are not allowed", { status: 400 });
  }
  if (request.headers.get("Upgrade")?.trim().toLowerCase() !== "websocket") {
    return new Response("Expected WebSocket upgrade", { status: 426 });
  }
  return null;
}

export function defaultLifecycle(): QuestLifecycleMeta {
  return {
    active: false,
    appStartedAt: null,
    lastObservedAt: 0,
    lastCommittedAt: 0,
    graceUntil: null,
    lastDetails: null,
    lastState: null,
    endedAt: null,
  };
}

export function parseLifecycle(raw: unknown): QuestLifecycleMeta {
  const row = object(raw);
  if (!row) return defaultLifecycle();
  const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null);
  const str = (value: unknown) => (typeof value === "string" ? value : null);
  return {
    active: row.active === true,
    appStartedAt: num(row.appStartedAt),
    lastObservedAt: num(row.lastObservedAt) ?? 0,
    lastCommittedAt: num(row.lastCommittedAt) ?? 0,
    graceUntil: num(row.graceUntil),
    lastDetails: str(row.lastDetails),
    lastState: str(row.lastState),
    endedAt: num(row.endedAt),
  };
}

export function readAttachment(ws: RoomSocket): SocketAttachment | null {
  let raw: unknown;
  try {
    raw = ws.deserializeAttachment();
  } catch {
    return null;
  }
  const row = object(raw);
  if (!row) return null;
  if (row.role === "viewer" && typeof row.connectedAt === "number") {
    return { role: "viewer", connectedAt: row.connectedAt };
  }
  if (
    row.role === "publisher" &&
    typeof row.id === "string" &&
    typeof row.connectedAt === "number" &&
    typeof row.lastSeenAt === "number" &&
    typeof row.active === "boolean"
  ) {
    return {
      role: "publisher",
      id: row.id,
      connectedAt: row.connectedAt,
      lastSeenAt: row.lastSeenAt,
      active: row.active,
      ...(row.superseded === true ? { superseded: true } : {}),
    };
  }
  return null;
}

export function safeCloseCode(code?: number): number {
  if (code === undefined || code === 1005 || code === 1006 || code === 1015) return 1000;
  return code;
}

export function safeClose(ws: RoomSocket, code?: number, reason?: string): void {
  try {
    ws.close(safeCloseCode(code), reason);
  } catch {
  }
}

export function trySerializeAttachment(ws: RoomSocket, value: SocketAttachment): void {
  try {
    ws.serializeAttachment(value);
  } catch {
  }
}

export function sendJson(ws: RoomSocket, payload: unknown): boolean {
  try {
    ws.send(JSON.stringify(payload));
    return true;
  } catch {
    safeClose(ws, 1011, "Send failed");
    return false;
  }
}

export function toUint8Array(message: ArrayBuffer | Uint8Array): Uint8Array {
  return message instanceof Uint8Array ? message : new Uint8Array(message);
}
