import { mirrorKey } from "@shared/storage";

export const QUEST_STALE_MS = 5 * 60_000;
export const BEAT_SABER_COVER_URL = "/quest/beat-saber.webp";
export const BEAT_SABER_SONG_COVER_PREFIX = "/api/beatsaber/cover/";

export const BEAT_SABER_COVER_TOKEN_RE = /^[0-9a-f]{32}$/;

export function parseBeatSaberCoverToken(pathname: string): string | null {
  if (!pathname.startsWith(BEAT_SABER_SONG_COVER_PREFIX)) return null;
  const token = pathname.slice(BEAT_SABER_SONG_COVER_PREFIX.length);
  return BEAT_SABER_COVER_TOKEN_RE.test(token) ? token : null;
}

export type QuestPlaying = {
  name: string;
  platform: "meta_quest";
  details: string | null;
  state: string | null;
  startedAt: number | null;
  applicationId: string | null;
  parentApplicationId: string | null;
  largeImageUrl: string | null;
};

export type QuestPresence = {
  observedAt: number;
  receivedAt: number;
  playing: QuestPlaying | null;
};

export type QuestNow = QuestPresence & { available: boolean };

export const questMirror = /*#__PURE__*/ mirrorKey<QuestPresence>(["quest", "presence"]);

export function questNow(presence: QuestPresence | null, now = Date.now()): QuestNow {
  const available = presence != null && now - Math.min(presence.observedAt, presence.receivedAt) < QUEST_STALE_MS;
  return {
    available,
    observedAt: presence?.observedAt ?? 0,
    receivedAt: presence?.receivedAt ?? 0,
    playing: available ? presence.playing : null,
  };
}
