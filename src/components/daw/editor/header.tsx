import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  ChevronDown,
  Download,
  GitBranch,
  Pause,
  Play,
  Redo2,
  Repeat,
  RotateCcw,
  SkipBack,
  Square,
  Undo2,
} from 'lucide-react';
import { useGuideOwner, prepareViews } from '@/components/guide/owners';
import { Badge } from '@/components/ui/badge';
import { Popover } from '@/components/ui/popover';
import { Tempo } from '@/components/ui/tempo';
import { Tooltip } from '@/components/ui/tooltip';
import { AccountChip } from '@/components/auth/chip';
import { Session } from '@/components/session/trigger';
import { dawEngine } from '@/lib/daw/engine';
import { dspHost } from '@/lib/daw/host';
import { shortcutLabel } from '@/lib/daw/shortcuts';
import { formatTimecode } from '@/lib/daw/snap';
import { useDawStore } from '@/lib/daw/store';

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
  const parts = trimmed.split(/\s+/);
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
}) => {
  const isPlaying = useDawStore((s) => s.isPlaying);
  const loop = useDawStore((s) => s.loop);
  const duration = useDawStore((s) => s.duration);
  const tracks = useDawStore((s) => s.tracks);
  const selection = useDawStore((s) => s.selection);
  const timeSignature = useDawStore((s) => s.timeSignature);
  const snapToGrid = useDawStore((s) => s.snapToGrid);
  const gridSnap = useDawStore((s) => s.gridSnap);
  const setSnapToGrid = useDawStore((s) => s.setSnapToGrid);
  const setGridSnap = useDawStore((s) => s.setGridSnap);
  const keyScale = useDawStore((s) => s.keyScale);
  const songScore = useDawStore((s) => s.songScore);

  const [isTempoOpen, setIsTempoOpen] = useState(false);
  const [isMeterOpen, setIsMeterOpen] = useState(false);
  const [isSnapOpen, setIsSnapOpen] = useState(false);

  const meterBtnRef = useRef<HTMLButtonElement | null>(null);
  const snapBtnRef = useRef<HTMLButtonElement | null>(null);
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

  const baseTotal = duration > 0 ? duration : fallbackDuration;
  const totalDuration = Math.max(
    baseTotal,
    ...tracks.flatMap((t) => t.clips.map((c) => c.startTime + c.duration)),
  );
  const shortKey = formatShortKey(songScore?.key || keyScale);
  const meterLabel = `${timeSignature[0]}/${timeSignature[1]}`;
  const snapLabel = formatSnapLabel(snapToGrid, gridSnap);
  const initialClock = formatTimecode(useDawStore.getState().playhead, true);
  const totalLabel = formatTimecode(totalDuration, true);

  const handleSelectMeter = (next: [number, number]) => {
    useDawStore.setState({ timeSignature: next });
    dawEngine.setTimeSignature(next[0], next[1]);
    setIsMeterOpen(false);
  };

  const handleSelectSnap = (opt: { id: string; enabled: boolean }) => {
    setSnapToGrid(opt.enabled);
    setGridSnap(opt.id);
    setIsSnapOpen(false);
  };

  return (
    <header className="c1-header" data-guide="editor.header">
      {/* DESKTOP 44PX UNIFIED TRANSPORT BAR */}
      <div className="c1-header-desktop">
        <div className="c1-hdr-left">
          <Tooltip title="Return to Workspace" description="Stop audio and exit editor">
            <button
              type="button"
              data-guide="editor.back"
              className="c1-btn c1-back-btn"
              onClick={onBack}
              aria-label="Return to Workspace"
            >
              <ArrowLeft size={12} />
              <span>BACK</span>
            </button>
          </Tooltip>

          <h1 className="c1-song-title" title={title}>
            {title}
          </h1>

          {shortKey && <span className="c1-key-pill">{shortKey}</span>}

          {activeOpCount > 0 && (
            <Badge variant="secondary" className="c1-op-badge">
              {activeOpCount > 1
                ? `${activeOpCount} TASKS`
                : `${progress !== undefined ? `${progress}%` : 'WORKING'}`}
            </Badge>
          )}
        </div>

        <div className={`c1-hdr-center ${isPlaying ? 'is-playing' : ''}`}>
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
              {isPlaying ? <Pause size={12} /> : <Play size={12} />}
              <span>{isPlaying ? 'PAUSE' : 'PLAY'}</span>
            </button>
          </Tooltip>

          <Tooltip title="Stop" description="Stop and reset playhead">
            <button
              type="button"
              className="c1-btn c1-btn-icon"
              onClick={onStop}
              aria-label="Stop playback"
            >
              <Square size={11} />
            </button>
          </Tooltip>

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

          <div className={`c1-clock ${isPlaying ? 'is-playing' : ''}`} aria-label="Transport time">
            <span ref={desktopClockRef} className="c1-clock-cur">
              {initialClock}
            </span>
            <span className="c1-clock-sep">/</span>
            <span className="c1-clock-tot">{totalLabel}</span>
          </div>

          <Tempo
            bpm={bpm}
            min={bpmMin}
            max={bpmMax}
            open={isTempoOpen}
            onOpenChange={setIsTempoOpen}
            onChange={(nextBpm) => {
              onBpmChange(nextBpm);
              dawEngine.setBpm(nextBpm);
            }}
          />

          <button
            ref={meterBtnRef}
            type="button"
            className="c1-meta-pill"
            onClick={() => setIsMeterOpen((prev) => !prev)}
            aria-haspopup="menu"
            aria-expanded={isMeterOpen}
            aria-label={`Time signature ${meterLabel}`}
          >
            <span>{meterLabel}</span>
            <ChevronDown size={10} className="c1-pill-caret" />
          </button>
          <Popover
            open={isMeterOpen}
            onClose={() => setIsMeterOpen(false)}
            anchorRef={meterBtnRef}
            placement="bottom"
            align="center"
            className="c1-hdr-menu"
            role="menu"
            ariaLabel="Time signature"
          >
            {TIME_SIGNATURES.map(([num, den]) => {
              const label = `${num}/${den}`;
              const active = timeSignature[0] === num && timeSignature[1] === den;
              return (
                <button
                  key={label}
                  type="button"
                  role="menuitemradio"
                  aria-checked={active}
                  className={`c1-hdr-menu-item ${active ? 'active' : ''}`}
                  onClick={() => handleSelectMeter([num, den])}
                >
                  {label}
                </button>
              );
            })}
          </Popover>

          <button
            ref={snapBtnRef}
            type="button"
            className={`c1-meta-pill ${snapToGrid ? 'is-snap-on' : ''}`}
            onClick={() => setIsSnapOpen((prev) => !prev)}
            aria-haspopup="menu"
            aria-expanded={isSnapOpen}
            aria-label={`Grid snap ${snapLabel}`}
          >
            <span className="u">SNAP</span>
            <span>{snapLabel}</span>
            <ChevronDown size={10} className="c1-pill-caret" />
          </button>
          <Popover
            open={isSnapOpen}
            onClose={() => setIsSnapOpen(false)}
            anchorRef={snapBtnRef}
            placement="bottom"
            align="center"
            className="c1-hdr-menu"
            role="menu"
            ariaLabel="Grid snap"
          >
            {SNAP_OPTIONS.map((opt) => {
              const active = opt.enabled ? snapToGrid && gridSnap.toLowerCase() === opt.id : !snapToGrid;
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={active}
                  className={`c1-hdr-menu-item ${active ? 'active' : ''}`}
                  onClick={() => handleSelectSnap(opt)}
                >
                  {opt.label}
                </button>
              );
            })}
          </Popover>
        </div>

        <div className="c1-hdr-right">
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

          <Tooltip title="Revert All" description="Reset all uncommitted edits back to original">
            <button
              type="button"
              className="c1-btn c1-btn-sm"
              disabled={isReverting}
              onClick={onRevertAll}
              aria-label="Revert All"
            >
              <RotateCcw size={11} />
              <span>Revert All</span>
            </button>
          </Tooltip>

          <span className="c1-hdr-div" aria-hidden="true" />

          <Tooltip title="Versions & Branches" description="Branches, snapshots, and revert controls">
            <button
              type="button"
              data-guide="board.commit"
              className="c1-btn c1-btn-sm"
              onClick={onOpenBranches}
              aria-label={`Branch ${activeBranch}`}
            >
              <GitBranch size={11} />
              <span>{activeBranch}</span>
            </button>
          </Tooltip>

          <Tooltip
            title="Live Session"
            description={liveConnected ? `${livePeerCount} online in room` : 'Collaborate live'}
          >
            <button
              type="button"
              className={`c1-btn c1-btn-sm ${liveConnected ? 'c1-btn-green' : ''}`}
              onClick={onOpenLive}
              aria-label="Live collaboration room"
              aria-pressed={liveConnected}
            >
              <span className={`c1-dot-live ${liveConnected ? '' : 'is-off'}`} />
              <span>{liveConnected && livePeerCount > 1 ? `Live ${livePeerCount}` : 'Live'}</span>
            </button>
          </Tooltip>

          <Tooltip title="Export" description="WAV, FLAC, MP3, DAWproject, MIDI, MusicXML">
            <button
              type="button"
              className="c1-btn c1-btn-sm"
              onClick={onOpenExport}
              aria-label="Export audio or project"
            >
              <Download size={11} />
              <span>Export</span>
            </button>
          </Tooltip>

          <Session />
          <AccountChip />
        </div>
      </div>

      {/* MOBILE SINGLE-ROW 48PX COMPACT HEADER */}
      <div className="c1-header-mobile">
        <button
          type="button"
          className="c1-btn c1-btn-icon c1-m-icon"
          onClick={onBack}
          aria-label="Return to Workspace"
        >
          <ArrowLeft size={14} />
        </button>

        <div className="c1-m-title-col">
          <div className="c1-m-title">{title}</div>
          <div className="c1-m-sub">
            {bpm} BPM · {meterLabel}
            {shortKey ? ` · ${shortKey}` : ''}
          </div>
        </div>

        <div className={`c1-m-transport ${isPlaying ? 'is-playing' : ''}`}>
          <button
            type="button"
            className={`c1-m-play-btn ${isPlaying ? 'active' : ''}`}
            onClick={onTogglePlay}
            aria-label={isPlaying ? 'Pause' : 'Play'}
          >
            {isPlaying ? <Pause size={12} /> : <Play size={12} />}
          </button>
          <span ref={mobileClockRef} className="c1-m-clock">
            {initialClock}
          </span>
        </div>

        <button
          type="button"
          className="c1-btn c1-btn-icon c1-m-icon"
          onClick={onOpenExport}
          aria-label="Export"
        >
          <Download size={13} />
        </button>

        <button
          type="button"
          className="c1-btn c1-btn-icon c1-m-icon"
          onClick={onOpenBranches}
          aria-label="Versions and Live room"
        >
          <GitBranch size={13} />
        </button>
      </div>
    </header>
  );
};
