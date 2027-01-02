import assert from "node:assert/strict";
import test from "node:test";

import {
  isPlayableTrackAllowed,
  PLAYER_ALLOWLIST_TTL_MS,
  recordPlayableTrackIds,
  resetAllowlistCacheForTest,
} from "./player-allowlist";
import { sqliteAllowlistNamespace } from "./testing/sqlite-allowlist";

test("DO SQLite 白名单在首次写入前冷启动放行（strict 拒绝），写入后按 48h 强一致放行且无并发写覆盖", async () => {
  resetAllowlistCacheForTest();
  const { ns, store } = sqliteAllowlistNamespace();
  const t0 = 1_700_000_000_000;

  assert.equal(await isPlayableTrackAllowed(ns, "99999", { now: t0 }), true);
  assert.equal(await isPlayableTrackAllowed(ns, "99999", { now: t0 + 3_000, strict: true }), false);

  const first = await recordPlayableTrackIds(ns, ["1001", "1002", "0", "bad", null], { now: t0 + 3_000 });
  assert.equal(first, 2);

  store.record(["2001"], t0 + 3_100);

  assert.equal(await isPlayableTrackAllowed(ns, "0", { now: t0 + 3_200 }), true);
  assert.equal(await isPlayableTrackAllowed(ns, "0", { now: t0 + 3_200, strict: true }), false);
  assert.equal(await isPlayableTrackAllowed(ns, "1001", { now: t0 + 3_200 }), true);
  assert.equal(await isPlayableTrackAllowed(ns, "2001", { now: t0 + 6_000 }), true);
  assert.equal(await isPlayableTrackAllowed(ns, "99999", { now: t0 + 6_000 }), false);

  await recordPlayableTrackIds(ns, ["1001"], { now: t0 + 24 * 60 * 60 * 1000 });
  assert.equal(await isPlayableTrackAllowed(ns, "1002", { now: t0 + 3_000 + PLAYER_ALLOWLIST_TTL_MS + 1 }), false);
  assert.equal(await isPlayableTrackAllowed(ns, "1001", { now: t0 + 3_000 + PLAYER_ALLOWLIST_TTL_MS + 1 }), true);
});

test("进程内快照命中零 DO 查询，未命中在 2 秒冷却期内不重复打 DO，过冷却立即读回新切歌曲", async () => {
  resetAllowlistCacheForTest();
  const { ns, store, counts } = sqliteAllowlistNamespace();
  const t0 = 1_700_000_000_000;

  store.record(["1001"], t0);
  assert.equal(await isPlayableTrackAllowed(ns, "1001", { now: t0 + 100 }), true);
  assert.equal(counts().snapshotCalls, 1);

  assert.equal(await isPlayableTrackAllowed(ns, "1001", { now: t0 + 5_000 }), true);
  assert.equal(counts().snapshotCalls, 1);

  assert.equal(await isPlayableTrackAllowed(ns, "88888", { now: t0 + 5_100 }), false);
  assert.equal(counts().snapshotCalls, 2);
  assert.equal(await isPlayableTrackAllowed(ns, "77777", { now: t0 + 5_500 }), false);
  assert.equal(counts().snapshotCalls, 2);

  store.record(["3003"], t0 + 7_200);
  assert.equal(await isPlayableTrackAllowed(ns, "3003", { now: t0 + 7_300 }), true);
  assert.equal(counts().snapshotCalls, 3);
});
