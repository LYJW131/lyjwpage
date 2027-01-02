import type { AppleCacheKv } from "@shared/apple-cache";
import { object } from "@shared/json";

const ALLOWLIST_KEY_SUFFIX = "player:allowlist:v1";
const NUMERIC_ADAM_ID_RE = /^\d{1,20}$/;

export const PLAYER_ALLOWLIST_TTL_MS = 48 * 60 * 60 * 1000;
const PLAYER_ALLOWLIST_REFRESH_THRESHOLD_MS = 36 * 60 * 60 * 1000;
const PLAYER_ALLOWLIST_KV_TTL_SECONDS = 7 * 24 * 60 * 60;
const PLAYER_ALLOWLIST_MAX_ENTRIES = 2_000;
const ISOLATE_CACHE_TTL_MS = 30_000;

type AllowlistRecord = {
  updatedAt: number;
  entries: Record<string, number>;
};

let isolateCache: { kv: AppleCacheKv; key: string; loadedAt: number; record: AllowlistRecord | null } | null = null;

export function resetAllowlistCacheForTest(): void {
  isolateCache = null;
}

function allowlistKey(prefix = process.env.STORAGE_PREFIX ?? "lyjwpage"): string {
  return `${prefix}:${ALLOWLIST_KEY_SUFFIX}`;
}

function parseAllowlist(raw: string | null): AllowlistRecord | null {
  if (!raw) return null;
  try {
    const parsed = object(JSON.parse(raw));
    const rawEntries = object(parsed?.entries);
    if (!parsed || !rawEntries) return null;
    const entries: Record<string, number> = {};
    for (const [id, exp] of Object.entries(rawEntries)) {
      if (NUMERIC_ADAM_ID_RE.test(id) && typeof exp === "number" && Number.isFinite(exp)) {
        entries[id] = exp;
      }
    }
    const updatedAt = typeof parsed.updatedAt === "number" && Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : 0;
    return { updatedAt, entries };
  } catch {
    return null;
  }
}

async function readAllowlistFromKv(kv: AppleCacheKv, key: string, now: number): Promise<AllowlistRecord | null> {
  try {
    const raw = await kv.get(key, "text");
    const record = parseAllowlist(raw);
    isolateCache = { kv, key, loadedAt: now, record };
    return record;
  } catch (error) {
    console.warn("[player-allowlist] kv read failed:", error instanceof Error ? error.message : String(error));
    return null;
  }
}

export async function recordPlayableTrackIds(
  kv: AppleCacheKv | undefined,
  ids: Iterable<string | null | undefined>,
  opts: { now?: number; prefix?: string } = {},
): Promise<number> {
  if (!kv) return 0;

  const valid = new Set<string>();
  for (const raw of ids) {
    const id = raw?.trim() ?? "";
    if (id && id !== "0" && NUMERIC_ADAM_ID_RE.test(id)) valid.add(id);
  }
  if (valid.size === 0) return 0;

  const now = opts.now ?? Date.now();
  const key = allowlistKey(opts.prefix);
  const existing = await readAllowlistFromKv(kv, key, now);
  const nextEntries: Record<string, number> = {};
  let dirty = existing === null;

  if (existing) {
    for (const [id, exp] of Object.entries(existing.entries)) {
      if (exp > now) nextEntries[id] = exp;
      else dirty = true;
    }
  }

  const targetExpiry = now + PLAYER_ALLOWLIST_TTL_MS;
  for (const id of valid) {
    const currentExp = nextEntries[id] ?? 0;
    if (currentExp === 0 || currentExp - now < PLAYER_ALLOWLIST_REFRESH_THRESHOLD_MS) {
      nextEntries[id] = targetExpiry;
      dirty = true;
    }
  }

  if (!dirty) return 0;

  const keys = Object.keys(nextEntries);
  if (keys.length > PLAYER_ALLOWLIST_MAX_ENTRIES) {
    keys.sort((a, b) => (nextEntries[b] ?? 0) - (nextEntries[a] ?? 0));
    const trimmed: Record<string, number> = {};
    for (const id of keys.slice(0, PLAYER_ALLOWLIST_MAX_ENTRIES)) {
      trimmed[id] = nextEntries[id]!;
    }
    const record: AllowlistRecord = { updatedAt: now, entries: trimmed };
    await kv.put(key, JSON.stringify(record), { expirationTtl: PLAYER_ALLOWLIST_KV_TTL_SECONDS });
    isolateCache = { kv, key, loadedAt: now, record };
    return valid.size;
  }

  const record: AllowlistRecord = { updatedAt: now, entries: nextEntries };
  await kv.put(key, JSON.stringify(record), { expirationTtl: PLAYER_ALLOWLIST_KV_TTL_SECONDS });
  isolateCache = { kv, key, loadedAt: now, record };
  return valid.size;
}

export async function isPlayableTrackAllowed(
  kv: AppleCacheKv | undefined,
  adamId: string,
  opts: { now?: number; prefix?: string } = {},
): Promise<boolean> {
  if (adamId === "0") return true;
  if (!NUMERIC_ADAM_ID_RE.test(adamId)) return false;
  if (!kv) return true;

  const now = opts.now ?? Date.now();
  const key = allowlistKey(opts.prefix);

  if (
    isolateCache &&
    isolateCache.kv === kv &&
    isolateCache.key === key &&
    now - isolateCache.loadedAt < ISOLATE_CACHE_TTL_MS
  ) {
    const cachedRecord = isolateCache.record;
    if (cachedRecord === null) return true;
    if ((cachedRecord.entries[adamId] ?? 0) > now) return true;
  }

  // 进程内缓存未命中具体曲目时回查一次 KV，防止新切歌刚写入白名单被旧缓存误拦。
  const fresh = await readAllowlistFromKv(kv, key, now);
  if (fresh === null) return true;
  return (fresh.entries[adamId] ?? 0) > now;
}
