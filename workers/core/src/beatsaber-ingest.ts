import { beatSaberPackPath, parseBeatSaberPackHash } from "@shared/beatsaber-packs";
import type { PackReadyPayload, RoomBroadcastMessage, SessionStartPayload, StateEventPayload } from "@shared/beatsaber-protocol";
import type { BeatSaberRoomState } from "@shared/beatsaber-room-state";
import { parseIngestControlMessage } from "@shared/beatsaber-validate";
import { BEAT_SABER_COVER_URL } from "@shared/quest";

import {
  clearEvictedLevelMeta,
  sendJson,
  toUint8Array,
  type BeatSaberTimingConfig,
  type PublisherAttachment,
  type QuestLifecycleMeta,
  type RoomSocket,
} from "./beatsaber-lifecycle";
import type { BeatSaberQuestSync } from "./beatsaber-quest-sync";
import type { BeatSaberSessionAssets } from "./beatsaber-session-assets";
import type { BeatSaberSocketHub } from "./beatsaber-sockets";

export interface BeatSaberIngestDeps {
  room: BeatSaberRoomState;
  sockets: BeatSaberSocketHub;
  questSync: BeatSaberQuestSync;
  assets: BeatSaberSessionAssets;
  config: BeatSaberTimingConfig;
  lifecycle: () => QuestLifecycleMeta;
  persistLifecycle: () => Promise<void>;
  ensureAlarmIfUnset: (now: number) => Promise<void>;
  syncAlarm: (now: number) => Promise<void>;
  promptSessionReannounce: (ws: RoomSocket, mark: PublisherAttachment, now: number, sendError: boolean) => Promise<void>;
  tryPromptReannounceOrError: (ws: RoomSocket, mark: PublisherAttachment, now: number) => Promise<void>;
  endAndReset: (now: number, event?: StateEventPayload) => void;
}

export class BeatSaberIngestHandler {
  private readonly deps: BeatSaberIngestDeps;

  constructor(deps: BeatSaberIngestDeps) {
    this.deps = deps;
  }

  async handleMessage(
    ws: RoomSocket,
    mark: PublisherAttachment,
    message: string | ArrayBuffer | Uint8Array,
    now: number,
  ): Promise<void> {
    if (typeof message !== "string") {
      await this.handleBinary(ws, mark, toUint8Array(message), now);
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
      case "pack_ready":
        await this.handlePackReady(ws, mark, parsed.value.data, now);
        return;
      case "notes":
        await this.handleNotes(ws, mark, parsed.value.data, parsed.wireBytes, now);
        return;
      case "state":
        await this.handleState(ws, mark, parsed.value.data, now);
        return;
    }
  }

  private currentSongQuestState(): { details: string | null; state: string | null; largeImageUrl: string } {
    const session = this.deps.room.getSession();
    const status = this.deps.room.getStatus();
    if (session && (status === "live" || status === "paused")) {
      return {
        details: session.song.songName,
        state: session.song.difficulty,
        largeImageUrl: this.deps.assets.coverPathForSession(session.sessionId),
      };
    }
    return { details: null, state: null, largeImageUrl: BEAT_SABER_COVER_URL };
  }

  private async onActiveStreamIngest(ws: RoomSocket, mark: PublisherAttachment, now: number, duplicate: boolean): Promise<void> {
    const lifecycle = this.deps.lifecycle();
    this.deps.sockets.recordPublisherSeen(now);
    this.deps.sockets.maybePersistPublisherMark(ws, mark, now, true);
    const hadGrace = lifecycle.graceUntil !== null;
    const hadPendingClear = lifecycle.pendingClear !== null;
    const becameActive = !lifecycle.active;
    if (becameActive || hadGrace || hadPendingClear) {
      lifecycle.active = true;
      if (lifecycle.appStartedAt === null) lifecycle.appStartedAt = now;
      lifecycle.graceUntil = null;
      lifecycle.pendingClear = null;
      const { details, state, largeImageUrl } = this.currentSongQuestState();
      await this.deps.questSync.commitPlaying(details, state, now, largeImageUrl, "heartbeat");
      await this.deps.syncAlarm(now);
      return;
    }
    if (!duplicate && now - lifecycle.lastCommittedAt >= this.deps.config.questFrameHeartbeatMs) {
      const { details, state, largeImageUrl } = this.currentSongQuestState();
      this.deps.questSync.scheduleFrameHeartbeat(details, state, now, largeImageUrl);
    }
    await this.deps.ensureAlarmIfUnset(now);
  }

  private async handleBinary(ws: RoomSocket, mark: PublisherAttachment, raw: Uint8Array, now: number): Promise<void> {
    const lifecycle = this.deps.lifecycle();
    if (!this.deps.room.getSession()) {
      if (lifecycle.liveSessionId !== null) {
        await this.deps.tryPromptReannounceOrError(ws, mark, now);
        return;
      }
      sendJson(ws, { type: "error", error: "Session not active" });
      return;
    }

    const result = this.deps.room.ingestBinaryPoseBatch(raw, now);
    if (!result.ok) {
      sendJson(ws, { type: "error", error: result.error });
      return;
    }

    await this.onActiveStreamIngest(ws, mark, now, result.duplicate === true);
  }

  private async handlePresence(ws: RoomSocket, mark: PublisherAttachment, active: boolean, now: number): Promise<void> {
    const lifecycle = this.deps.lifecycle();
    this.deps.sockets.recordPublisherSeen(now);
    this.deps.sockets.persistPublisherMark(ws, mark, now, active);

    if (!active) {
      this.deps.endAndReset(now);
      if (lifecycle.active || lifecycle.graceUntil !== null || lifecycle.liveSessionId !== null) {
        await this.deps.questSync.commitClear(now);
      } else if (lifecycle.endedAt !== null) {
        lifecycle.endedAt = null;
        await this.deps.persistLifecycle();
      }
      await this.deps.syncAlarm(now);
      return;
    }

    if (lifecycle.endedAt !== null && now - lifecycle.endedAt >= this.deps.config.endedSessionLingerMs) {
      if (this.deps.room.getStatus() === "ended") this.deps.room.resetToIdle();
      lifecycle.endedAt = null;
    }

    const wasActive = lifecycle.active;
    const hadGrace = lifecycle.graceUntil !== null;
    const hadPendingClear = lifecycle.pendingClear !== null;
    lifecycle.active = true;
    if (lifecycle.appStartedAt === null) lifecycle.appStartedAt = now;
    lifecycle.pendingClear = null;

    // 休眠丢失内存会话期间收到前台心跳：保住原歌名与封面路径并至多引导重连一次；重连后仍无 session_start 则在静默窗后回落菜单。
    if (!this.deps.room.getSession() && lifecycle.liveSessionId !== null) {
      const preservedCover = lifecycle.lastLargeImageUrl ?? BEAT_SABER_COVER_URL;
      const due = !wasActive || hadGrace || hadPendingClear || now - lifecycle.lastCommittedAt >= this.deps.config.questHeartbeatMinMs;
      if (lifecycle.reannounceAttempts === 0) {
        if (due) await this.deps.questSync.commitPlaying(lifecycle.lastDetails, lifecycle.lastState, now, preservedCover);
        await this.deps.promptSessionReannounce(ws, mark, now, false);
        return;
      }
      lifecycle.graceUntil = null;
      if (lifecycle.reannounceDeadline === null) {
        lifecycle.reannounceDeadline = now + this.deps.config.reannounceSettleMs;
        if (due) await this.deps.questSync.commitPlaying(lifecycle.lastDetails, lifecycle.lastState, now, preservedCover);
        else await this.deps.persistLifecycle();
        await this.deps.syncAlarm(now);
        return;
      }
      if (now < lifecycle.reannounceDeadline) {
        await this.deps.persistLifecycle();
        await this.deps.syncAlarm(now);
        return;
      }
      this.deps.endAndReset(now);
      clearEvictedLevelMeta(lifecycle);
    } else {
      lifecycle.graceUntil = null;
    }

    const { details, state, largeImageUrl } = this.currentSongQuestState();
    const stateChanged =
      details !== lifecycle.lastDetails ||
      state !== lifecycle.lastState ||
      largeImageUrl !== lifecycle.lastLargeImageUrl;
    if (!wasActive || hadGrace || hadPendingClear || stateChanged || now - lifecycle.lastCommittedAt >= this.deps.config.questHeartbeatMinMs) {
      await this.deps.questSync.commitPlaying(details, state, now, largeImageUrl);
    } else {
      await this.deps.persistLifecycle();
    }
    if (!wasActive || hadGrace || hadPendingClear) await this.deps.syncAlarm(now);
    else await this.deps.ensureAlarmIfUnset(now);
  }

  private async handleSessionStart(
    ws: RoomSocket,
    mark: PublisherAttachment,
    session: SessionStartPayload,
    wireBytes: number,
    now: number,
  ): Promise<void> {
    const lifecycle = this.deps.lifecycle();
    this.deps.sockets.recordPublisherSeen(now);
    this.deps.sockets.persistPublisherMark(ws, mark, now, true);

    const existing = this.deps.room.getSession();
    const existingStatus = this.deps.room.getStatus();
    if (existing && existing.sessionId === session.sessionId) {
      if (existingStatus === "ended") return;
      this.deps.room.startSession(session, wireBytes, now);
      await this.commitSessionLifecycle(session, this.deps.assets.coverPathForSession(session.sessionId), now);
      return;
    }

    const normalizedHash = parseBeatSaberPackHash(session.song.hash);
    const keepPersistedPack =
      lifecycle.activePack !== null &&
      lifecycle.activePack.sessionId === session.sessionId &&
      lifecycle.activePack.hash === normalizedHash;
    if (!keepPersistedPack) lifecycle.activePack = null;
    this.deps.assets.clearCover();

    const [resolvedPack, resolvedCover] = await Promise.all([
      this.deps.assets.resolveSessionPack(session, lifecycle),
      this.deps.assets.resolveSessionCover(session, false),
    ]);

    const currentPublisher = this.deps.sockets.findActivePublisher();
    if (!currentPublisher || currentPublisher.ws !== ws || currentPublisher.mark.id !== mark.id) {
      return;
    }

    const trustedPackUrl = resolvedPack ? beatSaberPackPath(resolvedPack.token) : undefined;
    const result = this.deps.room.startSession(session, wireBytes, now, { trustedPackUrl });
    if (result.ignored) return;

    this.deps.assets.setActiveCover(resolvedCover.cover);
    lifecycle.activePack = resolvedPack;
    await this.commitSessionLifecycle(session, resolvedCover.largeImageUrl, now);
  }

  private async commitSessionLifecycle(
    session: SessionStartPayload,
    largeImageUrl: string,
    now: number,
  ): Promise<void> {
    const lifecycle = this.deps.lifecycle();
    const wasActive = lifecycle.active;
    const hadGrace = lifecycle.graceUntil !== null;
    const hadPendingClear = lifecycle.pendingClear !== null;
    lifecycle.active = true;
    if (lifecycle.appStartedAt === null) lifecycle.appStartedAt = now;
    lifecycle.graceUntil = null;
    lifecycle.endedAt = null;
    lifecycle.liveSessionId = session.sessionId;
    lifecycle.livePaused = this.deps.room.getStatus() === "paused";
    lifecycle.reannounceAttempts = 0;
    lifecycle.reannounceDeadline = null;
    lifecycle.pendingClear = null;

    const details = session.song.songName;
    const state = session.song.difficulty;
    const stateChanged =
      details !== lifecycle.lastDetails ||
      state !== lifecycle.lastState ||
      largeImageUrl !== lifecycle.lastLargeImageUrl;
    if (!wasActive || hadGrace || hadPendingClear || stateChanged || now - lifecycle.lastCommittedAt >= this.deps.config.questHeartbeatMinMs) {
      await this.deps.questSync.commitPlaying(details, state, now, largeImageUrl);
    } else {
      await this.deps.persistLifecycle();
    }
    await this.deps.syncAlarm(now);
  }

  private async handlePackReady(
    ws: RoomSocket,
    mark: PublisherAttachment,
    payload: PackReadyPayload,
    now: number,
  ): Promise<void> {
    const lifecycle = this.deps.lifecycle();
    const session = this.deps.room.getSession();
    if (!session) {
      if (lifecycle.liveSessionId !== null) {
        await this.deps.tryPromptReannounceOrError(ws, mark, now);
        return;
      }
      sendJson(ws, { type: "error", error: "Session mismatch or not active" });
      return;
    }

    const status = this.deps.room.getStatus();
    if (session.sessionId !== payload.sessionId || (status !== "live" && status !== "paused")) {
      sendJson(ws, { type: "error", error: "Session mismatch or not active" });
      return;
    }
    const sessionHash = parseBeatSaberPackHash(session.song.hash);
    if (!sessionHash || sessionHash !== payload.hash) {
      sendJson(ws, { type: "error", error: "Pack hash does not match active session" });
      return;
    }

    this.deps.sockets.recordPublisherSeen(now);
    this.deps.sockets.maybePersistPublisherMark(ws, mark, now, true);

    if (
      lifecycle.activePack &&
      lifecycle.activePack.sessionId === payload.sessionId &&
      lifecycle.activePack.hash === payload.hash
    ) {
      this.deps.room.setSessionPackUrl(payload.sessionId, beatSaberPackPath(lifecycle.activePack.token), now, {
        hash: payload.hash,
      });
      return;
    }

    const minted = await this.deps.assets.probeAndMintPack(payload.sessionId, payload.hash);
    if (!minted) return;

    const currentPublisher = this.deps.sockets.findActivePublisher();
    const activeSession = this.deps.room.getSession();
    const activeStatus = this.deps.room.getStatus();
    if (
      !currentPublisher ||
      currentPublisher.ws !== ws ||
      currentPublisher.mark.id !== mark.id ||
      !lifecycle.active ||
      !activeSession ||
      activeSession.sessionId !== payload.sessionId ||
      (activeStatus !== "live" && activeStatus !== "paused")
    ) {
      return;
    }

    lifecycle.activePack = minted;
    await this.deps.persistLifecycle();
    this.deps.room.setSessionPackUrl(payload.sessionId, beatSaberPackPath(minted.token), now, {
      hash: payload.hash,
    });
  }

  private async handleNotes(
    ws: RoomSocket,
    mark: PublisherAttachment,
    payload: Parameters<BeatSaberRoomState["ingestNotes"]>[0],
    wireBytes: number,
    now: number,
  ): Promise<void> {
    const lifecycle = this.deps.lifecycle();
    if (!this.deps.room.getSession()) {
      if (lifecycle.liveSessionId !== null) {
        await this.deps.tryPromptReannounceOrError(ws, mark, now);
        return;
      }
      sendJson(ws, { type: "error", error: "Session mismatch or not active" });
      return;
    }

    const result = this.deps.room.ingestNotes(payload, wireBytes, now);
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
    const lifecycle = this.deps.lifecycle();
    if (!this.deps.room.getSession()) {
      if (event.type === "end" && lifecycle.liveSessionId === event.sessionId) {
        // 断线或休眠期间单曲已结束：只向在线观众补发 state:end，绝不回播旧动作。
        this.deps.sockets.recordPublisherSeen(now);
        this.deps.sockets.persistPublisherMark(ws, mark, now, true);
        this.deps.endAndReset(now, event);
        clearEvictedLevelMeta(lifecycle);
        lifecycle.endedAt = null;
        lifecycle.graceUntil = null;
        lifecycle.pendingClear = null;
        if (lifecycle.active) await this.deps.questSync.commitPlaying(null, null, now, BEAT_SABER_COVER_URL);
        else await this.deps.persistLifecycle();
        await this.deps.syncAlarm(now);
        return;
      }
      if (event.type !== "end" && lifecycle.liveSessionId !== null) {
        await this.deps.tryPromptReannounceOrError(ws, mark, now);
        return;
      }
      sendJson(ws, { type: "error", error: "Session mismatch or not started" });
      return;
    }

    const result = this.deps.room.handleStateEvent(event, now);
    if (!result.ok) {
      sendJson(ws, { type: "error", error: result.error });
      return;
    }

    this.deps.sockets.recordPublisherSeen(now);
    this.deps.sockets.persistPublisherMark(ws, mark, now, true);

    const hadGrace = lifecycle.graceUntil !== null;
    lifecycle.graceUntil = null;
    lifecycle.pendingClear = null;

    if (event.type === "pause" || event.type === "resume") {
      lifecycle.livePaused = event.type === "pause";
      await this.deps.persistLifecycle();
      if (hadGrace) await this.deps.syncAlarm(now);
      else await this.deps.ensureAlarmIfUnset(now);
      return;
    }

    if (!result.duplicate) {
      this.deps.assets.clearCover();
      clearEvictedLevelMeta(lifecycle);
      lifecycle.endedAt = now;
      if (lifecycle.active) await this.deps.questSync.commitPlaying(null, null, now, BEAT_SABER_COVER_URL);
      else await this.deps.persistLifecycle();
      await this.deps.syncAlarm(now);
    } else if (hadGrace) {
      await this.deps.persistLifecycle();
      await this.deps.syncAlarm(now);
    }
  }
}
