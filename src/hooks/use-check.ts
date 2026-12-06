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