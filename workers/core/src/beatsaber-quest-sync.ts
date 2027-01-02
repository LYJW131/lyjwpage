import type { PreparedQuestReport } from "@shared/ingest/quest";
import { BEAT_SABER_COVER_URL } from "@shared/quest";

import {
  CLEAR_RETRY_BASE_MS,
  CLEAR_RETRY_MAX_ATTEMPTS,
  type QuestLifecycleMeta,
} from "./beatsaber-lifecycle";
import { buildBeatSaberPlaying, buildQuestReport, safeBeatSaberLargeImageUrl } from "./beatsaber-quest";

export interface QuestSyncDeps {
  lifecycle: () => QuestLifecycleMeta;
  persistLifecycle: () => Promise<void>;
  syncAlarm: () => Promise<void>;
  commitQuest: (command: PreparedQuestReport) => Promise<void>;
  waitUntil: (promise: Promise<unknown>) => void;
  clearRetryBaseMs?: number;
  clearRetryMaxAttempts?: number;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class BeatSaberQuestSync {
  private readonly getLifecycle: () => QuestLifecycleMeta;
  private readonly persistLifecycle: () => Promise<void>;
  private readonly syncAlarm: () => Promise<void>;
  private readonly commitQuest: (command: PreparedQuestReport) => Promise<void>;
  private readonly waitUntil: (promise: Promise<unknown>) => void;
  private readonly clearRetryBaseMs: number;
  private readonly clearRetryMaxAttempts: number;
  private tail: Promise<void> = Promise.resolve();

  constructor(deps: QuestSyncDeps) {
    this.getLifecycle = deps.lifecycle;
    this.persistLifecycle = deps.persistLifecycle;
    this.syncAlarm = deps.syncAlarm;
    this.commitQuest = deps.commitQuest;
    this.waitUntil = deps.waitUntil;
    this.clearRetryBaseMs = deps.clearRetryBaseMs ?? CLEAR_RETRY_BASE_MS;
    this.clearRetryMaxAttempts = deps.clearRetryMaxAttempts ?? CLEAR_RETRY_MAX_ATTEMPTS;
  }

  private nextObservedAt(now: number): number {
    const lifecycle = this.getLifecycle();
    const observedAt = Math.max(now, lifecycle.lastObservedAt + 1);
    lifecycle.lastObservedAt = observedAt;
    lifecycle.lastCommittedAt = now;
    return observedAt;
  }

  private enqueue(work: () => Promise<void>): Promise<void> {
    const next = this.tail.then(work, work);
    this.tail = next;
    return next;
  }

  private startPlaying(
    details: string | null,
    state: string | null,
    largeImageUrl: string,
    now: number,
    label: "playing" | "heartbeat",
  ): Promise<void> {
    const lifecycle = this.getLifecycle();
    const startedAt = lifecycle.appStartedAt ?? now;
    const safeCover = safeBeatSaberLargeImageUrl(largeImageUrl);
    lifecycle.appStartedAt = startedAt;
    lifecycle.lastDetails = details;
    lifecycle.lastState = state;
    lifecycle.lastLargeImageUrl = safeCover;
    lifecycle.pendingClear = null;
    const observedAt = this.nextObservedAt(now);
    const command = buildQuestReport({
      observedAt,
      receivedAt: now,
      playing: buildBeatSaberPlaying({ startedAt, details, state, largeImageUrl: safeCover }),
    });
    // 本地生命周期先落盘，耗时跨 DO StateHub RPC 交给 waitUntil 串行执行，避免队头阻塞实时帧。
    const persist = this.persistLifecycle();
    const task = this.enqueue(async () => {
      try {
        await persist;
        if (!lifecycle.active || lifecycle.lastObservedAt !== observedAt) return;
        await this.commitQuest(command);
      } catch (error) {
        console.warn(`[beatsaber-quest] ${label} commit failed`, errorText(error));
        if (lifecycle.lastObservedAt === observedAt) {
          lifecycle.lastCommittedAt = 0;
          await this.persistLifecycle().catch(() => {});
        }
      }
    });
    this.waitUntil(task);
    return persist;
  }

  async commitPlaying(
    details: string | null,
    state: string | null,
    now: number,
    largeImageUrl: string = BEAT_SABER_COVER_URL,
    label: "playing" | "heartbeat" = "playing",
  ): Promise<void> {
    await this.startPlaying(details, state, largeImageUrl, now, label);
  }

  scheduleFrameHeartbeat(
    details: string | null,
    state: string | null,
    now: number,
    largeImageUrl: string = BEAT_SABER_COVER_URL,
  ): void {
    void this.startPlaying(details, state, largeImageUrl, now, "heartbeat").catch(() => {});
  }

  async commitClear(now: number): Promise<void> {
    const lifecycle = this.getLifecycle();
    const observedAt = this.nextObservedAt(now);
    lifecycle.active = false;
    lifecycle.appStartedAt = null;
    lifecycle.graceUntil = null;
    lifecycle.lastDetails = null;
    lifecycle.lastState = null;
    lifecycle.lastLargeImageUrl = null;
    lifecycle.endedAt = null;
    lifecycle.liveSessionId = null;
    lifecycle.livePaused = false;
    lifecycle.reannounceAttempts = 0;
    lifecycle.reannounceDeadline = null;
    lifecycle.activePack = null;
    lifecycle.pendingClear = {
      observedAt,
      attempts: 0,
      nextRetryAt: now + this.clearRetryBaseMs,
    };
    await this.scheduleClear(observedAt, now);
  }

  async retryPendingClear(now: number): Promise<void> {
    await this.drain();
    const lifecycle = this.getLifecycle();
    const pending = lifecycle.pendingClear;
    if (!pending || lifecycle.active || now < pending.nextRetryAt) return;
    const observedAt = this.nextObservedAt(now);
    pending.observedAt = observedAt;
    await this.scheduleClear(observedAt, now);
    await this.drain();
  }

  async drain(): Promise<void> {
    await this.tail;
  }

  private async scheduleClear(observedAt: number, now: number): Promise<void> {
    const command = buildQuestReport({ observedAt, receivedAt: now, playing: null });
    const persist = this.persistLifecycle();
    const task = this.enqueue(async () => {
      await persist;
      const lifecycle = this.getLifecycle();
      // 新前台活动已覆盖本次清理，跳过过期清零以免倒灌旧状态。
      if (lifecycle.active || lifecycle.pendingClear?.observedAt !== observedAt) return;
      try {
        await this.commitQuest(command);
        if (!lifecycle.active && lifecycle.pendingClear?.observedAt === observedAt) {
          lifecycle.pendingClear = null;
          await this.persistLifecycle();
          await this.syncAlarm();
        }
      } catch (error) {
        console.warn("[beatsaber-quest] clear commit failed", errorText(error));
        if (lifecycle.active || lifecycle.pendingClear?.observedAt !== observedAt) return;
        const attempts = lifecycle.pendingClear.attempts + 1;
        if (attempts >= this.clearRetryMaxAttempts) {
          console.error("[beatsaber-quest] clear retries exhausted", attempts);
          lifecycle.pendingClear = null;
        } else {
          lifecycle.pendingClear = {
            observedAt,
            attempts,
            nextRetryAt: now + this.clearRetryBaseMs * 2 ** (attempts - 1),
          };
        }
        await this.persistLifecycle();
        await this.syncAlarm();
      }
    });
    this.waitUntil(task);
    await persist;
  }
}
