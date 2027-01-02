import type { RoomBroadcastMessage, StateEventPayload } from "@shared/beatsaber-protocol";
import { BeatSaberRoomState } from "@shared/beatsaber-room-state";
import { parseViewerControlMessage } from "@shared/beatsaber-validate";
import type { PreparedQuestReport } from "@shared/ingest/quest";
import { BEAT_SABER_COVER_URL } from "@shared/quest";

import { BeatSaberIngestHandler } from "./beatsaber-ingest";
import {
  BEATSABER_ROOM_ID,
  BeatSaberAlarmScheduler,
  LIFECYCLE_STORAGE_KEY,
  clearEvictedLevelMeta,
  cloneLifecycleForStorage,
  defaultLifecycle,
  desiredLifecycleAlarmAt,
  parseLifecycle,
  readAttachment,
  resolveTimingConfig,
  safeClose,
  sendJson,
  type BeatSaberTimingConfig,
  type BeatSaberTimingOptions,
  type LifecycleStorage,
  type PublisherAttachment,
  type QuestLifecycleMeta,
  type RoomRuntime,
  type RoomSocket,
} from "./beatsaber-lifecycle";
import { BeatSaberQuestSync } from "./beatsaber-quest-sync";
import { BeatSaberSessionAssets, type PackProbe } from "./beatsaber-session-assets";
import { BeatSaberSocketHub } from "./beatsaber-sockets";

export interface BeatSaberControllerOptions extends BeatSaberTimingOptions {
  roomId?: string;
  runtime: RoomRuntime;
  storage: LifecycleStorage;
  commitQuest: (command: PreparedQuestReport) => Promise<void>;
  hasPack?: PackProbe;
  now?: () => number;
}

export class BeatSaberRoomController {
  private readonly storage: LifecycleStorage;
  private readonly sockets: BeatSaberSocketHub;
  private readonly alarms: BeatSaberAlarmScheduler;
  private readonly questSync: BeatSaberQuestSync;
  private readonly assets: BeatSaberSessionAssets;
  private readonly ingest: BeatSaberIngestHandler;
  private readonly config: BeatSaberTimingConfig;
  private readonly now: () => number;

  readonly room: BeatSaberRoomState;
  private lifecycle: QuestLifecycleMeta = defaultLifecycle();
  private hydration: Promise<void> | null = null;
  private publisherQueue: Promise<void> = Promise.resolve();

  constructor(opts: BeatSaberControllerOptions) {
    this.storage = opts.storage;
    this.config = resolveTimingConfig(opts);
    this.sockets = new BeatSaberSocketHub(opts.runtime, this.config.maxViewers);
    this.alarms = new BeatSaberAlarmScheduler(opts.storage);
    this.now = opts.now ?? (() => Date.now());
    this.assets = new BeatSaberSessionAssets({
      randomId: () => opts.runtime.randomId(),
      hasPack: opts.hasPack,
      packHeadTimeoutMs: this.config.packHeadTimeoutMs,
    });

    this.questSync = new BeatSaberQuestSync({
      lifecycle: () => this.lifecycle,
      persistLifecycle: () => this.persistLifecycle(),
      syncAlarm: () => this.syncAlarm(this.now()),
      commitQuest: opts.commitQuest,
      waitUntil: (promise) => opts.runtime.waitUntil(promise),
      clearRetryBaseMs: this.config.clearRetryBaseMs,
      clearRetryMaxAttempts: this.config.clearRetryMaxAttempts,
    });

    this.room = new BeatSaberRoomState(opts.roomId ?? BEATSABER_ROOM_ID, {
      viewerCount: () => this.sockets.viewerCount(),
      broadcastJson: (msg) => this.sockets.broadcastJson(msg),
      broadcastBinary: (buf) => this.sockets.broadcastBinary(buf),
    });

    this.ingest = new BeatSaberIngestHandler({
      room: this.room,
      sockets: this.sockets,
      questSync: this.questSync,
      assets: this.assets,
      config: this.config,
      lifecycle: () => this.lifecycle,
      persistLifecycle: () => this.persistLifecycle(),
      ensureAlarmIfUnset: (now) => this.ensureAlarmIfUnset(now),
      syncAlarm: (now) => this.syncAlarm(now),
      promptSessionReannounce: (ws, mark, now, sendError) => this.promptSessionReannounce(ws, mark, now, sendError),
      tryPromptReannounceOrError: (ws, mark, now) => this.tryPromptReannounceOrError(ws, mark, now),
      endAndReset: (now, event) => this.endAndReset(now, event),
    });
  }

  canAcceptViewer(): boolean {
    return this.sockets.canAcceptViewer();
  }

  async getActiveCover(token: string): Promise<Uint8Array<ArrayBuffer> | null> {
    await this.ensureHydrated();
    return this.assets.getActiveCover({
      token,
      session: this.room.getSession(),
      status: this.room.getStatus(),
      now: this.now(),
      lifecycle: this.lifecycle,
      sockets: this.sockets,
      config: this.config,
    });
  }

  async getActivePack(token: string): Promise<string | null> {
    await this.ensureHydrated();
    return this.assets.getActivePack({
      token,
      session: this.room.getSession(),
      status: this.room.getStatus(),
      now: this.now(),
      lifecycle: this.lifecycle,
      sockets: this.sockets,
      config: this.config,
    });
  }

  private ensureHydrated(): Promise<void> {
    if (!this.hydration) {
      const promise = (async () => {
        this.lifecycle = parseLifecycle(await this.storage.get(LIFECYCLE_STORAGE_KEY));
        await this.alarms.hydrate();
        this.sockets.hydrateFromSockets(this.lifecycle.lastObservedAt);
      })().catch((error) => {
        if (this.hydration === promise) this.hydration = null;
        throw error;
      });
      this.hydration = promise;
    }
    return this.hydration;
  }

  private enqueuePublisher(work: () => Promise<void>): Promise<void> {
    const next = this.publisherQueue.then(work, work);
    this.publisherQueue = next.catch(() => {});
    return next;
  }

  async onIngestConnect(ws: RoomSocket): Promise<void> {
    await this.ensureHydrated();
    const now = this.now();
    this.sockets.replacePublisher(ws, now);

    // 仅 TCP 建连不算前台活跃：若原会话仍在活跃态则挂宽限，等待新连接发 presence/session_start 消解。
    if (this.lifecycle.active && this.lifecycle.graceUntil === null) {
      this.lifecycle.graceUntil = now + this.config.reconnectGraceMs;
      await this.persistLifecycle();
    }
    await this.syncAlarm(now);
  }

  async onWatchConnect(ws: RoomSocket): Promise<void> {
    const now = this.now();
    this.sockets.attachViewer(ws, now);
    await this.ensureHydrated();

    if (this.lifecycle.endedAt !== null && now - this.lifecycle.endedAt >= this.config.endedSessionLingerMs) {
      this.room.resetToIdle();
      this.lifecycle.endedAt = null;
      await this.persistLifecycle();
      await this.syncAlarm(now);
    }

    if (sendJson(ws, { type: "snapshot", data: this.room.getSnapshot(now) } satisfies RoomBroadcastMessage)) {
      const catchup = this.room.buildCatchupPoseBatch(undefined, now);
      if (catchup) {
        try {
          ws.send(catchup);
        } catch {
          safeClose(ws, 1011, "Send failed");
        }
      }
    }
    // 新观众刚拿到含最新人数的 snapshot，只需向其余已连观众广播 viewers。
    this.sockets.broadcastViewers(now, { skipRecipient: ws });

    // DO 休眠丢失内存会话后新观众接入：至多引导在线发布端重连一次以重发 session_start + pause/resume。
    if (!this.room.getSession() && this.lifecycle.liveSessionId !== null && this.lifecycle.reannounceAttempts === 0) {
      const live = this.sockets.findActivePublisher();
      if (live) await this.promptSessionReannounce(live.ws, live.mark, now, false);
    }
  }

  async onMessage(ws: RoomSocket, message: string | ArrayBuffer | Uint8Array): Promise<void> {
    await this.ensureHydrated();
    const mark = readAttachment(ws);
    if (!mark) return;

    if (mark.role === "viewer") {
      if (typeof message !== "string") return;
      const ping = parseViewerControlMessage(message);
      if (ping) sendJson(ws, { type: "pong", data: { t: ping.t, serverNowMs: this.now() } } satisfies RoomBroadcastMessage);
      return;
    }

    await this.enqueuePublisher(async () => {
      const latestMark = readAttachment(ws);
      if (!latestMark || latestMark.role !== "publisher" || !this.sockets.isCurrentPublisher(latestMark)) return;
      await this.ingest.handleMessage(ws, latestMark, message, this.now());
    });
  }

  async onClose(ws: RoomSocket, code?: number): Promise<void> {
    await this.ensureHydrated();
    safeClose(ws, code);
    const mark = readAttachment(ws);
    const now = this.now();
    if (!mark || mark.role === "viewer") {
      this.sockets.broadcastViewers(now, { leaving: ws });
      return;
    }
    await this.handlePublisherDrop(ws, mark, now);
  }

  async onError(ws: RoomSocket): Promise<void> {
    await this.ensureHydrated();
    const mark = readAttachment(ws);
    const now = this.now();
    if (!mark || mark.role === "viewer") {
      this.sockets.broadcastViewers(now, { leaving: ws });
      return;
    }
    safeClose(ws, 1011, "Socket error");
    await this.handlePublisherDrop(ws, mark, now);
  }

  async onAlarm(): Promise<void> {
    await this.ensureHydrated();
    this.alarms.clearCached();
    const now = this.now();

    if (this.lifecycle.pendingClear !== null) {
      await this.questSync.retryPendingClear(now);
    }

    if (this.lifecycle.graceUntil !== null && now >= this.lifecycle.graceUntil) {
      this.endAndReset(now);
      await this.questSync.commitClear(now);
      await this.questSync.drain();
      await this.syncAlarm(now);
      return;
    }

    if (this.lifecycle.active && this.lifecycle.graceUntil === null) {
      const silent = now - this.sockets.getLastPublisherSeenAt() >= this.config.publisherSilenceMs;
      if (!this.sockets.findActivePublisher() || silent) {
        this.sockets.closeActivePublishers(1001, "Publisher silent");
        this.endAndReset(now);
        await this.questSync.commitClear(now);
        await this.questSync.drain();
        await this.syncAlarm(now);
        return;
      }
    }

    if (this.lifecycle.reannounceDeadline !== null && now >= this.lifecycle.reannounceDeadline) {
      if (!this.room.getSession() && this.lifecycle.liveSessionId !== null) {
        this.endAndReset(now);
        clearEvictedLevelMeta(this.lifecycle);
        if (this.lifecycle.active) {
          await this.questSync.commitPlaying(null, null, now, BEAT_SABER_COVER_URL);
          await this.questSync.drain();
        } else {
          await this.persistLifecycle();
        }
      } else {
        this.lifecycle.reannounceDeadline = null;
        await this.persistLifecycle();
      }
    }

    if (this.lifecycle.endedAt !== null && now - this.lifecycle.endedAt >= this.config.endedSessionLingerMs) {
      if (this.room.getStatus() === "ended") this.room.resetToIdle();
      this.lifecycle.endedAt = null;
      await this.persistLifecycle();
    }

    await this.syncAlarm(now);
  }

  private async handlePublisherDrop(ws: RoomSocket, mark: PublisherAttachment, now: number): Promise<void> {
    if (!this.sockets.claimActivePublisherDrop(ws, mark)) return;

    const roomStatus = this.room.getStatus();
    if (this.lifecycle.active || roomStatus === "live" || roomStatus === "paused") {
      if (this.lifecycle.graceUntil === null) {
        this.lifecycle.graceUntil = now + this.config.reconnectGraceMs;
        await this.persistLifecycle();
      }
      await this.syncAlarm(now);
      return;
    }

    if (roomStatus === "ended" || this.lifecycle.endedAt !== null) {
      this.room.resetToIdle();
      this.lifecycle.endedAt = null;
      await this.persistLifecycle();
    }
    await this.syncAlarm(now);
  }

  private canPromptReannounce(now: number): boolean {
    if (this.lifecycle.reannounceAttempts >= this.config.maxReannounceAttempts) return false;
    return this.lifecycle.lastReannounceAt === 0 || now - this.lifecycle.lastReannounceAt >= this.config.reannounceCooldownMs;
  }

  private async tryPromptReannounceOrError(ws: RoomSocket, mark: PublisherAttachment, now: number): Promise<void> {
    if (this.canPromptReannounce(now)) {
      await this.promptSessionReannounce(ws, mark, now, true);
      return;
    }
    sendJson(ws, { type: "error", error: "Session state reset; please resend session_start" });
  }

  // DO 休眠丢失内存会话时以 1012 引导发布端重连重发 session_start，同时挂宽限保住 Quest 在玩状态。
  private async promptSessionReannounce(
    ws: RoomSocket,
    mark: PublisherAttachment,
    now: number,
    sendError: boolean,
  ): Promise<void> {
    if (sendError) sendJson(ws, { type: "error", error: "Session state reset; please resend session_start" });
    this.lifecycle.reannounceAttempts += 1;
    this.lifecycle.lastReannounceAt = now;
    if (this.lifecycle.graceUntil === null) this.lifecycle.graceUntil = now + this.config.reconnectGraceMs;
    await this.persistLifecycle();
    await this.syncAlarm(now);
    this.sockets.retirePublisher(ws, mark, 1012, "Session state reset");
  }

  private endAndReset(now: number, event?: StateEventPayload): void {
    this.assets.clearCover();
    this.lifecycle.activePack = null;
    const sessionId = this.lifecycle.liveSessionId;
    // 休眠只保留会话 ID 和连接。内存中已无房间时，在线观众仍需要结束事件。
    if (this.room.endAndReset(now) || sessionId === null) return;
    this.sockets.broadcastJson({
      type: "state",
      data: {
        event: event ?? { sessionId, type: "end", reason: "quit", songTime: 0, atMs: now },
        status: "ended",
        stats: this.room.getStats(now),
        serverNowMs: now,
      },
    });
  }

  private async persistLifecycle(): Promise<void> {
    await this.storage.put(LIFECYCLE_STORAGE_KEY, cloneLifecycleForStorage(this.lifecycle));
  }

  private desiredAlarmAt(): number | null {
    return desiredLifecycleAlarmAt({
      lifecycle: this.lifecycle,
      lastPublisherSeenAt: this.sockets.getLastPublisherSeenAt(),
      publisherSilenceMs: this.config.publisherSilenceMs,
      endedSessionLingerMs: this.config.endedSessionLingerMs,
    });
  }

  private ensureAlarmIfUnset(now: number): Promise<void> {
    return this.alarms.ensureIfUnset(this.desiredAlarmAt(), now);
  }

  private syncAlarm(now: number): Promise<void> {
    return this.alarms.sync(this.desiredAlarmAt(), now);
  }
}
