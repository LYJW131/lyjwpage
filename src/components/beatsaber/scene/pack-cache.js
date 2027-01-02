export const PACK_DB_NAME = 'lyjw-beatsaber-packs';
export const PACK_STORE_NAME = 'packs';
export const MAX_PERSISTED_BYTES = 250 * 1024 * 1024;
export const MAX_PERSISTED_ENTRIES = 60;
export const MAX_MEMORY_ENTRIES = 6;

const HASH_RE = /^[0-9a-f]{40}$/i;

export function normalizePackHash(hash) {
  if (typeof hash !== 'string') return null;
  const trimmed = hash.trim();
  return HASH_RE.test(trimmed) ? trimmed.toLowerCase() : null;
}

function toCompactUint8Array(raw) {
  if (raw instanceof Uint8Array) {
    if (raw.byteOffset === 0 && raw.byteLength === raw.buffer.byteLength) {
      return raw;
    }
    return raw.slice();
  }
  if (raw instanceof ArrayBuffer) {
    return new Uint8Array(raw);
  }
  if (ArrayBuffer.isView(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength).slice();
  }
  return null;
}

function requestPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB request failed'));
  });
}

function transactionDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
  });
}

export function createPackCache(options = {}) {
  const dbName = options.dbName ?? PACK_DB_NAME;
  const storeName = options.storeName ?? PACK_STORE_NAME;
  const maxPersistedBytes = options.maxPersistedBytes ?? MAX_PERSISTED_BYTES;
  const maxPersistedEntries = options.maxPersistedEntries ?? MAX_PERSISTED_ENTRIES;
  const maxMemoryEntries = options.maxMemoryEntries ?? MAX_MEMORY_ENTRIES;
  const now = options.now ?? (() => Date.now());
  const hasInjectedIdb = Object.hasOwn(options, 'indexedDB');
  const getIdb = () => (hasInjectedIdb ? options.indexedDB : globalThis.indexedDB ?? null);

  // Insertion order in Map tracks recency (oldest first, newest last).
  const memory = new Map();
  let dbPromise = null;
  let idbUnavailable = false;

  function touchMemory(hash, entry) {
    memory.delete(hash);
    entry.lastUsedAt = now();
    memory.set(hash, entry);
    while (memory.size > maxMemoryEntries) {
      const oldestKey = memory.keys().next().value;
      if (oldestKey === undefined) break;
      memory.delete(oldestKey);
    }
  }

  function putMemory(hash, bytes, audioBuffer) {
    const existing = memory.get(hash);
    const entry = {
      hash,
      bytes: bytes ?? existing?.bytes ?? null,
      sizeBytes: bytes ? bytes.byteLength : existing?.sizeBytes ?? 0,
      lastUsedAt: now(),
      audioBuffer: audioBuffer !== undefined ? audioBuffer : (existing?.audioBuffer ?? null),
    };
    touchMemory(hash, entry);
    return entry;
  }

  async function openDb() {
    if (idbUnavailable) return null;
    if (dbPromise) return dbPromise;

    const idb = getIdb();
    if (!idb || typeof idb.open !== 'function') {
      idbUnavailable = true;
      return null;
    }

    dbPromise = new Promise((resolve) => {
      let req;
      try {
        req = idb.open(dbName, 1);
      } catch {
        idbUnavailable = true;
        resolve(null);
        return;
      }

      req.onupgradeneeded = () => {
        try {
          const db = req.result;
          if (!db.objectStoreNames.contains(storeName)) {
            const store = db.createObjectStore(storeName, { keyPath: 'hash' });
            if (typeof store.createIndex === 'function') {
              store.createIndex('lastUsedAt', 'lastUsedAt', { unique: false });
            }
          }
        } catch {}
      };

      req.onsuccess = () => {
        const db = req.result;
        if (db && typeof db.onversionchange === 'undefined') {
          try {
            db.onversionchange = () => {
              try {
                db.close();
              } catch {}
              dbPromise = null;
            };
          } catch {}
        }
        resolve(db);
      };

      req.onerror = () => {
        idbUnavailable = true;
        dbPromise = null;
        resolve(null);
      };

      req.onblocked = () => {
        dbPromise = null;
        resolve(null);
      };
    });

    return dbPromise;
  }

  async function collectMeta(store) {
    if (typeof store.openCursor === 'function') {
      return new Promise((resolve, reject) => {
        const items = [];
        const req = store.openCursor();
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor) {
            resolve(items);
            return;
          }
          const val = cursor.value;
          if (val && typeof val.hash === 'string') {
            const sizeBytes =
              typeof val.sizeBytes === 'number' && Number.isFinite(val.sizeBytes)
                ? val.sizeBytes
                : (val.bytes?.byteLength ?? 0);
            items.push({
              hash: val.hash,
              sizeBytes,
              lastUsedAt: typeof val.lastUsedAt === 'number' ? val.lastUsedAt : 0,
            });
          }
          cursor.continue();
        };
        req.onerror = () => reject(req.error || new Error('Cursor scan failed'));
      });
    }
    if (typeof store.getAll === 'function') {
      const all = await requestPromise(store.getAll());
      return (Array.isArray(all) ? all : []).map((val) => ({
        hash: val.hash,
        sizeBytes: val.sizeBytes ?? val.bytes?.byteLength ?? 0,
        lastUsedAt: val.lastUsedAt ?? 0,
      }));
    }
    return [];
  }

  async function evictPersisted(store, protectedHash) {
    const entries = await collectMeta(store);
    let totalBytes = 0;
    for (const item of entries) totalBytes += item.sizeBytes;
    let remaining = entries.length;

    if (remaining <= maxPersistedEntries && totalBytes <= maxPersistedBytes) return;

    entries.sort((a, b) => a.lastUsedAt - b.lastUsedAt);
    for (const item of entries) {
      if (remaining <= maxPersistedEntries && totalBytes <= maxPersistedBytes) break;
      if (item.hash === protectedHash) continue;
      store.delete(item.hash);
      remaining--;
      totalBytes -= item.sizeBytes;
    }
  }

  async function get(hash) {
    const key = normalizePackHash(hash);
    if (!key) return null;

    const memHit = memory.get(key);
    if (memHit?.bytes) {
      touchMemory(key, memHit);
      return memHit.bytes;
    }

    const db = await openDb();
    if (!db) return null;

    try {
      const tx = db.transaction(storeName, 'readwrite');
      const store = tx.objectStore(storeName);
      const record = await requestPromise(store.get(key));
      if (!record || !record.bytes) return null;

      const bytes = toCompactUint8Array(record.bytes);
      if (!bytes || bytes.byteLength === 0) return null;

      const touchedAt = now();
      try {
        store.put({
          hash: key,
          bytes: record.bytes,
          sizeBytes: bytes.byteLength,
          lastUsedAt: touchedAt,
        });
        await transactionDone(tx);
      } catch {}

      putMemory(key, bytes);
      return bytes;
    } catch {
      return null;
    }
  }

  async function put(hash, rawBytes, opts = {}) {
    const key = normalizePackHash(hash);
    if (!key) return false;

    const bytes = toCompactUint8Array(rawBytes);
    if (!bytes || bytes.byteLength === 0) return false;

    putMemory(key, bytes, opts.audioBuffer);

    if (bytes.byteLength > maxPersistedBytes) return true;

    const db = await openDb();
    if (!db) return true;

    try {
      const tx = db.transaction(storeName, 'readwrite');
      const store = tx.objectStore(storeName);
      const record = {
        hash: key,
        bytes: bytes.buffer,
        sizeBytes: bytes.byteLength,
        lastUsedAt: now(),
      };
      store.put(record);
      await evictPersisted(store, key);
      await transactionDone(tx);
      return true;
    } catch {
      // QuotaExceededError or private-mode restriction: keep memory entry and degrade gracefully.
      return true;
    }
  }

  function getAudioBuffer(hash) {
    const key = normalizePackHash(hash);
    if (!key) return null;
    const entry = memory.get(key);
    if (!entry || !entry.audioBuffer) return null;
    touchMemory(key, entry);
    return entry.audioBuffer;
  }

  function setAudioBuffer(hash, audioBuffer) {
    const key = normalizePackHash(hash);
    if (!key) return;
    putMemory(key, undefined, audioBuffer ?? null);
  }

  async function remove(hash) {
    const key = normalizePackHash(hash);
    if (!key) return;
    memory.delete(key);
    const db = await openDb();
    if (!db) return;
    try {
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).delete(key);
      await transactionDone(tx);
    } catch {}
  }

  function clearMemory() {
    memory.clear();
  }

  function getStats() {
    let memoryBytes = 0;
    for (const entry of memory.values()) memoryBytes += entry.sizeBytes;
    return {
      memoryEntries: memory.size,
      memoryBytes,
      persistedAvailable: !idbUnavailable,
    };
  }

  return {
    get,
    put,
    delete: remove,
    getAudioBuffer,
    setAudioBuffer,
    clearMemory,
    getStats,
  };
}

export const defaultPackCache = createPackCache();
