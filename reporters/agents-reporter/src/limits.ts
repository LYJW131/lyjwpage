import { readFile } from "node:fs/promises";

import { refreshClaudeOauth } from "./claude-oauth.js";
import { config, type AgentId } from "./config.js";
import { failure, info, recovered } from "./log.js";
import { fetchAntigravity, rowFromAntigravityFixture } from "./providers/antigravity.js";
import {
  fetchClaude,
  isClaudeAuthExpired,
  rowFromClaudeUsage,
  CLAUDE_AUTH_EXPIRED_MESSAGE,
} from "./providers/claude.js";
import { fetchCodex, rowFromCodexUsage } from "./providers/codex.js";
import { fetchCursor, rowFromCursorResponses } from "./providers/cursor.js";
import { fetchDevin, rowFromDevinStatus } from "./providers/devin.js";
import type { AgentRow } from "./site.js";
import { object } from "./windows.js";

export { agentPlanLabel, claudeWindows, codexWindows, genericWindows } from "./windows.js";

async function loadFixture(file: string): Promise<Record<string, unknown>> {
  const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
  const rec = object(parsed);
  if (!rec) throw new Error("LIMITS_FIXTURE 不是对象");
  return rec;
}

function errorRow(id: string, error: unknown): AgentRow {
  const message = error instanceof Error ? error.message : String(error);
  return { id, plan: null, limits: [], limitsError: message };
}

function rowFromFixture(id: AgentId, body: unknown): AgentRow | null {
  if (body == null) return null;
  switch (id) {
    case "claude":
      return rowFromClaudeUsage(body);
    case "codex":
      return rowFromCodexUsage(body);
    case "antigravity":
      return rowFromAntigravityFixture(body);
    case "cursor":
      return rowFromCursorResponses(body);
    case "devin":
      return rowFromDevinStatus(body);
  }
}

async function collectClaudeLive(): Promise<AgentRow | null> {
  try {
    return await fetchClaude();
  } catch (error) {
    if (isClaudeAuthExpired(error)) {
      info("Claude 401，刷新 OAuth 后再取一次");
      try {
        await refreshClaudeOauth();
        return await fetchClaude();
      } catch (retryError) {
        const message =
          retryError instanceof Error ? retryError.message : CLAUDE_AUTH_EXPIRED_MESSAGE;
        return { id: "claude", plan: null, limits: [], limitsError: message };
      }
    }
    return errorRow("claude", error);
  }
}

async function collectLive(id: AgentId): Promise<AgentRow | null> {
  switch (id) {
    case "claude":
      return collectClaudeLive();
    case "codex":
      return fetchCodex();
    case "antigravity":
      return fetchAntigravity();
    case "cursor":
      return fetchCursor();
    case "devin":
      return fetchDevin();
  }
}

export async function collectAgents(ids: readonly AgentId[] = config.agentIds): Promise<AgentRow[]> {
  const fixture = config.limitsFixture ? await loadFixture(config.limitsFixture) : null;
  const settled = await Promise.allSettled(
    ids.map(async (id) => {
      if (fixture) return rowFromFixture(id, fixture[id]);
      return collectLive(id);
    }),
  );
  const agents: AgentRow[] = [];
  for (const [index, result] of settled.entries()) {
    const id = ids[index] ?? "unknown";
    const row = result.status === "fulfilled" ? result.value : errorRow(id, result.reason);
    if (!row) continue;
    if (row.limitsError) failure(`limits:${id}`, new Error(row.limitsError));
    else recovered(`limits:${id}`);
    for (const account of row.accounts ?? []) {
      if (account.limitsError) failure(`limits:${id}:${account.id}`, new Error(account.limitsError));
      else recovered(`limits:${id}:${account.id}`);
    }
    agents.push(row);
  }
  return agents;
}
