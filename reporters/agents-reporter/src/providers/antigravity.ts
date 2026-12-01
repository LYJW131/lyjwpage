import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

import { config, type AntigravityAccountConfig } from "../config.js";
import { info } from "../log.js";
import { scanOAuthClientCandidates, type OAuthClient } from "./antigravity-oauth-client.js";
import type { AgentAccountLimits, AgentLimit, AgentRow } from "../site.js";
import { object, rowFromWindows, text, unixSeconds } from "../windows.js";

const QUOTA_URL = config.antigravityQuotaUrl;
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SKEW_MS = 5 * 60_000;
const EXPIRED_MESSAGE =
  "Antigravity token expired — run `agy` once or set ANTIGRAVITY_OAUTH_CLIENT_ID/SECRET";

const NAMED_SLOTS = ["primary", "secondary", "tertiary", "quaternary"] as const;

function asRecord(value: unknown): Record<string, unknown> | null {
  return object(value);
}

function groupShortName(displayName: string): string {
  const trimmed = displayName.trim();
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

export function normalizeAntigravityQuota(body: unknown): AgentLimit[] {
  const rec = asRecord(body);
  const groups = Array.isArray(rec?.groups) ? rec.groups : [];
  const limits: AgentLimit[] = [];
  for (const group of groups) {
    const groupRec = asRecord(group);
    if (!groupRec) continue;
    const short = groupShortName(text(groupRec.displayName) ?? "");
    const buckets = Array.isArray(groupRec.buckets) ? groupRec.buckets : [];
    for (const bucket of buckets) {
      const bucketRec = asRecord(bucket);
      if (!bucketRec) continue;
      // proto3 JSON 省略默认值 0：额度用尽的桶没有 remainingFraction。
      const remaining = bucketRec.remainingFraction === undefined ? 0 : Number(bucketRec.remainingFraction);
      if (!Number.isFinite(remaining)) continue;
      const window = text(bucketRec.window);
      const seconds = windowSeconds(window);
      const n = limits.length;
      limits.push({
        key: `antigravity.${NAMED_SLOTS[n] ?? n + 1}`,
        label: `${short} ${windowLabel(window)}`.trim(),
        group: null,
        windowMinutes: seconds != null ? seconds / 60 : null,
        usedPercent: (1 - remaining) * 100,
        resetsAt: unixSeconds(bucketRec.resetTime),
      });
    }
  }
  return limits;
}

export function unreadGroups(body: unknown): string[] {
  const groups = asRecord(body)?.groups;
  if (!Array.isArray(groups)) return [];
  const unread: string[] = [];
  for (const group of groups) {
    const rec = asRecord(group);
    const name = text(rec?.displayName) ?? "?";
    const buckets = Array.isArray(rec?.buckets) ? rec.buckets : [];
    const first = asRecord(buckets[0]);
    if (first && Number.isFinite(Number(first.remainingFraction ?? 0))) continue;
    unread.push(`${name} [${Object.keys(rec ?? {}).join(",")}] ${Object.keys(first ?? {}).join(",")}`);
  }
  return unread;
}

// loadCodeAssist 的档位不是付费订阅；不能拿它替代显式配置的套餐标签。
export function rowFromAntigravityQuota(body: unknown, planLabel = config.antigravityPlanLabel): AgentRow {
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

type TokenFile = {
  token?: {
    access_token?: unknown;
    refresh_token?: unknown;
    expiry?: unknown;
    [key: string]: unknown;
  };
  [key: string]: unknown;
};

function tokenPath(home = config.home): string {
  return path.join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token");
}

function expiryMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? value * 1000 : value;
  }
  if (typeof value === "string" && value.trim()) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function accessExpired(expiry: unknown, now = Date.now()): boolean {
  const ms = expiryMs(expiry);
  if (ms == null) return false;
  return now + SKEW_MS >= ms;
}

let candidates: Promise<OAuthClient[]> | null = null;
let working: OAuthClient | null = null;

function oauthClientCandidates(): Promise<OAuthClient[]> {
  const { clientId, clientSecret } = config.antigravityOAuth;
  if (clientId && clientSecret) return Promise.resolve([{ clientId, clientSecret }]);
  candidates ??= scanOAuthClientCandidates(config.agyBin);
  return candidates;
}

async function refreshConfigured(): Promise<boolean> {
  return (await oauthClientCandidates()).length > 0;
}

async function requestRefresh(
  refreshToken: string,
  client: OAuthClient,
): Promise<{ status: number; json: Record<string, unknown> | null }> {
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: client.clientId,
    client_secret: client.clientSecret,
  });
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
    signal: AbortSignal.timeout(20_000),
  });
  const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  return { status: res.status, json };
}

async function readTokenFile(home = config.home): Promise<TokenFile | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(tokenPath(home), "utf8"));
    return asRecord(parsed) as TokenFile | null;
  } catch {
    return null;
  }
}

async function writeTokenFileAtomic(file: TokenFile, home = config.home): Promise<void> {
  const dest = tokenPath(home);
  await mkdir(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(file, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, dest);
}

async function refreshAntigravityToken(file: TokenFile, home = config.home): Promise<string> {
  const refreshToken = text(file.token?.refresh_token);
  if (!refreshToken) throw new Error("Antigravity 凭据里没有 refresh_token");

  const order = working ? [working] : await oauthClientCandidates();
  if (order.length === 0) throw new Error("没有可用的 Antigravity OAuth 客户端（环境变量没配，agy 二进制也扫不出）");
  let accessToken: string | null = null;
  let json: Record<string, unknown> | null = null;
  let lastStatus = 0;
  for (const client of order) {
    const result = await requestRefresh(refreshToken, client);
    lastStatus = result.status;
    accessToken = text(result.json?.access_token);
    if (result.status === 200 && accessToken) {
      working = client;
      json = result.json;
      break;
    }
    if (text(result.json?.error) === "invalid_grant") break;
  }
  if (!accessToken) {
    throw new Error(`Antigravity OAuth 刷新失败：HTTP ${lastStatus}`);
  }
  const token = { ...(file.token ?? {}), access_token: accessToken };
  const expiresIn = Number(json?.expires_in);
  if (Number.isFinite(expiresIn) && expiresIn > 0) {
    token.expiry = new Date(Date.now() + expiresIn * 1000).toISOString();
  }
  const rotated = text(json?.refresh_token);
  if (rotated) token.refresh_token = rotated;
  await writeTokenFileAtomic({ ...file, token }, home);
  info("Antigravity OAuth 已刷新并写回");
  return accessToken;
}

// 服务端按 UA 里的 agy 版本决定放出几组（旧版本只回 Claude & GPT 一组）。
async function retrieveQuota(accessToken: string): Promise<{ status: number; body: unknown }> {
  const res = await fetch(QUOTA_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      "User-Agent": `antigravity/cli/${config.antigravityCliVersion}`,
    },
    body: JSON.stringify({ project: "aicode-consumers" }),
    signal: AbortSignal.timeout(20_000),
  });
  const body = await res.json().catch(() => null);
  return { status: res.status, body };
}

async function fetchSingleAntigravity(home: string, planLabel: string): Promise<AgentRow | null> {
  const file = await readTokenFile(home);
  if (!file?.token) return null;
  const plan = planLabel ? { tier: planLabel, label: planLabel } : null;
  let accessToken = text(file.token.access_token);
  const expired = accessExpired(file.token.expiry);

  const canRefresh = await refreshConfigured();
  if (expired && !canRefresh) {
    return { id: "antigravity", plan, limits: [], limitsError: EXPIRED_MESSAGE };
  }

  try {
    if (expired && canRefresh) {
      accessToken = await refreshAntigravityToken(file, home);
    }
    if (!accessToken) {
      return { id: "antigravity", plan, limits: [], limitsError: EXPIRED_MESSAGE };
    }

    let result = await retrieveQuota(accessToken);
    if (result.status === 401 && canRefresh) {
      const latest = (await readTokenFile(home)) ?? file;
      accessToken = await refreshAntigravityToken(latest, home);
      result = await retrieveQuota(accessToken);
    }
    if (result.status === 401 || result.status === 403) {
      return { id: "antigravity", plan, limits: [], limitsError: EXPIRED_MESSAGE };
    }
    if (result.status !== 200) {
      return {
        id: "antigravity",
        plan,
        limits: [],
        limitsError: `Antigravity quota HTTP ${result.status}`,
      };
    }
    return rowFromAntigravityQuota(result.body, planLabel);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { id: "antigravity", plan, limits: [], limitsError: message };
  }
}

export async function fetchAntigravity(
  accounts: readonly AntigravityAccountConfig[] = config.antigravityAccounts,
  baseHome = config.home,
): Promise<AgentRow | null> {
  if (accounts.length === 0) {
    return fetchSingleAntigravity(baseHome, config.antigravityPlanLabel);
  }
  const results = await Promise.all(
    accounts.map(async (account) => {
      const home = antigravityHome(account.id, baseHome);
      const planLabel = account.planLabel || (accounts.length === 1 ? config.antigravityPlanLabel : "");
      const row = await fetchSingleAntigravity(home, planLabel);
      return { account, planLabel, row };
    }),
  );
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
