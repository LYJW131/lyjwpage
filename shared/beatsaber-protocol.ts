export const BEATSABER_LIVE_PATH = "/api/beatsaber/live";
export const BEATSABER_INGEST_INTERNAL_PATH = "/quest";

export const LIVE_PROTOCOL_VERSION = 2;
export const FRAME_STRIDE = 23; // [t, fps, head(7), left(7), right(7)]

// 二进制帧魔数 "BSLV"（小端 u32）。
export const BINARY_FRAME_MAGIC = 0x42534c56;
export const BINARY_HEADER_BYTES = 28;
export const BINARY_KIND_POSE_BATCH = 1;
export const BINARY_KIND_POSE_CATCHUP = 2;

export const MAX_SESSION_START_BYTES = 2 * 1024 * 1024;
export const MAX_CONTROL_MESSAGE_BYTES = 256 * 1024;
export const MAX_VIEWER_MESSAGE_BYTES = 1024;
export const JPEG_DATA_URL_PREFIX = "data:image/jpeg;base64,";
const MAX_COVER_JPEG_BYTES = 96 * 1024;
export const MAX_COVER_DATA_URL_BYTES = JPEG_DATA_URL_PREFIX.length + 4 * Math.ceil(MAX_COVER_JPEG_BYTES / 3);

// 头显按 JPEG 原始字节限长。前三个字节 FF D8 FF 的标准 Base64 编码固定为 /9j/。
export function sanitizeCoverDataUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > MAX_COVER_DATA_URL_BYTES || !value.startsWith(JPEG_DATA_URL_PREFIX)) return undefined;
  const data = value.slice(JPEG_DATA_URL_PREFIX.length);
  if (data.length % 4 !== 0 || !data.startsWith("/9j/") || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return undefined;
  return value;
}

export const MAX_BINARY_BATCH_FRAMES = 512;
export const MAX_BINARY_FRAME_BYTES = BINARY_HEADER_BYTES + MAX_BINARY_BATCH_FRAMES * FRAME_STRIDE * 4;

export type RoomStatus = "idle" | "live" | "paused" | "ended";
export type TransportMode = "ws";
export type StateEventReason = "clear" | "fail" | "quit" | "restart";

export interface LiveColorRGB {
  r: number;
  g: number;
  b: number;
}

export interface LiveColorScheme {
  saberLeft?: LiveColorRGB;
  saberRight?: LiveColorRGB;
  envLeft?: LiveColorRGB;
  envRight?: LiveColorRGB;
  envLeftBoost?: LiveColorRGB;
  envRightBoost?: LiveColorRGB;
  obstacle?: LiveColorRGB;
}

export interface LiveChartColorNote {
  b: number;
  x: number;
  y: number;
  c: number;
  d: number;
}

export interface LiveChartBombNote {
  b: number;
  x: number;
  y: number;
}

export interface LiveChartSlider {
  b: number;
  x: number;
  y: number;
  c: number;
  d: number;
  mu: number;
  tb: number;
  tx: number;
  ty: number;
  tc: number;
  tmu: number;
}

export interface LiveChartBurstSlider {
  b: number;
  x: number;
  y: number;
  c: number;
  d: number;
  tb: number;
  tx: number;
  ty: number;
  sc: number;
  s: number;
}

export interface LiveChartObstacle {
  b: number;
  x: number;
  y: number;
  d: number;
  w: number;
  h: number;
}

export interface LiveChartBasicBeatmapEvent {
  b: number;
  et: number;
  i: number;
  f?: number;
  rgb?: [number, number, number];
}

export interface LiveChartColorBoostEvent {
  b: number;
  o: boolean;
}

export interface LiveChartBpmEvent {
  b: number;
  m: number;
}

// 精简 v3 风格谱面可视化字段：b 为节拍（秒 * bpm / 60），仅用于提前出块/灯光/墙/弧/炸弹，不计分。
export interface LiveChart {
  colorNotes?: LiveChartColorNote[];
  bombNotes?: LiveChartBombNote[];
  sliders?: LiveChartSlider[];
  burstSliders?: LiveChartBurstSlider[];
  obstacles?: LiveChartObstacle[];
  basicBeatmapEvents?: LiveChartBasicBeatmapEvent[];
  colorBoostBeatmapEvents?: LiveChartColorBoostEvent[];
  bpmEvents?: LiveChartBpmEvent[];
}

export interface LiveChromaMaterial {
  color?: [number, number, number] | [number, number, number, number];
  shader?: string;
  shaderKeywords?: string[];
}

export interface LiveChromaEnvironmentItem {
  geometry?: {
    type?: string;
    material?: string | LiveChromaMaterial;
  };
  position?: [number, number, number];
  rotation?: [number, number, number];
  scale?: [number, number, number];
  components?: {
    ILightWithId?: {
      type?: number;
    };
  };
}

export interface LiveChromaPatch {
  version: string;
  materials?: Record<string, LiveChromaMaterial>;
  environment?: LiveChromaEnvironmentItem[];
  basicBeatmapEvents?: LiveChartBasicBeatmapEvent[];
  colorBoostBeatmapEvents?: LiveChartColorBoostEvent[];
  obstacles?: LiveChartObstacle[];
}

export interface SessionStartPayload {
  version: typeof LIVE_PROTOCOL_VERSION;
  sessionId: string;
  chunkDurationMs: number;
  transport: TransportMode;
  startedAtMs: number;
  player: {
    name: string;
    height: number;
    leftHanded: boolean;
  };
  song: {
    hash: string;
    songName: string;
    artist?: string;
    mapper: string;
    difficulty: string;
    mode: string;
    bpm: number;
    njs: number;
    jumpDistance: number;
    durationSec: number;
    cover?: string;
    packUrl?: string;
  };
  environment: {
    environmentName: string;
    colorScheme?: LiveColorScheme;
    chromaPatch?: LiveChromaPatch;
    chart?: LiveChart;
  };
}

export interface LiveNoteEvent {
  id: number;
  t: number;
  st: number;
  et: 0 | 1 | 2 | 3;
  x: number;
  y: number;
  c: number;
  d: number;
  sc: number;
  maxScore?: 115 | 85 | 20 | 0;
  pre: number;
  post: number;
  acc: number;
  spd: number;
  td: number;
  br: string;
  cp: [number, number, number] | null;
  cn?: [number, number, number] | null;
  sd?: [number, number, number] | null;
  finalized: boolean;
}

export interface LiveNotePatch {
  id: number;
  sc: number;
  post: number;
  acc: number;
  finalized: true;
}

export interface LiveWallHit {
  wallID: number;
  time: number;
  energy: number;
}

export interface LiveHeightEvent {
  t: number;
  height: number;
}

export interface MotionNotesPayload {
  sessionId: string;
  seq: number;
  sentAtMs: number;
  notes?: LiveNoteEvent[];
  notePatches?: LiveNotePatch[];
  walls?: LiveWallHit[];
  heights?: LiveHeightEvent[];
}

export interface StateEventPayload {
  sessionId: string;
  type: "pause" | "resume" | "end";
  songTime: number;
  atMs: number;
  reason?: StateEventReason;
  finalScore?: number;
}

export interface PresenceEventPayload {
  active: boolean;
  atMs?: number;
}

export interface PackReadyPayload {
  sessionId: string;
  hash: string;
}

export interface RoomTelemetryStats {
  transport: TransportMode;
  viewers: number;
  ingestBps: number;
  packetRateHz: number;
  lastChunkRawBytes: number;
  lastChunkWireBytes: number;
  lastChunkLatencyMs: number;
  chunksReceived: number;
  framesReceived: number;
  patchesApplied: number;
}

export interface RoomSnapshot {
  roomId: string;
  status: RoomStatus;
  serverNowMs: number;
  session: SessionStartPayload | null;
  latestSeq: number;
  latestSongTime: number;
  pausedAtSongTime: number | null;
  endReason: StateEventReason | null;
  finalScore: number | null;
  notes: LiveNoteEvent[];
  walls: LiveWallHit[];
  stats: RoomTelemetryStats;
}

export type IngestWsControlMessage =
  | { type: "presence"; data: PresenceEventPayload }
  | { type: "session_start"; data: SessionStartPayload }
  | { type: "pack_ready"; data: PackReadyPayload }
  | { type: "notes"; data: MotionNotesPayload }
  | { type: "state"; data: StateEventPayload }
  | { type: "ping"; t: number };

export type ViewerWsControlMessage = { type: "ping"; t: number };

export type RoomBroadcastMessage =
  | { type: "snapshot"; data: RoomSnapshot }
  | { type: "session_start"; data: { session: SessionStartPayload; stats: RoomTelemetryStats; serverNowMs: number } }
  | { type: "pack_ready"; data: { sessionId: string; hash: string; packUrl: string; serverNowMs: number } }
  | { type: "notes"; data: { payload: MotionNotesPayload; stats: RoomTelemetryStats; serverNowMs: number } }
  | { type: "state"; data: { event: StateEventPayload; status: RoomStatus; stats: RoomTelemetryStats; serverNowMs: number } }
  | { type: "stats"; data: { stats: RoomTelemetryStats; serverNowMs: number } }
  | { type: "viewers"; data: { viewers: number; serverNowMs: number } }
  | { type: "pong"; data: { t: number; serverNowMs: number } };

export interface DecodedPoseBatch {
  version: number;
  kind: number;
  frameCount: number;
  seq: number;
  tStart: number;
  tEnd: number;
  sentAtMs: number;
  frames: Float32Array;
}

// 二进制布局（28 字节小端头 + Float32Array[frameCount * 23]）：
//   0..3   u32 magic (0x42534C56 "BSLV")
//   4      u8  version (2)
//   5      u8  kind (1=实时批，2=追帧批)
//   6..7   u16 frameCount
//   8..11  u32 seq
//   12..15 f32 tStart
//   16..19 f32 tEnd
//   20..27 f64 sentAtMs
//   28..   f32[frameCount * 23]
export function encodePoseBatch(params: {
  seq: number;
  tStart: number;
  tEnd: number;
  sentAtMs: number;
  frames: ArrayLike<number>;
  kind?: number;
}): Uint8Array {
  const frameCount = Math.min(0xffff, Math.floor(params.frames.length / FRAME_STRIDE));
  const floatCount = frameCount * FRAME_STRIDE;
  const totalBytes = BINARY_HEADER_BYTES + floatCount * 4;
  const buf = new ArrayBuffer(totalBytes);
  const view = new DataView(buf);

  view.setUint32(0, BINARY_FRAME_MAGIC, true);
  view.setUint8(4, LIVE_PROTOCOL_VERSION);
  view.setUint8(5, params.kind ?? BINARY_KIND_POSE_BATCH);
  view.setUint16(6, frameCount, true);
  view.setUint32(8, params.seq >>> 0, true);
  view.setFloat32(12, params.tStart, true);
  view.setFloat32(16, params.tEnd, true);
  view.setFloat64(20, params.sentAtMs, true);

  const outFloats = new Float32Array(buf, BINARY_HEADER_BYTES, floatCount);
  if (params.frames instanceof Float32Array) {
    outFloats.set(params.frames.subarray(0, floatCount));
  } else {
    for (let i = 0; i < floatCount; i++) {
      outFloats[i] = params.frames[i];
    }
  }
  return new Uint8Array(buf);
}

export function decodePoseBatch(raw: Uint8Array | ArrayBuffer): DecodedPoseBatch | null {
  const u8 = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  if (u8.byteLength < BINARY_HEADER_BYTES) return null;

  const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  if (view.getUint32(0, true) !== BINARY_FRAME_MAGIC) return null;

  const version = view.getUint8(4);
  const kind = view.getUint8(5);
  const frameCount = view.getUint16(6, true);
  const seq = view.getUint32(8, true);
  const tStart = view.getFloat32(12, true);
  const tEnd = view.getFloat32(16, true);
  const sentAtMs = view.getFloat64(20, true);

  const floatCount = frameCount * FRAME_STRIDE;
  const expectedBytes = BINARY_HEADER_BYTES + floatCount * 4;
  if (u8.byteLength !== expectedBytes) return null;

  let frames: Float32Array;
  const payloadOffset = u8.byteOffset + BINARY_HEADER_BYTES;
  if (payloadOffset % 4 === 0) {
    frames = new Float32Array(u8.buffer, payloadOffset, floatCount);
  } else {
    frames = new Float32Array(floatCount);
    for (let i = 0; i < floatCount; i++) {
      frames[i] = view.getFloat32(BINARY_HEADER_BYTES + i * 4, true);
    }
  }

  return { version, kind, frameCount, seq, tStart, tEnd, sentAtMs, frames };
}

export function parseIngestPoseBatch(raw: Uint8Array | ArrayBuffer): DecodedPoseBatch | null {
  const u8 = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  if (u8.byteLength < BINARY_HEADER_BYTES || u8.byteLength > MAX_BINARY_FRAME_BYTES) return null;
  const decoded = decodePoseBatch(u8);
  if (!decoded) return null;
  if (decoded.version !== LIVE_PROTOCOL_VERSION || decoded.kind !== BINARY_KIND_POSE_BATCH) return null;
  if (decoded.frameCount < 1 || decoded.frameCount > MAX_BINARY_BATCH_FRAMES) return null;
  if (!Number.isFinite(decoded.tStart) || !Number.isFinite(decoded.tEnd) || !Number.isFinite(decoded.sentAtMs)) return null;
  if (decoded.tStart < -10 || decoded.tEnd < decoded.tStart || decoded.tEnd > 86_400) return null;
  for (let i = 0; i < decoded.frames.length; i++) {
    if (!Number.isFinite(decoded.frames[i])) return null;
  }
  return decoded;
}
