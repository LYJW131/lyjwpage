export const MODEL_BASE = '/beatsaber/models';
export const MODEL_FILES = ['arrow.obj', 'dot.obj', 'mine.obj', 'sliderhead.obj', 'quest.obj'];
export const ASSET_FETCH_TIMEOUT_MS = 10_000;

// Cache immutable OBJ text across preload/remounts while each WebGL mount owns
// and disposes its own BufferGeometries.
const objTextCache = new Map();

export function fetchWithTimeout(url, timeoutMs = ASSET_FETCH_TIMEOUT_MS) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  }
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  if (!controller) return fetch(url);
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { signal: controller.signal }).finally(() => clearTimeout(timer));
}

export function fetchObjText(file, timeoutMs = ASSET_FETCH_TIMEOUT_MS) {
  const url = `${MODEL_BASE}/${file}`;
  const cached = objTextCache.get(url);
  if (cached) return cached;
  const pending = Promise.resolve()
    .then(() => fetchWithTimeout(url, timeoutMs))
    .then((res) => {
      if (!res.ok) throw new Error(`Failed to fetch ${url} (${res.status})`);
      return res.text();
    })
    .catch((err) => {
      if (objTextCache.get(url) === pending) objTextCache.delete(url);
      throw err;
    });
  objTextCache.set(url, pending);
  return pending;
}

// Silent best-effort preload for the warning screen: failed entries evict
// themselves in fetchObjText so a later mountScene retries them cleanly.
export async function preloadSceneAssets() {
  await Promise.allSettled(MODEL_FILES.map((file) => fetchObjText(file)));
}

export function loadSceneObjTexts() {
  return Promise.all(MODEL_FILES.map((file) => fetchObjText(file)));
}

export function resetObjTextCache() {
  objTextCache.clear();
}
