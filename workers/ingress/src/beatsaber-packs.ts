import {
  BEATSABER_PACK_MANIFEST_KEY,
  MAX_BEATSABER_PACK_BYTES,
  beatSaberPackObjectKey,
  emptyBeatSaberPackManifest,
  inspectBeatSaberPackZip,
  parseBeatSaberPackHash,
  parseBeatSaberPackManifest,
  sanitizePackFolderName,
  type BeatSaberPackManifest,
  type BeatSaberPackManifestItem,
  type BeatSaberPackSource,
} from "@shared/beatsaber-packs";
import { jsonResponse } from "@shared/http-origins";

import { authorize } from "./access-auth";
import { handleBeatSaverImport, isAllowedBeatSaverDownloadUrl } from "./beatsaber-beatsaver";
import { previewWorkerEnabled, type Env } from "./env";

export { isAllowedBeatSaverDownloadUrl };

export const QUEST_PACKS_PATH = "/api/ingest/quest/packs";
export const QUEST_PACKS_PREFIX = "/api/ingest/quest/packs/";

const MAX_CAS_ATTEMPTS = 5;
const VALID_PACK_SOURCES: ReadonlySet<string> = new Set(["quest", "beatsaver", "seed"]);

export interface BeatSaberPacksDeps {
  fetch?: typeof fetch;
  now?: () => number;
}

class PackTooLargeError extends Error {}
class ManifestConflictError extends Error {}
class ManifestCorruptError extends Error {}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseContentLength(header: string | null): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) ? value : null;
}

export async function readBoundedPackBytes(
  stream: ReadableStream<Uint8Array> | null,
  maxBytes: number = MAX_BEATSABER_PACK_BYTES,
  expectedLength: number | null = null,
): Promise<Uint8Array> {
  if (!stream) return new Uint8Array();
  const reader = stream.getReader();
  const preallocSize = expectedLength !== null && expectedLength > 0 && expectedLength <= maxBytes ? expectedLength : null;
  let prealloc: Uint8Array | null = preallocSize !== null ? new Uint8Array(preallocSize) : null;
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const nextTotal = total + value.byteLength;
      if (nextTotal > maxBytes) {
        await reader.cancel();
        throw new PackTooLargeError("Pack exceeds size limit");
      }
      if (prealloc !== null) {
        if (nextTotal <= prealloc.byteLength) {
          prealloc.set(value, total);
        } else {
          if (total > 0) chunks.push(prealloc.subarray(0, total));
          prealloc = null;
          chunks.push(value);
        }
      } else {
        chunks.push(value);
      }
      total = nextTotal;
    }
  } finally {
    reader.releaseLock();
  }
  if (prealloc !== null) {
    return total === prealloc.byteLength ? prealloc : prealloc.subarray(0, total);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function formatDefaultFolderName(songName: string, mapper: string): string {
  return mapper ? `${songName} - ${mapper}` : songName;
}

function decodeFolderHeader(raw: string | null): string {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return "";
  try {
    return decodeURIComponent(trimmed);
  } catch {
    return trimmed;
  }
}

function parseSourceHeader(request: Request): BeatSaberPackSource | null {
  const raw = request.headers.get("X-BeatSaber-Source")?.trim().toLowerCase();
  if (!raw) return "quest";
  return VALID_PACK_SOURCES.has(raw) ? (raw as BeatSaberPackSource) : null;
}

async function updateManifestCas<T>(
  bucket: R2Bucket,
  mutate: (manifest: BeatSaberPackManifest) => T,
): Promise<T> {
  for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
    const existing = await bucket.get(BEATSABER_PACK_MANIFEST_KEY);
    let manifest: BeatSaberPackManifest;
    let onlyIf: R2Conditional;
    if (existing === null) {
      manifest = emptyBeatSaberPackManifest();
      onlyIf = { etagDoesNotMatch: "*" };
    } else {
      let parsed: unknown;
      try {
        parsed = await existing.json();
      } catch {
        throw new ManifestCorruptError("manifest.json 不是合法 JSON");
      }
      const validated = parseBeatSaberPackManifest(parsed);
      if (!validated) throw new ManifestCorruptError("manifest.json 结构无效");
      manifest = validated;
      onlyIf = { etagMatches: existing.etag };
    }

    const result = mutate(manifest);
    const written = await bucket.put(BEATSABER_PACK_MANIFEST_KEY, JSON.stringify(manifest), {
      httpMetadata: { contentType: "application/json; charset=utf-8" },
      onlyIf,
    });
    if (written !== null) return result;
  }
  throw new ManifestConflictError("manifest 并发更新冲突，请重试");
}

function casErrorResponse(error: unknown): Response {
  if (error instanceof ManifestConflictError) {
    return jsonResponse({ ok: false, error: error.message }, { status: 409 });
  }
  if (error instanceof ManifestCorruptError) {
    return jsonResponse({ ok: false, error: error.message }, { status: 500 });
  }
  console.error("[beatsaber-packs] manifest write failed", reason(error));
  return jsonResponse({ ok: false, error: "更新 manifest 失败" }, { status: 503 });
}

async function handleGetManifest(request: Request, bucket: R2Bucket): Promise<Response> {
  if (request.method !== "GET") {
    return jsonResponse({ ok: false, error: "只接受 GET" }, { status: 405 });
  }
  const existing = await bucket.get(BEATSABER_PACK_MANIFEST_KEY);
  if (!existing) return jsonResponse(emptyBeatSaberPackManifest());
  let parsed: unknown;
  try {
    parsed = await existing.json();
  } catch {
    return jsonResponse({ ok: false, error: "manifest.json 不是合法 JSON" }, { status: 500 });
  }
  const manifest = parseBeatSaberPackManifest(parsed);
  if (!manifest) {
    return jsonResponse({ ok: false, error: "manifest.json 结构无效" }, { status: 500 });
  }
  return jsonResponse(manifest);
}

async function handleHeadPack(bucket: R2Bucket, hash: string): Promise<Response> {
  const head = await bucket.head(beatSaberPackObjectKey(hash));
  if (!head) {
    return new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });
  }
  return new Response(null, {
    status: 200,
    headers: {
      "Content-Type": "application/zip",
      "Content-Length": String(head.size),
      ETag: head.httpEtag,
      "Cache-Control": "no-store",
    },
  });
}

async function handleGetPack(bucket: R2Bucket, hash: string): Promise<Response> {
  const obj = await bucket.get(beatSaberPackObjectKey(hash));
  if (!obj) {
    return jsonResponse({ ok: false, error: "地图包不存在" }, { status: 404 });
  }
  return new Response(obj.body, {
    status: 200,
    headers: {
      "Content-Type": "application/zip",
      "Content-Length": String(obj.size),
      ETag: obj.httpEtag,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

async function handlePutPack(
  request: Request,
  bucket: R2Bucket,
  hash: string,
  now: () => number,
): Promise<Response> {
  const source = parseSourceHeader(request);
  if (!source) {
    return jsonResponse({ ok: false, error: "无效的 X-BeatSaber-Source" }, { status: 400 });
  }

  const declaredLen = parseContentLength(request.headers.get("Content-Length"));
  if (declaredLen !== null && declaredLen > MAX_BEATSABER_PACK_BYTES) {
    return jsonResponse({ ok: false, error: "地图包超过 64 MiB 上限" }, { status: 413 });
  }

  let bytes: Uint8Array;
  try {
    bytes = await readBoundedPackBytes(request.body, MAX_BEATSABER_PACK_BYTES, declaredLen);
  } catch (error) {
    if (error instanceof PackTooLargeError) {
      return jsonResponse({ ok: false, error: "地图包超过 64 MiB 上限" }, { status: 413 });
    }
    return jsonResponse({ ok: false, error: "无法读取地图包请求体" }, { status: 400 });
  }
  if (bytes.byteLength === 0) {
    return jsonResponse({ ok: false, error: "地图包不能为空" }, { status: 400 });
  }

  let inspected;
  try {
    inspected = await inspectBeatSaberPackZip(bytes);
  } catch (error) {
    return jsonResponse({ ok: false, error: `地图包校验失败：${reason(error)}` }, { status: 400 });
  }
  if (inspected.hash !== hash) {
    return jsonResponse(
      { ok: false, error: `地图包哈希不匹配：期望 ${hash}，实际 ${inspected.hash}` },
      { status: 400 },
    );
  }

  const key = beatSaberPackObjectKey(hash);
  const alreadyExists = (await bucket.head(key)) !== null;
  await bucket.put(key, bytes, {
    httpMetadata: { contentType: "application/zip" },
    customMetadata: { hash, songName: inspected.songName },
  });

  const rawFolder = decodeFolderHeader(request.headers.get("X-BeatSaber-Folder"));
  const folderName = sanitizePackFolderName(
    rawFolder || formatDefaultFolderName(inspected.songName, inspected.mapper),
    hash,
  );
  const timestamp = now();
  const item: BeatSaberPackManifestItem = {
    hash,
    folderName,
    songName: inspected.songName,
    ...(inspected.artist ? { artist: inspected.artist } : {}),
    mapper: inspected.mapper,
    sizeBytes: bytes.byteLength,
    addedAtMs: timestamp,
    source,
  };

  try {
    await updateManifestCas(bucket, (manifest) => {
      manifest.items[hash] = item;
      delete manifest.deleted[hash];
      manifest.updatedAtMs = timestamp;
    });
  } catch (error) {
    return casErrorResponse(error);
  }

  return jsonResponse(
    { ok: true, data: { hash, sizeBytes: bytes.byteLength, alreadyExists, item } },
    { status: alreadyExists ? 200 : 201 },
  );
}

async function handleDeletePack(
  bucket: R2Bucket,
  hash: string,
  now: () => number,
): Promise<Response> {
  await bucket.delete(beatSaberPackObjectKey(hash));
  const timestamp = now();
  try {
    await updateManifestCas(bucket, (manifest) => {
      delete manifest.items[hash];
      manifest.deleted[hash] = { deletedAtMs: timestamp };
      manifest.updatedAtMs = timestamp;
    });
  } catch (error) {
    return casErrorResponse(error);
  }
  return jsonResponse({ ok: true, data: { hash, deleted: true } }, { status: 200 });
}

export async function handleBeatSaberPacksRequest(
  request: Request,
  env: Env,
  deps: BeatSaberPacksDeps = {},
): Promise<Response> {
  if (previewWorkerEnabled()) {
    return jsonResponse({ ok: false, error: "预览 Worker 不接收上报" }, { status: 403 });
  }
  const auth = await authorize(request, env, "ingest:quest");
  if (!auth.ok) {
    return jsonResponse({ ok: false, error: auth.error }, { status: auth.status });
  }
  const bucket = env.BEATSABER_PACKS;
  if (!bucket) {
    return jsonResponse({ ok: false, error: "地图包存储未配置" }, { status: 503 });
  }

  const url = new URL(request.url);
  const rest = url.pathname.startsWith(QUEST_PACKS_PREFIX)
    ? url.pathname.slice(QUEST_PACKS_PREFIX.length)
    : "";

  if (!rest || rest.includes("/")) {
    return jsonResponse({ ok: false, error: "未找到地图包接口" }, { status: 404 });
  }

  const now = deps.now ?? (() => Date.now());
  const fetchFn = deps.fetch ?? fetch;

  if (rest === "manifest") {
    return handleGetManifest(request, bucket);
  }
  if (rest === "import") {
    return handleBeatSaverImport(request, bucket, fetchFn, now, {
      readBounded: readBoundedPackBytes,
      isTooLargeError: (error) => error instanceof PackTooLargeError,
      parseContentLength,
      updateManifest: updateManifestCas,
      casErrorResponse,
    });
  }

  const hash = parseBeatSaberPackHash(rest);
  if (!hash) {
    if (request.method === "HEAD") {
      return new Response(null, { status: 400, headers: { "Cache-Control": "no-store" } });
    }
    return jsonResponse({ ok: false, error: "无效的曲目哈希" }, { status: 400 });
  }

  switch (request.method) {
    case "HEAD":
      return handleHeadPack(bucket, hash);
    case "GET":
      return handleGetPack(bucket, hash);
    case "PUT":
      return handlePutPack(request, bucket, hash, now);
    case "DELETE":
      return handleDeletePack(bucket, hash, now);
    default:
      return jsonResponse({ ok: false, error: "不支持的请求方法" }, { status: 405 });
  }
}
