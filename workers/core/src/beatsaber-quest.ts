// Beat Saber 实时流向 StateHub 提交 Quest 游戏状态的桥接：保留应用开局时刻、使用原始 Meta 封面，不写原始动作帧。

import type { PreparedQuestReport } from "@shared/ingest/quest";
import type { QuestPlaying } from "@shared/quest";
import { withRequestState } from "@shared/request-state";

import { dispatchIngestEffects } from "./ingest-effects";
import { requestStore, type Env } from "./runtime";

export const BEAT_SABER_GAME_NAME = "Beat Saber";
export const BEAT_SABER_COVER_URL = "https://www.oculus.com/rich_presence/image/2448060205267927/";

export function buildBeatSaberPlaying(params: {
  startedAt: number;
  details: string | null;
  state: string | null;
}): QuestPlaying {
  return {
    name: BEAT_SABER_GAME_NAME,
    platform: "meta_quest",
    details: params.details,
    state: params.state,
    startedAt: params.startedAt,
    applicationId: null,
    parentApplicationId: null,
    largeImageUrl: BEAT_SABER_COVER_URL,
  };
}

export function buildQuestReport(params: {
  observedAt: number;
  receivedAt: number;
  playing: QuestPlaying | null;
}): PreparedQuestReport {
  return {
    source: "quest",
    receivedAt: params.receivedAt,
    presence: {
      observedAt: params.observedAt,
      receivedAt: params.receivedAt,
      playing: params.playing,
    },
  };
}

export async function commitBeatSaberQuest(
  env: Env,
  ctx: Pick<ExecutionContext, "waitUntil">,
  command: PreparedQuestReport,
): Promise<void> {
  await withRequestState(() => requestStore.run({ env, ctx }, async () => {
    const hub = env.STATE.get(env.STATE.idFromName("global"));
    const result = await hub.commitIngest(command);
    await dispatchIngestEffects(result.effects);
    if (!result.ok) {
      console.warn("[beatsaber-quest] commit failed", result.error);
    }
  }));
}
