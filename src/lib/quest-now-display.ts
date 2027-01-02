import { BEAT_SABER_COVER_URL, BEAT_SABER_SONG_COVER_PREFIX, parseBeatSaberCoverToken, type QuestPlaying } from "@shared/quest";

export function isBeatSaberSongCoverUrl(url: string | null | undefined): boolean {
  return parseBeatSaberCoverToken(url ?? "") !== null;
}

export function questCoverCandidates(largeImageUrl: string | null | undefined): readonly string[] {
  if (!largeImageUrl) return [];
  if (isBeatSaberSongCoverUrl(largeImageUrl)) return [largeImageUrl, BEAT_SABER_COVER_URL];
  if (largeImageUrl.startsWith(BEAT_SABER_SONG_COVER_PREFIX)) return [BEAT_SABER_COVER_URL];
  return [largeImageUrl];
}

export function formatQuestDifficulty(state: string | null | undefined): string | null {
  const trimmed = state?.trim();
  if (!trimmed) return null;
  return trimmed.replace(/\bExpertPlus\b/g, "Expert+");
}

export function questCoverAlt(coverSrc: string, songTitle: string | null, gameName: string): string {
  return isBeatSaberSongCoverUrl(coverSrc) && songTitle ? songTitle : gameName;
}

export type QuestNowDisplay = {
  title: string;
  songTitle: string | null;
  difficulty: string | null;
  coverCandidates: readonly string[];
};

export function questNowDisplay(playing: Pick<QuestPlaying, "name" | "details" | "state" | "largeImageUrl">): QuestNowDisplay {
  const songTitle = playing.details?.trim() || null;
  const difficulty = formatQuestDifficulty(playing.state);
  return {
    title: playing.name,
    songTitle,
    difficulty,
    coverCandidates: questCoverCandidates(playing.largeImageUrl),
  };
}

export type RenderedImageLike = {
  complete: boolean;
  naturalWidth: number;
  currentSrc: string;
  getAttribute(name: string): string | null;
};

export function isBrokenRenderedImage(img: RenderedImageLike | null | undefined, expectedSrc: string): boolean {
  if (!img || !img.complete || img.naturalWidth !== 0) return false;
  return img.getAttribute("src") === expectedSrc && Boolean(img.currentSrc);
}
