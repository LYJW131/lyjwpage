import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import {
  BEATSABER_PACK_HASH_RE,
  BEATSABER_PACK_MANIFEST_KEY,
  BEATSABER_PACK_PREFIX,
  BEATSABER_PACK_TOKEN_RE,
  MAX_BEATSABER_PACK_BYTES,
  beatSaberPackObjectKey,
  beatSaberPackPath,
  emptyBeatSaberPackManifest,
  inspectBeatSaberPackZip,
  parseBeatSaberPackHash,
  parseBeatSaberPackManifest,
  parseBeatSaberPackToken,
  sanitizePackFolderName,
} from "./beatsaber-packs.ts";
import { buildSampleBeatSaberPack, buildTestZip } from "./testing/beatsaber-pack-zip.ts";

const HASH_UPPER = "79AFBC844DFFBF8ED6A42ECBAEF1963DAD093221";
const HASH_LOWER = HASH_UPPER.toLowerCase();
const TOKEN = "0123456789abcdef0123456789abcdef";

test("常量、路径与哈希/令牌解析守住契约格式", () => {
  assert.equal(BEATSABER_PACK_PREFIX, "/api/beatsaber/packs/");
  assert.equal(BEATSABER_PACK_MANIFEST_KEY, "manifest.json");
  assert.equal(MAX_BEATSABER_PACK_BYTES, 64 * 1024 * 1024);
  assert.equal(BEATSABER_PACK_HASH_RE.test(HASH_LOWER), true);
  assert.equal(BEATSABER_PACK_HASH_RE.test(HASH_UPPER), false);
  assert.equal(BEATSABER_PACK_TOKEN_RE.test(TOKEN), true);

  assert.equal(beatSaberPackObjectKey(HASH_UPPER), `packs/${HASH_LOWER}.zip`);
  assert.equal(beatSaberPackPath(TOKEN), `/api/beatsaber/packs/${TOKEN}`);

  assert.equal(parseBeatSaberPackHash(HASH_UPPER), HASH_LOWER);
  assert.equal(parseBeatSaberPackHash(HASH_LOWER), HASH_LOWER);
  assert.equal(parseBeatSaberPackHash("short"), null);
  assert.equal(parseBeatSaberPackHash(`${HASH_LOWER}0`), null);
  assert.equal(parseBeatSaberPackHash(` ${HASH_LOWER}`), null);

  assert.equal(parseBeatSaberPackToken(`/api/beatsaber/packs/${TOKEN}`), TOKEN);
  assert.equal(parseBeatSaberPackToken(`/api/beatsaber/packs/${TOKEN.toUpperCase()}`), null);
  assert.equal(parseBeatSaberPackToken(`/api/beatsaber/packs/${TOKEN}.zip`), null);
  assert.equal(parseBeatSaberPackToken(`/api/beatsaber/cover/${TOKEN}`), null);
});

test("sanitizePackFolderName 阻断路径穿越、非法字符、保留名与 UTF-8 超长", () => {
  assert.equal(sanitizePackFolderName("1a2b (Yoru ni Kakeru - Mapper)", HASH_UPPER), "1a2b (Yoru ni Kakeru - Mapper)");
  assert.equal(sanitizePackFolderName("../../../etc/passwd", HASH_LOWER), "etc passwd");
  assert.equal(sanitizePackFolderName("a\\b:c*d?e\"f<g>h|i\x00\x1f", HASH_LOWER), "a b c d e f g h i");
  assert.equal(sanitizePackFolderName("....", HASH_LOWER), HASH_LOWER);
  assert.equal(sanitizePackFolderName("   ", HASH_UPPER), HASH_LOWER);
  assert.equal(sanitizePackFolderName("CON", HASH_LOWER), "_CON");
  assert.equal(sanitizePackFolderName("aux.txt", HASH_LOWER), "_aux.txt");

  const longCjk = "夜に駆ける".repeat(20);
  const truncated = sanitizePackFolderName(longCjk, HASH_LOWER);
  assert.ok(Buffer.byteLength(truncated, "utf8") <= 120);
  assert.ok(truncated.length > 0);
  assert.equal(truncated.includes("\uFFFD"), false);
});

test("manifest 解析与空清单校验原型污染、版本、类型与删除墓碑", () => {
  const empty = emptyBeatSaberPackManifest();
  assert.deepEqual(empty, { version: 1, updatedAtMs: 0, items: {}, deleted: {} });
  assert.deepEqual(parseBeatSaberPackManifest(empty), empty);

  const valid = parseBeatSaberPackManifest({
    version: 1,
    updatedAtMs: 1_770_000_000_000,
    items: {
      [HASH_UPPER]: {
        hash: HASH_UPPER,
        folderName: "../Bad/Name",
        songName: "Song A",
        artist: "Artist A",
        mapper: "Mapper A",
        sizeBytes: 12345,
        addedAtMs: 1_770_000_000_000,
        source: "beatsaver",
      },
      __proto__: { evil: true },
    },
    deleted: {
      ["a".repeat(40)]: { deletedAtMs: 1_770_000_000_123 },
    },
  });
  assert.ok(valid);
  assert.equal(valid.items[HASH_LOWER]?.folderName, "Bad Name");
  assert.equal(valid.items[HASH_LOWER]?.source, "beatsaver");
  assert.equal(Object.prototype.hasOwnProperty.call(valid.items, "__proto__"), false);
  assert.equal(valid.deleted["a".repeat(40)]?.deletedAtMs, 1_770_000_000_123);

  assert.equal(parseBeatSaberPackManifest({ ...empty, version: 2 }), null);
  assert.equal(parseBeatSaberPackManifest({ ...empty, items: { notahash: {} } }), null);
  assert.equal(parseBeatSaberPackManifest({
    ...empty,
    items: {
      [HASH_LOWER]: {
        hash: "b".repeat(40),
        folderName: "x",
        songName: "x",
        mapper: "m",
        sizeBytes: 1,
        addedAtMs: 1,
        source: "quest",
      },
    },
  }), null);
  assert.equal(parseBeatSaberPackManifest({
    ...empty,
    items: {
      [HASH_LOWER]: {
        hash: HASH_LOWER,
        folderName: "x",
        songName: "x",
        mapper: "m",
        sizeBytes: 1,
        addedAtMs: 1,
        source: "unknown",
      },
    },
  }), null);
});

test("inspectBeatSaberPackZip 支持 deflate/store、BOM、单层目录、大小写不敏感匹配，且绝不解压音频", async () => {
  const sampleDeflate = buildSampleBeatSaberPack({ method: 8, withBom: true, infoFilename: "info.dat" });
  const inspectedDeflate = await inspectBeatSaberPackZip(sampleDeflate.zip);
  assert.deepEqual(inspectedDeflate, {
    hash: sampleDeflate.hash,
    songName: "Yoru ni Kakeru",
    artist: "YOASOBI",
    mapper: "Mapper",
    audioFilename: "song.egg",
    hasCover: true,
  });

  // 即使音频条目里的 compressed/deflate 负载是故意破坏的字节，因为绝不解压音频，也应校验通过。
  const sampleStoreNested = buildSampleBeatSaberPack({
    method: 0,
    prefix: "MySongFolder/",
    withCover: false,
    extraFiles: [
      { name: "__MACOSX/MySongFolder/._Info.dat", data: new Uint8Array([0x00, 0x05]), method: 0 },
    ],
  });
  const inspectedNested = await inspectBeatSaberPackZip(sampleStoreNested.zip);
  assert.equal(inspectedNested.hash, sampleStoreNested.hash);
  assert.equal(inspectedNested.hasCover, false);

  // 故意放一个损坏的 deflate 音频流：确认检查器根本不会去解压它。
  const encoder = new TextEncoder();
  const infoBytes = encoder.encode(JSON.stringify({
    _version: "2.0.0",
    _songName: "No Audio Inflate",
    _songAuthorName: "Artist",
    _levelAuthorName: "Mapper",
    _songFilename: "track.egg",
    _difficultyBeatmapSets: [{ _beatmapCharacteristicName: "Standard", _difficultyBeatmaps: [{ _beatmapFilename: "Normal.dat" }] }],
  }));
  const diffBytes = encoder.encode(JSON.stringify({ version: "3.2.0", colorNotes: [] }));
  const brokenAudioZip = buildTestZip([
    { name: "Info.dat", data: infoBytes, method: 8 },
    { name: "Normal.dat", data: diffBytes, method: 8 },
    { name: "track.egg", data: new Uint8Array([1, 2, 3, 4]), method: 8, overrideCrc32: 0xdeadbeef },
  ]);
  const noInflate = await inspectBeatSaberPackZip(brokenAudioZip);
  assert.equal(noInflate.hash, createHash("sha1").update(infoBytes).update(diffBytes).digest("hex"));
});

test("inspectBeatSaberPackZip 兼容 Beat Saber v4 Info.dat 并按 SongCore 顺序计算 SHA1", async () => {
  const encoder = new TextEncoder();
  const infoBytes = encoder.encode(JSON.stringify({
    version: "4.0.0",
    song: { title: "V4 Song", author: "V4 Artist" },
    audio: { songFilename: "song.ogg", audioDataFilename: "AudioData.dat" },
    coverImageFilename: "cover.png",
    difficultyBeatmaps: [
      {
        beatmapDataFilename: "Expert.beatmap.dat",
        lightshowDataFilename: "Common.lightshow.dat",
        beatmapAuthors: { mappers: ["Alice", "Bob"] },
      },
    ],
  }));
  const audioData = encoder.encode(JSON.stringify({ version: "4.0.0", bpmData: [] }));
  const beatmapData = encoder.encode(JSON.stringify({ version: "4.0.0", colorNotes: [] }));
  const lightshowData = encoder.encode(JSON.stringify({ version: "4.0.0", basicEvents: [] }));
  const zip = buildTestZip([
    { name: "Info.dat", data: infoBytes, method: 8 },
    { name: "AudioData.dat", data: audioData, method: 8 },
    { name: "Expert.beatmap.dat", data: beatmapData, method: 8 },
    { name: "Common.lightshow.dat", data: lightshowData, method: 8 },
    { name: "song.ogg", data: new Uint8Array([1, 2, 3]), method: 0 },
    { name: "cover.png", data: new Uint8Array([0x89, 0x50]), method: 0 },
  ]);
  const expected = createHash("sha1")
    .update(infoBytes)
    .update(audioData)
    .update(beatmapData)
    .update(lightshowData)
    .digest("hex");
  const inspected = await inspectBeatSaberPackZip(zip);
  assert.deepEqual(inspected, {
    hash: expected,
    songName: "V4 Song",
    artist: "V4 Artist",
    mapper: "Alice, Bob",
    audioFilename: "song.ogg",
    hasCover: true,
  });
});

test("inspectBeatSaberPackZip 拒绝路径穿越、加密条目、条目超限、缺难度或音频缺失", async () => {
  const base = buildSampleBeatSaberPack();
  assert.ok((await inspectBeatSaberPackZip(base.zip)).hash);

  // Zip slip
  await assert.rejects(
    inspectBeatSaberPackZip(buildSampleBeatSaberPack({ extraFiles: [{ name: "../evil.txt", data: "x", method: 0 }] }).zip),
    /traversal/i,
  );
  await assert.rejects(
    inspectBeatSaberPackZip(buildSampleBeatSaberPack({ extraFiles: [{ name: "/etc/passwd", data: "x", method: 0 }] }).zip),
    /absolute/i,
  );

  // 加密标记
  const encrypted = buildTestZip([
    { name: "Info.dat", data: "{}", method: 0, flags: 0x0001 },
  ]);
  await assert.rejects(inspectBeatSaberPackZip(encrypted), /Encrypted/i);

  // 超过 512 条目
  const tooManyFiles = Array.from({ length: 513 }, (_, i) => ({
    name: `f${i}.txt`,
    data: "a",
    method: 0 as const,
  }));
  await assert.rejects(inspectBeatSaberPackZip(buildTestZip(tooManyFiles)), /512/);

  // 缺失引用的难度 .dat
  const missingDiff = buildTestZip([
    {
      name: "Info.dat",
      data: JSON.stringify({
        _version: "2.0.0",
        _songName: "Missing Diff",
        _levelAuthorName: "M",
        _songFilename: "song.egg",
        _difficultyBeatmapSets: [{ _difficultyBeatmaps: [{ _beatmapFilename: "Nope.dat" }] }],
      }),
      method: 0,
    },
    { name: "song.egg", data: new Uint8Array([1, 2]), method: 0 },
  ]);
  await assert.rejects(inspectBeatSaberPackZip(missingDiff), /Missing beatmap/i);

  // 音频缺失或空文件
  const emptyAudio = buildSampleBeatSaberPack({ audioBytes: new Uint8Array(0) });
  await assert.rejects(inspectBeatSaberPackZip(emptyAudio.zip), /audio/i);
});

test("inspectBeatSaberPackZip 兼容 macOS NFD 音频与谱面文件名与 Info.dat NFC 匹配", async () => {
  const nfcAudio = "ガールズバンドクライ.egg".normalize("NFC");
  const nfdAudio = nfcAudio.normalize("NFD");
  assert.notEqual(nfcAudio, nfdAudio);
  const diffBytes = Buffer.from(JSON.stringify({ version: "3.2.0", colorNotes: [] }), "utf8");
  const infoBytes = Buffer.from(
    JSON.stringify({
      _version: "2.1.0",
      _songName: "Wrong World",
      _songAuthorName: "Togenashi Togeari",
      _levelAuthorName: "Scorefam",
      _songFilename: nfcAudio,
      _difficultyBeatmapSets: [{ _difficultyBeatmaps: [{ _beatmapFilename: "ExpertPlusStandard.dat" }] }],
    }),
    "utf8",
  );
  const zip = buildTestZip([
    { name: "Info.dat", data: infoBytes, method: 8 },
    { name: "ExpertPlusStandard.dat", data: diffBytes, method: 8 },
    { name: nfdAudio, data: new Uint8Array([0x4f, 0x67, 0x67, 0x53]), method: 0 },
  ]);
  const expectedHash = createHash("sha1").update(infoBytes).update(diffBytes).digest("hex");
  const inspected = await inspectBeatSaberPackZip(zip);
  assert.equal(inspected.hash, expectedHash);
  assert.equal(inspected.audioFilename, nfcAudio);
});
