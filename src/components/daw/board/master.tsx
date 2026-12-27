import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Camera,
  Check,
  ChevronDown,
  ChevronUp,
  Layers,
  Play,
  RotateCcw,
  Square,
  Trash2,
} from 'lucide-react';
import { toast } from 'sonner';
import { sanitizeUiError } from '@/lib/api/errors';
import { tokenAlpha, tokenColor } from '@/components/daw/theme';
import { Tooltip } from '@/components/ui/tooltip';
import type { Viewport } from '@/components/wave/geometry';
import { useSize } from '@/hooks/use-viewport';
import { dawEngine } from '@/lib/daw/engine';
import { automationValueToNorm, dspHost, volumeToAutomationNorm } from '@/lib/daw/host';
import { formatTimecode, secondsPerBar } from '@/lib/daw/snap';
import { useDawStore } from '@/lib/daw/store';
import { applyScopedTrackParam } from '@/lib/daw/store/scope';
import { getActiveSectionSelection, readScopedTrackMixer } from '@/lib/daw/window';
import type { MasterSegment } from '@/lib/daw/takes';
import {
  VOLUME_BOUNDS,
  type AutomationLane,
  type DAWClip,
  type DAWTrack,
  type SpectralMode,
  type Take,
} from '@/lib/daw/types';
import type { Song } from '@/lib/schema';
import { StageWave, type SpectralDraft, type StageTool } from '../clip/clip';
import { TrackMeter } from './chrome';
import {
  AutomationControls,
  ClipDragBars,
  ExtractedSelector,
  MasterDents,
  TakeCompStrip,
  clearNonMasterSolos,
  linearToLogSlider,
  logSliderToLinear,
  readTrackParamNorm,
  useTrackAutoPassMode,
  type AutomationTargetOption,
  type ClipDragState,
  type ExtractedTakeDrag,
} from './overlays';

function formatGainDb(linear: number): string {
  if (!(linear > 0.001)) return '-∞ dB';
  const db = 20 * Math.log10(linear);
  if (Math.abs(db) < 0.05) return '0.0 dB';
  return `${db > 0 ? '+' : ''}${db.toFixed(1)} dB`;
}

function formatPanShort(pan: number): string {
  if (Math.abs(pan) < 0.03) return 'C';
  const pct = Math.round(Math.abs(pan) * 50);
  return pan < 0 ? `L${pct}` : `R${pct}`;
}

export interface MasterStageProps {
  song: Song;
  masterTrack: DAWTrack | undefined;
  liveMasterClips: readonly DAWClip[] | undefined;
  masterSegments: MasterSegment[];
  masterLanes: DAWTrack[];
  mountableLanes: readonly DAWTrack[];
  masterRemixTakes: readonly Take[];
  allExtractedTakes: readonly Take[];
  activeExtractedTake: Take | null;
  overlays: readonly DAWTrack[];
  highlighted: string[];
  selectedTrackId: string;
  duration: number;
  totalDuration: number;
  viewStart: number;
  viewEnd: number;
  laneWidth: number;
  laneViewport: Viewport;
  isSingleTrack: boolean;
  isMasterFocused: boolean;
  isCompactPro?: boolean;
  isAutoExpanded?: boolean;
  spectralMode: SpectralMode;
  stageTool?: StageTool;
  automationLane: AutomationLane | null;
  activeAutoParam?: string;
  onSelectAutoTarget?: (trackId: string, target: AutomationTargetOption) => void;
  spectralDraft?: SpectralDraft | null;
  spectralRevision?: number;
  combHarmonics?: number;
  onSpectralDraftChange?: (draft: SpectralDraft | null) => void;
  onSpectralApplied?: () => void;
  masterExpanded: boolean;
  hasExtractedStems: boolean;
  isSeparating: boolean;
  isMasterPlaying: boolean;
  isManualSelection: boolean;
  selectionMatchesTake: boolean;
  hasMasterLocalEdits: boolean;
  hasNonOriginalActiveTake: boolean;
  canRevertMaster: boolean;
  mergeableMountedIds: string[];
  drag: ExtractedTakeDrag | null;
  clipDrag: ClipDragState | null;
  addLaneTrigger?: React.ReactNode;
  utilities?: React.ReactNode;
  onSelectTrack?: (trackId: string) => void;
  onIsolateStems?: () => void;
  onToggleMasterExpanded: () => void;
  onExpandMaster: () => void;
  onEditSection?: () => void;
  onViewportChange: (viewport: Viewport) => void;
  onZoomWheel?: (deltaY: number, anchorRatio: number) => void;
  onDragChange: (drag: ExtractedTakeDrag | null) => void;
  onClipDragChange: (drag: ClipDragState | null) => void;
  onFocusDent: (take: Take, overlayTrack: DAWTrack | undefined) => void;
  onSelectActiveExtracted: (takeId: string | null | false) => void;
  onToggleAutoMode?: (trackId: string) => void;
}

export const MasterStage: React.FC<MasterStageProps> = ({
  song,
  masterTrack,
  liveMasterClips,
  masterLanes,
  masterRemixTakes,
  allExtractedTakes,
  activeExtractedTake,
  overlays,
  selectedTrackId,
  duration,
  totalDuration,
  viewStart,
  viewEnd,
  laneWidth,
  laneViewport,
  isSingleTrack,
  isMasterFocused,
  isCompactPro = false,
  isAutoExpanded = false,
  spectralMode,
  stageTool = 'select',
  automationLane,
  activeAutoParam = 'volume',
  onSelectAutoTarget,
  spectralDraft,
  spectralRevision = 0,
  combHarmonics = 8,
  onSpectralDraftChange,
  onSpectralApplied,
  isMasterPlaying,
  selectionMatchesTake,
  hasMasterLocalEdits,
  hasNonOriginalActiveTake,
  canRevertMaster,
  mergeableMountedIds,
  drag,
  clipDrag,
  onSelectTrack,
  onZoomWheel,
  onDragChange,
  onClipDragChange,
  onFocusDent,
  onSelectActiveExtracted,
}) => {
  const bpm = useDawStore((s) => s.bpm);
  const timeSignature = useDawStore((s) => s.timeSignature);
  const selection = useDawStore((s) => s.selection);
  const automationLanes = useDawStore((s) => s.automationLanes);
  const pendingTake = useDawStore((s) => s.pendingTake);
  const isPlaying = useDawStore((s) => s.isPlaying);
  const monoMaster = useDawStore((s) => s.monoMaster);
  const controlRoom = useDawStore((s) => s.controlRoom);
  const setMonoMaster = useDawStore((s) => s.setMonoMaster);
  const setSelectedTrackId = useDawStore((s) => s.setSelectedTrackId);
  const updateTrackMixer = useDawStore((s) => s.updateTrackMixer);
  const updateTrackBus = useDawStore((s) => s.updateTrackBus);
  const selectMasterVersion = useDawStore((s) => s.selectMasterVersion);
  const resetMasterEdits = useDawStore((s) => s.resetMasterEdits);
  const revertToOriginalMaster = useDawStore((s) => s.revertToOriginalMaster);
  const activateTake = useDawStore((s) => s.activateTake);
  const deleteTake = useDawStore((s) => s.deleteTake);
  const mergeTakes = useDawStore((s) => s.mergeTakes);
  const setAutomationPoint = useDawStore((s) => s.setAutomationPoint);
  const trimAutomationLane = useDawStore((s) => s.trimAutomationLane);
  const captureAutomationSnapshot = useDawStore((s) => s.captureAutomationSnapshot);
  const toggleTakeLanes = useDawStore((s) => s.toggleTakeLanes);

  const passMode = useTrackAutoPassMode('master');
  const [passVol, setPassVol] = useState<number | null>(null);
  const [passPan, setPassPan] = useState<number | null>(null);
  const prevPassModeRef = useRef(passMode);

  useEffect(() => {
    const prev = prevPassModeRef.current;
    prevPassModeRef.current = passMode;
    if (prev !== passMode) {
      if (prev === 'preview' && (passVol !== null || passPan !== null)) {
        const stored = useDawStore.getState().tracks.find((t) => t.id === 'master');
        dawEngine.updateTrackMixer('master', {
          volume: stored?.volume ?? VOLUME_BOUNDS.default,
          pan: stored?.pan ?? 0,
        });
      }
      setPassVol(null);
      setPassPan(null);
    }
  }, [passMode, passVol, passPan]);

  const laneRef = useRef<HTMLDivElement | null>(null);
  const { width: ownLaneWidth, height: ownLaneHeight } = useSize(laneRef);
  const effectiveLaneWidth = ownLaneWidth || laneWidth;
  const shouldSplitStereo =
    (isSingleTrack || !isCompactPro) &&
    effectiveLaneWidth > 768 &&
    (ownLaneHeight === 0 || ownLaneHeight >= 132);

  const touchStateRef = useRef<{
    param: string;
    baselineNorm: number;
    baselineRaw: number;
    baselineTrimDb: number;
    lastNorm: number;
    active: boolean;
  } | null>(null);
  const latchValueRef = useRef<{ param: string; norm: number } | null>(null);

  const activeSectionWin = getActiveSectionSelection(selection, duration);
  const scopedMasterMixer = useMemo(
    () => readScopedTrackMixer(masterTrack, automationLanes, selection, duration),
    [masterTrack, automationLanes, selection, duration],
  );
  const storedVolVal = scopedMasterMixer.volume;
  const storedPanVal = scopedMasterMixer.pan;
  const volVal = !activeSectionWin && isAutoExpanded && passMode !== null && passVol !== null ? passVol : storedVolVal;
  const panVal = !activeSectionWin && isAutoExpanded && passMode !== null && passPan !== null ? passPan : storedPanVal;
  const bus = masterTrack?.bus;
  const isMono = Boolean(monoMaster || controlRoom.checkMode === 'mono');
  const isInverted = Boolean(bus?.polarity);
  const volLogPos = linearToLogSlider(volVal);
  const volPct = Math.max(0, Math.min(100, volLogPos * 100));
  const panPct = Math.max(0, Math.min(100, ((panVal + 1) / 2) * 100));
  const dbLabel = formatGainDb(volVal);
  const mintColor = useMemo(() => tokenColor('--mint'), []);
  const mintPeakColor = useMemo(() => tokenAlpha('--mint', 0.55), []);

  const masterTakeLaneCount =
    masterTrack?.takeLanes && masterTrack.takeLanes.length > 0
      ? masterTrack.takeLanes.length
      : masterRemixTakes.length > 0
        ? masterRemixTakes.length + 1
        : 0;
  const hasMasterTakeComping = masterTakeLaneCount > 0;

  const toggleMasterMono = () => {
    setMonoMaster(!isMono);
  };

  const safeSpan = Math.max(0.01, viewEnd - viewStart);
  const selGeometry = useMemo(() => {
    if (!selection || selection.end <= selection.start + 0.05) return null;
    const leftPct = Math.max(0, Math.min(100, ((selection.start - viewStart) / safeSpan) * 100));
    const rightPct = Math.max(0, Math.min(100, ((selection.end - viewStart) / safeSpan) * 100));
    const widthPct = Math.max(0, rightPct - leftPct);
    if (widthPct <= 0.1) return null;
    const secLen = selection.end - selection.start;
    const barLen = secondsPerBar(bpm, timeSignature);
    const bars = Math.max(1, Math.round(secLen / Math.max(0.1, barLen)));
    return {
      leftPct,
      widthPct,
      rangeText: `${formatTimecode(selection.start, false)} – ${formatTimecode(selection.end, false)}`,
      durText: `${secLen.toFixed(1)}s`,
      barsText: `${bars} BAR${bars === 1 ? '' : 'S'}`,
    };
  }, [selection, viewStart, safeSpan, bpm, timeSignature]);

  const handleSelectMaster = () => {
    setSelectedTrackId('master');
    onSelectTrack?.('master');
    clearNonMasterSolos();
    if (dawEngine.audition.auditionTrackId) {
      dawEngine.clearAuditionFilter();
    }
  };

  const playMaster = (seekSec?: number) => {
    handleSelectMaster();
    if (seekSec !== undefined) {
      useDawStore.getState().setPlayhead(seekSec, true);
    }
    void dawEngine
      .switchToMaster(seekSec)
      .catch((error: unknown) =>
        toast.error(sanitizeUiError(error, 'Could not play the arrangement')),
      );
  };

  const handleToggleMasterPlay = (e: React.MouseEvent) => {
    e.stopPropagation();
    handleSelectMaster();
    if (isMasterPlaying) {
      dawEngine.pauseTransport();
      return;
    }
    const st = useDawStore.getState();
    const sel =
      st.selection && st.selection.end > st.selection.start + 0.05 ? st.selection : null;
    if (sel) {
      const cur = dawEngine.getCurrentTime();
      const insideSelection = cur >= sel.start - 0.05 && cur < sel.end - 0.1;
      if (!insideSelection) {
        st.setPlayhead(sel.start, true);
      }
      if (st.loop) {
        dawEngine.setLoop(true, sel.start, sel.end);
      }
      void dawEngine.audition
        .auditionSelection(sel.start, sel.end, 'master', st.loop, true)
        .catch((error: unknown) =>
          toast.error(sanitizeUiError(error, 'Could not play the arrangement')),
        );
      return;
    }
    void dawEngine
      .switchToMaster()
      .catch((error: unknown) =>
        toast.error(sanitizeUiError(error, 'Could not play the arrangement')),
      );
  };

  const autoMode = masterTrack?.autoMode ?? automationLane?.mode ?? 'read';

  const currentAutoTime = () =>
    Number((dspHost.getPlayhead() || useDawStore.getState().playhead || 0).toFixed(3));

  const writeAutoPoint = (param: string, norm: number) => {
    setAutomationPoint('master', param, {
      time: currentAutoTime(),
      value: Number(Math.max(0, Math.min(1, norm)).toFixed(3)),
    });
  };

  // Continuous Latch / Write pass while transport plays (covers volume, pan, bus, sends, spatial & devices)
  useEffect(() => {
    if (!isPlaying || passMode !== null) {
      latchValueRef.current = null;
      return;
    }
    if (!isAutoExpanded || (autoMode !== 'write' && autoMode !== 'latch')) return;
    const intervalId = window.setInterval(() => {
      const state = useDawStore.getState();
      if (!state.isPlaying) return;
      const mst = state.tracks.find((t) => t.id === 'master');
      if (!mst) return;
      if (autoMode === 'latch') {
        const latched = latchValueRef.current;
        if (latched) writeAutoPoint(latched.param, latched.norm);
        return;
      }
      const targetParam = activeAutoParam || 'volume';
      const norm = readTrackParamNorm(mst, targetParam);
      writeAutoPoint(targetParam, norm);
    }, 90);
    return () => window.clearInterval(intervalId);
  }, [isPlaying, passMode, isAutoExpanded, autoMode, activeAutoParam]);

  const handleAutoGestureStart = (param: string, baselineNorm: number, baselineRaw: number) => {
    const curTrimDb = Number.isFinite(automationLane?.trimDb)
      ? Number(automationLane!.trimDb)
      : Number(((automationLane?.trimOffset ?? 0) * 24).toFixed(1));
    touchStateRef.current = {
      param,
      baselineNorm,
      baselineRaw,
      baselineTrimDb: curTrimDb,
      lastNorm: baselineNorm,
      active: true,
    };
    if (
      isAutoExpanded &&
      passMode === null &&
      (autoMode === 'touch' || autoMode === 'latch' || autoMode === 'write')
    ) {
      writeAutoPoint(param, baselineNorm);
    }
  };

  const handleAutoGestureEnd = () => {
    const touch = touchStateRef.current;
    touchStateRef.current = null;
    if (passMode === 'trim') {
      setPassVol(null);
      setPassPan(null);
      return;
    }
    if (!touch || !isAutoExpanded || passMode !== null) return;
    if (autoMode === 'touch') {
      const tSec = Number((currentAutoTime() + 0.08).toFixed(3));
      setAutomationPoint('master', touch.param, {
        time: tSec,
        value: Number(touch.baselineNorm.toFixed(3)),
      });
    } else if (autoMode === 'latch') {
      latchValueRef.current = { param: touch.param, norm: touch.lastNorm };
    }
  };

  const handleCaptureMasterAuto = (e?: React.MouseEvent) => {
    e?.stopPropagation();
    if (passMode === 'preview' && (passVol !== null || passPan !== null)) {
      updateTrackMixer('master', {
        ...(passVol !== null ? { volume: passVol } : {}),
        ...(passPan !== null ? { pan: passPan } : {}),
      });
      setPassVol(null);
      setPassPan(null);
    }
    const tSec = currentAutoTime();
    captureAutomationSnapshot('master', tSec);
    toast.success(`Captured Master automation at ${formatTimecode(tSec, false)}`);
  };

  const handleMasterVolumeChange = (next: number) => {
    if (isAutoExpanded && passMode === 'preview') {
      setPassVol(next);
      dawEngine.updateTrackMixer('master', { volume: next });
      return;
    }
    if (isAutoExpanded && passMode === 'trim') {
      setPassVol(next);
      const base = Math.max(0.002, touchStateRef.current?.baselineRaw ?? storedVolVal);
      const baseTrim =
        touchStateRef.current?.baselineTrimDb ??
        (Number.isFinite(automationLane?.trimDb)
          ? Number(automationLane!.trimDb)
          : Number(((automationLane?.trimOffset ?? 0) * 24).toFixed(1)));
      const cur = Math.max(0.002, next);
      const deltaDb = 20 * Math.log10(cur / base);
      const nextTrim = Math.max(-24, Math.min(24, Number((baseTrim + deltaDb).toFixed(1))));
      trimAutomationLane('master', activeAutoParam || 'volume', nextTrim);
      return;
    }
    if ((!isAutoExpanded || autoMode === 'read') && activeSectionWin) {
      applyScopedTrackParam('master', 'volume', next);
      return;
    }

    updateTrackMixer('master', { volume: next });
    const norm = volumeToAutomationNorm(next);
    if (touchStateRef.current?.param === 'volume') {
      touchStateRef.current.lastNorm = norm;
    }
    if (isAutoExpanded) {
      if (autoMode === 'write' || autoMode === 'touch' || autoMode === 'latch') {
        writeAutoPoint('volume', norm);
        if (autoMode === 'latch') latchValueRef.current = { param: 'volume', norm };
      } else if (autoMode === 'read' && isPlaying && touchStateRef.current?.active) {
        dawEngine.updateTrackMixer('master', { volume: next });
      }
    }
  };

  const handleMasterPanChange = (nextPan: number) => {
    if (isAutoExpanded && passMode === 'preview') {
      setPassPan(nextPan);
      dawEngine.updateTrackMixer('master', { pan: nextPan });
      return;
    }
    if (isAutoExpanded && passMode === 'trim') {
      setPassPan(nextPan);
      const baseRaw = touchStateRef.current?.baselineRaw ?? storedPanVal;
      const baseTrim =
        touchStateRef.current?.baselineTrimDb ??
        (Number.isFinite(automationLane?.trimDb)
          ? Number(automationLane!.trimDb)
          : Number(((automationLane?.trimOffset ?? 0) * 24).toFixed(1)));
      const delta = (nextPan - baseRaw) * 12;
      const nextTrim = Math.max(-24, Math.min(24, Number((baseTrim + delta).toFixed(1))));
      trimAutomationLane('master', activeAutoParam || 'pan', nextTrim);
      return;
    }

    if ((!isAutoExpanded || autoMode === 'read') && activeSectionWin) {
      applyScopedTrackParam('master', 'pan', nextPan);
      return;
    }

    updateTrackMixer('master', { pan: nextPan });
    const norm = automationValueToNorm('pan', nextPan);
    if (touchStateRef.current?.param === 'pan') {
      touchStateRef.current.lastNorm = norm;
    }
    if (isAutoExpanded && (autoMode === 'write' || autoMode === 'touch' || autoMode === 'latch')) {
      writeAutoPoint('pan', norm);
      if (autoMode === 'latch') latchValueRef.current = { param: 'pan', norm };
    }
  };

  const safeTotal = Math.max(0.01, totalDuration);
  const zoomOverlayStyle = useMemo<React.CSSProperties>(() => {
    const scale = safeTotal / safeSpan;
    const offsetPct = -(viewStart / safeSpan) * 100;
    return {
      left: `${offsetPct}%`,
      width: `${scale * 100}%`,
    };
  }, [safeTotal, safeSpan, viewStart]);

  return (
    <>
      <div
        data-track-id="master"
        data-selected={isMasterFocused ? 'true' : 'false'}
        className={`c1-track-lane c1-lane-master ${isSingleTrack ? 'is-single-track' : 'is-multi-track'} ${
          isMasterFocused ? 'is-focused' : ''
        } ${isCompactPro ? 'is-compact-pro' : ''} ${isAutoExpanded ? 'is-auto-expanded' : ''}`}
        style={
          {
            '--lane-color': 'var(--mint)',
            ...(isSingleTrack && isAutoExpanded ? { flexBasis: 'auto' } : {}),
          } as React.CSSProperties
        }
        onClick={(e) => {
          if ((e.target as HTMLElement | null)?.closest('.c1-lane-wave-area')) return;
          handleSelectMaster();
        }}
      >
        {/* MOBILE 1-TRACK INLINE HEADER BAR (shown <= 768px in single-track mode) */}
        {isSingleTrack && (
          <div className="c1-m-master-bar">
            <div className="c1-m-master-bar-left">
              <button
                type="button"
                className="c1-stem-badge is-mst"
                aria-label="Play Master"
                onClick={(e) => {
                  e.stopPropagation();
                  playMaster();
                }}
              >
                MST
              </button>
              <span className={`c1-lane-db ${volVal >= 1 ? 'is-pos' : ''}`}>{dbLabel.replace(' ', '')}</span>
            </div>
            {selGeometry ? (
              <span className="c1-m-sel-readout">{selGeometry.rangeText}</span>
            ) : (
              <div className="c1-m-master-meter">
                <TrackMeter trackId="master" stereo />
              </div>
            )}
            <div className="c1-m-master-bar-right">
              {hasMasterTakeComping && (
                <button
                  type="button"
                  className={`c1-msr-btn ${masterTrack?.takeLanesExpanded ? 'is-cyan' : ''}`}
                  aria-expanded={Boolean(masterTrack?.takeLanesExpanded)}
                  aria-label={`Toggle Master takes (${masterTakeLaneCount} takes)`}
                  onClick={(e) => {
                    e.stopPropagation();
                    handleSelectMaster();
                    toggleTakeLanes('master');
                  }}
                >
                  T{masterTakeLaneCount}
                </button>
              )}
              <Tooltip
                title={masterTrack?.muted ? 'Unmute Master' : 'Mute Master'}
                description="Toggle Master audio output"
              >
                <button
                  type="button"
                  className={`c1-msr-btn ${masterTrack?.muted ? 'm-on' : ''}`}
                  aria-label={masterTrack?.muted ? 'Unmute Master' : 'Mute Master'}
                  aria-pressed={Boolean(masterTrack?.muted)}
                  onClick={(e) => {
                    e.stopPropagation();
                    handleSelectMaster();
                    updateTrackMixer('master', { muted: !masterTrack?.muted });
                  }}
                >
                  M
                </button>
              </Tooltip>
              <Tooltip
                title={masterTrack?.solo ? 'Unsolo Master' : 'Solo Master'}
                description="Solo Master output"
              >
                <button
                  type="button"
                  className={`c1-msr-btn ${masterTrack?.solo ? 's-on' : ''}`}
                  aria-label={masterTrack?.solo ? 'Unsolo Master' : 'Solo Master'}
                  aria-pressed={Boolean(masterTrack?.solo)}
                  onClick={(e) => {
                    e.stopPropagation();
                    handleSelectMaster();
                    updateTrackMixer('master', { solo: !masterTrack?.solo });
                  }}
                >
                  S
                </button>
              </Tooltip>
              <Tooltip
                title={isMono ? 'Mono Sum Active' : 'Sum to Mono'}
                description="Sum Master output to mono"
              >
                <button
                  type="button"
                  className={`c1-msr-btn ${isMono ? 'is-cyan' : ''}`}
                  aria-label={isMono ? 'Switch to Stereo' : 'Sum to Mono'}
                  aria-pressed={isMono}
                  onClick={(e) => {
                    e.stopPropagation();
                    handleSelectMaster();
                    toggleMasterMono();
                  }}
                >
                  Σ
                </button>
              </Tooltip>
              <Tooltip title="Invert Polarity" description="Invert Master phase by 180°">
                <button
                  type="button"
                  className={`c1-msr-btn ${isInverted ? 'is-amber' : ''}`}
                  aria-label="Invert Master Polarity"
                  aria-pressed={isInverted}
                  onClick={(e) => {
                    e.stopPropagation();
                    handleSelectMaster();
                    updateTrackBus('master', { polarity: !isInverted });
                  }}
                >
                  Ø
                </button>
              </Tooltip>
            </div>
          </div>
        )}

        {isAutoExpanded && onSelectAutoTarget && (
          <div className="c1-m-auto-bar" onClick={(e) => e.stopPropagation()}>
            <AutomationControls
              trackId="master"
              track={masterTrack}
              lane={automationLane}
              activeParam={activeAutoParam}
              onSelectTarget={(target) => onSelectAutoTarget('master', target)}
            />
            <Tooltip title="Capture Automation (Shift+A)" description="Snapshot current Master controls at the playhead">
              <button
                type="button"
                className="c1-btn c1-btn-xs c1-btn-cyan c1-capture-auto-btn"
                onClick={handleCaptureMasterAuto}
              >
                <Camera size={10} />
                <span>CAPTURE</span>
              </button>
            </Tooltip>
          </div>
        )}

        {/* LEFT TRACK HEADER */}
        <div
          className="c1-lane-hdr"
          style={
            isSingleTrack && isAutoExpanded
              ? { padding: '5px 10px', gap: '4px' }
              : undefined
          }
        >
          {isCompactPro ? (
            <div className="c1-compact-pro-row">
              <div className="c1-lane-id">
                <Tooltip title="Master" description={`${song.title} · Click to select Master`}>
                  <button
                    type="button"
                    data-guide="board.master-focus"
                    className="c1-stem-badge is-mst"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleSelectMaster();
                    }}
                  >
                    MST
                  </button>
                </Tooltip>
                <span className="c1-stem-name">Master</span>
              </div>
              <div className="c1-msr-row">
                <span className="c1-lane-db">{dbLabel.replace(' ', '')}</span>
                <Tooltip
                  title={masterTrack?.muted ? 'Unmute Master' : 'Mute Master'}
                  description="Toggle Master audio output"
                >
                  <button
                    type="button"
                    className={`c1-msr-btn ${masterTrack?.muted ? 'm-on' : ''}`}
                    aria-label={masterTrack?.muted ? 'Unmute Master' : 'Mute Master'}
                    aria-pressed={Boolean(masterTrack?.muted)}
                    onClick={(e) => {
                      e.stopPropagation();
                      handleSelectMaster();
                      updateTrackMixer('master', { muted: !masterTrack?.muted });
                    }}
                  >
                    M
                  </button>
                </Tooltip>
                <Tooltip
                  title={masterTrack?.solo ? 'Unsolo Master' : 'Solo Master'}
                  description="Solo Master output"
                >
                  <button
                    type="button"
                    className={`c1-msr-btn ${masterTrack?.solo ? 's-on' : ''}`}
                    aria-label={masterTrack?.solo ? 'Unsolo Master' : 'Solo Master'}
                    aria-pressed={Boolean(masterTrack?.solo)}
                    onClick={(e) => {
                      e.stopPropagation();
                      handleSelectMaster();
                      updateTrackMixer('master', { solo: !masterTrack?.solo });
                    }}
                  >
                    S
                  </button>
                </Tooltip>
                <span className="c1-desktop-only c1-compact-msr-extra">
                  <Tooltip title={isMono ? 'Mono Active' : 'Mono Sum (Σ)'} description="Toggle Master mono sum">
                    <button
                      type="button"
                      className={`c1-msr-btn ${isMono ? 'is-cyan' : ''}`}
                      aria-label={isMono ? 'Switch to Stereo' : 'Sum to Mono'}
                      aria-pressed={isMono}
                      onClick={(e) => {
                        e.stopPropagation();
                        handleSelectMaster();
                        toggleMasterMono();
                      }}
                    >
                      Σ
                    </button>
                  </Tooltip>
                  <Tooltip title="Invert Polarity (Ø)" description="Invert Master phase by 180°">
                    <button
                      type="button"
                      className={`c1-msr-btn ${isInverted ? 'is-amber' : ''}`}
                      aria-label="Invert Master Polarity"
                      aria-pressed={isInverted}
                      onClick={(e) => {
                        e.stopPropagation();
                        handleSelectMaster();
                        updateTrackBus('master', { polarity: !isInverted });
                      }}
                    >
                      Ø
                    </button>
                  </Tooltip>
                </span>
              </div>
            </div>
          ) : (
            <>
              <div className="c1-lane-hdr-top">
                <div className="c1-lane-id">
                  <Tooltip title="Master" description={`${song.title} · Click to select Master`}>
                    <button
                      type="button"
                      data-guide="board.master-focus"
                      className="c1-stem-badge is-mst"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleSelectMaster();
                      }}
                    >
                      MST
                    </button>
                  </Tooltip>
                  <span className="c1-stem-name">
                    {isSingleTrack && !hasMasterTakeComping ? 'Master Stereo' : 'Master'}
                  </span>
                </div>
                <div className="c1-lane-top-right">
                  {hasMasterTakeComping && (
                    <Tooltip
                      title="Master Version Comping"
                      description="Expand inline version lanes strictly inside Master flow"
                    >
                      <button
                        type="button"
                        className={`c1-takes-toggle-pill ${masterTrack?.takeLanesExpanded ? 'active' : ''}`}
                        aria-expanded={Boolean(masterTrack?.takeLanesExpanded)}
                        aria-label={`Toggle version comp lanes for Master (${masterTakeLaneCount} versions)`}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleSelectMaster();
                          toggleTakeLanes('master');
                        }}
                      >
                        <span className="c1-desktop-only">COMP ({masterTakeLaneCount})</span>
                        <span className="c1-mobile-only">C{masterTakeLaneCount}</span>
                        {masterTrack?.takeLanesExpanded ? (
                          <ChevronUp size={9} />
                        ) : (
                          <ChevronDown size={9} />
                        )}
                      </button>
                    </Tooltip>
                  )}
                  {!isSingleTrack && (
                    <div className="c1-lane-micro-actions" onClick={(e) => e.stopPropagation()}>
                      <Tooltip
                        title={isMasterPlaying ? 'Stop Master' : 'Play Master'}
                        description={
                          isMasterPlaying ? 'Pause Master playback' : 'Play full Master arrangement'
                        }
                      >
                        <button
                          type="button"
                          className={`c1-micro-icon-btn ${isMasterPlaying ? 'is-green' : ''}`}
                          aria-label={isMasterPlaying ? 'Stop Master' : 'Play Master'}
                          onClick={handleToggleMasterPlay}
                        >
                          {isMasterPlaying ? <Square size={9} /> : <Play size={9} />}
                        </button>
                      </Tooltip>
                    </div>
                  )}
                  <span className={`c1-lane-db ${volVal >= 1 ? 'is-pos' : ''}`}>
                    {isSingleTrack ? dbLabel : dbLabel.replace(' ', '')}
                  </span>
                </div>
              </div>

              {isSingleTrack ? (
                <>
                  <div className="c1-mst-controls">
                    <div className="c1-mst-slider-row">
                      <span className="c1-mst-lbl">VOL</span>
                      <div className="c1-range-wrap" style={{ '--accent-color': 'var(--accent)' } as React.CSSProperties}>
                        <div className="c1-slider-track">
                          <div className="c1-slider-fill" style={{ width: `${volPct}%` }} />
                          <div className="c1-slider-thumb" style={{ left: `${volPct}%` }} />
                        </div>
                        <Tooltip
                          title={activeSectionWin ? 'Section Volume' : 'Master Volume'}
                          description={`${dbLabel} · Double-click to reset to 0 dB`}
                        >
                          <input
                            type="range"
                            name="master-volume"
                            aria-label={activeSectionWin ? 'Master Section Volume' : 'Master Volume'}
                            className="c1-range-input"
                            min={0}
                            max={1}
                            step={0.005}
                            value={volLogPos}
                            onPointerDown={() => {
                              handleSelectMaster();
                              handleAutoGestureStart('volume', volumeToAutomationNorm(volVal), volVal);
                            }}
                            onPointerUp={handleAutoGestureEnd}
                            onPointerCancel={handleAutoGestureEnd}
                            onClick={(e) => e.stopPropagation()}
                            onDoubleClick={() => handleMasterVolumeChange(VOLUME_BOUNDS.default)}
                            onChange={(e) => handleMasterVolumeChange(logSliderToLinear(parseFloat(e.target.value)))}
                          />
                        </Tooltip>
                      </div>
                    </div>

                    <div className="c1-mst-slider-row">
                      <span className="c1-mst-lbl">L/R</span>
                      <TrackMeter trackId="master" stereo />
                    </div>

                    <div className="c1-mst-slider-row">
                      <span className="c1-mst-lbl">PAN</span>
                      <div className="c1-range-wrap" style={{ '--accent-color': 'var(--mint)' } as React.CSSProperties}>
                        <div className="c1-slider-track">
                          <div className="c1-slider-thumb sq" style={{ left: `${panPct}%` }} />
                        </div>
                        <Tooltip
                          title="Master Pan"
                          description={`${formatPanShort(panVal)} · Double-click to center`}
                        >
                          <input
                            type="range"
                            name="master-pan"
                            aria-label="Master Pan"
                            className="c1-range-input"
                            min={-1}
                            max={1}
                            step={0.02}
                            value={panVal}
                            onPointerDown={() => {
                              handleSelectMaster();
                              handleAutoGestureStart('pan', automationValueToNorm('pan', panVal), panVal);
                            }}
                            onPointerUp={handleAutoGestureEnd}
                            onPointerCancel={handleAutoGestureEnd}
                            onClick={(e) => e.stopPropagation()}
                            onDoubleClick={() => handleMasterPanChange(0)}
                            onChange={(e) => handleMasterPanChange(parseFloat(e.target.value))}
                          />
                        </Tooltip>
                      </div>
                      <span className="c1-pan-val">{formatPanShort(panVal)}</span>
                    </div>
                  </div>

                  <div className="c1-mst-btn-row">
                    <div className="c1-msr-row">
                      <Tooltip
                        title={masterTrack?.muted ? 'Unmute Master' : 'Mute Master'}
                        description="Toggle Master audio output (meters stay live)"
                      >
                        <button
                          type="button"
                          className={`c1-msr-btn ${masterTrack?.muted ? 'm-on' : ''}`}
                          aria-label={masterTrack?.muted ? 'Unmute Master' : 'Mute Master'}
                          aria-pressed={Boolean(masterTrack?.muted)}
                          onClick={(e) => {
                            e.stopPropagation();
                            handleSelectMaster();
                            updateTrackMixer('master', { muted: !masterTrack?.muted });
                          }}
                        >
                          M
                        </button>
                      </Tooltip>
                      <Tooltip
                        title={masterTrack?.solo ? 'Unsolo Master' : 'Solo Master'}
                        description="Solo Master output"
                      >
                        <button
                          type="button"
                          className={`c1-msr-btn ${masterTrack?.solo ? 's-on' : ''}`}
                          aria-label={masterTrack?.solo ? 'Unsolo Master' : 'Solo Master'}
                          aria-pressed={Boolean(masterTrack?.solo)}
                          onClick={(e) => {
                            e.stopPropagation();
                            handleSelectMaster();
                            updateTrackMixer('master', { solo: !masterTrack?.solo });
                          }}
                        >
                          S
                        </button>
                      </Tooltip>
                    </div>

                    <div className="c1-mst-bus-btns">
                      <Tooltip
                        title={isMono ? 'Mono Sum Active' : 'Stereo L/R'}
                        description={
                          isMono
                            ? 'Switch Master back to stereo'
                            : 'Sum Master to mono to check phase compatibility'
                        }
                      >
                        <button
                          type="button"
                          className={`c1-btn c1-btn-xs ${isMono ? 'c1-btn-amber' : 'c1-btn-cyan'}`}
                          aria-label={isMono ? 'Switch to Stereo' : 'Sum to Mono'}
                          aria-pressed={isMono}
                          onClick={(e) => {
                            e.stopPropagation();
                            handleSelectMaster();
                            toggleMasterMono();
                          }}
                        >
                          {isMono ? 'Σ MONO' : 'Σ'}
                        </button>
                      </Tooltip>
                      <Tooltip title="Polarity Invert" description="Invert Master phase by 180°">
                        <button
                          type="button"
                          className={`c1-btn c1-btn-xs ${isInverted ? 'c1-btn-amber' : ''}`}
                          aria-label="Invert Master Polarity"
                          aria-pressed={isInverted}
                          onClick={(e) => {
                            e.stopPropagation();
                            handleSelectMaster();
                            updateTrackBus('master', { polarity: !isInverted });
                          }}
                        >
                          Ø
                        </button>
                      </Tooltip>
                    </div>
                  </div>

                  {isAutoExpanded && onSelectAutoTarget ? (
                    <div className="c1-mst-auto-row" onClick={(e) => e.stopPropagation()}>
                      <AutomationControls
                        trackId="master"
                        track={masterTrack}
                        lane={automationLane}
                        activeParam={activeAutoParam}
                        onSelectTarget={(target) => onSelectAutoTarget('master', target)}
                        trailingAction={
                          <Tooltip title="Capture Automation (Shift+A)" description="Snapshot current Master controls at the playhead">
                            <button
                              type="button"
                              className="c1-btn c1-btn-xs c1-btn-cyan c1-capture-auto-btn"
                              onClick={handleCaptureMasterAuto}
                            >
                              <Camera size={10} />
                              <span>CAPTURE</span>
                            </button>
                          </Tooltip>
                        }
                      />
                    </div>
                  ) : (
                    <div className="c1-mst-util-row" onClick={(e) => e.stopPropagation()}>
                      {selGeometry && (
                        <span className="c1-sel-readout-pill" title={`Selection ${selGeometry.rangeText}`}>
                          <span className="c1-sel-dur">{selGeometry.barsText}</span>
                        </span>
                      )}
                      <Tooltip
                        title={isMasterPlaying ? 'Stop Master' : 'Play Master'}
                        description={
                          isMasterPlaying ? 'Pause Master playback' : 'Play full Master arrangement'
                        }
                      >
                        <button
                          type="button"
                          className={`c1-btn c1-btn-xs ${isMasterPlaying ? 'c1-btn-green' : ''}`}
                          aria-label={isMasterPlaying ? 'Stop Master' : 'Play Master'}
                          onClick={handleToggleMasterPlay}
                        >
                          {isMasterPlaying ? <Square size={9} /> : <Play size={9} />}
                          <span>{isMasterPlaying ? 'STOP' : 'PLAY'}</span>
                        </button>
                      </Tooltip>
                      <Tooltip
                        title="Merge All Edits"
                        description="Bake mounted takes and edits into Master"
                      >
                        <button
                          type="button"
                          data-guide="board.merge-all"
                          className="c1-btn c1-btn-xs c1-btn-green"
                          aria-label="Merge all mounted sections"
                          disabled={Boolean(pendingTake) || (mergeableMountedIds.length === 0 && !hasMasterLocalEdits)}
                          onClick={() => void mergeTakes(mergeableMountedIds)}
                        >
                          <Layers size={10} />
                          <span>MERGE</span>
                        </button>
                      </Tooltip>
                      {canRevertMaster && (
                        <Tooltip
                          title="Reset Master"
                          description={
                            hasMasterLocalEdits
                              ? 'Reset local Master edits'
                              : 'Revert to original Master audio'
                          }
                        >
                          <button
                            type="button"
                            className="c1-btn c1-btn-xs"
                            aria-label="Reset Master"
                            onClick={() => {
                              if (hasMasterLocalEdits) {
                                resetMasterEdits();
                                toast.success('Master edits reset');
                              } else if (hasNonOriginalActiveTake) {
                                void revertToOriginalMaster();
                              }
                            }}
                          >
                            <RotateCcw size={10} />
                          </button>
                        </Tooltip>
                      )}
                    </div>
                  )}
                </>
              ) : (
                <>
                  <div className="c1-lane-mid-row">
                    <div className="c1-range-wrap" style={{ '--accent-color': 'var(--mint)' } as React.CSSProperties}>
                      <div className="c1-slider-track">
                        <div className="c1-slider-fill" style={{ width: `${volPct}%` }} />
                        <div className="c1-slider-thumb" style={{ left: `${volPct}%` }} />
                      </div>
                      <Tooltip
                        title="Master Volume"
                        description={`${dbLabel} · Double-click to reset to 0 dB`}
                      >
                        <input
                          type="range"
                          name="master-volume"
                          aria-label="Master Volume"
                          className="c1-range-input"
                          min={0}
                          max={1}
                          step={0.005}
                          value={volLogPos}
                          onPointerDown={() => {
                            handleSelectMaster();
                            handleAutoGestureStart('volume', volumeToAutomationNorm(volVal), volVal);
                          }}
                          onPointerUp={handleAutoGestureEnd}
                          onPointerCancel={handleAutoGestureEnd}
                          onClick={(e) => e.stopPropagation()}
                          onDoubleClick={() => handleMasterVolumeChange(VOLUME_BOUNDS.default)}
                          onChange={(e) => handleMasterVolumeChange(logSliderToLinear(parseFloat(e.target.value)))}
                        />
                      </Tooltip>
                    </div>
                    <div className="c1-msr-row" onClick={(e) => e.stopPropagation()}>
                      <Tooltip
                        title={masterTrack?.muted ? 'Unmute Master' : 'Mute Master'}
                        description="Toggle Master audio output"
                      >
                        <button
                          type="button"
                          className={`c1-msr-btn ${masterTrack?.muted ? 'm-on' : ''}`}
                          aria-label={masterTrack?.muted ? 'Unmute Master' : 'Mute Master'}
                          aria-pressed={Boolean(masterTrack?.muted)}
                          onClick={() => {
                            handleSelectMaster();
                            updateTrackMixer('master', { muted: !masterTrack?.muted });
                          }}
                        >
                          M
                        </button>
                      </Tooltip>
                      <Tooltip
                        title={masterTrack?.solo ? 'Unsolo Master' : 'Solo Master'}
                        description="Solo Master output"
                      >
                        <button
                          type="button"
                          className={`c1-msr-btn ${masterTrack?.solo ? 's-on' : ''}`}
                          aria-label={masterTrack?.solo ? 'Unsolo Master' : 'Solo Master'}
                          aria-pressed={Boolean(masterTrack?.solo)}
                          onClick={() => {
                            handleSelectMaster();
                            updateTrackMixer('master', { solo: !masterTrack?.solo });
                          }}
                        >
                          S
                        </button>
                      </Tooltip>
                      <Tooltip
                        title={isMono ? 'Mono Sum Active' : 'Sum Master to Mono (Σ)'}
                        description="Check mono phase compatibility"
                      >
                        <button
                          type="button"
                          className={`c1-msr-btn ${isMono ? 'is-cyan' : ''}`}
                          aria-label={isMono ? 'Switch to Stereo' : 'Sum to Mono'}
                          aria-pressed={isMono}
                          onClick={() => {
                            handleSelectMaster();
                            toggleMasterMono();
                          }}
                        >
                          Σ
                        </button>
                      </Tooltip>
                      <Tooltip title="Invert Polarity (Ø)" description="Invert Master phase by 180°">
                        <button
                          type="button"
                          className={`c1-msr-btn ${isInverted ? 'is-amber' : ''}`}
                          aria-label="Invert Master Polarity"
                          aria-pressed={isInverted}
                          onClick={() => {
                            handleSelectMaster();
                            updateTrackBus('master', { polarity: !isInverted });
                          }}
                        >
                          Ø
                        </button>
                      </Tooltip>
                      <Tooltip
                        title="Merge All Edits"
                        description="Bake mounted takes and active lanes into Master"
                      >
                        <button
                          type="button"
                          data-guide="board.merge-all"
                          className="c1-btn c1-btn-xs c1-btn-green"
                          aria-label="Merge all mounted sections"
                          disabled={Boolean(pendingTake) || (mergeableMountedIds.length === 0 && !hasMasterLocalEdits)}
                          onClick={() => void mergeTakes(mergeableMountedIds)}
                        >
                          MERGE
                        </button>
                      </Tooltip>
                      {canRevertMaster && (
                        <Tooltip
                          title="Reset Master"
                          description={
                            hasMasterLocalEdits
                              ? 'Reset local Master edits'
                              : 'Revert to original Master audio'
                          }
                        >
                          <button
                            type="button"
                            className="c1-msr-btn"
                            aria-label="Reset Master"
                            onClick={() => {
                              if (hasMasterLocalEdits) {
                                resetMasterEdits();
                                toast.success('Master edits reset');
                              } else if (hasNonOriginalActiveTake) {
                                void revertToOriginalMaster();
                              }
                            }}
                          >
                            <RotateCcw size={10} />
                          </button>
                        </Tooltip>
                      )}
                    </div>
                  </div>
                  {isAutoExpanded && onSelectAutoTarget && (
                    <div className="c1-mst-auto-row" onClick={(e) => e.stopPropagation()}>
                      <AutomationControls
                        trackId="master"
                        track={masterTrack}
                        lane={automationLane}
                        activeParam={activeAutoParam}
                        onSelectTarget={(target) => onSelectAutoTarget('master', target)}
                        trailingAction={
                          <Tooltip title="Capture Automation (Shift+A)" description="Snapshot current Master controls at the playhead">
                            <button
                              type="button"
                              className="c1-btn c1-btn-xs c1-btn-cyan c1-capture-auto-btn"
                              onClick={handleCaptureMasterAuto}
                            >
                              <Camera size={10} />
                              <span>CAPTURE</span>
                            </button>
                          </Tooltip>
                        }
                      />
                    </div>
                  )}
                  {!isAutoExpanded && <TrackMeter trackId="master" stereo />}
                </>
              )}

              {masterRemixTakes.length > 0 && !masterTrack?.takeLanesExpanded && (
                <div
                  className={`c1-remix-strip ${!isSingleTrack ? 'c1-lane-extra-row' : ''}`}
                  aria-label="Remix version controls"
                  onClick={(e) => e.stopPropagation()}
                >
                  {(() => {
                    const isOrigActive =
                      !masterTrack?.activeVersionTakeId ||
                      masterTrack.activeVersionTakeId === 'MST' ||
                      masterTrack.activeVersionTakeId === 'ORG';
                    return (
                      <Tooltip
                        title="Original Master"
                        description="Return Master to the original song audio"
                      >
                        <button
                          type="button"
                          aria-pressed={isOrigActive}
                          aria-label="Original Master"
                          className={`c1-btn c1-btn-xs ${isOrigActive ? 'c1-btn-green' : ''}`}
                          onClick={() => void selectMasterVersion(null).then(() => playMaster())}
                        >
                          ORIG
                        </button>
                      </Tooltip>
                    );
                  })()}
                  {masterRemixTakes.map((tk, idx) => {
                    const isActive = masterTrack?.activeVersionTakeId === tk.id;
                    return (
                      <Tooltip
                        key={tk.id}
                        title={`Master Take #${idx + 1}`}
                        description="Switch Master to this full-song version and play"
                      >
                        <button
                          type="button"
                          aria-pressed={isActive}
                          className={`c1-btn c1-btn-xs ${isActive ? 'c1-btn-green' : ''}`}
                          onClick={() => void selectMasterVersion(tk.id).then(() => playMaster())}
                        >
                          #TK{idx + 1}
                        </button>
                      </Tooltip>
                    );
                  })}
                  {masterTrack?.activeVersionTakeId &&
                    masterTrack.activeVersionTakeId !== 'MST' &&
                    masterTrack.activeVersionTakeId !== 'ORG' && (
                    <>
                      <Tooltip
                        title="Commit Version"
                        description="Make this full-song take the active Master"
                      >
                        <button
                          type="button"
                          data-guide="board.remix-actions"
                          aria-label="Merge Remix version into Master"
                          className="c1-btn c1-btn-xs c1-btn-green"
                          disabled={Boolean(pendingTake)}
                          onClick={() =>
                            masterTrack.activeVersionTakeId &&
                            void activateTake(masterTrack.activeVersionTakeId, 'merge')
                          }
                        >
                          <Check size={10} />
                        </button>
                      </Tooltip>
                      <Tooltip
                        title="Discard Version"
                        description="Delete this full-song take"
                      >
                        <button
                          type="button"
                          aria-label="Discard Remix version"
                          className="c1-btn c1-btn-xs c1-btn-danger"
                          disabled={Boolean(pendingTake)}
                          onClick={() =>
                            masterTrack.activeVersionTakeId &&
                            void deleteTake(masterTrack.activeVersionTakeId)
                          }
                        >
                          <Trash2 size={10} />
                        </button>
                      </Tooltip>
                    </>
                  )}
                </div>
              )}
            </>
          )}
        </div>

        {/* RIGHT STEREO WAVEFORM AREA */}
        <div
          ref={laneRef}
          data-guide="board.waveform-view"
          className="c1-lane-wave-area board-master-waveform"
        >
          <StageWave
            songId={song.id}
            track={masterTrack}
            trackId="master"
            clip={masterTrack?.clips[0]}
            clips={liveMasterClips ?? masterTrack?.clips}
            audioUrl={masterTrack?.originalUrl ?? masterTrack?.clips[0]?.url ?? song.url}
            totalDuration={totalDuration}
            viewStart={viewStart}
            viewEnd={viewEnd}
            color={mintPeakColor}
            rmsColor={mintColor}
            compositeTracks={masterLanes}
            selectedTrackId={selectedTrackId}
            stereoSplit={shouldSplitStereo}
            spectralMode={spectralMode}
            stageTool={stageTool}
            isFocused={isMasterFocused}
            showAutomation={isAutoExpanded}
            automationLane={automationLane}
            spectralDraft={spectralDraft}
            spectralRevision={spectralRevision}
            combHarmonics={combHarmonics}
            onSpectralDraftChange={onSpectralDraftChange}
            onSpectralApplied={onSpectralApplied}
            guideAnchor="board.waveform"
            onSelectTrack={handleSelectMaster}
            onSeek={(sec) => playMaster(sec)}
            onClearActiveExtracted={() => onSelectActiveExtracted(null)}
            onZoomWheel={onZoomWheel}
          />

          {/* Zoom-synced Take Dents, Drag Bars & Extracted Selector Box (hidden during Spectral & Automation so +0.0dB badges & 16k/20k axis are never occluded) */}
          {!isAutoExpanded && (
            <>
              <div className="c1-zoom-overlay-layer" style={zoomOverlayStyle}>
                {spectralMode === 'wave' && (
                  <MasterDents
                    variant="stage"
                    allExtractedTakes={allExtractedTakes}
                    overlays={overlays}
                    totalDuration={totalDuration}
                    drag={drag}
                    activeExtractedTakeId={activeExtractedTake?.id ?? null}
                    isMasterFocused={isMasterFocused}
                    onFocusDent={onFocusDent}
                  />
                )}
                {isMasterFocused && (
                  <ClipDragBars
                    clips={liveMasterClips}
                    duration={duration}
                    totalDuration={totalDuration}
                    zoomFactor={laneViewport.zoomFactor}
                    clipDrag={clipDrag}
                    onClipDragChange={onClipDragChange}
                  />
                )}
              </div>
              {isMasterFocused && (
                <ExtractedSelector
                  part="box"
                  activeExtractedTake={activeExtractedTake}
                  allExtractedTakes={allExtractedTakes}
                  overlays={overlays}
                  totalDuration={totalDuration}
                  laneWidth={effectiveLaneWidth}
                  laneViewport={laneViewport}
                  drag={drag}
                  onDragChange={onDragChange}
                  isMasterPlaying={isMasterPlaying}
                  selectionMatchesTake={selectionMatchesTake}
                  onSelectMaster={() => onSelectTrack?.('master')}
                  onSelectActiveExtracted={onSelectActiveExtracted}
                />
              )}
            </>
          )}
        </div>
      </div>

      {/* Inline Master Take Swipe-Comping Strip (strictly in-flow between Master & Track 2 VOC — 0px overlap!) */}
      {hasMasterTakeComping && masterTrack && masterTrack.takeLanesExpanded && (
        <TakeCompStrip
          track={masterTrack}
          layerTakes={masterRemixTakes}
          totalDuration={totalDuration}
          viewStart={viewStart}
          viewEnd={viewEnd}
          laneColor={mintColor}
        />
      )}
    </>
  );
};
