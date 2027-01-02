import assert from "node:assert/strict";
import test from "node:test";

import {
  clearPlaylistCache,
  computePlaylistHeight,
  formatClock,
  getCachedPlaylist,
  isPlayableItem,
  parsePlayableSource,
  PLAYLIST_EXTRA_HEIGHT_PX,
  PLAYLIST_MAX_HEIGHT_PX,
  PLAYLIST_PADDING_Y_PX,
  PLAYLIST_ROW_HEIGHT_PX,
  resolveVisibleQueue,
  setCachedPlaylist,
  snapPlaylistScrollTop,
  type PlayerTrack,
} from "./web-player.ts";

test("parsePlayableSource: 专辑链接解析 id 与 storefront", () => {
  assert.deepEqual(
    parsePlayableSource({
      id: "1783644603",
      link: "https://music.apple.com/cn/album/%E8%BF%B7%E8%B7%A1%E6%B3%A2/1783644603",
    }),
    { kind: "album", id: "1783644603", storefront: "cn" },
  );

  assert.deepEqual(
    parsePlayableSource({
      id: "12345",
      link: "https://music.apple.com/jp/album/foo/12345",
    }),
    { kind: "album", id: "12345", storefront: "jp" },
  );
});

test("parsePlayableSource: 歌单与单曲链接解析正确", () => {
  assert.deepEqual(
    parsePlayableSource({
      id: "pl.u-11zBXDbf8kVGdjb",
      link: "https://music.apple.com/cn/playlist/pl.u-11zBXDbf8kVGdjb",
    }),
    { kind: "playlist", id: "pl.u-11zBXDbf8kVGdjb", storefront: "cn" },
  );

  assert.deepEqual(
    parsePlayableSource({
      id: "listen-along",
      link: "https://music.apple.com/song/1783644610",
    }),
    { kind: "song", id: "1783644610", storefront: "cn" },
  );

  assert.deepEqual(
    parsePlayableSource({
      id: "",
      link: "https://music.apple.com/jp/song/track-name/1783644610",
    }),
    { kind: "song", id: "1783644610", storefront: "jp" },
  );
});

test("parsePlayableSource: 电台、艺人、空链接或非法 URL 返回 null", () => {
  assert.equal(
    parsePlayableSource({
      id: "ra.123",
      link: "https://music.apple.com/cn/station/ra.123",
    }),
    null,
  );
  assert.equal(
    parsePlayableSource({
      id: "1",
      link: "https://music.apple.com/cn/artist/foo/1",
    }),
    null,
  );
  assert.equal(parsePlayableSource({ id: "123", link: null }), null);
  assert.equal(parsePlayableSource({ id: "123", link: "not a url" }), null);
  assert.equal(isPlayableItem({ id: "123", link: "https://music.apple.com/cn/album/x/123" }), true);
  assert.equal(isPlayableItem({ id: "123", link: null }), false);
});

test("formatClock: 包含零、负数以及时分秒各档位", () => {
  assert.equal(formatClock(0), "0:00");
  assert.equal(formatClock(-1_000), "0:00");
  assert.equal(formatClock(83_000), "1:23");
  assert.equal(formatClock(3_723_000), "1:02:03");
});

test("resolveVisibleQueue: 仅当已装载专辑与当前专辑 ID 一致时保留列表", () => {
  const songs = [{ id: "song-1" }, { id: "song-2" }];
  assert.deepEqual(resolveVisibleQueue("album-1", "album-1", songs), songs);
  assert.deepEqual(resolveVisibleQueue("album-1", "album-2", songs), []);
  assert.deepEqual(resolveVisibleQueue(null, "album-1", songs), []);
  assert.deepEqual(resolveVisibleQueue(undefined, "album-1", songs), []);
  assert.deepEqual(resolveVisibleQueue("album-1", null, songs), []);
});

test("computePlaylistHeight: 曲目高度按每行 32px 加上内边距与边框，且不超过 237px", () => {
  assert.equal(PLAYLIST_EXTRA_HEIGHT_PX, PLAYLIST_PADDING_Y_PX + 1);
  assert.equal(computePlaylistHeight(0), 0);
  assert.equal(computePlaylistHeight(-5), 0);
  assert.equal(computePlaylistHeight(1), 1 * PLAYLIST_ROW_HEIGHT_PX + PLAYLIST_EXTRA_HEIGHT_PX);
  assert.equal(computePlaylistHeight(3), 3 * PLAYLIST_ROW_HEIGHT_PX + PLAYLIST_EXTRA_HEIGHT_PX);
  assert.equal(computePlaylistHeight(6), 6 * PLAYLIST_ROW_HEIGHT_PX + PLAYLIST_EXTRA_HEIGHT_PX);
  assert.equal(computePlaylistHeight(7), PLAYLIST_MAX_HEIGHT_PX);
  assert.equal(computePlaylistHeight(15), PLAYLIST_MAX_HEIGHT_PX);
  assert.equal(computePlaylistHeight(30), PLAYLIST_MAX_HEIGHT_PX);
});

test("snapPlaylistScrollTop: 停滚时吸附到最近的 32px 整行并限制在合法滚动区间内", () => {
  assert.equal(snapPlaylistScrollTop(0, 736), 0);
  assert.equal(snapPlaylistScrollTop(15, 736), 0);
  assert.equal(snapPlaylistScrollTop(16, 736), 32);
  assert.equal(snapPlaylistScrollTop(30, 736), 32);
  assert.equal(snapPlaylistScrollTop(47, 736), 32);
  assert.equal(snapPlaylistScrollTop(48, 736), 64);
  assert.equal(snapPlaylistScrollTop(730, 736), 736);
  assert.equal(snapPlaylistScrollTop(800, 736), 736);
  assert.equal(snapPlaylistScrollTop(-20, 736), 0);
  assert.equal(snapPlaylistScrollTop(50, 0), 0);
  assert.equal(snapPlaylistScrollTop(50, -10), 0);
});

test("playlistCache: 设置与获取缓存，清空后恢复未命中", () => {
  clearPlaylistCache();
  assert.equal(getCachedPlaylist("album-x"), undefined);

  const mockQueue: PlayerTrack[] = [
    {
      id: "song-a",
      name: "Song A",
      artistName: "Artist",
      albumName: "Album",
      durationMs: 180_000,
      artworkUrl: null,
      url: null,
      hasLyrics: true,
      storefront: "cn",
    },
  ];
  setCachedPlaylist("album-x", mockQueue);
  assert.deepEqual(getCachedPlaylist("album-x"), mockQueue);

  setCachedPlaylist("", mockQueue);
  assert.equal(getCachedPlaylist(""), undefined);
  setCachedPlaylist("album-y", []);
  assert.equal(getCachedPlaylist("album-y"), undefined);

  clearPlaylistCache();
  assert.equal(getCachedPlaylist("album-x"), undefined);
});
