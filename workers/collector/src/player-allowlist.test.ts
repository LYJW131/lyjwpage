import assert from "node:assert/strict";
import test from "node:test";

import type { AppleCacheKv } from "@shared/apple-cache";

import {
  isPlayableTrackAllowed,
  PLAYER_ALLOWLIST_TTL_MS,
  recordPlayableTrackIds,
  resetAllowlistCacheForTest,
} from "./player-allowlist";

class FakeKv implements AppleCacheKv {
  readonly store = new Map<string, string>();
  reads = 0;
  writes = 0;

  async get(key: string): Promise<string | null> {
    this.reads += 1;
    return this.store.get(key) ?? null;
  }

  async put(key: string, value: string): Promise<void> {
    this.writes += 1;
    this.store.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }
}

test("allowlist fails open before first write, then restricts to active 48h window + adamId 0", async () => {
  resetAllowlistCacheForTest();
  const kv = new FakeKv();
  const t0 = 1_700_000_000_000;

  assert.equal(await isPlayableTrackAllowed(kv, "99999", { now: t0 }), true);

  const written = await recordPlayableTrackIds(kv, ["1001", "1002", "0", "bad-id", null], { now: t0 });
  assert.equal(written, 2);
  assert.equal(kv.writes, 1);

  assert.equal(await isPlayableTrackAllowed(kv, "0", { now: t0 }), true);
  assert.equal(await isPlayableTrackAllowed(kv, "1001", { now: t0 + 1_000 }), true);
  assert.equal(await isPlayableTrackAllowed(kv, "99999", { now: t0 + 1_000 }), false);

  const redundant = await recordPlayableTrackIds(kv, ["1001"], { now: t0 + 60_000 });
  assert.equal(redundant, 0);
  assert.equal(kv.writes, 1);

  const refreshed = await recordPlayableTrackIds(kv, ["1001"], { now: t0 + 13 * 60 * 60 * 1000 });
  assert.equal(refreshed, 1);
  assert.equal(kv.writes, 2);

  assert.equal(await isPlayableTrackAllowed(kv, "1002", { now: t0 + PLAYER_ALLOWLIST_TTL_MS + 1 }), false);
  assert.equal(await isPlayableTrackAllowed(kv, "1001", { now: t0 + PLAYER_ALLOWLIST_TTL_MS + 1 }), true);
});

test("isolate cache miss refreshes from KV so newly played tracks are never falsely rejected", async () => {
  resetAllowlistCacheForTest();
  const kv = new FakeKv();
  const t0 = 1_700_000_000_000;

  await recordPlayableTrackIds(kv, ["1001"], { now: t0 });
  assert.equal(await isPlayableTrackAllowed(kv, "1001", { now: t0 + 1_000 }), true);

  kv.store.set(
    "lyjwpage:player:allowlist:v1",
    JSON.stringify({
      updatedAt: t0 + 2_000,
      entries: { "1001": t0 + PLAYER_ALLOWLIST_TTL_MS, "2002": t0 + PLAYER_ALLOWLIST_TTL_MS },
    }),
  );

  assert.equal(await isPlayableTrackAllowed(kv, "2002", { now: t0 + 2_500 }), true);
});
