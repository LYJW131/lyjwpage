import assert from "node:assert/strict";
import test from "node:test";

import {
  createTrackRowPreloader,
  isSaveDataEnabled,
  TRACK_HOVER_PRELOAD_DELAY_MS,
} from "./track-preload.ts";
import type { PlayerTrack } from "./web-player.ts";

function makeTrack(id: string, enhancedHls: string | null = `https://cdn.example/${id}/master.m3u8`): PlayerTrack {
  return {
    id,
    name: `Track ${id}`,
    artistName: "Artist",
    albumName: "Album",
    durationMs: 180_000,
    artworkUrl: null,
    url: null,
    hasLyrics: false,
    storefront: "cn",
    enhancedHls,
  };
}

function fakeTimers() {
  let nextId = 1;
  const pending = new Map<number, { fn: () => void; ms: number }>();
  return {
    setTimer: (fn: () => void, ms: number) => {
      const id = nextId++;
      pending.set(id, { fn, ms });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (handle: ReturnType<typeof setTimeout>) => {
      pending.delete(handle as unknown as number);
    },
    pendingCount: () => pending.size,
    delays: () => Array.from(pending.values()).map((entry) => entry.ms),
    flushAll: () => {
      const entries = Array.from(pending.entries());
      pending.clear();
      for (const [, entry] of entries) entry.fn();
    },
  };
}

test("isSaveDataEnabled 读取 navigator.connection.saveData 并在缺失时返回 false", () => {
  assert.equal(isSaveDataEnabled({ connection: { saveData: true } }), true);
  assert.equal(isSaveDataEnabled({ connection: { saveData: false } }), false);
  assert.equal(isSaveDataEnabled({ connection: null }), false);
  assert.equal(isSaveDataEnabled(null), false);
});

test("桌面端 mouse 悬停走 150ms 防抖，移开或切换行时清旧定时器", () => {
  const timers = fakeTimers();
  const preloaded: string[] = [];
  const preloader = createTrackRowPreloader({
    onPreload: (track) => preloaded.push(track.id),
    isSaveData: () => false,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  const t1 = makeTrack("101");
  const t2 = makeTrack("102");

  preloader.onPointerEnter(t1, "mouse", false);
  assert.equal(timers.pendingCount(), 1);
  assert.deepEqual(timers.delays(), [TRACK_HOVER_PRELOAD_DELAY_MS]);
  assert.equal(preloaded.length, 0);

  preloader.onPointerLeave();
  assert.equal(timers.pendingCount(), 0);
  timers.flushAll();
  assert.equal(preloaded.length, 0);

  preloader.onPointerEnter(t1, "mouse", false);
  preloader.onPointerEnter(t2, "mouse", false);
  assert.equal(timers.pendingCount(), 1);
  timers.flushAll();
  assert.deepEqual(preloaded, ["102"]);

  preloader.onPointerEnter(t1, "touch", false);
  assert.equal(timers.pendingCount(), 0);
  assert.deepEqual(preloaded, ["102"]);
});

test("移动端非 mouse 按下立即抢跑预取，mouse 按下只清防抖不重发", () => {
  const timers = fakeTimers();
  const preloaded: string[] = [];
  const preloader = createTrackRowPreloader({
    onPreload: (track) => preloaded.push(track.id),
    isSaveData: () => false,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  const t1 = makeTrack("201");
  const t2 = makeTrack("202");

  preloader.onPointerEnter(t1, "mouse", false);
  assert.equal(timers.pendingCount(), 1);
  preloader.onPointerDown(t1, "mouse", false);
  assert.equal(timers.pendingCount(), 0);
  assert.deepEqual(preloaded, []);

  preloader.onPointerDown(t2, "touch", false);
  assert.deepEqual(preloaded, ["202"]);

  preloader.onPointerDown(t1, "pen", false);
  assert.deepEqual(preloaded, ["202", "201"]);
});

test("省流模式、当前曲目、缺 enhancedHls 或卸载取消时均跳过预取", () => {
  const timers = fakeTimers();
  const preloaded: string[] = [];
  let saveData = true;
  const preloader = createTrackRowPreloader({
    onPreload: (track) => preloaded.push(track.id),
    isSaveData: () => saveData,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  const t1 = makeTrack("301");
  const noHls = makeTrack("302", null);

  preloader.onPointerEnter(t1, "mouse", false);
  preloader.onPointerDown(t1, "touch", false);
  assert.equal(timers.pendingCount(), 0);
  assert.deepEqual(preloaded, []);

  saveData = false;
  preloader.onPointerEnter(t1, "mouse", true);
  preloader.onPointerDown(t1, "touch", true);
  preloader.onPointerEnter(noHls, "mouse", false);
  preloader.onPointerDown(noHls, "touch", false);
  assert.equal(timers.pendingCount(), 0);
  assert.deepEqual(preloaded, []);

  preloader.onPointerEnter(t1, "mouse", false);
  assert.equal(timers.pendingCount(), 1);
  preloader.cancel();
  assert.equal(timers.pendingCount(), 0);
});
