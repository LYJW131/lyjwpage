// 测试的 Node 导入钩子只解析别名，不能改为无扩展名的相对导入。
import { pastHalfLife } from "@shared/token-lifetime";

export { pastHalfLife } from "@shared/token-lifetime";

export interface MusicKitTokenEnv {
  APPLE_MUSIC_PRIVATE_KEY?: string;
  APPLE_MUSIC_KEY_ID?: string;
  APPLE_MUSIC_TEAM_ID?: string;
  MUSICKIT_TOKEN_TTL_SECONDS?: string;
}

export const DEFAULT_TTL_SECONDS = 7 * 24 * 60 * 60;
export const MAX_TTL_SECONDS = 15777000;

export type IssuedToken = { token: string; issuedAt: number; expiresAt: number };

export class ConfigError extends Error {
  readonly hint: string;
  constructor(hint: string) {
    super(hint);
    this.hint = hint;
  }
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlEncodeJson(value: unknown): string {
  return base64UrlEncode(new TextEncoder().encode(JSON.stringify(value)));
}

function decodePkcs8(pem: string): ArrayBuffer {
  const body = pem
    .replace(/\\n/g, "\n")
    .replace(/-----BEGIN [^-]+-----/g, "")
    .replace(/-----END [^-]+-----/g, "")
    .replace(/\s+/g, "");
  const binary = atob(body);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes.buffer;
}

let signingKey: { pem: string; key: CryptoKey } | null = null;

async function importSigningKey(env: MusicKitTokenEnv): Promise<CryptoKey> {
  const raw = env.APPLE_MUSIC_PRIVATE_KEY?.trim();
  if (!raw) throw new ConfigError("没有配置 APPLE_MUSIC_PRIVATE_KEY");
  if (signingKey?.pem === raw) return signingKey.key;

  const key = await crypto.subtle.importKey(
    "pkcs8",
    decodePkcs8(raw),
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  signingKey = { pem: raw, key };
  return key;
}

export function resolveTtlSeconds(env: MusicKitTokenEnv): number {
  const raw = Number(env.MUSICKIT_TOKEN_TTL_SECONDS);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_TTL_SECONDS;
  return Math.min(Math.floor(raw), MAX_TTL_SECONDS);
}

const apiTokenCache: { current: IssuedToken | null } = { current: null };

export async function issueApiDeveloperToken(
  env: MusicKitTokenEnv,
  { now = Math.floor(Date.now() / 1000), cache = apiTokenCache }: { now?: number; cache?: { current: IssuedToken | null } } = {},
): Promise<IssuedToken> {
  const teamId = env.APPLE_MUSIC_TEAM_ID?.trim();
  const keyId = env.APPLE_MUSIC_KEY_ID?.trim();
  if (!teamId) throw new ConfigError("没有配置 APPLE_MUSIC_TEAM_ID");
  if (!keyId) throw new ConfigError("没有配置 APPLE_MUSIC_KEY_ID");

  if (cache.current && !pastHalfLife(cache.current, now)) return cache.current;
  const issued = await signDeveloperToken({ teamId, keyId }, env, now);
  cache.current = issued;
  return issued;
}

async function signDeveloperToken(
  claims: { teamId: string; keyId: string },
  env: MusicKitTokenEnv,
  now: number,
): Promise<IssuedToken> {
  const expiresAt = now + resolveTtlSeconds(env);
  const header = { alg: "ES256", kid: claims.keyId };
  const payload = {
    iss: claims.teamId,
    iat: now,
    exp: expiresAt,
  };

  const signingInput = `${base64UrlEncodeJson(header)}.${base64UrlEncodeJson(payload)}`;
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    await importSigningKey(env),
    new TextEncoder().encode(signingInput),
  );

  // WebCrypto 已返回 JWS 要的定长 r‖s；加 DER 封装会让 Apple 拒绝签名。
  const token = `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`;
  return { token, issuedAt: now, expiresAt };
}
