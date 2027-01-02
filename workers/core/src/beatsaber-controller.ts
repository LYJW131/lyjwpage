import type { RoomBroadcastMessage, StateEventPayload } from "@shared/beatsaber-protocol";
import { BeatSaberRoomState } from "@shared/beatsaber-room-state";
import { decodeCoverJpegBytes, parseIngestControlMessage, parseViewerControlMessage } from "@shared/beatsaber-validate";
import type { PreparedQuestReport } from "@shared/ingest/quest";
import { BEAT_SABER_COVER_URL } from "@shared/quest";

import {
  BEATSABER_ROOM_ID,
  BeatSaberAlarmScheduler,
  LIFECYCLE_STORAGE_KEY,
  defaultLifecycle,
  desiredLifecycleAlarmAt,
  parseLifecycle,
  readAttachment,
  resolveTimingConfig,
  safeClose,
  sendJson,
  toUint8Array,
  type BeatSaberTimingConfig,
  type BeatSaberTimingOptions,
  type LifecycleStorage,
  type PublisherAttachment,
  type QuestLifecycleMeta,
  type RoomRuntime,
  type RoomSocket,
} from "./beatsaber-lifecycle";
import { beatSaberCoverToken, beatSaberSongCoverPath } from "./beatsaber-quest";
import { BeatSaberQuestSync } from "./beatsaber-quest-sync";
import { BeatSaberSocketHub } from "./beatsaber-sockets";

interface ActiveSongCover {
  sessionId: string;
  token: string;
  bytes: Uint8Array<ArrayBuffer>;
}

export interface BeatSaberControllerOptions extends BeatSaberTimingOptions {
  roomId?: string;
  runtime: RoomRuntime;
  storage: LifecycleStorage;
  commitQuest: (command: PreparedQuestReport) => Promise<void>;
  now?: () => number;
}

export class BeatSaberRoomController {
  private readonly storage: LifecycleStorage;
  private readonly sockets: BeatSaberSocketHub;
  private readonly alarms: BeatSaberAlarmScheduler;
  private readonly questSync: BeatSaberQuestSync;
  private readonly config: BeatSaberTimingConfig;
  private readonly now: () => number;

  readonly room: BeatSaberRoomState;
  private lifecycle: QuestLifecycleMeta = defaultLifecycle();
  private hydration: Promise<void> | null = null;
  private activeCover: ActiveSongCover | null = null;

  constructor(opts: BeatSaberControllerOptions) {
    this.storage = opts.storage;
    this.config = resolveTimingConfig(opts);
    this.sockets = new BeatSaberSocketHub(opts.runtime, this.config.maxViewers);
    this.alarms = new BeatSaberAlarmScheduler(opts.storage);
    this.now = opts.now ?? (() => Date.now());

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
  }

  canAcceptViewer(): boolean {
    return this.sockets.canAcceptViewer();
  }

  async getActiveCover(token: string): Promise<Uint8Array<ArrayBuffer> | null> {
    await this.ensureHydrated();
    const cover = this.activeCover;
    if (!cover || cover.token !== token) return null;
    const session = this.room.getSession();
    const status = this.room.getStatus();
    if (!session || session.sessionId !== cover.sessionId || (status !== "live" && status !== "paused")) {
      return null;
    }
    const now = this.now();
    if (!this.lifecycle.active) return null;
    if (this.lifecycle.graceUntil !== null) {
      if (now >= this.lifecycle.graceUntil) return null;
    } else if (!this.sockets.findActivePublisher() || now - this.sockets.getLastPublisherSeenAt() >= this.config.publisherSilenceMs) {
      return null;
    }
    return cover.bytes;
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
    const now = this.now();
    const mark = readAttachment(ws);
    if (!mark) return;

    if (mark.role === "viewer") {
      if (typeof message !== "string") return;
      const ping = parseViewerControlMessage(message);
      if (ping) sendJson(ws, { type: "pong", data: { t: ping.t, serverNowMs: now } } satisfies RoomBroadcastMessage);
      return;
    }

    if (!this.sockets.isCurrentPublisher(mark)) return;

    if (typeof message !== "string") {
      await this.handlePublisherBinary(ws, mark, toUint8Array(message), now);
      return;
    }

    const parsed = parseIngestControlMessage(message);
    if (!parsed.ok) {
      sendJson(ws, { type: "error", error: parsed.error });
      return;
    }

    switch (parsed.value.type) {
      case "ping":
        // 仅回传输保活 pong，不刷新活跃时刻，避免无 presence/帧的旧客户端靠 JSON ping 无限续在玩。
        sendJson(ws, { type: "pong", data: { t: parsed.value.t, serverNowMs: now } } satisfies RoomBroadcastMessage);
        return;
      case "presence":
        await this.handlePresence(ws, mark, parsed.value.data.active, now);
        return;
      case "session_start":
        await this.handleSessionStart(ws, mark, parsed.value.data, parsed.wireBytes, now);
        return;
      case "notes":
        await this.handleNotes(ws, mark, parsed.value.data, parsed.wireBytes, now);
        return;
      case "state":
        await this.handleState(ws, mark, parsed.value.data, now);
        return;
    }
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
        this.clearEvictedLevelMeta();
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

  private async onActiveStreamIngest(ws: RoomSocket, mark: PublisherAttachment, now: number, duplicate: boolean): Promise<void> {
    this.sockets.recordPublisherSeen(now);
    this.sockets.maybePersistPublisherMark(ws, mark, now, true);
    const hadGrace = this.lifecycle.graceUntil !== null;
    const hadPendingClear = this.lifecycle.pendingClear !== null;
    const becameActive = !this.lifecycle.active;
    if (becameActive || hadGrace || hadPendingClear) {
      this.lifecycle.active = true;
      if (this.lifecycle.appStartedAt === null) this.lifecycle.appStartedAt = now;
      this.lifecycle.graceUntil = null;
      this.lifecycle.pendingClear = null;
      const { details, state, largeImageUrl } = this.currentSongQuestState();
      await this.questSync.commitPlaying(details, state, now, largeImageUrl, "heartbeat");
      await this.syncAlarm(now);
      return;
    }
    if (!duplicate && now - this.lifecycle.lastCommittedAt >= this.config.questFrameHeartbeatMs) {
      const { details, state, largeImageUrl } = this.currentSongQuestState();
      this.questSync.scheduleFrameHeartbeat(details, state, now, largeImageUrl);
    }
    await this.ensureAlarmIfUnset(now);
  }

  private async handlePublisherBinary(ws: RoomSocket, mark: PublisherAttachment, raw: Uint8Array, now: number): Promise<void> {
    if (!this.room.getSession()) {
      if (this.lifecycle.liveSessionId !== null) {
        await this.tryPromptReannounceOrError(ws, mark, now);
        return;
      }
      sendJson(ws, { type: "error", error: "Session not active" });
      return;
    }

    const result = this.room.ingestBinaryPoseBatch(raw, now);
    if (!result.ok) {
      sendJson(ws, { type: "error", error: result.error });
      return;
    }

    await this.onActiveStreamIngest(ws, mark, now, result.duplicate === true);
  }

  private async handlePresence(ws: RoomSocket, mark: PublisherAttachment, active: boolean, now: number): Promise<void> {
    this.sockets.recordPublisherSeen(now);
    this.sockets.persistPublisherMark(ws, mark, now, active);

    if (!active) {
      this.endAndReset(now);
      if (this.lifecycle.active || this.lifecycle.graceUntil !== null || this.lifecycle.liveSessionId !== null) {
        await this.questSync.commitClear(now);
      } else if (this.lifecycle.endedAt !== null) {
        this.lifecycle.endedAt = null;
        await this.persistLifecycle();
      }
      await this.syncAlarm(now);
      return;
    }

    if (this.lifecycle.endedAt !== null && now - this.lifecycle.endedAt >= this.config.endedSessionLingerMs) {
      if (this.room.getStatus() === "ended") this.room.resetToIdle();
      this.lifecycle.endedAt = null;
    }

    const wasActive = this.lifecycle.active;
    const hadGrace = this.lifecycle.graceUntil !== null;
    const hadPendingClear = this.lifecycle.pendingClear !== null;
    this.lifecycle.active = true;
    if (this.lifecycle.appStartedAt === null) this.lifecycle.appStartedAt = now;
    this.lifecycle.pendingClear = null;

    // 休眠丢失内存会话期间收到前台心跳：保住原歌名与封面路径并至多引导重连一次；重连后仍无 session_start 则在静默窗后回落菜单。
    if (!this.room.getSession() && this.lifecycle.liveSessionId !== null) {
      const preservedCover = this.lifecycle.lastLargeImageUrl ?? BEAT_SABER_COVER_URL;
      const due = !wasActive || hadGrace || hadPendingClear || now - this.lifecycle.lastCommittedAt >= this.config.questHeartbeatMinMs;
      if (this.lifecycle.reannounceAttempts === 0) {
        if (due) await this.questSync.commitPlaying(this.lifecycle.lastDetails, this.lifecycle.lastState, now, preservedCover);
        await this.promptSessionReannounce(ws, mark, now, false);
        return;
      }
      this.lifecycle.graceUntil = null;
      if (this.lifecycle.reannounceDeadline === null) {
        this.lifecycle.reannounceDeadline = now + this.config.reannounceSettleMs;
        if (due) await this.questSync.commitPlaying(this.lifecycle.lastDetails, this.lifecycle.lastState, now, preservedCover);
        else await this.persistLifecycle();
        await this.syncAlarm(now);
        return;
      }
      if (now < this.lifecycle.reannounceDeadline) {
        await this.persistLifecycle();
        await this.syncAlarm(now);
        return;
      }
      this.endAndReset(now);
      this.clearEvictedLevelMeta();
    } else {
      this.lifecycle.graceUntil = null;
    }

    const { details, state, largeImageUrl } = this.currentSongQuestState();
    const stateChanged =
      details !== this.lifecycle.lastDetails ||
      state !== this.lifecycle.lastState ||
      largeImageUrl !== this.lifecycle.lastLargeImageUrl;
    if (!wasActive || hadGrace || hadPendingClear || stateChanged || now - this.lifecycle.lastCommittedAt >= this.config.questHeartbeatMinMs) {
      await this.questSync.commitPlaying(details, state, now, largeImageUrl);
    } else {
      await this.persistLifecycle();
    }
    if (!wasActive || hadGrace || hadPendingClear) await this.syncAlarm(now);
    else await this.ensureAlarmIfUnset(now);
  }

  private async handleSessionStart(
    ws: RoomSocket,
    mark: PublisherAttachment,
    session: Parameters<BeatSaberRoomState["startSession"]>[0],
    wireBytes: number,
    now: number,
  ): Promise<void> {
    this.sockets.recordPublisherSeen(now);
    this.sockets.persistPublisherMark(ws, mark, now, true);
    const result = this.room.startSession(session, wireBytes, now);
    if (result.ignored) return;
    if (!result.resumed) this.activeCover = null;

    const wasActive = this.lifecycle.active;
    const hadGrace = this.lifecycle.graceUntil !== null;
    const hadPendingClear = this.lifecycle.pendingClear !== null;
    this.lifecycle.active = true;
    if (this.lifecycle.appStartedAt === null) this.lifecycle.appStartedAt = now;
    this.lifecycle.graceUntil = null;
    this.lifecycle.endedAt = null;
    this.lifecycle.liveSessionId = session.sessionId;
    this.lifecycle.livePaused = this.room.getStatus() === "paused";
    this.lifecycle.reannounceAttempts = 0;
    this.lifecycle.reannounceDeadline = null;
    this.lifecycle.pendingClear = null;

    let largeImageUrl = BEAT_SABER_COVER_URL;
    if (result.resumed && this.activeCover?.sessionId === session.sessionId) {
      largeImageUrl = beatSaberSongCoverPath(this.activeCover.token);
    } else if (session.song.cover) {
      const bytes = decodeCoverJpegBytes(session.song.cover);
      if (bytes) {
        const token = await beatSaberCoverToken(session.sessionId, bytes);
        const current = this.room.getSession();
        const status = this.room.getStatus();
        if (!current || current.sessionId !== session.sessionId || (status !== "live" && status !== "paused")) {
          return;
        }
        this.activeCover = { sessionId: session.sessionId, token, bytes };
        largeImageUrl = beatSaberSongCoverPath(token);
      } else {
        this.activeCover = null;
      }
    } else {
      this.activeCover = null;
    }

    const details = session.song.songName;
    const state = session.song.difficulty;
    const stateChanged =
      details !== this.lifecycle.lastDetails ||
      state !== this.lifecycle.lastState ||
      largeImageUrl !== this.lifecycle.lastLargeImageUrl;
    if (!wasActive || hadGrace || hadPendingClear || stateChanged || now - this.lifecycle.lastCommittedAt >= this.config.questHeartbeatMinMs) {
      await this.questSync.commitPlaying(details, state, now, largeImageUrl);
    } else {
      await this.persistLifecycle();
    }
    await this.syncAlarm(now);
  }

  private async handleNotes(
    ws: RoomSocket,
    mark: PublisherAttachment,
    payload: Parameters<BeatSaberRoomState["ingestNotes"]>[0],
    wireBytes: number,
    now: number,
  ): Promise<void> {
    if (!this.room.getSession()) {
      if (this.lifecycle.liveSessionId !== null) {
        await this.tryPromptReannounceOrError(ws, mark, now);
        return;
      }
      sendJson(ws, { type: "error", error: "Session mismatch or not active" });
      return;
    }

    const result = this.room.ingestNotes(payload, wireBytes, now);
    if (!result.ok) {
      sendJson(ws, { type: "error", error: result.error });
      return;
    }

    await this.onActiveStreamIngest(ws, mark, now, result.duplicate === true);
  }

  private async handleState(
    ws: RoomSocket,
    mark: PublisherAttachment,
    event: Parameters<BeatSaberRoomState["handleStateEvent"]>[0],
    now: number,
  ): Promise<void> {
    if (!this.room.getSession()) {
      if (event.type === "end" && this.lifecycle.liveSessionId === event.sessionId) {
        // 断线或休眠期间单曲已结束：只向在线观众补发 state:end，绝不回播旧动作。
        this.sockets.recordPublisherSeen(now);
        this.sockets.persistPublisherMark(ws, mark, now, true);
        this.endAndReset(now, event);
        this.clearEvictedLevelMeta();
        this.lifecycle.endedAt = null;
        this.lifecycle.graceUntil = null;
        this.lifecycle.pendingClear = null;
        if (this.lifecycle.active) await this.questSync.commitPlaying(null, null, now, BEAT_SABER_COVER_URL);
        else await this.persistLifecycle();
        await this.syncAlarm(now);
        return;
      }
      if (event.type !== "end" && this.lifecycle.liveSessionId !== null) {
        await this.tryPromptReannounceOrError(ws, mark, now);
        return;
      }
      sendJson(ws, { type: "error", error: "Session mismatch or not started" });
      return;
    }

    const result = this.room.handleStateEvent(event, now);
    if (!result.ok) {
      sendJson(ws, { type: "error", error: result.error });
      return;
    }

    this.sockets.recordPublisherSeen(now);
    this.sockets.persistPublisherMark(ws, mark, now, true);

    const hadGrace = this.lifecycle.graceUntil !== null;
    this.lifecycle.graceUntil = null;
    this.lifecycle.pendingClear = null;

    if (event.type === "pause" || event.type === "resume") {
      this.lifecycle.livePaused = event.type === "pause";
      await this.persistLifecycle();
      if (hadGrace) await this.syncAlarm(now);
      else await this.ensureAlarmIfUnset(now);
      return;
    }

    if (!result.duplicate) {
      this.activeCover = null;
      this.clearEvictedLevelMeta();
      this.lifecycle.endedAt = now;
      if (this.lifecycle.active) await this.questSync.commitPlaying(null, null, now, BEAT_SABER_COVER_URL);
      else await this.persistLifecycle();
      await this.syncAlarm(now);
    } else if (hadGrace) {
      await this.persistLifecycle();
      await this.syncAlarm(now);
    }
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
    this.activeCover = null;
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

  private clearEvictedLevelMeta(): void {
    this.lifecycle.liveSessionId = null;
    this.lifecycle.livePaused = false;
    this.lifecycle.reannounceAttempts = 0;
    this.lifecycle.reannounceDeadline = null;
    this.lifecycle.lastDetails = null;
    this.lifecycle.lastState = null;
    this.lifecycle.lastLargeImageUrl = null;
  }

  private currentSongQuestState(): { details: string | null; state: string | null; largeImageUrl: string } {
    const session = this.room.getSession();
    const status = this.room.getStatus();
    if (session && (status === "live" || status === "paused")) {
      const largeImageUrl = this.activeCover?.sessionId === session.sessionId
        ? beatSaberSongCoverPath(this.activeCover.token)
        : BEAT_SABER_COVER_URL;
      return { details: session.song.songName, state: session.song.difficulty, largeImageUrl };
    }
    return { details: null, state: null, largeImageUrl: BEAT_SABER_COVER_URL };
  }

  private async persistLifecycle(): Promise<void> {
    await this.storage.put(LIFECYCLE_STORAGE_KEY, {
      ...this.lifecycle,
      pendingClear: this.lifecycle.pendingClear ? { ...this.lifecycle.pendingClear } : null,
    });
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
