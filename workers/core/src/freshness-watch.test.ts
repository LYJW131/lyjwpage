import assert from "node:assert/strict";
import test from "node:test";

import { RESUME_STALE_MS, resumeMirror } from "@shared/emby-store";
import { CRON_HEARTBEAT_EVERY_MINUTES } from "@shared/health";
import { PLAYSTATION_STALE_MS, SERVER_STALE_MS } from "@shared/freshness";
import { LAG_KEYS, readLag } from "@shared/lag";
import { presenceMirror } from "@shared/playstation-store";
import { QUEST_STALE_MS, questMirror } from "@shared/quest";
import type { StorageCommand, StorageResult } from "@shared/storage-contract";
import {
  FRESHNESS_CHECK_EVERY_ROUNDS,
  freshnessCheckDue,
  watchFreshness,
  type FreshnessEvent,
} from "./freshness-watch.ts";

const NOW = Date.UTC(2026, 9, 5, 12, 2, 0);

function fakeLag(seed: Record<string, { updatedAt: number; data: unknown }> = {}) {
  const rows = new Map(Object.entries(seed).map(([key, entry]) => [key, JSON.stringify(entry)]));
  let puts = 0;
  return {
    get puts() { return puts; },
    async get(key: string) { return rows.get(key) ?? null; },
    async put(key: string, value: string) { puts += 1; rows.set(key, value); },
  };
}

function hub(values: Record<string, unknown>) {
  return async (commands: StorageCommand[]): Promise<StorageResult[]> =>
    commands.map(({ key }) => (key in values ? JSON.stringify(values[key]) : null));
}

async function run(lag: ReturnType<typeof fakeLag>, hubRead = hub({})) {
  const emitted: FreshnessEvent[] = [];
  await watchFreshness({ now: NOW, lag, hubRead, emit: (event) => emitted.push(event) });
  return emitted;
}

const server = (age: number) => ({ [LAG_KEYS.server]: { updatedAt: NOW - age, data: {} } });
const BEAT_SABER = {
  name: "Beat Saber",
  platform: "meta_quest",
  details: null,
  state: null,
  startedAt: NOW - 60_000,
  applicationId: null,
  parentApplicationId: null,
  largeImageUrl: "https://www.oculus.com/rich_presence/image/2448060205267927/",
};
const quest = (age: number, playing: unknown = null, receivedAge = age) => ({
  [questMirror.key]: { observedAt: NOW - age, receivedAt: NOW - receivedAge, playing },
});
const playstation = (age: number) => ({
  [presenceMirror.key]: { observedAt: NOW - age, online: false, playing: null },
});
const emby = (age: number) => ({
  [resumeMirror.key]: { at: NOW - age, items: [] },
});

test("新鲜到断流发一条 stale 并记下状态", async () => {
  const lag = fakeLag(server(SERVER_STALE_MS + 60_000));
  const events = await run(lag);
  assert.deepEqual(events.map(({ source, state }) => [source, state]), [["server", "stale"]]);
  assert.equal(events[0]!.thresholdMs, SERVER_STALE_MS);
  assert.equal(lag.puts, 1);
  assert.deepEqual((await readLag(lag, LAG_KEYS.freshnessWatch))?.data, { server: "stale" });
});

test("状态没翻转既不发也不写", async () => {
  const lag = fakeLag({ ...server(SERVER_STALE_MS + 60_000), [LAG_KEYS.freshnessWatch]: { updatedAt: 0, data: { server: "stale" } } });
  assert.deepEqual(await run(lag), []);
  const fresh = fakeLag(server(60_000));
  assert.deepEqual(await run(fresh), []);
  assert.equal(lag.puts + fresh.puts, 0);
});

test("断流到恢复发一条 recovered", async () => {
  const lag = fakeLag({ ...server(60_000), [LAG_KEYS.freshnessWatch]: { updatedAt: 0, data: { server: "stale" } } });
  const events = await run(lag);
  assert.deepEqual(events.map(({ source, state }) => [source, state]), [["server", "recovered"]]);
  assert.deepEqual((await readLag(lag, LAG_KEYS.freshnessWatch))?.data, { server: "fresh" });
});

test("Quest 只有活跃在玩未收尾才判断流，正常停玩后不再心跳不误报", async () => {
  const activeStale = fakeLag();
  const events = await run(activeStale, hub(quest(QUEST_STALE_MS, BEAT_SABER)));
  assert.deepEqual(events.map(({ source, state }) => [source, state]), [["quest", "stale"]]);
  assert.equal(events[0]!.lastSeenAt, NOW - QUEST_STALE_MS);
  assert.equal(events[0]!.ageMs, QUEST_STALE_MS);
  assert.equal(events[0]!.thresholdMs, QUEST_STALE_MS);
  assert.deepEqual((await readLag(activeStale, LAG_KEYS.freshnessWatch))?.data, { quest: "stale" });

  assert.deepEqual(await run(fakeLag(), hub(quest(QUEST_STALE_MS - 1, BEAT_SABER))), []);

  const skewed = await run(fakeLag(), hub(quest(10_000, BEAT_SABER, QUEST_STALE_MS)));
  assert.deepEqual(skewed.map(({ source, state }) => [source, state]), [["quest", "stale"]]);
  assert.equal(skewed[0]!.lastSeenAt, NOW - QUEST_STALE_MS);
  assert.equal(skewed[0]!.ageMs, QUEST_STALE_MS);

  const idleAtThreshold = fakeLag();
  assert.deepEqual(await run(idleAtThreshold, hub(quest(QUEST_STALE_MS, null))), []);
  const idleDayOld = fakeLag();
  assert.deepEqual(await run(idleDayOld, hub(quest(24 * 3_600_000, null))), []);
  assert.equal(idleAtThreshold.puts + idleDayOld.puts, 0);
});

test("Quest 活跃断流后，新心跳或正常停玩收尾都能恢复，坏记录不下结论", async () => {
  const staleSeed = { [LAG_KEYS.freshnessWatch]: { updatedAt: 0, data: { quest: "stale" } } };

  const byHeartbeat = fakeLag(staleSeed);
  const heartbeatEvents = await run(byHeartbeat, hub(quest(10_000, BEAT_SABER)));
  assert.deepEqual(heartbeatEvents.map(({ source, state }) => [source, state]), [["quest", "recovered"]]);
  assert.deepEqual((await readLag(byHeartbeat, LAG_KEYS.freshnessWatch))?.data, { quest: "fresh" });

  const byCleanStop = fakeLag(staleSeed);
  const stopEvents = await run(byCleanStop, hub(quest(QUEST_STALE_MS + 60_000, null)));
  assert.deepEqual(stopEvents.map(({ source, state }) => [source, state]), [["quest", "recovered"]]);
  assert.deepEqual((await readLag(byCleanStop, LAG_KEYS.freshnessWatch))?.data, { quest: "fresh" });

  const malformed = fakeLag(staleSeed);
  assert.deepEqual(await run(malformed, hub({ [questMirror.key]: { observedAt: NOW, receivedAt: NOW } })), []);
  assert.equal(malformed.puts, 0);
});

test("其他 StateHub 来源不放松：PlayStation 与 Emby 空闲超时照常报断流", async () => {
  const events = await run(fakeLag(), hub({
    ...playstation(PLAYSTATION_STALE_MS + 1),
    ...emby(RESUME_STALE_MS + 1),
  }));
  assert.deepEqual(events.map(({ source, state }) => [source, state]), [
    ["playstation", "stale"],
    ["emby", "stale"],
  ]);
  assert.deepEqual(await run(fakeLag(), hub({
    ...playstation(PLAYSTATION_STALE_MS),
    ...emby(RESUME_STALE_MS),
  })), []);
});

test("StateHub 读不到时不下结论，不把读故障报成恢复", async () => {
  const seed = { [LAG_KEYS.freshnessWatch]: { updatedAt: 0, data: { quest: "stale" } } };
  const broken = fakeLag(seed);
  assert.deepEqual(await run(broken, async () => { throw new Error("hub down"); }), []);
  assert.equal(broken.puts, 0);
});

test("一个 KV 键读失败只跳过它，其他来源照常判断", async () => {
  const lag = fakeLag(server(SERVER_STALE_MS + 60_000));
  const get = lag.get.bind(lag);
  lag.get = async (key: string) => {
    if (key === LAG_KEYS.githubChart) throw new Error("kv down");
    return get(key);
  };
  const events = await run(lag);
  assert.deepEqual(events.map(({ source, state }) => [source, state]), [["server", "stale"]]);
});

test("每 FRESHNESS_CHECK_EVERY_ROUNDS 轮查一次", () => {
  const round = CRON_HEARTBEAT_EVERY_MINUTES * 60_000;
  const due = Array.from({ length: FRESHNESS_CHECK_EVERY_ROUNDS * 2 }, (_, index) => freshnessCheckDue(index * round + 2 * 60_000));
  assert.equal(due.filter(Boolean).length, 2);
  assert.equal(due[0], true);
});
