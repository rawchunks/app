import { useCallback, useEffect, useState } from 'react';
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { api, watch } from '../lib/api';
import { bus } from '../lib/bus';
import { openGate } from '../lib/gate';
import { store } from '../lib/store';
import type { Check, Scope } from '../lib/schema';
import { useOptions } from './use-options';
import { useSelectedUserAddress } from './use-address';

interface Stream {
  checkId: string;
  controller: AbortController;
}

const activeStreams = new WeakMap<QueryClient, Map<string, Stream>>();
const allControllers = new Set<AbortController>();
let busBound = false;

function ensureBusCleanup(): void {
  if (busBound || typeof window === 'undefined') return;
  busBound = true;
  const abortAll = () => {
    for (const controller of allControllers) {
      controller.abort();
    }
    allControllers.clear();
  };
  bus.onRemoteLogout(abortAll);
  bus.onRemoteAccountSwitch(abortAll);
}

function identity(address: string): string {
  return /^0x[0-9a-f]{40}$/i.test(address) ? address.toLowerCase() : address;
}

export function checkKey(songId: string, address: string) {
  return ['check', songId, identity(address)] as const;
}

export function isCheckActive(check: Check | null | undefined): boolean {
  return Boolean(check && (check.status === 'pending' || check.status === 'processing'));
}

export function checkBadgeVariant(
  check: Check | null | undefined,
): 'primary' | 'warning' | 'danger' | 'accent' | 'muted' {
  if (!check) return 'muted';
  if (check.status === 'pending' || check.status === 'processing') return 'accent';
  if (check.status === 'error') return 'danger';
  if (check.risk === 'clear') return 'primary';
  if (check.risk === 'caution') return 'warning';
  if (check.risk === 'match') return 'danger';
  return 'muted';
}

export function checkStatusLabel(check: Check | null | undefined): string {
  if (!check) return 'NOT CHECKED';
  if (check.status === 'pending' || check.status === 'processing') return 'CHECKING…';
  if (check.status === 'error') return 'ERROR';
  if (check.risk === 'clear') return 'CLEAR';
  if (check.risk === 'caution') {
    return check.score != null ? `CAUTION · ${Math.round(check.score)}%` : 'CAUTION · COVER';
  }
  if (check.risk === 'match') {
    return check.score != null ? `MATCH · ${Math.round(check.score)}%` : 'MATCH';
  }
  return 'READY';
}

function isCheckRecord(value: unknown): value is Check {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Partial<Check>;
  return (
    typeof candidate.id === 'string' &&
    typeof candidate.song_id === 'string' &&
    typeof candidate.status === 'string' &&
    Array.isArray(candidate.matches)
  );
}

function notifyPaymentStatus(status: 'settled' | 'aborted'): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent('rawchunks:session-payment', { detail: { status } }));
}

function notifyCheckCompletion(check: Check): void {
  if (check.status === 'error') {
    toast.error(check.error || 'Originality check failed');
    return;
  }
  if (check.status !== 'ready') return;
  if (check.risk === 'clear') {
    toast.success('Originality check clear');
  } else if (check.risk === 'caution') {
    toast.warning(
      check.score != null
        ? `Potential overlap detected (${Math.round(check.score)}%)`
        : 'Melodic cover overlap detected',
    );
  } else if (check.risk === 'match') {
    toast.error(
      check.score != null
        ? `High similarity match (${Math.round(check.score)}%)`
        : 'Commercial match detected',
    );
  }
}

interface CheckState {
  check: Check | null;
  previous: Check | null;
}

function updateStoredCheck(client: QueryClient, songId: string, owner: string, nextCheck: Check): void {
  client.setQueryData<CheckState>(checkKey(songId, owner), (prev) => {
    const prevCheck = prev?.check ?? null;
    const prevReady =
      prevCheck && prevCheck.status === 'ready' && prevCheck.audio_hash !== nextCheck.audio_hash
        ? prevCheck
        : prev?.previous ?? null;
    return {
      check: nextCheck,
      previous: prevReady && prevReady.audio_hash !== nextCheck.audio_hash ? prevReady : null,
    };
  });
}

function followCheck(
  client: QueryClient,
  owner: string,
  songId: string,
  check: Check,
  notifyToast: boolean,
): void {
  ensureBusCleanup();
  let map = activeStreams.get(client);
  if (!map) {
    map = new Map();
    activeStreams.set(client, map);
  }
  const streamKey = `${owner}:${songId}`;
  const existing = map.get(streamKey);
  if (existing && existing.checkId === check.id && !existing.controller.signal.aborted) {
    return;
  }
  if (existing) {
    existing.controller.abort();
    allControllers.delete(existing.controller);
    map.delete(streamKey);
  }

  const controller = new AbortController();
  map.set(streamKey, { checkId: check.id, controller });
  allControllers.add(controller);

  void watch(
    `/api/checks/events/${encodeURIComponent(check.id)}`,
    controller.signal,
    (payload) => {
      if (controller.signal.aborted) return true;
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
      const event = payload as {
        type?: 'status' | 'complete' | 'error';
        check?: unknown;
        error?: string;
      };
      const nextCheck = isCheckRecord(event.check) ? event.check : null;
      if (nextCheck && nextCheck.id === check.id) {
        updateStoredCheck(client, songId, owner, nextCheck);
        if (event.type === 'complete' || nextCheck.status === 'ready') {
          notifyPaymentStatus('settled');
          if (notifyToast) notifyCheckCompletion(nextCheck);
          return true;
        }
        if (event.type === 'error' || nextCheck.status === 'error') {
          notifyPaymentStatus('aborted');
          if (notifyToast) {
            toast.error(event.error || nextCheck.error || 'Similarity check failed');
          }
          return true;
        }
        return false;
      }
      if (event.type === 'error') {
        notifyPaymentStatus('aborted');
        if (notifyToast) {
          toast.error(event.error || 'Similarity check failed');
        }
        return true;
      }
      return false;
    },
    { userAddress: owner },
  )
    .catch(async (err) => {
      if (controller.signal.aborted) return;
      try {
        const res = await api.fetch(`/api/checks/${encodeURIComponent(songId)}`, {
          userAddress: owner,
        });
        if (res.ok) {
          const data = (await res.json()) as { check?: unknown; previous?: unknown };
          const latest = isCheckRecord(data?.check) ? data.check : null;
          const prevReady = isCheckRecord(data?.previous) ? data.previous : null;
          if (latest) {
            client.setQueryData<CheckState>(checkKey(songId, owner), { check: latest, previous: prevReady });
            if (latest.status === 'ready') {
              notifyPaymentStatus('settled');
              if (notifyToast) notifyCheckCompletion(latest);
              return;
            }
            if (latest.status === 'error') {
              notifyPaymentStatus('aborted');
              if (notifyToast) toast.error(latest.error || 'Similarity check failed');
              return;
            }
          }
        }
      } catch {
        // Fall through to stream disconnect toast below
      }
      if (notifyToast) {
        toast.error(err instanceof Error ? err.message : 'Lost connection to similarity check');
      }
    })
    .finally(() => {
      allControllers.delete(controller);
      const currentMap = activeStreams.get(client);
      if (currentMap?.get(streamKey)?.controller === controller) {
        currentMap.delete(streamKey);
      }
    });
}