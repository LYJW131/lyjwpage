// BeatSaberRoom DO 编排控制器（无 cloudflare:workers 依赖，可直接做休眠与行为单测）。

import type { RoomBroadcastMessage } from "@shared/beatsaber-protocol";
import { BeatSaberRoomState } from "@shared/beatsaber-room-state";
import { parseIngestControlMessage, parseViewerControlMessage } from "@shared/beatsaber-validate";
import type { PreparedQuestReport } from "@shared/ingest/quest";

import {
  BEATSABER_ROOM_ID,
  ENDED_SESSION_LINGER_MS,
  LIFECYCLE_STORAGE_KEY,
  MAX_VIEWERS,
  PUBLISHER_MARK_PERSIST_MS,
  PUBLISHER_SILENCE_MS,
  QUEST_FRAME_HEARTBEAT_MS,
  QUEST_HEARTBEAT_MIN_MS,
  RECONNECT_GRACE_MS,
  defaultLifecycle,
  parseLifecycle,
  readAttachment,
  rejectBeatSaberIngestRequest,
  rejectBeatSaberWatchRequest,
  safeClose,
  sendJson,
  toUint8Array,
  trySerializeAttachment,
  type LifecycleStorage,
  type PublisherAttachment,
  type QuestLifecycleMeta,
  type RoomRuntime,
  type RoomSocket,
  type SocketAttachment,
  type SocketTag,
  type ViewerAttachment,
} from "./beatsaber-lifecycle";
import { buildBeatSaberPlaying, buildQuestReport } from "./beatsaber-quest";

export {
  BEATSABER_ROOM_ID,
  ENDED_SESSION_LINGER_MS,
  MAX_VIEWERS,
  PUBLISHER_MARK_PERSIST_MS,
  PUBLISHER_SILENCE_MS,
  QUEST_FRAME_HEARTBEAT_MS,
  QUEST_HEARTBEAT_MIN_MS,
  RECONNECT_GRACE_MS,
  rejectBeatSaberIngestRequest,
  rejectBeatSaberWatchRequest,
  type LifecycleStorage,
  type PublisherAttachment,
  type QuestLifecycleMeta,
  type RoomRuntime,
  type RoomSocket,
  type SocketAttachment,
  type SocketTag,
  type ViewerAttachment,
};

export interface BeatSaberControllerOptions {
  roomId?: string;
  runtime: RoomRuntime;
  storage: LifecycleStorage;
  commitQuest: (command: PreparedQuestReport) => Promise<void>;
  now?: () => number;
  reconnectGraceMs?: number;
  publisherSilenceMs?: number;
  endedSessionLingerMs?: number;
  questHeartbeatMinMs?: number;
  questFrameHeartbeatMs?: number;
  maxViewers?: number;
}

export class BeatSaberRoomController {
  private readonly runtime: RoomRuntime;
  private readonly storage: LifecycleStorage;
  private readonly commitQuest: (command: PreparedQuestReport) => Promise<void>;
  private readonly now: () => number;
  private readonly reconnectGraceMs: number;
  private readonly publisherSilenceMs: number;
  private readonly endedSessionLingerMs: number;
  private readonly questHeartbeatMinMs: number;
  private readonly questFrameHeartbeatMs: number;
  private readonly maxViewers: number;

  readonly room: BeatSaberRoomState;
  private lifecycle: QuestLifecycleMeta = defaultLifecycle();
  private hydration: Promise<void> | null = null;
  private questTail: Promise<void> = Promise.resolve();
  private currentPublisherId: string | null = null;
  private lastPublisherSeenAt = 0;
  private lastMarkPersistAt = 0;
  private scheduledAlarmAt: number | null = null;

  constructor(opts: BeatSaberControllerOptions) {
    this.runtime = opts.runtime;
    this.storage = opts.storage;
    this.commitQuest = opts.commitQuest;
    this.now = opts.now ?? (() => Date.now());
    this.reconnectGraceMs = opts.reconnectGraceMs ?? RECONNECT_GRACE_MS;
    this.publisherSilenceMs = opts.publisherSilenceMs ?? PUBLISHER_SILENCE_MS;
    this.endedSessionLingerMs = opts.endedSessionLingerMs ?? ENDED_SESSION_LINGER_MS;
    this.questHeartbeatMinMs = opts.questHeartbeatMinMs ?? QUEST_HEARTBEAT_MIN_MS;
    this.questFrameHeartbeatMs = opts.questFrameHeartbeatMs ?? QUEST_FRAME_HEARTBEAT_MS;
    this.maxViewers = opts.maxViewers ?? MAX_VIEWERS;

    this.room = new BeatSaberRoomState(opts.roomId ?? BEATSABER_ROOM_ID, {
      viewerCount: () => this.viewerSockets().length,
      broadcastJson: (msg) => this.broadcastJson(msg),
      broadcastBinary: (buf) => this.broadcastBinary(buf),
    });
  }

  canAcceptViewer(): boolean {
    return this.viewerSockets().length < this.maxViewers;
  }

  // 休眠唤醒后仅从 DO 存储与连接 attachment 恢复极小生命周期元数据，原始帧与谱面从不落库。
  private ensureHydrated(): Promise<void> {
    if (!this.hydration) {
      this.hydration = (async () => {
        this.lifecycle = parseLifecycle(await this.storage.get(LIFECYCLE_STORAGE_KEY));
        this.scheduledAlarmAt = await this.storage.getAlarm();

        let latestPublisher: { ws: RoomSocket; mark: PublisherAttachment } | null = null;
        for (const ws of this.runtime.getSockets("publisher")) {
          const mark = readAttachment(ws);
          if (!mark || mark.role !== "publisher" || mark.superseded) continue;
          if (!latestPublisher || mark.connectedAt >= latestPublisher.mark.connectedAt) {
            latestPublisher = { ws, mark };
          }
        }
        if (latestPublisher) {
          this.currentPublisherId = latestPublisher.mark.id;
          this.lastPublisherSeenAt = Math.max(
            this.lastPublisherSeenAt,
            latestPublisher.mark.lastSeenAt,
            this.lifecycle.lastObservedAt,
          );
          this.lastMarkPersistAt = latestPublisher.mark.lastSeenAt;
        }
      })();
    }
    return this.hydration;
  }

  private viewerSockets(excluding?: RoomSocket): RoomSocket[] {
    const sockets = this.runtime.getSockets("viewer");
    return excluding ? sockets.filter((ws) => ws !== excluding) : sockets;
  }

  private broadcastJson(msg: RoomBroadcastMessage, excluding?: RoomSocket): void {
    const encoded = JSON.stringify(msg);
    for (const ws of this.viewerSockets(excluding)) {
      try {
        ws.send(encoded);
      } catch {
        safeClose(ws, 1011, "Send failed");
      }
    }
  }

  private broadcastBinary(buf: Uint8Array): void {
    for (const ws of this.viewerSockets()) {
      try {
        ws.send(buf);
      } catch {
        safeClose(ws, 1011, "Send failed");
      }
    }
  }

  private broadcastViewers(now: number, excluding?: RoomSocket): void {
    const viewers = this.viewerSockets(excluding).length;
    this.broadcastJson({ type: "viewers", data: { viewers, serverNowMs: now } }, excluding);
  }

  async onIngestConnect(ws: RoomSocket): Promise<void> {
    await this.ensureHydrated();
    const now = this.now();

    // 先把所有旧发布者标记 superseded 再关闭，避免其异步 close 回调误清新发布者的会话与状态。
    for (const existing of this.runtime.getSockets("publisher")) {
      if (existing === ws) continue;
      const prev = readAttachment(existing);
      trySerializeAttachment(existing, prev && prev.role === "publisher"
        ? { ...prev, superseded: true }
        : { role: "publisher", id: "superseded", connectedAt: 0, lastSeenAt: 0, active: false, superseded: true });
      safeClose(existing, 4000, "Replaced by newer publisher");
    }

    const id = this.runtime.randomId();
    this.currentPublisherId = id;
    this.lastPublisherSeenAt = now;
    this.lastMarkPersistAt = now;
    ws.serializeAttachment({
      role: "publisher",
      id,
      connectedAt: now,
      lastSeenAt: now,
      active: false,
    } satisfies PublisherAttachment);

    // 仅建立 TCP/WS 连接不算进入前台：若此前处于活跃态且尚未挂宽限，先挂断线宽限，等新连接发 presence/session_start 再消解。
    if (this.lifecycle.active && this.lifecycle.graceUntil === null) {
      this.lifecycle.graceUntil = now + this.reconnectGraceMs;
      await this.persistLifecycle();
    }
    await this.syncAlarm(now);
  }

  async onWatchConnect(ws: RoomSocket): Promise<void> {
    const now = this.now();
    ws.serializeAttachment({ role: "viewer", connectedAt: now } satisfies ViewerAttachment);
    await this.ensureHydrated();

    if (this.lifecycle.endedAt !== null && now - this.lifecycle.endedAt >= this.endedSessionLingerMs) {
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
    this.broadcastViewers(now);
  }

  async onMessage(ws: RoomSocket, message: string | ArrayBuffer | Uint8Array): Promise<void> {
    await this.ensureHydrated();
    const now = this.now();
    const mark = readAttachment(ws);
    if (!mark) return;

    if (mark.role === "viewer") {
      if (typeof message !== "string") return;
      const ping = parseViewerControlMessage(message);
      if (ping) {
        sendJson(ws, { type: "pong", data: { t: ping.t, serverNowMs: now } } satisfies RoomBroadcastMessage);
      }
      return;
    }

    if (mark.superseded || (this.currentPublisherId !== null && mark.id !== this.currentPublisherId)) return;

    this.lastPublisherSeenAt = now;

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
        this.maybePersistPublisherMark(ws, mark, now, mark.active);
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
      this.broadcastViewers(now, ws);
      return;
    }
    await this.handlePublisherDrop(ws, mark, now);
  }

  async onError(ws: RoomSocket): Promise<void> {
    await this.ensureHydrated();
    const mark = readAttachment(ws);
    const now = this.now();
    if (!mark || mark.role === "viewer") {
      this.broadcastViewers(now, ws);
      return;
    }
    await this.handlePublisherDrop(ws, mark, now);
  }

  async onAlarm(): Promise<void> {
    await this.ensureHydrated();
    this.scheduledAlarmAt = null;
    const now = this.now();

    if (this.lifecycle.graceUntil !== null && now >= this.lifecycle.graceUntil) {
      this.room.endAndReset(now, "quit");
      await this.clearActiveQuest(now);
      await this.syncAlarm(now);
      return;
    }

    if (this.lifecycle.active && this.lifecycle.graceUntil === null) {
      const hasLivePublisher = this.runtime.getSockets("publisher").some((ws) => {
        const mark = readAttachment(ws);
        return mark?.role === "publisher" && !mark.superseded;
      });
      if (!hasLivePublisher || now - this.lastPublisherSeenAt >= this.publisherSilenceMs) {
        this.closeActivePublishers(1001, "Publisher silent");
        this.room.endAndReset(now, "quit");
        await this.clearActiveQuest(now);
        await this.syncAlarm(now);
        return;
      }
    }

    if (this.lifecycle.endedAt !== null && now - this.lifecycle.endedAt >= this.endedSessionLingerMs) {
      if (this.room.getStatus() === "ended") this.room.resetToIdle();
      this.lifecycle.endedAt = null;
      await this.persistLifecycle();
    }

    await this.syncAlarm(now);
  }

  private async handlePublisherBinary(ws: RoomSocket, mark: PublisherAttachment, raw: Uint8Array, now: number): Promise<void> {
    if (!this.room.getSession()) {
      if (this.lifecycle.active && this.lifecycle.lastDetails !== null) {
        await this.promptSessionReannounce(ws, mark, now);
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

    this.maybePersistPublisherMark(ws, mark, now, true);
    if (!result.duplicate) {
      const hadGrace = this.lifecycle.graceUntil !== null;
      if (!this.lifecycle.active || hadGrace) {
        this.lifecycle.active = true;
        if (this.lifecycle.appStartedAt === null) this.lifecycle.appStartedAt = now;
        this.lifecycle.graceUntil = null;
        await this.persistLifecycle();
      }
      if (hadGrace || now - this.lifecycle.lastCommittedAt >= this.questFrameHeartbeatMs) {
        this.scheduleBackgroundQuestCommit(this.currentSongQuestDetails(), now);
      }
      await this.ensureAlarmIfUnset(now);
    }
  }

  private async handlePresence(ws: RoomSocket, mark: PublisherAttachment, active: boolean, now: number): Promise<void> {
    this.persistPublisherMark(ws, mark, now, active);

    if (!active) {
      this.room.endAndReset(now, "quit");
      if (this.lifecycle.active || this.lifecycle.graceUntil !== null) {
        await this.clearActiveQuest(now);
      } else if (this.lifecycle.endedAt !== null) {
        this.lifecycle.endedAt = null;
        await this.persistLifecycle();
      }
      await this.syncAlarm(now);
      return;
    }

    if (this.lifecycle.endedAt !== null && now - this.lifecycle.endedAt >= this.endedSessionLingerMs) {
      if (this.room.getStatus() === "ended") this.room.resetToIdle();
      this.lifecycle.endedAt = null;
    }

    const wasActive = this.lifecycle.active;
    const hadGrace = this.lifecycle.graceUntil !== null;
    this.lifecycle.active = true;
    if (this.lifecycle.appStartedAt === null) this.lifecycle.appStartedAt = now;
    this.lifecycle.graceUntil = null;

    const { details, state } = this.currentSongQuestDetails();
    const stateChanged = details !== this.lifecycle.lastDetails || state !== this.lifecycle.lastState;
    if (!wasActive || hadGrace || stateChanged || now - this.lifecycle.lastCommittedAt >= this.questHeartbeatMinMs) {
      this.lifecycle.lastDetails = details;
      this.lifecycle.lastState = state;
      await this.commitPlayingQuest(details, state, now);
    } else {
      await this.persistLifecycle();
    }
    await this.ensureAlarmIfUnset(now);
  }

  private async handleSessionStart(
    ws: RoomSocket,
    mark: PublisherAttachment,
    session: Parameters<BeatSaberRoomState["startSession"]>[0],
    wireBytes: number,
    now: number,
  ): Promise<void> {
    this.persistPublisherMark(ws, mark, now, true);
    const result = this.room.startSession(session, wireBytes, now);
    if (result.ignored) return;

    const wasActive = this.lifecycle.active;
    const hadGrace = this.lifecycle.graceUntil !== null;
    this.lifecycle.active = true;
    if (this.lifecycle.appStartedAt === null) this.lifecycle.appStartedAt = now;
    this.lifecycle.graceUntil = null;
    this.lifecycle.endedAt = null;

    const details = session.song.songName;
    const state = session.song.difficulty;
    const stateChanged = details !== this.lifecycle.lastDetails || state !== this.lifecycle.lastState;
    if (!wasActive || hadGrace || stateChanged || now - this.lifecycle.lastCommittedAt >= this.questHeartbeatMinMs) {
      this.lifecycle.lastDetails = details;
      this.lifecycle.lastState = state;
      await this.commitPlayingQuest(details, state, now);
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
      if (this.lifecycle.active && this.lifecycle.lastDetails !== null) {
        await this.promptSessionReannounce(ws, mark, now);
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

    this.maybePersistPublisherMark(ws, mark, now, true);
    if (!result.duplicate && now - this.lifecycle.lastCommittedAt >= this.questFrameHeartbeatMs) {
      this.scheduleBackgroundQuestCommit(this.currentSongQuestDetails(), now);
    }
    await this.ensureAlarmIfUnset(now);
  }

  private async handleState(
    ws: RoomSocket,
    mark: PublisherAttachment,
    event: Parameters<BeatSaberRoomState["handleStateEvent"]>[0],
    now: number,
  ): Promise<void> {
    this.persistPublisherMark(ws, mark, now, true);

    if (!this.room.getSession()) {
      if (event.type === "end" && this.lifecycle.active) {
        this.lifecycle.lastDetails = null;
        this.lifecycle.lastState = null;
        this.lifecycle.endedAt = null;
        await this.commitPlayingQuest(null, null, now);
        await this.syncAlarm(now);
        return;
      }
      if ((event.type === "resume" || event.type === "pause") && this.lifecycle.active && this.lifecycle.lastDetails !== null) {
        await this.promptSessionReannounce(ws, mark, now);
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

    if (event.type === "end" && !result.duplicate) {
      this.lifecycle.endedAt = now;
      this.lifecycle.lastDetails = null;
      this.lifecycle.lastState = null;
      if (this.lifecycle.active) await this.commitPlayingQuest(null, null, now);
      else await this.persistLifecycle();
      await this.syncAlarm(now);
      return;
    }

    await this.ensureAlarmIfUnset(now);
  }

  private async handlePublisherDrop(ws: RoomSocket, mark: PublisherAttachment, now: number): Promise<void> {
    if (mark.superseded) return;
    if (this.currentPublisherId !== null && mark.id !== this.currentPublisherId) return;
    const stillHasOtherPublisher = this.runtime.getSockets("publisher").some((other) => {
      if (other === ws) return false;
      const otherMark = readAttachment(other);
      return otherMark?.role === "publisher" && !otherMark.superseded;
    });
    if (stillHasOtherPublisher) return;

    if (this.currentPublisherId === mark.id) this.currentPublisherId = null;

    const roomStatus = this.room.getStatus();
    if (this.lifecycle.active || roomStatus === "live" || roomStatus === "paused") {
      if (this.lifecycle.graceUntil === null) {
        this.lifecycle.graceUntil = now + this.reconnectGraceMs;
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

  // 暂停期间若 DO 休眠丢失内存会话，以 1012 引导 Quest 端在 250ms 内重连重发 session_start，同时挂宽限保住 Quest 在玩状态。
  private async promptSessionReannounce(ws: RoomSocket, mark: PublisherAttachment, now: number): Promise<void> {
    sendJson(ws, { type: "error", error: "Session state reset; please resend session_start" });
    if (this.lifecycle.graceUntil === null) this.lifecycle.graceUntil = now + this.reconnectGraceMs;
    await this.persistLifecycle();
    await this.syncAlarm(now);
    trySerializeAttachment(ws, { ...mark, superseded: true });
    if (this.currentPublisherId === mark.id) this.currentPublisherId = null;
    safeClose(ws, 1012, "Session state reset");
  }

  private closeActivePublishers(code: number, reason: string): void {
    for (const ws of this.runtime.getSockets("publisher")) {
      const mark = readAttachment(ws);
      if (mark && mark.role === "publisher") trySerializeAttachment(ws, { ...mark, superseded: true });
      safeClose(ws, code, reason);
    }
    this.currentPublisherId = null;
  }

  private currentSongQuestDetails(): { details: string | null; state: string | null } {
    const session = this.room.getSession();
    const status = this.room.getStatus();
    return session && (status === "live" || status === "paused")
      ? { details: session.song.songName, state: session.song.difficulty }
      : { details: null, state: null };
  }

  private persistPublisherMark(ws: RoomSocket, mark: PublisherAttachment, now: number, active: boolean): void {
    this.lastMarkPersistAt = now;
    ws.serializeAttachment({ ...mark, lastSeenAt: now, active } satisfies PublisherAttachment);
  }

  private maybePersistPublisherMark(ws: RoomSocket, mark: PublisherAttachment, now: number, active: boolean): void {
    if (mark.active !== active || now - this.lastMarkPersistAt >= PUBLISHER_MARK_PERSIST_MS) {
      this.persistPublisherMark(ws, mark, now, active);
    }
  }

  private nextObservedAt(now: number): number {
    const observedAt = Math.max(now, this.lifecycle.lastObservedAt + 1);
    this.lifecycle.lastObservedAt = observedAt;
    this.lifecycle.lastCommittedAt = now;
    return observedAt;
  }

  private async commitPlayingQuest(details: string | null, state: string | null, now: number): Promise<void> {
    const startedAt = this.lifecycle.appStartedAt ?? now;
    this.lifecycle.appStartedAt = startedAt;
    const observedAt = this.nextObservedAt(now);
    await this.persistLifecycle();
    await this.enqueueQuestCommit(buildQuestReport({
      observedAt,
      receivedAt: now,
      playing: buildBeatSaberPlaying({ startedAt, details, state }),
    }));
  }

  private scheduleBackgroundQuestCommit(target: { details: string | null; state: string | null }, now: number): void {
    const startedAt = this.lifecycle.appStartedAt ?? now;
    this.lifecycle.appStartedAt = startedAt;
    this.lifecycle.lastDetails = target.details;
    this.lifecycle.lastState = target.state;
    const observedAt = this.nextObservedAt(now);
    const command = buildQuestReport({
      observedAt,
      receivedAt: now,
      playing: buildBeatSaberPlaying({ startedAt, details: target.details, state: target.state }),
    });
    this.runtime.waitUntil(this.persistLifecycle().then(() => this.enqueueQuestCommit(command)));
  }

  private async clearActiveQuest(now: number): Promise<void> {
    const observedAt = this.nextObservedAt(now);
    this.lifecycle.active = false;
    this.lifecycle.appStartedAt = null;
    this.lifecycle.graceUntil = null;
    this.lifecycle.lastDetails = null;
    this.lifecycle.lastState = null;
    this.lifecycle.endedAt = null;
    await this.persistLifecycle();
    await this.enqueueQuestCommit(buildQuestReport({ observedAt, receivedAt: now, playing: null }));
  }

  private enqueueQuestCommit(command: PreparedQuestReport): Promise<void> {
    const next = this.questTail.then(async () => {
      try {
        await this.commitQuest(command);
      } catch (error) {
        console.warn("[beatsaber-quest]", error instanceof Error ? error.message : String(error));
      }
    });
    this.questTail = next;
    return next;
  }

  private async persistLifecycle(): Promise<void> {
    await this.storage.put(LIFECYCLE_STORAGE_KEY, { ...this.lifecycle });
  }

  private desiredAlarmAt(): number | null {
    const candidates: number[] = [];
    if (this.lifecycle.graceUntil !== null) {
      candidates.push(this.lifecycle.graceUntil);
    } else if (this.lifecycle.active) {
      candidates.push(this.lastPublisherSeenAt + this.publisherSilenceMs);
    }
    if (this.lifecycle.endedAt !== null) {
      candidates.push(this.lifecycle.endedAt + this.endedSessionLingerMs);
    }
    return candidates.length ? Math.min(...candidates) : null;
  }

  // 活跃流高频帧期间不反复写闹钟，只有尚未挂闹钟时才补一次，每分钟至多触发一次保活检查。
  private async ensureAlarmIfUnset(now: number): Promise<void> {
    const target = this.desiredAlarmAt();
    if (target === null) return;
    if (this.scheduledAlarmAt !== null && this.scheduledAlarmAt <= target) return;
    const at = Math.max(now + 100, target);
    await this.storage.setAlarm(at);
    this.scheduledAlarmAt = at;
  }

  // 状态迁移或空闲收口时精确同步闹钟；空闲时显式删除，避免常驻定时唤醒。
  private async syncAlarm(now: number): Promise<void> {
    const target = this.desiredAlarmAt();
    if (target === null) {
      if (this.scheduledAlarmAt !== null || (await this.storage.getAlarm()) !== null) {
        await this.storage.deleteAlarm();
      }
      this.scheduledAlarmAt = null;
      return;
    }
    const at = Math.max(now + 100, target);
    if (this.scheduledAlarmAt !== null && Math.abs(this.scheduledAlarmAt - at) < 500) return;
    await this.storage.setAlarm(at);
    this.scheduledAlarmAt = at;
  }
}
