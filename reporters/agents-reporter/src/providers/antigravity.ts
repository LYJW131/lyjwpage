import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { config, type AntigravityAccountConfig } from "../config.js";
import type { AgentAccountLimits, AgentLimit, AgentRow } from "../site.js";
import { object, rowFromWindows, text, unixSeconds } from "../windows.js";

const CLI_TIMEOUT_MS = 60_000;
const CLI_MAX_BUFFER = 1024 * 1024;
const EXPIRED_MESSAGE = "Antigravity session expired — run `agy` to re-authenticate";
const AUTH_ERROR_RE = /please sign in|not signed in|invalid_grant|unauthorized|unauthenticated|401/i;
const NAMED_SLOTS = ["primary", "secondary", "tertiary", "quaternary"] as const;

export type AgyUsageRunner = (home: string) => Promise<string>;

const execFileAsync = promisify(execFile);

function asRecord(value: unknown): Record<string, unknown> | null {
  return object(value);
}

function groupShortName(name: string): string {
  const trimmed = name.trim();
  if (/^gemini( models?)?$/i.test(trimmed)) return "Gemini";
  if (/claude/i.test(trimmed) && /gpt/i.test(trimmed)) return "Claude & GPT";
  return trimmed.replace(/\s+models?$/i, "");
}

function windowSeconds(window: string | null): number | null {
  if (window === "weekly") return 604_800;
  if (window === "5h") return 18_000;
  return null;
}

function windowLabel(window: string | null): string {
  if (window === "weekly") return "Weekly";
  if (window === "5h") return "5h";
  return window ?? "";
}

// agy usage --json 对未开启的窗口返回 1970-01-01T00:00:00Z（epoch 0），按无重置时刻处理。
function resetUnixSeconds(value: unknown): number | null {
  const seconds = unixSeconds(value);
  return seconds != null && seconds > 0 ? seconds : null;
}

function extractUsageData(body: unknown): Record<string, unknown> | null {
  const rec = asRecord(body);
  if (!rec) return null;
  const command = asRecord(rec.command);
  if (command) {
    const data = asRecord(command.data);
    if (data) return data;
  }
  if (Array.isArray(rec.groups)) return rec;
  return null;
}

export function normalizeAntigravityQuota(body: unknown): AgentLimit[] {
  const data = extractUsageData(body);
  const groups = Array.isArray(data?.groups) ? data.groups : [];
  const limits: AgentLimit[] = [];
  for (const group of groups) {
    const groupRec = asRecord(group);
    if (!groupRec) continue;
    const short = groupShortName(text(groupRec.name) ?? "");
    const buckets = Array.isArray(groupRec.buckets) ? groupRec.buckets : [];
    for (const bucket of buckets) {
      const bucketRec = asRecord(bucket);
      if (!bucketRec) continue;
      // Go / proto3 JSON 可能省略零值：额度用尽的桶缺省 remaining_fraction 按 0 剩余算。
      const rawRemaining = bucketRec.remaining_fraction;
      const remaining = rawRemaining === undefined ? 0 : Number(rawRemaining);
      if (!Number.isFinite(remaining)) continue;
      const clamped = Math.min(1, Math.max(0, remaining));
      const window = text(bucketRec.window);
      const seconds = windowSeconds(window);
      const n = limits.length;
      limits.push({
        key: `antigravity.${NAMED_SLOTS[n] ?? n + 1}`,
        label: `${short} ${windowLabel(window)}`.trim(),
        group: null,
        windowMinutes: seconds != null ? seconds / 60 : null,
        usedPercent: (1 - clamped) * 100,
        resetsAt: resetUnixSeconds(bucketRec.reset_time),
      });
    }
  }
  return limits;
}

export function unreadGroups(body: unknown): string[] {
  const groups = extractUsageData(body)?.groups;
  if (!Array.isArray(groups)) return [];
  const unread: string[] = [];
  for (const group of groups) {
    const rec = asRecord(group);
    const name = text(rec?.name) ?? "?";
    const buckets = Array.isArray(rec?.buckets) ? rec.buckets : [];
    const first = asRecord(buckets[0]);
    if (first && Number.isFinite(Number(first.remaining_fraction ?? 0))) continue;
    unread.push(`${name} [${Object.keys(rec ?? {}).join(",")}] ${Object.keys(first ?? {}).join(",")}`);
  }
  return unread;
}

// agy usage --json 不包含订阅套餐名，沿用显式配置的套餐标签。
export function rowFromAntigravityQuota(body: unknown, planLabel = config.antigravityPlanLabel): AgentRow {
  const rec = asRecord(body);
  const status = text(rec?.status);
  if (status && status !== "SUCCESS") {
    const plan = planLabel ? { tier: planLabel, label: planLabel } : null;
    const detail = text(rec?.response) ?? text(rec?.error);
    return {
      id: "antigravity",
      plan,
      limits: [],
      limitsError: detail ? `Antigravity CLI ${status}: ${detail}` : `Antigravity CLI returned ${status}`,
    };
  }
  const limits = normalizeAntigravityQuota(body);
  const row = rowFromWindows("antigravity", planLabel ? { plan_label: planLabel } : {}, limits);
  const unread = unreadGroups(body);
  if (row.limitsError == null && unread.length > 0) row.limitsError = `Antigravity 有分组没读出窗口：${unread.join("; ")}`;
  return row;
}

export function accountFromAntigravityQuota(
  id: string,
  body: unknown,
  planLabel = "",
): AgentAccountLimits {
  const row = rowFromAntigravityQuota(body, planLabel);
  return {
    id,
    label: row.plan?.label ?? id,
    plan: row.plan,
    limits: row.limits,
    limitsError: row.limitsError,
  };
}

export function rowFromAntigravityAccounts(accounts: AgentAccountLimits[]): AgentRow {
  const healthy = accounts.find((account) => account.limits.length > 0 && account.limitsError == null);
  const primary = healthy ?? accounts.find((account) => account.limits.length > 0) ?? accounts[0];
  const allErrors = accounts.every((account) => account.limits.length === 0 && account.limitsError != null)
    ? accounts.map((account) => `${account.label}: ${account.limitsError}`).join("; ")
    : null;
  return {
    id: "antigravity",
    plan: primary?.plan ?? null,
    limits: primary?.limits ?? [],
    limitsError: allErrors,
    accounts,
  };
}

export function rowFromAntigravityFixture(body: unknown): AgentRow {
  const rec = asRecord(body);
  if (Array.isArray(rec?.accounts)) {
    const accounts: AgentAccountLimits[] = [];
    for (const entry of rec.accounts) {
      const item = asRecord(entry);
      const id = text(item?.id);
      if (!item || !id) continue;
      const planLabel = text(item.planLabel) ?? "";
      const plan = planLabel ? { tier: planLabel, label: planLabel } : null;
      const err = text(item.limitsError);
      if (err) {
        accounts.push({ id, label: plan?.label ?? id, plan, limits: [], limitsError: err });
      } else {
        accounts.push(accountFromAntigravityQuota(id, item.body, planLabel));
      }
    }
    if (accounts.length > 0) return rowFromAntigravityAccounts(accounts);
  }
  return rowFromAntigravityQuota(body);
}

export function antigravityHome(slot: string, baseHome = config.home): string {
  return slot === "default" ? baseHome : path.join(baseHome, "antigravity", slot);
}

function tokenPath(home = config.home): string {
  return path.join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token");
}

async function hasTokenFile(home: string): Promise<boolean> {
  try {
    await access(tokenPath(home));
    return true;
  } catch {
    return false;
  }
}

async function runAgyUsage(home: string): Promise<string> {
  // agy 会为 cwd 挂载文件监视器，指定临时目录避免扫描容器工作目录与 node_modules。
  const { stdout, stderr } = await execFileAsync(config.agyBin, ["usage", "--json"], {
    cwd: os.tmpdir(),
    env: { ...process.env, HOME: home },
    timeout: CLI_TIMEOUT_MS,
    maxBuffer: CLI_MAX_BUFFER,
  });
  if (!stdout.trim() && stderr.trim()) {
    throw Object.assign(new Error("agy usage returned empty stdout"), { stderr, stdout });
  }
  return stdout;
}

function formatCliError(error: unknown): string {
  const rec = asRecord(error);
  if (rec?.killed === true) {
    return `agy usage timed out after ${Math.round(CLI_TIMEOUT_MS / 1000)}s`;
  }
  const stderr = text(rec?.stderr);
  const stdout = text(rec?.stdout);
  const combined = [stderr, stdout].filter(Boolean).join("\n");
  if (AUTH_ERROR_RE.test(combined)) {
    return EXPIRED_MESSAGE;
  }
  const detail = (stderr ?? stdout)?.split(/\r?\n/)[0]?.trim();
  if (detail) return detail;
  return error instanceof Error ? error.message : String(error);
}

async function fetchSingleAntigravity(
  home: string,
  planLabel: string,
  runner: AgyUsageRunner,
): Promise<AgentRow | null> {
  if (!(await hasTokenFile(home))) return null;
  const plan = planLabel ? { tier: planLabel, label: planLabel } : null;
  try {
    const raw = await runner(home);
    const trimmed = raw.trim();
    if (!trimmed) {
      return { id: "antigravity", plan, limits: [], limitsError: "agy usage returned empty output" };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      if (AUTH_ERROR_RE.test(trimmed)) {
        return { id: "antigravity", plan, limits: [], limitsError: EXPIRED_MESSAGE };
      }
      return { id: "antigravity", plan, limits: [], limitsError: "agy usage returned invalid JSON" };
    }
    return rowFromAntigravityQuota(parsed, planLabel);
  } catch (error) {
    return { id: "antigravity", plan, limits: [], limitsError: formatCliError(error) };
  }
}

export async function fetchAntigravity(
  accounts: readonly AntigravityAccountConfig[] = config.antigravityAccounts,
  baseHome = config.home,
  runner: AgyUsageRunner = runAgyUsage,
): Promise<AgentRow | null> {
  if (accounts.length === 0) {
    return fetchSingleAntigravity(baseHome, config.antigravityPlanLabel, runner);
  }
  // 单次 agy 会拉起完整 language server，串行避免在低配机器上并发争抢 CPU 与内存。
  const results: Array<{ account: AntigravityAccountConfig; planLabel: string; row: AgentRow | null }> = [];
  for (const account of accounts) {
    const home = antigravityHome(account.id, baseHome);
    const planLabel = account.planLabel || (accounts.length === 1 ? config.antigravityPlanLabel : "");
    const row = await fetchSingleAntigravity(home, planLabel, runner);
    results.push({ account, planLabel, row });
  }
  if (results.length === 1 && results[0]!.account.id === "default") {
    const only = results[0]!;
    if (only.row) return only.row;
    const plan = only.planLabel ? { tier: only.planLabel, label: only.planLabel } : null;
    return { id: "antigravity", plan, limits: [], limitsError: "Antigravity account not signed in" };
  }
  const resolved: AgentAccountLimits[] = results.map(({ account, planLabel, row }) => {
    const fallbackPlan = planLabel ? { tier: planLabel, label: planLabel } : null;
    if (!row) {
      return {
        id: account.id,
        label: fallbackPlan?.label ?? account.id,
        plan: fallbackPlan,
        limits: [],
        limitsError: "Antigravity account not signed in",
      };
    }
    return {
      id: account.id,
      label: row.plan?.label ?? fallbackPlan?.label ?? account.id,
      plan: row.plan ?? fallbackPlan,
      limits: row.limits,
      limitsError: row.limitsError,
    };
  });
  return rowFromAntigravityAccounts(resolved);
}
