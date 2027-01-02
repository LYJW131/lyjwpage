import { PLAYSTATION_STALE_MS } from "@shared/freshness";
import { QUEST_NOW_TAG } from "@shared/live-events";
import { getPlaystationPresence } from "../playstation-store";
import { questMirror, questNow } from "@shared/quest";
import type { PreparedQuestReport } from "@shared/ingest/quest";
import { gamingFacts, questGamingFacts, type GamingFacts } from "@shared/pulse-timeline";
import { fanout } from "@core/fanout";
import { recordStateObservation } from "@core/stores/pulse";

// Quest 停玩时游戏道交还 PlayStation；PS 的状态也已过期就记离线，把这段 Quest 收住，不让它挂到保持期满。
async function playstationGamingFacts(at: number): Promise<GamingFacts> {
  const presence = await getPlaystationPresence();
  return presence && at - presence.observedAt < PLAYSTATION_STALE_MS
    ? gamingFacts(presence)
    : { state: "offline", titleId: null, title: null };
}

function preserveStartedAt(
  presence: PreparedQuestReport["presence"],
  previous: PreparedQuestReport["presence"] | null,
  before: ReturnType<typeof questNow> | null,
): PreparedQuestReport["presence"] {
  if (!presence.playing || !before?.available || !previous?.playing) return presence;
  if (previous.playing.name !== presence.playing.name || previous.playing.startedAt == null) return presence;
  if (presence.playing.startedAt === previous.playing.startedAt) return presence;
  return { ...presence, playing: { ...presence.playing, startedAt: previous.playing.startedAt } };
}

export async function commitPreparedQuestReport({ presence, receivedAt }: PreparedQuestReport) {
  const previous = await questMirror.get();
  if (previous && presence.observedAt <= previous.observedAt) return { changed: false };
  const before = previous ? questNow(previous, receivedAt) : null;
  const next = preserveStartedAt(presence, previous, before);
  const after = questNow(next, receivedAt);
  const changed = !before?.available || JSON.stringify(previous?.playing) !== JSON.stringify(next.playing);
  const writes: Promise<unknown>[] = [questMirror.put(next)];
  if (after.playing) writes.push(recordStateObservation("gaming", receivedAt, questGamingFacts(after.playing)));
  // 按上一份存的「在玩」收尾、不看它新不新鲜：上报器断过一阵再回来报停玩，也要把那段 Quest 收住。
  else if (previous?.playing) writes.push(recordStateObservation("gaming", receivedAt, await playstationGamingFacts(receivedAt)));
  await fanout({
    writes,
    events: changed ? [{ type: "quest-now", payload: after }] : [],
    tags: Boolean(before?.playing) !== Boolean(after.playing) ? [QUEST_NOW_TAG] : [],
  });
  return { changed };
}
