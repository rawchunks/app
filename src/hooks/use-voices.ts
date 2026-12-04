import { useCallback, useEffect, useState } from 'react';
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { isVoice, readVoicesWithTimestamp, writeVoices } from '@/lib/cache';
import type { Voice } from '@/lib/schema';
import { api, watch } from '@/lib/api';

function identity(address: string): string {
  return /^0x[0-9a-f]{40}$/i.test(address) ? address.toLowerCase() : address;
}

function key(address: string) { return ['voices', identity(address)] as const; }

export function voiceStatus(voice: Voice): string {
  if (voice.status === 'ready') return 'Ready';
  if (voice.status === 'error') return 'Error';
  if (voice.status === 'saved') return 'Saved';
  if (voice.status === 'extracting') return 'Isolating';
  if (voice.status === 'queued') return 'Queued';
  if (voice.status === 'training') return 'Training';
  return 'Preparing';
}

export function voiceAvailability(voice: Voice, mode: 'turbo' | 'sft'): string {
  if (mode === 'turbo') {
    if (voice.sample_url) return 'Ready';
    if (voice.status === 'error') return 'Error';
    return voice.status === 'extracting' ? 'Isolating' : 'Not ready';
  }
  const output = voice.availability.sft;
  if (voiceReady(voice, 'sft')) return 'Ready';
  if (output.status === 'error') return 'Error';
  if (output.status === 'queued') return 'Queued';
  if (output.status === 'training') return 'Training';
  return output.status === 'unavailable' ? 'Not ready' : 'Preparing';
}

export function voiceReady(voice: Voice, mode: 'turbo' | 'sft'): boolean {
  if (mode === 'turbo') return Boolean(voice.sample_url);
  const output = voice.availability.sft;
  return output.status === 'ready' && output.adapter?.status === 'ready' && output.adapter.model === 'acestep-v15-xl-sft';
}

function pending(voice: Voice): boolean {
  return ['saved', 'extracting', 'queued', 'training'].includes(voice.status) ||
    Object.values(voice.availability).some(output => output.status === 'queued' || output.status === 'training');
}

export function voiceUpdate(result: unknown, address: string, id: string): Voice | null {
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('Invalid voice update');
  const event = result as Record<string, unknown>;
  if (Object.keys(event).length === 0) return null;
  if (!isVoice(event.voice, address) || event.voice.id !== id) {
    throw new Error(typeof event.error === 'string' ? event.error : 'Invalid voice update');
  }
  return event.voice;
}

interface Observation {
  users: number;
  controllers: Map<string, AbortController>;
  errors: Map<string, string>;
  notifiedError: string | null;
  listeners: Set<(message: string | null) => void>;
  unsubscribe: () => void;
}

const observations = new WeakMap<QueryClient, Map<string, Observation>>();

function observe(client: QueryClient, address: string, listener: (message: string | null) => void): () => void {
  let accounts = observations.get(client);
  if (!accounts) { accounts = new Map(); observations.set(client, accounts); }
  const owner = identity(address);
  let observation = accounts.get(owner);
  if (!observation) {
    observation = { users: 0, controllers: new Map(), errors: new Map(), notifiedError: null, listeners: new Set(), unsubscribe: () => {} };
    const current = observation;
    const notifyListeners = () => {
      const nextError = current.errors.values().next().value ?? null;
      if (nextError === current.notifiedError) return;
      current.notifiedError = nextError;
      queueMicrotask(() => {
        const latestError = current.errors.values().next().value ?? null;
        current.listeners.forEach(notify => notify(latestError));
      });
    };
    const sync = () => {
      const voices = client.getQueryData<Voice[]>(key(address)) ?? [];
      const active = new Set(voices.filter(pending).map(voice => voice.id));
      current.controllers.forEach((controller, id) => { if (!active.has(id)) { controller.abort(); current.controllers.delete(id); } });
      current.errors.forEach((_, id) => { if (!active.has(id)) current.errors.delete(id); });
      for (const id of active) {
        if (current.controllers.has(id) || current.errors.has(id)) continue;
        const controller = new AbortController();
        current.controllers.set(id, controller);
        void watch(`/api/voices/${encodeURIComponent(id)}/events`, controller.signal, result => {
          if (controller.signal.aborted) return true;
          const updated = voiceUpdate(result, address, id);
          if (!updated) return false;
          const prevVoice = (client.getQueryData<Voice[]>(key(address)) ?? []).find(voice => voice.id === id);
          const finishedExtraction = prevVoice?.status === 'extracting' && updated.status !== 'extracting';
          client.setQueryData<Voice[]>(key(address), previous => {
            const next = [updated, ...(previous ?? []).filter(voice => voice.id !== id)];
            writeVoices(next, address);
            return next;
          });
          if (finishedExtraction && typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('rawchunks:session-payment', {
              detail: { status: updated.status === 'error' ? 'aborted' : 'settled' },
            }));
          }
          notifyListeners();
          return !pending(updated);
        }, { userAddress: address }).catch(error => {
          if (controller.signal.aborted) return;
          current.errors.set(id, error instanceof Error ? error.message : 'Could not follow voice preparation');
          notifyListeners();
        }).finally(() => { if (current.controllers.get(id) === controller) current.controllers.delete(id); });
      }
    };
    current.unsubscribe = client.getQueryCache().subscribe(event => {
      if (event.type === 'updated' && event.query.queryKey[0] === 'voices' && event.query.queryKey[1] === owner) {
        if (event.action.type === 'success' && !event.action.manual) current.errors.clear();
        sync();
        notifyListeners();
      }
    });
    accounts.set(owner, current);
    sync();
  }
  observation.users++;
  observation.listeners.add(listener);
  listener(observation.errors.values().next().value ?? null);
  return () => {
    observation.listeners.delete(listener);
    if (--observation.users > 0) return;
    observation.unsubscribe();
    observation.controllers.forEach(controller => controller.abort());
    accounts.delete(owner);
  };
}

export function useVoices(address: string | null) {
  const client = useQueryClient();
  const canon = address ? identity(address) : null;
  const cached = canon ? readVoicesWithTimestamp(canon) : null;
  const [streamError, setStreamError] = useState<{ address: string; message: string } | null>(null);
  const query = useQuery({
    queryKey: canon ? key(canon) : ['voices', null],
    enabled: Boolean(canon),
    initialData: () => cached?.data,
    initialDataUpdatedAt: cached?.updatedAt ?? 0,
    queryFn: async ({ signal }): Promise<Voice[]> => {
      if (!canon) return [];
      const response = await api.fetch(`/api/voices?creator=${encodeURIComponent(canon)}`, { signal, userAddress: canon });
      const result = await response.json();
      if (!response.ok) throw new Error(result?.error || 'Could not load your voices');
      const voices: unknown = result.voices;
      if (!Array.isArray(voices) || !voices.every(voice => isVoice(voice, canon))) throw new Error('Invalid voice collection');
      writeVoices(voices, canon);
      return voices;
    },
    staleTime: 60_000,
  });

  useEffect(() => {
    if (!address) return;
    return observe(client, address, message => {
      setStreamError(prev => {
        const next = message ? { address, message } : null;
        if (prev === next || (prev && next && prev.address === next.address && prev.message === next.message)) return prev;
        return next;
      });
    });
  }, [client, address]);

  const remember = useCallback((voice: unknown): Voice => {
    if (!address || !isVoice(voice, address)) throw new Error('Invalid saved voice');
    client.setQueryData<Voice[]>(key(address), previous => {
      const next = [voice, ...(previous ?? []).filter(saved => saved.id !== voice.id)];
      writeVoices(next, address);
      return next;
    });
    return voice;
  }, [address, client]);

  const refresh = useCallback(async () => {
    setStreamError(null);
    await query.refetch();
  }, [query.refetch]);

  return {
    voices: query.data ?? [],
    loading: Boolean(address) && query.data === undefined && query.isPending,
    error: query.error?.message ?? (streamError?.address === address ? streamError.message : null),
    refresh,
    remember,
  };
}
