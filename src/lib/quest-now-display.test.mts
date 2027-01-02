import assert from "node:assert/strict";
import test from "node:test";

import { BEAT_SABER_COVER_URL, BEAT_SABER_SONG_COVER_PREFIX } from "@shared/quest";
import {
  formatQuestDifficulty,
  isBeatSaberSongCoverUrl,
  isBrokenRenderedImage,
  questCoverAlt,
  questCoverCandidateAt,
  questCoverCandidates,
  questNowDisplay,
} from "./quest-now-display.ts";

const SONG_HASH = "0123456789abcdef0123456789abcdef";
const SONG_COVER = `${BEAT_SABER_SONG_COVER_PREFIX}${SONG_HASH}`;

test("难度文案格式化：ExpertPlus 展示为 Expert+，其余保留并去空白", () => {
  assert.equal(formatQuestDifficulty("ExpertPlus"), "Expert+");
  assert.equal(formatQuestDifficulty(" ExpertPlus "), "Expert+");
  assert.equal(formatQuestDifficulty("Expert+"), "Expert+");
  assert.equal(formatQuestDifficulty("Expert"), "Expert");
  assert.equal(formatQuestDifficulty("Hard"), "Hard");
  assert.equal(formatQuestDifficulty("Standard · ExpertPlus"), "Standard · Expert+");
  assert.equal(formatQuestDifficulty(""), null);
  assert.equal(formatQuestDifficulty("   "), null);
  assert.equal(formatQuestDifficulty(null), null);
});

test("歌曲封面路径校验：仅认同源前缀加 32 位小写 hex 且不含 query", () => {
  assert.equal(isBeatSaberSongCoverUrl(SONG_COVER), true);
  for (const invalid of [
    `${SONG_COVER}?v=1`,
    `${SONG_COVER}#hash`,
    `${BEAT_SABER_SONG_COVER_PREFIX}${SONG_HASH.toUpperCase()}`,
    `${BEAT_SABER_SONG_COVER_PREFIX}0123456789abcdef`,
    `${BEAT_SABER_SONG_COVER_PREFIX}${SONG_HASH}/extra`,
    BEAT_SABER_COVER_URL,
    "https://lyjw.me/api/beatsaber/cover/0123456789abcdef0123456789abcdef",
    null,
  ]) {
    assert.equal(isBeatSaberSongCoverUrl(invalid), false, String(invalid));
  }
});

test("封面回退链：曲目封面失败退回 Beat Saber 游戏封面，再失败退回图标；菜单与缺图直用游戏封面", () => {
  assert.deepEqual(questCoverCandidates(SONG_COVER), [SONG_COVER, BEAT_SABER_COVER_URL]);
  assert.equal(questCoverCandidateAt(SONG_COVER, 0), SONG_COVER);
  assert.equal(questCoverCandidateAt(SONG_COVER, 1), BEAT_SABER_COVER_URL);
  assert.equal(questCoverCandidateAt(SONG_COVER, 2), null);

  assert.deepEqual(questCoverCandidates(`${SONG_COVER}?bad=1`), [BEAT_SABER_COVER_URL]);
  assert.deepEqual(questCoverCandidates(BEAT_SABER_COVER_URL), [BEAT_SABER_COVER_URL]);
  assert.equal(questCoverCandidateAt(BEAT_SABER_COVER_URL, 1), null);

  assert.deepEqual(questCoverCandidates("data:image/webp;base64,AA=="), ["data:image/webp;base64,AA=="]);
  assert.deepEqual(questCoverCandidates(null), []);
  assert.deepEqual(questCoverCandidates("https://example.invalid/other-game.png"), ["https://example.invalid/other-game.png"]);

  assert.equal(questCoverAlt(SONG_COVER, "Full Moon Full Life", "Beat Saber"), "Full Moon Full Life");
  assert.equal(questCoverAlt(BEAT_SABER_COVER_URL, "Full Moon Full Life", "Beat Saber"), "Beat Saber");
});

test("SSR 已失败图片判定：仅当当前 src 已完成加载且自然宽为 0 且已发起请求时触发回退", () => {
  const img = (overrides: Partial<{ complete: boolean; naturalWidth: number; currentSrc: string; src: string | null }> = {}) => ({
    complete: overrides.complete ?? true,
    naturalWidth: overrides.naturalWidth ?? 0,
    currentSrc: overrides.currentSrc ?? `https://lyjw.me${SONG_COVER}`,
    getAttribute: (name: string) => (name === "src" ? (overrides.src === undefined ? SONG_COVER : overrides.src) : null),
  });

  assert.equal(isBrokenRenderedImage(img(), SONG_COVER), true);
  assert.equal(isBrokenRenderedImage(img({ complete: false }), SONG_COVER), false);
  assert.equal(isBrokenRenderedImage(img({ naturalWidth: 256 }), SONG_COVER), false);
  assert.equal(isBrokenRenderedImage(img({ currentSrc: "" }), SONG_COVER), false);
  assert.equal(isBrokenRenderedImage(img({ src: BEAT_SABER_COVER_URL }), SONG_COVER), false);
  assert.equal(isBrokenRenderedImage(null, SONG_COVER), false);
});

test("Quest 展示投影：打歌、缺图与回菜单/单曲结束状态一致", () => {
  assert.deepEqual(
    questNowDisplay({
      name: "Beat Saber",
      details: "Full Moon Full Life",
      state: "ExpertPlus",
      largeImageUrl: SONG_COVER,
    }),
    {
      title: "Beat Saber",
      songTitle: "Full Moon Full Life",
      difficulty: "Expert+",
      desktopDetail: "Full Moon Full Life · Expert+",
      coverCandidates: [SONG_COVER, BEAT_SABER_COVER_URL],
    },
  );

  assert.deepEqual(
    questNowDisplay({
      name: "Beat Saber",
      details: "Hana no Tou",
      state: "Expert",
      largeImageUrl: BEAT_SABER_COVER_URL,
    }),
    {
      title: "Beat Saber",
      songTitle: "Hana no Tou",
      difficulty: "Expert",
      desktopDetail: "Hana no Tou · Expert",
      coverCandidates: [BEAT_SABER_COVER_URL],
    },
  );

  assert.deepEqual(
    questNowDisplay({
      name: "Beat Saber",
      details: null,
      state: null,
      largeImageUrl: BEAT_SABER_COVER_URL,
    }),
    {
      title: "Beat Saber",
      songTitle: null,
      difficulty: null,
      desktopDetail: null,
      coverCandidates: [BEAT_SABER_COVER_URL],
    },
  );
});
