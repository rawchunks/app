export interface PeakRecord {
  mins: number[];
  maxs: number[];
  rms?: number[];
  low?: number[];
  mid?: number[];
  high?: number[];
  duration: number;
  updatedAt: number;
}

const IDB_NAME = 'peaks';
const IDB_STORE = 'peaks';
const AUDIO_CACHE_NAME = 'audio';
const AUDIO_LRU_KEY = 'audio-cache-lru';
export const MAX_AUDIO_CACHE_ENTRIES = 100;

let idbPromise: Promise<IDBDatabase | null> | null = null;

function openPeakDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (idbPromise) return idbPromise;
  idbPromise = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return idbPromise;
}

export async function readPeaksRecord(url: string): Promise<PeakRecord | null> {
  if (!url) return null;
  const db = await openPeakDb();
  if (!db) return null;
  return new Promise<PeakRecord | null>((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const store = tx.objectStore(IDB_STORE);
      const req = store.get(url);
      req.onsuccess = () => {
        const val = req.result as PeakRecord | undefined;
        if (val && Array.isArray(val.mins) && Array.isArray(val.maxs) && val.mins.length > 0) {
          resolve(val);
        } else {
          resolve(null);
        }
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function writePeaksRecord(url: string, record: PeakRecord): Promise<void> {
  if (!url || !record.mins.length) return;
  const db = await openPeakDb();
  if (!db) return;
  return new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      const store = tx.objectStore(IDB_STORE);
      store.put(record, url);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function readAllPeakRecords(): Promise<Array<{ key: string; record: PeakRecord }>> {
  const db = await openPeakDb();
  if (!db) return [];
  return new Promise<Array<{ key: string; record: PeakRecord }>>((resolve) => {
    const entries: Array<{ key: string; record: PeakRecord }> = [];
    try {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const store = tx.objectStore(IDB_STORE);
      const req = store.openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) {
          resolve(entries);
          return;
        }
        const record = cursor.value as PeakRecord | undefined;
        if (record && Array.isArray(record.mins) && Array.isArray(record.maxs) && record.mins.length > 0) {
          entries.push({ key: String(cursor.key), record });
        }
        cursor.continue();
      };
      req.onerror = () => resolve(entries);
    } catch {
      resolve(entries);
    }
  });
}

function isCacheableAudioUrl(url: string): boolean {
  return Boolean(url) && !url.startsWith('blob:') && !url.startsWith('data:');
}

function readAudioLru(): string[] {
  if (typeof localStorage === 'undefined') return [];
  try {
    const raw = localStorage.getItem(AUDIO_LRU_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((u): u is string => typeof u === 'string') : [];
  } catch {
    return [];
  }
}

function writeAudioLru(urls: string[]): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(AUDIO_LRU_KEY, JSON.stringify(urls.slice(-MAX_AUDIO_CACHE_ENTRIES)));
  } catch {
    // Non-fatal on restricted storage
  }
}

function touchAudioLru(url: string): string[] {
  const list = readAudioLru().filter((u) => u !== url);
  list.push(url);
  writeAudioLru(list);
  return list;
}

export async function readCachedAudio(url: string): Promise<ArrayBuffer | null> {
  if (typeof caches === 'undefined' || !isCacheableAudioUrl(url)) return null;
  try {
    const cache = await caches.open(AUDIO_CACHE_NAME);
    const match = await cache.match(url);
    if (!match || !match.ok) return null;
    touchAudioLru(url);
    return await match.arrayBuffer();
  } catch {
    return null;
  }
}

export async function writeCachedAudio(
  url: string,
  buffer: ArrayBuffer,
  contentType = 'audio/wav',
): Promise<void> {
  if (typeof caches === 'undefined' || !isCacheableAudioUrl(url) || buffer.byteLength === 0) return;
  try {
    const cache = await caches.open(AUDIO_CACHE_NAME);
    const response = new Response(buffer.slice(0), {
      headers: {
        'Content-Type': contentType,
        'Content-Length': String(buffer.byteLength),
        'Cache-Control': 'public, max-age=604800, immutable',
      },
    });
    await cache.put(url, response);
    const lru = touchAudioLru(url);
    const keys = await cache.keys();
    if (keys.length > MAX_AUDIO_CACHE_ENTRIES) {
      const rank = new Map<string, number>();
      lru.forEach((u, idx) => rank.set(u, idx));
      const ranked = keys
        .map((req, insertIdx) => ({
          req,
          order: rank.has(req.url) ? rank.get(req.url)! : -keys.length + insertIdx,
        }))
        .sort((a, b) => a.order - b.order);
      const excess = ranked.slice(0, keys.length - MAX_AUDIO_CACHE_ENTRIES);
      const evictedUrls = new Set(excess.map((e) => e.req.url));
      await Promise.all(excess.map((e) => cache.delete(e.req)));
      writeAudioLru(lru.filter((u) => !evictedUrls.has(u)));
    }
  } catch {
    // Ignore quota errors on restricted devices
  }
}
