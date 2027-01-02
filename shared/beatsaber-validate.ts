import { object } from "@shared/json";
import {
  cleanBoundedText,
  cleanSafeIdentifier,
  finiteInt,
  finiteNumber,
  parseChart,
  parseChromaPatch,
  parseColorScheme,
  vec3,
} from "./beatsaber-chart";
import {
  LIVE_PROTOCOL_VERSION,
  MAX_CONTROL_MESSAGE_BYTES,
  MAX_COVER_DATA_URL_BYTES,
  MAX_SESSION_START_BYTES,
  MAX_VIEWER_MESSAGE_BYTES,
  type IngestWsControlMessage,
  type LiveChart,
  type LiveChromaPatch,
  type LiveHeightEvent,
  type LiveNoteEvent,
  type LiveNotePatch,
  type LiveWallHit,
  type MotionNotesPayload,
  type PresenceEventPayload,
  type SessionStartPayload,
  type StateEventPayload,
  type StateEventReason,
  type ViewerWsControlMessage,
} from "./beatsaber-protocol";

const ENCODER = new TextEncoder();

const MAX_NOTES_PER_PACKET = 256;
const MAX_PATCHES_PER_PACKET = 256;
const MAX_WALLS_PER_PACKET = 128;
const MAX_HEIGHTS_PER_PACKET = 128;

const JPEG_DATA_URL_PREFIX = "data:image/jpeg;base64,";
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const VALID_REASONS: ReadonlySet<string> = new Set(["clear", "fail", "quit", "restart"]);

export type ParseResult<T> = { ok: true; value: T; wireBytes: number } | { ok: false; error: string };

export function utf8ByteLength(text: string): number {
  return ENCODER.encode(text).byteLength;
}

// 封面仅接受 <= 96 KiB 的 JPEG data URL，并核对 SOI 魔数 0xFF 0xD8 0xFF，拒绝任意 URL、本地路径与非 JPEG。
export function decodeCoverJpegBytes(value: unknown): Uint8Array<ArrayBuffer> | null {
  if (typeof value !== "string" || !value) return null;
  if (!value.startsWith(JPEG_DATA_URL_PREFIX)) return null;
  if (value.length > MAX_COVER_DATA_URL_BYTES) return null;
  const b64 = value.slice(JPEG_DATA_URL_PREFIX.length);
  if (b64.length < 4 || b64.length % 4 !== 0 || !BASE64_RE.test(b64)) return null;
  try {
    const bin = atob(b64);
    if (bin.length < 3 || bin.charCodeAt(0) !== 0xff || bin.charCodeAt(1) !== 0xd8 || bin.charCodeAt(2) !== 0xff) {
      return null;
    }
    const bytes = new Uint8Array(new ArrayBuffer(bin.length));
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

export function sanitizeCoverDataUrl(value: unknown): string | undefined {
  return decodeCoverJpegBytes(value) ? (value as string) : undefined;
}

export function parseSessionStart(raw: unknown): SessionStartPayload | null {
  const row = object(raw);
  if (!row || row.version !== LIVE_PROTOCOL_VERSION) return null;

  const sessionId = cleanSafeIdentifier(row.sessionId, 128);
  const chunkDurationMs = finiteNumber(row.chunkDurationMs, 1, 5_000);
  const startedAtMs = finiteNumber(row.startedAtMs, 1, 9e15);
  if (!sessionId || chunkDurationMs === null || startedAtMs === null) return null;
  if (row.transport !== undefined && row.transport !== "ws") return null;

  const playerObj = object(row.player);
  const playerName = cleanBoundedText(playerObj?.name, 64, true);
  const playerHeight = finiteNumber(playerObj?.height, 0.5, 3.0);
  if (!playerObj || playerName === null || playerHeight === null || typeof playerObj.leftHanded !== "boolean") {
    return null;
  }

  const songObj = object(row.song);
  if (!songObj) return null;
  const hash = cleanSafeIdentifier(songObj.hash, 128, true);
  const songName = cleanBoundedText(songObj.songName, 256);
  const artist = songObj.artist === undefined || songObj.artist === null ? undefined : cleanBoundedText(songObj.artist, 256, true);
  const mapper = cleanBoundedText(songObj.mapper, 128, true);
  const difficulty = cleanSafeIdentifier(songObj.difficulty, 64);
  const mode = cleanSafeIdentifier(songObj.mode, 64);
  const bpm = finiteNumber(songObj.bpm, 1, 5_000);
  const njs = finiteNumber(songObj.njs, 0, 200);
  const jumpDistance = finiteNumber(songObj.jumpDistance, 0, 200);
  const durationSec = finiteNumber(songObj.durationSec, 0, 86_400);
  if (
    hash === null || !songName || artist === null || mapper === null ||
    !difficulty || !mode || bpm === null || njs === null || jumpDistance === null || durationSec === null
  ) return null;
  const cover = sanitizeCoverDataUrl(songObj.cover);

  const envObj = object(row.environment);
  if (!envObj) return null;
  const environmentName = cleanSafeIdentifier(envObj.environmentName, 128, true);
  if (environmentName === null) return null;
  const colorScheme = envObj.colorScheme == null ? undefined : parseColorScheme(envObj.colorScheme);
  let chromaPatch: LiveChromaPatch | undefined;
  if (envObj.chromaPatch !== undefined && envObj.chromaPatch !== null) {
    const parsed = parseChromaPatch(envObj.chromaPatch);
    if (!parsed) return null;
    chromaPatch = parsed;
  }
  let chart: LiveChart | undefined;
  if (envObj.chart !== undefined && envObj.chart !== null) {
    const parsed = parseChart(envObj.chart);
    if (!parsed) return null;
    chart = parsed;
  }

  return {
    version: LIVE_PROTOCOL_VERSION,
    sessionId,
    chunkDurationMs,
    transport: "ws",
    startedAtMs,
    player: {
      name: playerName || "Player",
      height: playerHeight,
      leftHanded: playerObj.leftHanded,
    },
    song: {
      hash,
      songName,
      ...(artist ? { artist } : {}),
      mapper,
      difficulty,
      mode,
      bpm,
      njs,
      jumpDistance,
      durationSec,
      ...(cover ? { cover } : {}),
    },
    environment: {
      environmentName: environmentName || "DefaultEnvironment",
      ...(colorScheme ? { colorScheme } : {}),
      ...(chromaPatch ? { chromaPatch } : {}),
      ...(chart ? { chart } : {}),
    },
  };
}

function parseNoteEvent(raw: unknown): LiveNoteEvent | null {
  const row = object(raw);
  if (!row) return null;
  const id = finiteInt(row.id, 0);
  const t = finiteNumber(row.t, -10, 86_400);
  const st = finiteNumber(row.st, -10, 86_400);
  const et = row.et;
  const x = finiteNumber(row.x, -100, 100);
  const y = finiteNumber(row.y, -100, 100);
  const c = finiteInt(row.c, 0, 3);
  const d = finiteInt(row.d, 0, 8);
  const sc = finiteNumber(row.sc, 0, 200);
  const pre = finiteNumber(row.pre, 0, 200);
  const post = finiteNumber(row.post, 0, 200);
  const acc = finiteNumber(row.acc, 0, 200);
  const spd = finiteNumber(row.spd, 0, 1_000);
  const td = finiteNumber(row.td, -60_000, 60_000);
  const br = row.br === undefined || row.br === null ? "" : cleanBoundedText(row.br, 64, true);
  const cp = row.cp === null || row.cp === undefined ? null : vec3(row.cp);
  if (
    id === null || t === null || st === null ||
    (et !== 0 && et !== 1 && et !== 2 && et !== 3) ||
    x === null || y === null || c === null || d === null ||
    sc === null || pre === null || post === null || acc === null ||
    spd === null || td === null || br === null ||
    (row.cp !== null && row.cp !== undefined && cp === null) || typeof row.finalized !== "boolean"
  ) return null;

  const note: LiveNoteEvent = {
    id, t, st, et, x, y, c, d, sc, pre, post, acc, spd, td, br, cp, finalized: row.finalized,
  };
  if (row.maxScore !== undefined && row.maxScore !== null) {
    if (row.maxScore !== 115 && row.maxScore !== 85 && row.maxScore !== 20) return null;
    note.maxScore = row.maxScore;
  }
  if (row.cn !== undefined) {
    const cn = row.cn === null ? null : vec3(row.cn);
    if (row.cn !== null && cn === null) return null;
    note.cn = cn;
  }
  if (row.sd !== undefined) {
    const sd = row.sd === null ? null : vec3(row.sd);
    if (row.sd !== null && sd === null) return null;
    note.sd = sd;
  }
  return note;
}

function parseNotePatch(raw: unknown): LiveNotePatch | null {
  const row = object(raw);
  if (!row || row.finalized !== true) return null;
  const id = finiteInt(row.id, 0);
  const sc = finiteNumber(row.sc, 0, 200);
  const post = finiteNumber(row.post, 0, 200);
  const acc = finiteNumber(row.acc, 0, 200);
  if (id === null || sc === null || post === null || acc === null) return null;
  return { id, sc, post, acc, finalized: true };
}

function parseWallHit(raw: unknown): LiveWallHit | null {
  const row = object(raw);
  if (!row) return null;
  const wallID = finiteInt(row.wallID, -1e9, 1e9);
  const time = finiteNumber(row.time, -10, 86_400);
  const energy = finiteNumber(row.energy, 0, 10);
  if (wallID === null || time === null || energy === null) return null;
  return { wallID, time, energy };
}

function parseHeight(raw: unknown): LiveHeightEvent | null {
  const row = object(raw);
  if (!row) return null;
  const t = finiteNumber(row.t, -10, 86_400);
  const height = finiteNumber(row.height, 0.5, 3.0);
  if (t === null || height === null) return null;
  return { t, height };
}

export function parseMotionNotes(raw: unknown): MotionNotesPayload | null {
  const row = object(raw);
  if (!row) return null;
  const sessionId = cleanSafeIdentifier(row.sessionId, 128);
  const seq = finiteInt(row.seq, 0);
  const sentAtMs = finiteNumber(row.sentAtMs, 0, 9e15);
  if (!sessionId || seq === null || sentAtMs === null) return null;

  const payload: MotionNotesPayload = { sessionId, seq, sentAtMs };
  if (row.notes !== undefined) {
    if (!Array.isArray(row.notes) || row.notes.length > MAX_NOTES_PER_PACKET) return null;
    const notes: LiveNoteEvent[] = [];
    for (const item of row.notes) {
      const parsed = parseNoteEvent(item);
      if (!parsed) return null;
      notes.push(parsed);
    }
    if (notes.length) payload.notes = notes;
  }
  if (row.notePatches !== undefined) {
    if (!Array.isArray(row.notePatches) || row.notePatches.length > MAX_PATCHES_PER_PACKET) return null;
    const patches: LiveNotePatch[] = [];
    for (const item of row.notePatches) {
      const parsed = parseNotePatch(item);
      if (!parsed) return null;
      patches.push(parsed);
    }
    if (patches.length) payload.notePatches = patches;
  }
  if (row.walls !== undefined) {
    if (!Array.isArray(row.walls) || row.walls.length > MAX_WALLS_PER_PACKET) return null;
    const walls: LiveWallHit[] = [];
    for (const item of row.walls) {
      const parsed = parseWallHit(item);
      if (!parsed) return null;
      walls.push(parsed);
    }
    if (walls.length) payload.walls = walls;
  }
  if (row.heights !== undefined) {
    if (!Array.isArray(row.heights) || row.heights.length > MAX_HEIGHTS_PER_PACKET) return null;
    const heights: LiveHeightEvent[] = [];
    for (const item of row.heights) {
      const parsed = parseHeight(item);
      if (!parsed) return null;
      heights.push(parsed);
    }
    if (heights.length) payload.heights = heights;
  }
  return payload;
}

export function parseStateEvent(raw: unknown): StateEventPayload | null {
  const row = object(raw);
  if (!row) return null;
  const sessionId = cleanSafeIdentifier(row.sessionId, 128);
  const type = row.type;
  const songTime = finiteNumber(row.songTime, -10, 86_400);
  const atMs = finiteNumber(row.atMs, 0, 9e15);
  if (!sessionId || (type !== "pause" && type !== "resume" && type !== "end") || songTime === null || atMs === null) {
    return null;
  }
  const event: StateEventPayload = { sessionId, type, songTime, atMs };
  if (row.reason !== undefined && row.reason !== null) {
    if (typeof row.reason !== "string" || !VALID_REASONS.has(row.reason)) return null;
    event.reason = row.reason as StateEventReason;
  }
  if (row.finalScore !== undefined && row.finalScore !== null) {
    const score = finiteNumber(row.finalScore, 0, 1e10);
    if (score === null) return null;
    event.finalScore = Math.round(score);
  }
  return event;
}

export function parsePresenceEvent(raw: unknown): PresenceEventPayload | null {
  const row = object(raw);
  if (!row || typeof row.active !== "boolean") return null;
  if (row.atMs !== undefined) {
    const atMs = finiteNumber(row.atMs, 1, 9e15);
    if (atMs === null) return null;
    return { active: row.active, atMs };
  }
  return { active: row.active };
}

export function parseIngestControlMessage(rawText: string): ParseResult<IngestWsControlMessage> {
  if (rawText.length > MAX_SESSION_START_BYTES) {
    return { ok: false, error: "Message exceeds 2 MiB limit" };
  }
  const wireBytes = utf8ByteLength(rawText);
  if (wireBytes > MAX_SESSION_START_BYTES) {
    return { ok: false, error: "Message exceeds 2 MiB UTF-8 limit" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, error: "Malformed JSON" };
  }
  const msg = object(parsed);
  if (!msg || typeof msg.type !== "string") {
    return { ok: false, error: "Invalid message envelope" };
  }
  if (msg.type !== "session_start" && wireBytes > MAX_CONTROL_MESSAGE_BYTES) {
    return { ok: false, error: "Control message exceeds size limit" };
  }
  switch (msg.type) {
    case "presence": {
      const data = parsePresenceEvent(msg.data);
      return data ? { ok: true, value: { type: "presence", data }, wireBytes } : { ok: false, error: "Invalid presence payload" };
    }
    case "session_start": {
      const data = parseSessionStart(msg.data);
      return data ? { ok: true, value: { type: "session_start", data }, wireBytes } : { ok: false, error: "Invalid session_start payload" };
    }
    case "notes": {
      const data = parseMotionNotes(msg.data);
      return data ? { ok: true, value: { type: "notes", data }, wireBytes } : { ok: false, error: "Invalid notes payload" };
    }
    case "state": {
      const data = parseStateEvent(msg.data);
      return data ? { ok: true, value: { type: "state", data }, wireBytes } : { ok: false, error: "Invalid state payload" };
    }
    case "ping": {
      const t = finiteNumber(msg.t, 0, 9e15);
      return t !== null ? { ok: true, value: { type: "ping", t }, wireBytes } : { ok: false, error: "Invalid ping payload" };
    }
    default:
      return { ok: false, error: "Unsupported message type" };
  }
}

export function parseViewerControlMessage(rawText: string): ViewerWsControlMessage | null {
  if (rawText.length > MAX_VIEWER_MESSAGE_BYTES || utf8ByteLength(rawText) > MAX_VIEWER_MESSAGE_BYTES) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }
  const msg = object(parsed);
  if (!msg || msg.type !== "ping") return null;
  const t = finiteNumber(msg.t, 0, 9e15);
  return t !== null ? { type: "ping", t } : null;
}
