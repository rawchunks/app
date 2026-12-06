export const EVICTABLE_PREFIXES = [
  'video-bundle:',
  'market:',
  'waveform:',
  'project:',
  'wip:',
  'songs:',
  'lic:',
] as const;

function evictPrefix(storage: Storage, prefix: string, excludeKey?: string): number {
  const toRemove: string[] = [];
  for (let i = 0; i < storage.length; i++) {
    const k = storage.key(i);
    if (k && k !== excludeKey && k.startsWith(prefix)) toRemove.push(k);
  }
  for (const k of toRemove) storage.removeItem(k);
  return toRemove.length;
}

export function evict(storage: Storage): void {
  try {
    for (const prefix of EVICTABLE_PREFIXES) {
      if (evictPrefix(storage, prefix) > 0) return;
    }
  } catch { /* Ignore storage enumeration errors */ }
}

export function write(storage: Storage, key: string, value: string): void {
  try {
    storage.setItem(key, value);
    return;
  } catch (initialError) {
    let lastError: unknown = initialError;
    for (const prefix of EVICTABLE_PREFIXES) {
      let removed = 0;
      try {
        removed = evictPrefix(storage, prefix, key);
      } catch {
        continue;
      }
      if (removed === 0) continue;
      try {
        storage.setItem(key, value);
        return;
      } catch (retryError) {
        lastError = retryError;
      }
    }
    throw lastError;
  }
}

export function writeLru(
  prefix: string,
  targetKey: string,
  payload: Record<string, unknown>,
  maxEntries: number,
  storage?: Storage,
): void {
  const target = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
  if (!target) return;
  try {
    const others: Array<{ key: string; updatedAt: number }> = [];
    for (let i = 0; i < target.length; i++) {
      const k = target.key(i);
      if (!k || k === targetKey || !k.startsWith(prefix)) continue;
      let updatedAt = 0;
      try {
        const parsed = JSON.parse(target.getItem(k) || 'null') as {
          updatedAt?: number;
          wip?: { updatedAt?: number };
        } | null;
        updatedAt = Number(parsed?.updatedAt ?? parsed?.wip?.updatedAt ?? 0) || 0;
      } catch { }
      others.push({ key: k, updatedAt });
    }
    if (others.length >= maxEntries) {
      others.sort((a, b) => a.updatedAt - b.updatedAt);
      const excess = others.length - maxEntries + 1;
      for (let i = 0; i < excess; i++) {
        target.removeItem(others[i].key);
      }
    }
    target.setItem(targetKey, JSON.stringify(payload));
  } catch { /* Storage may be unavailable or full. */ }
}

export interface Timed<T> {
  data: T;
  updatedAt: number;
}

export function readTimed<T>(key: string): Timed<T> | null {
  if (typeof window === 'undefined' || !key) return null;
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Timed<T> | null;
    if (!parsed || typeof parsed !== 'object' || typeof parsed.updatedAt !== 'number' || !('data' in parsed)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function writeTimed<T>(key: string, data: T): void {
  if (typeof window === 'undefined' || !key) return;
  try {
    localStorage.setItem(key, JSON.stringify({ data, updatedAt: Date.now() } satisfies Timed<T>));
  } catch { }
}

const purgeListeners = new Set<() => void>();

export function onPurge(listener: () => void): () => void {
  purgeListeners.add(listener);
  return () => {
    purgeListeners.delete(listener);
  };
}

const WORKSTATION_SESSION_KEYS = ['editing', 'video', 'editor_selection'] as const;

export function purge(): void {
  for (const listener of purgeListeners) {
    try {
      listener();
    } catch { }
  }
  if (typeof window === 'undefined') return;
  try {
    localStorage.removeItem('last_account');
    const keysToRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k) continue;
      if (
        (k.startsWith('songs:') && k !== 'songs:public') ||
        (k.startsWith('songs_ts:') && k !== 'songs_ts:public') ||
        k.startsWith('project:') ||
        k.startsWith('wip:') ||
        k.startsWith('video-bundle:') ||
        k.startsWith('voices:') ||
        k.startsWith('voices_ts:') ||
        k.startsWith('albums:creator:') ||
        k.startsWith('playlists:creator:') ||
        k.startsWith('earnings:') ||
        k.startsWith('lic:') ||
        k.startsWith('credits:') ||
        k.startsWith('funding-source:') ||
        k.startsWith('wallet-token:') ||
        k.startsWith('session:') ||
        k.startsWith('compose-session:') ||
        k.startsWith('credit-purchase:') ||
        k.startsWith('playback:') ||
        k.startsWith('queue:') ||
        k.startsWith('stream:') ||
        k.startsWith('pending-gen:') ||
        k === 'session' ||
        k === 'playback' ||
        k === 'queue' ||
        k === 'sleep-timer-expired'
      ) {
        keysToRemove.push(k);
      }
    }
    for (const k of keysToRemove) {
      localStorage.removeItem(k);
    }
  } catch { }
  try {
    if (typeof sessionStorage !== 'undefined') {
      for (const key of WORKSTATION_SESSION_KEYS) {
        sessionStorage.removeItem(key);
      }
    }
  } catch { }
}
