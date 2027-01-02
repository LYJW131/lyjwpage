import { object } from "@shared/json";
import type {
  LiveChart,
  LiveChartBasicBeatmapEvent,
  LiveChartBombNote,
  LiveChartBpmEvent,
  LiveChartBurstSlider,
  LiveChartColorBoostEvent,
  LiveChartColorNote,
  LiveChartObstacle,
  LiveChartSlider,
  LiveChromaEnvironmentItem,
  LiveChromaMaterial,
  LiveChromaPatch,
  LiveColorRGB,
  LiveColorScheme,
} from "./beatsaber-protocol";

const MAX_CHART_COLOR_NOTES = 20_000;
const MAX_CHART_BOMB_NOTES = 10_000;
const MAX_CHART_SLIDERS = 10_000;
const MAX_CHART_BURST_SLIDERS = 10_000;
const MAX_CHART_OBSTACLES = 10_000;
const MAX_CHART_LIGHT_EVENTS = 60_000;
const MAX_CHART_BOOST_EVENTS = 10_000;
const MAX_CHART_BPM_EVENTS = 5_000;
const MAX_CHROMA_MATERIALS = 512;
const MAX_CHROMA_ENVIRONMENT = 4_096;

const UNSAFE_IDENTIFIER_RE = /(?:https?|file|data|javascript):|\\\\|(?:^|\/)(?:sdcard|storage|data|Users|home|var|etc|tmp)\/|^[A-Za-z]:\\|\.\.|[<>]/i;
const UNSAFE_TEXT_RE = /(?:https?|file|data|javascript):|(?:^|[\s"'])(?:\/(?:sdcard|storage|Users|home|var|etc|tmp)\/|[A-Za-z]:\\|\\\\)/i;
const FORBIDDEN_RECORD_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function stripControl(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if ((code >= 0x20 && code !== 0x7f) || code === 0x09) out += raw[i];
  }
  return out;
}

export function cleanBoundedText(value: unknown, max: number, allowEmpty = false): string | null {
  if (typeof value !== "string") return null;
  const cleaned = stripControl(value).trim();
  if (!allowEmpty && !cleaned) return null;
  if (cleaned && UNSAFE_TEXT_RE.test(cleaned)) return null;
  return cleaned.slice(0, max);
}

export function cleanSafeIdentifier(value: unknown, max: number, allowEmpty = false): string | null {
  if (typeof value !== "string") return null;
  const cleaned = stripControl(value).trim();
  if (!allowEmpty && !cleaned) return null;
  if (cleaned.length > max) return null;
  if (cleaned && UNSAFE_IDENTIFIER_RE.test(cleaned)) return null;
  return cleaned;
}

export function finiteNumber(value: unknown, min = -1e9, max = 1e9): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max ? value : null;
}

export function finiteInt(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max ? value : null;
}

export function vec3(value: unknown): [number, number, number] | null {
  if (!Array.isArray(value) || value.length !== 3) return null;
  const a = finiteNumber(value[0], -1e5, 1e5);
  const b = finiteNumber(value[1], -1e5, 1e5);
  const c = finiteNumber(value[2], -1e5, 1e5);
  return a !== null && b !== null && c !== null ? [a, b, c] : null;
}

function colorTuple(value: unknown): [number, number, number] | [number, number, number, number] | null {
  if (!Array.isArray(value) || (value.length !== 3 && value.length !== 4)) return null;
  const nums: number[] = [];
  for (const item of value) {
    const n = finiteNumber(item, 0, 10);
    if (n === null) return null;
    nums.push(n);
  }
  return nums.length === 3 ? [nums[0], nums[1], nums[2]] : [nums[0], nums[1], nums[2], nums[3]];
}

function rgbTuple(value: unknown): [number, number, number] | null {
  const tuple = colorTuple(value);
  return tuple ? [tuple[0], tuple[1], tuple[2]] : null;
}

function parseColorRgb(value: unknown): LiveColorRGB | null {
  const row = object(value);
  if (!row) return null;
  const r = finiteNumber(row.r, 0, 10);
  const g = finiteNumber(row.g, 0, 10);
  const b = finiteNumber(row.b, 0, 10);
  return r !== null && g !== null && b !== null ? { r, g, b } : null;
}

export function parseColorScheme(value: unknown): LiveColorScheme | undefined {
  const row = object(value);
  if (!row) return undefined;
  const out: LiveColorScheme = {};
  const keys = ["saberLeft", "saberRight", "envLeft", "envRight", "envLeftBoost", "envRightBoost", "obstacle"] as const;
  let any = false;
  for (const key of keys) {
    const color = parseColorRgb(row[key]);
    if (color) {
      out[key] = color;
      any = true;
    }
  }
  return any ? out : undefined;
}

function parseLightEvents(raw: unknown): LiveChartBasicBeatmapEvent[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_CHART_LIGHT_EVENTS) return null;
  const out: LiveChartBasicBeatmapEvent[] = [];
  for (const entry of raw) {
    const row = object(entry);
    if (!row) return null;
    const b = finiteNumber(row.b, -1_000, 1_000_000);
    const et = finiteInt(row.et, -100, 1_000);
    // 旧版 Chroma 将 RGB 编在 BeatmapEvent 的有符号 32 位 value 中。
    const i = finiteInt(row.i, -2_147_483_648, 2_147_483_647);
    if (b === null || et === null || i === null) return null;
    const item: LiveChartBasicBeatmapEvent = { b, et, i };
    if (row.f !== undefined && row.f !== null) {
      const f = finiteNumber(row.f, -1_000, 1_000);
      if (f === null) return null;
      item.f = f;
    }
    if (row.rgb !== undefined && row.rgb !== null) {
      const rgb = rgbTuple(row.rgb);
      if (!rgb) return null;
      item.rgb = rgb;
    }
    out.push(item);
  }
  return out;
}

function parseBoostEvents(raw: unknown): LiveChartColorBoostEvent[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_CHART_BOOST_EVENTS) return null;
  const out: LiveChartColorBoostEvent[] = [];
  for (const entry of raw) {
    const row = object(entry);
    if (!row || typeof row.o !== "boolean") return null;
    const b = finiteNumber(row.b, -1_000, 1_000_000);
    if (b === null) return null;
    out.push({ b, o: row.o });
  }
  return out;
}

function parseObstacles(raw: unknown): LiveChartObstacle[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_CHART_OBSTACLES) return null;
  const out: LiveChartObstacle[] = [];
  for (const entry of raw) {
    const row = object(entry);
    if (!row) return null;
    const b = finiteNumber(row.b, -1_000, 1_000_000);
    const x = finiteNumber(row.x, -100, 100);
    const y = finiteNumber(row.y, -100, 100);
    const d = finiteNumber(row.d, 0, 10_000);
    const w = finiteNumber(row.w, -100, 100);
    const h = finiteNumber(row.h, -100, 100);
    if (b === null || x === null || y === null || d === null || w === null || h === null) return null;
    out.push({ b, x, y, d, w, h });
  }
  return out;
}

export function parseChart(raw: unknown): LiveChart | null {
  const row = object(raw);
  if (!row) return null;
  const chart: LiveChart = {};

  if (row.colorNotes !== undefined) {
    if (!Array.isArray(row.colorNotes) || row.colorNotes.length > MAX_CHART_COLOR_NOTES) return null;
    const items: LiveChartColorNote[] = [];
    for (const entry of row.colorNotes) {
      const n = object(entry);
      if (!n) return null;
      const b = finiteNumber(n.b, -1_000, 1_000_000);
      const x = finiteNumber(n.x, -100, 100);
      const y = finiteNumber(n.y, -100, 100);
      const c = finiteInt(n.c, 0, 3);
      const d = finiteInt(n.d, 0, 8);
      if (b === null || x === null || y === null || c === null || d === null) return null;
      items.push({ b, x, y, c, d });
    }
    chart.colorNotes = items;
  }

  if (row.bombNotes !== undefined) {
    if (!Array.isArray(row.bombNotes) || row.bombNotes.length > MAX_CHART_BOMB_NOTES) return null;
    const items: LiveChartBombNote[] = [];
    for (const entry of row.bombNotes) {
      const n = object(entry);
      if (!n) return null;
      const b = finiteNumber(n.b, -1_000, 1_000_000);
      const x = finiteNumber(n.x, -100, 100);
      const y = finiteNumber(n.y, -100, 100);
      if (b === null || x === null || y === null) return null;
      items.push({ b, x, y });
    }
    chart.bombNotes = items;
  }

  if (row.sliders !== undefined) {
    if (!Array.isArray(row.sliders) || row.sliders.length > MAX_CHART_SLIDERS) return null;
    const items: LiveChartSlider[] = [];
    for (const entry of row.sliders) {
      const s = object(entry);
      if (!s) return null;
      const b = finiteNumber(s.b, -1_000, 1_000_000);
      const x = finiteNumber(s.x, -100, 100);
      const y = finiteNumber(s.y, -100, 100);
      const c = finiteInt(s.c, 0, 3);
      const d = finiteInt(s.d, 0, 8);
      const mu = finiteNumber(s.mu, -100, 100);
      const tb = finiteNumber(s.tb, -1_000, 1_000_000);
      const tx = finiteNumber(s.tx, -100, 100);
      const ty = finiteNumber(s.ty, -100, 100);
      const tc = finiteInt(s.tc, 0, 8);
      const tmu = finiteNumber(s.tmu, -100, 100);
      if (
        b === null || x === null || y === null || c === null || d === null ||
        mu === null || tb === null || tx === null || ty === null || tc === null || tmu === null
      ) return null;
      items.push({ b, x, y, c, d, mu, tb, tx, ty, tc, tmu });
    }
    chart.sliders = items;
  }

  if (row.burstSliders !== undefined) {
    if (!Array.isArray(row.burstSliders) || row.burstSliders.length > MAX_CHART_BURST_SLIDERS) return null;
    const items: LiveChartBurstSlider[] = [];
    for (const entry of row.burstSliders) {
      const s = object(entry);
      if (!s) return null;
      const b = finiteNumber(s.b, -1_000, 1_000_000);
      const x = finiteNumber(s.x, -100, 100);
      const y = finiteNumber(s.y, -100, 100);
      const c = finiteInt(s.c, 0, 3);
      const d = finiteInt(s.d, 0, 8);
      const tb = finiteNumber(s.tb, -1_000, 1_000_000);
      const tx = finiteNumber(s.tx, -100, 100);
      const ty = finiteNumber(s.ty, -100, 100);
      const sc = finiteInt(s.sc, 1, 128);
      const squish = finiteNumber(s.s, 0, 10);
      if (
        b === null || x === null || y === null || c === null || d === null ||
        tb === null || tx === null || ty === null || sc === null || squish === null
      ) return null;
      items.push({ b, x, y, c, d, tb, tx, ty, sc, s: squish });
    }
    chart.burstSliders = items;
  }

  if (row.obstacles !== undefined) {
    const obstacles = parseObstacles(row.obstacles);
    if (!obstacles) return null;
    chart.obstacles = obstacles;
  }
  if (row.basicBeatmapEvents !== undefined) {
    const events = parseLightEvents(row.basicBeatmapEvents);
    if (!events) return null;
    chart.basicBeatmapEvents = events;
  }
  if (row.colorBoostBeatmapEvents !== undefined) {
    const boosts = parseBoostEvents(row.colorBoostBeatmapEvents);
    if (!boosts) return null;
    chart.colorBoostBeatmapEvents = boosts;
  }
  if (row.bpmEvents !== undefined) {
    if (!Array.isArray(row.bpmEvents) || row.bpmEvents.length > MAX_CHART_BPM_EVENTS) return null;
    const items: LiveChartBpmEvent[] = [];
    for (const entry of row.bpmEvents) {
      const e = object(entry);
      if (!e) return null;
      const b = finiteNumber(e.b, -1_000, 1_000_000);
      const m = finiteNumber(e.m, 1, 5_000);
      if (b === null || m === null) return null;
      items.push({ b, m });
    }
    chart.bpmEvents = items;
  }

  return chart;
}

function parseChromaMaterial(raw: unknown): LiveChromaMaterial | null {
  const row = object(raw);
  if (!row) return null;
  const mat: LiveChromaMaterial = {};
  if (row.color !== undefined) {
    const color = colorTuple(row.color);
    if (!color) return null;
    mat.color = color;
  }
  if (row.shader !== undefined) {
    const shader = cleanSafeIdentifier(row.shader, 64);
    if (shader === null) return null;
    mat.shader = shader;
  }
  if (row.shaderKeywords !== undefined) {
    if (!Array.isArray(row.shaderKeywords) || row.shaderKeywords.length > 32) return null;
    const keywords: string[] = [];
    for (const kw of row.shaderKeywords) {
      const cleaned = cleanSafeIdentifier(kw, 64);
      if (cleaned === null) return null;
      keywords.push(cleaned);
    }
    mat.shaderKeywords = keywords;
  }
  return mat;
}

export function parseChromaPatch(raw: unknown): LiveChromaPatch | null {
  const row = object(raw);
  if (!row) return null;
  const version = cleanSafeIdentifier(row.version, 32);
  if (!version) return null;
  const patch: LiveChromaPatch = { version };

  if (row.materials !== undefined) {
    const matsObj = object(row.materials);
    if (!matsObj) return null;
    const entries = Object.entries(matsObj);
    if (entries.length > MAX_CHROMA_MATERIALS) return null;
    const materials: Record<string, LiveChromaMaterial> = Object.create(null) as Record<string, LiveChromaMaterial>;
    for (const [key, value] of entries) {
      if (FORBIDDEN_RECORD_KEYS.has(key)) continue;
      const safeKey = cleanSafeIdentifier(key, 64);
      const mat = parseChromaMaterial(value);
      if (!safeKey || !mat) return null;
      materials[safeKey] = mat;
    }
    patch.materials = { ...materials };
  }

  if (row.environment !== undefined) {
    if (!Array.isArray(row.environment) || row.environment.length > MAX_CHROMA_ENVIRONMENT) return null;
    const envItems: LiveChromaEnvironmentItem[] = [];
    for (const entry of row.environment) {
      const item = object(entry);
      if (!item) return null;
      const out: LiveChromaEnvironmentItem = {};
      if (item.geometry !== undefined) {
        const geo = object(item.geometry);
        if (!geo) return null;
        const outGeo: NonNullable<LiveChromaEnvironmentItem["geometry"]> = {};
        if (geo.type !== undefined) {
          const type = cleanSafeIdentifier(geo.type, 32);
          if (!type) return null;
          outGeo.type = type;
        }
        if (geo.material !== undefined) {
          if (typeof geo.material === "string") {
            const name = cleanSafeIdentifier(geo.material, 64);
            if (!name) return null;
            outGeo.material = name;
          } else {
            const inlineMat = parseChromaMaterial(geo.material);
            if (!inlineMat) return null;
            outGeo.material = inlineMat;
          }
        }
        out.geometry = outGeo;
      }
      if (item.position !== undefined) {
        const p = vec3(item.position);
        if (!p) return null;
        out.position = p;
      }
      if (item.rotation !== undefined) {
        const r = vec3(item.rotation);
        if (!r) return null;
        out.rotation = r;
      }
      if (item.scale !== undefined) {
        const s = vec3(item.scale);
        if (!s) return null;
        out.scale = s;
      }
      if (item.components !== undefined) {
        const comps = object(item.components);
        const light = object(comps?.ILightWithId);
        if (light && light.type !== undefined) {
          const type = finiteInt(light.type, -100, 1_000);
          if (type === null) return null;
          out.components = { ILightWithId: { type } };
        }
      }
      if (out.geometry || out.position || out.rotation || out.scale || out.components) {
        envItems.push(out);
      }
    }
    patch.environment = envItems;
  }

  if (row.basicBeatmapEvents !== undefined) {
    const events = parseLightEvents(row.basicBeatmapEvents);
    if (!events) return null;
    patch.basicBeatmapEvents = events;
  }
  if (row.colorBoostBeatmapEvents !== undefined) {
    const boosts = parseBoostEvents(row.colorBoostBeatmapEvents);
    if (!boosts) return null;
    patch.colorBoostBeatmapEvents = boosts;
  }
  if (row.obstacles !== undefined) {
    const obstacles = parseObstacles(row.obstacles);
    if (!obstacles) return null;
    patch.obstacles = obstacles;
  }
  return patch;
}
