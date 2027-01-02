import { mirrorKey } from "@shared/storage";

export const QUEST_STALE_MS = 5 * 60_000;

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

export const questMirror = mirrorKey<QuestPresence>(["quest", "presence"]);

export function questNow(presence: QuestPresence | null, now = Date.now()): QuestNow {
  const available = presence != null && now - Math.min(presence.observedAt, presence.receivedAt) < QUEST_STALE_MS;
  return {
    available,
    observedAt: presence?.observedAt ?? 0,
    receivedAt: presence?.receivedAt ?? 0,
    playing: available ? presence.playing : null,
  };
}
