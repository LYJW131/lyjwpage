import assert from "node:assert/strict";

import {
  FRAME_STRIDE,
  LIVE_PROTOCOL_VERSION,
  encodePoseBatch,
} from "@shared/beatsaber-protocol";
import type { PreparedQuestReport } from "@shared/ingest/quest";
import type { LiveEvent } from "@shared/live-events";
import { withRequestState } from "@shared/request-state";
import { FakeStorage } from "@shared/testing/fake-storage";

import {
  BeatSaberRoomController,
  type BeatSaberControllerOptions,
} from "../beatsaber-controller";
import type {
  LifecycleStorage,
  RoomSocket,
  SocketTag,
} from "../beatsaber-lifecycle";
import { collectIngestEffects, dispatchIngestEffects } from "../ingest-effects";
import { requestStore, type Env } from "../runtime";
import { commitPreparedQuestReport } from "../stores/quest";
import { immediatePurgeHub } from "./ingest-harness";

export const VALID_JPEG_COVER = `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString("base64")}`;

export class FakeRoomSocket implements RoomSocket {
  readonly tag: SocketTag;
  readonly sentJson: unknown[] = [];
  readonly sentBinary: Uint8Array[] = [];
  closed = false;
  closeCode?: number;
  closeReason?: string;
  private attachment: unknown = null;

  constructor(tag: SocketTag) {
    this.tag = tag;
  }

  send(data: string | ArrayBuffer | Uint8Array): void {
    if (this.closed) throw new Error("Socket closed");
    if (typeof data === "string") {
      this.sentJson.push(JSON.parse(data));
    } else {
      this.sentBinary.push(data instanceof Uint8Array ? new Uint8Array(data) : new Uint8Array(data));
    }
  }

  close(code?: number, reason?: string): void {
    this.closed = true;
    this.closeCode = code;
    this.closeReason = reason;
  }

  serializeAttachment(value: unknown): void {
    this.attachment = structuredClone(value);
  }

  deserializeAttachment(): unknown {
    return structuredClone(this.attachment);
  }
}

export class FakeDoStorage implements LifecycleStorage {
  readonly values = new Map<string, unknown>();
  alarmAt: number | null = null;
  alarmWrites = 0;
  private failGetsRemaining = 0;
  private failGetMessage = "transient storage read error";

  failNextGets(count: number, message = "transient storage read error"): void {
    this.failGetsRemaining = count;
    this.failGetMessage = message;
  }

  async get<T>(key: string): Promise<T | undefined> {
    if (this.failGetsRemaining > 0) {
      this.failGetsRemaining -= 1;
      throw new Error(this.failGetMessage);
    }
    const val = this.values.get(key);
    return val === undefined ? undefined : (structuredClone(val) as T);
  }

  async put(key: string, value: unknown): Promise<void> {
    this.values.set(key, structuredClone(value));
  }

  async getAlarm(): Promise<number | null> {
    return this.alarmAt;
  }

  async setAlarm(scheduledTime: number): Promise<void> {
    this.alarmAt = scheduledTime;
    this.alarmWrites += 1;
  }

  async deleteAlarm(): Promise<void> {
    this.alarmAt = null;
  }
}

export function makePoseBatch(seq: number, tStart: number, tEnd: number, sentAtMs: number): Uint8Array {
  const frames = new Float32Array(FRAME_STRIDE * 2);
  frames[0] = tStart;
  frames[1] = 90;
  frames[5] = 1;
  frames[12] = 1;
  frames[19] = 1;
  frames[FRAME_STRIDE] = tEnd;
  frames[FRAME_STRIDE + 1] = 90;
  frames[FRAME_STRIDE + 5] = 1;
  frames[FRAME_STRIDE + 12] = 1;
  frames[FRAME_STRIDE + 19] = 1;
  return encodePoseBatch({ seq, tStart, tEnd, sentAtMs, frames });
}

export function sessionStartMsg(sessionId: string, now: number, extraSong: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: "session_start",
    data: {
      version: LIVE_PROTOCOL_VERSION,
      sessionId,
      chunkDurationMs: 50,
      transport: "ws",
      startedAtMs: now,
      player: { name: "lyjw", height: 1.75, leftHanded: false },
      song: {
        hash: "DEADBEEF01234567",
        audioHash: "STRIP_ME",
        mapUrl: "/local/secret.zip",
        songName: "Yoru ni Kakeru",
        artist: "YOASOBI",
        mapper: "Mapper",
        difficulty: "ExpertPlus",
        mode: "Standard",
        bpm: 130,
        njs: 18,
        jumpDistance: 18,
        durationSec: 200,
        cover: VALID_JPEG_COVER,
        ...extraSong,
      },
      environment: {
        environmentName: "DefaultEnvironment",
        chart: {
          colorNotes: [{ b: 2, x: 1, y: 0, c: 0, d: 1 }],
          obstacles: [{ b: 4, x: 0, y: 0, d: 1, w: 1, h: 4 }],
        },
      },
    },
  });
}

export function createBeatSaberHarness(initialNow = 1_800_000_000_000) {
  let clock = initialNow;
  let idSeq = 0;
  let failCommitsRemaining = 0;
  let failErrorMessage = "StateHub overloaded";
  const commitGates: Array<() => Promise<void>> = [];
  const doStorage = new FakeDoStorage();
  const stateStorage = new FakeStorage();
  const sockets: FakeRoomSocket[] = [];
  const pending: Promise<unknown>[] = [];
  const liveEvents: LiveEvent[] = [];
  const invalidatedTags: string[][] = [];
  const questCommits: PreparedQuestReport[] = [];

  const env = {
    LIVE_PUSH: {
      idFromName: () => "global-apac",
      get: () => ({
        broadcast: async (raw: string) => {
          liveEvents.push(JSON.parse(raw) as LiveEvent);
        },
      }),
    },
    SITE_CACHE: {
      invalidate: async (tags: readonly string[]) => {
        invalidatedTags.push([...tags]);
      },
    },
    STATE: immediatePurgeHub(),
  } as unknown as Env;

  async function runInScope<T>(work: () => Promise<T>): Promise<T> {
    return requestStore.run(
      { env, ctx: { waitUntil: (promise) => { pending.push(promise); } } },
      () => withRequestState(work),
    );
  }

  async function commitQuest(command: PreparedQuestReport): Promise<void> {
    questCommits.push(structuredClone(command));
    const gate = commitGates.shift();
    if (gate) await gate();
    if (failCommitsRemaining > 0) {
      failCommitsRemaining -= 1;
      throw new Error(failErrorMessage);
    }
    await runInScope(async () => {
      const collected = await collectIngestEffects(() => commitPreparedQuestReport(command));
      assert.equal(collected.ok, true, collected.ok ? "" : collected.error);
      await dispatchIngestEffects(collected.effects);
    });
  }

  const makeController = (
    opts: Partial<Omit<BeatSaberControllerOptions, "runtime" | "storage" | "commitQuest" | "now">> = {},
  ) => new BeatSaberRoomController({
    runtime: {
      getSockets: (tag?: SocketTag) => sockets.filter((s) => !s.closed && (!tag || s.tag === tag)),
      waitUntil: (promise) => { pending.push(promise); },
      randomId: () => `sock-${++idSeq}`,
    },
    storage: doStorage,
    commitQuest,
    now: () => clock,
    ...opts,
  });

  async function flush() {
    while (pending.length) {
      const batch = pending.splice(0, pending.length);
      await Promise.all(batch);
    }
  }

  function addSocket(tag: SocketTag): FakeRoomSocket {
    const ws = new FakeRoomSocket(tag);
    sockets.push(ws);
    return ws;
  }

  function failNextQuestCommits(count: number, message = "StateHub overloaded") {
    failCommitsRemaining = count;
    failErrorMessage = message;
  }

  function blockNextQuestCommit(): () => void {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    commitGates.push(() => gate);
    return release;
  }

  return {
    env,
    doStorage,
    stateStorage,
    liveEvents,
    invalidatedTags,
    questCommits,
    makeController,
    addSocket,
    flush,
    runInScope,
    failNextQuestCommits,
    blockNextQuestCommit,
    now: () => clock,
    advance: (ms: number) => { clock += ms; },
  };
}
