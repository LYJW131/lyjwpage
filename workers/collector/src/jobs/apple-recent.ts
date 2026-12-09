import {
  appleFetchRaw,
  appleStorefront,
  resolveCredentials,
  type Credentials,
} from "@shared/apple-music";
import { readAppleMusicCredentials } from "@shared/apple-music-auth";
import { cached, get, put } from "@shared/cache";
import { enrichRecentlyPlayed } from "@shared/track-enrichment";
import type { ListeningItem, PlayingContainer, RecentTrack } from "@shared/types";
import { setTimeout as sleep } from "node:timers/promises";

import { explain, ok, settings, skipMissing, type Job } from "../job";
import { epochMinute } from "../schedule";


// 上游硬限制此数量，增加 limit 会直接返回 400。
const RECENT_LIMIT = 10;
const RECENT_TRACKS_LIMIT = 10;
const RECENT_TRACK_TYPES = "songs,library-songs";
const MAX_TRACK_PAGES = 5;
const PLAYABLE_TRACK_TYPES = new Set(["songs", "library-songs"]);
// 资料库封面是预签名 URL，缓存期限必须短于签名有效期并留出分发余量。
const LIBRARY_ARTWORK_TTL_MS = 12 * 60 * 60 * 1000;
// 资料库服务抖动时 catalog 的 include=library 仍会回 200 但缺 relationships.library，空结果短存以便自愈。
const LIBRARY_ARTWORK_MISS_TTL_MS = 10 * 60 * 1000;
// 资料库歌单的曲目封面同样是预签名 URL。
const CONTAINER_TTL_MS = LIBRARY_ARTWORK_TTL_MS;
const USER_PLAYLIST_PREFIX = "pl.u-";

// 列表只说明两次刷新之间变过：闲时按 Pulse 的 5 分钟桶拉；列表一变就进活跃档，每分钟这一响里接着每 ACTIVE_POLL_MS
// 再拉一次歌曲列表，换歌最多晚这么久被看见，窗口也窄到这么宽。ACTIVE_HOLD_MS 内没再变化才回闲档。
export const IDLE_EVERY_MINUTES = 5;
export const ACTIVE_HOLD_MS = 10 * 60 * 1000;
export const ACTIVE_POLL_MS = 15_000;
// 一响里最后一次拉要在这之前开始，不和下一响叠在一起。
export const ACTIVE_FOLLOW_MS = 55_000;
// StateCore 回的 nextBy 早于下一次拉就提前到那一刻拉，接着放的下一首一上榜就被看见；离上一次拉至少隔这么久。
const ANCHOR_MIN_GAP_MS = 3_000;
const LAST_CHANGE_KEY = "apple-recent:last-change";

function appleRecentActive(now: number, lastChangeAt: number | undefined): boolean {
  return lastChangeAt !== undefined && now - lastChangeAt < ACTIVE_HOLD_MS;
}

export function appleRecentDue(now: number, lastChangeAt: number | undefined): boolean {
  return epochMinute(now) % IDLE_EVERY_MINUTES === 0 || appleRecentActive(now, lastChangeAt);
}

export function nextPollAt(polledAt: number, nextBy: number | undefined): number {
  const periodic = polledAt + ACTIVE_POLL_MS;
  return nextBy !== undefined && nextBy > polledAt ? Math.min(periodic, Math.max(nextBy, polledAt + ANCHOR_MIN_GAP_MS)) : periodic;
}

// Apple 在自己的歌单署名、「音乐回忆」署名、个人电台的标题和链接 slug 里写的是 Apple ID 上的中文真名，出站前一律换成 OWNER_ALIAS。
// 真名只放在 Secret APPLE_MUSIC_OWNER_NAME，不进代码；按字符串整体替换，新冒出来的字段也盖得住。
export const OWNER_ALIAS = "LYJW";

export function maskOwnerName<T>(value: T, ownerName: string): T {
  const forms = [ownerName, encodeURIComponent(ownerName)];
  const mask = (input: unknown): unknown => {
    if (typeof input === "string") return forms.reduce((text, form) => text.replaceAll(form, OWNER_ALIAS), input);
    if (Array.isArray(input)) return input.map(mask);
    if (input && typeof input === "object") return Object.fromEntries(Object.entries(input).map(([key, field]) => [key, mask(field)]));
    return input;
  };
  return mask(value) as T;
}

type TracksReply = { traced: boolean; nextBy?: number };

// 接着拉的某一次失败就停在这一响：下一响的头一次照常拉，持续的故障由它报出来。
// Worker 里的时钟只在 I/O 之后前进，醒来时读到的可能还是睡前的时刻；按计划时刻兜底，否则会一次接一次地拉。
export async function followRecentTracks(
  io: { poll: () => Promise<TracksReply>; wait: (ms: number) => Promise<void>; clock: () => number },
  start: { polledAt: number; nextBy?: number; until: number },
): Promise<{ polls: number; traced: number; error?: string }> {
  let { polledAt, nextBy } = start;
  let polls = 0, traced = 0;
  for (let at = nextPollAt(polledAt, nextBy); at <= start.until; at = nextPollAt(polledAt, nextBy)) {
    await io.wait(Math.max(0, at - io.clock()));
    polledAt = Math.max(at, io.clock());
    try {
      const reply = await io.poll();
      polls += 1;
      nextBy = reply.nextBy;
      if (reply.traced) traced += 1;
    } catch (error) {
      return { polls, traced, error: explain(error) };
    }
  }
  return { polls, traced };
}

type AppleArtwork = {
  url?: string;
  bgColor?: string;
  textColor1?: string;
  textColor2?: string;
  textColor3?: string;
  textColor4?: string;
};

type AppleResource = {
  id?: string;
  type?: string;
  href?: string;
  attributes?: {
    name?: string;
    artistName?: string;
    curatorName?: string;
    url?: string;
    artwork?: AppleArtwork;
    playParams?: { id?: string };
  };
};

type AppleTrack = {
  id?: string;
  type?: string;
  attributes?: {
    name?: string;
    artistName?: string;
    albumName?: string;
    durationInMillis?: number;
    artwork?: { url?: string };
    playParams?: { catalogId?: string };
  };
};

type TrackPage = {
  data?: AppleTrack[];
  next?: string;
};

type ContainerDetail = {
  relationships?: { tracks?: TrackPage };
};

type CatalogPlaylistWithLibrary = {
  relationships?: {
    library?: { data?: Array<{ attributes?: { artwork?: { url?: string } } }> };
  };
};

async function appleFetchList<T>(url: string, credentials: Credentials): Promise<T[]> {
  const json = await appleFetchRaw<{ data?: T[] }>(url, credentials);
  return Array.isArray(json?.data) ? json.data : [];
}

export function artworkPalette(artwork?: AppleArtwork): string[] {
  if (!artwork) return [];
  return [
    artwork.bgColor,
    artwork.textColor1,
    artwork.textColor2,
    artwork.textColor3,
    artwork.textColor4,
  ]
    .filter((value): value is string => typeof value === "string" && /^[0-9a-f]{6}$/i.test(value))
    .map((value) => `#${value}`);
}

async function libraryPlaylistCover(id: string, credentials: Credentials): Promise<string | null> {
  if (!id.startsWith(USER_PLAYLIST_PREFIX)) return null;
  try {
    const url = await cached(
      `apple-music:library-art:v1:${id}`,
      (value) => (value ? LIBRARY_ARTWORK_TTL_MS : LIBRARY_ARTWORK_MISS_TTL_MS),
      async () => {
        const rows = await appleFetchList<CatalogPlaylistWithLibrary>(
          `https://api.music.apple.com/v1/catalog/${appleStorefront()}/playlists/${id}?include=library`,
          credentials,
        );
        for (const copy of rows[0]?.relationships?.library?.data ?? []) {
          const found = copy.attributes?.artwork?.url;
          if (found) return found;
        }
        return "";
      },
    );
    return url || null;
  } catch {
    return null;
  }
}

// 第一页随容器一起取（include=tracks），后续页是 tracks 关系的 next，响应直接是曲目列表。
// 时长按全部条目相加（含 MV），曲目顺序只留可播的歌。
async function containerTracks(
  resource: AppleResource,
  credentials: Credentials,
): Promise<{ durationMs: number; tracks: RecentTrack[] }> {
  const href = resource.href;
  const id = resource.id;
  if (!href || !id) return { durationMs: 0, tracks: [] };

  return cached(`apple-music:container-tracks:v2:${id}`, CONTAINER_TTL_MS, async () => {
    const [detail] = await appleFetchList<ContainerDetail>(`https://api.music.apple.com${href}?include=tracks`, credentials);
    let page = detail?.relationships?.tracks;
    const rows: AppleTrack[] = [...(page?.data ?? [])];
    for (let fetched = 1; fetched < MAX_TRACK_PAGES && page?.next; fetched += 1) {
      page = await appleFetchRaw<TrackPage>(`https://api.music.apple.com${page.next}`, credentials);
      rows.push(...(page?.data ?? []));
    }
    return {
      durationMs: rows.reduce((total, row) => total + (Number(row.attributes?.durationInMillis) || 0), 0),
      tracks: rows.flatMap((row) => PLAYABLE_TRACK_TYPES.has(row.type ?? "") ? recentTrack(row) : []),
    };
  });
}

function recentTrack(track: AppleTrack): RecentTrack[] {
  return track.id ? [{
    id: String(track.id),
    title: track.attributes?.name ?? "",
    artist: track.attributes?.artistName ?? "",
    album: track.attributes?.albumName ?? null,
    durationMs: Number(track.attributes?.durationInMillis) || null,
    songId: track.attributes?.playParams?.catalogId ?? (track.type === "songs" ? String(track.id) : null),
    artworkUrl: track.attributes?.artwork?.url ?? null,
  }] : [];
}

async function normalize(
  resource: AppleResource,
  credentials: Credentials,
): Promise<ListeningItem> {
  const attributes = resource.attributes ?? {};
  const id = String(resource.id ?? attributes.playParams?.id ?? "");

  // catalog 常返回自动拼图；用户自选封面必须优先从资料库读取。
  const fromLibrary = await libraryPlaylistCover(id, credentials);

  return {
    id,
    title: attributes.name ?? "",
    artist: attributes.artistName ?? attributes.curatorName ?? "",
    artwork: fromLibrary ?? attributes.artwork?.url ?? null,
    link: attributes.url ?? null,
    palette: artworkPalette(attributes.artwork),
    durationMs: null,
  };
}

// 取曲目失败时 container 缺省，状态核心保留上一份；null 只表示最前那个资源没有可播的歌（电台）。
export async function assemble(credentials: Credentials): Promise<{ items: ListeningItem[]; container?: PlayingContainer | null }> {
  const resources = await appleFetchList<AppleResource>(
    `https://api.music.apple.com/v1/me/recent/played?limit=${RECENT_LIMIT}`,
    credentials,
  );

  const items = await Promise.all(
    resources.slice(0, RECENT_LIMIT).map((resource) => normalize(resource, credentials)),
  );

  const top = resources[0];
  if (!top || !items[0]) return { items, container: null };
  const found = await containerTracks(top, credentials).catch(() => null);
  if (!found) return { items };
  const { durationMs, tracks } = found;
  if (durationMs > 0) items[0] = { ...items[0], durationMs };
  return {
    items,
    container: tracks.length
      ? { id: items[0].id, tracks: tracks.map(({ id, songId, title, artist, durationMs, artworkUrl }) => ({ id, songId: songId ?? null, title, artist, durationMs: durationMs ?? null, artworkUrl: artworkUrl ?? null })) }
      : null,
  };
}

export async function assembleRecentTracks(credentials: Credentials): Promise<RecentTrack[]> {
  const tracks = await appleFetchList<AppleTrack>(
    `https://api.music.apple.com/v1/me/recent/played/tracks?types=${RECENT_TRACK_TYPES}&limit=${RECENT_TRACKS_LIMIT}`,
    credentials,
  );
  return tracks.slice(0, RECENT_TRACKS_LIMIT).flatMap(recentTrack);
}

export const appleRecentJob: Job = {
  name: "apple-recent",
  everyMinutes: 1,
  offset: 0,
  async run({ env, now, scheduled }) {
    const lastChangeAt = scheduled ? await get<number>(LAST_CHANGE_KEY) : undefined;
    if (scheduled && !appleRecentDue(now, lastChangeAt)) return { status: "skipped", detail: "idle" };
    const signing = settings(env, ["APPLE_MUSIC_PRIVATE_KEY", "APPLE_MUSIC_TEAM_ID", "APPLE_MUSIC_KEY_ID", "APPLE_MUSIC_OWNER_NAME"]);
    if ("missing" in signing) return skipMissing("apple-recent", signing.missing);
    const credentials = await readAppleMusicCredentials();
    if (!credentials.ok && credentials.reason === "never-pushed") {
      return skipMissing("apple-recent", ["CREDENTIALS apple-music:v1"]);
    }
    const resolved = await resolveCredentials();
    const ownerName = signing.values.APPLE_MUSIC_OWNER_NAME;
    const recentTracks = async () => maskOwnerName(await assembleRecentTracks(resolved), ownerName);
    // 失败信息里拼着 Apple 的响应正文，进日志之前同样打码。
    const masked = (error: unknown) => new Error(maskOwnerName(explain(error), ownerName));
    const polledAt = Date.now();
    const [items, tracks] = await Promise.allSettled([
      assemble(resolved).then((value) => maskOwnerName(value, ownerName)),
      recentTracks().then((list) => ({ list, observedAt: Date.now() })),
    ]);
    if (items.status === "rejected") throw masked(items.reason);
    const { changed } = await env.CORE.commitRecentlyPlayed(await enrichRecentlyPlayed(items.value.items), items.value.container);
    if (tracks.status === "rejected") throw masked(tracks.reason);
    const { traced, nextBy } = await env.CORE.commitRecentTracks(tracks.value.list, tracks.value.observedAt);
    if (changed || traced) await put(LAST_CHANGE_KEY, now, ACTIVE_HOLD_MS);
    const flags = [changed && "changed", traced && "traced"];
    if (scheduled && (changed || traced || appleRecentActive(now, lastChangeAt))) {
      const followed = await followRecentTracks({
        poll: async () => {
          const list = await recentTracks();
          const reply = await env.CORE.commitRecentTracks(list, Date.now());
          if (reply.traced) await put(LAST_CHANGE_KEY, Date.now(), ACTIVE_HOLD_MS);
          return reply;
        },
        wait: sleep,
        clock: Date.now,
      }, { polledAt, nextBy, until: now + ACTIVE_FOLLOW_MS });
      if (followed.error) console.warn(JSON.stringify({ event: "apple-recent-follow", polls: followed.polls, error: maskOwnerName(followed.error, ownerName) }));
      flags.push(followed.traced > 0 && `followed:${followed.traced}`);
    }
    return ok(flags.filter(Boolean).join(",") || undefined);
  },
};
