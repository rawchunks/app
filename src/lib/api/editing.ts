import { api } from './client';
import { watch } from './stream';
import { readProject, writeProject } from '../storage/project';
import type { Song } from '../schema';

const inFlightStemIsolation = new Map<string, Promise<any>>();
const stemSyncListeners = new Set<(songId: string, stems: any[]) => void>();

export function onBackgroundStemsReady(listener: (songId: string, stems: any[]) => void): () => void {
  stemSyncListeners.add(listener);
  return () => {
    stemSyncListeners.delete(listener);
  };
}

export async function uploadWav(
  songId: string,
  wav: Blob | File,
  filename = 'source.wav',
): Promise<Response> {
  const form = new FormData();
  form.append('file', wav, filename);
  return api.fetch(`/api/editing/source?songId=${encodeURIComponent(songId)}`, {
    method: 'POST',
    body: form,
  });
}

export async function submitEdit(
  endpoint: string,
  payload: Record<string, unknown>,
  userAddress?: string,
): Promise<Response> {
  return api.fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    ...(userAddress ? { userAddress } : {}),
    body: JSON.stringify(payload),
  });
}

export async function isolateStems(
  songId: string,
  userAddress: string,
  stemType = 'all',
): Promise<Response> {
  return api.fetch('/api/editing/isolate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ songId, userAddress, stemType }),
  });
}

export function isolateBackground(
  song: Song,
  userAddress?: string,
  onStemsReady?: (stems: any[]) => void,
  signal?: AbortSignal,
): Promise<any> {
  const addr = userAddress || song.creator || '';
  const storageAddr = addr || 'public';
  if (!song.id || !song.url || !addr) return Promise.resolve(null);

  const cachedProject = readProject(song.id, storageAddr) ?? (song.creator ? readProject(song.id, song.creator) : null);
  const alreadyHasCachedStems =
    Array.isArray(cachedProject?.stems) &&
    cachedProject.stems.some((s: any) => String(s?.name || '').toLowerCase() !== 'master' && Boolean(s?.url));
  if (alreadyHasCachedStems && cachedProject?.stems) {
    onStemsReady?.(cachedProject.stems);
    return Promise.resolve({ status: 'ready', stems: cachedProject.stems });
  }

  const existing = inFlightStemIsolation.get(song.id);
  if (existing) return existing;

  const syncToCache = async (stems: any[]) => {
    try {
      if (Array.isArray(stems) && stems.length > 0) {
        for (const listener of stemSyncListeners) {
          try {
            listener(song.id, stems);
          } catch { /* non-fatal listener */ }
        }
      }
      const histRes = await api.fetch(`/api/editing/history/${encodeURIComponent(song.id)}`, addr ? { userAddress: addr } : {});
      if (histRes.ok) {
        const history = await histRes.json();
        const prev = readProject(song.id, storageAddr);
        writeProject(
          {
            song: prev?.song ?? song,
            stems: Array.isArray(history.stems) && history.stems.length > 0 ? history.stems : stems,
            takes: Array.isArray(history.takes) ? history.takes : prev?.takes ?? [],
            commits: Array.isArray(history.commits) ? history.commits : prev?.commits ?? [],
            ...(prev?.session ? { session: prev.session } : {}),
          },
          storageAddr,
        );
      }
    } catch {
      // non-fatal cache sync
    }
    onStemsReady?.(stems);
  };

  const task = (async () => {
    try {
      const res = await isolateStems(song.id, addr, 'all');
      if (!res.ok) return null;
      const data = await res.json();
      if (data.status === 'ready') {
        if (Array.isArray(data.stems) && data.stems.length > 0) {
          await syncToCache(data.stems);
        }
        return data;
      }
      if (data.taskId) {
        const query = new URLSearchParams({
          songId: song.id,
          task: data.task || 'extract',
          userAddress: addr,
        });
        const ctrl = new AbortController();
        if (signal) {
          signal.addEventListener('abort', () => ctrl.abort(), { once: true });
        }
        await watch(
          `/api/editing/events/${encodeURIComponent(data.taskId)}?${query}`,
          ctrl.signal,
          async (ev) => {
            if (!ev || !ev.status) return false;
            if (ev.status === 'error') return true;
            if (ev.status === 'ready') {
              if (Array.isArray(ev.stems) && ev.stems.length > 0) {
                await syncToCache(ev.stems);
              }
              return true;
            }
            return false;
          },
          { userAddress: addr },
        );
      }
      return data;
    } catch {
      return null;
    } finally {
      inFlightStemIsolation.delete(song.id);
    }
  })();

  inFlightStemIsolation.set(song.id, task);
  return task;
}

export async function commit(
  payload: Record<string, unknown>,
  userAddress?: string,
): Promise<Response> {
  return api.fetch('/api/editing/commit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    ...(userAddress ? { userAddress } : {}),
    body: JSON.stringify(payload),
  });
}

export async function fetchWip(
  songId: string,
  userAddress?: string,
  signal?: AbortSignal,
): Promise<Response> {
  return api.fetch(`/api/editing/wip/${encodeURIComponent(songId)}`, {
    ...(userAddress ? { userAddress } : {}),
    ...(signal ? { signal } : {}),
  });
}

export async function saveWip(
  songId: string,
  payload: Record<string, unknown>,
  userAddress?: string,
): Promise<Response> {
  return api.fetch(`/api/editing/wip/${encodeURIComponent(songId)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    ...(userAddress ? { userAddress } : {}),
    body: JSON.stringify(payload),
  });
}

export async function composePattern(
  payload: Record<string, unknown>,
  userAddress?: string,
  signal?: AbortSignal,
): Promise<Response> {
  return api.fetch('/api/strudel', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    ...(userAddress ? { userAddress } : {}),
    ...(signal ? { signal } : {}),
    body: JSON.stringify(payload),
  });
}
