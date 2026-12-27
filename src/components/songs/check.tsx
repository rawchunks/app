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
import { Modal } from '@/components/ui/modal';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Preview } from '@/components/wave/preview';
import { duration as formatDuration } from '../../lib/format';
import { store } from '../../lib/store';
import type { Check, Match, Scope, Segment, Song } from '../../lib/schema';
import { useCheck } from '../../hooks/use-check';

const PAGE_SIZE = 2;

export interface Transport {
  getState: () => { duration: number; playhead: number; isPlaying: boolean };
  subscribe: (listener: () => void) => () => void;
}

export interface Props {
  isOpen: boolean;
  onClose: () => void;
  song?: Song | null;
  sampleReport?: {
    title: string;
    audioUrl: string;
    duration: number;
    check: Check;
  } | null;
  audioUrl?: string;
  duration?: number;
  dirty?: boolean;
  busy?: boolean;
  transport?: Transport;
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
      label: 'NO CATALOG MATCH FOUND',
      summary: 'No matching reference recordings or melodies were detected in this scan.',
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
      label: 'HIGH AUDIO OVERLAP',
      summary: `Close reference match (${score != null ? `${Math.round(score)}%` : 'exact'} across ${span}s${ownerNote}). Rework ${formatRange(top.start, top.end)} and re-scan before release.`,
    };
  }
  if (top.kind === 'derivative' || (score !== null && score >= cautionThreshold)) {
    return {
      level: 'high',
      label: 'STRONG SIMILARITY MATCH',
      summary: `Significant ${top.kind === 'derivative' ? 'pitch/tempo' : 'melodic'} overlap (${score != null ? `${Math.round(score)}%` : 'cover'} across ${span}s${ownerNote}). Review ${formatRange(top.start, top.end)} and re-scan after editing.`,
    };
  }
  return {
    level: 'moderate',
    label: 'PARTIAL SIMILARITY MATCH',
    summary: `Partial melodic similarity (${score != null ? `${Math.round(score)}%` : 'cover'} across ${span}s${ownerNote}). Review ${formatRange(top.start, top.end)} to decide whether to rework.`,
  };
}

export const Report: React.FC<Props> = ({
  isOpen,
  onClose,
  song = null,
  sampleReport = null,
  audioUrl,
  duration,
  dirty = false,
  busy = false,
  transport,
  onRun,
  onSeek,
  onEditSection,
}) => {
  const isSampleMode = Boolean(sampleReport);
  const queryCheck = useCheck(
    isSampleMode ? null : song?.id,
    isOpen && !isSampleMode,
    isSampleMode ? null : song?.creator,
  );
  const check = sampleReport ? sampleReport.check : queryCheck.check;
  const previous = isSampleMode ? null : queryCheck.previous;
  const isLoading = isSampleMode ? false : queryCheck.isLoading;
  const isChecking = isSampleMode ? false : queryCheck.isChecking;
  const { isEnabled, scopes, thresholds, defaultScope, run } = queryCheck;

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
  const yoursAudioRef = useRef<HTMLAudioElement | null>(null);
  const yoursAudioSrcRef = useRef<string>('');

  const stopPreview = useCallback(() => {
    const audio = previewAudioRef.current;
    if (audio) {
      audio.pause();
      audio.currentTime = 0;
    }
    setPlayingPreviewUrl(null);
  }, []);

  const stopYours = useCallback(() => {
    const hadSectionBound = sectionBoundRef.current !== null;
    sectionBoundRef.current = null;
    if (yoursAudioRef.current) {
      yoursAudioRef.current.pause();
    }
    if (
      hadSectionBound &&
      !isSampleMode &&
      !onSeek &&
      song &&
      store.getState().activeSong?.id === song.id &&
      store.getState().isPlaying
    ) {
      void store.setPlaying(false);
    }
    setIsPlayingYours(false);
  }, [isSampleMode, onSeek, song]);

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
      if (yoursAudioRef.current) {
        yoursAudioRef.current.pause();
        yoursAudioRef.current.src = '';
        yoursAudioRef.current = null;
      }
      yoursAudioSrcRef.current = '';
    };
  }, []);

  useEffect(() => {
    if (!isOpen) {
      stopPreview();
      stopYours();
    }
  }, [isOpen, stopPreview, stopYours]);

  useEffect(() => {
    if (defaultScope?.id) {
      setSelectedScope(defaultScope.id);
    }
  }, [defaultScope?.id]);

  useEffect(() => {
    setPage(0);
    setSelectedMatchIdx(0);
    stopPreview();
    stopYours();
  }, [song?.id, sampleReport?.title, check?.id, isOpen, stopPreview, stopYours]);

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

  const effectiveTitle = sampleReport?.title || song?.title || '';
  const effectiveAudioUrl = sampleReport?.audioUrl || check?.audio_url || audioUrl || song?.url || '';

  const effectiveDuration = useMemo(() => {
    if (sampleReport && sampleReport.duration > 0) return sampleReport.duration;
    if (typeof duration === 'number' && duration > 0) return duration;
    if (onSeek && transport) {
      const dawDur = transport.getState().duration;
      if (dawDur > 0) return dawDur;
    } else if (song) {
      const s = store.getState();
      if (s.activeSong?.id === song.id && s.duration > 0) return s.duration;
    }
    if (song?.duration && song.duration > 0) return song.duration;
    const maxEnd = (check?.matches ?? []).reduce((acc, m) => Math.max(acc, m.end), 0);
    return maxEnd > 0 ? Math.ceil(maxEnd) : 60;
  }, [sampleReport, duration, onSeek, transport, song, check?.matches]);

  // Sync playhead & enforce section stop bound when playing flagged segment
  useEffect(() => {
    if (!isOpen || isSampleMode || !song) return;
    if (onSeek && transport) {
      const syncDaw = () => {
        const s = transport.getState();
        const dur = duration && duration > 0 ? duration : s.duration > 0 ? s.duration : song.duration || 60;
        setLocalRatio(dur > 0 ? Math.max(0, Math.min(1, s.playhead / dur)) : 0);
        setIsPlayingYours(Boolean(s.isPlaying));
      };
      syncDaw();
      return transport.subscribe(syncDaw);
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
  }, [isOpen, isSampleMode, song, onSeek, transport, duration]);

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
      if (!isSampleMode && !song) return;
      stopPreview();
      const safeStart = Math.max(0, Math.min(effectiveDuration, start));
      const safeEnd = Math.max(safeStart + 0.5, Math.min(effectiveDuration, end));
      if (typeof matchIndex === 'number') {
        setSelectedMatchIdx(matchIndex);
        const targetPage = Math.floor(matchIndex / PAGE_SIZE);
        if (targetPage !== clampedPage) setPage(targetPage);
      }
      setLocalRatio(effectiveDuration > 0 ? safeStart / effectiveDuration : 0);

      if (isSampleMode) {
        if (!effectiveAudioUrl) return;
        if (
          isPlayingYours &&
          sectionBoundRef.current &&
          Math.abs(sectionBoundRef.current.start - safeStart) < 0.25
        ) {
          stopYours();
          return;
        }
        sectionBoundRef.current = { start: safeStart, end: safeEnd };
        let audio = yoursAudioRef.current;
        if (!audio) {
          audio = new Audio();
          audio.preload = 'auto';
          yoursAudioRef.current = audio;
        }
        audio.ontimeupdate = () => {
          if (!mountedRef.current || !audio) return;
          const dur = effectiveDuration > 0 ? effectiveDuration : audio.duration || 1;
          setLocalRatio(Math.max(0, Math.min(1, audio.currentTime / dur)));
          const bound = sectionBoundRef.current;
          if (bound && audio.currentTime >= bound.end) {
            sectionBoundRef.current = null;
            audio.pause();
            setIsPlayingYours(false);
          }
        };
        audio.onended = () => {
          if (!mountedRef.current) return;
          sectionBoundRef.current = null;
          setIsPlayingYours(false);
        };
        audio.onerror = () => {
          if (!mountedRef.current) return;
          sectionBoundRef.current = null;
          setIsPlayingYours(false);
        };
        const begin = () => {
          if (!audio || !mountedRef.current) return;
          try {
            audio.currentTime = safeStart;
          } catch {
            // Seek ignored until metadata loads
          }
          setIsPlayingYours(true);
          void audio.play().catch(() => {
            if (mountedRef.current) setIsPlayingYours(false);
          });
        };
        if (yoursAudioSrcRef.current !== effectiveAudioUrl) {
          yoursAudioSrcRef.current = effectiveAudioUrl;
          audio.pause();
          audio.src = effectiveAudioUrl;
          audio.onloadedmetadata = begin;
          audio.load();
        } else {
          begin();
        }
        return;
      }

      if (onSeek) {
        onSeek(safeStart, safeEnd);
        return;
      }

      if (!song) return;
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
    [
      isSampleMode,
      song,
      stopPreview,
      effectiveDuration,
      effectiveAudioUrl,
      clampedPage,
      onSeek,
      isPlayingYours,
      stopYours,
    ],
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
    if (isSampleMode || !song || isChecking || busy || runningLocal || !isEnabled) return;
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
  }, [isSampleMode, song, isChecking, busy, runningLocal, isEnabled, stopPreview, onRun, run, selectedScope]);

  // Before -> After edit delta (compares current ready scan against prior ready scan of different audio_hash)
  const delta = useMemo(() => {
    if (!check || check.status !== 'ready' || !previous || previous.status !== 'ready') return null;
    if (previous.audio_hash === check.audio_hash) return null;
    const prevScore = previous.score ?? (previous.matches.length > 0 ? previous.matches[0].score : 0) ?? 0;
    const currScore = check.score ?? (matches.length > 0 ? matches[0].score : 0) ?? 0;
    const prevCount = previous.matches.length;
    const currCount = matches.length;
    if (prevCount === 0 && currCount === 0) return null;
    if (currCount === 0 && prevCount > 0) {
      return {
        improved: true,
        text: `Edit verified · Previous ${prevScore > 0 ? `${Math.round(prevScore)}%` : `${prevCount} match`} → Clear (0 matches)`,
      };
    }
    const diff = Math.round(currScore - prevScore);
    if (diff < 0) {
      return {
        improved: true,
        text: `Previous ${Math.round(prevScore)}% → Now ${Math.round(currScore)}% (${diff}%) · Similarity reduced`,
      };
    }
    return {
      improved: false,
      text: `Previous ${Math.round(prevScore)}% → Now ${Math.round(currScore)}% (${diff >= 0 ? `+${diff}%` : `${diff}%`}) · Flagged overlap still present`,
    };
  }, [check, previous, matches]);

  if (!song && !sampleReport) return null;

  const credits = activeScopeOption?.credits;
  const hasMatches = !isActive && check?.status === 'ready' && matches.length > 0;
  const verdict = !isActive && check?.status === 'ready' ? computeVerdict(check, matches, thresholds) : null;

  const activeSourceStart = activeMatch?.sourceStart ?? activeMatch?.segments[0]?.sourceStart;
  const activeSourceEnd = activeMatch?.sourceEnd ?? activeMatch?.segments[0]?.sourceEnd;
  const activeSourceHasRange = activeSourceStart !== undefined && activeSourceEnd !== undefined;
  const activePrimaryUrl = activeMatch ? primaryLink(activeMatch) : null;
  const activePreviewPlaying = Boolean(activeMatch?.preview && playingPreviewUrl === activeMatch.preview);

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="SIMILARITY"
      headerMeta={
        <span className="check-header-song" title={effectiveTitle}>
          {effectiveTitle}
        </span>
      }
      size={hasMatches ? 'lg' : 'sm'}
      className="check-modal"
    >
      <div className="check-content">
        {/* 1. Loading existing report */}
        {isLoading && !check && !isActive ? (
          <div className="check-state-box">
            <Loader2 size={13} className="song-spin" />
            <span>Loading report…</span>
          </div>
        ) : isActive ? (
          /* 2. Single calm scanning progress state (zero duplicate spinners) */
          <div className="check-state-box is-active">
            <Loader2 size={14} className="song-spin" />
            <span className="check-active-text">Checking against commercial catalog…</span>
            <span className="check-active-timer">{formatDuration(elapsedSec)}</span>
          </div>
        ) : check?.status === 'error' ? (
          /* 3. Error state */
          <>
            <div className="alert-error" role="alert">
              <ShieldAlert size={14} aria-hidden="true" />
              <span>{check.error || 'Similarity scan failed. No credits were charged.'}</span>
            </div>
            <div className="modal-footer-row check-actions-row">
              <Button variant="ghost" size="sm" onClick={onClose}>
                CLOSE
              </Button>
              <Button variant="primary" size="sm" className="btn-solid" disabled={!isEnabled} onClick={() => void handleRun()}>
                <ShieldCheck size={12} />
                <span>{credits != null ? `RETRY · ${credits} CR` : 'RETRY'}</span>
              </Button>
            </div>
          </>
        ) : !check ? (
          /* 4. Unchecked state — clean, compact, zero dead waveform */
          <>
            <div className="publish-desc">
              Compare audio and melody against commercial releases, ranked by similarity with timestamped playback.
            </div>
            <div className="publish-specs">
              <div className="publish-spec-row">
                <span className="publish-label">TRACK</span>
                <span className="publish-val">{effectiveTitle}</span>
              </div>
              {credits != null && (
                <div className="publish-spec-row">
                  <span className="publish-label">COST</span>
                  <span className="publish-val highlight-green">{credits} CR</span>
                </div>
              )}
            </div>
            {scopes.length > 1 && (
              <div className="check-scope-group" role="group" aria-label="Check scope">
                {scopes.map((scopeOpt) => (
                  <button
                    key={scopeOpt.id}
                    type="button"
                    className={`check-scope-btn ${selectedScope === scopeOpt.id ? 'active' : ''}`}
                    onClick={() => setSelectedScope(scopeOpt.id)}
                  >
                    {scopeOpt.label}
                  </button>
                ))}
              </div>
            )}
            <div className="modal-footer-row check-actions-row">
              <Button variant="ghost" size="sm" onClick={onClose}>
                CANCEL
              </Button>
              <Button variant="primary" size="sm" className="btn-solid" disabled={!isEnabled} onClick={() => void handleRun()}>
                <ShieldCheck size={12} />
                <span>{credits != null ? `CHECK SIMILARITY · ${credits} CR` : 'CHECK SIMILARITY'}</span>
              </Button>
            </div>
          </>
        ) : !hasMatches && verdict ? (
          /* 5. Clear state (0 matches) — concise verdict + edit delta + optional dirty mix re-scan */
          <>
            <div className="check-verdict is-low">
              <div className="check-verdict-head">
                <ShieldCheck size={14} />
                <span>{verdict.label}</span>
              </div>
              <p className="check-verdict-desc">{verdict.summary}</p>
            </div>

            {delta && (
              <div className={`check-delta ${delta.improved ? 'is-improved' : 'is-worse'}`}>
                {delta.improved ? <TrendingDown size={13} /> : <TrendingUp size={13} />}
                <span>{delta.text}</span>
              </div>
            )}

            <div className="modal-footer-row check-actions-row">
              <Button variant="ghost" size="sm" onClick={onClose}>
                CLOSE
              </Button>
              {!isSampleMode && dirty && (
                <Button variant="primary" size="sm" className="btn-solid" disabled={!isEnabled} onClick={() => void handleRun()}>
                  <ShieldCheck size={12} />
                  <span>{credits != null ? `CHECK EDITED MIX · ${credits} CR` : 'CHECK EDITED MIX'}</span>
                </Button>
              )}
            </div>
          </>
        ) : (
          /* 6. Matches Found — Claim Risk + Edit Delta + A/B Section Overlap + Ranked Clickable List */
          <>
            {verdict && (
              <div className={`check-verdict is-${verdict.level}`}>
                <div className="check-verdict-head">
                  <ShieldAlert size={14} />
                  <span>{verdict.label}</span>
                  <span className="check-verdict-count">
                    {matches.length} {matches.length === 1 ? 'SIMILAR TRACK' : 'SIMILAR TRACKS'}
                  </span>
                </div>
                <p className="check-verdict-desc">{verdict.summary}</p>
              </div>
            )}

            {delta && (
              <div className={`check-delta ${delta.improved ? 'is-improved' : 'is-worse'}`}>
                {delta.improved ? <TrendingDown size={13} /> : <TrendingUp size={13} />}
                <span>{delta.text}</span>
              </div>
            )}

            {/* Interactive Waveform + Side-by-Side A/B Section Overlap Deck */}
            <div className="timeline-waveform-stage check-wave-stage">
              <div className="check-wave-wrap">
                <Preview
                  audioUrl={effectiveAudioUrl}
                  songId={!isSampleMode ? song?.id : undefined}
                  timelineDuration={effectiveDuration}
                  height={42}
                  progress={localRatio}
                  onSeek={handleWaveformSeek}
                  className="timeline-base-waveform"
                />
                <div className="check-wave-overlays" aria-label="Flagged intervals">
                  {overlays.map((ov) => {
                    const leftPct =
                      effectiveDuration > 0
                        ? Math.max(0, Math.min(98.5, (ov.segment.start / effectiveDuration) * 100))
                        : 0;
                    const rawWidthPct =
                      effectiveDuration > 0
                        ? ((ov.segment.end - ov.segment.start) / effectiveDuration) * 100
                        : 2;
                    const widthPct = Math.max(1.8, Math.min(100 - leftPct, rawWidthPct));
                    const isSel = selectedMatchIdx === ov.matchIndex;
                    return (
                      <button
                        key={ov.key}
                        type="button"
                        style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                        className={`check-wave-seg ${ov.danger ? 'is-danger' : 'is-warning'} ${isSel ? 'is-selected' : ''}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          playYourRange(ov.segment.start, ov.segment.end, ov.matchIndex);
                        }}
                        title={`${ov.match.title} · ${formatRange(ov.segment.start, ov.segment.end)}`}
                        aria-label={`Play flagged section ${formatRange(ov.segment.start, ov.segment.end)}`}
                      />
                    );
                  })}
                </div>
              </div>

              <div className="check-wave-axis">
                <span>0:00</span>
                {isPlayingYours && localRatio > 0.002 && (
                  <span className="check-wave-playhead">{formatDuration(localRatio * effectiveDuration)}</span>
                )}
                <span>{formatDuration(effectiveDuration)}</span>
              </div>

              {activeMatch && (
                <div className="check-ab-bar">
                  <button
                    type="button"
                    className={`check-ab-btn ${isPlayingYours ? 'is-playing' : ''}`}
                    onClick={() => playYourRange(activeMatch.start, activeMatch.end, selectedMatchIdx)}
                  >
                    {isPlayingYours ? <Square size={10} /> : <Play size={10} />}
                    <span>YOURS · {formatRange(activeMatch.start, activeMatch.end)}</span>
                  </button>

                  <span className="check-ab-mid">
                    <ArrowLeftRight size={11} />
                    <span>
                      {activeMatch.score != null ? `${Math.round(activeMatch.score)}%` : 'COVER'} · {kindText(activeMatch.kind)}
                    </span>
                  </span>

                  {activeMatch.preview ? (
                    <button
                      type="button"
                      className={`check-ab-btn is-ref ${activePreviewPlaying ? 'is-playing' : ''}`}
                      onClick={() => toggleMatchPreview(activeMatch.preview!)}
                    >
                      {activePreviewPlaying ? <Square size={10} /> : <Play size={10} />}
                      <span>
                        MATCH{activeSourceHasRange ? ` · ${formatRange(activeSourceStart!, activeSourceEnd!)}` : ' PREVIEW'}
                      </span>
                    </button>
                  ) : activePrimaryUrl ? (
                    <a
                      href={activePrimaryUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="check-ab-btn is-ref"
                    >
                      <ExternalLink size={10} />
                      <span>
                        MATCH{activeSourceHasRange ? ` · ${formatRange(activeSourceStart!, activeSourceEnd!)}` : ''}
                      </span>
                    </a>
                  ) : (
                    <span className="check-ab-static">
                      MATCH{activeSourceHasRange ? ` · ${formatRange(activeSourceStart!, activeSourceEnd!)}` : ''}
                    </span>
                  )}
                </div>
              )}
            </div>

            {/* Similarity-Ranked Match List (Strictly Paginated, Zero Internal Scroll) */}
            <div className="check-matches">
              <div className="check-matches-head">
                <span className="check-matches-title">RANKED BY SIMILARITY</span>
                {totalPages > 1 && (
                  <div className="market-page-stepper">
                    <button
                      type="button"
                      className="market-stepper-btn"
                      disabled={clampedPage <= 0}
                      onClick={() => setPage((p) => Math.max(0, p - 1))}
                      aria-label="Previous matches page"
                    >
                      <ChevronLeft size={12} />
                    </button>
                    <span className="market-stepper-label">
                      {clampedPage + 1}/{totalPages}
                    </span>
                    <button
                      type="button"
                      className="market-stepper-btn"
                      disabled={clampedPage >= totalPages - 1}
                      onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
                      aria-label="Next matches page"
                    >
                      <ChevronRight size={12} />
                    </button>
                  </div>
                )}
              </div>

              <div className="check-matches-list">
                {visibleMatches.map((match, localIdx) => {
                  const absIdx = clampedPage * PAGE_SIZE + localIdx;
                  const danger = isDangerMatch(match);
                  const isSelected = selectedMatchIdx === absIdx;
                  const artistsText = match.artists.filter(Boolean).join(', ');
                  const primaryUrl = primaryLink(match);
                  const year = releaseYear(match.released);
                  const rightsLabel = match.owner || match.label || null;
                  const metaParts = [rightsLabel, year, match.isrc].filter(Boolean);
                  const srcStart = match.sourceStart ?? match.segments[0]?.sourceStart;
                  const srcEnd = match.sourceEnd ?? match.segments[0]?.sourceEnd;
                  const isPreviewPlaying = Boolean(match.preview && playingPreviewUrl === match.preview);

                  return (
                    <div
                      key={matchKey(match, absIdx)}
                      className={`check-match-row ${danger ? 'is-danger' : 'is-warning'} ${isSelected ? 'is-selected' : ''}`}
                      onClick={() => setSelectedMatchIdx(absIdx)}
                    >
                      <div className="check-match-top">
                        <span className="check-match-rank">#{absIdx + 1}</span>
                        {match.artwork && (
                          <img
                            src={match.artwork}
                            alt=""
                            className="check-match-art"
                            loading="lazy"
                          />
                        )}
                        <div className="check-match-info">
                          <div className="check-match-title-line">
                            {primaryUrl ? (
                              <a
                                href={primaryUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="check-match-link"
                                onClick={(e) => e.stopPropagation()}
                              >
                                <span className="check-match-title">{match.title}</span>
                                {artistsText && <span className="check-match-artists"> — {artistsText}</span>}
                                <ExternalLink size={10} className="check-match-ext" />
                              </a>
                            ) : (
                              <span className="check-match-heading">
                                <span className="check-match-title">{match.title}</span>
                                {artistsText && <span className="check-match-artists"> — {artistsText}</span>}
                              </span>
                            )}
                          </div>
                          <div className="check-match-meta">
                            <span>
                              {formatRange(match.start, match.end)}
                              {srcStart !== undefined && srcEnd !== undefined
                                ? ` ↔ ${formatRange(srcStart, srcEnd)}`
                                : ''}
                            </span>
                            {metaParts.length > 0 && (
                              <span className="check-match-rights"> · {metaParts.join(' · ')}</span>
                            )}
                          </div>
                        </div>

                        <Badge variant={danger ? 'danger' : 'warning'} className="check-match-badge">
                          {match.score != null ? `${Math.round(match.score)}%` : 'COVER'}
                        </Badge>
                      </div>

                      <div className="check-match-bottom">
                        <div className="check-match-links">
                          {match.preview && (
                            <button
                              type="button"
                              className={`check-chip-btn ${isPreviewPlaying ? 'is-active' : ''}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                setSelectedMatchIdx(absIdx);
                                toggleMatchPreview(match.preview!);
                              }}
                            >
                              {isPreviewPlaying ? <Square size={9} /> : <Play size={9} />}
                              <span>PREVIEW</span>
                            </button>
                          )}
                          {match.links?.spotify && (
                            <a
                              href={match.links.spotify}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="check-chip-btn"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <span>SPOTIFY</span>
                              <ExternalLink size={9} />
                            </a>
                          )}
                          {match.links?.apple && (
                            <a
                              href={match.links.apple}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="check-chip-btn"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <span>APPLE</span>
                              <ExternalLink size={9} />
                            </a>
                          )}
                          {match.links?.deezer && (
                            <a
                              href={match.links.deezer}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="check-chip-btn"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <span>DEEZER</span>
                              <ExternalLink size={9} />
                            </a>
                          )}
                          {match.links?.youtube && (
                            <a
                              href={match.links.youtube}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="check-chip-btn"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <span>YOUTUBE</span>
                              <ExternalLink size={9} />
                            </a>
                          )}
                        </div>

                        {!isSampleMode && onEditSection && song ? (
                          <Button
                            variant="ghost"
                            size="xs"
                            className="check-edit-btn"
                            onClick={(e: React.MouseEvent) => {
                              e.stopPropagation();
                              stopPreview();
                              onClose();
                              onEditSection(song, { start: match.start, end: match.end });
                            }}
                          >
                            <Sliders size={11} />
                            <span>EDIT SECTION</span>
                          </Button>
                        ) : !isSampleMode && onSeek ? (
                          <Button
                            variant="ghost"
                            size="xs"
                            className="check-edit-btn"
                            onClick={(e: React.MouseEvent) => {
                              e.stopPropagation();
                              stopPreview();
                              onSeek(match.start, match.end);
                              onClose();
                            }}
                          >
                            <Sliders size={11} />
                            <span>SELECT SECTION</span>
                          </Button>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            {!isSampleMode && dirty && (
              <div className="modal-footer-row check-actions-row">
                <Button variant="ghost" size="sm" onClick={onClose}>
                  CLOSE
                </Button>
                <Button variant="primary" size="sm" className="btn-solid" disabled={!isEnabled} onClick={() => void handleRun()}>
                  <ShieldCheck size={12} />
                  <span>{credits != null ? `CHECK EDITED MIX · ${credits} CR` : 'CHECK EDITED MIX'}</span>
                </Button>
              </div>
            )}
          </>
        )}

        <div className="check-footer">
          Automated audio reference scan only — not legal advice, rights clearance, or a guarantee
          against third-party claims.
        </div>
      </div>
    </Modal>
  );
};
