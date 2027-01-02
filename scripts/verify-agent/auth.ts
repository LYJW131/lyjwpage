import fs from "node:fs";
import { object, text } from "../../shared/json.ts";
import { DEFAULT_VERTEX_LOCATION, type OidcRequest, type VertexTargetConfig, type VertexWifConfig } from "./vertex-wif.ts";

export function parseOidcRequest(raw: string): OidcRequest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("OIDC 请求文件不是合法 JSON");
  }
  const record = object(parsed);
  if (!record) {
    throw new Error("OIDC 请求文件需要包含 url 与 token 字段的 JSON 对象");
  }
  const url = text(record.url);
  const token = text(record.token);
  if (!url || !token) {
    throw new Error("OIDC 请求文件缺少非空的 url 或 token");
  }
  return { url, token };
}

// 环境变量删了 /proc/self/environ 里也还在：CI 里凭据只经文件进来，读完就删
export function readSecretFile(file: string | undefined): string | undefined {
  if (!file) return undefined;
  const value = fs.readFileSync(file, "utf8").trim();
  fs.rmSync(file, { force: true });
  return value || undefined;
}

export type VerifyAuthArgs = {
  provider: string;
  oidcRequestFile?: string;
  gcpProjectId?: string;
  gcpLocation?: string;
  gcpWifProvider?: string;
  gcpServiceAccount?: string;
  gcpFallbackProjectId?: string;
  gcpFallbackLocation?: string;
  gcpFallbackWifProvider?: string;
  gcpFallbackServiceAccount?: string;
  apiKeyFile?: string;
  githubTokenFile?: string;
};

export type ResolvedVerifyAuth = {
  vertexWif: VertexWifConfig | null;
  apiKey: string | undefined;
  githubToken: string | undefined;
};

export function resolveVerifyAuth(args: VerifyAuthArgs, env: Record<string, string | undefined> = process.env): ResolvedVerifyAuth {
  const keyEnv = args.provider === "google-vertex" ? "GOOGLE_CLOUD_API_KEY" : `${args.provider.toUpperCase().replaceAll("-", "_")}_API_KEY`;
  const oidcRequestRaw = readSecretFile(args.oidcRequestFile);
  const apiKey = readSecretFile(args.apiKeyFile) ?? env[keyEnv];
  const githubToken = readSecretFile(args.githubTokenFile) ?? env.GITHUB_TOKEN;
  const envOidcUrl = env.ACTIONS_ID_TOKEN_REQUEST_URL?.trim();
  const envOidcToken = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN?.trim();

  const projectId = args.gcpProjectId?.trim() || env.GCP_PROJECT_ID?.trim() || env.GOOGLE_CLOUD_PROJECT?.trim() || env.GCLOUD_PROJECT?.trim();
  const location = args.gcpLocation?.trim() || env.GCP_LOCATION?.trim() || env.GOOGLE_CLOUD_LOCATION?.trim() || DEFAULT_VERTEX_LOCATION;
  const wifProvider = args.gcpWifProvider?.trim() || env.GCP_WIF_PROVIDER?.trim() || undefined;
  const serviceAccount = args.gcpServiceAccount?.trim() || env.GCP_SERVICE_ACCOUNT?.trim() || undefined;

  const fallbackProjectId = args.gcpFallbackProjectId?.trim() || env.GCP_FALLBACK_PROJECT_ID?.trim() || undefined;
  const fallbackLocation = args.gcpFallbackLocation?.trim() || env.GCP_FALLBACK_LOCATION?.trim() || location;
  const fallbackWifProvider = args.gcpFallbackWifProvider?.trim() || env.GCP_FALLBACK_WIF_PROVIDER?.trim() || undefined;
  const fallbackServiceAccount = args.gcpFallbackServiceAccount?.trim() || env.GCP_FALLBACK_SERVICE_ACCOUNT?.trim() || undefined;

  for (const name of [
    "ANTHROPIC_API_KEY",
    "GOOGLE_CLOUD_API_KEY",
    keyEnv,
    "GITHUB_TOKEN",
    "PROMPT",
    "ACTIONS_ID_TOKEN_REQUEST_URL",
    "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
    "GCP_PROJECT_ID",
    "GCP_LOCATION",
    "GCP_WIF_PROVIDER",
    "GCP_SERVICE_ACCOUNT",
    "GCP_FALLBACK_PROJECT_ID",
    "GCP_FALLBACK_LOCATION",
    "GCP_FALLBACK_WIF_PROVIDER",
    "GCP_FALLBACK_SERVICE_ACCOUNT",
    "GOOGLE_CLOUD_PROJECT",
    "GOOGLE_CLOUD_LOCATION",
    "GCLOUD_PROJECT",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE",
    "VERTEX_ACCESS_TOKEN",
    "VERTEX_FALLBACK_ACCESS_TOKEN",
  ]) {
    delete env[name];
  }

  const wantsVertexWif =
    args.provider === "google-vertex" &&
    Boolean(args.oidcRequestFile || projectId || wifProvider || serviceAccount || (envOidcUrl && envOidcToken && !apiKey));

  if (wantsVertexWif) {
    if (!projectId) {
      throw new Error("Google Vertex AI WIF 需要 --gcp-project-id（或 GCP_PROJECT_ID / GOOGLE_CLOUD_PROJECT）");
    }
    const wantsOidc = Boolean(env.CI || args.oidcRequestFile || wifProvider || serviceAccount || (envOidcUrl && envOidcToken));
    let oidc: OidcRequest | undefined;
    if (wantsOidc) {
      if (env.CI && !args.oidcRequestFile) {
        throw new Error("CI 里 OIDC 请求凭据要经 --oidc-request-file 传，不走环境变量");
      }
      const request = oidcRequestRaw ? parseOidcRequest(oidcRequestRaw) : envOidcUrl && envOidcToken ? { url: envOidcUrl, token: envOidcToken } : null;
      if (!request) {
        throw new Error("缺少 GitHub OIDC 请求凭据：给 --oidc-request-file（或非 CI 环境下的 ACTIONS_ID_TOKEN_REQUEST_URL / _TOKEN）");
      }
      if (!wifProvider || !serviceAccount) {
        throw new Error("Google Vertex AI WIF 需要 --gcp-wif-provider 与 --gcp-service-account（或 GCP_WIF_PROVIDER / GCP_SERVICE_ACCOUNT）");
      }
      oidc = request;
    }

    const hasAnyFallback = Boolean(fallbackProjectId || fallbackWifProvider || fallbackServiceAccount);
    let fallback: VertexTargetConfig | undefined;
    if (hasAnyFallback) {
      if (!fallbackProjectId) {
        throw new Error("备用 GCP 降级配置缺少 --gcp-fallback-project-id（或 GCP_FALLBACK_PROJECT_ID）");
      }
      if (wantsOidc && (!fallbackWifProvider || !fallbackServiceAccount)) {
        throw new Error("CI 里的备用 GCP 降级需要 --gcp-fallback-wif-provider 与 --gcp-fallback-service-account（或 GCP_FALLBACK_WIF_PROVIDER / GCP_FALLBACK_SERVICE_ACCOUNT）");
      }
      fallback = {
        projectId: fallbackProjectId,
        location: fallbackLocation,
        wifProvider: fallbackWifProvider,
        serviceAccount: fallbackServiceAccount,
      };
    }

    return {
      vertexWif: {
        primary: { projectId, location, wifProvider, serviceAccount },
        fallback,
        oidc,
      },
      apiKey: undefined,
      githubToken,
    };
  }

  if (!apiKey) {
    throw new Error(`没有 ${args.provider} 的凭据：google-vertex 可走 WIF（--oidc-request-file + --gcp-project-id + --gcp-wif-provider + --gcp-service-account），或给 --api-key-file / ${keyEnv}`);
  }
  if (env.CI && !args.apiKeyFile) {
    throw new Error("CI 里钥匙要经 --api-key-file 传，不走环境变量");
  }
  return { vertexWif: null, apiKey, githubToken };
}
