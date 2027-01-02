import { object } from "@shared/json";

export { inspectBeatSaberPackZip, type InspectedBeatSaberPack } from "./beatsaber-pack-zip";

export const BEATSABER_PACK_PREFIX = "/api/beatsaber/packs/";
export const BEATSABER_PACK_HASH_RE = /^[a-f0-9]{40}$/;
export const BEATSABER_PACK_TOKEN_RE = /^[a-f0-9]{32}$/;
export const BEATSABER_PACK_MANIFEST_KEY = "manifest.json";
export const MAX_BEATSABER_PACK_BYTES = 64 * 1024 * 1024;

const MAX_FOLDER_NAME_BYTES = 120;
const FORBIDDEN_RECORD_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const VALID_PACK_SOURCES: ReadonlySet<string> = new Set(["quest", "beatsaver", "seed"]);
const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

export type BeatSaberPackSource = "quest" | "beatsaver" | "seed";

export interface BeatSaberPackManifestItem {
  hash: string;
  folderName: string;
  songName: string;
  artist?: string;
  mapper: string;
  sizeBytes: number;
  addedAtMs: number;
  source: BeatSaberPackSource;
}

export interface BeatSaberPackDeletedEntry {
  deletedAtMs: number;
}

export interface BeatSaberPackManifest {
  version: 1;
  updatedAtMs: number;
  items: Record<string, BeatSaberPackManifestItem>;
  deleted: Record<string, BeatSaberPackDeletedEntry>;
}

export function beatSaberPackObjectKey(hash: string): string {
  return `packs/${hash.toLowerCase()}.zip`;
}

export function beatSaberPackPath(token: string): string {
  return `${BEATSABER_PACK_PREFIX}${token}`;
}

export function parseBeatSaberPackHash(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const normalized = raw.toLowerCase();
  return BEATSABER_PACK_HASH_RE.test(normalized) ? normalized : null;
}

export function parseBeatSaberPackToken(pathname: string): string | null {
  if (!pathname.startsWith(BEATSABER_PACK_PREFIX)) return null;
  const token = pathname.slice(BEATSABER_PACK_PREFIX.length);
  return BEATSABER_PACK_TOKEN_RE.test(token) ? token : null;
}

export function emptyBeatSaberPackManifest(): BeatSaberPackManifest {
  return { version: 1, updatedAtMs: 0, items: {}, deleted: {} };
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

function utf8CodePointBytes(codePoint: number): number {
  if (codePoint <= 0x7f) return 1;
  if (codePoint <= 0x7ff) return 2;
  if (codePoint <= 0xffff) return 3;
  return 4;
}

function truncateUtf8Bytes(input: string, maxBytes: number): string {
  let out = "";
  let bytes = 0;
  for (const ch of input) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) break;
    const size = utf8CodePointBytes(cp);
    if (bytes + size > maxBytes) break;
    out += ch;
    bytes += size;
  }
  return out;
}

export function sanitizePackFolderName(raw: string, fallbackHash: string): string {
  const safeFallback = parseBeatSaberPackHash(fallbackHash)
    ?? fallbackHash.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 40)
    ?? "map";
  const fallback = safeFallback || "map";
  if (typeof raw !== "string") return fallback;

  let cleaned = stripControls(raw)
    .replace(/[/\\<>:"|?*]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  while (cleaned.includes("..")) {
    cleaned = cleaned.replaceAll("..", " ");
  }
  cleaned = cleaned.replace(/\s+/g, " ").replace(/^[.\s]+|[.\s]+$/g, "");
  if (!cleaned) return fallback;
  if (WINDOWS_RESERVED_NAME_RE.test(cleaned)) {
    cleaned = `_${cleaned}`;
  }
  cleaned = truncateUtf8Bytes(cleaned, MAX_FOLDER_NAME_BYTES).replace(/^[.\s]+|[.\s]+$/g, "");
  return cleaned || fallback;
}

function parseManifestItem(expectedHash: string, raw: unknown): BeatSaberPackManifestItem | null {
  const row = object(raw);
  if (!row) return null;
  const hash = typeof row.hash === "string" ? parseBeatSaberPackHash(row.hash) : null;
  if (!hash || hash !== expectedHash) return null;
  if (typeof row.folderName !== "string" || !row.folderName.trim()) return null;
  const songName = cleanMetadataText(row.songName, 256);
  if (!songName) return null;
  if (row.artist !== undefined && row.artist !== null && typeof row.artist !== "string") return null;
  const artist = typeof row.artist === "string" ? cleanMetadataText(row.artist, 256) : "";
  if (typeof row.mapper !== "string") return null;
  const mapper = cleanMetadataText(row.mapper, 128);
  if (typeof row.sizeBytes !== "number" || !Number.isSafeInteger(row.sizeBytes) || row.sizeBytes < 0) return null;
  if (typeof row.addedAtMs !== "number" || !Number.isFinite(row.addedAtMs) || row.addedAtMs < 0) return null;
  if (typeof row.source !== "string" || !VALID_PACK_SOURCES.has(row.source)) return null;

  return {
    hash,
    folderName: sanitizePackFolderName(row.folderName, hash),
    songName,
    ...(artist ? { artist } : {}),
    mapper,
    sizeBytes: row.sizeBytes,
    addedAtMs: row.addedAtMs,
    source: row.source as BeatSaberPackSource,
  };
}

export function parseBeatSaberPackManifest(raw: unknown): BeatSaberPackManifest | null {
  const row = object(raw);
  if (!row || row.version !== 1) return null;
  if (typeof row.updatedAtMs !== "number" || !Number.isFinite(row.updatedAtMs) || row.updatedAtMs < 0) return null;
  const itemsObj = object(row.items);
  const deletedObj = object(row.deleted);
  if (!itemsObj || !deletedObj) return null;

  const items: Record<string, BeatSaberPackManifestItem> = Object.create(null) as Record<string, BeatSaberPackManifestItem>;
  for (const [key, value] of Object.entries(itemsObj)) {
    if (FORBIDDEN_RECORD_KEYS.has(key)) continue;
    const hash = parseBeatSaberPackHash(key);
    if (!hash) return null;
    const item = parseManifestItem(hash, value);
    if (!item) return null;
    items[hash] = item;
  }

  const deleted: Record<string, BeatSaberPackDeletedEntry> = Object.create(null) as Record<string, BeatSaberPackDeletedEntry>;
  for (const [key, value] of Object.entries(deletedObj)) {
    if (FORBIDDEN_RECORD_KEYS.has(key)) continue;
    const hash = parseBeatSaberPackHash(key);
    if (!hash) return null;
    const entry = object(value);
    if (!entry || typeof entry.deletedAtMs !== "number" || !Number.isFinite(entry.deletedAtMs) || entry.deletedAtMs < 0) {
      return null;
    }
    deleted[hash] = { deletedAtMs: entry.deletedAtMs };
  }

  return {
    version: 1,
    updatedAtMs: row.updatedAtMs,
    items: { ...items },
    deleted: { ...deleted },
  };
}
