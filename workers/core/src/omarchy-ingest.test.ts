import assert from "node:assert/strict";
import test from "node:test";

import { zonedDay } from "@shared/heatmap-window";
import { prepareIngest } from "@shared/ingest/prepare";
import type { CoreCommand } from "@shared/ingest/prepare";
import { omarchyMirror } from "@shared/omarchy";
import { site } from "@shared/site";
import { FakeStorage, installTestStorage } from "@shared/testing/fake-storage";

import { getCodingNow, getCodingUsage } from "./coding-usage";
import { getPulseStatus } from "./pulse";
import { NOW, commit, inRequest, testEnv } from "./testing/ingest-harness";

function body(applicationName: string | null, observedAt: number) {
  return { version: 1, observedAt, modules: { desktop: applicationName ? { applicationName } : null } };
}

test("omarchy 只存最新一份，不推送、不失效缓存，旧的观测不覆盖新的", async () => {
  installTestStorage(new FakeStorage());
  const env = testEnv();
  try {
    const land = async (name: string | null, observedAt: number) => {
      const command = await prepareIngest("omarchy", body(name, observedAt), NOW) as CoreCommand;
      return commit(env, command);
    };
    const first = await land("Ghostty", NOW - 2_000);
    assert.equal(first.ok, true);
    assert.deepEqual(first.effects, []);
    assert.equal((await inRequest(env, () => omarchyMirror.get()))?.desktop?.applicationName, "Ghostty");

    await land("Chromium", NOW - 5_000);
    assert.equal((await inRequest(env, () => omarchyMirror.get()))?.desktop?.applicationName, "Ghostty");

    await land(null, NOW - 1_000);
    assert.equal((await inRequest(env, () => omarchyMirror.get()))?.desktop, null);
  } finally { installTestStorage(null); }
});

test("omarchy 附带的 coding 三模块入库进 coding/now/pulse，且 t3code 产出近 14 天明细", async () => {
  installTestStorage(new FakeStorage());
  const env = testEnv();
  try {
    const bucketStart = Math.floor((NOW - 600_000) / 300_000) * 300_000;
    const command = await prepareIngest("omarchy", {
      version: 1,
      observedAt: NOW - 1_000,
      modules: {
        desktop: { applicationName: "T3 Code" },
        codingUsage: {
          agents: [{
            id: "t3code",
            state: "ok",
            collectedAt: NOW - 1_000,
            error: null,
            warning: null,
            sessionCount: 12,
            days: [{
              date: zonedDay(NOW, site.timezone),
              inputTokens: 1_000,
              outputTokens: 200,
              cacheReadTokens: 8_800,
              cacheCreationTokens: 0,
              reasoningTokens: 0,
              totalTokens: 10_000,
              apiEquivalentCostUSD: 0,
              costComplete: false,
              models: [{ model: "gemini-4-neon-high", tokens: 10_000 }],
            }],
          }],
        },
        codingActivity: {
          collectedAt: NOW - 1_000,
          agents: [{ id: "t3code", lastActivityAt: NOW - 5_000, model: "gemini-4-neon-high" }],
        },
        codingTokenBuckets: {
          from: bucketStart,
          to: NOW - 1_000,
          collectedAt: NOW - 1_000,
          agents: [{ id: "t3code", state: "ok" }],
          windows: [{
            from: bucketStart,
            agents: [{
              id: "t3code",
              model: "gemini-4-neon-high",
              inputTokens: 1_000,
              outputTokens: 200,
              cacheReadTokens: 8_800,
              cacheCreationTokens: 0,
              reasoningTokens: 0,
              eventCount: 2,
            }],
          }],
        },
      },
    }, NOW) as CoreCommand;
    const result = await commit(env, command);
    assert.equal(result.ok, true);

    const usage = await inRequest(env, () => getCodingUsage(NOW));
    const t3 = usage.agents.find((agent) => agent.id === "t3code");
    assert.equal(t3?.sources.includes("omarchy"), true);
    assert.equal(t3?.sessionCount, 12);
    assert.deepEqual(t3?.recentModels, [{ model: "gemini-4-neon", tokens: 10_000 }]);

    const now = await inRequest(env, () => getCodingNow());
    assert.equal(now.agents[0]?.activity[0]?.source, "omarchy");
    assert.equal(now.agents[0]?.activity[0]?.model, "gemini-4-neon");

    const pulse = await inRequest(env, () => getPulseStatus(NOW));
    assert.equal(pulse.lanes.tokens.summary.totalTokens, 10_000);
  } finally { installTestStorage(null); }
});

test("跨站点日时无用量变化的心跳与闲置读取都会推进近 14 天与 7 天滚动窗口", async () => {
  installTestStorage(new FakeStorage());
  const env = testEnv();
  try {
    const nov30 = Date.parse("2026-11-30T04:00:00Z");
    const dec01 = Date.parse("2026-12-01T04:00:00Z");
    const dec15 = Date.parse("2026-12-15T04:00:00Z");
    const reportAt = (at: number) => prepareIngest("omarchy", {
      version: 1,
      observedAt: at - 1_000,
      modules: {
        desktop: { applicationName: "T3 Code" },
        codingUsage: {
          agents: [{
            id: "t3code",
            state: "ok",
            collectedAt: at - 1_000,
            error: null,
            warning: null,
            sessionCount: 1,
            days: [{
              date: "2026-11-24",
              inputTokens: 100,
              outputTokens: 0,
              cacheReadTokens: 0,
              cacheCreationTokens: 0,
              reasoningTokens: 0,
              totalTokens: 100,
              apiEquivalentCostUSD: 0,
              costComplete: false,
              models: [{ model: "gemini-4-neon-high", tokens: 100 }],
            }],
          }],
        },
      },
    }, at);

    assert.equal((await commit(env, await reportAt(nov30) as CoreCommand)).ok, true);
    const onNov30 = await inRequest(env, () => getCodingUsage(nov30));
    const t3Nov30 = onNov30.agents.find((a) => a.id === "t3code");
    assert.equal(t3Nov30?.recentDays?.at(-1)?.date, "2026-11-30");
    assert.equal(t3Nov30?.recentTokens7d, 100);

    // 次日同账本心跳推进窗口：11-24 滑出 7 天窗、仍留在 14 天窗。
    assert.equal((await commit(env, await reportAt(dec01) as CoreCommand)).ok, true);
    const onDec01 = await inRequest(env, () => getCodingUsage(dec01));
    const t3Dec01 = onDec01.agents.find((a) => a.id === "t3code");
    assert.equal(t3Dec01?.recentDays?.at(-1)?.date, "2026-12-01");
    assert.equal(t3Dec01?.recentTokens7d, 0);
    assert.deepEqual(t3Dec01?.recentModels, [{ model: "gemini-4-neon", tokens: 100 }]);

    // 即使此后无新心跳，12-15 读取也会按当前站点日推进窗口，11-24 滑出 14 天窗。
    const onDec15 = await inRequest(env, () => getCodingUsage(dec15));
    const t3Dec15 = onDec15.agents.find((a) => a.id === "t3code");
    assert.equal(t3Dec15?.recentDays?.at(-1)?.date, "2026-12-15");
    assert.equal(t3Dec15?.recentTokens7d, 0);
    assert.deepEqual(t3Dec15?.recentModels, []);
  } finally { installTestStorage(null); }
});
