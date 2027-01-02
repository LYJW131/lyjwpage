import assert from "node:assert/strict";
import test from "node:test";

import { installAppleCache, type AppleCacheKv } from "@shared/apple-cache";
import { LISTENING_ELSEWHERE_HOLD_MS } from "@shared/limits";
import { LISTENING_TRACE_JITTER_MS, LISTENING_TRACE_LAG_MS } from "@shared/pulse-listening";
import { withRequestState } from "@shared/request-state";
import { FakeStorage, installTestStorage } from "@shared/testing/fake-storage";

import { isPlayableTrackAllowed, resetAllowlistCacheForTest } from "../player-allowlist";
import { sqliteAllowlistNamespace } from "../testing/sqlite-allowlist";
import { ACTIVE_FOLLOW_MS, ACTIVE_HOLD_MS, ACTIVE_POLL_MS, appleRecentDue, assemble, followRecentTracks, IDLE_EVERY_MINUTES, maskOwnerName, nextPollAt, OWNER_ALIAS, prewarmRecentCatalogAndAllowlist } from "./apple-recent";

const MINUTE = 60_000;
const BOUNDARY = 29_000_000 * MINUTE;

test("闲档只在整 5 分钟拉，列表刚变过就每分钟拉，超出保持期回闲档", () => {
  assert.equal(IDLE_EVERY_MINUTES, 5);
  assert.equal(appleRecentDue(BOUNDARY, undefined), true);
  assert.equal(appleRecentDue(BOUNDARY + MINUTE, undefined), false);
  assert.equal(appleRecentDue(BOUNDARY + MINUTE, BOUNDARY), true);
  assert.equal(appleRecentDue(BOUNDARY + 3 * MINUTE, BOUNDARY + MINUTE), true);
  assert.equal(appleRecentDue(BOUNDARY + 11 * MINUTE, BOUNDARY), false);
  assert.equal(appleRecentDue(BOUNDARY + ACTIVE_HOLD_MS - MINUTE, BOUNDARY), true);
});

function fakeIo(replies: ({ traced: boolean; nextBy?: number } | Error)[], start: number) {
  let now = start;
  const polledAt: number[] = [];
  return {
    polledAt,
    io: {
      clock: () => now,
      wait: async (ms: number) => { now += ms; },
      poll: async () => {
        polledAt.push(now - BOUNDARY);
        const reply = replies.shift() ?? { traced: false };
        if (reply instanceof Error) throw reply;
        return reply;
      },
    },
  };
}

test("活跃档在这一响里接着每 15 秒拉一次，最后一次在下一响之前开始", async () => {
  const { io, polledAt } = fakeIo([], BOUNDARY + 2_000);
  const result = await followRecentTracks(io, { polledAt: BOUNDARY + 1_000, until: BOUNDARY + ACTIVE_FOLLOW_MS });
  assert.equal(ACTIVE_POLL_MS, 15_000);
  assert.deepEqual(polledAt, [16_000, 31_000, 46_000]);
  assert.deepEqual(result, { polls: 3, traced: 0 });
});

test("下一首该上榜的时刻早于下一次拉就提前到那一刻，拉过了不再追", async () => {
  const { io, polledAt } = fakeIo([{ traced: true, nextBy: BOUNDARY + 24_000 }], BOUNDARY + 2_000);
  const result = await followRecentTracks(io, { polledAt: BOUNDARY + 1_000, nextBy: BOUNDARY + 70_000, until: BOUNDARY + ACTIVE_FOLLOW_MS });
  assert.deepEqual(polledAt, [16_000, 24_000, 39_000, 54_000]);
  assert.deepEqual(result, { polls: 4, traced: 1 });
  assert.equal(nextPollAt(BOUNDARY, BOUNDARY + 1_000), BOUNDARY + 3_000, "紧挨着上一次的也隔开几秒");
  assert.equal(nextPollAt(BOUNDARY, BOUNDARY - 1_000), BOUNDARY + ACTIVE_POLL_MS, "已经过去的不算");
});

test("醒来时钟没走也按计划时刻排下一次，不会一次接一次地拉", async () => {
  const frozen = BOUNDARY + 2_000;
  let polls = 0;
  const result = await followRecentTracks({
    clock: () => frozen,
    wait: async () => {},
    poll: async () => { polls += 1; return { traced: false }; },
  }, { polledAt: BOUNDARY + 1_000, until: BOUNDARY + ACTIVE_FOLLOW_MS });
  assert.equal(polls, 3);
  assert.deepEqual(result, { polls: 3, traced: 0 });
});

test("接着拉的某一次失败就停在这一响", async () => {
  const { io, polledAt } = fakeIo([{ traced: false }, new Error("Apple Music 返回 503")], BOUNDARY + 2_000);
  const result = await followRecentTracks(io, { polledAt: BOUNDARY + 1_000, until: BOUNDARY + ACTIVE_FOLLOW_MS });
  assert.deepEqual(polledAt, [16_000, 31_000]);
  assert.deepEqual(result, { polls: 1, traced: 0, error: "Apple Music 返回 503" });
});

test("推断的那首放完后留着的时长盖得住上榜滞后、抖动和一次活跃档拉取", () => {
  assert.ok(LISTENING_ELSEWHERE_HOLD_MS >= LISTENING_TRACE_LAG_MS + LISTENING_TRACE_JITTER_MS + ACTIVE_POLL_MS);
});

test("真名在署名、标题和链接 slug 里都换成站名，其余字段原样", () => {
  const owner = "张三丰";
  const station = `https://music.apple.com/cn/station/${encodeURIComponent(`${owner}的电台`)}/ra.u-1`;
  const masked = maskOwnerName({
    items: [
      { id: "pl.u-1", title: "心血来潮", artist: owner, link: null, durationMs: null, palette: ["#bc5692"] },
      { id: "pl.rp-1", title: "音乐回忆 2025", artist: `${owner}的 Apple Music`, link: null, durationMs: 1 },
      { id: "ra.u-1", title: `${owner}的电台`, artist: "", link: station, durationMs: null },
    ],
    container: { id: "pl.u-1", tracks: [{ id: "t", title: "群青", artist: "YOASOBI" }] },
  }, owner);
  assert.equal(JSON.stringify(masked).includes(owner), false);
  assert.equal(JSON.stringify(masked).includes(encodeURIComponent(owner)), false);
  assert.deepEqual(masked.items.map((item) => [item.title, item.artist]), [
    ["心血来潮", OWNER_ALIAS],
    ["音乐回忆 2025", `${OWNER_ALIAS}的 Apple Music`],
    [`${OWNER_ALIAS}的电台`, ""],
  ]);
  assert.equal(masked.items[2]?.link, `https://music.apple.com/cn/station/${OWNER_ALIAS}${encodeURIComponent("的电台")}/ra.u-1`);
  assert.deepEqual(masked.items[0]?.palette, ["#bc5692"]);
  assert.deepEqual(masked.container, { id: "pl.u-1", tracks: [{ id: "t", title: "群青", artist: "YOASOBI" }] });
});

test("自建歌单的资料库封面短暂缺失只短存，资料库恢复后很快自愈，命中后仍按长 TTL 缓存", async (t) => {
  installTestStorage(new FakeStorage());
  t.mock.timers.enable({ apis: ["Date"], now: BOUNDARY });
  const originalFetch = globalThis.fetch;
  const coverUrl = "https://store-035.blobstore.apple.com/sq-mq-us-035-000002/fe/6a/8e/cover";
  let libraryCoverReady = false;
  let libraryCalls = 0;

  globalThis.fetch = (async (input) => {
    const url = String(input);
    if (url.includes("/v1/me/recent/played")) {
      return Response.json({
        data: [{
          id: "pl.u-76oNl2mTW9rm6ZG",
          href: "/v1/catalog/cn/playlists/pl.u-76oNl2mTW9rm6ZG",
          attributes: {
            name: "🥹🤩🥳",
            curatorName: OWNER_ALIAS,
            url: "https://music.apple.com/cn/playlist/pl.u-76oNl2mTW9rm6ZG",
          },
        }],
      });
    }
    if (url.includes("include=library")) {
      libraryCalls += 1;
      return Response.json({
        data: [
          libraryCoverReady
            ? { relationships: { library: { data: [{ attributes: { artwork: { url: coverUrl } } }] } } }
            : { id: "pl.u-76oNl2mTW9rm6ZG" },
        ],
      });
    }
    if (url.includes("include=tracks")) {
      return Response.json({ data: [{ relationships: { tracks: { data: [] } } }] });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;

  try {
    const credentials = { webToken: "web", userToken: "user" };
    const first = await assemble(credentials);
    assert.equal(first.items[0]?.artwork, null);
    assert.equal(libraryCalls, 1);

    t.mock.timers.tick(MINUTE);
    const cachedMiss = await assemble(credentials);
    assert.equal(cachedMiss.items[0]?.artwork, null);
    assert.equal(libraryCalls, 1, "短缓存窗口内不重复打上游");

    libraryCoverReady = true;
    t.mock.timers.tick(10 * MINUTE);
    const healed = await assemble(credentials);
    assert.equal(healed.items[0]?.artwork, coverUrl);
    assert.equal(libraryCalls, 2);

    t.mock.timers.tick(60 * MINUTE);
    const cachedHit = await assemble(credentials);
    assert.equal(cachedHit.items[0]?.artwork, coverUrl);
    assert.equal(libraryCalls, 2, "命中封面仍走 12 小时缓存");
  } finally {
    globalThis.fetch = originalFetch;
    installTestStorage(null);
  }
});

test("prewarmRecentCatalogAndAllowlist 预热公开目录及最近单曲所属专辑并写入 DO 白名单", async () => {
  resetAllowlistCacheForTest();
  const { ns } = sqliteAllowlistNamespace();
  const store = new Map<string, string>();
  store.set("lyjwpage:apple-web-token", JSON.stringify({ token: "web-tok", expiresAt: Date.now() + 3_600_000 }));
  const kv: AppleCacheKv = {
    get: async (key) => store.get(key) ?? null,
    put: async (key, value) => { store.set(key, value); },
    delete: async (key) => { store.delete(key); },
  };
  installAppleCache(() => kv);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input) => {
    const url = String(input);
    if (url.includes("/v1/catalog/jp/albums/9001/tracks")) {
      return Response.json({
        data: [{
          id: "10001",
          attributes: {
            name: "Track 1",
            artistName: "Artist",
            albumName: "Album",
            durationInMillis: 180_000,
            extendedAssetUrls: { enhancedHls: "https://cdn.example/10001.m3u8" },
          },
        }],
      });
    }
    if (url.includes("/v1/catalog/cn/songs?ids=10003&relate=albums")) {
      return Response.json({
        data: [{
          id: "10003",
          attributes: { name: "T3", artistName: "A", albumName: "Elsewhere Album", url: "https://music.apple.com/cn/album/elsewhere/9002?i=10003" },
          relationships: { albums: { data: [{ id: "9002", attributes: { name: "Elsewhere Album", artistName: "A", url: "https://music.apple.com/cn/album/elsewhere/9002" } }] } },
        }],
      });
    }
    if (url.includes("/v1/catalog/cn/albums/9002/tracks")) {
      return Response.json({
        data: [
          { id: "10003", attributes: { name: "T3", artistName: "A", albumName: "Elsewhere Album", durationInMillis: 180_000 } },
          { id: "10004", attributes: { name: "T4", artistName: "A", albumName: "Elsewhere Album", durationInMillis: 190_000 } },
        ],
      });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  try {
    const recorded = await withRequestState(() =>
      prewarmRecentCatalogAndAllowlist(
        { APPLE_CACHE: kv, CRON_SLOTS: ns },
        [{
          id: "9001",
          title: "Album",
          artist: "Artist",
          artwork: null,
          link: "https://music.apple.com/jp/album/album/9001",
          palette: [],
          durationMs: null,
        }],
        { id: "9001", tracks: [{ id: "10002", songId: "10002", title: "T2", artist: "A", durationMs: null, artworkUrl: null }] },
        [{ id: "10003", songId: "10003", title: "T3", artist: "A", album: null }],
      ),
    );
    assert.equal(recorded, 4);
    assert.equal(await isPlayableTrackAllowed(ns, "10001"), true);
    assert.equal(await isPlayableTrackAllowed(ns, "10002"), true);
    assert.equal(await isPlayableTrackAllowed(ns, "10003"), true);
    assert.equal(await isPlayableTrackAllowed(ns, "10004"), true);
    assert.equal(await isPlayableTrackAllowed(ns, "99999"), false);
  } finally {
    globalThis.fetch = originalFetch;
    installAppleCache(null);
  }
});
