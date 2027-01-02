import { lookupTrack, trackLookupFallback, type TrackLookup } from "@shared/apple-music";
import { normalizeForMatch } from "@shared/apple-music-lookup";
import { resolveLyrics } from "@shared/lyrics";
import { resolveMotionArtwork } from "@shared/motion-artwork";
import { parseAppleMusicUrl } from "@shared/motion-artwork-url";
import type { NowListeningCandidate } from "@shared/now-listening";
import type { PlayingQueueTrack } from "@shared/playing-queue";
import type { ListeningItem, LocalNowPlaying, TrackMotion } from "@shared/types";

// 上报只带本地播放信息；目录字段在写入时补全并随状态落库，读取与推送只读存好的这份。
export type TrackEnrichment = {
  trackKey: string;
  id: string | null;
  link: string | null;
  songId: string | null;
  artwork: string | null;
  hasLyrics: boolean;
  upcomingSongIds: string[];
  motion: TrackMotion | null;
  enhancedHls?: string | null;
  storefront?: string | null;
  upcomingEnhancedHls?: Record<string, string>;
};

// 写入路径每段各自限时，上报器在等回执。目录查询最多串行 4 次 Apple 请求（3 个搜索词 + 1 次单曲详情）；
// 必需的目录查询与队列后两首并行，动态封面排在目录之后，最坏耗时是目录加动态封面两段之和。
export const CATALOG_TIMEOUT_MS = 2_000;
export const UPCOMING_TIMEOUT_MS = 2_000;
export const MOTION_TIMEOUT_MS = 2_000;
// 回执之后在 waitUntil 里跑，没人在等；目录加动态封面两段之和须留在 waitUntil 的 30 秒上限里，歌词预热与补写并行。
export const RETRY_TIMEOUT_MS = 8_000;
export const LYRICS_PREWARM_TIMEOUT_MS = 10_000;

export type EnrichmentBudget = { catalogMs: number; upcomingMs: number; motionMs: number };
export const WRITE_BUDGET: EnrichmentBudget = { catalogMs: CATALOG_TIMEOUT_MS, upcomingMs: UPCOMING_TIMEOUT_MS, motionMs: MOTION_TIMEOUT_MS };
export const RETRY_BUDGET: EnrichmentBudget = { catalogMs: RETRY_TIMEOUT_MS, upcomingMs: RETRY_TIMEOUT_MS, motionMs: RETRY_TIMEOUT_MS };

type TrackIdentity = Pick<LocalNowPlaying, "title" | "artist" | "album">;

export function trackKeyOf(track: TrackIdentity): string {
  return [track.title, track.artist, track.album].map(normalizeForMatch).join("|");
}

export function upcomingKeyOf(tracks: readonly PlayingQueueTrack[]): string {
  return JSON.stringify(tracks.map(trackKeyOf));
}

export function playableMusic(music: LocalNowPlaying | null | undefined): music is LocalNowPlaying {
  return Boolean(music && music.state !== "stopped" && music.title);
}

const TIMED_OUT = Symbol("timed out");

// 超时或失败打一条 warn 并返回 undefined（结果未知），与查过确定的结论区分开。
async function stage<T>(name: string, subject: string | null, timeoutMs: number, run: () => Promise<T>): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      run(),
      new Promise<typeof TIMED_OUT>((resolve) => { timer = setTimeout(() => resolve(TIMED_OUT), timeoutMs); }),
    ]);
    if (result !== TIMED_OUT) return result;
    console.warn("[enrichment]", name, "timed out", `${timeoutMs}ms`, subject);
  } catch (error) {
    console.warn("[enrichment]", name, "failed", subject, error instanceof Error ? error.message : String(error));
  } finally {
    clearTimeout(timer);
  }
  return undefined;
}

// undefined 表示这次没查出结果（失败或超时），null 表示确定没有动态封面。
export async function resolveMotion(link: string | null, title: string | null, timeoutMs = MOTION_TIMEOUT_MS): Promise<TrackMotion | null | undefined> {
  const parsed = link ? parseAppleMusicUrl(link) : null;
  if (!parsed) return null;
  const result = await stage("motion", title, timeoutMs, () => resolveMotionArtwork(parsed));
  if (!result) return undefined;
  return result.hasMotion && result.videoUrl ? { videoUrl: result.videoUrl, colors: result.colors } : null;
}

export type EnrichmentOutcome = {
  enrichment: TrackEnrichment;
  catalogKnown: boolean;
  upcomingKnown: boolean;
  motionKnown: boolean;
};

async function enrich(
  music: LocalNowPlaying,
  upcomingTracks: readonly PlayingQueueTrack[],
  budget: EnrichmentBudget,
): Promise<EnrichmentOutcome> {
  const [found, ahead] = await Promise.all([
    stage("catalog", music.title, budget.catalogMs, () => lookupTrack(music)),
    Promise.all(upcomingTracks.map((track) => stage("upcoming", track.title, budget.upcomingMs, () => lookupTrack(track)))),
  ]);
  const lookup: TrackLookup = found ?? trackLookupFallback(music);
  const motion = lookup.songId ? await resolveMotion(lookup.link, music.title, budget.motionMs) : null;
  const upcomingEnhancedHls: Record<string, string> = {};
  for (const hit of ahead) {
    if (hit?.songId && hit.enhancedHls) upcomingEnhancedHls[hit.songId] = hit.enhancedHls;
  }
  const hasUpcomingHls = Object.keys(upcomingEnhancedHls).length > 0;
  return {
    enrichment: {
      trackKey: trackKeyOf(music),
      id: lookup.id,
      link: lookup.link || null,
      songId: lookup.songId,
      artwork: lookup.artwork,
      hasLyrics: lookup.hasLyrics,
      upcomingSongIds: ahead.flatMap((hit) => (hit?.songId ? [hit.songId] : [])),
      motion: motion ?? null,
      ...(lookup.enhancedHls ? { enhancedHls: lookup.enhancedHls } : {}),
      ...(lookup.storefront ? { storefront: lookup.storefront } : {}),
      ...(hasUpcomingHls ? { upcomingEnhancedHls } : {}),
    },
    catalogKnown: found !== undefined,
    upcomingKnown: ahead.every((hit) => hit !== undefined),
    motionKnown: motion !== undefined,
  };
}

// 任何一段失败或超时都不阻止状态落库：没查到的部分存成未补全，由回执后的重试补写（catalogKnown / upcomingKnown / motionKnown）。
export async function enrichTrackOutcome(
  music: LocalNowPlaying | null | undefined,
  upcomingTracks: readonly PlayingQueueTrack[] = [],
  budget: EnrichmentBudget = WRITE_BUDGET,
): Promise<EnrichmentOutcome | null> {
  if (!playableMusic(music)) return null;
  return enrich(music, upcomingTracks, budget);
}

export async function enrichTrack(
  music: LocalNowPlaying | null | undefined,
  upcomingTracks: readonly PlayingQueueTrack[] = [],
  budget: EnrichmentBudget = WRITE_BUDGET,
): Promise<TrackEnrichment | null> {
  return (await enrichTrackOutcome(music, upcomingTracks, budget))?.enrichment ?? null;
}

export async function prewarmLyrics(enrichment: TrackEnrichment | null, title: string | null): Promise<void> {
  const songId = enrichment?.hasLyrics ? enrichment.songId : null;
  if (songId) await stage("lyrics", title, LYRICS_PREWARM_TIMEOUT_MS, () => resolveLyrics(songId));
}

// upcomingSongIds 属于算它时的那份队列，同一首歌期间队列可以变：queueMatches 为假（不是同一份队列）时不动已存的队列 ID。
export function mergeEnrichment(
  stored: TrackEnrichment | null | undefined,
  next: TrackEnrichment,
  queueMatches: boolean,
): TrackEnrichment | null {
  const same = stored?.trackKey === next.trackKey ? stored : null;
  if (!same) {
    if (!next.songId) return null;
    if (queueMatches) return next;
    const stripped = { ...next, upcomingSongIds: [] };
    delete stripped.upcomingEnhancedHls;
    return stripped;
  }
  const catalog = next.songId && (!same.songId || (!same.enhancedHls && next.enhancedHls)) ? next : same;
  const motion = catalog === same && same.songId === next.songId && !same.motion && next.motion ? next.motion : catalog.motion;
  const useNextUpcoming = queueMatches && next.upcomingSongIds.length > same.upcomingSongIds.length;
  const upcomingSongIds = useNextUpcoming ? next.upcomingSongIds : same.upcomingSongIds;
  const upcomingEnhancedHls = useNextUpcoming ? next.upcomingEnhancedHls : same.upcomingEnhancedHls;
  if (
    catalog === same &&
    motion === same.motion &&
    upcomingSongIds === same.upcomingSongIds &&
    upcomingEnhancedHls === same.upcomingEnhancedHls
  ) {
    return null;
  }
  const result: TrackEnrichment = { ...catalog, motion, upcomingSongIds };
  if (upcomingEnhancedHls) result.upcomingEnhancedHls = upcomingEnhancedHls;
  else delete result.upcomingEnhancedHls;
  return result;
}

export type EnrichmentTarget = "mac" | "homepod" | "player";
// upcomingKey 是 enrichment.upcomingSongIds 所查的那份队列（upcomingKeyOf），写回时与已存的队列比对。
export type EnrichmentPatch = { target: EnrichmentTarget; enrichment: TrackEnrichment; upcomingKey: string };

export type EnrichmentFollowUp = {
  target: EnrichmentTarget;
  music: LocalNowPlaying;
  upcomingTracks: PlayingQueueTrack[];
  outcome: EnrichmentOutcome;
};

// 回执之后跑：歌词预热；写入时有段没查出结果就整份重查一次，比写入时那份多查到东西才交给 commit 补写。
// 必须在新的请求状态里调用：apple-cache 按请求记住失败，同一请求里重试会直接拿到上次的错误。
export async function followUpEnrichment(
  followUp: EnrichmentFollowUp,
  commit: (patch: EnrichmentPatch) => Promise<void>,
): Promise<void> {
  const { target, music, upcomingTracks, outcome } = followUp;
  if (outcome.catalogKnown && outcome.upcomingKnown && outcome.motionKnown) {
    await prewarmLyrics(outcome.enrichment, music.title);
    return;
  }
  const retried = (await enrichTrackOutcome(music, upcomingTracks, RETRY_BUDGET))?.enrichment ?? null;
  const merged = retried && mergeEnrichment(outcome.enrichment, retried, true);
  await Promise.all([
    prewarmLyrics(merged || outcome.enrichment, music.title),
    merged ? commit({ target, enrichment: retried, upcomingKey: upcomingKeyOf(upcomingTracks) }) : null,
  ]);
}

// 首项是没在播放时的主图，只给它补动态封面；查不出结果时 motion 留 undefined，由提交侧沿用已存的那份。
export async function enrichRecentlyPlayed(items: ListeningItem[]): Promise<ListeningItem[]> {
  const [first, ...rest] = items;
  if (!first) return items;
  return [{ ...first, motion: await resolveMotion(first.link, first.title) }, ...rest];
}

// 同一曲目这次目录没查到（失败、超时）时沿用已存的目录与动态封面，不让一次失败抹掉卡片的链接与封面；
// 队列 ID 跟本次上报的队列走，只有队列没变且已存的查出更多时才沿用。
export function keepEnrichment(
  music: LocalNowPlaying | null | undefined,
  next: TrackEnrichment | null | undefined,
  previous: TrackEnrichment | null | undefined,
  queueMatches: boolean,
): TrackEnrichment | null {
  if (!playableMusic(music)) return next ?? null;
  const same = previous?.trackKey === trackKeyOf(music) ? previous : null;
  if (!next) return same?.songId ? same : null;
  if (!same) return next;
  const catalog = next.songId || !same.songId ? next : same;
  const useSameUpcoming = queueMatches && same.upcomingSongIds.length > next.upcomingSongIds.length;
  const upcomingSongIds = useSameUpcoming ? same.upcomingSongIds : next.upcomingSongIds;
  const upcomingEnhancedHls = useSameUpcoming ? same.upcomingEnhancedHls : next.upcomingEnhancedHls;
  const enhancedHls = catalog.enhancedHls ?? same.enhancedHls;
  const storefront = catalog.storefront ?? same.storefront;
  if (
    catalog === next &&
    upcomingSongIds === next.upcomingSongIds &&
    upcomingEnhancedHls === next.upcomingEnhancedHls &&
    enhancedHls === next.enhancedHls &&
    storefront === next.storefront
  ) {
    return next;
  }
  const result: TrackEnrichment = { ...catalog, upcomingSongIds };
  if (enhancedHls) result.enhancedHls = enhancedHls;
  else delete result.enhancedHls;
  if (storefront) result.storefront = storefront;
  else delete result.storefront;
  if (upcomingEnhancedHls) result.upcomingEnhancedHls = upcomingEnhancedHls;
  else delete result.upcomingEnhancedHls;
  return result;
}

export function candidateFrom(
  music: LocalNowPlaying | null | undefined,
  receivedAt: number,
  enrichment: TrackEnrichment | null | undefined,
): NowListeningCandidate | null {
  if (!playableMusic(music)) return null;
  const known = enrichment && enrichment.trackKey === trackKeyOf(music) ? enrichment : null;
  return {
    music: known?.artwork ? { ...music, artworkUrl: known.artwork } : music,
    receivedAt,
    id: known?.id ?? null,
    link: known?.link ?? null,
    songId: known?.songId ?? null,
    upcomingSongIds: known?.upcomingSongIds ?? [],
    hasLyrics: known?.hasLyrics ?? false,
    motion: known?.motion ?? null,
    ...(known?.enhancedHls ? { enhancedHls: known.enhancedHls } : {}),
    ...(known?.storefront ? { storefront: known.storefront } : {}),
    ...(known?.upcomingEnhancedHls ? { upcomingEnhancedHls: known.upcomingEnhancedHls } : {}),
  };
}
