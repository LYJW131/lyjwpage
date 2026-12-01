const KNOWN_AGENTS = ["claude", "codex", "cursor", "antigravity", "devin"] as const;
export type AgentId = (typeof KNOWN_AGENTS)[number];

export type AntigravityAccountConfig = {
  id: string;
  planLabel: string;
};

const ACCOUNT_ID_PATTERN = /^[a-z0-9][a-z0-9_-]*$/i;

export function parseAntigravityAccounts(raw: string | undefined): AntigravityAccountConfig[] {
  const trimmed = raw?.trim();
  if (!trimmed) return [];
  const accounts: AntigravityAccountConfig[] = [];
  const seen = new Set<string>();
  for (const part of trimmed.split(",")) {
    const entry = part.trim();
    if (!entry) continue;
    const colon = entry.indexOf(":");
    const id = (colon === -1 ? entry : entry.slice(0, colon)).trim().toLowerCase();
    const planLabel = colon === -1 ? "" : entry.slice(colon + 1).trim();
    if (!ACCOUNT_ID_PATTERN.test(id)) {
      throw new Error(`ANTIGRAVITY_ACCOUNTS 里有非法槽位名：${id}`);
    }
    if (seen.has(id)) {
      throw new Error(`ANTIGRAVITY_ACCOUNTS 里槽位名重复：${id}`);
    }
    seen.add(id);
    accounts.push({ id, planLabel });
  }
  return accounts;
}

function ms(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} 必须是正数`);
  return value;
}

function trimSlash(url: string) {
  return url.replace(/\/+$/, "");
}

function flag(name: string): boolean {
  const raw = process.env[name]?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

function agentIds(): AgentId[] {
  const raw = process.env.AGENT_IDS?.trim() || "codex,cursor,antigravity,devin";
  const ids: AgentId[] = [];
  for (const part of raw.split(",")) {
    const id = part.trim().toLowerCase();
    if (!id) continue;
    if (!(KNOWN_AGENTS as readonly string[]).includes(id)) {
      throw new Error(`AGENT_IDS 里有不认识的 id：${id}`);
    }
    if (!ids.includes(id as AgentId)) ids.push(id as AgentId);
  }
  if (ids.length === 0) throw new Error("AGENT_IDS 不能是空的");
  return ids;
}

const dryRun = flag("DRY_RUN");
const siteUrl = process.env.SITE_URL?.trim() ?? "";

export const config = {
  dryRun,

  reporterCommit: process.env.REPORTER_COMMIT?.trim() || null,
  pushLedgerPath: process.env.PUSH_LEDGER_PATH === undefined ? "/data/pushes.json" : process.env.PUSH_LEDGER_PATH.trim(),

  site: {
    ingestUrl: process.env.SITE_INGEST_URL?.trim() ?? "",
    accessClientId: process.env.ACCESS_CLIENT_ID?.trim() ?? "",
    accessClientSecret: process.env.ACCESS_CLIENT_SECRET?.trim() ?? "",
  },

  cadence: {
    activeIntervalMs: ms("ACTIVE_INTERVAL_MS", 300_000),
    idleIntervalMs: ms("IDLE_INTERVAL_MS", 3_600_000),
    activityUrl: siteUrl ? `${trimSlash(siteUrl)}/api/status/coding/now` : "",
    activityTimeoutMs: ms("ACTIVITY_TIMEOUT_MS", 2_500),
  },
  pushTimeoutMs: ms("PUSH_TIMEOUT_MS", 30_000),

  cursorNow: {
    fastIntervalMs: ms("CURSOR_NOW_FAST_INTERVAL_MS", 60_000),
    maxIntervalMs: ms("CURSOR_NOW_MAX_INTERVAL_MS", 240_000),
  },

  claudeOAuth: {
    tokenUrl: process.env.CLAUDE_OAUTH_TOKEN_URL?.trim() ?? "",
    clientId: process.env.CLAUDE_OAUTH_CLIENT_ID?.trim() ?? "",
  },

  claudeBin: process.env.CLAUDE_BIN?.trim() || "claude",

  agentIds: agentIds(),

  cursorAuthToken: process.env.CURSOR_AUTH_TOKEN?.trim() ?? "",

  antigravityPlanLabel: process.env.ANTIGRAVITY_PLAN_LABEL?.trim() ?? "",

  antigravityAccounts: parseAntigravityAccounts(process.env.ANTIGRAVITY_ACCOUNTS),

  antigravityQuotaUrl:
    process.env.ANTIGRAVITY_QUOTA_URL?.trim() ||
    "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",

  antigravityCliVersion: process.env.ANTIGRAVITY_CLI_VERSION?.trim() || "1.4.5",

  antigravityOAuth: {
    clientId: process.env.ANTIGRAVITY_OAUTH_CLIENT_ID?.trim() ?? "",
    clientSecret: process.env.ANTIGRAVITY_OAUTH_CLIENT_SECRET?.trim() ?? "",
  },

  agyBin: process.env.AGY_BIN?.trim() || "agy",

  devinBin: process.env.DEVIN_BIN?.trim() || "devin",

  home: process.env.HOME?.trim() || "/data",

  limitsFixture: process.env.LIMITS_FIXTURE?.trim() ?? "",
} as const;
