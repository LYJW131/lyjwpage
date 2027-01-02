import {
  MAX_BEATSABER_PACK_BYTES,
  beatSaberPackObjectKey,
  inspectBeatSaberPackZip,
  parseBeatSaberPackHash,
  sanitizePackFolderName,
  type BeatSaberPackManifest,
  type BeatSaberPackManifestItem,
} from "@shared/beatsaber-packs";
import { jsonResponse } from "@shared/http-origins";
import { object } from "@shared/json";

const MAX_IMPORT_JSON_BYTES = 16 * 1024;
const MAX_REDIRECTS = 3;
const BEATSAVER_API_TIMEOUT_MS = 15_000;
const BEATSAVER_ZIP_TIMEOUT_MS = 30_000;
const BEATSAVER_MAP_ID_RE = /^[a-zA-Z0-9]{1,16}$/;
const BEATSAVER_USER_AGENT = "lyjwpage-beatsaber-packs/1.0";

export interface ImportPackHelpers {
  readBounded: (stream: ReadableStream<Uint8Array> | null, maxBytes: number) => Promise<Uint8Array>;
  isTooLargeError: (error: unknown) => boolean;
  parseContentLength: (header: string | null) => number | null;
  updateManifest: <T>(bucket: R2Bucket, mutate: (manifest: BeatSaberPackManifest) => T) => Promise<T>;
  casErrorResponse: (error: unknown) => Response;
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isAllowedBeatSaverDownloadUrl(raw: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase();
  return host === "beatsaver.com" || host.endsWith(".beatsaver.com");
}

function formatBeatSaverFolderName(mapId: string, songName: string, mapper: string): string {
  const label = mapper ? `${songName} - ${mapper}` : songName;
  return mapId ? `${mapId} (${label})` : label;
}

async function fetchAllowedBeatSaverZip(fetchFn: typeof fetch, initialUrl: string): Promise<Response> {
  let currentUrl = initialUrl;
  const signal = AbortSignal.timeout(BEATSAVER_ZIP_TIMEOUT_MS);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!isAllowedBeatSaverDownloadUrl(currentUrl)) {
      throw new Error("不允许的 BeatSaver 下载地址");
    }
    const response = await fetchFn(currentUrl, {
      headers: { "User-Agent": BEATSAVER_USER_AGENT },
      redirect: "manual",
      signal,
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("Location");
      await response.body?.cancel().catch(() => {});
      if (!location) throw new Error("BeatSaver 重定向缺少 Location");
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }
    return response;
  }
  throw new Error("BeatSaver 下载重定向次数过多");
}

function extractBeatSaverFallbackMeta(
  mapObj: Record<string, unknown>,
  mapId: string,
  hash: string,
  sizeBytes: number,
  nowMs: number,
): BeatSaberPackManifestItem {
  const meta = object(mapObj.metadata);
  const rawName = typeof meta?.songName === "string" && meta.songName.trim() ? meta.songName.trim().slice(0, 256) : hash;
  const rawArtist = typeof meta?.songAuthorName === "string" ? meta.songAuthorName.trim().slice(0, 256) : "";
  const rawMapper = typeof meta?.levelAuthorName === "string" ? meta.levelAuthorName.trim().slice(0, 128) : "";
  return {
    hash,
    folderName: sanitizePackFolderName(formatBeatSaverFolderName(mapId, rawName, rawMapper), hash),
    songName: rawName,
    ...(rawArtist ? { artist: rawArtist } : {}),
    mapper: rawMapper,
    sizeBytes,
    addedAtMs: nowMs,
    source: "beatsaver",
  };
}

export async function handleBeatSaverImport(
  request: Request,
  bucket: R2Bucket,
  fetchFn: typeof fetch,
  now: () => number,
  helpers: ImportPackHelpers,
): Promise<Response> {
  if (request.method !== "POST") {
    return jsonResponse({ ok: false, error: "只接受 POST" }, { status: 405 });
  }

  let bodyBytes: Uint8Array;
  try {
    bodyBytes = await helpers.readBounded(request.body, MAX_IMPORT_JSON_BYTES);
  } catch {
    return jsonResponse({ ok: false, error: "无法读取导入请求" }, { status: 400 });
  }
  let rawBody: unknown;
  try {
    rawBody = JSON.parse(new TextDecoder().decode(bodyBytes)) as unknown;
  } catch {
    return jsonResponse({ ok: false, error: "请求体不是合法 JSON" }, { status: 400 });
  }
  const body = object(rawBody);
  if (!body) {
    return jsonResponse({ ok: false, error: "请求体必须是 JSON 对象" }, { status: 400 });
  }

  let requestedHash: string | null = null;
  let requestedId: string | null = null;
  if (body.hash !== undefined) {
    requestedHash = typeof body.hash === "string" ? parseBeatSaberPackHash(body.hash) : null;
    if (!requestedHash) return jsonResponse({ ok: false, error: "无效的 hash" }, { status: 400 });
  }
  if (body.id !== undefined) {
    requestedId = typeof body.id === "string" && BEATSAVER_MAP_ID_RE.test(body.id) ? body.id : null;
    if (!requestedId) return jsonResponse({ ok: false, error: "无效的 BeatSaver id" }, { status: 400 });
  }
  if (!requestedHash && !requestedId) {
    return jsonResponse({ ok: false, error: "必须提供 hash 或 id" }, { status: 400 });
  }

  const apiUrl = requestedHash
    ? `https://api.beatsaver.com/maps/hash/${requestedHash}`
    : `https://api.beatsaver.com/maps/id/${requestedId}`;

  let apiRes: Response;
  try {
    apiRes = await fetchFn(apiUrl, {
      headers: { Accept: "application/json", "User-Agent": BEATSAVER_USER_AGENT },
      signal: AbortSignal.timeout(BEATSAVER_API_TIMEOUT_MS),
    });
  } catch (error) {
    console.warn("[beatsaber-packs] BeatSaver API error", reason(error));
    return jsonResponse({ ok: false, error: "BeatSaver 接口请求失败" }, { status: 502 });
  }
  if (apiRes.status === 404) {
    await apiRes.body?.cancel().catch(() => {});
    return jsonResponse({ ok: false, error: "BeatSaver 未找到该曲目" }, { status: 404 });
  }
  if (!apiRes.ok) {
    await apiRes.body?.cancel().catch(() => {});
    return jsonResponse({ ok: false, error: `BeatSaver 接口返回 ${apiRes.status}` }, { status: 502 });
  }

  let mapJson: unknown;
  try {
    mapJson = await apiRes.json();
  } catch {
    return jsonResponse({ ok: false, error: "BeatSaver 返回无效 JSON" }, { status: 502 });
  }
  const mapObj = object(mapJson);
  if (!mapObj || !Array.isArray(mapObj.versions) || mapObj.versions.length === 0) {
    return jsonResponse({ ok: false, error: "BeatSaver 响应缺少版本信息" }, { status: 502 });
  }

  const mapId = typeof mapObj.id === "string" && BEATSAVER_MAP_ID_RE.test(mapObj.id)
    ? mapObj.id
    : (requestedId ?? "");

  let selectedVersion: Record<string, unknown> | null = null;
  if (requestedHash) {
    for (const candidate of mapObj.versions) {
      const row = object(candidate);
      if (row && typeof row.hash === "string" && parseBeatSaberPackHash(row.hash) === requestedHash) {
        selectedVersion = row;
        break;
      }
    }
  } else {
    selectedVersion = object(mapObj.versions[0]);
  }
  if (!selectedVersion) {
    return jsonResponse({ ok: false, error: "BeatSaver 未找到匹配版本" }, { status: 404 });
  }

  const versionHash = typeof selectedVersion.hash === "string" ? parseBeatSaberPackHash(selectedVersion.hash) : null;
  const downloadURL = typeof selectedVersion.downloadURL === "string" ? selectedVersion.downloadURL : "";
  if (!versionHash || !downloadURL) {
    return jsonResponse({ ok: false, error: "BeatSaver 版本缺少 hash 或 downloadURL" }, { status: 502 });
  }
  if (!isAllowedBeatSaverDownloadUrl(downloadURL)) {
    return jsonResponse({ ok: false, error: "不允许的 BeatSaver 下载地址" }, { status: 400 });
  }

  const key = beatSaberPackObjectKey(versionHash);
  const existingHead = await bucket.head(key);
  if (existingHead) {
    const timestamp = now();
    const fallbackItem = extractBeatSaverFallbackMeta(mapObj, mapId, versionHash, existingHead.size, timestamp);
    try {
      const item = await helpers.updateManifest(bucket, (manifest) => {
        const kept = manifest.items[versionHash] ?? fallbackItem;
        manifest.items[versionHash] = kept;
        delete manifest.deleted[versionHash];
        manifest.updatedAtMs = timestamp;
        return kept;
      });
      return jsonResponse({ ok: true, data: { hash: versionHash, alreadyExists: true, item } }, { status: 200 });
    } catch (error) {
      return helpers.casErrorResponse(error);
    }
  }

  let zipRes: Response;
  try {
    zipRes = await fetchAllowedBeatSaverZip(fetchFn, downloadURL);
  } catch (error) {
    const msg = reason(error);
    const status = msg.includes("不允许的") ? 400 : 502;
    return jsonResponse({ ok: false, error: msg }, { status });
  }
  if (!zipRes.ok) {
    await zipRes.body?.cancel().catch(() => {});
    return jsonResponse({ ok: false, error: `下载 BeatSaver 地图包失败：${zipRes.status}` }, { status: 502 });
  }

  const declaredLen = helpers.parseContentLength(zipRes.headers.get("Content-Length"));
  if (declaredLen !== null && declaredLen > MAX_BEATSABER_PACK_BYTES) {
    await zipRes.body?.cancel().catch(() => {});
    return jsonResponse({ ok: false, error: "地图包超过 64 MiB 上限" }, { status: 413 });
  }

  let zipBytes: Uint8Array;
  try {
    zipBytes = await helpers.readBounded(zipRes.body, MAX_BEATSABER_PACK_BYTES);
  } catch (error) {
    if (helpers.isTooLargeError(error)) {
      return jsonResponse({ ok: false, error: "地图包超过 64 MiB 上限" }, { status: 413 });
    }
    return jsonResponse({ ok: false, error: "读取 BeatSaver 地图包失败" }, { status: 502 });
  }

  let inspected;
  try {
    inspected = await inspectBeatSaberPackZip(zipBytes);
  } catch (error) {
    return jsonResponse({ ok: false, error: `地图包校验失败：${reason(error)}` }, { status: 400 });
  }
  if (inspected.hash !== versionHash) {
    return jsonResponse(
      { ok: false, error: `地图包哈希不匹配：期望 ${versionHash}，实际 ${inspected.hash}` },
      { status: 400 },
    );
  }

  await bucket.put(key, zipBytes, {
    httpMetadata: { contentType: "application/zip" },
    customMetadata: { hash: versionHash, songName: inspected.songName },
  });

  const timestamp = now();
  const item: BeatSaberPackManifestItem = {
    hash: versionHash,
    folderName: sanitizePackFolderName(
      formatBeatSaverFolderName(mapId, inspected.songName, inspected.mapper),
      versionHash,
    ),
    songName: inspected.songName,
    ...(inspected.artist ? { artist: inspected.artist } : {}),
    mapper: inspected.mapper,
    sizeBytes: zipBytes.byteLength,
    addedAtMs: timestamp,
    source: "beatsaver",
  };

  try {
    await helpers.updateManifest(bucket, (manifest) => {
      manifest.items[versionHash] = item;
      delete manifest.deleted[versionHash];
      manifest.updatedAtMs = timestamp;
    });
  } catch (error) {
    return helpers.casErrorResponse(error);
  }

  return jsonResponse({ ok: true, data: { hash: versionHash, alreadyExists: false, item } }, { status: 201 });
}
