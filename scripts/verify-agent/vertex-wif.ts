import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { object, text } from "../../shared/json.ts";

export const DEFAULT_VERTEX_LOCATION = "global";
export const DEFAULT_VERIFIER_MODEL = "google-vertex/gemini-helium";
export const DEFAULT_JUDGE_MODEL = "google-vertex/gemini-4-neon";
export const GOOGLE_STS_TOKEN_URL = "https://sts.googleapis.com/v1/token";
export const GOOGLE_CLOUD_SCOPE = "https://www.googleapis.com/auth/cloud-platform";
export const TOKEN_REFRESH_AFTER_MS = 50 * 60_000;
export const FAILOVER_STATUSES = new Set([429, 503, 529]);
export const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504, 529]);

export type OidcRequest = {
  url: string;
  token: string;
};

export type VertexTargetConfig = {
  projectId: string;
  location: string;
  wifProvider?: string;
  serviceAccount?: string;
};

export type VertexWifConfig = {
  primary: VertexTargetConfig;
  fallback?: VertexTargetConfig;
  oidc?: OidcRequest;
};

export type VertexFailoverState = {
  activeProject: string;
  usedFallback: boolean;
  failovers: number;
};

type RuntimeTarget = VertexTargetConfig & {
  token: string;
  tokenAcquiredAt: number;
  cooldownUntil: number;
  inFlight: Promise<string> | null;
  isFallback: boolean;
};

export function buildPiVertexModelsConfig() {
  return {
    providers: {
      "google-vertex": {
        models: [
          {
            id: "gemini-helium",
            name: "Gemini Helium",
            api: "google-vertex",
            reasoning: true,
            input: ["text", "image"],
            cost: { input: 0.5, output: 3, cacheRead: 0.05, cacheWrite: 0 },
            contextWindow: 1048576,
            maxTokens: 65536,
            thinkingLevelMap: {
              off: null,
              minimal: "minimal",
              low: "low",
              medium: "medium",
              high: "high",
              xhigh: "xhigh",
              max: null,
            },
            compat: {
              thinkingConfig: "level",
              requiresToolCallId: true,
              supportsStrictMode: true,
            },
          },
        ],
      },
    },
  };
}

export function writePiVertexModelsConfig(modelsPath: string) {
  fs.mkdirSync(path.dirname(modelsPath), { recursive: true });
  fs.writeFileSync(modelsPath, `${JSON.stringify(buildPiVertexModelsConfig(), null, 2)}\n`, { mode: 0o600 });
}

export async function fetchGitHubOidcToken(request: OidcRequest, audience: string, fetcher: typeof fetch = fetch): Promise<string> {
  // 直接拼接而不经过 URL.searchParams 重编码，避免改动 GitHub 签名 URL 里已有的查询参数
  const sep = request.url.includes("?") ? "&" : "?";
  const res = await fetcher(`${request.url}${sep}audience=${encodeURIComponent(audience)}`, {
    headers: { authorization: `Bearer ${request.token}` },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`获取 GitHub OIDC 令牌失败：HTTP ${res.status}`);
  const data = object(await res.json());
  const value = data ? text(data.value) : undefined;
  if (!value) throw new Error("GitHub OIDC 响应缺少 value");
  return value;
}

export async function mintVertexAccessToken(oidc: OidcRequest, wifProvider: string, serviceAccount: string, fetcher: typeof fetch = fetch): Promise<string> {
  const subjectToken = await fetchGitHubOidcToken(oidc, `https://iam.googleapis.com/${wifProvider}`, fetcher);
  const stsRes = await fetcher(GOOGLE_STS_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      audience: `//iam.googleapis.com/${wifProvider}`,
      grantType: "urn:ietf:params:oauth:grant-type:token-exchange",
      requestedTokenType: "urn:ietf:params:oauth:token-type:access_token",
      scope: GOOGLE_CLOUD_SCOPE,
      subjectTokenType: "urn:ietf:params:oauth:token-type:jwt",
      subjectToken,
    }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!stsRes.ok) throw new Error(`GCP STS 换票失败：HTTP ${stsRes.status} ${(await stsRes.text()).slice(0, 200)}`);
  const stsData = object(await stsRes.json());
  const federatedToken = stsData ? text(stsData.access_token) : undefined;
  if (!federatedToken) throw new Error("GCP STS 响应缺少 access_token");

  const iamUrl = `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(serviceAccount)}:generateAccessToken`;
  const iamRes = await fetcher(iamUrl, {
    method: "POST",
    headers: {
      authorization: `Bearer ${federatedToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      scope: [GOOGLE_CLOUD_SCOPE],
      lifetime: "3600s",
    }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!iamRes.ok) throw new Error(`GCP IAM generateAccessToken 失败：HTTP ${iamRes.status} ${(await iamRes.text()).slice(0, 200)}`);
  const iamData = object(await iamRes.json());
  const accessToken = iamData ? text(iamData.accessToken) : undefined;
  if (!accessToken) throw new Error("GCP IAM 响应缺少 accessToken");
  return accessToken;
}

export function defaultLocalAccessToken(projectId: string, env: Record<string, string | undefined> = process.env): string {
  if (env.CI) throw new Error(`CI 里缺少 Vertex AI WIF OIDC 凭据（${projectId}）`);
  return execFileSync("gcloud", ["auth", "print-access-token", `--project=${projectId}`], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 15_000,
  }).trim();
}

export function parseRetryAfterMs(header: string | null | undefined, maxMs: number, now = Date.now()): number | null {
  const value = header?.trim();
  if (!value) return null;
  if (/^\d+$/.test(value)) return Math.min(maxMs, Math.max(500, Number(value) * 1000));
  const at = Date.parse(value);
  if (!Number.isNaN(at)) return Math.min(maxMs, Math.max(500, at - now));
  return null;
}

export function rewriteVertexUrl(input: Parameters<typeof fetch>[0], projectId: string, location: string): string {
  const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const parsed = new URL(raw);
  parsed.host = location === "global" ? "aiplatform.googleapis.com" : `${location}-aiplatform.googleapis.com`;
  const prefix = `/v1/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(location)}`;
  if (/^\/v1\/projects\/[^/]+\/locations\/[^/]+\//.test(parsed.pathname)) {
    parsed.pathname = parsed.pathname.replace(/^\/v1\/projects\/[^/]+\/locations\/[^/]+/, prefix);
  } else if (parsed.pathname.startsWith("/v1/publishers/")) {
    parsed.pathname = `${prefix}/${parsed.pathname.slice("/v1/".length)}`;
  }
  return parsed.toString();
}

async function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  await delay(ms, undefined, signal ? { signal } : undefined);
}

export type VertexWifFetchOptions = {
  baseFetch?: typeof fetch;
  sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
  nowImpl?: () => number;
  localTokenProvider?: (projectId: string) => string;
  logger?: (line: string) => void;
  maxAttempts?: number;
  baseRetryDelayMs?: number;
  maxRetryDelayMs?: number;
  tokenRefreshAfterMs?: number;
};

export function createVertexWifFetch(config: VertexWifConfig, options: VertexWifFetchOptions = {}) {
  const baseFetch = options.baseFetch ?? fetch;
  const sleepImpl = options.sleepImpl ?? defaultSleep;
  const nowImpl = options.nowImpl ?? Date.now;
  const localTokenProvider = options.localTokenProvider ?? ((projectId: string) => defaultLocalAccessToken(projectId));
  const logger = options.logger ?? ((line: string) => console.error(line));
  const maxAttempts = options.maxAttempts ?? 6;
  const baseRetryDelayMs = options.baseRetryDelayMs ?? 4_000;
  const maxRetryDelayMs = options.maxRetryDelayMs ?? 45_000;
  const tokenRefreshAfterMs = options.tokenRefreshAfterMs ?? TOKEN_REFRESH_AFTER_MS;

  const primary: RuntimeTarget = {
    ...config.primary,
    location: config.primary.location || DEFAULT_VERTEX_LOCATION,
    token: "",
    tokenAcquiredAt: 0,
    cooldownUntil: 0,
    inFlight: null,
    isFallback: false,
  };
  const fallback: RuntimeTarget | null = config.fallback?.projectId
    ? {
        ...config.fallback,
        location: config.fallback.location || primary.location,
        token: "",
        tokenAcquiredAt: 0,
        cooldownUntil: 0,
        inFlight: null,
        isFallback: true,
      }
    : null;

  let active: RuntimeTarget = primary;
  let usedFallback = false;
  let failovers = 0;

  const otherTarget = (current: RuntimeTarget): RuntimeTarget | null => {
    if (!fallback) return null;
    return current.isFallback ? primary : fallback;
  };

  const switchTo = (next: RuntimeTarget, reason: string) => {
    if (next === active) return;
    active = next;
    failovers += 1;
    if (next.isFallback) usedFallback = true;
    logger(`[vertex-wif] ${reason}，切换至${next.isFallback ? "备用" : "主"} GCP 项目 (${next.projectId})`);
  };

  const ensureToken = async (target: RuntimeTarget, forceRefresh = false): Promise<string> => {
    const expired = !target.token || (target.tokenAcquiredAt > 0 && nowImpl() - target.tokenAcquiredAt >= tokenRefreshAfterMs);
    if (!forceRefresh && !expired) return target.token;
    if (target.inFlight) return target.inFlight;
    const mint = (async () => {
      const token =
        config.oidc && target.wifProvider && target.serviceAccount
          ? await mintVertexAccessToken(config.oidc, target.wifProvider, target.serviceAccount, baseFetch)
          : localTokenProvider(target.projectId);
      target.token = token;
      target.tokenAcquiredAt = nowImpl();
      return token;
    })();
    target.inFlight = mint;
    try {
      return await mint;
    } finally {
      if (target.inFlight === mint) target.inFlight = null;
    }
  };

  const wifFetch: typeof fetch = async (input, init) => {
    const signal = init?.signal ?? undefined;
    let refreshedOn401 = false;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("Request aborted");
      const target = active;
      let token: string;
      try {
        token = await ensureToken(target);
      } catch (caught) {
        const alternate = otherTarget(target);
        if (alternate && attempt < maxAttempts) {
          switchTo(alternate, `获取 ${target.projectId} 令牌失败（${caught instanceof Error ? caught.message : String(caught)}）`);
          continue;
        }
        throw caught;
      }

      const headers = new Headers(init?.headers);
      headers.delete("x-goog-api-key");
      headers.set("authorization", `Bearer ${token}`);
      const url = rewriteVertexUrl(input, target.projectId, target.location);

      let res: Response;
      try {
        res = await baseFetch(url, { ...init, headers });
      } catch (caught) {
        if (signal?.aborted || attempt >= maxAttempts) throw caught;
        await sleepImpl(Math.min(16_000, 1_000 * 2 ** (attempt - 1)), signal);
        continue;
      }

      if (res.ok) {
        target.cooldownUntil = 0;
        return res;
      }

      if (res.status === 401 && !refreshedOn401 && attempt < maxAttempts) {
        refreshedOn401 = true;
        await res.body?.cancel().catch(() => {});
        try {
          await ensureToken(target, true);
          continue;
        } catch (refreshError) {
          const alternate = otherTarget(target);
          if (alternate) {
            switchTo(alternate, `刷新 ${target.projectId} 令牌失败（${refreshError instanceof Error ? refreshError.message : String(refreshError)}）`);
            continue;
          }
          throw refreshError;
        }
      }

      const now = nowImpl();
      const targetDelayMs =
        parseRetryAfterMs(res.headers.get("retry-after"), maxRetryDelayMs, now) ??
        Math.min(maxRetryDelayMs, baseRetryDelayMs * 2 ** (attempt - 1));
      const alternate = otherTarget(target);

      // 每个项目独立记 cooldownUntil：备用号收到更短的 Retry-After 时不会过早打回仍在冷却的主号
      if (attempt < maxAttempts && FAILOVER_STATUSES.has(res.status) && alternate) {
        await res.body?.cancel().catch(() => {});
        target.cooldownUntil = now + targetDelayMs;
        if (alternate.cooldownUntil <= now) {
          switchTo(alternate, `Vertex AI HTTP ${res.status} (${target.projectId})`);
          await sleepImpl(500, signal);
        } else {
          const next = alternate.cooldownUntil < target.cooldownUntil ? alternate : target;
          switchTo(next, `Vertex AI HTTP ${res.status} (${target.projectId})，双号冷却中`);
          await sleepImpl(Math.max(500, next.cooldownUntil - now), signal);
        }
        continue;
      }

      if (attempt < maxAttempts && RETRYABLE_STATUSES.has(res.status)) {
        await res.body?.cancel().catch(() => {});
        target.cooldownUntil = now + targetDelayMs;
        await sleepImpl(targetDelayMs, signal);
        continue;
      }

      return res;
    }

    throw new Error("Vertex AI WIF 请求重试耗尽");
  };

  return {
    fetch: wifFetch,
    state: (): VertexFailoverState => ({
      activeProject: active.projectId,
      usedFallback,
      failovers,
    }),
  };
}

type ProviderLike = {
  id: string;
  auth: { apiKey?: unknown; oauth?: unknown };
  stream: (model: unknown, context: unknown, options?: Record<string, unknown>) => unknown;
  streamSimple: (model: unknown, context: unknown, options?: Record<string, unknown>) => unknown;
};

type ModelRuntimeLike = {
  getProvider: (id: string) => ProviderLike | undefined;
  registerNativeProvider: (provider: ProviderLike) => void;
};

export function installVertexWifProvider(modelRuntime: ModelRuntimeLike, config: VertexWifConfig, options: VertexWifFetchOptions = {}) {
  const baseVertex = modelRuntime.getProvider("google-vertex");
  if (!baseVertex) throw new Error("pi 的 ModelRuntime 里没有 google-vertex 提供方");
  const { fetch: wifFetch, state } = createVertexWifFetch(config, options);
  modelRuntime.registerNativeProvider({
    ...baseVertex,
    auth: {
      ...baseVertex.auth,
      apiKey: {
        name: "Google Vertex AI WIF",
        // 返回占位 apiKey 让 pi-ai 跳过落盘 ADC 与 google-auth-library，真实 Bearer 令牌与项目 URL 由 wifFetch 在内存注入
        resolve: async () => ({ auth: { apiKey: "vertex-wif" }, source: "google vertex wif" }),
      },
    },
    stream: (model, context, opts) => baseVertex.stream(model, context, { ...opts, fetch: wifFetch }),
    streamSimple: (model, context, opts) => baseVertex.streamSimple(model, context, { ...opts, fetch: wifFetch }),
  });
  return { state };
}

