import {
  PLAYER_ALLOWLIST_TTL_MS,
  type PlayerAllowlistSnapshot,
} from "./player-allowlist-store";

export { PLAYER_ALLOWLIST_MAX_ENTRIES, PLAYER_ALLOWLIST_TTL_MS, type PlayerAllowlistSnapshot } from "./player-allowlist-store";

const CRON_SLOTS_SINGLETON = "global";
const NUMERIC_ADAM_ID_RE = /^\d{1,20}$/;
const ISOLATE_SNAPSHOT_TTL_MS = 30_000;
const ISOLATE_MISS_REFRESH_COOLDOWN_MS = 2_000;

export type PlayerAllowlistStub = {
  recordPlayableTracks(ids: string[], now?: number): Promise<number> | number;
  playerAllowlistSnapshot(now?: number): Promise<PlayerAllowlistSnapshot> | PlayerAllowlistSnapshot;
};

export type PlayerAllowlistNamespace = {
  getByName(name: string, options?: { locationHint?: string }): PlayerAllowlistStub;
};

type IsolateSnapshot = {
  ns: PlayerAllowlistNamespace;
  loadedAt: number;
  snapshot: PlayerAllowlistSnapshot;
};

let isolateSnapshot: IsolateSnapshot | null = null;

export function resetAllowlistCacheForTest(): void {
  isolateSnapshot = null;
}

function getStub(ns: PlayerAllowlistNamespace | undefined): PlayerAllowlistStub | null {
  if (!ns) return null;
  return ns.getByName(CRON_SLOTS_SINGLETON, { locationHint: "apac" });
}

export async function recordPlayableTrackIds(
  ns: PlayerAllowlistNamespace | undefined,
  ids: Iterable<string | null | undefined>,
  opts: { now?: number } = {},
): Promise<number> {
  if (!ns) return 0;
  const stub = getStub(ns);
  if (!stub) return 0;

  const valid = new Set<string>();
  for (const raw of ids) {
    const id = raw?.trim() ?? "";
    if (id && id !== "0" && NUMERIC_ADAM_ID_RE.test(id)) valid.add(id);
  }
  if (valid.size === 0) return 0;

  const now = opts.now ?? Date.now();
  const list = Array.from(valid);
  const count = await stub.recordPlayableTracks(list, now);

  if (isolateSnapshot && isolateSnapshot.ns === ns) {
    const targetExpiry = now + PLAYER_ALLOWLIST_TTL_MS;
    const entries = { ...isolateSnapshot.snapshot.entries };
    for (const id of list) {
      entries[id] = Math.max(entries[id] ?? 0, targetExpiry);
    }
    isolateSnapshot = {
      ns,
      loadedAt: now,
      snapshot: { initialized: true, entries },
    };
  }

  return count;
}

export async function isPlayableTrackAllowed(
  ns: PlayerAllowlistNamespace | undefined,
  adamId: string,
  opts: { now?: number; strict?: boolean } = {},
): Promise<boolean> {
  const strict = opts.strict === true;
  if (adamId === "0") return !strict;
  if (!NUMERIC_ADAM_ID_RE.test(adamId)) return false;

  if (!ns) return !strict;
  const stub = getStub(ns);
  if (!stub) return !strict;

  const now = opts.now ?? Date.now();

  if (isolateSnapshot && isolateSnapshot.ns === ns) {
    const ageMs = now - isolateSnapshot.loadedAt;
    if (ageMs < ISOLATE_SNAPSHOT_TTL_MS) {
      const snap = isolateSnapshot.snapshot;
      if (snap.initialized && (snap.entries[adamId] ?? 0) > now) return true;
      // 未命中但在冷却期内直接沿用最近快照，避免随机 ID 洪泛每次都打回源 DO。
      if (ageMs < ISOLATE_MISS_REFRESH_COOLDOWN_MS) {
        return snap.initialized ? false : !strict;
      }
    }
  }

  try {
    const fresh = await stub.playerAllowlistSnapshot(now);
    isolateSnapshot = { ns, loadedAt: now, snapshot: fresh };
    if (!fresh.initialized) return !strict;
    return (fresh.entries[adamId] ?? 0) > now;
  } catch (error) {
    console.warn("[player-allowlist] DO read failed:", error instanceof Error ? error.message : String(error));
    return !strict;
  }
}
