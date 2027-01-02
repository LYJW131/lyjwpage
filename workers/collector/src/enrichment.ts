import { isValidNumericCatalogId, resolveCatalogAlbumTracks } from "@shared/apple-catalog";
import { parsePlayableCatalogSource } from "@shared/apple-music-paths";
import type { PlayingQueueTrack } from "@shared/playing-queue";
import { withRequestState } from "@shared/request-state";
import { enrichTrackOutcome, followUpEnrichment, type EnrichmentFollowUp, type EnrichmentOutcome, type TrackEnrichment } from "@shared/track-enrichment";
import type { LocalNowPlaying } from "@shared/types";

import type { Env } from "./env";
import { explain } from "./job";
import { recordPlayableTrackIds, type PlayerAllowlistNamespace } from "./player-allowlist";

export function enrichmentTrackIds(enrichment: TrackEnrichment | null | undefined): string[] {
  if (!enrichment) return [];
  return [enrichment.songId, ...enrichment.upcomingSongIds].filter((id): id is string => Boolean(id));
}

export async function enrollAlbumTracks(
  ns: PlayerAllowlistNamespace | undefined,
  albumId: string | null | undefined,
  storefront?: string | null,
): Promise<number> {
  if (!ns || !albumId || !isValidNumericCatalogId(albumId)) return 0;
  try {
    const tracks = await resolveCatalogAlbumTracks(albumId, storefront);
    const ids = tracks.flatMap((track) => (track.requestedId ? [track.id, track.requestedId] : [track.id]));
    return await recordPlayableTrackIds(ns, ids);
  } catch (error) {
    console.warn("[player-allowlist] album enroll failed:", albumId, explain(error));
    return 0;
  }
}

function enrichmentStorefront(enrichment: TrackEnrichment): string | null {
  return (
    enrichment.storefront ??
    (enrichment.id && enrichment.link
      ? parsePlayableCatalogSource({ id: enrichment.id, link: enrichment.link })?.storefront ?? null
      : null)
  );
}

export async function enrollEnrichmentTracks(
  env: { CRON_SLOTS?: PlayerAllowlistNamespace },
  enrichment: TrackEnrichment | null | undefined,
): Promise<void> {
  if (!env.CRON_SLOTS || !enrichment) return;
  const directIds = enrichmentTrackIds(enrichment);
  if (directIds.length > 0) {
    await recordPlayableTrackIds(env.CRON_SLOTS, directIds);
  }
  if (enrichment.id && isValidNumericCatalogId(enrichment.id)) {
    await enrollAlbumTracks(env.CRON_SLOTS, enrichment.id, enrichmentStorefront(enrichment));
  }
}

export function enrichTrack(music: LocalNowPlaying | null, upcomingTracks: PlayingQueueTrack[]): Promise<EnrichmentOutcome | null> {
  return withRequestState(() => enrichTrackOutcome(music, Array.isArray(upcomingTracks) ? upcomingTracks : []));
}

export function followUpTrack(env: Env, followUp: EnrichmentFollowUp): Promise<void> {
  return withRequestState(async () => {
    const seenAlbums = new Set<string>();
    const directIds = new Set<string>(enrichmentTrackIds(followUp.outcome.enrichment));
    const albumsToEnroll: Array<{ id: string; storefront?: string | null }> = [];
    const queueAlbum = (enrichment: TrackEnrichment | null | undefined) => {
      if (!enrichment?.id || !isValidNumericCatalogId(enrichment.id) || seenAlbums.has(enrichment.id)) return;
      seenAlbums.add(enrichment.id);
      albumsToEnroll.push({ id: enrichment.id, storefront: enrichmentStorefront(enrichment) });
    };
    queueAlbum(followUp.outcome.enrichment);

    await followUpEnrichment(followUp, async (patch) => {
      for (const id of enrichmentTrackIds(patch.enrichment)) directIds.add(id);
      queueAlbum(patch.enrichment);
      await env.CORE.commitEnrichmentPatch(patch);
    });
    if (directIds.size > 0) {
      await recordPlayableTrackIds(env.CRON_SLOTS, directIds);
    }
    for (const album of albumsToEnroll) {
      await enrollAlbumTracks(env.CRON_SLOTS, album.id, album.storefront);
    }
  }).catch((error: unknown) => {
    console.warn("[enrichment] follow-up", followUp.target, followUp.music?.title, explain(error));
  });
}
