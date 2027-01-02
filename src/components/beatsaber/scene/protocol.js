// Pure v2 protocol decoder, BPM beat clock, chart lookahead extraction,
// visual note/chain/bomb merge, and cover/socket validation (zero DOM or Three.js).

import { withChartBombs } from './bombs.js';
import { buildChainLayout } from './chains.js';

export const LIVE_PROTOCOL_VERSION = 2;
export const FRAME_STRIDE = 23; // [t, fps, head(7), left(7), right(7)]
export const BINARY_FRAME_MAGIC = 0x42534c56; // "BSLV" little-endian
export const BINARY_HEADER_BYTES = 28;
export const BINARY_KIND_POSE_BATCH = 1;
export const BINARY_KIND_POSE_CATCHUP = 2;
export const MAX_COVER_DATA_URL_BYTES = 96 * 1024;

const JPEG_DATA_URL_RE = /^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/;

// Decode a v2 binary pose batch safely regardless of TypedArray byteOffset alignment.
export function decodePoseBatch(raw) {
  let u8;
  if (raw instanceof Uint8Array) u8 = raw;
  else if (raw instanceof ArrayBuffer) u8 = new Uint8Array(raw);
  else if (ArrayBuffer.isView(raw)) u8 = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  else return null;

  if (u8.byteLength < BINARY_HEADER_BYTES) return null;
  const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  if (view.getUint32(0, true) !== BINARY_FRAME_MAGIC) return null;

  const version = view.getUint8(4);
  if (version !== LIVE_PROTOCOL_VERSION) return null;
  const kind = view.getUint8(5);
  if (kind !== BINARY_KIND_POSE_BATCH && kind !== BINARY_KIND_POSE_CATCHUP) return null;

  const frameCount = view.getUint16(6, true);
  const seq = view.getUint32(8, true);
  const tStart = view.getFloat32(12, true);
  const tEnd = view.getFloat32(16, true);
  const sentAtMs = view.getFloat64(20, true);

  const floatCount = frameCount * FRAME_STRIDE;
  const expectedBytes = BINARY_HEADER_BYTES + floatCount * 4;
  if (u8.byteLength < expectedBytes) return null;

  let frames;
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

export function validateCoverDataUrl(value) {
  if (typeof value !== 'string') return null;
  if (value.length === 0 || value.length > MAX_COVER_DATA_URL_BYTES) return null;
  if (!JPEG_DATA_URL_RE.test(value)) return null;
  return value;
}

export function resolveSocketUrl(socketUrl, baseHref) {
  if (typeof socketUrl !== 'string') return null;
  const trimmed = socketUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = baseHref ? new URL(trimmed, baseHref) : new URL(trimmed);
    if (parsed.protocol === 'http:') parsed.protocol = 'ws:';
    else if (parsed.protocol === 'https:') parsed.protocol = 'wss:';
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return null;
    return parsed.href;
  } catch {
    return null;
  }
}

// Piecewise-linear beat <-> seconds mapping honoring chart bpmEvents.
export function createBeatClock(baseBpm, bpmEvents = []) {
  const safeBase = Number.isFinite(baseBpm) && baseBpm > 0 ? baseBpm : 130;
  const changes = (Array.isArray(bpmEvents) ? bpmEvents : [])
    .map((e) => ({ beat: Number(e?.b ?? 0), bpm: Number(e?.m ?? 0) }))
    .filter((e) => Number.isFinite(e.beat) && e.beat >= 0 && Number.isFinite(e.bpm) && e.bpm > 0)
    .sort((a, b) => a.beat - b.beat);

  const segments = [{ beat: 0, time: 0, bpm: safeBase }];
  let time = 0;
  let startBeat = 0;
  let currentBpm = safeBase;

  for (const ch of changes) {
    time += ((ch.beat - startBeat) * 60) / currentBpm;
    startBeat = ch.beat;
    currentBpm = ch.bpm;
    const last = segments[segments.length - 1];
    if (Math.abs(ch.beat - last.beat) < 1e-9) {
      last.bpm = currentBpm;
    } else {
      segments.push({ beat: startBeat, time, bpm: currentBpm });
    }
  }

  function beatToTime(beat) {
    if (!Number.isFinite(beat)) return 0;
    let lo = 0;
    let hi = segments.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1;
      if (segments[mid].beat <= beat) lo = mid;
      else hi = mid - 1;
    }
    const seg = segments[lo];
    return seg.time + ((beat - seg.beat) * 60) / seg.bpm;
  }

  function timeToBeat(seconds) {
    if (!Number.isFinite(seconds)) return 0;
    let lo = 0;
    let hi = segments.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1;
      if (segments[mid].time <= seconds) lo = mid;
      else hi = mid - 1;
    }
    const seg = segments[lo];
    return seg.beat + ((seconds - seg.time) * seg.bpm) / 60;
  }

  return { bpm: safeBase, segments, beatToTime, timeToBeat };
}

// Normalize v3/Chroma lighting events including optional v3 float intensity (f) and colorBoost events.
export function normalizeLightEvents(source) {
  if (!source) return [];
  const events = (Array.isArray(source.basicBeatmapEvents) ? source.basicBeatmapEvents : []).map((e) => {
    const rawF = e?.f;
    const f = typeof rawF === 'number' && Number.isFinite(rawF) ? Math.max(0, Math.min(4, rawF)) : 1;
    const rgb = Array.isArray(e?.rgb) && e.rgb.length >= 3
      ? e.rgb
      : Array.isArray(e?.customData?.color) && e.customData.color.length >= 3
        ? e.customData.color
        : undefined;
    return {
      b: Number(e?.b ?? 0),
      et: Number(e?.et ?? 0),
      i: Number(e?.i ?? 0),
      f,
      rgb,
    };
  });
  for (const e of Array.isArray(source.colorBoostBeatmapEvents) ? source.colorBoostBeatmapEvents : []) {
    events.push({ b: Number(e?.b ?? 0), et: 5, i: e?.o ? 1 : 0, f: 1 });
  }
  return events.sort((a, b) => a.b - b.b);
}

// Extract visual-only chart structures from session.environment.chart & chromaPatch.
// Quest sends coordinates already transformed for player.leftHanded, so never mirror again.
export function extractChartData(session) {
  const bpm = Number(session?.song?.bpm) > 0 ? Number(session.song.bpm) : 130;
  const chart = session?.environment?.chart ?? null;
  const patch = session?.environment?.chromaPatch ?? null;
  const beatClock = createBeatClock(bpm, chart?.bpmEvents);

  const chains = (Array.isArray(chart?.burstSliders) ? chart.burstSliders : [])
    .filter((c) => Number.isInteger(c?.sc) && c.sc >= 2)
    .map((c) => ({
      c: c.c ?? 0,
      b: Number(c.b ?? 0),
      x: c.x ?? 0,
      y: c.y ?? 0,
      d: c.d ?? 0,
      tb: Number(c.tb ?? c.b ?? 0),
      tx: c.tx ?? c.x ?? 0,
      ty: c.ty ?? c.y ?? 0,
      sc: c.sc,
      s: c.s ?? 1,
    }));

  // Index chain heads so colorNotes duplicating a burstSlider head do not double-render.
  const chainHeads = chains.map((ch) => ({
    st: beatClock.beatToTime(ch.b),
    c: ch.c,
    x: ch.x,
    y: ch.y,
    d: ch.d,
  }));

  const rawColorNotes = Array.isArray(chart?.colorNotes) ? chart.colorNotes : [];
  const colorNotes = [];
  for (const n of rawColorNotes) {
    const c = n?.c ?? 0;
    if (c !== 0 && c !== 1) continue;
    const st = beatClock.beatToTime(Number(n?.b ?? 0));
    const x = n?.x ?? 0;
    const y = n?.y ?? 0;
    const d = n?.d ?? 0;
    const isChainHead = chainHeads.some(
      (h) => h.c === c && h.x === x && h.y === y && h.d === d && Math.abs(h.st - st) <= 0.003,
    );
    if (isChainHead) continue;
    colorNotes.push({ st, x, y, c, d });
  }
  colorNotes.sort((a, b) => a.st - b.st);

  let bombs = [];
  if (Array.isArray(chart?.bombNotes) && chart.bombNotes.length > 0) {
    bombs = chart.bombNotes
      .map((n) => ({
        st: beatClock.beatToTime(Number(n?.b ?? 0)),
        x: n?.x ?? 0,
        y: n?.y ?? 0,
      }))
      .sort((a, b) => a.st - b.st);
  } else if (Array.isArray(session?.environment?.bombs)) {
    bombs = session.environment.bombs
      .map((n) => ({ st: Number(n?.st ?? 0), x: n?.x ?? 0, y: n?.y ?? 0 }))
      .sort((a, b) => a.st - b.st);
  }

  const sliders = (Array.isArray(chart?.sliders) ? chart.sliders : [])
    .map((s) => {
      const b = Number(s?.b ?? 0);
      const tb = Number(s?.tb ?? b);
      const tHead = beatClock.beatToTime(b);
      const tTail = beatClock.beatToTime(tb);
      return {
        c: s?.c ?? 0,
        b,
        x: s?.x ?? 0,
        y: s?.y ?? 0,
        d: s?.d ?? 0,
        mu: s?.mu ?? 1,
        tb,
        tx: s?.tx ?? s?.x ?? 0,
        ty: s?.ty ?? s?.y ?? 0,
        tc: s?.tc ?? 0,
        tmu: s?.tmu ?? 1,
        tHead,
        tTail,
      };
    })
    .filter((s) => s.tTail > s.tHead)
    .sort((a, b) => a.tHead - b.tHead);

  const rawObstacles =
    Array.isArray(patch?.obstacles) && patch.obstacles.length > 0
      ? patch.obstacles
      : Array.isArray(chart?.obstacles)
        ? chart.obstacles
        : [];
  const obstacles = rawObstacles
    .map((o) => {
      const b = Number(o?.b ?? 0);
      const d = Number(o?.d ?? 0);
      const tStart = beatClock.beatToTime(b);
      const tEnd = beatClock.beatToTime(b + Math.max(0, d));
      return {
        b,
        d,
        x: o?.x ?? 0,
        y: o?.y ?? 0,
        w: o?.w ?? 1,
        h: o?.h ?? 1,
        tStart,
        tEnd,
      };
    })
    .sort((a, b) => a.tStart - b.tStart);

  const hasPatchEvents =
    (Array.isArray(patch?.basicBeatmapEvents) && patch.basicBeatmapEvents.length > 0) ||
    (Array.isArray(patch?.colorBoostBeatmapEvents) && patch.colorBoostBeatmapEvents.length > 0);
  const events = hasPatchEvents ? normalizeLightEvents(patch) : normalizeLightEvents(chart);

  return {
    hasChart: Boolean(chart),
    bpm,
    beatClock,
    colorNotes,
    bombs,
    sliders,
    chains,
    obstacles,
    events,
  };
}

// Merge live judgments with visual-only chart lookahead (notes, chains, bombs).
// Real LiveNoteEvent judgments always win over chart previews; visual previews
// carry no `et` so they never generate score, misses, slices, or SFX.
export function buildVisualLayout(liveNotes, chartData) {
  const chainLayout = buildChainLayout(liveNotes, chartData.chains, chartData.bpm, {
    beatToTime: chartData.beatClock.beatToTime,
    includeUnjudged: chartData.hasChart,
  });

  let merged = chainLayout.notes;
  const parts = chainLayout.parts;

  if (chartData.colorNotes.length > 0) {
    const judgedCubes = liveNotes
      .filter((n) => n.et !== 3 && n.c !== 3 && !parts.has(n))
      .sort((a, b) => a.st - b.st);
    const claimed = new Set();
    const previewCubes = [];
    const tolerance = 0.005;

    for (const cn of chartData.colorNotes) {
      let lo = 0;
      let hi = judgedCubes.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (judgedCubes[mid].st < cn.st - tolerance) lo = mid + 1;
        else hi = mid;
      }
      let best = null;
      let bestDelta = Infinity;
      let bestExactDir = false;
      for (let k = lo; k < judgedCubes.length && judgedCubes[k].st <= cn.st + tolerance; k++) {
        const candidate = judgedCubes[k];
        if (claimed.has(candidate)) continue;
        if (candidate.c !== cn.c || candidate.x !== cn.x || candidate.y !== cn.y) continue;
        const delta = Math.abs(candidate.st - cn.st);
        const exactDir = candidate.d === cn.d;
        if (
          !best ||
          (exactDir && !bestExactDir) ||
          (exactDir === bestExactDir && delta < bestDelta)
        ) {
          best = candidate;
          bestDelta = delta;
          bestExactDir = exactDir;
        }
      }
      if (best) {
        claimed.add(best);
      } else {
        previewCubes.push({
          st: cn.st,
          x: cn.x,
          y: cn.y,
          c: cn.c,
          d: cn.d,
          t: cn.st + 0.25,
        });
      }
    }
    if (previewCubes.length > 0) {
      merged = merged.concat(previewCubes);
    }
  }

  merged = withChartBombs(merged, chartData.bombs);
  const sorted = [...merged].sort((a, b) => a.st - b.st);
  return { parts, notes: sorted };
}
