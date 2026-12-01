import assert from "node:assert/strict";
import test from "node:test";

import { compactLimit, compactLimitFor, sortCompactAgents } from "@/components/live/vibecoding/limits";
import type { VibeCodingLimit } from "@shared/types";

const NOW = Date.UTC(2026, 11, 2, 0, 0, 0);
const FUTURE = Math.floor((NOW + 86_400_000) / 1000);

const agyLimits: VibeCodingLimit[] = [
  { key: "antigravity.primary", label: "Gemini Weekly", group: null, windowMinutes: 10_080, usedPercent: 12, resetsAt: FUTURE },
  { key: "antigravity.secondary", label: "Gemini 5h", group: null, windowMinutes: 300, usedPercent: 45, resetsAt: FUTURE },
  { key: "antigravity.tertiary", label: "Claude & GPT Weekly", group: null, windowMinutes: 10_080, usedPercent: 100, resetsAt: FUTURE },
  { key: "antigravity.quaternary", label: "Claude & GPT 5h", group: null, windowMinutes: 300, usedPercent: 0, resetsAt: null },
];

test("Antigravity 紧凑主条固定选 Gemini 周额度，不被更高的 Claude & GPT 或 5h 抢占", () => {
  const picked = compactLimitFor("antigravity", agyLimits, NOW);
  assert.equal(picked?.key, "antigravity.primary");
  assert.equal(picked?.label, "Gemini Weekly");
  assert.equal(picked?.usedPercent, 12);

  const reordered = [agyLimits[2]!, agyLimits[1]!, agyLimits[0]!];
  assert.equal(compactLimit({ id: "antigravity", limits: reordered }, NOW)?.label, "Gemini Weekly");

  const withoutGemini = [agyLimits[2]!, agyLimits[3]!];
  assert.equal(compactLimitFor("antigravity", withoutGemini, NOW)?.key, "antigravity.tertiary");

  const argonFirst: VibeCodingLimit[] = [
    { key: "antigravity.primary", label: "Gemini 4 Argon Weekly", group: null, windowMinutes: 10_080, usedPercent: 80, resetsAt: FUTURE },
    { key: "antigravity.secondary", label: "Gemini Weekly", group: null, windowMinutes: 10_080, usedPercent: 15, resetsAt: FUTURE },
  ];
  assert.equal(compactLimitFor("antigravity", argonFirst, NOW)?.label, "Gemini Weekly");
});

test("Codex 紧凑主条仍过滤 codex.tertiary（Spark），主窗口跨过重置时刻后切到未重置窗口", () => {
  const shortReset = Math.floor((NOW + 60_000) / 1000);
  const codexLimits: VibeCodingLimit[] = [
    { key: "codex.primary", label: null, group: "session", windowMinutes: 300, usedPercent: 68, resetsAt: shortReset },
    { key: "codex.secondary", label: null, group: "weekly", windowMinutes: 10_080, usedPercent: 11, resetsAt: FUTURE },
    { key: "codex.tertiary", label: "Spark", group: null, windowMinutes: 300, usedPercent: 95, resetsAt: FUTURE },
  ];
  assert.equal(compactLimitFor("codex", codexLimits, NOW)?.key, "codex.primary");
  assert.equal(compactLimitFor("codex", codexLimits, NOW + 120_000)?.key, "codex.secondary");
});

test("sortCompactAgents 固定把 antigravity 排在第一行，其余代理仍按占用率降序", () => {
  const rows = [
    { id: "devin", limits: [{ key: "devin.primary", label: "Daily", group: null, windowMinutes: 1440, usedPercent: 61, resetsAt: FUTURE }] },
    { id: "codex", limits: [{ key: "codex.primary", label: null, group: "session", windowMinutes: 300, usedPercent: 88, resetsAt: FUTURE }] },
    { id: "antigravity", limits: [{ key: "antigravity.primary", label: "Gemini Weekly", group: null, windowMinutes: 10_080, usedPercent: 0, resetsAt: FUTURE }] },
    { id: "cursor", limits: [{ key: "cursor.primary", label: "Included", group: null, windowMinutes: 10_080, usedPercent: 5, resetsAt: FUTURE }] },
  ];
  assert.deepEqual(
    sortCompactAgents(rows).map((row) => row.id),
    ["antigravity", "codex", "devin", "cursor"],
  );
});
