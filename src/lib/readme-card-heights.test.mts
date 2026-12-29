import assert from "node:assert/strict";
import test from "node:test";

import type { CodingAgentRow } from "@/lib/coding-agents";
import {
  COMPACT_AGENT_ROW_PX,
  COMPACT_MULTI_ACCOUNT_BASE_PX,
  COMPACT_MULTI_ACCOUNT_ITEM_PX,
  FEATURED_AGENT_PANEL_PX,
  PLAYSTATION_BASE_HEIGHT,
  RESET_CARD_TOGGLE_PX,
  T3_HERO_PANEL_PX,
  TROPHY_GROUPS_STRIP_PX,
  VIBE_CODING_BASE_HEIGHT,
  VIBE_CODING_HEADER_HEIGHT,
  playstationCardHeight,
  vibeCodingCardHeight,
} from "@/lib/readme-card-heights";
import { AGENT_LIMITS_STALE_MS } from "@shared/freshness";

const NOW = Date.UTC(2026, 10, 25, 4, 0, 0);
const RESETS_AT_SEC = Math.floor((NOW + 3 * 86_400_000) / 1000);

function claudeRow(overrides: Partial<CodingAgentRow> = {}): CodingAgentRow {
  return {
    id: "claude",
    label: "Claude Code",
    icon: "anthropic",
    row: "featured",
    usage: null,
    activity: [],
    plan: null,
    limits: [],
    limitsError: null,
    limitsAt: NOW - 60_000,
    authRefreshExpiresAt: null,
    accounts: [],
    ...overrides,
  };
}

function compactRow(id: string, overrides: Partial<CodingAgentRow> = {}): CodingAgentRow {
  return {
    id,
    label: id,
    icon: id,
    row: "compact",
    usage: null,
    activity: [],
    plan: null,
    limits: [],
    limitsError: null,
    limitsAt: null,
    authRefreshExpiresAt: null,
    accounts: [],
    ...overrides,
  };
}

test("vibeCodingCardHeight：按实际渲染的 featured 主面板与 compact 行数算高度", () => {
  const compact = [compactRow("antigravity"), compactRow("devin"), compactRow("cursor"), compactRow("codex")];
  const t3Row: CodingAgentRow = {
    ...compactRow("t3code"),
    label: "T3 Code",
    row: "featured",
  };

  assert.equal(
    vibeCodingCardHeight({ rows: compact, history: null, resetCards: null, now: NOW }),
    VIBE_CODING_HEADER_HEIGHT + 4 * COMPACT_AGENT_ROW_PX,
  );
  assert.equal(
    vibeCodingCardHeight({ rows: [t3Row, ...compact], history: null, resetCards: null, now: NOW }),
    VIBE_CODING_BASE_HEIGHT + 4 * COMPACT_AGENT_ROW_PX,
  );
  assert.equal(VIBE_CODING_BASE_HEIGHT, VIBE_CODING_HEADER_HEIGHT + T3_HERO_PANEL_PX);

  const twoAccountsAgy = compactRow("antigravity", {
    accounts: [
      { id: "ultra", label: "Google AI Ultra", plan: { tier: "Google AI Ultra", label: "Google AI Ultra" }, limits: [], limitsError: null },
      { id: "default", label: "Google AI Pro", plan: { tier: "Google AI Pro", label: "Google AI Pro" }, limits: [], limitsError: null },
    ],
  });
  assert.equal(
    vibeCodingCardHeight({ rows: [t3Row, twoAccountsAgy, compactRow("codex"), compactRow("devin", { row: "hidden" })], history: null, resetCards: null, now: NOW }),
    VIBE_CODING_BASE_HEIGHT + COMPACT_MULTI_ACCOUNT_BASE_PX + 2 * COMPACT_MULTI_ACCOUNT_ITEM_PX + COMPACT_AGENT_ROW_PX,
  );
});

test("vibeCodingCardHeight：Claude 限额缺失或过期时无 forecast，即使手上有周重置卡也不加 38px", () => {
  const compact = [compactRow("codex"), compactRow("cursor"), compactRow("antigravity"), compactRow("dsh")];
  const baseWith4Compact = VIBE_CODING_HEADER_HEIGHT + FEATURED_AGENT_PANEL_PX + 4 * COMPACT_AGENT_ROW_PX;

  assert.equal(
    vibeCodingCardHeight({
      rows: [claudeRow({ limits: [], limitsError: "Claude API returned 403" }), ...compact],
      history: null,
      resetCards: { fable: 0, standard: 1 },
      now: NOW,
    }),
    baseWith4Compact,
  );

  const weekly = { key: "claude.weekly", label: "Weekly", group: null, windowMinutes: 10080, usedPercent: 40, resetsAt: RESETS_AT_SEC };
  assert.equal(
    vibeCodingCardHeight({
      rows: [claudeRow({ limits: [weekly], limitsAt: NOW - AGENT_LIMITS_STALE_MS - 1000 }), ...compact],
      history: null,
      resetCards: { fable: 0, standard: 1 },
      now: NOW,
      limitsServedAt: NOW - 60_000,
    }),
    baseWith4Compact,
  );

  assert.equal(
    vibeCodingCardHeight({
      rows: [claudeRow({ limits: [weekly], limitsAt: NOW - 60_000 }), ...compact],
      history: null,
      resetCards: { fable: 0, standard: 1 },
      now: NOW,
    }),
    baseWith4Compact + RESET_CARD_TOGGLE_PX,
  );
});

test("playstationCardHeight：展开多 DLC 分组游戏时补 GroupSlot 高度，单分组或无目录保持基高", () => {
  assert.equal(playstationCardHeight(null), PLAYSTATION_BASE_HEIGHT);
  assert.equal(playstationCardHeight([{ groups: [{ id: "default", name: "Base", iconUrl: null, progress: 50, earned: { bronze: 1, silver: 0, gold: 0, platinum: 0 }, defined: { bronze: 2, silver: 0, gold: 0, platinum: 0 } }] }]), PLAYSTATION_BASE_HEIGHT);
  assert.equal(
    playstationCardHeight([
      {
        groups: [
          { id: "default", name: "Base", iconUrl: null, progress: 80, earned: { bronze: 1, silver: 0, gold: 0, platinum: 0 }, defined: { bronze: 2, silver: 0, gold: 0, platinum: 0 } },
          { id: "002", name: "Burning Shores", iconUrl: null, progress: 100, earned: { bronze: 1, silver: 0, gold: 1, platinum: 0 }, defined: { bronze: 1, silver: 0, gold: 1, platinum: 0 } },
        ],
      },
    ]),
    PLAYSTATION_BASE_HEIGHT + TROPHY_GROUPS_STRIP_PX,
  );
});
