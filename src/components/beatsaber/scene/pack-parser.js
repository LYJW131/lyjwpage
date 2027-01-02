import { object as asObject } from '@shared/json';

// Beat Saber left-handed cutDirection mirror table (0=Up..8=Any).
const MIRROR_CUT_DIR = [0, 1, 3, 2, 5, 4, 7, 6, 8];

export function mirrorCutDirection(dir) {
  const idx = Number.isInteger(dir) ? dir : 0;
  return idx >= 0 && idx < MIRROR_CUT_DIR.length ? MIRROR_CUT_DIR[idx] : idx;
}

function mirrorColor(c) {
  return c === 0 ? 1 : c === 1 ? 0 : c;
}

export function pickDifficultyFile(info, difficulty, mode) {
  const sets = Array.isArray(info?._difficultyBeatmapSets) ? info._difficultyBeatmapSets : [];
  const set =
    sets.find((s) => s?._beatmapCharacteristicName === mode) ||
    sets.find((s) => s?._beatmapCharacteristicName === 'Standard') ||
    sets[0];
  const diffs = Array.isArray(set?._difficultyBeatmaps) ? set._difficultyBeatmaps : [];
  if (!diffs.length) return null;

  const exact = diffs.find((d) => d?._difficulty === difficulty);
  if (exact) return exact;

  if (typeof difficulty === 'string' && difficulty) {
    const normalized = difficulty === 'Expert+' ? 'ExpertPlus' : difficulty;
    const lower = normalized.toLowerCase();
    const ci = diffs.find((d) => String(d?._difficulty || '').toLowerCase() === lower);
    if (ci) return ci;
  }
  return diffs[diffs.length - 1] || null;
}

function parseRgbColor(raw) {
  if (Array.isArray(raw) && raw.length >= 3) {
    const r = Number(raw[0]);
    const g = Number(raw[1]);
    const b = Number(raw[2]);
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) return { r, g, b };
    return undefined;
  }
  const obj = asObject(raw);
  if (!obj) return undefined;
  const r = Number(obj.r);
  const g = Number(obj.g);
  const b = Number(obj.b);
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) return undefined;
  return { r, g, b };
}

export function extractMapColorScheme(bmMeta) {
  const cd = asObject(bmMeta?._customData);
  if (!cd) return null;

  const scheme = {};
  const mapping = [
    ['_colorLeft', 'saberLeft'],
    ['_colorRight', 'saberRight'],
    ['_envColorLeft', 'envLeft'],
    ['_envColorRight', 'envRight'],
    ['_envColorLeftBoost', 'envLeftBoost'],
    ['_envColorRightBoost', 'envRightBoost'],
    ['_obstacleColor', 'obstacle'],
  ];
  let count = 0;
  for (const [srcKey, dstKey] of mapping) {
    const rgb = parseRgbColor(cd[srcKey]);
    if (rgb) {
      scheme[dstKey] = rgb;
      count++;
    }
  }
  return count > 0 ? scheme : null;
}

function normalizeChromaMaterial(raw) {
  const obj = asObject(raw);
  if (!obj) return null;
  const out = {};
  const color = Array.isArray(obj.color) ? obj.color : Array.isArray(obj._color) ? obj._color : null;
  if (color && color.length >= 3) out.color = color;
  const shader = typeof obj.shader === 'string' ? obj.shader : typeof obj._shader === 'string' ? obj._shader : null;
  if (shader) out.shader = shader;
  const keywords = Array.isArray(obj.shaderKeywords)
    ? obj.shaderKeywords
    : Array.isArray(obj._shaderKeywords)
      ? obj._shaderKeywords
      : null;
  if (keywords) out.shaderKeywords = keywords;
  return out;
}

function normalizeChromaMaterials(raw) {
  const obj = asObject(raw);
  if (!obj) return {};
  const out = {};
  for (const key of Object.keys(obj)) {
    const mat = normalizeChromaMaterial(obj[key]);
    if (mat) out[key] = mat;
  }
  return out;
}

function normalizeChromaEnvItem(raw) {
  const obj = asObject(raw);
  if (!obj) return null;
  const rawGeo = asObject(obj.geometry ?? obj._geometry);
  if (!rawGeo) return null;

  const rawMat = rawGeo.material ?? rawGeo._material;
  const material = typeof rawMat === 'string' ? rawMat : normalizeChromaMaterial(rawMat);
  const geometry = {
    type: rawGeo.type ?? rawGeo._type ?? 'Cube',
    ...(material != null ? { material } : {}),
  };

  const position = obj.position ?? obj.localPosition ?? obj._position ?? obj._localPosition;
  const rotation = obj.rotation ?? obj.localRotation ?? obj._rotation ?? obj._localRotation;
  const scale = obj.scale ?? obj._scale;

  const rawComp = asObject(obj.components ?? obj._components);
  const rawLight = asObject(rawComp?.ILightWithId ?? rawComp?._ILightWithId);
  const lightType = rawLight ? (rawLight.type ?? rawLight._type) : undefined;

  const item = { geometry };
  if (Array.isArray(position) && position.length >= 3) item.position = position;
  if (Array.isArray(rotation) && rotation.length >= 3) item.rotation = rotation;
  if (Array.isArray(scale) && scale.length >= 3) item.scale = scale;
  if (typeof lightType === 'number' && Number.isFinite(lightType)) {
    item.components = { ILightWithId: { type: lightType } };
  }
  return item;
}

function extractColorTuple(raw) {
  return Array.isArray(raw) && raw.length >= 3 ? raw : undefined;
}

export function parseDifficultyDat(diff, { leftHanded = false } = {}) {
  const root = asObject(diff);
  if (!root) return { chart: null, chromaPatch: null };

  const version = String(root.version ?? root._version ?? '2.0.0');
  const isV3 =
    version.startsWith('3') ||
    Array.isArray(root.colorNotes) ||
    Array.isArray(root.basicBeatmapEvents);

  const customData = asObject(root.customData ?? root._customData) || {};
  const materials = normalizeChromaMaterials(customData.materials ?? customData._materials);
  const rawEnv = Array.isArray(customData.environment)
    ? customData.environment
    : Array.isArray(customData._environment)
      ? customData._environment
      : [];
  const environment = [];
  for (const item of rawEnv) {
    const normalized = normalizeChromaEnvItem(item);
    if (normalized) environment.push(normalized);
  }

  let colorNotes = [];
  let bombNotes = [];
  let sliders = [];
  let burstSliders = [];
  let obstacles;
  let basicBeatmapEvents;
  let colorBoostBeatmapEvents = [];
  let bpmEvents;

  if (isV3) {
    colorNotes = (Array.isArray(root.colorNotes) ? root.colorNotes : [])
      .filter((n) => n && (n.c === 0 || n.c === 1))
      .map((n) => {
        const rawX = Number(n.x ?? 0);
        const rawD = Number(n.d ?? 0);
        return {
          b: Number(n.b ?? 0),
          x: leftHanded ? 3 - rawX : rawX,
          y: Number(n.y ?? 0),
          c: leftHanded ? mirrorColor(n.c) : n.c,
          d: leftHanded ? mirrorCutDirection(rawD) : rawD,
        };
      });

    bombNotes = (Array.isArray(root.bombNotes) ? root.bombNotes : []).map((n) => {
      const rawX = Number(n?.x ?? 0);
      return {
        b: Number(n?.b ?? 0),
        x: leftHanded ? 3 - rawX : rawX,
        y: Number(n?.y ?? 0),
      };
    });

    sliders = (Array.isArray(root.sliders) ? root.sliders : []).map((s) => {
      const rawX = Number(s?.x ?? 0);
      const rawTx = Number(s?.tx ?? rawX);
      const rawC = Number(s?.c ?? 0);
      const rawD = Number(s?.d ?? 0);
      const rawTc = Number(s?.tc ?? 0);
      return {
        c: leftHanded ? mirrorColor(rawC) : rawC,
        b: Number(s?.b ?? 0),
        x: leftHanded ? 3 - rawX : rawX,
        y: Number(s?.y ?? 0),
        d: leftHanded ? mirrorCutDirection(rawD) : rawD,
        mu: Number(s?.mu ?? 1),
        tb: Number(s?.tb ?? s?.b ?? 0),
        tx: leftHanded ? 3 - rawTx : rawTx,
        ty: Number(s?.ty ?? s?.y ?? 0),
        tc: leftHanded ? mirrorCutDirection(rawTc) : rawTc,
        tmu: Number(s?.tmu ?? 1),
      };
    });

    burstSliders = (Array.isArray(root.burstSliders) ? root.burstSliders : [])
      .filter((c) => Number.isInteger(c?.sc) && c.sc >= 2)
      .map((c) => {
        const rawX = Number(c.x ?? 0);
        const rawTx = Number(c.tx ?? rawX);
        const rawC = Number(c.c ?? 0);
        const rawD = Number(c.d ?? 0);
        return {
          c: leftHanded ? mirrorColor(rawC) : rawC,
          b: Number(c.b ?? 0),
          x: leftHanded ? 3 - rawX : rawX,
          y: Number(c.y ?? 0),
          d: leftHanded ? mirrorCutDirection(rawD) : rawD,
          tb: Number(c.tb ?? c.b ?? 0),
          tx: leftHanded ? 3 - rawTx : rawTx,
          ty: Number(c.ty ?? c.y ?? 0),
          sc: c.sc,
          s: Number(c.s ?? 1),
        };
      });

    obstacles = (Array.isArray(root.obstacles) ? root.obstacles : []).map((o) => {
      const rawX = Number(o?.x ?? 0);
      const w = Number(o?.w ?? 1);
      return {
        b: Number(o?.b ?? 0),
        x: leftHanded ? 4 - rawX - w : rawX,
        y: Number(o?.y ?? 0),
        d: Number(o?.d ?? 0),
        w,
        h: Number(o?.h ?? 1),
      };
    });

    basicBeatmapEvents = (Array.isArray(root.basicBeatmapEvents) ? root.basicBeatmapEvents : []).map((e) => {
      const rgb = extractColorTuple(e?.customData?.color);
      const f = typeof e?.f === 'number' && Number.isFinite(e.f) ? e.f : undefined;
      return {
        b: Number(e?.b ?? 0),
        et: Number(e?.et ?? 0),
        i: Number(e?.i ?? 0),
        ...(f !== undefined ? { f } : {}),
        ...(rgb ? { rgb } : {}),
      };
    });

    colorBoostBeatmapEvents = (Array.isArray(root.colorBoostBeatmapEvents) ? root.colorBoostBeatmapEvents : []).map(
      (e) => ({ b: Number(e?.b ?? 0), o: Boolean(e?.o) }),
    );

    bpmEvents = (Array.isArray(root.bpmEvents) ? root.bpmEvents : [])
      .map((e) => ({ b: Number(e?.b ?? 0), m: Number(e?.m ?? 0) }))
      .filter((e) => Number.isFinite(e.b) && e.b >= 0 && Number.isFinite(e.m) && e.m > 0);
  } else {
    const rawNotes = Array.isArray(root._notes) ? root._notes : [];
    for (const n of rawNotes) {
      if (!n) continue;
      const type = n._type;
      const rawX = Number(n._lineIndex ?? 0);
      const y = Number(n._lineLayer ?? 0);
      const b = Number(n._time ?? 0);
      if (type === 0 || type === 1) {
        const rawD = Number(n._cutDirection ?? 0);
        colorNotes.push({
          b,
          x: leftHanded ? 3 - rawX : rawX,
          y,
          c: leftHanded ? mirrorColor(type) : type,
          d: leftHanded ? mirrorCutDirection(rawD) : rawD,
        });
      } else if (type === 3) {
        bombNotes.push({
          b,
          x: leftHanded ? 3 - rawX : rawX,
          y,
        });
      }
    }

    obstacles = (Array.isArray(root._obstacles) ? root._obstacles : []).map((o) => {
      const rawX = Number(o?._lineIndex ?? 0);
      const w = Number(o?._width ?? 1);
      const crouch = o?._type === 1;
      return {
        b: Number(o?._time ?? 0),
        x: leftHanded ? 4 - rawX - w : rawX,
        y: crouch ? 2 : 0,
        d: Number(o?._duration ?? 0),
        w,
        h: crouch ? 2 : 4,
      };
    });

    basicBeatmapEvents = (Array.isArray(root._events) ? root._events : []).map((e) => {
      const rgb = extractColorTuple(e?._customData?._color ?? e?.customData?.color);
      const f = typeof e?._floatValue === 'number' && Number.isFinite(e._floatValue) ? e._floatValue : undefined;
      return {
        b: Number(e?._time ?? 0),
        et: Number(e?._type ?? 0),
        i: Number(e?._value ?? 0),
        ...(f !== undefined ? { f } : {}),
        ...(rgb ? { rgb } : {}),
      };
    });

    const rawBpm = Array.isArray(customData._BPMChanges) ? customData._BPMChanges : [];
    bpmEvents = rawBpm
      .map((e) => ({ b: Number(e?._time ?? 0), m: Number(e?._BPM ?? 0) }))
      .filter((e) => Number.isFinite(e.b) && e.b >= 0 && Number.isFinite(e.m) && e.m > 0);
  }

  return {
    chart: {
      colorNotes,
      bombNotes,
      sliders,
      burstSliders,
      obstacles,
      basicBeatmapEvents,
      colorBoostBeatmapEvents,
      bpmEvents,
    },
    chromaPatch: {
      version,
      materials,
      environment,
      basicBeatmapEvents,
      colorBoostBeatmapEvents,
      obstacles,
    },
  };
}
