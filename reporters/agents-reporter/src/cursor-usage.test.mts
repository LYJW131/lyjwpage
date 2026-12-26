import assert from "node:assert/strict";
import test from "node:test";

import { estimateCursorCost } from "../dist/cursor-pricing.js";
import {
  aggregateEvents,
  applyFullRefreshFailure,
  applyIncrementalLedger,
  applyLedger,
  failedUsage,
  fetchCursorHistory,
  FULL_REFRESH_MS,
  FULL_RETRY_BACKOFF_MS,
  incrementalSince,
  needsFullRefresh,
  parseUsagePage,
  reconcilePages,
  sessionFromAccessToken,
  shanghaiDay,
} from "../dist/cursor-usage.js";

function jwt(sub: string): string {
  const payload = Buffer.from(JSON.stringify({ sub })).toString("base64url");
  return `aaa.${payload}.bbb`;
}

function event(timestamp: string, model: string, input: number) {
  return {
    timestamp,
    model,
    tokenUsage: { inputTokens: input, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    isTokenBasedCall: true,
  };
}

test("Cursor 零值响应省略字段时历史成功，错误对象和不完整分页仍拒绝", async () => {
  for (const body of [{}, { totalUsageEventsCount: 0 }, { usageEventsDisplay: [] }]) {
    assert.deepEqual(parseUsagePage(body, 0, 10_000), { total: 0, events: [] });
    const events = await fetchCursorHistory("fixture", 10_000, async () => Response.json(body));
    const result = aggregateEvents(events, 10_000);
    assert.equal(result.days.length, 1);
    assert.equal(result.days[0]?.totalTokens, 0);
  }
  for (const body of [null, [], { error: "expired" }, { totalUsageEventsCount: "bad" },
    { usageEventsDisplay: null }, { usageEventsDisplay: [event("1000", "gpt-5", 1)] }]) {
    assert.throws(() => parseUsagePage(body, 0, 10_000));
  }
  await assert.rejects(fetchCursorHistory("fixture", 10_000,
    async () => Response.json({ totalUsageEventsCount: 1 })), /incomplete pagination/);
});

test("历史总数恰好一整页时，末页省略空数组仍完成对账", async () => {
  let calls = 0;
  const rows = Array.from({ length: 1_000 }, (_, i) => event(String(i + 1), "gpt-5", 1));
  const events = await fetchCursorHistory("fixture", 10_000, async () => {
    calls++;
    return Response.json(calls === 1
      ? { totalUsageEventsCount: 1_000, usageEventsDisplay: rows }
      : { totalUsageEventsCount: 1_000 });
  });
  assert.equal(calls, 2);
  assert.equal(events.length, 1_000);
});

test("sessionFromAccessToken 用 sub 里的 user id 拼 dashboard 的会话 cookie", () => {
  const token = jwt("auth0|user_fixture");
  const session = sessionFromAccessToken(token);
  assert.equal(session.cookie, `WorkosCursorSessionToken=user_fixture%3A%3A${token}`);
  assert.equal(session.accountHash, sessionFromAccessToken(jwt("auth0|user_fixture")).accountHash);
  assert.notEqual(session.accountHash, sessionFromAccessToken(jwt("auth0|user_other")).accountHash);
  assert.throws(() => sessionFromAccessToken("not-a-jwt"));
});

test("分页重叠只删服务端总数证明多余的那一段", () => {
  const page = (rows: ReturnType<typeof event>[], total: number) =>
    parseUsagePage({ totalUsageEventsCount: total, usageEventsDisplay: rows }, 0, 10_000);
  const first = page([event("1000", "gpt-5", 1), event("2000", "gpt-5", 2)], 3);
  const second = page([event("2000", "gpt-5", 2), event("3000", "gpt-5", 3)], 3);
  const merged = reconcilePages([first.events, second.events], 3);
  assert.deepEqual(merged.map((row) => row.timestampMs), [1000, 2000, 3000]);
  assert.equal(reconcilePages([first.events, first.events], 2).map((row) => row.timestampMs).join(","), "1000,2000");
  assert.throws(() => reconcilePages([first.events, second.events], 2));
});

test("事件按上海自然日分桶，缓存写入单独计，套餐扣费不当估价", () => {
  const stamp = Date.parse("2026-09-04T16:30:00Z");
  assert.equal(shanghaiDay(stamp), "2026-09-05");
  const parsed = parseUsagePage(
    {
      totalUsageEventsCount: 1,
      usageEventsDisplay: [
        {
          timestamp: String(stamp),
          model: "claude-4.5-sonnet-thinking",
          tokenUsage: {
            inputTokens: 1_000_000,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            totalCents: 99900,
          },
          chargedCents: 999900,
          isTokenBasedCall: true,
        },
      ],
    },
    0,
    stamp,
  );
  const aggregated = aggregateEvents(parsed.events, stamp);
  assert.equal(aggregated.days[0]?.date, "2026-09-05");
  assert.equal(aggregated.days[0]?.inputTokens, 1_000_000);
  assert.equal(aggregated.days[0]?.cacheCreationTokens, 0);
  assert.equal(aggregated.days[0]?.costComplete, true);
  assert.equal(aggregated.days[0]?.apiEquivalentCostUSD, 3);
  assert.equal(aggregated.days[0]?.models[0]?.model, "claude-4.5-sonnet-thinking");
});

test("云端没再返回的旧活动日留在账本里：仍是 ok，缺口进 warning", () => {
  const kept = {
    date: "2026-08-01",
    inputTokens: 5,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    totalTokens: 5,
    apiEquivalentCostUSD: 0,
    costComplete: true,
    models: [{ model: "gpt-5", tokens: 5 }],
  };
  const incoming = {
    ...kept,
    date: "2026-09-05",
    inputTokens: 2,
    totalTokens: 2,
    models: [{ model: "gpt-5", tokens: 2 }],
  };
  const applied = applyLedger(
    { version: 1, accountHash: "same", collectedAt: "2026-09-01T00:00:00.000Z", days: { "2026-08-01": kept } },
    "same",
    [incoming],
    "2026-09-05T04:00:00.000Z",
    0,
  );
  assert.equal(applied.usage.days?.find((day) => day.date === "2026-08-01")?.totalTokens, 5);
  assert.equal(applied.usage.state, "ok");
  assert.equal(applied.usage.error, null);
  assert.match(applied.usage.warning ?? "", /Kept 1/);
});

test("估价别名和长上下文门槛按快照算", () => {
  const at = Date.parse("2026-09-05T12:00:00Z");
  assert.equal(
    estimateCursorCost("claude-sonnet-4-5", 1_000_000, 1_000_000, 1_000_000, 1_000_000, at),
    3 + 15 + 0.3 + 3.75,
  );
  assert.equal(
    estimateCursorCost("claude-4.5-sonnet-thinking", 1_000, 2_000, 0, 0, at),
    estimateCursorCost("claude-sonnet-4-5", 1_000, 2_000, 0, 0, at),
  );
  assert.equal(estimateCursorCost("auto", 1_000, 0, 0, 0, at), null);
  assert.equal(estimateCursorCost("gpt-5.5", 20_000, 1_000, 252_000, 0, at), 0.1 + 0.03 + 0.126);
  assert.equal(estimateCursorCost("gpt-5.5", 1_000, 2_000, 0, 1, at), null);
});

test("快照之后补的 grok-4.7 按 xAI 公开价，档位后缀与 fast 都归到基础型号", () => {
  const at = Date.parse("2026-09-23T12:00:00Z");
  const base = estimateCursorCost("grok-4.7", 100_000, 100_000, 100_000, 0, at);
  assert.ok(base != null && Math.abs(base - (0.2 + 0.6 + 0.05)) < 1e-9);
  for (const model of ["grok-4.7-high", "grok-4.7-xhigh-fast", "grok-4.7-medium-fast"]) {
    assert.equal(
      estimateCursorCost(model, 1_000, 2_000, 3_000, 0, at),
      estimateCursorCost("grok-4.7", 1_000, 2_000, 3_000, 0, at),
    );
  }
  assert.equal(estimateCursorCost("grok-4.7", 250_000, 0, 0, 0, at), 1);
  assert.notEqual(estimateCursorCost("muse-spark-1.3-max", 1_000, 1_000, 0, 0, at), null);
  assert.notEqual(estimateCursorCost("kimi-k3-max", 1_000, 1_000, 0, 0, at), null);
  assert.equal(estimateCursorCost("composer-2.5-fast", 1_000, 0, 0, 0, at), null);
  assert.equal(estimateCursorCost("grok-bot-default", 1_000, 0, 0, 0, at), null);
});

const ledgerDay = (date: string, tokens: number, extra: Record<string, unknown> = {}) => ({
  date,
  inputTokens: tokens,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
  totalTokens: tokens,
  apiEquivalentCostUSD: tokens / 100,
  costComplete: true,
  models: tokens > 0 ? [{ model: "gpt-5", tokens }] : [],
  ...extra,
});

test("增量那一轮整天替换拉到的两天（不是累加），其余日子和上次全量的结论原样沿用", () => {
  const full = applyLedger(
    null,
    "same",
    [ledgerDay("2026-08-01", 5), ledgerDay("2026-09-22", 7)],
    "2026-09-22T12:00:00.000Z",
    3,
  );
  assert.equal(full.ledger.fullAt, "2026-09-22T12:00:00.000Z");
  assert.deepEqual(full.ledger.fullProblems, ["3 historical requests had no token counts"]);
  const next = applyIncrementalLedger(
    full.ledger,
    [ledgerDay("2026-09-22", 9), ledgerDay("2026-09-23", 4)],
    "2026-09-23T01:00:00.000Z",
  );
  assert.deepEqual(
    next.usage.days?.map((row) => [row.date, row.totalTokens, row.apiEquivalentCostUSD]),
    [["2026-08-01", 5, 0.05], ["2026-09-22", 9, 0.09], ["2026-09-23", 4, 0.04]],
  );
  assert.equal(next.ledger.fullAt, "2026-09-22T12:00:00.000Z");
  assert.equal(next.usage.state, "ok");
  assert.equal(next.usage.error, null);
  assert.equal(next.usage.warning, "3 historical requests had no token counts");
  assert.equal(next.usage.collectedAt, Date.parse("2026-09-23T01:00:00.000Z"));
});

test("整份账本发成契约的 agent 行：时刻是毫秒，日行补 reasoning 为 0，没有会话数", () => {
  const applied = applyLedger(
    null,
    "same",
    [
      ledgerDay("2026-09-23", 4, { costComplete: false, outputTokens: 2, totalTokens: 6, cacheReadTokens: 0 }),
      ledgerDay("2026-09-22", 7),
    ],
    "2026-09-23T01:00:00.000Z",
    0,
  );
  assert.deepEqual(applied.usage, {
    id: "cursor",
    state: "ok",
    collectedAt: Date.parse("2026-09-23T01:00:00.000Z"),
    error: null,
    warning: null,
    sessionCount: null,
    days: [
      {
        date: "2026-09-22",
        inputTokens: 7,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        reasoningTokens: 0,
        totalTokens: 7,
        apiEquivalentCostUSD: 0.07,
        costComplete: true,
        models: [{ model: "gpt-5", tokens: 7 }],
      },
      {
        date: "2026-09-23",
        inputTokens: 4,
        outputTokens: 2,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        reasoningTokens: 0,
        totalTokens: 6,
        apiEquivalentCostUSD: 0.04,
        costComplete: false,
        models: [{ model: "gpt-5", tokens: 4 }],
      },
    ],
  });
});

test("旧账本里的日子没有 reasoning 列，发出去时照样补 0，账本里多出来的字段不外泄", () => {
  const legacy = { ...ledgerDay("2026-08-01", 5), note: "旧账本自己的字段" };
  const applied = applyLedger(
    { version: 1, accountHash: "same", collectedAt: "2026-09-01T00:00:00.000Z", days: { "2026-08-01": legacy } },
    "same",
    [ledgerDay("2026-09-05", 2)],
    "2026-09-05T04:00:00.000Z",
    0,
  );
  const kept = applied.usage.days?.find((day) => day.date === "2026-08-01");
  assert.equal(kept?.reasoningTokens, 0);
  assert.equal("note" in (kept ?? {}), false);
});

test("当天没有事件也发一行空的：有行全 0 = 确认那天没用，没有行才是未知", () => {
  const now = Date.parse("2026-09-29T02:00:00Z");
  const aggregated = aggregateEvents([], now);
  assert.deepEqual(aggregated.days, [
    {
      date: "2026-09-29",
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      totalTokens: 0,
      apiEquivalentCostUSD: 0,
      costComplete: true,
      models: [],
    },
  ]);
  const applied = applyLedger(null, "same", aggregated.days, new Date(now).toISOString(), aggregated.unmeasured);
  assert.deepEqual(applied.usage.days?.map((day) => [day.date, day.totalTokens, day.reasoningTokens]), [["2026-09-29", 0, 0]]);
});

test("没有 token 数的请求不进模型排名，但让那一天的费用不完整", () => {
  const stamp = Date.parse("2026-09-04T04:00:00Z");
  const parsed = parseUsagePage(
    {
      totalUsageEventsCount: 2,
      usageEventsDisplay: [
        { timestamp: String(stamp), model: "composer-2", isTokenBasedCall: false },
        event(String(stamp + 1_000), "gpt-5", 10),
      ],
    },
    0,
    stamp + 60_000,
  );
  const aggregated = aggregateEvents(parsed.events, stamp);
  assert.equal(aggregated.unmeasured, 1);
  assert.equal(aggregated.days[0]?.costComplete, false);
  assert.deepEqual(aggregated.days[0]?.models, [{ model: "gpt-5", tokens: 10 }]);
});

test("拉历史仍然严格：一条缺 token 分列的事件让整页判坏，账本不收", () => {
  assert.throws(
    () =>
      parseUsagePage(
        {
          totalUsageEventsCount: 2,
          usageEventsDisplay: [event("1000", "gpt-5", 1), { timestamp: "2000", model: "github_bugbot" }],
        },
        0,
        10_000,
      ),
    /missing token usage/,
  );
});

test("这一轮拉失败只换状态：不带 days，collectedAt 是账本里最近一次成功的时刻，没有账本为 null", () => {
  const failed = failedUsage(new Error("Cursor session expired"), "2026-09-29T01:00:00.000Z");
  assert.deepEqual(failed, {
    id: "cursor",
    state: "error",
    collectedAt: Date.parse("2026-09-29T01:00:00.000Z"),
    error: "Cursor session expired",
    warning: null,
    sessionCount: null,
  });
  assert.equal("days" in failed, false);
  assert.equal(failedUsage("boom", null).collectedAt, null);
  assert.equal(failedUsage("boom", "").collectedAt, null);
  assert.equal(failedUsage("boom", null).error, "boom");
});

test("增量从上海时间昨天 0 点开始拉", () => {
  assert.equal(incrementalSince(Date.parse("2026-09-22T16:30:00Z")), Date.parse("2026-09-21T16:00:00Z"));
});

test("全量核对失败后在退避窗口内退回增量，窗口过后恢复重试，成功后清除退避", () => {
  const t0 = Date.parse("2026-12-04T00:00:00.000Z");
  const initial = applyLedger(null, "acct", [ledgerDay("2026-12-04", 10)], new Date(t0).toISOString(), 0).ledger;

  assert.equal(needsFullRefresh(initial, "acct", t0 + FULL_REFRESH_MS - 1_000), false);
  const dueAt = t0 + FULL_REFRESH_MS;
  assert.equal(needsFullRefresh(initial, "acct", dueAt), true);

  const failed = applyFullRefreshFailure(initial, new Date(dueAt).toISOString());
  assert.equal(needsFullRefresh(failed, "acct", dueAt + 60_000), false);
  assert.equal(needsFullRefresh(failed, "acct", dueAt + FULL_RETRY_BACKOFF_MS - 1_000), false);

  const afterIncremental = applyIncrementalLedger(
    failed,
    [ledgerDay("2026-12-05", 5)],
    new Date(dueAt + 3_600_000).toISOString(),
  ).ledger;
  assert.equal(needsFullRefresh(afterIncremental, "acct", dueAt + 3_600_000 + 60_000), false);
  assert.equal(needsFullRefresh(afterIncremental, "acct", dueAt + FULL_RETRY_BACKOFF_MS), true);

  // 换账号或首次缺 fullAt 时不走退避，仍必须全量。
  assert.equal(needsFullRefresh(failed, "other-acct", dueAt + 60_000), true);
  assert.equal(needsFullRefresh({ ...failed, fullAt: undefined }, "acct", dueAt + 60_000), true);

  const recovered = applyLedger(
    failed,
    "acct",
    [ledgerDay("2026-12-05", 5)],
    new Date(dueAt + FULL_RETRY_BACKOFF_MS).toISOString(),
    0,
  ).ledger;
  assert.equal(recovered.fullFailedAt, undefined);
  assert.equal(needsFullRefresh(recovered, "acct", dueAt + FULL_RETRY_BACKOFF_MS + 60_000), false);
});
