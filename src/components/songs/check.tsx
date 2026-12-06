import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeftRight,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Loader2,
  Play,
  ShieldAlert,
  ShieldCheck,
  Sliders,
  Square,
  TrendingDown,
  TrendingUp,
} from 'lucide-react';
import { Modal } from '../modal';
import { Badge } from '../badge';
import { Button } from '../button';
import { Waveform } from '../waveform';
import { formatDuration } from './card';
import { store } from '../../lib/store';
import { useDawStore } from '../../lib/daw/store';
import type { Check, Match, Scope, Segment, Song } from '../../lib/schema';
import { useCheck } from '../../hooks/use-check';

const PAGE_SIZE = 2;

export interface Props {
  isOpen: boolean;
  onClose: () => void;
  song: Song | null;
  audioUrl?: string;
  duration?: number;
  dirty?: boolean;
  busy?: boolean;
  onRun?: (scope: Scope) => Promise<Check | null>;
  onSeek?: (start: number, end: number) => void;
  onEditSection?: (song: Song, range: { start: number; end: number }) => void;
}

interface Overlay {
  key: string;
  matchIndex: number;
  match: Match;
  segment: Segment;
  danger: boolean;
}

interface Verdict {
  level: 'low' | 'moderate' | 'high' | 'critical';
  label: string;
  summary: string;
}

function matchSegments(match: Match): Segment[] {
  if (Array.isArray(match.segments) && match.segments.length > 0) {
    return match.segments;
  }
  return [{ start: match.start, end: match.end, sourceStart: match.sourceStart, sourceEnd: match.sourceEnd }];
}

function matchKey(match: Match, index: number): string {
  return `${match.isrc || match.title}:${match.start}:${match.end}:${index}`;
}

function kindText(kind: Match['kind']): string {
  if (kind === 'audio') return 'EXACT AUDIO';
  if (kind === 'derivative') return 'PITCH · TEMPO';
  return 'MELODY';
}

function primaryLink(match: Match): string | null {
  return (
    match.links?.spotify ||
    match.links?.apple ||
    match.links?.deezer ||
    match.links?.youtube ||
    null
  );
}

function releaseYear(released?: string | null): string | null {
  if (!released) return null;
  const year = released.slice(0, 4);
  return /^\d{4}$/.test(year) ? year : null;
}

function formatRange(start: number, end: number): string {
  return `${formatDuration(start)}–${formatDuration(Math.max(start, end))}`;
}

function computeVerdict(
  check: Check,
  matches: Match[],
  thresholds: { caution: number; match: number } | null,
): Verdict {
  if (matches.length === 0) {
    return {
      level: 'low',
      label: 'LOW CLAIM RISK',
      summary: 'No matching commercial recordings or cover melodies detected.',
    };
  }
  const top = matches[0];
  const score = top.score ?? check.score;
  const span = Math.max(1, Math.round(top.end - top.start));
  const owner = top.owner || top.label || null;
  const ownerNote = owner ? ` · ${owner}` : '';
  const highThreshold = thresholds?.match ?? 80;
  const cautionThreshold = thresholds?.caution ?? 50;

  if (top.kind === 'audio' || (score !== null && score >= highThreshold)) {
    return {
      level: 'critical',
      label: 'VERY HIGH CLAIM RISK',
      summary: `Direct commercial match (${score != null ? `${Math.round(score)}%` : 'exact'} across ${span}s${ownerNote}). Likely to be claimed or blocked on streaming platforms — rework ${formatRange(top.start, top.end)}.`,
    };
  }
  if (top.kind === 'derivative' || (score !== null && score >= cautionThreshold)) {
    return {
      level: 'high',
      label: 'HIGH CLAIM RISK',
      summary: `Strong ${top.kind === 'derivative' ? 'pitch/tempo' : 'melodic'} overlap (${score != null ? `${Math.round(score)}%` : 'cover'} across ${span}s${ownerNote}). Rework ${formatRange(top.start, top.end)} and re-scan.`,
    };
  }
  return {
    level: 'moderate',
    label: 'LOW–MODERATE RISK',
    summary: `Partial melodic similarity (${score != null ? `${Math.round(score)}%` : 'cover'} across ${span}s${ownerNote}). Low risk of automated master takedown; editing ${formatRange(top.start, top.end)} removes the overlap.`,
  };
}