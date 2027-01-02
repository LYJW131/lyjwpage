import assert from "node:assert/strict";
import test from "node:test";

import {
  buildResolveRequest,
  buildSegmentStarts,
  findSegmentIndex,
  isTimeBuffered,
  mseMimeTypeForStream,
  requiredKeyUriForSegment,
} from "./hiro-player-engine.ts";
import {
  formatAudioQuality,
  STREAM_QUALITY_DEFAULT,
  STREAM_QUALITY_PRIORITY,
} from "./hiro-player-quality.ts";

test("buildSegmentStarts 与 findSegmentIndex 准确映射播放位置到分片索引", () => {
  const segs = [{ duration: 4 }, { duration: 4.5 }, { duration: 3.5 }];
  const starts = buildSegmentStarts(segs);
  assert.deepEqual(starts, [0, 4, 8.5]);
  assert.equal(findSegmentIndex(segs, starts, -1), 0);
  assert.equal(findSegmentIndex(segs, starts, 0), 0);
  assert.equal(findSegmentIndex(segs, starts, 3.99), 0);
  assert.equal(findSegmentIndex(segs, starts, 4.0), 1);
  assert.equal(findSegmentIndex(segs, starts, 8.49), 1);
  assert.equal(findSegmentIndex(segs, starts, 8.5), 2);
  assert.equal(findSegmentIndex(segs, starts, 99), 2);
  assert.equal(findSegmentIndex([], [], 0), -1);
});

test("isTimeBuffered 判断时间点是否落在已缓冲区间内", () => {
  const ranges = {
    length: 2,
    start: (i: number) => (i === 0 ? 0 : 30),
    end: (i: number) => (i === 0 ? 12 : 45),
  };
  assert.equal(isTimeBuffered(ranges, 5), true);
  assert.equal(isTimeBuffered(ranges, 12.1), true);
  assert.equal(isTimeBuffered(ranges, 20), false);
  assert.equal(isTimeBuffered(ranges, 35), true);
  assert.equal(isTimeBuffered(null, 5), false);
});

test("mseMimeTypeForStream 根据流编码返回对应的 MP4 MIME", () => {
  assert.equal(
    mseMimeTypeForStream({ codec: "aac", variant: { codecs: "mp4a.40.2" } as never }),
    'audio/mp4; codecs="mp4a.40.2"',
  );
  assert.equal(
    mseMimeTypeForStream({ codec: "he", variant: undefined }),
    'audio/mp4; codecs="mp4a.40.5"',
  );
});

test("音质策略统一优先 AAC 256 并回退 HE-AAC，formatAudioQuality 按实际流输出标注", () => {
  assert.equal(STREAM_QUALITY_DEFAULT, "high");
  assert.deepEqual([...STREAM_QUALITY_PRIORITY], ["high", "efficient"]);

  const aac256 = formatAudioQuality({
    codec: "aac",
    sampleRate: 44_100,
    bitDepth: 16,
    bitRate: 277_123,
    variant: { audio: "audio-stereo-256" } as never,
  });
  assert.equal(aac256.tier, "aac");
  assert.equal(aac256.label, "AAC · 256 kbps");

  const heAac = formatAudioQuality({
    codec: "he",
    sampleRate: 44_100,
    bitDepth: 16,
    bitRate: 68_000,
    variant: { audio: "audio-HE-stereo-64" } as never,
  });
  assert.equal(heAac.tier, "he-aac");
  assert.equal(heAac.label, "HE-AAC · 64 kbps");
});

test("requiredKeyUriForSegment 优先返回当前分片自己的密钥 URI（首片用共用 PREFETCH_KEY 即可起播）", () => {
  const keys = ["skd://itunes.apple.com/P000000000/s1/e1", "skd://itunes.apple.com/p123/c6"];
  assert.equal(
    requiredKeyUriForSegment({ keyURI: "skd://itunes.apple.com/P000000000/s1/e1" }, keys),
    "skd://itunes.apple.com/P000000000/s1/e1",
  );
  assert.equal(
    requiredKeyUriForSegment({ keyURI: "skd://itunes.apple.com/p123/c6" }, keys),
    "skd://itunes.apple.com/p123/c6",
  );
  assert.equal(
    requiredKeyUriForSegment({ keyURI: "" }, keys),
    "skd://itunes.apple.com/P000000000/s1/e1",
  );
});

test("buildResolveRequest 优先透传目录 enhancedHls，Classic 与无区回退不复用旧清单", () => {
  const track = {
    id: "1440893782",
    storefront: "cn",
    enhancedHls: "https://play.itunes.apple.com/WebObjects/MZPlay.woa/hls/1440893782/master.m3u8",
  };

  const primary = buildResolveRequest(track);
  assert.equal(primary.enhancedHls, track.enhancedHls);
  assert.equal(primary.storefront, "cn");
  assert.equal(primary.quality, "high");
  assert.deepEqual(primary.qualityPriority, ["high", "efficient"]);

  const classic = buildResolveRequest(track, { classicOnly: true });
  assert.equal(classic.enhancedHls, undefined);
  assert.equal(classic.quality, "aac-classic");
  assert.equal(classic.qualityPriority, undefined);

  const fallback = buildResolveRequest(track, { fallbackWithoutRegion: true });
  assert.equal(fallback.enhancedHls, undefined);
  assert.equal(fallback.storefront, undefined);
});
