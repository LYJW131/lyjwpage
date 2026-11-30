
import { CODING_USAGE_SOURCES } from "@shared/coding-usage-sources";

import type {
  CodingNowPayload,
  CodingUsageAgentView,
  CodingUsagePayload,
  CodingUsageSource,
} from "@shared/types.ts";
import { agentLimitsOf, type AgentLimitFields, type AgentLimitsPayload } from "@shared/vibecoding-limits.ts";

export type CodingAgentRowKind = "featured" | "compact" | "hidden";

export type CodingAgentBrand = {
  label: string;
  icon: string;
  row: CodingAgentRowKind;
};

export const CODING_AGENTS = {
  t3code: { label: "T3 Code", icon: "t3code", row: "featured" },
  antigravity: { label: "Antigravity", icon: "antigravity", row: "compact" },
  devin: { label: "Devin CLI", icon: "devin", row: "compact" },
  cursor: { label: "X Subscription", icon: "x", row: "compact" },
  codex: { label: "Codex", icon: "openai", row: "compact" },
  claude: { label: "Claude Code", icon: "anthropic", row: "hidden" },
  grok: { label: "Grok Build", icon: "grok", row: "hidden" },
  opencode: { label: "OpenCode", icon: "opencode", row: "hidden" },
  pi: { label: "Pi", icon: "pi", row: "hidden" },
} as const satisfies Record<string, CodingAgentBrand>;

const REGISTERED = Object.keys(CODING_AGENTS);

export function codingAgentBrand(id: string): CodingAgentBrand {
  return Object.hasOwn(CODING_AGENTS, id) ? CODING_AGENTS[id as keyof typeof CODING_AGENTS] : { label: id, icon: id, row: "compact" };
}

const CODING_SOURCE_LABELS: Record<CodingUsageSource, string> = {
  mac: "Mac",
  omarchy: "Omarchy",
  agents: "Account",
  "agents-otlp": "Cloud",
  "mac-otlp": "Mac",
  "omarchy-otlp": "Omarchy",
};

const ON_MAC: ReadonlySet<CodingUsageSource> = new Set(["mac", "mac-otlp"]);
const ON_OMARCHY: ReadonlySet<CodingUsageSource> = new Set(["omarchy", "omarchy-otlp"]);

export function codingSourceOnMac(source: CodingUsageSource): boolean {
  return ON_MAC.has(source);
}

export function codingSourceOnOmarchy(source: CodingUsageSource): boolean {
  return ON_OMARCHY.has(source);
}

export function codingSourceLabel(source: CodingUsageSource): string {
  return CODING_SOURCE_LABELS[source] ?? source;
}

export type CodingActivityEntry = CodingNowPayload["agents"][number]["activity"][number];

export type CodingAgentRow = CodingAgentBrand &
  AgentLimitFields & {
    id: string;
    usage: CodingUsageAgentView | null;
    activity: CodingActivityEntry[];
  };

export function codingAgentRows(
  usage: Pick<CodingUsagePayload, "agents"> | null,
  now: Pick<CodingNowPayload, "agents"> | null,
  limits: AgentLimitsPayload | null,
): CodingAgentRow[] {
  const usageById = new Map((usage?.agents ?? []).map((agent) => [agent.id, agent]));
  const activityById = new Map((now?.agents ?? []).map((agent) => [agent.id, agent.activity]));
  const ids = new Set([...usageById.keys(), ...activityById.keys(), ...Object.keys(limits?.agents ?? {})]);
  const rank = (id: string) => {
    const index = REGISTERED.indexOf(id);
    return index === -1 ? REGISTERED.length : index;
  };
  return [...ids]
    .sort((left, right) => rank(left) - rank(right) || left.localeCompare(right))
    .map((id) => ({
      id,
      ...codingAgentBrand(id),
      ...agentLimitsOf(limits, id),
      usage: usageById.get(id) ?? null,
      activity: [...(activityById.get(id) ?? [])].sort((left, right) => right.lastActivityAt - left.lastActivityAt),
    }));
}

export type CodingActivitySlots = { mac: CodingActivityEntry | null; omarchy: CodingActivityEntry | null; remote: CodingActivityEntry | null };

export function codingActivitySlots(activity: readonly CodingActivityEntry[], macDeclaredOffline: boolean): CodingActivitySlots {
  return {
    mac: macDeclaredOffline ? null : (activity.find((entry) => codingSourceOnMac(entry.source)) ?? null),
    omarchy: activity.find((entry) => codingSourceOnOmarchy(entry.source)) ?? null,
    remote: activity.find((entry) => !codingSourceOnMac(entry.source) && !codingSourceOnOmarchy(entry.source)) ?? null,
  };
}

export function codingDisplayModel(row: Pick<CodingAgentRow, "activity" | "usage">, live: CodingActivityEntry | null, active: boolean): string | null {
  return (active ? live?.model : null) ?? row.activity.find((entry) => entry.model)?.model ?? row.usage?.latestModel ?? null;
}

export type CodingSourceNote = { source: CodingUsageSource; label: string; state: CodingUsageAgentView["status"][number]["state"]; error: string | null; warning: string | null };

export function codingSourceHealth(usage: CodingUsageAgentView | null): { failing: CodingSourceNote[]; notes: CodingSourceNote[] } {
  if (!usage) return { failing: [], notes: [] };
  const notes = usage.status.map((status) => ({
    source: status.source,
    label: codingSourceLabel(status.source),
    state: status.state,
    error: status.error,
    warning: status.warning,
  }));
  return { failing: notes.filter((note) => note.state === "error"), notes };
}

export function describeCodingSources(notes: readonly CodingSourceNote[]): string {
  const account = notes.find((note) => note.state !== "conflict" && CODING_USAGE_SOURCES[note.source]?.scope === "account");
  return notes
    .map((note) => {
      switch (note.state) {
        case "ok":
          return `${note.label}: counted${note.warning ? ` (${note.warning})` : ""}`;
        case "error":
          return `${note.label}: failed to update${note.error ? ` — ${note.error}` : ""}`;
        case "superseded":
          return `${note.label}: covered by ${account?.label ?? "account history"}`;
        case "conflict":
          return `${note.label}: ignored (duplicate account source)`;
      }
    })
    .join("\n");
}
