import assert from "node:assert/strict";
import test from "node:test";

import { normalizeAgentLimits } from "./agent-limits-parse.ts";
import { limitHourRows } from "./history-ingest.ts";

test("agents 入口：按 id 收行，plan 缺了是 null，坏窗口丢掉、好窗口夹到 0–100", () => {
  const parsed = normalizeAgentLimits({
    collectedAt: "2026-09-05T12:00:00.000Z",
    agents: [
      {
        id: "claude",
        plan: { tier: "max", label: "Max" },
        limits: [
          { key: "claude.primary", usedPercent: 137, windowMinutes: 300, resetsAt: 1_800_000_000 },
          { key: "", usedPercent: 10 },
          { key: "weekly_all", usedPercent: "12" },
        ],
        limitsError: null,
        authRefreshExpiresAt: 1_800_000_000_000,
      },
      { id: "codex", limits: [], limitsError: "Codex：token expired", authRefreshExpiresAt: "soon" },
      { id: "grok", plan: { tier: "" } },
    ],
  });
  assert.ok(parsed);
  assert.equal(parsed.collectedAt, "2026-09-05T12:00:00.000Z");
  assert.deepEqual(parsed.agents.map((row) => row.id), ["claude", "codex", "grok"]);
  assert.deepEqual(parsed.agents[0]?.plan, { tier: "max", label: "Max" });
  assert.deepEqual(parsed.agents[0]?.limits, [
    {
      key: "claude.primary",
      label: null,
      group: null,
      windowMinutes: 300,
      usedPercent: 100,
      resetsAt: 1_800_000_000,
    },
  ]);
  assert.equal(parsed.agents[0]?.authRefreshExpiresAt, 1_800_000_000_000);
  assert.equal(parsed.agents[1]?.authRefreshExpiresAt, null);
  assert.equal(parsed.agents[1]?.limitsError, "Codex：token expired");
  assert.deepEqual(parsed.agents[1]?.limits, []);
  assert.equal(parsed.agents[2]?.plan, null);
  assert.equal(parsed.agents[2]?.limitsError, null);
});

test("agents 入口：没有 id、id 重复、一行都没有，整封不收", () => {
  assert.equal(normalizeAgentLimits({ agents: [] }), null);
  assert.equal(normalizeAgentLimits({ agents: [{ plan: null }] }), null);
  assert.equal(
    normalizeAgentLimits({ agents: [{ id: "claude" }, { id: "claude" }] }),
    null,
  );
  assert.equal(normalizeAgentLimits({ collectedAt: "x" }), null);
});

test("agents 入口：同一厂商带多账号 accounts 时保留脱敏账号列表，跳过缺 id 或重复 id", () => {
  const parsed = normalizeAgentLimits({
    collectedAt: "2026-12-02T00:00:00.000Z",
    agents: [
      {
        id: "antigravity",
        plan: { tier: "Google AI Ultra", label: "Google AI Ultra" },
        limits: [{ key: "antigravity.primary", label: "Gemini Weekly", usedPercent: 39, windowMinutes: 10_080, resetsAt: 1_800_000_000 }],
        limitsError: null,
        accounts: [
          {
            id: "ultra",
            label: "Google AI Ultra",
            plan: { tier: "Google AI Ultra", label: "Google AI Ultra" },
            limits: [{ key: "antigravity.primary", label: "Gemini Weekly", usedPercent: 39, windowMinutes: 10_080, resetsAt: 1_800_000_000 }],
            limitsError: null,
          },
          {
            id: "pro",
            plan: { tier: "Google AI Pro", label: "Google AI Pro" },
            limits: [],
            limitsError: "Antigravity token expired",
          },
          { id: "pro", label: "duplicate", limits: [] },
          { label: "missing id", limits: [] },
        ],
      },
    ],
  });
  assert.ok(parsed);
  assert.deepEqual(parsed.agents[0]?.accounts, [
    {
      id: "ultra",
      label: "Google AI Ultra",
      plan: { tier: "Google AI Ultra", label: "Google AI Ultra" },
      limits: [{ key: "antigravity.primary", label: "Gemini Weekly", group: null, windowMinutes: 10_080, usedPercent: 39, resetsAt: 1_800_000_000 }],
      limitsError: null,
    },
    {
      id: "pro",
      label: "Google AI Pro",
      plan: { tier: "Google AI Pro", label: "Google AI Pro" },
      limits: [],
      limitsError: "Antigravity token expired",
    },
  ]);

  const rows = limitHourRows(
    {
      collectedAt: "2026-12-02T00:00:00.000Z",
      agents: [
        {
          id: "antigravity",
          plan: { tier: "Google AI Ultra", label: "Google AI Ultra" },
          limits: [],
          limitsError: null,
          authRefreshExpiresAt: null,
          accounts: [
            {
              id: "ultra",
              label: "Google AI Ultra",
              plan: { tier: "Google AI Ultra", label: "Google AI Ultra" },
              limits: [{ key: "antigravity.primary", label: "Gemini Weekly", group: null, windowMinutes: 10_080, usedPercent: 39, resetsAt: 1_800_000_000 }],
              limitsError: null,
            },
            {
              id: "default",
              label: "Google AI Pro",
              plan: { tier: "Google AI Pro", label: "Google AI Pro" },
              limits: [{ key: "antigravity.primary", label: "Gemini Weekly", group: null, windowMinutes: 10_080, usedPercent: 0, resetsAt: 1_800_000_000 }],
              limitsError: null,
            },
          ],
        },
      ],
    },
    1_796_166_000_000,
  );
  assert.deepEqual(
    rows.map((row) => [row.agent, row.key, row.label]),
    [
      ["antigravity", "ultra:antigravity.primary", "Google AI Ultra · Gemini Weekly"],
      ["antigravity", "antigravity.primary", "Gemini Weekly"],
    ],
  );
});
