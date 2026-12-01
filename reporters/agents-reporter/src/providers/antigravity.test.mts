import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  accountFromAntigravityQuota,
  antigravityHome,
  fetchAntigravity,
  normalizeAntigravityQuota,
  rowFromAntigravityAccounts,
  rowFromAntigravityFixture,
  rowFromAntigravityQuota,
} from "../../dist/providers/antigravity.js";
import { parseAntigravityAccounts } from "../../dist/config.js";

const quota = {
  groups: [
    {
      displayName: "Gemini Models",
      buckets: [
        {
          bucketId: "gemini-weekly",
          displayName: "Weekly Limit Remaining",
          window: "weekly",
          resetTime: "2026-09-10T22:45:09Z",
          remainingFraction: 0.9485461,
        },
        {
          bucketId: "gemini-5h",
          displayName: "Five Hour Limit Remaining",
          window: "5h",
          resetTime: "2026-09-05T04:51:12Z",
          remainingFraction: 0.6995202,
        },
      ],
    },
    {
      displayName: "Claude and GPT models",
      buckets: [
        {
          bucketId: "3p-weekly",
          displayName: "Weekly Limit Remaining",
          window: "weekly",
          resetTime: "2026-09-12T01:25:33Z",
          remainingFraction: 1,
        },
        {
          bucketId: "3p-5h",
          displayName: "Five Hour Limit Remaining",
          window: "5h",
          resetTime: "2026-09-05T06:25:33Z",
          remainingFraction: 1,
        },
      ],
    },
  ],
};

test("normalizeAntigravityQuota 按 groups.buckets 顺序出窗口，超过四扇也不丢", () => {
  const limits = normalizeAntigravityQuota({
    groups: [
      ...quota.groups,
      { displayName: "Extra", buckets: [{ window: "5h", resetTime: "2026-09-05T06:25:33Z", remainingFraction: 0.5 }] },
    ],
  });
  assert.deepEqual(
    limits.map((item) => [item.key, item.label, item.windowMinutes]),
    [
      ["antigravity.primary", "Gemini Weekly", 10_080],
      ["antigravity.secondary", "Gemini 5h", 300],
      ["antigravity.tertiary", "Claude & GPT Weekly", 10_080],
      ["antigravity.quaternary", "Claude & GPT 5h", 300],
      ["antigravity.5", "Extra 5h", 300],
    ],
  );
  assert.equal(limits[0]?.usedPercent, (1 - 0.9485461) * 100);
  assert.equal(limits[0]?.resetsAt, Date.parse("2026-09-10T22:45:09Z") / 1000);
});

test("remainingFraction 缺省（用尽）按 0 剩余算，不丢这条", () => {
  const limits = normalizeAntigravityQuota({
    groups: [{ displayName: "Gemini Models", buckets: [{ window: "5h", resetTime: "2026-09-05T04:51:12Z" }] }],
  });
  assert.equal(limits.length, 1);
  assert.equal(limits[0]?.usedPercent, 100);
});

test("rowFromAntigravityQuota 带套餐标签", () => {
  const row = rowFromAntigravityQuota(quota, "Google AI Pro");
  assert.equal(row.limitsError, null);
  assert.equal(row.limits.length, 4);
  assert.equal(row.plan?.label, "Google AI Pro");
});

test("Argon 组不和 Gemini 组撞名", () => {
  const limits = normalizeAntigravityQuota({
    groups: [{ displayName: "Gemini 4 Argon", buckets: [{ window: "weekly", resetTime: "2026-09-05T04:51:12Z", remainingFraction: 1 }] }],
  });
  assert.equal(limits[0]?.label, "Gemini 4 Argon Weekly");
});

test("读不出窗口的分组写进 limitsError，带字段名方便定位", () => {
  const row = rowFromAntigravityQuota({
    groups: [
      ...quota.groups,
      { displayName: "Gemini 4 Argon", models: [{ remainingAmount: "5" }] },
    ],
  });
  assert.equal(row.limits.length, 4);
  assert.match(row.limitsError ?? "", /Gemini 4 Argon \[displayName,models\]/);
});

test("parseAntigravityAccounts 解析多账号槽位与套餐名，拒绝非法或重复槽位", () => {
  assert.deepEqual(parseAntigravityAccounts("ultra:Google AI Ultra, default:Google AI Pro"), [
    { id: "ultra", planLabel: "Google AI Ultra" },
    { id: "default", planLabel: "Google AI Pro" },
  ]);
  assert.deepEqual(parseAntigravityAccounts(""), []);
  assert.throws(() => parseAntigravityAccounts("../bad:Plan"), /非法槽位名/);
  assert.throws(() => parseAntigravityAccounts("ultra:A,ultra:B"), /槽位名重复/);
  assert.equal(antigravityHome("default", "/data"), "/data");
  assert.equal(antigravityHome("ultra", "/data"), "/data/antigravity/ultra");
});

test("多账号汇总：单号失败只标该账号错误，顶层保留健康账号兼容视图；全失败才标顶层错误", () => {
  const ultra = accountFromAntigravityQuota("ultra", quota, "Google AI Ultra");
  const failedPro = {
    id: "default",
    label: "Google AI Pro",
    plan: { tier: "Google AI Pro", label: "Google AI Pro" },
    limits: [],
    limitsError: "Antigravity token expired",
  };
  const partial = rowFromAntigravityAccounts([ultra, failedPro]);
  assert.equal(partial.id, "antigravity");
  assert.equal(partial.limitsError, null);
  assert.equal(partial.plan?.label, "Google AI Ultra");
  assert.equal(partial.limits.length, 4);
  assert.equal(partial.accounts?.length, 2);
  assert.equal(partial.accounts?.[1]?.limitsError, "Antigravity token expired");

  const bothFailed = rowFromAntigravityAccounts([
    { ...failedPro, id: "ultra", label: "Google AI Ultra" },
    failedPro,
  ]);
  assert.match(bothFailed.limitsError ?? "", /Google AI Ultra.*Google AI Pro/);
  assert.equal(bothFailed.limits.length, 0);

  const fromFixture = rowFromAntigravityFixture({
    accounts: [
      { id: "ultra", planLabel: "Google AI Ultra", body: quota },
      { id: "default", planLabel: "Google AI Pro", limitsError: "expired" },
    ],
  });
  assert.equal(fromFixture.accounts?.length, 2);
  assert.equal(fromFixture.accounts?.[0]?.plan?.label, "Google AI Ultra");
  assert.equal(fromFixture.accounts?.[1]?.limitsError, "expired");
});

test("fetchAntigravity 显式配置槽位但凭据缺失时上报错误行，非 default 单槽位保留 accounts", async () => {
  const emptyHome = await mkdtemp(path.join(os.tmpdir(), "agy-empty-"));
  try {
    assert.equal(await fetchAntigravity([], emptyHome), null);

    const bothMissing = await fetchAntigravity(
      [
        { id: "ultra", planLabel: "Google AI Ultra" },
        { id: "default", planLabel: "Google AI Pro" },
      ],
      emptyHome,
    );
    assert.ok(bothMissing);
    assert.equal(bothMissing.accounts?.length, 2);
    assert.match(bothMissing.limitsError ?? "", /not signed in/);
    assert.equal(bothMissing.accounts?.[0]?.limitsError, "Antigravity account not signed in");
    assert.equal(bothMissing.accounts?.[1]?.limitsError, "Antigravity account not signed in");

    const singleNamed = await fetchAntigravity([{ id: "ultra", planLabel: "Google AI Ultra" }], emptyHome);
    assert.ok(singleNamed);
    assert.equal(singleNamed.accounts?.length, 1);
    assert.equal(singleNamed.accounts?.[0]?.id, "ultra");
    assert.equal(singleNamed.accounts?.[0]?.limitsError, "Antigravity account not signed in");
  } finally {
    await rm(emptyHome, { recursive: true, force: true });
  }
});
