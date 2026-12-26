
import { object, text } from "./json.ts";
import type { VibeCodingLimit, VibeCodingPlan } from "./types.ts";

export type AgentAccountLimits = {
  id: string;
  label: string;
  plan: VibeCodingPlan | null;
  limits: VibeCodingLimit[];
  limitsError: string | null;
};

export type ParsedAgentLimitsRow = {
  id: string;
  plan: VibeCodingPlan | null;
  limits: VibeCodingLimit[];
  limitsError: string | null;
  // epoch 毫秒：过了这一刻这家的登录续期失效，要重新登录。只有带登录期限的来源报（目前是 Claude）。
  authRefreshExpiresAt: number | null;
  // 同一厂商下挂多个脱敏账号时按配置顺序列出；单号可省略，保证向后兼容。
  accounts?: AgentAccountLimits[];
};

export type ParsedAgentLimits = {
  agents: ParsedAgentLimitsRow[];
  collectedAt: string;
};

function positiveOrNull(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function normalizePlan(value: unknown): VibeCodingPlan | null {
  const row = object(value);
  if (!row) return null;
  const tier = text(row.tier);
  if (!tier) return null;
  return { tier, label: text(row.label) ?? tier };
}

function normalizeLimits(value: unknown): VibeCodingLimit[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry): VibeCodingLimit[] => {
    const row = object(entry);
    if (!row) return [];
    const key = text(row.key);
    if (!key) return [];
    if (typeof row.usedPercent !== "number" || !Number.isFinite(row.usedPercent)) return [];
    return [{
      key,
      label: text(row.label),
      group: text(row.group),
      windowMinutes: positiveOrNull(row.windowMinutes),
      usedPercent: Math.min(100, Math.max(0, row.usedPercent)),
      resetsAt: positiveOrNull(row.resetsAt),
    }];
  });
}

function normalizeAccounts(value: unknown): AgentAccountLimits[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const seen = new Set<string>();
  const accounts: AgentAccountLimits[] = [];
  for (const entry of value) {
    const row = object(entry);
    const id = row ? text(row.id) : null;
    if (!row || !id || seen.has(id)) continue;
    seen.add(id);
    const plan = normalizePlan(row.plan);
    accounts.push({
      id,
      label: text(row.label) ?? plan?.label ?? id,
      plan,
      limits: normalizeLimits(row.limits),
      limitsError: text(row.limitsError),
    });
  }
  return accounts.length > 0 ? accounts : undefined;
}

export function normalizeAgentLimits(input: unknown): ParsedAgentLimits | null {
  const root = object(input);
  if (!root || !Array.isArray(root.agents)) return null;

  const seen = new Set<string>();
  const agents: ParsedAgentLimitsRow[] = [];
  for (const value of root.agents) {
    const row = object(value);
    const id = row ? text(row.id) : null;
    if (!row || !id || seen.has(id)) return null;
    seen.add(id);
    const accounts = normalizeAccounts(row.accounts);
    agents.push({
      id,
      plan: normalizePlan(row.plan),
      limits: normalizeLimits(row.limits),
      limitsError: text(row.limitsError),
      authRefreshExpiresAt: positiveOrNull(row.authRefreshExpiresAt),
      ...(accounts && { accounts }),
    });
  }
  if (agents.length === 0) return null;

  return {
    agents,
    collectedAt:
      typeof root.collectedAt === "string" && Number.isFinite(Date.parse(root.collectedAt))
        ? root.collectedAt
        : new Date().toISOString(),
  };
}
