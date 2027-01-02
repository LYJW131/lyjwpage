import { createHash } from "node:crypto";
import { deflateRawSync } from "node:zlib";

export interface TestZipFile {
  name: string;
  data: Uint8Array | string;
  method?: 0 | 8;
  flags?: number;
  overrideUncompressedSize?: number;
  overrideCrc32?: number;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.byteLength; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

export function buildTestZip(files: TestZipFile[], comment = ""): Uint8Array {
  const encoder = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;

  for (const file of files) {
    const nameBytes = encoder.encode(file.name);
    const raw = typeof file.data === "string" ? encoder.encode(file.data) : file.data;
    const method = file.method ?? 8;
    const flags = file.flags ?? 0x0800;
    const compressed = method === 8 ? new Uint8Array(deflateRawSync(raw)) : raw;
    const entryCrc = file.overrideCrc32 ?? crc32(raw);
    const uncompSize = file.overrideUncompressedSize ?? raw.byteLength;

    const lfh = new Uint8Array(30 + nameBytes.byteLength + compressed.byteLength);
    const lv = new DataView(lfh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, flags, true);
    lv.setUint16(8, method, true);
    lv.setUint32(14, entryCrc, true);
    lv.setUint32(18, compressed.byteLength, true);
    lv.setUint32(22, uncompSize, true);
    lv.setUint16(26, nameBytes.byteLength, true);
    lfh.set(nameBytes, 30);
    lfh.set(compressed, 30 + nameBytes.byteLength);
    locals.push(lfh);

    const cdfh = new Uint8Array(46 + nameBytes.byteLength);
    const cv = new DataView(cdfh.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, flags, true);
    cv.setUint16(10, method, true);
    cv.setUint32(16, entryCrc, true);
    cv.setUint32(20, compressed.byteLength, true);
    cv.setUint32(24, uncompSize, true);
    cv.setUint16(28, nameBytes.byteLength, true);
    cv.setUint32(42, offset, true);
    cdfh.set(nameBytes, 46);
    centrals.push(cdfh);

    offset += lfh.byteLength;
  }

  const cdOffset = offset;
  let cdSize = 0;
  for (const c of centrals) cdSize += c.byteLength;

  const commentBytes = encoder.encode(comment);
  const eocd = new Uint8Array(22 + commentBytes.byteLength);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, cdOffset, true);
  ev.setUint16(20, commentBytes.byteLength, true);
  eocd.set(commentBytes, 22);

  const total = offset + cdSize + eocd.byteLength;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const part of [...locals, ...centrals, eocd]) {
    out.set(part, pos);
    pos += part.byteLength;
  }
  return out;
}

export function buildSampleBeatSaberPack(opts: {
  songName?: string;
  artist?: string;
  mapper?: string;
  prefix?: string;
  method?: 0 | 8;
  withBom?: boolean;
  withCover?: boolean;
  audioBytes?: Uint8Array;
  infoFilename?: string;
  extraFiles?: TestZipFile[];
} = {}): { zip: Uint8Array; hash: string; infoBytes: Uint8Array; diffBytes: Uint8Array[] } {
  const prefix = opts.prefix ?? "";
  const method = opts.method ?? 8;
  const infoObj = {
    _version: "2.0.0",
    _songName: opts.songName ?? "Yoru ni Kakeru",
    _songSubName: "",
    _songAuthorName: opts.artist ?? "YOASOBI",
    _levelAuthorName: opts.mapper ?? "Mapper",
    _beatsPerMinute: 130,
    _songFilename: "song.egg",
    _coverImageFilename: opts.withCover === false ? "" : "cover.jpg",
    _difficultyBeatmapSets: [
      {
        _beatmapCharacteristicName: "Standard",
        _difficultyBeatmaps: [
          { _difficulty: "Hard", _beatmapFilename: "HardStandard.dat" },
          { _difficulty: "ExpertPlus", _beatmapFilename: "ExpertPlusStandard.dat" },
        ],
      },
    ],
  };

  const encoder = new TextEncoder();
  const infoJson = `${opts.withBom ? "\uFEFF" : ""}${JSON.stringify(infoObj)}`;
  const infoBytes = encoder.encode(infoJson);
  const hardBytes = encoder.encode(JSON.stringify({ version: "3.2.0", colorNotes: [{ b: 1, x: 1, y: 0, c: 0, d: 1 }] }));
  const expBytes = encoder.encode(JSON.stringify({ version: "3.2.0", colorNotes: [{ b: 2, x: 2, y: 1, c: 1, d: 0 }] }));
  const audioBytes = opts.audioBytes ?? new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02, 0xde, 0xad]);

  const files: TestZipFile[] = [
    { name: `${prefix}${opts.infoFilename ?? "Info.dat"}`, data: infoBytes, method },
    { name: `${prefix}hardstandard.dat`, data: hardBytes, method },
    { name: `${prefix}ExpertPlusStandard.dat`, data: expBytes, method },
    { name: `${prefix}song.egg`, data: audioBytes, method: 0 },
  ];
  if (opts.withCover !== false) {
    files.push({ name: `${prefix}cover.jpg`, data: new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), method: 0 });
  }
  if (opts.extraFiles) files.push(...opts.extraFiles);

  const hash = createHash("sha1")
    .update(infoBytes)
    .update(hardBytes)
    .update(expBytes)
    .digest("hex");

  return { zip: buildTestZip(files), hash, infoBytes, diffBytes: [hardBytes, expBytes] };
}
