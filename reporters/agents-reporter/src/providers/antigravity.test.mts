import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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

const usageGroups = [
  {
    name: "Gemini Models",
    buckets: [
      {
        id: "gemini-weekly",
        name: "Weekly Limit Remaining",
        window: "weekly",
        reset_time: "2026-09-10T22:45:09Z",
        remaining_fraction: 0.9485461,
      },
      {
        id: "gemini-5h",
        name: "Five Hour Limit Remaining",
        window: "5h",
        reset_time: "2026-09-05T04:51:12Z",
        remaining_fraction: 0.6995202,
      },
    ],
  },
  {
    name: "Claude and GPT models",
    buckets: [
      {
        id: "3p-weekly",
        name: "Weekly Limit Remaining",
        window: "weekly",
        reset_time: "2026-09-12T01:25:33Z",
        remaining_fraction: 1,
      },
      {
        id: "3p-5h",
        name: "Five Hour Limit Remaining",
        window: "5h",
        reset_time: "1970-01-01T00:00:00Z",
        remaining_fraction: 1,
      },
    ],
  },
];

const quota = {
  conversation_id: "",
  status: "SUCCESS",
  response: "",
  command: {
    name: "usage",
    data: {
      groups: usageGroups,
    },
  },
};

async function touchToken(home: string): Promise<void> {
  const dir = path.join(home, ".gemini", "antigravity-cli");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "antigravity-oauth-token"), "{}\n", "utf8");
}

test("normalizeAntigravityQuota 按 command.data.groups.buckets 顺序出窗口，超过四扇也不丢，epoch 0 重置时间置 null", () => {
  const limits = normalizeAntigravityQuota({
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          ...usageGroups,
          { name: "Extra", buckets: [{ window: "5h", reset_time: "2026-09-05T06:25:33Z", remaining_fraction: 0.5 }] },
        ],
      },
    },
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
  assert.equal(limits[3]?.resetsAt, null);
});

test("remaining_fraction 缺省或为 0（用尽）按 100% 已用算，disabled 缺 reset_time 按 null 算", () => {
  const limits = normalizeAntigravityQuota({
    groups: [
      {
        name: "Claude and GPT models",
        buckets: [
          { window: "weekly", reset_time: "2026-12-06T00:54:06Z", remaining_fraction: 0 },
          { window: "5h", disabled: true, remaining_fraction: 1 },
        ],
      },
      {
        name: "Gemini Models",
        buckets: [{ window: "5h", reset_time: "2026-09-05T04:51:12Z" }],
      },
    ],
  });
  assert.equal(limits.length, 3);
  assert.equal(limits[0]?.usedPercent, 100);
  assert.equal(limits[1]?.usedPercent, 0);
  assert.equal(limits[1]?.resetsAt, null);
  assert.equal(limits[2]?.usedPercent, 100);
});

test("rowFromAntigravityQuota 带套餐标签，非 SUCCESS 状态返回错误", () => {
  const row = rowFromAntigravityQuota(quota, "Google AI Pro");
  assert.equal(row.limitsError, null);
  assert.equal(row.limits.length, 4);
  assert.equal(row.plan?.label, "Google AI Pro");

  const failed = rowFromAntigravityQuota(
    { status: "ERROR", response: "quota backend unavailable" },
    "Google AI Pro",
  );
  assert.equal(failed.limits.length, 0);
  assert.equal(failed.plan?.label, "Google AI Pro");
  assert.match(failed.limitsError ?? "", /ERROR: quota backend unavailable/);
});

test("Argon 组不和 Gemini 组撞名", () => {
  const limits = normalizeAntigravityQuota({
    groups: [{ name: "Gemini 4 Argon", buckets: [{ window: "weekly", reset_time: "2026-09-05T04:51:12Z", remaining_fraction: 1 }] }],
  });
  assert.equal(limits[0]?.label, "Gemini 4 Argon Weekly");
});

test("读不出窗口的分组写进 limitsError，带字段名方便定位", () => {
  const row = rowFromAntigravityQuota({
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          ...usageGroups,
          { name: "Gemini 4 Argon", models: [{ remainingAmount: "5" }] },
        ],
      },
    },
  });
  assert.equal(row.limits.length, 4);
  assert.match(row.limitsError ?? "", /Gemini 4 Argon \[name,models\]/);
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
    limitsError: "Antigravity session expired",
  };
  const partial = rowFromAntigravityAccounts([ultra, failedPro]);
  assert.equal(partial.id, "antigravity");
  assert.equal(partial.limitsError, null);
  assert.equal(partial.plan?.label, "Google AI Ultra");
  assert.equal(partial.limits.length, 4);
  assert.equal(partial.accounts?.length, 2);
  assert.equal(partial.accounts?.[1]?.limitsError, "Antigravity session expired");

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

test("fetchAntigravity 显式配置槽位但凭据缺失时上报错误行，且不拉起 agy 进程", async () => {
  const emptyHome = await mkdtemp(path.join(os.tmpdir(), "agy-empty-"));
  let calls = 0;
  const runner = async () => {
    calls += 1;
    return JSON.stringify(quota);
  };
  try {
    assert.equal(await fetchAntigravity([], emptyHome, runner), null);

    const bothMissing = await fetchAntigravity(
      [
        { id: "ultra", planLabel: "Google AI Ultra" },
        { id: "default", planLabel: "Google AI Pro" },
      ],
      emptyHome,
      runner,
    );
    assert.ok(bothMissing);
    assert.equal(bothMissing.accounts?.length, 2);
    assert.match(bothMissing.limitsError ?? "", /not signed in/);
    assert.equal(bothMissing.accounts?.[0]?.limitsError, "Antigravity account not signed in");
    assert.equal(bothMissing.accounts?.[1]?.limitsError, "Antigravity account not signed in");

    const singleNamed = await fetchAntigravity(
      [{ id: "ultra", planLabel: "Google AI Ultra" }],
      emptyHome,
      runner,
    );
    assert.ok(singleNamed);
    assert.equal(singleNamed.accounts?.length, 1);
    assert.equal(singleNamed.accounts?.[0]?.id, "ultra");
    assert.equal(singleNamed.accounts?.[0]?.limitsError, "Antigravity account not signed in");
    assert.equal(calls, 0);
  } finally {
    await rm(emptyHome, { recursive: true, force: true });
  }
});

test("fetchAntigravity 按槽位传 HOME 调官方 CLI，并隔离单号鉴权失效 / 非法 JSON / 超时错误", async () => {
  const baseHome = await mkdtemp(path.join(os.tmpdir(), "agy-cli-"));
  const ultraHome = antigravityHome("ultra", baseHome);
  await touchToken(baseHome);
  await touchToken(ultraHome);

  const seenHomes: string[] = [];
  try {
    const partial = await fetchAntigravity(
      [
        { id: "ultra", planLabel: "Google AI Ultra" },
        { id: "default", planLabel: "Google AI Pro" },
      ],
      baseHome,
      async (home) => {
        seenHomes.push(home);
        if (home === ultraHome) return JSON.stringify(quota);
        const err = Object.assign(new Error("Command failed"), {
          stderr: "Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.\n",
        });
        throw err;
      },
    );
    assert.deepEqual(seenHomes.sort(), [baseHome, ultraHome].sort());
    assert.ok(partial);
    assert.equal(partial.limitsError, null);
    assert.equal(partial.plan?.label, "Google AI Ultra");
    assert.equal(partial.limits.length, 4);
    assert.equal(partial.accounts?.[0]?.limitsError, null);
    assert.match(partial.accounts?.[1]?.limitsError ?? "", /session expired/i);

    const invalidJson = await fetchAntigravity(
      [{ id: "default", planLabel: "Google AI Pro" }],
      baseHome,
      async () => "not-json",
    );
    assert.equal(invalidJson?.limitsError, "agy usage returned invalid JSON");

    const emptyOut = await fetchAntigravity(
      [{ id: "default", planLabel: "Google AI Pro" }],
      baseHome,
      async () => "   \n",
    );
    assert.equal(emptyOut?.limitsError, "agy usage returned empty output");

    const authStdout = await fetchAntigravity(
      [{ id: "default", planLabel: "Google AI Pro" }],
      baseHome,
      async () => "Please sign in to view account usage.",
    );
    assert.match(authStdout?.limitsError ?? "", /session expired/i);

    const timedOut = await fetchAntigravity(
      [{ id: "default", planLabel: "Google AI Pro" }],
      baseHome,
      async () => {
        throw Object.assign(new Error("killed"), { killed: true });
      },
    );
    assert.match(timedOut?.limitsError ?? "", /timed out/);
  } finally {
    await rm(baseHome, { recursive: true, force: true });
  }
});

test("fetchAntigravity 多账号严格串行执行，不同时拉起多个 agy 进程", async () => {
  const baseHome = await mkdtemp(path.join(os.tmpdir(), "agy-serial-"));
  const ultraHome = antigravityHome("ultra", baseHome);
  await touchToken(baseHome);
  await touchToken(ultraHome);

  let inFlight = 0;
  let maxConcurrent = 0;
  const order: string[] = [];
  try {
    const row = await fetchAntigravity(
      [
        { id: "ultra", planLabel: "Google AI Ultra" },
        { id: "default", planLabel: "Google AI Pro" },
      ],
      baseHome,
      async (home) => {
        inFlight += 1;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        order.push(home);
        await new Promise((resolve) => setTimeout(resolve, 25));
        inFlight -= 1;
        return JSON.stringify(quota);
      },
    );
    assert.equal(maxConcurrent, 1);
    assert.deepEqual(order, [ultraHome, baseHome]);
    assert.equal(row?.limitsError, null);
    assert.equal(row?.accounts?.length, 2);
  } finally {
    await rm(baseHome, { recursive: true, force: true });
  }
});
