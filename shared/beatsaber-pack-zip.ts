import { object } from "@shared/json";

const MAX_BEATSABER_PACK_ZIP_BYTES = 64 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 512;
const MAX_INFO_DAT_BYTES = 1 * 1024 * 1024;
const MAX_BEATMAP_DAT_BYTES = 16 * 1024 * 1024;
const MAX_TOTAL_DAT_BYTES = 32 * 1024 * 1024;

const ZIP_LFH_SIG = 0x04034b50;
const ZIP_CDFH_SIG = 0x02014b50;
const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_METHOD_STORE = 0;
const ZIP_METHOD_DEFLATE = 8;

const HEX_CHARS = "0123456789abcdef";
const UTF8_DECODER = new TextDecoder("utf-8");

export interface InspectedBeatSaberPack {
  hash: string;
  songName: string;
  artist?: string;
  mapper: string;
  audioFilename: string;
  hasCover: boolean;
}

function stripControls(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) out += raw[i];
  }
  return out;
}

function cleanMetadataText(value: unknown, maxChars: number): string {
  if (typeof value !== "string") return "";
  return stripControls(value).trim().slice(0, maxChars);
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.byteLength; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    const b = bytes[i];
    out += HEX_CHARS[b >>> 4] + HEX_CHARS[b & 0x0f];
  }
  return out;
}

interface ZipCentralEntry {
  path: string;
  compressionMethod: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

function normalizeZipPath(rawName: string): { path: string; isDir: boolean } {
  if (!rawName || rawName.includes("\0")) {
    throw new Error("Invalid ZIP entry path");
  }
  if (rawName.startsWith("/") || rawName.startsWith("\\") || /^[A-Za-z]:/.test(rawName)) {
    throw new Error("ZIP entry uses absolute path");
  }
  const normalized = rawName.replaceAll("\\", "/");
  const isDir = normalized.endsWith("/");
  const rawSegments = normalized.split("/");
  const kept: string[] = [];
  for (let i = 0; i < rawSegments.length; i++) {
    const seg = rawSegments[i];
    if (seg === "..") throw new Error("ZIP entry contains path traversal");
    if (seg === "" && i === rawSegments.length - 1 && isDir) continue;
    if (seg === "." && kept.length === 0) continue;
    if (seg === "") throw new Error("ZIP entry contains empty path segment");
    kept.push(seg);
  }
  return { path: kept.join("/"), isDir };
}

function normalizeRelativeRef(rawRef: unknown, label: string): string {
  if (typeof rawRef !== "string" || !rawRef.trim()) {
    throw new Error(`Invalid ${label} in Info.dat`);
  }
  if (rawRef.includes("\0") || rawRef.startsWith("/") || rawRef.startsWith("\\") || /^[A-Za-z]:/.test(rawRef)) {
    throw new Error(`Unsafe ${label} path in Info.dat`);
  }
  const normalized = rawRef.replaceAll("\\", "/");
  const segments = normalized.split("/");
  const kept: string[] = [];
  for (const seg of segments) {
    if (seg === "..") throw new Error(`Path traversal in ${label}`);
    if (seg === "." && kept.length === 0) continue;
    if (!seg) throw new Error(`Invalid ${label} path in Info.dat`);
    kept.push(seg);
  }
  if (kept.length === 0) throw new Error(`Invalid ${label} in Info.dat`);
  return kept.join("/");
}

function parseZipCentralDirectory(bytes: Uint8Array): { entries: ZipCentralEntry[]; cdOffset: number } {
  if (bytes.byteLength < 22) throw new Error("ZIP archive is truncated");
  if (bytes.byteLength > MAX_BEATSABER_PACK_ZIP_BYTES) throw new Error("ZIP archive exceeds size limit");

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const minEocd = Math.max(0, bytes.byteLength - 22 - 0xffff);
  let eocdOffset = -1;
  for (let i = bytes.byteLength - 22; i >= minEocd; i--) {
    if (view.getUint32(i, true) === ZIP_EOCD_SIG) {
      const commentLen = view.getUint16(i + 20, true);
      if (i + 22 + commentLen === bytes.byteLength) {
        eocdOffset = i;
        break;
      }
    }
  }
  if (eocdOffset < 0) throw new Error("Missing ZIP End of Central Directory");

  const diskNumber = view.getUint16(eocdOffset + 4, true);
  const cdDisk = view.getUint16(eocdOffset + 6, true);
  const entriesOnDisk = view.getUint16(eocdOffset + 8, true);
  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);

  if (diskNumber !== 0 || cdDisk !== 0 || entriesOnDisk !== totalEntries) {
    throw new Error("Multi-disk ZIP archives are not supported");
  }
  if (totalEntries === 0) throw new Error("ZIP archive is empty");
  if (totalEntries > MAX_ZIP_ENTRIES) throw new Error(`ZIP archive exceeds ${MAX_ZIP_ENTRIES} entry limit`);
  if (cdSize === 0xffffffff || cdOffset === 0xffffffff || cdOffset + cdSize > eocdOffset) {
    throw new Error("Invalid ZIP Central Directory bounds");
  }

  const cdEnd = cdOffset + cdSize;
  const entries: ZipCentralEntry[] = [];
  let pos = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > cdEnd || view.getUint32(pos, true) !== ZIP_CDFH_SIG) {
      throw new Error("Malformed ZIP Central Directory entry");
    }
    const flags = view.getUint16(pos + 8, true);
    if ((flags & 0x0041) !== 0) {
      throw new Error("Encrypted ZIP entries are not supported");
    }
    const compressionMethod = view.getUint16(pos + 10, true);
    const entryCrc32 = view.getUint32(pos + 16, true);
    const compressedSize = view.getUint32(pos + 20, true);
    const uncompressedSize = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localHeaderOffset = view.getUint32(pos + 42, true);

    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      throw new Error("ZIP64 entries are not supported");
    }
    const nextPos = pos + 46 + nameLen + extraLen + commentLen;
    if (nextPos > cdEnd) throw new Error("Truncated ZIP Central Directory entry");

    const rawName = UTF8_DECODER.decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
    const { path, isDir } = normalizeZipPath(rawName);
    pos = nextPos;

    if (isDir || !path || path === "__MACOSX" || path.startsWith("__MACOSX/")) continue;
    if (compressionMethod !== ZIP_METHOD_STORE && compressionMethod !== ZIP_METHOD_DEFLATE) {
      throw new Error(`Unsupported ZIP compression method: ${compressionMethod}`);
    }
    if (localHeaderOffset >= cdOffset || compressedSize > cdOffset - localHeaderOffset) {
      throw new Error("ZIP entry offset out of bounds");
    }

    entries.push({
      path,
      compressionMethod,
      crc32: entryCrc32,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
  }

  return { entries, cdOffset };
}

async function inflateRawBounded(compressed: Uint8Array, maxBytes: number): Promise<Uint8Array> {
  const ds = new DecompressionStream("deflate-raw");
  const writer = ds.writable.getWriter();
  let abortedForLimit = false;
  let writeError: unknown = null;
  const writeDone = (async () => {
    try {
      await writer.write(compressed as Uint8Array<ArrayBuffer>);
      await writer.close();
    } catch (error) {
      if (!abortedForLimit) writeError = error;
    }
  })();

  const reader = ds.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        abortedForLimit = true;
        await reader.cancel();
        throw new Error("Decompressed ZIP entry exceeds size limit");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  await writeDone;
  if (writeError) throw writeError;

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function extractZipEntry(
  zipBytes: Uint8Array,
  cdOffset: number,
  entry: ZipCentralEntry,
  maxBytes: number,
): Promise<Uint8Array> {
  if (entry.uncompressedSize > maxBytes) {
    throw new Error(`ZIP entry ${entry.path} exceeds size limit`);
  }
  if (entry.localHeaderOffset + 30 > cdOffset) {
    throw new Error("ZIP local file header out of bounds");
  }
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  if (view.getUint32(entry.localHeaderOffset, true) !== ZIP_LFH_SIG) {
    throw new Error("Invalid ZIP local file header signature");
  }
  const lfhFlags = view.getUint16(entry.localHeaderOffset + 6, true);
  if ((lfhFlags & 0x0041) !== 0) {
    throw new Error("Encrypted ZIP entries are not supported");
  }
  const lfhMethod = view.getUint16(entry.localHeaderOffset + 8, true);
  if (lfhMethod !== entry.compressionMethod) {
    throw new Error("ZIP compression method mismatch");
  }
  const lfhNameLen = view.getUint16(entry.localHeaderOffset + 26, true);
  const lfhExtraLen = view.getUint16(entry.localHeaderOffset + 28, true);
  const dataStart = entry.localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > cdOffset) {
    throw new Error("ZIP entry payload out of bounds");
  }

  const slice = zipBytes.subarray(dataStart, dataEnd);
  let out: Uint8Array;
  if (entry.compressionMethod === ZIP_METHOD_STORE) {
    if (entry.compressedSize !== entry.uncompressedSize) {
      throw new Error("Stored ZIP entry size mismatch");
    }
    out = slice;
  } else {
    out = await inflateRawBounded(slice, maxBytes);
    if (out.byteLength !== entry.uncompressedSize) {
      throw new Error("Deflated ZIP entry size mismatch");
    }
  }
  if (crc32(out) !== entry.crc32) {
    throw new Error(`ZIP entry CRC mismatch: ${entry.path}`);
  }
  return out;
}

function packEntryLookupKey(rel: string): string {
  return rel.normalize("NFC").toLowerCase();
}

function locatePackRoot(entries: ZipCentralEntry[]): {
  infoEntry: ZipCentralEntry;
  filesByLowerRel: Map<string, ZipCentralEntry>;
} {
  const rootInfos = entries.filter((entry) => !entry.path.includes("/") && entry.path.toLowerCase() === "info.dat");
  let basePrefix = "";
  let infoEntry: ZipCentralEntry | undefined;

  if (rootInfos.length > 1) {
    throw new Error("Duplicate Info.dat in ZIP root");
  }
  if (rootInfos.length === 1) {
    infoEntry = rootInfos[0];
  } else {
    const nestedInfos = entries.filter((entry) => {
      const slash = entry.path.indexOf("/");
      if (slash <= 0) return false;
      const rest = entry.path.slice(slash + 1);
      return !rest.includes("/") && rest.toLowerCase() === "info.dat";
    });
    if (nestedInfos.length === 0) throw new Error("Missing Info.dat in ZIP");
    if (nestedInfos.length > 1) throw new Error("Multiple Info.dat files found in ZIP");
    infoEntry = nestedInfos[0];
    basePrefix = infoEntry.path.slice(0, infoEntry.path.indexOf("/") + 1);
  }

  const filesByLowerRel = new Map<string, ZipCentralEntry>();
  for (const entry of entries) {
    if (!entry.path.startsWith(basePrefix)) continue;
    const rel = entry.path.slice(basePrefix.length);
    if (!rel) continue;
    const key = packEntryLookupKey(rel);
    if (filesByLowerRel.has(key)) {
      throw new Error(`Duplicate ZIP entry: ${rel}`);
    }
    filesByLowerRel.set(key, entry);
  }

  return { infoEntry, filesByLowerRel };
}

interface ParsedInfoDat {
  songName: string;
  artist?: string;
  mapper: string;
  audioFilename: string;
  coverFilename?: string;
  hashedDatFiles: string[];
}

function parseInfoDat(infoBytes: Uint8Array): ParsedInfoDat {
  let text = UTF8_DECODER.decode(infoBytes);
  if (text.startsWith("\uFEFF")) text = text.slice(1);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new Error("Info.dat is not valid JSON");
  }
  const row = object(parsed);
  if (!row) throw new Error("Info.dat root must be a JSON object");

  // Beat Saber v4 Info.dat：拼接 Info.dat + audio.audioDataFilename + 各难度的 beatmapDataFilename 与 lightshowDataFilename（与 SongCore 一致）。
  if (typeof row.version === "string" && row.version.startsWith("4.") && Array.isArray(row.difficultyBeatmaps)) {
    const songObj = object(row.song);
    const audioObj = object(row.audio);
    const songName = cleanMetadataText(songObj?.title, 256);
    if (!songName) throw new Error("Info.dat missing song.title");
    const artist = cleanMetadataText(songObj?.author, 256);
    const audioFilename = normalizeRelativeRef(audioObj?.songFilename, "audio.songFilename");
    const coverFilename = typeof row.coverImageFilename === "string" && row.coverImageFilename.trim()
      ? normalizeRelativeRef(row.coverImageFilename, "coverImageFilename")
      : undefined;

    const hashedDatFiles: string[] = [];
    if (typeof audioObj?.audioDataFilename === "string" && audioObj.audioDataFilename.trim()) {
      hashedDatFiles.push(normalizeRelativeRef(audioObj.audioDataFilename, "audio.audioDataFilename"));
    }
    const mappers: string[] = [];
    const seenMappers = new Set<string>();
    for (const rawDiff of row.difficultyBeatmaps) {
      const diff = object(rawDiff);
      if (!diff) throw new Error("Invalid difficultyBeatmaps entry in Info.dat");
      hashedDatFiles.push(normalizeRelativeRef(diff.beatmapDataFilename, "beatmapDataFilename"));
      if (typeof diff.lightshowDataFilename === "string" && diff.lightshowDataFilename.trim()) {
        hashedDatFiles.push(normalizeRelativeRef(diff.lightshowDataFilename, "lightshowDataFilename"));
      }
      const authors = object(diff.beatmapAuthors);
      if (Array.isArray(authors?.mappers)) {
        for (const m of authors.mappers) {
          const cleaned = cleanMetadataText(m, 128);
          if (cleaned && !seenMappers.has(cleaned)) {
            seenMappers.add(cleaned);
            mappers.push(cleaned);
          }
        }
      }
    }
    if (row.difficultyBeatmaps.length === 0) {
      throw new Error("Info.dat has no difficulty beatmaps");
    }
    return {
      songName,
      ...(artist ? { artist } : {}),
      mapper: mappers.join(", ").slice(0, 128),
      audioFilename,
      coverFilename,
      hashedDatFiles,
    };
  }

  // Beat Saber v2.x Info.dat（主流自定义谱面格式）：拼接 Info.dat + 按 _difficultyBeatmapSets -> _difficultyBeatmaps 顺序的 _beatmapFilename。
  const songName = cleanMetadataText(row._songName, 256);
  if (!songName) throw new Error("Info.dat missing _songName");
  const artist = cleanMetadataText(row._songAuthorName, 256);
  const mapper = cleanMetadataText(row._levelAuthorName, 128);
  const audioFilename = normalizeRelativeRef(row._songFilename, "_songFilename");
  const coverFilename = typeof row._coverImageFilename === "string" && row._coverImageFilename.trim()
    ? normalizeRelativeRef(row._coverImageFilename, "_coverImageFilename")
    : undefined;

  if (!Array.isArray(row._difficultyBeatmapSets) || row._difficultyBeatmapSets.length === 0) {
    throw new Error("Info.dat missing _difficultyBeatmapSets");
  }
  const hashedDatFiles: string[] = [];
  for (const rawSet of row._difficultyBeatmapSets) {
    const set = object(rawSet);
    if (!set || !Array.isArray(set._difficultyBeatmaps)) {
      throw new Error("Invalid _difficultyBeatmapSets entry in Info.dat");
    }
    for (const rawDiff of set._difficultyBeatmaps) {
      const diff = object(rawDiff);
      if (!diff) throw new Error("Invalid _difficultyBeatmaps entry in Info.dat");
      hashedDatFiles.push(normalizeRelativeRef(diff._beatmapFilename, "_beatmapFilename"));
    }
  }
  if (hashedDatFiles.length === 0) {
    throw new Error("Info.dat has no difficulty beatmaps");
  }

  return {
    songName,
    ...(artist ? { artist } : {}),
    mapper,
    audioFilename,
    coverFilename,
    hashedDatFiles,
  };
}

export async function inspectBeatSaberPackZip(zipBytes: Uint8Array): Promise<InspectedBeatSaberPack> {
  const { entries, cdOffset } = parseZipCentralDirectory(zipBytes);
  const { infoEntry, filesByLowerRel } = locatePackRoot(entries);

  const infoBytes = await extractZipEntry(zipBytes, cdOffset, infoEntry, MAX_INFO_DAT_BYTES);
  const info = parseInfoDat(infoBytes);

  // 音频仅校验存在于 Central Directory 且非空，绝不解压大音频文件。
  const audioEntry = filesByLowerRel.get(packEntryLookupKey(info.audioFilename));
  if (!audioEntry || audioEntry.uncompressedSize === 0 || audioEntry.compressedSize === 0) {
    throw new Error(`Missing or empty audio file in ZIP: ${info.audioFilename}`);
  }

  const coverEntry = info.coverFilename ? filesByLowerRel.get(packEntryLookupKey(info.coverFilename)) : undefined;
  const hasCover = Boolean(coverEntry && coverEntry.uncompressedSize > 0);

  const extractedCache = new Map<string, Uint8Array>();
  let totalExtractedBytes = infoBytes.byteLength;
  let totalHashBytes = infoBytes.byteLength;
  const parts: Uint8Array[] = [infoBytes];

  for (const filename of info.hashedDatFiles) {
    const key = packEntryLookupKey(filename);
    let datBytes = extractedCache.get(key);
    if (!datBytes) {
      const datEntry = filesByLowerRel.get(key);
      if (!datEntry) {
        throw new Error(`Missing beatmap file in ZIP: ${filename}`);
      }
      const remaining = MAX_TOTAL_DAT_BYTES - totalExtractedBytes;
      if (remaining <= 0) {
        throw new Error("Extracted beatmap files exceed total size limit");
      }
      datBytes = await extractZipEntry(zipBytes, cdOffset, datEntry, Math.min(MAX_BEATMAP_DAT_BYTES, remaining));
      totalExtractedBytes += datBytes.byteLength;
      extractedCache.set(key, datBytes);
    }
    totalHashBytes += datBytes.byteLength;
    if (totalHashBytes > MAX_TOTAL_DAT_BYTES) {
      throw new Error("Hashed beatmap files exceed total size limit");
    }
    parts.push(datBytes);
  }

  const combined = new Uint8Array(totalHashBytes);
  let offset = 0;
  for (const part of parts) {
    combined.set(part, offset);
    offset += part.byteLength;
  }

  const digest = new Uint8Array(await crypto.subtle.digest("SHA-1", combined));
  return {
    hash: bytesToHex(digest),
    songName: info.songName,
    ...(info.artist ? { artist: info.artist } : {}),
    mapper: info.mapper,
    audioFilename: info.audioFilename,
    hasCover,
  };
}
