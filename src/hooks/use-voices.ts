import { useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { IdentityContext } from '@/contexts/identity';
import { emitPayment } from '@/lib/bus';
import { isVoice, readVoicesWithTimestamp, writeVoices } from '@/lib/storage/catalog';
import type { Voice, VoiceDelivery } from '@/lib/schema';
import { api } from '@/lib/api/client';
import { watch } from '@/lib/api/stream';
import { sanitizeError } from '@/lib/api/voices';

function isEvmAddress(address: string): boolean {
  if (address.length !== 42) return false;
  if (address[0] !== '0' || (address[1] !== 'x' && address[1] !== 'X')) return false;
  for (let i = 2; i < 42; i++) {
    const c = address.charCodeAt(i);
    const hex = (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
    if (!hex) return false;
  }
  return true;
}

function identity(address: string): string {
  return isEvmAddress(address) ? address.toLowerCase() : address;
}

function key(address: string) { return ['voices', identity(address)] as const; }

export interface VoiceProgress {
  active: boolean;
  epoch: number;
  totalEpochs: number;
  pct: number;
  badge: string;
  tone: 'primary' | 'accent' | 'warning' | 'danger' | 'muted';
  detail?: string;
}

export function voiceReady(voice: Voice, mode: VoiceDelivery = 'instant'): boolean {
  if (mode === 'instant') {
    return Boolean(voice.instant_ready && (voice.sample_url || voice.clean_sample_url));
  }
  const output = voice.availability.hsvc;
  return Boolean(
    voice.trained_ready &&
      output.status === 'ready' &&
      output.adapter?.status === 'ready' &&
      output.adapter.model === 'hsvc-48k',
  );
}

function isRefiningVoice(voice: Voice): boolean {
  return (
    voice.availability.hsvc.status === 'training' ||
    voice.availability.hsvc.status === 'queued' ||
    voice.status === 'training' ||
    voice.status === 'queued'
  );
}

function stageKey(voice: Voice): string {
  return (voice.availability.hsvc.stage ?? '').trim().toLowerCase();
}

export function voiceStatus(voice: Voice): string {
  if (voiceReady(voice, 'trained')) return 'HD';
  if (isRefiningVoice(voice)) {
    const stage = stageKey(voice);
    if (stage === 'indexing' || stage === 'uploading') return 'Finalizing';
    if (
      stage === 'training' ||
      (stage === '' && (voice.availability.hsvc.status === 'training' || voice.status === 'training'))
    ) {
      return 'Refining';
    }
    return 'Preparing';
  }
  if (voice.status === 'extracting') return 'Isolating';
  if (voiceReady(voice, 'instant')) return 'Ready';
  if (voice.status === 'error' || voice.availability.hsvc.status === 'error') return 'Error';
  if (voice.status === 'saved') return 'Saved';
  return 'Preparing';
}

export function voiceAvailability(voice: Voice, mode: VoiceDelivery): string {
  if (mode === 'instant') {
    if (voiceReady(voice, 'instant')) return 'Ready';
    if (voice.status === 'error') return 'Error';
    return voice.status === 'extracting' ? 'Isolating' : 'Not ready';
  }
  const output = voice.availability.hsvc;
  if (voiceReady(voice, 'trained')) return 'Ready';
  if (output.status === 'error') return 'Error';
  if (output.status === 'queued') return 'Preparing';
  if (output.status === 'training') {
    const stage = stageKey(voice);
    if (stage === 'indexing' || stage === 'uploading') return 'Finalizing';
    if (stage === 'queued' || stage === 'downloading' || stage === 'loading' || stage === 'denoising' || stage === 'preparing') {
      return 'Preparing';
    }
    return 'Refining';
  }
  return output.status === 'unavailable' ? 'Not ready' : 'Preparing';
}

export function voiceProgress(voice: Voice): VoiceProgress {
  const hsvc = voice.availability.hsvc;
  const epoch = hsvc.progress_epoch ?? hsvc.adapter?.progress_epoch ?? hsvc.step ?? 0;
  const totalEpochs = hsvc.total_epochs ?? hsvc.adapter?.total_epochs ?? hsvc.total_steps ?? 0;

  if (voiceReady(voice, 'trained')) {
    return { active: false, epoch: totalEpochs, totalEpochs, pct: 100, badge: 'HD', tone: 'primary' };
  }
  if (isRefiningVoice(voice)) {
    const stage = stageKey(voice);
    const hasProgress = typeof hsvc.progress === 'number' && Number.isFinite(hsvc.progress) && hsvc.progress > 0;
    const rawPct = hasProgress
      ? Math.round(hsvc.progress!)
      : totalEpochs > 0 && epoch > 0
        ? Math.round((epoch / totalEpochs) * 100)
        : 0;

    if (stage === 'indexing' || stage === 'uploading') {
      return {
        active: true,
        epoch,
        totalEpochs,
        pct: Math.max(92, Math.min(99, rawPct || 95)),
        badge: 'FINALIZING',
        tone: 'warning',
        detail: 'Finalizing HD…',
      };
    }

    if (
      stage === 'queued' ||
      stage === 'downloading' ||
      stage === 'loading' ||
      stage === 'denoising' ||
      stage === 'preparing' ||
      (stage === '' && (hsvc.status === 'queued' || voice.status === 'queued'))
    ) {
      return {
        active: true,
        epoch: 0,
        totalEpochs,
        pct: rawPct > 0 ? Math.max(6, Math.min(24, rawPct)) : 8,
        badge: 'PREPARING',
        tone: 'warning',
        detail: stage === 'denoising' ? 'Cleaning audio…' : 'Preparing clips…',
      };
    }

    const pct = rawPct > 0 ? Math.max(4, Math.min(99, rawPct)) : 12;
    const badge = rawPct > 0 ? `REFINING ${pct}%` : 'REFINING';
    return {
      active: true,
      epoch,
      totalEpochs,
      pct,
      badge,
      tone: 'warning',
      detail: 'Shaping tone…',
    };
  }
  if (voice.status === 'extracting') {
    return {
      active: true,
      epoch: 0,
      totalEpochs: 0,
      pct: 15,
      badge: 'ISOLATING',
      tone: 'accent',
      detail: 'Isolating vocals…',
    };
  }
  // Keep standard ready voices usable and badge-free even if an optional HD refinement attempt failed.
  if (voiceReady(voice, 'instant')) {
    return { active: false, epoch: 0, totalEpochs: 0, pct: 0, badge: '', tone: 'muted' };
  }
  if (voice.status === 'error' || hsvc.status === 'error') {
    return { active: false, epoch: 0, totalEpochs: 0, pct: 0, badge: 'ERROR', tone: 'danger' };
  }
  return { active: false, epoch: 0, totalEpochs: 0, pct: 0, badge: 'PREPARING', tone: 'muted' };
}

function pending(voice: Voice): boolean {
  return (
    ['extracting', 'queued', 'training'].includes(voice.status) ||
    ['queued', 'training'].includes(voice.availability.hsvc.status)
  );
}

export function voiceUpdate(result: unknown, address: string, id: string): Voice | null {
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('Invalid voice update');
  const event = result as Record<string, unknown>;
  if (Object.keys(event).length === 0) return null;
  if (!isVoice(event.voice, address) || event.voice.id !== id) {
    throw new Error(
      typeof event.error === 'string'
        ? sanitizeError(event.error, 'Invalid voice update')
        : 'Invalid voice update',
    );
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
          const finishedRefinement = Boolean(prevVoice && isRefiningVoice(prevVoice) && !isRefiningVoice(updated));
          client.setQueryData<Voice[]>(key(address), previous => {
            const next = [updated, ...(previous ?? []).filter(voice => voice.id !== id)];
            writeVoices(next, address);
            return next;
          });
          if (finishedExtraction) {
            emitPayment({ status: updated.status === 'error' ? 'aborted' : 'settled' });
          }
          if (finishedRefinement) {
            const failed = !voiceReady(updated, 'trained');
            emitPayment({ status: failed ? 'aborted' : 'settled' });
            if (failed) {
              const reason = updated.availability.hsvc.error
                ? sanitizeError(updated.availability.hsvc.error, '')
                : '';
              if (reason) {
                const lower = reason.toLowerCase();
                const mentionsRefund = lower.includes('refund') || lower.includes('cancel');
                toast.error(
                  mentionsRefund
                    ? `${updated.name}: ${reason}`
                    : `${updated.name}: ${reason} Credits refunded.`,
                );
              } else {
                toast.error(`${updated.name} could not be refined. Credits refunded.`);
              }
            } else {
              toast.success(`${updated.name} is now HD`);
            }
          }
          notifyListeners();
          return !pending(updated);
        }, { userAddress: address }).catch(error => {
          if (controller.signal.aborted) return;
          current.errors.set(id, sanitizeError(error, 'Could not follow voice preparation'));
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
  const auth = useContext(IdentityContext);
  const client = useQueryClient();
  const canon = address ? identity(address) : null;
  const cached = useMemo(() => (canon ? readVoicesWithTimestamp(canon) : null), [canon]);
  const waitForReconnect = Boolean(
    auth?.isReconnecting && canon && !api.getSignedSessionToken(canon),
  );
  const [streamError, setStreamError] = useState<{ address: string; message: string } | null>(null);
  const query = useQuery({
    queryKey: canon ? key(canon) : ['voices', null],
    enabled: Boolean(canon) && !waitForReconnect,
    initialData: () => cached?.data,
    initialDataUpdatedAt: cached?.updatedAt ?? 0,
    queryFn: async ({ signal }): Promise<Voice[]> => {
      if (!canon) return [];
      const response = await api.fetch(`/api/voices?creator=${encodeURIComponent(canon)}`, { signal, userAddress: canon });
      const result = await response.json();
      if (!response.ok) throw new Error(sanitizeError(result?.error, 'Could not load your voices'));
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

  const remove = useCallback((id: string): void => {
    if (!address || !id) return;
    client.setQueryData<Voice[]>(key(address), previous => {
      const next = (previous ?? []).filter(saved => saved.id !== id);
      writeVoices(next, address);
      return next;
    });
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
    remove,
  };
}
