import type { PlayingQueueTrack } from "@shared/playing-queue";
import { withRequestState } from "@shared/request-state";
import { enrichTrackOutcome, followUpEnrichment, type EnrichmentFollowUp, type EnrichmentOutcome, type TrackEnrichment } from "@shared/track-enrichment";
import type { LocalNowPlaying } from "@shared/types";

import type { Env } from "./env";
import { explain } from "./job";
import { recordPlayableTrackIds } from "./player-allowlist";

export function enrichmentTrackIds(enrichment: TrackEnrichment | null | undefined): string[] {
  if (!enrichment) return [];
  return [enrichment.songId, ...enrichment.upcomingSongIds].filter((id): id is string => Boolean(id));
}

export function enrichTrack(music: LocalNowPlaying | null, upcomingTracks: PlayingQueueTrack[]): Promise<EnrichmentOutcome | null> {
  return withRequestState(() => enrichTrackOutcome(music, Array.isArray(upcomingTracks) ? upcomingTracks : []));
}

export function followUpTrack(env: Env, followUp: EnrichmentFollowUp): Promise<void> {
  return withRequestState(async () => {
    const ids = new Set<string>(enrichmentTrackIds(followUp.outcome.enrichment));
    await followUpEnrichment(followUp, async (patch) => {
      for (const id of enrichmentTrackIds(patch.enrichment)) ids.add(id);
      await env.CORE.commitEnrichmentPatch(patch);
    });
    if (ids.size > 0) {
      await recordPlayableTrackIds(env.APPLE_CACHE, ids, { prefix: env.STORAGE_PREFIX });
    }
  }).catch((error: unknown) => {
    console.warn("[enrichment] follow-up", followUp.target, followUp.music?.title, explain(error));
  });
}
