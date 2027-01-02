import { parseBeatSaberPackHash } from "@shared/beatsaber-packs";
import type { RoomStatus, SessionStartPayload } from "@shared/beatsaber-protocol";
import { decodeCoverJpegBytes } from "@shared/beatsaber-validate";
import { BEAT_SABER_COVER_URL } from "@shared/quest";

import type { ActiveSongPack, BeatSaberTimingConfig, QuestLifecycleMeta } from "./beatsaber-lifecycle";
import { beatSaberPackToken } from "./beatsaber-packs";
import { beatSaberCoverToken, beatSaberSongCoverPath } from "./beatsaber-quest";
import type { BeatSaberSocketHub } from "./beatsaber-sockets";

export interface ActiveSongCover {
  sessionId: string;
  token: string;
  bytes: Uint8Array<ArrayBuffer>;
}

export type PackProbe = (hash: string, timeoutMs: number) => Promise<boolean>;

export interface SessionAssetDeps {
  randomId: () => string;
  hasPack?: PackProbe;
  packHeadTimeoutMs: number;
}

export function isPublisherAliveForAssets(params: {
  now: number;
  lifecycle: QuestLifecycleMeta;
  sockets: BeatSaberSocketHub;
  config: BeatSaberTimingConfig;
}): boolean {
  const { now, lifecycle, sockets, config } = params;
  if (!lifecycle.active) return false;
  if (lifecycle.graceUntil !== null) {
    return now < lifecycle.graceUntil;
  }
  return sockets.findActivePublisher() !== null &&
    now - sockets.getLastPublisherSeenAt() < config.publisherSilenceMs;
}

export class BeatSaberSessionAssets {
  private readonly randomId: () => string;
  private readonly hasPack?: PackProbe;
  private readonly packHeadTimeoutMs: number;
  private activeCover: ActiveSongCover | null = null;

  constructor(deps: SessionAssetDeps) {
    this.randomId = deps.randomId;
    this.hasPack = deps.hasPack;
    this.packHeadTimeoutMs = deps.packHeadTimeoutMs;
  }

  clearCover(): void {
    this.activeCover = null;
  }

  setActiveCover(cover: ActiveSongCover | null): void {
    this.activeCover = cover;
  }

  coverPathForSession(sessionId: string): string {
    return this.activeCover?.sessionId === sessionId
      ? beatSaberSongCoverPath(this.activeCover.token)
      : BEAT_SABER_COVER_URL;
  }

  getActiveCover(params: {
    token: string;
    session: SessionStartPayload | null;
    status: RoomStatus;
    now: number;
    lifecycle: QuestLifecycleMeta;
    sockets: BeatSaberSocketHub;
    config: BeatSaberTimingConfig;
  }): Uint8Array<ArrayBuffer> | null {
    const cover = this.activeCover;
    if (!cover || cover.token !== params.token) return null;
    if (
      !params.session ||
      params.session.sessionId !== cover.sessionId ||
      (params.status !== "live" && params.status !== "paused")
    ) {
      return null;
    }
    return isPublisherAliveForAssets(params) ? cover.bytes : null;
  }

  // 与封面共享同一套活跃性护栏；休眠后内存会话尚未重报前，只要 liveSessionId 匹配且发布端存活，持久化短时令牌仍有效。
  getActivePack(params: {
    token: string;
    session: SessionStartPayload | null;
    status: RoomStatus;
    now: number;
    lifecycle: QuestLifecycleMeta;
    sockets: BeatSaberSocketHub;
    config: BeatSaberTimingConfig;
  }): string | null {
    const pack = params.lifecycle.activePack;
    if (!pack || pack.token !== params.token) return null;
    if (params.session !== null) {
      if (params.session.sessionId !== pack.sessionId || (params.status !== "live" && params.status !== "paused")) {
        return null;
      }
    } else if (params.status !== "idle" || params.lifecycle.liveSessionId !== pack.sessionId) {
      return null;
    }
    return isPublisherAliveForAssets(params) ? pack.hash : null;
  }

  async resolveSessionCover(
    session: SessionStartPayload,
    resumed: boolean,
  ): Promise<{ cover: ActiveSongCover | null; largeImageUrl: string }> {
    if (resumed && this.activeCover?.sessionId === session.sessionId) {
      return { cover: this.activeCover, largeImageUrl: beatSaberSongCoverPath(this.activeCover.token) };
    }
    if (!session.song.cover) {
      return { cover: null, largeImageUrl: BEAT_SABER_COVER_URL };
    }
    const bytes = decodeCoverJpegBytes(session.song.cover);
    if (!bytes) {
      return { cover: null, largeImageUrl: BEAT_SABER_COVER_URL };
    }
    const token = await beatSaberCoverToken(session.sessionId, bytes);
    return {
      cover: { sessionId: session.sessionId, token, bytes },
      largeImageUrl: beatSaberSongCoverPath(token),
    };
  }

  async resolveSessionPack(
    session: SessionStartPayload,
    lifecycle: QuestLifecycleMeta,
  ): Promise<ActiveSongPack | null> {
    const hash = parseBeatSaberPackHash(session.song.hash);
    if (!hash) return null;
    if (
      lifecycle.activePack &&
      lifecycle.activePack.sessionId === session.sessionId &&
      lifecycle.activePack.hash === hash
    ) {
      return lifecycle.activePack;
    }
    if (!this.hasPack) return null;
    const exists = await this.hasPack(hash, this.packHeadTimeoutMs);
    if (!exists) return null;
    const token = await beatSaberPackToken(session.sessionId, hash, this.randomId());
    return { sessionId: session.sessionId, hash, token };
  }

  async probeAndMintPack(sessionId: string, hash: string): Promise<ActiveSongPack | null> {
    if (!this.hasPack) return null;
    const exists = await this.hasPack(hash, this.packHeadTimeoutMs);
    if (!exists) return null;
    const token = await beatSaberPackToken(sessionId, hash, this.randomId());
    return { sessionId, hash, token };
  }
}
