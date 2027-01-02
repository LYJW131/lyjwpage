import { strFromU8, unzipSync } from 'fflate';
import { object as asObject } from '@shared/json';

import { defaultPackCache, normalizePackHash } from './pack-cache.js';
import {
  extractMapColorScheme,
  mirrorCutDirection,
  parseDifficultyDat,
  pickDifficultyFile,
} from './pack-parser.js';

export { extractMapColorScheme, mirrorCutDirection, parseDifficultyDat, pickDifficultyFile };

export const PACK_URL_PREFIX = '/api/beatsaber/packs/';
export const PACK_FETCH_TIMEOUT_MS = 30_000;
export const MAX_PACK_ZIP_BYTES = 120 * 1024 * 1024;
export const MAX_ZIP_ENTRIES = 512;
export const MAX_SINGLE_ENTRY_BYTES = 80 * 1024 * 1024;
export const MAX_TOTAL_UNCOMPRESSED_BYTES = 160 * 1024 * 1024;
export const MAX_INFO_DAT_BYTES = 4 * 1024 * 1024;
export const MAX_DIFF_DAT_BYTES = 32 * 1024 * 1024;
export const MAX_AUDIO_BYTES = 64 * 1024 * 1024;
export const MAX_COVER_BYTES = 8 * 1024 * 1024;

// Same-origin relative pack paths only; reject external hosts, protocol-relative URLs, and traversals.
const PACK_URL_RE = /^\/api\/beatsaber\/packs\/[A-Za-z0-9._~-]+(?:\?[A-Za-z0-9._~=&%-]+)?$/;

export function isValidPackUrl(packUrl) {
  if (typeof packUrl !== 'string') return false;
  if (!packUrl.startsWith(PACK_URL_PREFIX)) return false;
  if (packUrl.includes('..') || packUrl.includes('\\')) return false;
  return PACK_URL_RE.test(packUrl);
}

function normalizeZipPath(name) {
  return String(name || '')
    .normalize('NFC')
    .replace(/\\/g, '/')
    .replace(/^\.?\//, '');
}

function matchesZipFile(entryName, targetName) {
  if (!targetName) return false;
  const entryLower = normalizeZipPath(entryName).toLowerCase();
  const targetLower = normalizeZipPath(targetName).toLowerCase();
  return entryLower === targetLower || entryLower.endsWith('/' + targetLower);
}

function findUnzippedFile(files, targetName) {
  if (!files || !targetName) return null;
  for (const key of Object.keys(files)) {
    if (matchesZipFile(key, targetName)) return files[key];
  }
  return null;
}

function parseJsonWithBom(bytes, label) {
  const text = strFromU8(bytes).replace(/^\uFEFF/, '');
  try {
    const parsed = JSON.parse(text);
    const obj = asObject(parsed);
    if (!obj) throw new Error(`${label} is not a JSON object`);
    return obj;
  } catch (err) {
    const detail = err instanceof Error ? err.message : 'invalid JSON';
    throw new Error(`Failed to parse ${label}: ${detail}`, { cause: err });
  }
}

function validateAndUnzipTargets(zipBytes, options = {}) {
  const maxEntries = options.maxZipEntries ?? MAX_ZIP_ENTRIES;
  const maxSingleEntry = options.maxSingleEntryBytes ?? MAX_SINGLE_ENTRY_BYTES;
  const maxTotalBytes = options.maxTotalUncompressedBytes ?? MAX_TOTAL_UNCOMPRESSED_BYTES;
  const maxInfoBytes = options.maxInfoDatBytes ?? MAX_INFO_DAT_BYTES;
  const maxDiffBytes = options.maxDiffDatBytes ?? MAX_DIFF_DAT_BYTES;
  const maxAudioBytes = options.maxAudioBytes ?? MAX_AUDIO_BYTES;
  const maxCoverBytes = options.maxCoverBytes ?? MAX_COVER_BYTES;

  if (!(zipBytes instanceof Uint8Array) || zipBytes.byteLength === 0) {
    throw new Error('Empty map pack');
  }
  if (zipBytes.byteLength > (options.maxZipBytes ?? MAX_PACK_ZIP_BYTES)) {
    throw new Error('Map pack exceeds maximum compressed size');
  }

  // Pass 1: validate every central-directory entry size/count before allocating, and extract Info.dat only.
  let entryCount = 0;
  let totalUncompressed = 0;
  const infoFiles = unzipSync(zipBytes, {
    filter(file) {
      entryCount++;
      if (entryCount > maxEntries) {
        throw new Error('Map pack exceeds maximum file count');
      }
      const uncompressed = Number(file.originalSize || 0);
      if (!Number.isFinite(uncompressed) || uncompressed < 0 || uncompressed > maxSingleEntry) {
        throw new Error(`Map pack entry exceeds size limit: ${file.name}`);
      }
      totalUncompressed += uncompressed;
      if (totalUncompressed > maxTotalBytes) {
        throw new Error('Map pack exceeds maximum uncompressed size');
      }
      if (matchesZipFile(file.name, 'Info.dat')) {
        if (uncompressed > maxInfoBytes) {
          throw new Error('Info.dat exceeds size limit');
        }
        return true;
      }
      return false;
    },
  });

  const infoBytes = findUnzippedFile(infoFiles, 'Info.dat');
  if (!infoBytes) {
    throw new Error('Info.dat missing in map pack');
  }
  const info = parseJsonWithBom(infoBytes, 'Info.dat');

  const bmMeta = pickDifficultyFile(info, options.difficulty, options.mode);
  const diffFilename = typeof bmMeta?._beatmapFilename === 'string' ? bmMeta._beatmapFilename : null;
  const v4Audio = asObject(info.audio);
  const songFilename =
    typeof info._songFilename === 'string'
      ? info._songFilename
      : typeof v4Audio?.songFilename === 'string'
        ? v4Audio.songFilename
        : null;
  const coverFilename =
    typeof info._coverImageFilename === 'string'
      ? info._coverImageFilename
      : typeof info.coverImageFilename === 'string'
        ? info.coverImageFilename
        : null;

  // Pass 2: decompress only the referenced beatmap, audio, and optional cover files.
  const extracted = unzipSync(zipBytes, {
    filter(file) {
      const uncompressed = Number(file.originalSize || 0);
      if (diffFilename && matchesZipFile(file.name, diffFilename)) {
        if (uncompressed > maxDiffBytes) throw new Error('Difficulty file exceeds size limit');
        return true;
      }
      if (songFilename && matchesZipFile(file.name, songFilename)) {
        if (uncompressed > maxAudioBytes) throw new Error('Track audio exceeds size limit');
        return true;
      }
      if (coverFilename && matchesZipFile(file.name, coverFilename)) {
        if (uncompressed > maxCoverBytes) return false;
        return true;
      }
      return false;
    },
  });

  return {
    info,
    bmMeta,
    diffBytes: findUnzippedFile(extracted, diffFilename),
    audioBytes: findUnzippedFile(extracted, songFilename),
    coverBytes: findUnzippedFile(extracted, coverFilename),
  };
}

export function parseMapPackBytes(zipBytes, options = {}) {
  const { info, bmMeta, diffBytes, audioBytes, coverBytes } = validateAndUnzipTargets(zipBytes, options);

  const envIdx = bmMeta?._environmentNameIdx;
  const envNames = Array.isArray(info._environmentNames) ? info._environmentNames : null;
  const indexedEnv =
    Number.isInteger(envIdx) && envNames && typeof envNames[envIdx] === 'string' && envNames[envIdx]
      ? envNames[envIdx]
      : null;
  const environmentName =
    indexedEnv || (typeof info._environmentName === 'string' && info._environmentName ? info._environmentName : null);

  const mapColorScheme = extractMapColorScheme(bmMeta);
  const rawOffset = Number(info._songTimeOffset ?? 0);
  const songTimeOffset = Number.isFinite(rawOffset) ? rawOffset : 0;
  const v4Audio = asObject(info.audio);
  const rawBpm = Number(info._beatsPerMinute ?? v4Audio?.bpm ?? 0);
  const bpm = Number.isFinite(rawBpm) && rawBpm > 0 ? rawBpm : null;
  const rawNjs = Number(bmMeta?._noteJumpMovementSpeed ?? 0);
  const njs = Number.isFinite(rawNjs) && rawNjs > 0 ? rawNjs : null;

  let chart = null;
  let chromaPatch = null;
  if (diffBytes) {
    const diffJson = parseJsonWithBom(diffBytes, bmMeta?._beatmapFilename || 'difficulty.dat');
    const parsed = parseDifficultyDat(diffJson, { leftHanded: Boolean(options.leftHanded) });
    chart = parsed.chart;
    chromaPatch = parsed.chromaPatch;
  }

  return {
    info,
    songTimeOffset,
    bpm,
    njs,
    audioBytes: audioBytes ?? null,
    coverBytes: coverBytes ?? null,
    environmentName,
    mapColorScheme,
    chromaPatch,
    chart,
  };
}

function buildFetchSignal(timeoutMs, externalSignal) {
  let timeoutSignal = null;
  let timer = null;
  let controller = null;

  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    timeoutSignal = AbortSignal.timeout(timeoutMs);
  } else if (typeof AbortController !== 'undefined') {
    controller = new AbortController();
    timeoutSignal = controller.signal;
    timer = setTimeout(() => controller.abort(), timeoutMs);
  }

  if (externalSignal && timeoutSignal) {
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function') {
      return {
        signal: AbortSignal.any([timeoutSignal, externalSignal]),
        cleanup: () => {
          if (timer !== null) clearTimeout(timer);
        },
      };
    }
    const merged = new AbortController();
    const abortMerged = () => merged.abort();
    if (externalSignal.aborted || timeoutSignal.aborted) {
      merged.abort();
    } else {
      externalSignal.addEventListener('abort', abortMerged, { once: true });
      timeoutSignal.addEventListener('abort', abortMerged, { once: true });
    }
    return {
      signal: merged.signal,
      cleanup: () => {
        if (timer !== null) clearTimeout(timer);
        externalSignal.removeEventListener('abort', abortMerged);
        timeoutSignal.removeEventListener('abort', abortMerged);
      },
    };
  }

  return {
    signal: externalSignal || timeoutSignal || undefined,
    cleanup: () => {
      if (timer !== null) clearTimeout(timer);
    },
  };
}

export async function loadMapPack(params = {}) {
  const hash = normalizePackHash(params.hash);
  if (!hash) return null;

  const cache = params.cache ?? defaultPackCache;
  const fetchFn = params.fetchFn ?? fetch;
  const timeoutMs = params.timeoutMs ?? PACK_FETCH_TIMEOUT_MS;
  const externalSignal = params.signal;
  const parseOpts = {
    difficulty: params.difficulty,
    mode: params.mode,
    leftHanded: Boolean(params.leftHanded),
    maxZipBytes: params.maxZipBytes,
    maxZipEntries: params.maxZipEntries,
    maxSingleEntryBytes: params.maxSingleEntryBytes,
    maxTotalUncompressedBytes: params.maxTotalUncompressedBytes,
  };

  const cachedBytes = await cache.get(hash);
  if (cachedBytes) {
    try {
      const parsed = parseMapPackBytes(cachedBytes, parseOpts);
      return { hash, fromCache: true, ...parsed };
    } catch {
      // Cached entry is corrupted: evict and re-fetch if packUrl is available.
      await cache.delete(hash);
    }
  }

  if (externalSignal?.aborted) return null;

  const packUrl = params.packUrl;
  if (!isValidPackUrl(packUrl)) {
    return null;
  }

  const { signal, cleanup } = buildFetchSignal(timeoutMs, externalSignal);
  let res;
  try {
    res = await fetchFn(packUrl, signal ? { signal } : undefined);
  } finally {
    cleanup();
  }

  if (!res || !res.ok) {
    throw new Error(`Map pack fetch failed (${res ? res.status : 'network'})`);
  }

  const contentLength = Number(res.headers?.get?.('content-length') ?? 0);
  const maxZipBytes = params.maxZipBytes ?? MAX_PACK_ZIP_BYTES;
  if (Number.isFinite(contentLength) && contentLength > maxZipBytes) {
    throw new Error('Map pack exceeds maximum compressed size');
  }

  const rawBuffer = await res.arrayBuffer();
  if (externalSignal?.aborted) return null;

  const zipBytes = new Uint8Array(rawBuffer);
  const parsed = parseMapPackBytes(zipBytes, parseOpts);

  await cache.put(hash, zipBytes);
  return { hash, fromCache: false, ...parsed };
}
