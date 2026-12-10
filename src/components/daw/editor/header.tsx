import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ChevronDown,
  Circle,
  Command,
  Download,
  GitBranch,
  History,
  Keyboard,
  Loader2,
  MoreHorizontal,
  Pause,
  Play,
  Radio,
  Redo2,
  Repeat,
  RotateCcw,
  SkipBack,
  SlidersHorizontal,
  Square,
  Undo2,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { sanitizeUiError } from '@/lib/api/errors';
import { useGuideOwner, prepareViews } from '@/components/guide/owners';
import { Popover } from '@/components/ui/popover';
import { Tempo } from '@/components/ui/tempo';
import { Tooltip } from '@/components/ui/tooltip';
import { AccountChip } from '@/components/auth/chip';
import { Session } from '@/components/session/trigger';
import { useOptions } from '@/hooks/use-options';
import { editingClient } from '@/lib/daw/client';
import { dawEngine } from '@/lib/daw/engine';
import { dspHost } from '@/lib/daw/host';
import { audioLogger } from '@/lib/daw/logger';
import { shortcutLabel } from '@/lib/daw/shortcuts';
import { formatTimecode } from '@/lib/daw/snap';
import { useDawStore } from '@/lib/daw/store';
import type { DAWOperation } from '@/lib/daw/types';

const MetronomeIcon: React.FC<{ size?: number }> = ({ size = 12 }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.6"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M5.5 2.5h5L13 13.5H3L5.5 2.5Z" />
    <path d="M8 11.5L12.5 5" />
    <circle cx="11.2" cy="6.8" r="1.1" fill="currentColor" stroke="none" />
  </svg>
);

const TIME_SIGNATURES: ReadonlyArray<[number, number]> = [
  [4, 4],
  [6, 4],
  [3, 4],
  [5, 4],
  [6, 8],
  [7, 8],
];

const SNAP_OPTIONS: ReadonlyArray<{ id: string; label: string; enabled: boolean }> = [
  { id: 'auto', label: 'Auto', enabled: true },
  { id: 'bar', label: 'Bar', enabled: true },
  { id: '1/4', label: '1/4', enabled: true },
  { id: '1/8', label: '1/8', enabled: true },
  { id: '1/16', label: '1/16', enabled: true },
  { id: '1/32', label: '1/32', enabled: true },
  { id: 'off', label: 'Off', enabled: false },
];

function formatShortKey(raw?: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'n/a' || trimmed.toLowerCase() === 'unknown') {
    return null;
  }
  const parts = trimmed.split(' ').filter((part) => part.length > 0);
  const root = parts[0]?.toUpperCase() ?? '';
  const modeRaw = (parts[1] ?? '').toLowerCase();
  if (!root) return null;
  if (modeRaw.startsWith('min')) return `${root} MIN`;
  if (modeRaw.startsWith('maj')) return `${root} MAJ`;
  return trimmed.toUpperCase();
}

function formatSnapLabel(snapToGrid: boolean, gridSnap: string): string {
  if (!snapToGrid || gridSnap.toLowerCase() === 'off') return 'Off';
  const found = SNAP_OPTIONS.find((opt) => opt.id === gridSnap.toLowerCase());
  return found ? found.label : gridSnap;
}

function formatActiveOpLabel(activeOps: readonly DAWOperation[], count: number): string {
  if (count > 1) return `${count} OPS`;
  const op = activeOps[0];
  if (!op) return 'PROCESSING';
  if (op.isolate) return 'STEMS';
  switch (op.task) {
    case 'edit':
      return 'EDIT';
    case 'remix':
      return 'REMIX';
    case 'extend':
      return 'EXTEND';
    case 'lego':
      return 'LAYER';
    case 'extract':
      return 'EXTRACT';
    case 'complete':
      return 'ACCOMP';
    default:
      return 'AI OP';
  }
}

export interface Props {
  title: string;
  fallbackDuration?: number;
  trackCount: number;
  takeCount: number;
  bpm: number;
  bpmMin?: number;
  bpmMax?: number;
  activeOpCount: number;
  progress?: number;
  canUndo?: boolean;
  canRedo?: boolean;
  activeBranch?: string;
  liveConnected?: boolean;
  livePeerCount?: number;
  isReverting?: boolean;
  onBack: () => void;
  onBpmChange: (nextBpm: number) => void;
  onTogglePlay: () => void;
  onStop: () => void;
  onReturnToZero: () => void;
  onToggleLoop: () => void;
  onUndo?: () => void;
  onRedo?: () => void;
  onRevertAll?: () => void;
  onOpenBranches?: () => void;
  onOpenLive?: () => void;
  onOpenExport?: () => void;
  onOpenShortcuts?: () => void;
  onOpenPalette?: () => void;
  onCancelOps?: () => void;
}

export const Header: React.FC<Props> = ({
  title,
  fallbackDuration = 0,
  bpm,
  bpmMin,
  bpmMax,
  activeOpCount,
  progress,
  canUndo = false,
  canRedo = false,
  activeBranch = 'main',
  liveConnected = false,
  livePeerCount = 0,
  isReverting = false,
  onBack,
  onBpmChange,
  onTogglePlay,
  onStop,
  onReturnToZero,
  onToggleLoop,
  onUndo,
  onRedo,
  onRevertAll,
  onOpenBranches,
  onOpenLive,
  onOpenExport,
  onOpenShortcuts,
  onOpenPalette,
  onCancelOps,
}) => {
  const isPlaying = useDawStore((s) => s.isPlaying);
  const loop = useDawStore((s) => s.loop);
  const duration = useDawStore((s) => s.duration);
  const tracks = useDawStore((s) => s.tracks);
  const operations = useDawStore((s) => s.operations);
  const selection = useDawStore((s) => s.selection);
  const timeSignature = useDawStore((s) => s.timeSignature);
  const snapToGrid = useDawStore((s) => s.snapToGrid);
  const gridSnap = useDawStore((s) => s.gridSnap);
  const keyScale = useDawStore((s) => s.keyScale);
  const songScore = useDawStore((s) => s.songScore);
  const setSnapToGrid = useDawStore((s) => s.setSnapToGrid);
  const setGridSnap = useDawStore((s) => s.setGridSnap);
  const metronomeEnabled = useDawStore((s) => s.metronomeEnabled);
  const toggleMetronome = useDawStore((s) => s.toggleMetronome);
  const abCompareOriginal = useDawStore((s) => s.abCompareOriginal);
  const toggleAbCompare = useDawStore((s) => s.toggleAbCompare);

  const { data: appOptions } = useOptions();
  const timeSignatureChoices: ReadonlyArray<[number, number]> = useMemo(() => {
    const raw = appOptions?.generation?.timeSignatures ?? [];
    const parsed: Array<[number, number]> = [];
    const seen = new Set<string>();
    for (const item of raw) {
      const parts = String(item.label || '').split('/').map((n) => parseInt(n.trim(), 10));
      if (parts.length === 2 && Number.isFinite(parts[0]) && Number.isFinite(parts[1])) {
        const key = `${parts[0]}/${parts[1]}`;
        if (!seen.has(key)) {
          seen.add(key);
          parsed.push([parts[0], parts[1]]);
        }
      }
    }
    return parsed.length > 0 ? parsed : TIME_SIGNATURES;
  }, [appOptions?.generation?.timeSignatures]);

  const activeOps = useMemo(
    () =>
      operations.filter(
        (op) => op.status === 'submitting' || op.status === 'pending' || op.status === 'processing',
      ),
    [operations],
  );
  const effectiveOpCount = Math.max(activeOpCount, activeOps.length);
  const rawOpProgress =
    typeof progress === 'number' && Number.isFinite(progress)
      ? progress
      : activeOps.find((op) => typeof op.progress === 'number' && Number.isFinite(op.progress))
          ?.progress;
  const opProgressPct =
    rawOpProgress !== undefined ? Math.max(0, Math.min(100, Math.round(rawOpProgress))) : null;
  const opLabel = formatActiveOpLabel(activeOps, effectiveOpCount);

  const [isMobileHeader, setIsMobileHeader] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    return window.matchMedia('(max-width: 768px)').matches;
  });
  const [isTempoOpen, setIsTempoOpen] = useState(false);
  const [isTimingOpen, setIsTimingOpen] = useState(false);
  const [isMobileTimingOpen, setIsMobileTimingOpen] = useState(false);
  const [isDesktopMoreOpen, setIsDesktopMoreOpen] = useState(false);
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState(false);
  const [isRecording, setIsRecording] = useState(() => dawEngine.isRecording());
  const [isCapturingRetro, setIsCapturingRetro] = useState(false);
  const [retroBufferedSec, setRetroBufferedSec] = useState(() =>
    Math.floor(audioLogger.getState().bufferedSec),
  );

  const armedTrackCount = useMemo(
    () => tracks.filter((t) => t.id !== 'master' && Boolean(t.armed ?? t.recordArmed)).length,
    [tracks],
  );
  const hasArmedTrack = armedTrackCount > 0;

  const timingBtnRef = useRef<HTMLButtonElement | null>(null);
  const mobileMetaBtnRef = useRef<HTMLButtonElement | null>(null);
  const desktopMoreBtnRef = useRef<HTMLButtonElement | null>(null);
  const mobileMoreBtnRef = useRef<HTMLButtonElement | null>(null);
  const desktopClockRef = useRef<HTMLSpanElement | null>(null);
  const mobileClockRef = useRef<HTMLSpanElement | null>(null);

  const openRef = useRef(isTempoOpen);
  openRef.current = isTempoOpen;

  useGuideOwner({
    id: 'editor',
    scope: 'tempo',
    handles: (step) => step.id === 'R1',
    prepare: () => ({
      ...prepareViews(
        { isOpen: isTempoOpen },
        () => ({ isOpen: openRef.current }),
        { isOpen: setIsTempoOpen },
        { isOpen: true },
      ),
      focus: 'input',
    }),
  });

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(max-width: 768px)');
    const onChange = (e: MediaQueryListEvent) => setIsMobileHeader(e.matches);
    setIsMobileHeader(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  // Sync metronome state to audio host
  useEffect(() => {
    dspHost.setMetronome(metronomeEnabled);
  }, [metronomeEnabled]);

  // Keep recording indicator in sync if transport stops externally
  useEffect(() => {
    const liveRec = dawEngine.isRecording();
    if (liveRec !== isRecording) {
      setIsRecording(liveRec);
    }
  }, [isPlaying, isRecording]);

  // Event-driven retrospective audio ring duration subscription (0 idle wakeups)
  useEffect(() => {
    return audioLogger.subscribe((sec) => {
      setRetroBufferedSec((prev) => (prev === sec ? prev : sec));
    });
  }, []);

  // 120Hz zero-re-render clock DOM refs driven directly from dspHost + store seeks
  useEffect(() => {
    const paint = (sec: number) => {
      const text = formatTimecode(sec, true);
      if (desktopClockRef.current && desktopClockRef.current.textContent !== text) {
        desktopClockRef.current.textContent = text;
      }
      if (mobileClockRef.current && mobileClockRef.current.textContent !== text) {
        mobileClockRef.current.textContent = text;
      }
    };

    paint(useDawStore.getState().playhead);
    const unsubHost = dspHost.subscribeTime(paint);
    const unsubStore = useDawStore.subscribe((state, prev) => {
      if (state.playhead !== prev.playhead) {
        paint(state.playhead);
      }
    });
    return () => {
      unsubHost();
      unsubStore();
    };
  }, []);

  const handleToggleMetronome = useCallback(() => {
    const next = !useDawStore.getState().metronomeEnabled;
    toggleMetronome();
    dspHost.setMetronome(next);
  }, [toggleMetronome]);

  const handleToggleRecord = useCallback(async () => {
    if (dawEngine.isRecording() || isRecording) {
      try {
        const takes = await dawEngine.stopRecording();
        setIsRecording(false);
        if (takes.length === 1) {
          const target = useDawStore.getState().tracks.find((t) => t.id === takes[0].trackId);
          toast.success(`Recorded ${takes[0].duration.toFixed(1)}s to ${target?.name ?? 'track'}`);
        } else if (takes.length > 1) {
          const maxDur = Math.max(...takes.map((t) => t.duration));
          toast.success(`Recorded ${takes.length} tracks (${maxDur.toFixed(1)}s)`);
        }
      } catch (err) {
        setIsRecording(false);
        toast.error(sanitizeUiError(err, 'Could not stop recording'));
      }
      return;
    }

    const st = useDawStore.getState();
    if (st.tracks.length === 0) {
      toast.error('Select or add a track to record onto');
      return;
    }

    try {
      const startedIds = await dawEngine.startRecording({ countInBars: st.countInBars });
      setIsRecording(dawEngine.isRecording() || startedIds.length > 0);
      if (startedIds.length > 1) {
        toast.message(
          st.countInBars > 0
            ? `Recording ${startedIds.length} tracks (${st.countInBars}-bar count-in)`
            : `Recording ${startedIds.length} tracks`,
        );
      } else {
        const recTrack = useDawStore.getState().tracks.find((t) => t.id === startedIds[0]);
        const name = recTrack?.name ?? 'track';
        toast.message(
          st.countInBars > 0
            ? `Recording ${name} (${st.countInBars}-bar count-in)`
            : `Recording ${name}`,
        );
      }
    } catch (err) {
      setIsRecording(false);
      toast.error(sanitizeUiError(err, 'Microphone access is needed to record'));
    }
  }, [isRecording]);

  const handleStopClick = useCallback(() => {
    if (dawEngine.isRecording() || isRecording) {
      void handleToggleRecord();
      return;
    }
    onStop();
  }, [isRecording, handleToggleRecord, onStop]);

  const handleCaptureRetrospective = useCallback(async () => {
    if (isCapturingRetro) return;
    setIsCapturingRetro(true);
    try {
      const st = useDawStore.getState();
      const armed = st.tracks.find((t) => t.id !== 'master' && Boolean(t.armed ?? t.recordArmed));
      const selected = st.tracks.find((t) => t.id === st.selectedTrackId && t.id !== 'master');
      const target =
        armed ?? selected ?? st.tracks.find((t) => t.id !== 'master') ?? st.tracks[0];
      const captured = await dawEngine.commitRetrospectiveAudio(target?.id, 60);
      if (captured) {
        const secs =
          captured.duration >= 10
            ? Math.round(captured.duration)
            : Number(captured.duration.toFixed(1));
        const targetTrack = useDawStore.getState().tracks.find((t) => t.id === captured.trackId);
        toast.success(`Captured last ${secs}s to ${targetTrack?.name ?? 'track'}`);
      } else {
        toast.info('No recent live audio to capture yet');
      }
    } catch (err) {
      toast.error(sanitizeUiError(err, 'Could not capture recent audio'));
    } finally {
      setIsCapturingRetro(false);
    }
  }, [isCapturingRetro]);

  const handleCancelActiveOps = useCallback(() => {
    if (onCancelOps) {
      onCancelOps();
      return;
    }
    const running = useDawStore
      .getState()
      .operations.filter(
        (op) => op.status === 'submitting' || op.status === 'pending' || op.status === 'processing',
      );
    if (running.length === 0) return;
    const cancelIds = new Set(running.map((op) => op.id));
    useDawStore.setState((state) => ({
      operations: state.operations.filter((item) => !cancelIds.has(item.id)),
    }));
    void Promise.allSettled(
      running.filter((op) => op.status !== 'submitting').map((op) => editingClient.cancel(op.id)),
    );
    toast.info(running.length > 1 ? 'Cancelled active tasks' : 'Cancelled task');
  }, [onCancelOps]);

  const baseTotal = duration > 0 ? duration : fallbackDuration;
  const totalDuration = Math.max(
    baseTotal,
    ...tracks.flatMap((t) => t.clips.map((c) => c.startTime + c.duration)),
  );
  const minBpm = bpmMin ?? appOptions?.generation?.parameters?.bpm?.min ?? 40;
  const maxBpm = bpmMax ?? appOptions?.generation?.parameters?.bpm?.max ?? 240;
  const meterLabel = `${timeSignature[0]}/${timeSignature[1]}`;
  const shortKey = formatShortKey(songScore?.key || keyScale);
  const snapLabel = formatSnapLabel(snapToGrid, gridSnap);
  const initialClock = formatTimecode(useDawStore.getState().playhead, true);
  const totalLabel = formatTimecode(totalDuration, true);

  const commitBpm = (next: number) => {
    const clamped = Math.max(minBpm, Math.min(maxBpm, Math.round(next)));
    onBpmChange(clamped);
    dawEngine.setBpm(clamped);
  };

  const handleSelectMeter = (next: [number, number]) => {
    useDawStore.setState({ timeSignature: next });
    dawEngine.setTimeSignature(next[0], next[1]);
  };

  const handleSelectSnap = (opt: { id: string; enabled: boolean }) => {
    setSnapToGrid(opt.enabled);
    setGridSnap(opt.id);
  };

  const handleCycleMeter = () => {
    const idx = timeSignatureChoices.findIndex(
      ([n, d]) => n === timeSignature[0] && d === timeSignature[1],
    );
    const next =
      timeSignatureChoices[(idx + 1 + timeSignatureChoices.length) % timeSignatureChoices.length];
    if (next) handleSelectMeter([next[0], next[1]]);
  };

  const handleCycleSnap = () => {
    const curIdx = SNAP_OPTIONS.findIndex((opt) =>
      opt.enabled ? snapToGrid && gridSnap.toLowerCase() === opt.id : !snapToGrid,
    );
    const next = SNAP_OPTIONS[(curIdx + 1 + SNAP_OPTIONS.length) % SNAP_OPTIONS.length];
    if (next) handleSelectSnap(next);
  };

  const timingHasLiveIndicator = metronomeEnabled || retroBufferedSec > 0;

  return (
    <header className="c1-header" data-guide="editor.header">
      {/* Shared Tempo Controller Modal (opened from Timing popover, Mobile BPM cell, or Guide step R1) */}
      <Tempo
        bpm={bpm}
        min={bpmMin}
        max={bpmMax}
        renderTrigger={false}
        open={isTempoOpen}
        onOpenChange={setIsTempoOpen}
        onChange={(nextBpm) => {
          onBpmChange(nextBpm);
          dawEngine.setBpm(nextBpm);
        }}
      />

      {/* DESKTOP 44PX UNIFIED 3-ZONE TRANSPORT BAR */}
      <div className="c1-header-desktop">
        {/* LEFT ZONE: Back + Spacious Song Title + Dedicated Live AI Op % Progress Bar */}
        <div className="c1-hdr-left">
          <Tooltip title="Return to Workspace" description="Stop audio and exit editor">
            <button
              type="button"
              data-guide="editor.back"
              className="c1-btn c1-btn-icon c1-back-btn"
              onClick={onBack}
              aria-label="Return to Workspace"
            >
              <ArrowLeft size={14} />
            </button>
          </Tooltip>

          <Tooltip title={title} description="Current project">
            <h1 className="c1-song-title">{title}</h1>
          </Tooltip>

          {effectiveOpCount > 0 && (
            <div
              className={`c1-op-pill ${opProgressPct === null ? 'is-indeterminate' : ''}`}
              role="status"
              aria-live="polite"
              aria-label={
                opProgressPct !== null
                  ? `${opLabel} ${opProgressPct}%`
                  : `${opLabel} in progress`
              }
            >
              <span
                className="c1-op-fill"
                style={
                  opProgressPct !== null
                    ? ({ '--op-pct': `${Math.max(4, opProgressPct)}%` } as React.CSSProperties)
                    : undefined
                }
                aria-hidden="true"
              />
              <span className="c1-op-content">
                <Loader2 size={11} className="c1-op-spin" aria-hidden="true" />
                <span className="c1-op-label">{opLabel}</span>
                <span className="c1-op-pct">
                  {opProgressPct !== null ? `${opProgressPct}%` : '…'}
                </span>
              </span>
              <Tooltip title="Cancel Task" description="Stop running audio generation or edit">
                <button
                  type="button"
                  className="c1-op-cancel"
                  onClick={handleCancelActiveOps}
                  aria-label="Cancel active task"
                >
                  <X size={11} />
                </button>
              </Tooltip>
            </div>
          )}
        </div>

        {/* CENTER ZONE: Core Icon-First Transport + Consolidated Timing & Capture Pill */}
        <div
          className={`c1-hdr-center ${isPlaying ? 'is-playing' : ''} ${isRecording ? 'is-recording' : ''}`}
        >
          <Tooltip title="Return to Start" shortcut="Home">
            <button
              type="button"
              className="c1-btn c1-btn-icon"
              onClick={onReturnToZero}
              aria-label="Return to start"
            >
              <SkipBack size={12} />
            </button>
          </Tooltip>

          <Tooltip title={isPlaying ? 'Pause' : 'Play'} shortcut="Space">
            <button
              type="button"
              data-guide="editor.playback"
              className={`c1-transport-play ${isPlaying ? 'active' : ''}`}
              onClick={onTogglePlay}
              aria-label={isPlaying ? 'Pause playback' : 'Play arrangement'}
              aria-pressed={isPlaying}
            >
              {isPlaying ? <Pause size={13} /> : <Play size={13} />}
            </button>
          </Tooltip>

          <Tooltip title="Stop" description="Stop and reset playhead">
            <button
              type="button"
              className="c1-btn c1-btn-icon"
              onClick={handleStopClick}
              aria-label="Stop playback"
            >
              <Square size={11} />
            </button>
          </Tooltip>

          <Tooltip
            title={isRecording ? 'Stop Recording' : 'Record'}
            description={
              isRecording
                ? 'Stop and commit live multitrack recording'
                : armedTrackCount > 1
                  ? `Record ${armedTrackCount} armed tracks simultaneously`
                  : hasArmedTrack
                    ? 'Record onto armed track'
                    : 'Arm selected track and record live audio'
            }
            shortcut="R"
          >
            <button
              type="button"
              className={`c1-btn c1-btn-icon c1-btn-rec ${
                isRecording ? 'is-recording' : hasArmedTrack ? 'is-armed' : ''
              }`}
              onClick={() => void handleToggleRecord()}
              aria-label={isRecording ? 'Stop recording' : 'Start recording'}
              aria-pressed={isRecording}
            >
              <Circle size={9} fill="currentColor" />
            </button>
          </Tooltip>

          <div className={`c1-clock ${isPlaying ? 'is-playing' : ''}`} aria-label="Transport time">
            <span ref={desktopClockRef} className="c1-clock-cur">
              {initialClock}
            </span>
            <span className="c1-clock-sep">/</span>
            <span className="c1-clock-tot">{totalLabel}</span>
          </div>

          <Tooltip
            title={loop ? 'Loop On' : 'Loop Off'}
            description={selection ? 'Loop selected region' : 'Loop full arrangement'}
            shortcut="L"
          >
            <button
              type="button"
              className={`c1-btn c1-btn-icon ${
                loop ? (selection ? 'c1-btn-amber' : 'c1-btn-cyan') : ''
              }`}
              onClick={onToggleLoop}
              aria-label={loop ? 'Disable loop' : 'Enable loop'}
              aria-pressed={loop}
            >
              <Repeat size={12} />
            </button>
          </Tooltip>

          <Tooltip
            title={metronomeEnabled ? 'Metronome Click On' : 'Metronome Click Off'}
            description="Toggle beat click track"
            shortcut="K"
          >
            <button
              type="button"
              className={`c1-btn c1-btn-sm c1-click-btn ${metronomeEnabled ? 'c1-btn-cyan' : ''}`}
              aria-pressed={metronomeEnabled}
              aria-label={metronomeEnabled ? 'Disable metronome click' : 'Enable metronome click'}
              onClick={handleToggleMetronome}
            >
              <MetronomeIcon size={11} />
              <span className="c1-click-lbl">CLICK</span>
            </button>
          </Tooltip>

          <Tooltip
            title="Capture Last 60s"
            description={
              retroBufferedSec > 0
                ? `${Math.min(60, retroBufferedSec)}s of recent audio ready to commit`
                : 'Commit last 60 seconds of live audio onto track'
            }
          >
            <button
              type="button"
              className={`c1-btn c1-btn-sm c1-retro-btn ${retroBufferedSec > 0 ? 'c1-btn-green' : ''}`}
              disabled={isCapturingRetro}
              aria-label={
                retroBufferedSec > 0
                  ? `Capture ${Math.min(60, retroBufferedSec)} seconds`
                  : 'Capture last 60 seconds'
              }
              onClick={() => void handleCaptureRetrospective()}
            >
              <History size={11} />
              <span>{retroBufferedSec > 0 ? `${Math.min(60, retroBufferedSec)}s` : '60s'}</span>
            </button>
          </Tooltip>

          <Tooltip
            title="Timing & Capture"
            description={`${bpm} BPM · ${meterLabel} · Snap ${snapLabel} · Click ${metronomeEnabled ? 'On' : 'Off'}`}
          >
            <button
              ref={timingBtnRef}
              type="button"
              className={`c1-meta-pill c1-timing-pill ${isTimingOpen ? 'is-open' : ''} ${
                timingHasLiveIndicator ? 'has-live' : ''
              }`}
              onClick={() => setIsTimingOpen((prev) => !prev)}
              aria-haspopup="dialog"
              aria-expanded={isTimingOpen}
              aria-label={`Timing settings: ${bpm} BPM, ${meterLabel}, snap ${snapLabel}`}
            >
              {timingHasLiveIndicator && (
                <span
                  className={metronomeEnabled ? 'c1-dot-cyan' : 'c1-dot-live'}
                  aria-hidden="true"
                />
              )}
              <span className="c1-timing-bpm">{bpm}</span>
              <span className="c1-timing-sep" aria-hidden="true">
                ·
              </span>
              <span className="c1-timing-snap">{snapLabel}</span>
              <ChevronDown size={10} className="c1-pill-caret" />
            </button>
          </Tooltip>

          <Popover
            open={isTimingOpen}
            onClose={() => setIsTimingOpen(false)}
            anchorRef={timingBtnRef}
            placement="bottom"
            align="center"
            className="c1-timing-popover"
            role="dialog"
            ariaLabel="Timing and capture settings"
          >
            <div className="c1-timing-section">
              <div className="c1-timing-row-head">
                <span className="c1-timing-lbl">TEMPO</span>
                <button
                  type="button"
                  className="c1-timing-link"
                  onClick={() => {
                    setIsTimingOpen(false);
                    setIsTempoOpen(true);
                  }}
                >
                  <SlidersHorizontal size={10} />
                  <span>TAP / PRESETS</span>
                </button>
              </div>
              <div className="c1-timing-bpm-bar">
                <button
                  type="button"
                  className="c1-btn c1-btn-xs"
                  onClick={() => commitBpm(bpm - 5)}
                  aria-label="Decrease BPM by 5"
                >
                  −5
                </button>
                <button
                  type="button"
                  className="c1-btn c1-btn-xs"
                  onClick={() => commitBpm(bpm - 1)}
                  aria-label="Decrease BPM by 1"
                >
                  −1
                </button>
                <span className="c1-timing-bpm-readout">
                  <strong>{bpm}</strong>
                  <span>BPM</span>
                </span>
                <button
                  type="button"
                  className="c1-btn c1-btn-xs"
                  onClick={() => commitBpm(bpm + 1)}
                  aria-label="Increase BPM by 1"
                >
                  +1
                </button>
                <button
                  type="button"
                  className="c1-btn c1-btn-xs"
                  onClick={() => commitBpm(bpm + 5)}
                  aria-label="Increase BPM by 5"
                >
                  +5
                </button>
              </div>
            </div>

            <div className="c1-timing-section">
              <span className="c1-timing-lbl">TIME SIGNATURE</span>
              <div className="c1-timing-chips" role="group" aria-label="Time signature">
                {timeSignatureChoices.map(([num, den]) => {
                  const label = `${num}/${den}`;
                  const active = timeSignature[0] === num && timeSignature[1] === den;
                  return (
                    <button
                      key={label}
                      type="button"
                      className={`c1-btn c1-btn-xs ${active ? 'c1-btn-green' : ''}`}
                      aria-pressed={active}
                      onClick={() => handleSelectMeter([num, den])}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="c1-timing-section">
              <span className="c1-timing-lbl">GRID SNAP</span>
              <div className="c1-timing-chips" role="group" aria-label="Grid snap">
                {SNAP_OPTIONS.map((opt) => {
                  const active = opt.enabled
                    ? snapToGrid && gridSnap.toLowerCase() === opt.id
                    : !snapToGrid;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      className={`c1-btn c1-btn-xs ${active ? 'c1-btn-cyan' : ''}`}
                      aria-pressed={active}
                      onClick={() => handleSelectSnap(opt)}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="c1-timing-divider" aria-hidden="true" />

            <div className="c1-timing-actions">
              <button
                type="button"
                className={`c1-btn c1-btn-sm ${metronomeEnabled ? 'c1-btn-cyan' : ''}`}
                aria-pressed={metronomeEnabled}
                onClick={handleToggleMetronome}
              >
                <MetronomeIcon size={12} />
                <span>{metronomeEnabled ? 'Click · On' : 'Click · Off'}</span>
              </button>
              <button
                type="button"
                className={`c1-btn c1-btn-sm ${retroBufferedSec > 0 ? 'c1-btn-green' : ''}`}
                disabled={isCapturingRetro}
                onClick={() => {
                  setIsTimingOpen(false);
                  void handleCaptureRetrospective();
                }}
              >
                <History size={12} />
                <span>
                  {retroBufferedSec > 0 ? `Capture ${Math.min(60, retroBufferedSec)}s` : 'Capture 60s'}
                </span>
              </button>
            </div>
          </Popover>
        </div>

        {/* RIGHT ZONE: Icon-First Utilities + A/B Compare + Merged Branch/Live Pill + Overflow + Account */}
        <div className="c1-hdr-right">
          <Tooltip
            title={abCompareOriginal ? 'A/B · Original Active' : 'A/B Compare'}
            description={
              abCompareOriginal
                ? 'FX and mastering bypassed — click to hear your mix'
                : 'Bypass FX and mastering to compare against the original'
            }
          >
            <button
              type="button"
              className={`c1-btn c1-btn-sm c1-ab-btn ${abCompareOriginal ? 'c1-btn-amber is-active' : ''}`}
              aria-pressed={abCompareOriginal}
              aria-label={
                abCompareOriginal
                  ? 'A/B Compare: listening to Original, switch to Mix'
                  : 'A/B Compare: listening to Mix, switch to Original'
              }
              onClick={() => toggleAbCompare()}
            >
              <span>A/B</span>
            </button>
          </Tooltip>

          <span
            data-guide="board.undo-redo"
            tabIndex={-1}
            aria-label="Undo and redo"
            className="c1-hdr-undo-group"
          >
            <Tooltip title="Undo" shortcut={shortcutLabel('Z')}>
              <button
                type="button"
                className="c1-btn c1-btn-icon"
                disabled={!canUndo}
                onClick={onUndo}
                aria-label="Undo"
              >
                <Undo2 size={12} />
              </button>
            </Tooltip>
            <Tooltip title="Redo" shortcut={shortcutLabel('Z', true)}>
              <button
                type="button"
                className="c1-btn c1-btn-icon"
                disabled={!canRedo}
                onClick={onRedo}
                aria-label="Redo"
              >
                <Redo2 size={12} />
              </button>
            </Tooltip>
          </span>

          <Tooltip
            title={`Branch ${activeBranch}`}
            description={
              liveConnected
                ? `Live room active (${livePeerCount} online) · Versions & collaboration`
                : 'Branches, snapshots, and live collaboration'
            }
          >
            <button
              type="button"
              data-guide="board.commit"
              className={`c1-btn c1-btn-sm c1-branch-pill ${liveConnected ? 'c1-btn-green' : ''}`}
              onClick={onOpenBranches}
              aria-label={
                liveConnected
                  ? `Branch ${activeBranch}, live room active`
                  : `Branch ${activeBranch}`
              }
            >
              <GitBranch size={11} />
              <span className="c1-branch-name">{activeBranch}</span>
              <span
                className={`c1-dot-live ${liveConnected ? '' : 'is-off'}`}
                aria-hidden="true"
              />
            </button>
          </Tooltip>

          <Tooltip title="Export & Provenance" description="WAV, FLAC, MP3, DAWproject, MIDI, MusicXML">
            <button
              type="button"
              className="c1-btn c1-btn-icon"
              onClick={onOpenExport}
              aria-label="Export audio or project"
            >
              <Download size={12} />
            </button>
          </Tooltip>

          {onOpenPalette && (
            <Tooltip title="Command Palette" description="Search all studio actions, FX, and plugins" shortcut={shortcutLabel('K')}>
              <button
                type="button"
                className="c1-btn c1-btn-sm c1-palette-btn"
                onClick={onOpenPalette}
                aria-label="Open command palette"
              >
                <Command size={11} aria-hidden="true" />
                <span>K</span>
              </button>
            </Tooltip>
          )}

          <Tooltip title="More Options" description="Live room, revert all, and shortcuts">
            <button
              ref={desktopMoreBtnRef}
              type="button"
              className={`c1-btn c1-btn-icon ${isDesktopMoreOpen ? 'c1-btn-cyan' : ''}`}
              onClick={() => setIsDesktopMoreOpen((prev) => !prev)}
              aria-label="More project options"
              aria-haspopup="menu"
              aria-expanded={isDesktopMoreOpen}
            >
              <MoreHorizontal size={13} />
            </button>
          </Tooltip>

          <Popover
            open={isDesktopMoreOpen}
            onClose={() => setIsDesktopMoreOpen(false)}
            anchorRef={desktopMoreBtnRef}
            placement="bottom"
            align="end"
            className="c1-hdr-menu c1-hdr-more-menu"
            role="menu"
            ariaLabel="Project options"
          >
            <button
              type="button"
              role="menuitem"
              className={`c1-hdr-menu-item ${liveConnected ? 'active' : ''}`}
              onClick={() => {
                setIsDesktopMoreOpen(false);
                onOpenLive?.();
              }}
            >
              <span className="c1-hdr-menu-lead">
                <Radio size={12} />
                <span>
                  {liveConnected && livePeerCount > 1 ? `Live Room (${livePeerCount})` : 'Live Room'}
                </span>
              </span>
              <span className={`c1-dot-live ${liveConnected ? '' : 'is-off'}`} aria-hidden="true" />
            </button>
            <button
              type="button"
              role="menuitem"
              className="c1-hdr-menu-item"
              disabled={isReverting}
              onClick={() => {
                setIsDesktopMoreOpen(false);
                onRevertAll?.();
              }}
            >
              <span className="c1-hdr-menu-lead">
                <RotateCcw size={12} />
                <span>Revert All</span>
              </span>
            </button>
            {onOpenShortcuts && (
              <button
                type="button"
                role="menuitem"
                className="c1-hdr-menu-item"
                onClick={() => {
                  setIsDesktopMoreOpen(false);
                  onOpenShortcuts();
                }}
              >
                <span className="c1-hdr-menu-lead">
                  <Keyboard size={12} />
                  <span>Keyboard Shortcuts</span>
                </span>
                <span className="c1-hdr-menu-kbd">?</span>
              </button>
            )}
          </Popover>

          {!isMobileHeader && <Session />}
          <AccountChip />
        </div>
      </div>

      {/* MOBILE COMPACT HEADER (<= 768px — Back | Title + BPM/Key OR Live AI Op % Bar | ▶ Clock | ↓ | ⑂) */}
      <div className={`c1-header-mobile ${effectiveOpCount > 0 ? 'has-op' : ''}`}>
        <Tooltip title="Return to Workspace" description="Exit editor">
          <button
            type="button"
            className="c1-m-hdr-btn c1-m-hdr-sq"
            onClick={onBack}
            aria-label="Return to Workspace"
          >
            <ArrowLeft size={14} />
          </button>
        </Tooltip>

        <div className="c1-m-title-col">
          <h1 className="c1-m-song-title">{title}</h1>
          {effectiveOpCount > 0 ? (
            <div
              className={`c1-m-op-inline ${opProgressPct === null ? 'is-indeterminate' : ''}`}
              role="status"
              aria-live="polite"
              aria-label={
                opProgressPct !== null
                  ? `${opLabel} ${opProgressPct}%`
                  : `${opLabel} in progress`
              }
            >
              <span
                className="c1-op-fill"
                style={
                  opProgressPct !== null
                    ? ({ '--op-pct': `${Math.max(4, opProgressPct)}%` } as React.CSSProperties)
                    : undefined
                }
                aria-hidden="true"
              />
              <span className="c1-op-content">
                <Loader2 size={10} className="c1-op-spin" aria-hidden="true" />
                <span className="c1-op-label">{opLabel}</span>
                <span className="c1-op-pct">
                  {opProgressPct !== null ? `${opProgressPct}%` : '…'}
                </span>
              </span>
              <button
                type="button"
                className="c1-m-op-inline-cancel"
                onClick={handleCancelActiveOps}
                aria-label="Cancel active task"
              >
                <X size={10} />
              </button>
            </div>
          ) : (
            <button
              ref={mobileMetaBtnRef}
              type="button"
              className="c1-m-meta-btn"
              onClick={() => setIsMobileTimingOpen((prev) => !prev)}
              aria-label={`Timing ${bpm} BPM ${meterLabel}${shortKey ? ` ${shortKey}` : ''}`}
              aria-haspopup="dialog"
              aria-expanded={isMobileTimingOpen}
            >
              <span>{bpm} BPM</span>
              <span className="c1-m-meta-dot" aria-hidden="true">
                ·
              </span>
              <span>{meterLabel}</span>
              {shortKey && (
                <>
                  <span className="c1-m-meta-dot" aria-hidden="true">
                    ·
                  </span>
                  <span>{shortKey}</span>
                </>
              )}
              {timingHasLiveIndicator && (
                <span
                  className={metronomeEnabled ? 'c1-dot-cyan' : 'c1-dot-live'}
                  aria-hidden="true"
                />
              )}
            </button>
          )}
        </div>

        <div className="c1-m-hdr-actions">
          <button
            type="button"
            className={`c1-m-hdr-btn c1-m-play-pill ${isPlaying ? 'is-playing' : ''}`}
            onClick={onTogglePlay}
            aria-label={isPlaying ? 'Pause playback' : 'Play arrangement'}
            aria-pressed={isPlaying}
          >
            <span className="c1-m-play-ico" aria-hidden="true">
              {isPlaying ? <Pause size={11} /> : <Play size={11} />}
            </span>
            <span ref={mobileClockRef} className="c1-m-clock">
              {initialClock}
            </span>
          </button>

          {isMobileHeader && <Session />}

          <button
            type="button"
            className="c1-m-hdr-btn c1-m-hdr-sq"
            onClick={onOpenExport}
            aria-label="Export audio or project"
          >
            <Download size={13} />
          </button>

          <button
            ref={mobileMoreBtnRef}
            type="button"
            className={`c1-m-hdr-btn c1-m-hdr-sq ${isMobileMenuOpen ? 'is-open' : ''} ${
              liveConnected ? 'is-live' : ''
            }`}
            onClick={() => setIsMobileMenuOpen((prev) => !prev)}
            aria-label="Project, branches, and transport controls"
            aria-haspopup="menu"
            aria-expanded={isMobileMenuOpen}
          >
            <GitBranch size={13} />
          </button>
        </div>

        <Popover
          open={isMobileTimingOpen}
          onClose={() => setIsMobileTimingOpen(false)}
          anchorRef={mobileMetaBtnRef}
          placement="bottom"
          align="start"
          mobileSheet
          sheetTitle="TIMING & CAPTURE"
          className="c1-m-overflow-sheet"
          role="dialog"
          ariaLabel="Timing and capture settings"
        >
          <div className="c1-timing-bpm-bar">
            <button
              type="button"
              className="c1-btn c1-btn-sm"
              onClick={() => commitBpm(bpm - 5)}
              aria-label="Decrease BPM by 5"
            >
              −5
            </button>
            <button
              type="button"
              className="c1-btn c1-btn-sm"
              onClick={() => commitBpm(bpm - 1)}
              aria-label="Decrease BPM by 1"
            >
              −1
            </button>
            <button
              type="button"
              className="c1-timing-bpm-readout"
              onClick={() => {
                setIsMobileTimingOpen(false);
                setIsTempoOpen(true);
              }}
            >
              <strong>{bpm}</strong>
              <span>BPM</span>
            </button>
            <button
              type="button"
              className="c1-btn c1-btn-sm"
              onClick={() => commitBpm(bpm + 1)}
              aria-label="Increase BPM by 1"
            >
              +1
            </button>
            <button
              type="button"
              className="c1-btn c1-btn-sm"
              onClick={() => commitBpm(bpm + 5)}
              aria-label="Increase BPM by 5"
            >
              +5
            </button>
          </div>
          <div className="c1-m-sheet-grid">
            <button
              type="button"
              className="c1-m-sheet-btn"
              onClick={handleCycleMeter}
            >
              <span>Meter · {meterLabel}</span>
            </button>
            <button
              type="button"
              className={`c1-m-sheet-btn ${snapToGrid ? 'is-green' : ''}`}
              onClick={handleCycleSnap}
            >
              <span>Snap · {snapLabel}</span>
            </button>
            <button
              type="button"
              className={`c1-m-sheet-btn ${loop ? (selection ? 'is-amber' : 'is-cyan') : ''}`}
              onClick={onToggleLoop}
            >
              <Repeat size={14} />
              <span>{loop ? 'Loop · On' : 'Loop'}</span>
            </button>
            <button
              type="button"
              className={`c1-m-sheet-btn ${metronomeEnabled ? 'is-cyan' : ''}`}
              onClick={handleToggleMetronome}
            >
              <MetronomeIcon size={14} />
              <span>{metronomeEnabled ? 'Click · On' : 'Click'}</span>
            </button>
            <button
              type="button"
              className={`c1-m-sheet-btn ${isRecording ? 'is-amber' : ''}`}
              onClick={() => {
                setIsMobileTimingOpen(false);
                void handleToggleRecord();
              }}
            >
              <Circle size={11} fill="currentColor" />
              <span>{isRecording ? 'Stop Rec' : 'Record'}</span>
            </button>
            <button
              type="button"
              className={`c1-m-sheet-btn ${retroBufferedSec > 0 ? 'is-cyan' : ''}`}
              disabled={isCapturingRetro}
              onClick={() => {
                setIsMobileTimingOpen(false);
                void handleCaptureRetrospective();
              }}
            >
              <History size={14} />
              <span>
                {retroBufferedSec > 0 ? `Capture ${Math.min(60, retroBufferedSec)}s` : 'Capture 60s'}
              </span>
            </button>
          </div>
        </Popover>

        <Popover
          open={isMobileMenuOpen}
          onClose={() => setIsMobileMenuOpen(false)}
          anchorRef={mobileMoreBtnRef}
          placement="bottom"
          align="end"
          mobileSheet
          sheetTitle={title}
          className="c1-m-overflow-sheet"
          role="menu"
          ariaLabel="Transport and project controls"
        >
          <div className="c1-m-sheet-grid">
            <button
              type="button"
              role="menuitem"
              className={`c1-m-sheet-btn ${abCompareOriginal ? 'is-amber' : ''}`}
              aria-pressed={abCompareOriginal}
              onClick={() => toggleAbCompare()}
            >
              <span>{abCompareOriginal ? 'A/B · Original' : 'A/B · Compare'}</span>
            </button>
            {onOpenPalette && (
              <button
                type="button"
                role="menuitem"
                className="c1-m-sheet-btn is-cyan"
                onClick={() => {
                  setIsMobileMenuOpen(false);
                  onOpenPalette();
                }}
              >
                <Command size={14} />
                <span>Commands (⌘K)</span>
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              className="c1-m-sheet-btn"
              onClick={() => {
                setIsMobileMenuOpen(false);
                onOpenBranches?.();
              }}
            >
              <GitBranch size={14} />
              <span>Branch · {activeBranch}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className={`c1-m-sheet-btn ${liveConnected ? 'is-green' : ''}`}
              onClick={() => {
                setIsMobileMenuOpen(false);
                onOpenLive?.();
              }}
            >
              <span className={`c1-dot-live ${liveConnected ? '' : 'is-off'}`} />
              <span>{liveConnected && livePeerCount > 1 ? `Live (${livePeerCount})` : 'Live Room'}</span>
            </button>

            <button
              type="button"
              role="menuitem"
              className="c1-m-sheet-btn"
              disabled={!canUndo}
              onClick={() => {
                onUndo?.();
                setIsMobileMenuOpen(false);
              }}
            >
              <Undo2 size={14} />
              <span>Undo</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="c1-m-sheet-btn"
              disabled={!canRedo}
              onClick={() => {
                onRedo?.();
                setIsMobileMenuOpen(false);
              }}
            >
              <Redo2 size={14} />
              <span>Redo</span>
            </button>

            <button
              type="button"
              role="menuitem"
              className={`c1-m-sheet-btn ${isRecording ? 'is-amber' : ''}`}
              onClick={() => {
                setIsMobileMenuOpen(false);
                void handleToggleRecord();
              }}
            >
              <Circle size={11} fill="currentColor" />
              <span>{isRecording ? 'Stop Rec' : 'Record'}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="c1-m-sheet-btn"
              onClick={() => {
                onReturnToZero();
                setIsMobileMenuOpen(false);
              }}
            >
              <SkipBack size={14} />
              <span>To Start</span>
            </button>

            <button
              type="button"
              role="menuitem"
              className="c1-m-sheet-btn is-green"
              onClick={() => {
                setIsMobileMenuOpen(false);
                onOpenExport?.();
              }}
            >
              <Download size={14} />
              <span>Export</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="c1-m-sheet-btn"
              disabled={isReverting}
              onClick={() => {
                setIsMobileMenuOpen(false);
                onRevertAll?.();
              }}
            >
              <RotateCcw size={14} />
              <span>Revert All</span>
            </button>
          </div>
        </Popover>
      </div>
    </header>
  );
};
