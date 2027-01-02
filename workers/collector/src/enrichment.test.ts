import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import { catalogAlbumCacheKey } from "@shared/apple-catalog";
import { trackLookupCacheKey } from "@shared/apple-music";
import { motionArtworkCacheKey } from "@shared/motion-artwork";
import { parseAppleMusicUrl } from "@shared/motion-artwork-url";
import type { EnrichmentFollowUp, EnrichmentPatch } from "@shared/track-enrichment";
import type { LocalNowPlaying } from "@shared/types";

import { enrollEnrichmentTracks, enrichTrack, followUpTrack } from "./enrichment";
import type { Env } from "./env";
import { isPlayableTrackAllowed, resetAllowlistCacheForTest, type PlayerAllowlistNamespace } from "./player-allowlist";
import { installCollectorPorts } from "./ports";
import { bindEnv, unbindEnvForTests } from "./runtime";
import { MemoryKv } from "./testing/memory-kv";
import { sqliteAllowlistNamespace } from "./testing/sqlite-allowlist";

installCollectorPorts();

const LINK = "https://music.apple.com/cn/album/x/1500?i=1501";
const MOTION = { videoUrl: "https://mvod/x.m3u8", colors: null };
const music: LocalNowPlaying = {
  source: "apple-music", state: "playing", title: "First", artist: "Artist", album: null,
  trackId: null, artworkUrl: null, positionMs: 0, durationMs: 180_000, repeatOne: false, observedAt: 1,
};

const originalFetch = globalThis.fetch;
const originalWarn = console.warn;
let kv: MemoryKv;

beforeEach(() => {
  kv = new MemoryKv();
  resetAllowlistCacheForTest();
  globalThis.fetch = (async () => { throw new Error("network disabled"); }) as typeof fetch;
  console.warn = () => {};
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  console.warn = originalWarn;
  unbindEnvForTests();
});

async function seedFirst(): Promise<void> {
  await kv.put(`lyjwpage:${trackLookupCacheKey(music)}`, JSON.stringify({ link: LINK, artwork: null, id: "1500", songId: "1501", hasLyrics: false }));
  await kv.put(`lyjwpage:${motionArtworkCacheKey(parseAppleMusicUrl(LINK)!)}`, JSON.stringify({ hasMotion: true, ...MOTION }));
}

function envWith(
  patches: EnrichmentPatch[],
  commit = async (patch: EnrichmentPatch) => { patches.push(patch); return { applied: true }; },
  cronSlots?: PlayerAllowlistNamespace,
): Env {
  return bindEnv({
    APPLE_CACHE: kv.asKv(),
    CORE: { commitEnrichmentPatch: commit },
    ...(cronSlots ? { CRON_SLOTS: cronSlots } : {}),
  } as unknown as Env);
}

test("enrichTrack reads the catalog and motion artwork through APPLE_CACHE and marks every stage known", async () => {
  envWith([]);
  await seedFirst();
  const outcome = await enrichTrack(music, []);
  assert.deepEqual(
    [outcome?.enrichment.songId, outcome?.enrichment.motion, outcome?.catalogKnown, outcome?.motionKnown, outcome?.upcomingKnown],
    ["1501", MOTION, true, true, true],
  );
  assert.equal(await enrichTrack(null, []), null);
  assert.equal(await enrichTrack({ ...music, state: "stopped" }, []), null);
});

test("a stage that failed at write time is retried in the follow-up and the better result goes to the core", async () => {
  const patches: EnrichmentPatch[] = [];
  const env = envWith(patches);
  const outcome = await enrichTrack(music, []);
  assert.equal(outcome?.catalogKnown, false);

  await seedFirst();
  const followUp: EnrichmentFollowUp = { target: "mac", music, upcomingTracks: [], outcome: outcome! };
  await followUpTrack(env, followUp);
  assert.deepEqual(patches.map((patch) => [patch.target, patch.enrichment.songId, patch.enrichment.motion]), [["mac", "1501", MOTION]]);
});

test("a follow-up whose patch the core rejects only logs, so the caller's waitUntil never fails", async () => {
  const env = envWith([], async () => { throw new Error("core unavailable"); });
  const outcome = await enrichTrack(music, []);
  await seedFirst();
  await assert.doesNotReject(followUpTrack(env, { target: "homepod", music, upcomingTracks: [], outcome: outcome! }));
});

test("enrollEnrichmentTracks enrolls direct song/queue IDs and every track of the playing album into DO allowlist", async () => {
  const { ns } = sqliteAllowlistNamespace();
  const env = envWith([], undefined, ns);
  await seedFirst();
  await kv.put(
    `lyjwpage:${catalogAlbumCacheKey("1500", "cn")}`,
    JSON.stringify([
      { id: "1501", title: "First", artist: "Artist", album: "Album", durationMs: 180_000, artwork: null, storefront: "cn", enhancedHls: null },
      { id: "1502", title: "Second", artist: "Artist", album: "Album", durationMs: 190_000, artwork: null, storefront: "cn", enhancedHls: null },
      { id: "1503", title: "Third", artist: "Artist", album: "Album", durationMs: 200_000, artwork: null, storefront: "cn", enhancedHls: null },
    ]),
  );

  const outcome = await enrichTrack(music, []);
  assert.ok(outcome);
  await enrollEnrichmentTracks(env, { ...outcome.enrichment, upcomingSongIds: ["1999"] });

  assert.equal(await isPlayableTrackAllowed(ns, "1501", { strict: true }), true);
  assert.equal(await isPlayableTrackAllowed(ns, "1502", { strict: true }), true);
  assert.equal(await isPlayableTrackAllowed(ns, "1503", { strict: true }), true);
  assert.equal(await isPlayableTrackAllowed(ns, "1999", { strict: true }), true);
  assert.equal(await isPlayableTrackAllowed(ns, "9999", { strict: true }), false);
});

test("followUpTrack enrolls every track of a retried playing album into DO allowlist", async () => {
  const { ns } = sqliteAllowlistNamespace();
  const patches: EnrichmentPatch[] = [];
  const env = envWith(patches, undefined, ns);
  const outcome = await enrichTrack(music, []);
  assert.equal(outcome?.catalogKnown, false);

  await seedFirst();
  await kv.put(
    `lyjwpage:${catalogAlbumCacheKey("1500", "cn")}`,
    JSON.stringify([
      { id: "1501", title: "First", artist: "Artist", album: "Album", durationMs: 180_000, artwork: null, storefront: "cn", enhancedHls: null },
      { id: "1504", title: "Bonus", artist: "Artist", album: "Album", durationMs: 210_000, artwork: null, storefront: "cn", enhancedHls: null },
    ]),
  );

  await followUpTrack(env, { target: "mac", music, upcomingTracks: [], outcome: outcome! });

  assert.equal(patches.length, 1);
  assert.equal(await isPlayableTrackAllowed(ns, "1501", { strict: true }), true);
  assert.equal(await isPlayableTrackAllowed(ns, "1504", { strict: true }), true);
  assert.equal(await isPlayableTrackAllowed(ns, "8888", { strict: true }), false);
});
