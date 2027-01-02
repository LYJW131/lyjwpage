import { BEATSABER_PACK_TOKEN_RE, parseBeatSaberPackHash } from "@shared/beatsaber-packs";
import { BEATSABER_INGEST_INTERNAL_PATH, BEATSABER_LIVE_PATH } from "@shared/beatsaber-protocol";
import { isAllowedOrigin, type OriginEnv } from "@shared/http-origins";
import { object } from "@shared/json";
import { BEAT_SABER_COVER_URL, parseBeatSaberCoverToken } from "@shared/quest";

export const BEATSABER_ROOM_ID = "global-apac";
export const RECONNECT_GRACE_MS = 12_000;
export const PUBLISHER_SILENCE_MS = 60_000;
export const ENDED_SESSION_LINGER_MS = 30_000;
export const QUEST_HEARTBEAT_MIN_MS = 15_000;
export const QUEST_FRAME_HEARTBEAT_MS = 20_000;
export const PUBLISHER_MARK_PERSIST_MS = 10_000;
export const REANNOUNCE_COOLDOWN_MS = 5_000;
export const REANNOUNCE_SETTLE_MS = 3_000;
export const MAX_REANNOUNCE_ATTEMPTS = 2;
export const CLEAR_RETRY_BASE_MS = 2_000;
export const CLEAR_RETRY_MAX_ATTEMPTS = 5;
export const PACK_HEAD_TIMEOUT_MS = 1_500;
export const MAX_VIEWERS = 200;

export const LIFECYCLE_STORAGE_KEY = "quest-lifecycle";

export interface BeatSaberTimingOptions {
  reconnectGraceMs?: number;
  publisherSilenceMs?: number;
  endedSessionLingerMs?: number;
  questHeartbeatMinMs?: number;
  questFrameHeartbeatMs?: number;
  reannounceCooldownMs?: number;
  reannounceSettleMs?: number;
  maxReannounceAttempts?: number;
  clearRetryBaseMs?: number;
  clearRetryMaxAttempts?: number;
  packHeadTimeoutMs?: number;
  maxViewers?: number;
}

export type BeatSaberTimingConfig = Required<BeatSaberTimingOptions>;

export function resolveTimingConfig(opts: BeatSaberTimingOptions): BeatSaberTimingConfig {
  return {
    reconnectGraceMs: opts.reconnectGraceMs ?? RECONNECT_GRACE_MS,
    publisherSilenceMs: opts.publisherSilenceMs ?? PUBLISHER_SILENCE_MS,
    endedSessionLingerMs: opts.endedSessionLingerMs ?? ENDED_SESSION_LINGER_MS,
    questHeartbeatMinMs: opts.questHeartbeatMinMs ?? QUEST_HEARTBEAT_MIN_MS,
    questFrameHeartbeatMs: opts.questFrameHeartbeatMs ?? QUEST_FRAME_HEARTBEAT_MS,
    reannounceCooldownMs: opts.reannounceCooldownMs ?? REANNOUNCE_COOLDOWN_MS,
    reannounceSettleMs: opts.reannounceSettleMs ?? REANNOUNCE_SETTLE_MS,
    maxReannounceAttempts: opts.maxReannounceAttempts ?? MAX_REANNOUNCE_ATTEMPTS,
    clearRetryBaseMs: opts.clearRetryBaseMs ?? CLEAR_RETRY_BASE_MS,
    clearRetryMaxAttempts: opts.clearRetryMaxAttempts ?? CLEAR_RETRY_MAX_ATTEMPTS,
    packHeadTimeoutMs: opts.packHeadTimeoutMs ?? PACK_HEAD_TIMEOUT_MS,
    maxViewers: opts.maxViewers ?? MAX_VIEWERS,
  };
}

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

export interface PendingQuestClear {
  observedAt: number;
  attempts: number;
  nextRetryAt: number;
}

export interface ActiveSongPack {
  sessionId: string;
  hash: string;
  token: string;
}

// 仅存极小生命周期元数据，严禁落盘原始动作帧、判定或谱面。
export interface QuestLifecycleMeta {
  active: boolean;
  appStartedAt: number | null;
  lastObservedAt: number;
  lastCommittedAt: number;
  graceUntil: number | null;
  lastDetails: string | null;
  lastState: string | null;
  lastLargeImageUrl: string | null;
  endedAt: number | null;
  liveSessionId: string | null;
  livePaused: boolean;
  reannounceAttempts: number;
  lastReannounceAt: number;
  reannounceDeadline: number | null;
  pendingClear: PendingQuestClear | null;
  activePack: ActiveSongPack | null;
}

export function rejectBeatSaberWatchRequest(request: Request, env: OriginEnv): Response | null {
  if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
  const url = new URL(request.url);
  if (url.pathname !== BEATSABER_LIVE_PATH) return new Response("Not found", { status: 404 });
  if (url.search !== "" || request.url.includes("?")) return new Response("Query parameters are not allowed", { status: 400 });
  if (!isAllowedOrigin(request, env)) return new Response("Forbidden", { status: 403 });
  if (request.headers.get("Upgrade")?.trim().toLowerCase() !== "websocket") {
    return new Response("Expected WebSocket upgrade", { status: 426 });
  }
  return null;
}

export function rejectBeatSaberIngestRequest(request: Request): Response | null {
  if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
  const url = new URL(request.url);
  if (url.pathname !== BEATSABER_INGEST_INTERNAL_PATH) return new Response("Not found", { status: 404 });
  if (url.search !== "" || request.url.includes("?")) return new Response("Query parameters are not allowed", { status: 400 });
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
    lastLargeImageUrl: null,
    endedAt: null,
    liveSessionId: null,
    livePaused: false,
    reannounceAttempts: 0,
    lastReannounceAt: 0,
    reannounceDeadline: null,
    pendingClear: null,
    activePack: null,
  };
}

export function clearEvictedLevelMeta(lifecycle: QuestLifecycleMeta): void {
  lifecycle.liveSessionId = null;
  lifecycle.livePaused = false;
  lifecycle.reannounceAttempts = 0;
  lifecycle.reannounceDeadline = null;
  lifecycle.lastDetails = null;
  lifecycle.lastState = null;
  lifecycle.lastLargeImageUrl = null;
  lifecycle.activePack = null;
}

export function cloneLifecycleForStorage(lifecycle: QuestLifecycleMeta): QuestLifecycleMeta {
  return {
    ...lifecycle,
    pendingClear: lifecycle.pendingClear ? { ...lifecycle.pendingClear } : null,
    activePack: lifecycle.activePack ? { ...lifecycle.activePack } : null,
  };
}

function parseActivePack(raw: unknown): ActiveSongPack | null {
  const row = object(raw);
  if (!row) return null;
  if (typeof row.sessionId !== "string" || !row.sessionId) return null;
  const hash = typeof row.hash === "string" ? parseBeatSaberPackHash(row.hash) : null;
  if (!hash) return null;
  if (typeof row.token !== "string" || !BEATSABER_PACK_TOKEN_RE.test(row.token)) return null;
  return { sessionId: row.sessionId, hash, token: row.token };
}

function parsePendingClear(raw: unknown): PendingQuestClear | null {
  const row = object(raw);
  if (!row) return null;
  if (
    typeof row.observedAt !== "number" || !Number.isFinite(row.observedAt) ||
    typeof row.attempts !== "number" || !Number.isSafeInteger(row.attempts) || row.attempts < 0 ||
    typeof row.nextRetryAt !== "number" || !Number.isFinite(row.nextRetryAt)
  ) return null;
  return { observedAt: row.observedAt, attempts: row.attempts, nextRetryAt: row.nextRetryAt };
}

function parsePersistedLargeImageUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw) return null;
  if (raw === BEAT_SABER_COVER_URL || parseBeatSaberCoverToken(raw) !== null) return raw;
  return null;
}

export function parseLifecycle(raw: unknown): QuestLifecycleMeta {
  const row = object(raw);
  if (!row) return defaultLifecycle();
  const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null);
  const str = (value: unknown) => (typeof value === "string" ? value : null);
  const int = (value: unknown) => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0);
  return {
    active: row.active === true,
    appStartedAt: num(row.appStartedAt),
    lastObservedAt: num(row.lastObservedAt) ?? 0,
    lastCommittedAt: num(row.lastCommittedAt) ?? 0,
    graceUntil: num(row.graceUntil),
    lastDetails: str(row.lastDetails),
    lastState: str(row.lastState),
    lastLargeImageUrl: parsePersistedLargeImageUrl(row.lastLargeImageUrl),
    endedAt: num(row.endedAt),
    liveSessionId: str(row.liveSessionId),
    livePaused: row.livePaused === true,
    reannounceAttempts: int(row.reannounceAttempts),
    lastReannounceAt: num(row.lastReannounceAt) ?? 0,
    reannounceDeadline: num(row.reannounceDeadline),
    pendingClear: parsePendingClear(row.pendingClear),
    activePack: parseActivePack(row.activePack),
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
  // 1005/1006/1015 为接收端保留码，不能回传给 close。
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

export function desiredLifecycleAlarmAt(params: {
  lifecycle: QuestLifecycleMeta;
  lastPublisherSeenAt: number;
  publisherSilenceMs: number;
  endedSessionLingerMs: number;
}): number | null {
  const { lifecycle, lastPublisherSeenAt, publisherSilenceMs, endedSessionLingerMs } = params;
  const candidates: number[] = [];
  if (lifecycle.pendingClear !== null) candidates.push(lifecycle.pendingClear.nextRetryAt);
  if (lifecycle.graceUntil !== null) {
    candidates.push(lifecycle.graceUntil);
  } else if (lifecycle.active) {
    candidates.push(lastPublisherSeenAt + publisherSilenceMs);
  }
  if (lifecycle.reannounceDeadline !== null) candidates.push(lifecycle.reannounceDeadline);
  if (lifecycle.endedAt !== null) candidates.push(lifecycle.endedAt + endedSessionLingerMs);
  return candidates.length ? Math.min(...candidates) : null;
}

export class BeatSaberAlarmScheduler {
  private readonly storage: LifecycleStorage;
  private scheduledAt: number | null = null;

  constructor(storage: LifecycleStorage) {
    this.storage = storage;
  }

  async hydrate(): Promise<void> {
    this.scheduledAt = await this.storage.getAlarm();
  }

  clearCached(): void {
    this.scheduledAt = null;
  }

  // 活跃高频帧期间不反复写闹钟；仅在尚未挂闹钟时补挂，每分钟至多巡检一次。
  async ensureIfUnset(target: number | null, now: number): Promise<void> {
    if (target === null) return;
    if (this.scheduledAt !== null && this.scheduledAt <= target) return;
    const at = Math.max(now + 100, target);
    await this.storage.setAlarm(at);
    this.scheduledAt = at;
  }

  async sync(target: number | null, now: number): Promise<void> {
    if (target === null) {
      if (this.scheduledAt !== null || (await this.storage.getAlarm()) !== null) {
        await this.storage.deleteAlarm();
      }
      this.scheduledAt = null;
      return;
    }
    const at = Math.max(now + 100, target);
    if (this.scheduledAt !== null && Math.abs(this.scheduledAt - at) < 500) return;
    await this.storage.setAlarm(at);
    this.scheduledAt = at;
  }
}
