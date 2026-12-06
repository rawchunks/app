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

export const Report: React.FC<Props> = ({
  isOpen,
  onClose,
  song,
  audioUrl,
  duration,
  dirty = false,
  busy = false,
  onRun,
  onSeek,
  onEditSection,
}) => {
  const {
    check,
    previous,
    isLoading,
    isChecking,
    isEnabled,
    scopes,
    thresholds,
    defaultScope,
    run,
  } = useCheck(song?.id, isOpen, song?.creator);

  const [selectedScope, setSelectedScope] = useState<Scope>('audio');
  const [page, setPage] = useState(0);
  const [selectedMatchIdx, setSelectedMatchIdx] = useState(0);
  const [localRatio, setLocalRatio] = useState(0);
  const [isPlayingYours, setIsPlayingYours] = useState(false);
  const [playingPreviewUrl, setPlayingPreviewUrl] = useState<string | null>(null);
  const [runningLocal, setRunningLocal] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);

  const mountedRef = useRef(true);
  const seekSeqRef = useRef(0);
  const sectionBoundRef = useRef<{ start: number; end: number } | null>(null);
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);

  const stopPreview = useCallback(() => {
    const audio = previewAudioRef.current;
    if (audio) {
      audio.pause();
      audio.currentTime = 0;
    }
    setPlayingPreviewUrl(null);
  }, []);

  const stopYours = useCallback(() => {
    sectionBoundRef.current = null;
    if (!onSeek && song && store.getState().activeSong?.id === song.id && store.getState().isPlaying) {
      void store.setPlaying(false);
    }
    setIsPlayingYours(false);
  }, [onSeek, song]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      seekSeqRef.current += 1;
      if (previewAudioRef.current) {
        previewAudioRef.current.pause();
        previewAudioRef.current.src = '';
        previewAudioRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!isOpen) {
      stopPreview();
      sectionBoundRef.current = null;
      setIsPlayingYours(false);
    }
  }, [isOpen, stopPreview]);

  useEffect(() => {
    if (defaultScope?.id) {
      setSelectedScope(defaultScope.id);
    }
  }, [defaultScope?.id]);

  useEffect(() => {
    setPage(0);
    setSelectedMatchIdx(0);
    stopPreview();
  }, [song?.id, check?.id, isOpen, stopPreview]);

  const isActive = isChecking || busy || runningLocal;

  useEffect(() => {
    if (!isOpen || !isActive) {
      setElapsedSec(0);
      return;
    }
    const createdMs = check?.created_at ? Date.parse(check.created_at) : Date.now();
    const tick = () => {
      const base = Number.isFinite(createdMs) ? createdMs : Date.now();
      setElapsedSec(Math.max(0, Math.floor((Date.now() - base) / 1000)));
    };
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [isOpen, isActive, check?.created_at]);

  const effectiveAudioUrl = check?.audio_url || audioUrl || song?.url || '';

  const effectiveDuration = useMemo(() => {
    if (typeof duration === 'number' && duration > 0) return duration;
    if (onSeek) {
      const dawDur = useDawStore.getState().duration;
      if (dawDur > 0) return dawDur;
    } else if (song) {
      const s = store.getState();
      if (s.activeSong?.id === song.id && s.duration > 0) return s.duration;
    }
    if (song?.duration && song.duration > 0) return song.duration;
    const maxEnd = (check?.matches ?? []).reduce((acc, m) => Math.max(acc, m.end), 0);
    return maxEnd > 0 ? Math.ceil(maxEnd) : 60;
  }, [duration, onSeek, song, check?.matches]);

  // Sync playhead & enforce section stop bound when playing flagged segment
  useEffect(() => {
    if (!isOpen || !song) return;
    if (onSeek) {
      const syncDaw = () => {
        const s = useDawStore.getState();
        const dur = duration && duration > 0 ? duration : s.duration > 0 ? s.duration : song.duration || 60;
        setLocalRatio(dur > 0 ? Math.max(0, Math.min(1, s.playhead / dur)) : 0);
        setIsPlayingYours(Boolean(s.isPlaying));
      };
      syncDaw();
      return useDawStore.subscribe(syncDaw);
    }
    const syncStore = () => {
      const s = store.getState();
      if (s.activeSong?.id === song.id) {
        const dur = s.duration > 0 ? s.duration : song.duration || 60;
        setLocalRatio(dur > 0 ? Math.max(0, Math.min(1, s.playhead / dur)) : 0);
        const bound = sectionBoundRef.current;
        if (bound && s.isPlaying && s.playhead >= bound.end) {
          sectionBoundRef.current = null;
          void store.setPlaying(false);
          setIsPlayingYours(false);
          return;
        }
        setIsPlayingYours(Boolean(s.isPlaying));
      } else {
        setIsPlayingYours(false);
      }
    };
    syncStore();
    return store.subscribe(syncStore);
  }, [isOpen, song, onSeek, duration]);

  const isDangerMatch = useCallback(
    (match: Match): boolean => {
      if (match.kind === 'audio') return true;
      if (thresholds && match.score !== null && match.score >= thresholds.match) return true;
      return false;
    },
    [thresholds],
  );

  const matches = useMemo<Match[]>(
    () => (check?.status === 'ready' && Array.isArray(check.matches) ? check.matches : []),
    [check],
  );

  const activeMatch = matches[selectedMatchIdx] ?? matches[0] ?? null;

  const overlays = useMemo<Overlay[]>(() => {
    const list: Overlay[] = [];
    matches.forEach((match, matchIndex) => {
      const danger = isDangerMatch(match);
      matchSegments(match).forEach((segment, segIdx) => {
        list.push({
          key: `${matchIndex}:${segIdx}:${segment.start}:${segment.end}`,
          matchIndex,
          match,
          segment,
          danger,
        });
      });
    });
    return list;
  }, [matches, isDangerMatch]);

  const totalPages = Math.max(1, Math.ceil(matches.length / PAGE_SIZE));
  const clampedPage = Math.min(page, totalPages - 1);
  const visibleMatches = useMemo(
    () => matches.slice(clampedPage * PAGE_SIZE, (clampedPage + 1) * PAGE_SIZE),
    [matches, clampedPage],
  );

  const activeScopeOption = useMemo(
    () => scopes.find((s) => s.id === selectedScope) ?? defaultScope,
    [scopes, selectedScope, defaultScope],
  );

  const playYourRange = useCallback(
    (start: number, end: number, matchIndex?: number) => {
      if (!song) return;
      stopPreview();
      const safeStart = Math.max(0, Math.min(effectiveDuration, start));
      const safeEnd = Math.max(safeStart + 0.5, Math.min(effectiveDuration, end));
      if (typeof matchIndex === 'number') {
        setSelectedMatchIdx(matchIndex);
        const targetPage = Math.floor(matchIndex / PAGE_SIZE);
        if (targetPage !== clampedPage) setPage(targetPage);
      }
      setLocalRatio(effectiveDuration > 0 ? safeStart / effectiveDuration : 0);

      if (onSeek) {
        onSeek(safeStart, safeEnd);
        return;
      }

      const s = store.getState();
      if (isPlayingYours && sectionBoundRef.current && Math.abs(sectionBoundRef.current.start - safeStart) < 0.25) {
        stopYours();
        return;
      }

      sectionBoundRef.current = { start: safeStart, end: safeEnd };
      const seq = ++seekSeqRef.current;
      if (s.activeSong?.id !== song.id) {
        void store.playSong(song).then((ok) => {
          if (!mountedRef.current || seekSeqRef.current !== seq) return;
          if (ok && store.getState().activeSong?.id === song.id) {
            store.setPlayhead(safeStart);
            setIsPlayingYours(true);
          }
        });
      } else if (!s.isPlaying) {
        void store.setPlaying(true).then((ok) => {
          if (!mountedRef.current || seekSeqRef.current !== seq) return;
          if (ok && store.getState().activeSong?.id === song.id) {
            store.setPlayhead(safeStart);
            setIsPlayingYours(true);
          }
        });
      } else {
        store.setPlayhead(safeStart);
        setIsPlayingYours(true);
      }
    },
    [song, stopPreview, effectiveDuration, clampedPage, onSeek, isPlayingYours, stopYours],
  );

  const toggleMatchPreview = useCallback(
    (previewUrl: string) => {
      if (!previewUrl) return;
      if (playingPreviewUrl === previewUrl) {
        stopPreview();
        return;
      }
      stopYours();
      let audio = previewAudioRef.current;
      if (!audio) {
        audio = new Audio();
        audio.preload = 'auto';
        audio.onended = () => {
          if (mountedRef.current) setPlayingPreviewUrl(null);
        };
        audio.onerror = () => {
          if (mountedRef.current) setPlayingPreviewUrl(null);
        };
        previewAudioRef.current = audio;
      }
      audio.pause();
      audio.src = previewUrl;
      audio.currentTime = 0;
      setPlayingPreviewUrl(previewUrl);
      void audio.play().catch(() => {
        if (mountedRef.current) setPlayingPreviewUrl(null);
      });
    },
    [playingPreviewUrl, stopPreview, stopYours],
  );

  const handleWaveformSeek = useCallback(
    (ratio: number) => {
      const clamped = Math.max(0, Math.min(1, ratio));
      const sec = Number((clamped * effectiveDuration).toFixed(2));
      const hit = overlays.find((o) => sec >= o.segment.start && sec <= o.segment.end);
      if (hit) {
        playYourRange(hit.segment.start, hit.segment.end, hit.matchIndex);
      } else {
        playYourRange(sec, Math.min(effectiveDuration, sec + 10));
      }
    },
    [effectiveDuration, overlays, playYourRange],
  );

  const handleRun = useCallback(async () => {
    if (!song || isChecking || busy || runningLocal || !isEnabled) return;
    stopPreview();
    setRunningLocal(true);
    try {
      if (onRun) {
        await onRun(selectedScope);
      } else {
        await run({ songId: song.id, scope: selectedScope });
      }
    } finally {
      if (mountedRef.current) setRunningLocal(false);
    }
  }, [song, isChecking, busy, runningLocal, isEnabled, stopPreview, onRun, run, selectedScope]);
};