import React, { useMemo, useRef } from 'react';
import { Check, Layers, Play, RotateCcw, Square, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { Tooltip } from '@/components/ui/tooltip';
import type { Viewport } from '@/components/wave/geometry';
import { useSize } from '@/hooks/use-viewport';
import { dawEngine } from '@/lib/daw/engine';
import { dspHost } from '@/lib/daw/host';
import { formatTimecode, secondsPerBar } from '@/lib/daw/snap';
import { useDawStore } from '@/lib/daw/store';
import type { MasterSegment } from '@/lib/daw/takes';
import {
  VOLUME_BOUNDS,
  findSectionEditForRegion,
  type AutomationLane,
  type DAWClip,
  type DAWTrack,
  type SpectralMode,
  type Take,
} from '@/lib/daw/types';
import type { Song } from '@/lib/schema';
import { StageWave } from '../clip/clip';
import { BoardPlayheadLine, TrackMeter } from './chrome';
import {
  ClipDragBars,
  ExtractedSelector,
  MasterDents,
  SegmentHud,
  clearNonMasterSolos,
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
  automationLane: AutomationLane | null;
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
}

export const MasterStage: React.FC<MasterStageProps> = ({
  song,
  masterTrack,
  liveMasterClips,
  masterRemixTakes,
  allExtractedTakes,
  activeExtractedTake,
  overlays,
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
  automationLane,
  isMasterPlaying,
  isManualSelection,
  selectionMatchesTake,
  hasMasterLocalEdits,
  hasNonOriginalActiveTake,
  canRevertMaster,
  mergeableMountedIds,
  drag,
  clipDrag,
  onSelectTrack,
  onEditSection,
  onZoomWheel,
  onDragChange,
  onClipDragChange,
  onFocusDent,
  onSelectActiveExtracted,
}) => {
  const bpm = useDawStore((s) => s.bpm);
  const timeSignature = useDawStore((s) => s.timeSignature);
  const selection = useDawStore((s) => s.selection);
  const sectionEdits = useDawStore((s) => s.sectionEdits);
  const pendingTake = useDawStore((s) => s.pendingTake);
  const setSelectedTrackId = useDawStore((s) => s.setSelectedTrackId);
  const updateTrackMixer = useDawStore((s) => s.updateTrackMixer);
  const updateTrackBus = useDawStore((s) => s.updateTrackBus);
  const updateSectionMixer = useDawStore((s) => s.updateSectionMixer);
  const selectMasterVersion = useDawStore((s) => s.selectMasterVersion);
  const resetMasterEdits = useDawStore((s) => s.resetMasterEdits);
  const revertToOriginalMaster = useDawStore((s) => s.revertToOriginalMaster);
  const activateTake = useDawStore((s) => s.activateTake);
  const deleteTake = useDawStore((s) => s.deleteTake);
  const mergeTakes = useDawStore((s) => s.mergeTakes);
  const setAutomationPoint = useDawStore((s) => s.setAutomationPoint);
  const setAutomationLaneMode = useDawStore((s) => s.setAutomationLaneMode);

  const laneRef = useRef<HTMLDivElement | null>(null);
  const { width: ownLaneWidth } = useSize(laneRef);
  const effectiveLaneWidth = ownLaneWidth || laneWidth;

  const isSectionVol = Boolean(selection && isSingleTrack);
  const activeSectionEdit = isSectionVol ? findSectionEditForRegion(sectionEdits, selection) : null;
  const volVal = isSectionVol
    ? (activeSectionEdit?.volume ?? VOLUME_BOUNDS.default)
    : (masterTrack?.volume ?? VOLUME_BOUNDS.default);
  const panVal = masterTrack?.pan ?? 0;
  const bus = masterTrack?.bus;
  const isMono = Boolean(bus?.mono);
  const isInverted = Boolean(bus?.polarity);
  const volPct = Math.max(0, Math.min(100, (volVal / VOLUME_BOUNDS.max) * 100));
  const panPct = Math.max(0, Math.min(100, ((panVal + 1) / 2) * 100));
  const dbLabel = formatGainDb(volVal);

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
        .catch((error) =>
          toast.error(error instanceof Error ? error.message : 'Could not play the arrangement'),
        );
      return;
    }
    dawEngine.stopAuditionTake(true);
    void dawEngine
      .startTransport(false)
      .catch((error) =>
        toast.error(error instanceof Error ? error.message : 'Could not play the arrangement'),
      );
  };

  const autoMode = automationLane?.mode ?? 'read';

  const handleMasterVolumeChange = (next: number) => {
    if (isSectionVol) {
      updateSectionMixer({ volume: next });
    } else {
      updateTrackMixer('master', { volume: next });
      if (isAutoExpanded && autoMode === 'write') {
        const tSec = Number(
          (dspHost.getPlayhead() || useDawStore.getState().playhead || 0).toFixed(3),
        );
        const norm = Math.max(0, Math.min(1, next / VOLUME_BOUNDS.max));
        setAutomationPoint('master', 'volume', {
          time: tSec,
          value: Number(norm.toFixed(3)),
        });
      }
    }
  };

  return (
    <div
      data-track-id="master"
      data-selected={isMasterFocused ? 'true' : 'false'}
      className={`c1-track-lane c1-lane-master ${isSingleTrack ? 'is-single-track' : 'is-multi-track'} ${
        isMasterFocused ? 'is-focused' : ''
      } ${isCompactPro ? 'is-compact-pro' : ''} ${isAutoExpanded ? 'is-auto-expanded' : ''}`}
      style={{ '--lane-color': '#4ef5b8' } as React.CSSProperties}
      onClick={handleSelectMaster}
    >
      {/* MOBILE 1-TRACK INLINE HEADER BAR (shown <= 768px in single-track mode) */}
      {isSingleTrack && (
        <div className="c1-m-master-bar" onClick={handleSelectMaster}>
          <div className="c1-m-master-bar-left">
            <span className="c1-stem-badge is-mst">MST</span>
            <span className="c1-lane-db is-pos">{dbLabel.replace(' ', '')}</span>
          </div>
          <div className="c1-m-master-meter">
            <TrackMeter trackId="master" stereo />
          </div>
          <div className="c1-m-master-bar-right">
            {selGeometry && <span className="c1-m-sel-readout">{selGeometry.rangeText}</span>}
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
          </div>
        </div>
      )}

      {/* LEFT TRACK HEADER */}
      <div className="c1-lane-hdr" onClick={handleSelectMaster}>
        {isCompactPro ? (
          <div className="c1-compact-pro-row">
            <div className="c1-lane-id">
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
              <span className="c1-stem-name">Master</span>
            </div>
            <div className="c1-msr-row">
              <span className="c1-lane-db">{dbLabel.replace(' ', '')}</span>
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
            </div>
          </div>
        ) : (
          <>
            <div className="c1-lane-hdr-top">
              <div className="c1-lane-id">
                <Tooltip title="Master" description={song.title}>
                  <button
                    type="button"
                    data-guide="board.master-focus"
                    className="c1-stem-badge is-mst"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleSelectMaster();
                      if (masterRemixTakes.length > 0) {
                        void selectMasterVersion(null);
                      }
                    }}
                  >
                    MST
                  </button>
                </Tooltip>
                <span className="c1-stem-name">
                  {isSingleTrack ? 'Master Stereo' : 'Master Mix'}
                </span>
              </div>
              <span className={`c1-lane-db ${volVal >= 1 ? 'is-pos' : ''}`}>
                {isSingleTrack ? dbLabel : dbLabel.replace(' ', '')}
              </span>
            </div>

            {isSingleTrack ? (
              <>
                <div className="c1-mst-controls">
                  <div className="c1-mst-slider-row">
                    <span className="c1-mst-lbl">VOL</span>
                    <div className="c1-range-wrap" style={{ '--accent-color': '#00ccff' } as React.CSSProperties}>
                      <div className="c1-slider-track">
                        <div className="c1-slider-fill" style={{ width: `${volPct}%` }} />
                        <div className="c1-slider-thumb" style={{ left: `${volPct}%` }} />
                      </div>
                      <input
                        type="range"
                        name="master-volume"
                        aria-label={isSectionVol ? 'Master Section Volume' : 'Master Volume'}
                        className="c1-range-input"
                        min={VOLUME_BOUNDS.min}
                        max={isSectionVol ? VOLUME_BOUNDS.sectionMax : VOLUME_BOUNDS.max}
                        step={VOLUME_BOUNDS.step}
                        value={volVal}
                        onPointerDown={handleSelectMaster}
                        onClick={(e) => e.stopPropagation()}
                        onDoubleClick={() => handleMasterVolumeChange(VOLUME_BOUNDS.default)}
                        onChange={(e) => handleMasterVolumeChange(parseFloat(e.target.value))}
                      />
                    </div>
                  </div>

                  <div className="c1-mst-slider-row">
                    <span className="c1-mst-lbl">L/R</span>
                    <TrackMeter trackId="master" stereo />
                  </div>

                  <div className="c1-mst-slider-row">
                    <span className="c1-mst-lbl">PAN</span>
                    <div className="c1-range-wrap" style={{ '--accent-color': '#4ef5b8' } as React.CSSProperties}>
                      <div className="c1-slider-track">
                        <div className="c1-slider-thumb sq" style={{ left: `${panPct}%` }} />
                      </div>
                      <input
                        type="range"
                        name="master-pan"
                        aria-label="Master Pan"
                        className="c1-range-input"
                        min={-1}
                        max={1}
                        step={0.02}
                        value={panVal}
                        onPointerDown={handleSelectMaster}
                        onClick={(e) => e.stopPropagation()}
                        onDoubleClick={() => updateTrackMixer('master', { pan: 0 })}
                        onChange={(e) =>
                          updateTrackMixer('master', { pan: parseFloat(e.target.value) })
                        }
                      />
                    </div>
                    <span className="c1-pan-val">{formatPanShort(panVal)}</span>
                  </div>
                </div>

                <div className="c1-mst-btn-row">
                  <div className="c1-msr-row">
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
                  </div>

                  <div className="c1-mst-bus-btns">
                    <button
                      type="button"
                      className={`c1-btn c1-btn-xs ${isMono ? 'c1-btn-amber' : 'c1-btn-cyan'}`}
                      aria-label={isMono ? 'Switch to Stereo' : 'Sum to Mono'}
                      aria-pressed={isMono}
                      onClick={(e) => {
                        e.stopPropagation();
                        handleSelectMaster();
                        updateTrackBus('master', { mono: !isMono });
                      }}
                    >
                      {isMono ? 'MONO' : 'L/R'}
                    </button>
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
                  </div>
                </div>

                {isAutoExpanded ? (
                  <div className="c1-auto-hdr-row" onClick={(e) => e.stopPropagation()}>
                    <span className="c1-btn c1-btn-xs c1-btn-amber">⟿ VOL AUTO</span>
                    <button
                      type="button"
                      className={`c1-auto-mode-btn ${autoMode === 'write' ? 'is-write' : ''}`}
                      aria-pressed={autoMode === 'write'}
                      onClick={() =>
                        setAutomationLaneMode(
                          'master',
                          'volume',
                          autoMode === 'write' ? 'read' : 'write',
                        )
                      }
                    >
                      {autoMode === 'write' ? 'WRITE ●' : 'READ'}
                    </button>
                  </div>
                ) : selGeometry ? (
                  <div className="c1-sel-readout-pill">
                    <span className="c1-sel-range">SEL {selGeometry.rangeText}</span>
                    <span className="c1-sel-dur">{selGeometry.durText}</span>
                  </div>
                ) : (
                  <div className="c1-mst-util-row" onClick={(e) => e.stopPropagation()}>
                    <button
                      type="button"
                      className={`c1-btn c1-btn-xs ${isMasterPlaying ? 'c1-btn-green' : ''}`}
                      aria-label={isMasterPlaying ? 'Stop Master' : 'Play Master'}
                      onClick={handleToggleMasterPlay}
                    >
                      {isMasterPlaying ? <Square size={9} /> : <Play size={9} />}
                      <span>{isMasterPlaying ? 'STOP' : 'PLAY'}</span>
                    </button>
                    {(mergeableMountedIds.length > 0 || hasMasterLocalEdits) && (
                      <button
                        type="button"
                        data-guide="board.merge-all"
                        className="c1-btn c1-btn-xs c1-btn-green"
                        aria-label="Merge all mounted sections"
                        disabled={Boolean(pendingTake)}
                        onClick={() => void mergeTakes(mergeableMountedIds)}
                      >
                        <Layers size={10} />
                        <span>MERGE</span>
                      </button>
                    )}
                    {canRevertMaster && (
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
                    )}
                  </div>
                )}
              </>
            ) : (
              <>
                <div className="c1-lane-mid-row">
                  <div className="c1-range-wrap" style={{ '--accent-color': '#4ef5b8' } as React.CSSProperties}>
                    <div className="c1-slider-track">
                      <div className="c1-slider-fill" style={{ width: `${volPct}%` }} />
                      <div className="c1-slider-thumb" style={{ left: `${volPct}%` }} />
                    </div>
                    <input
                      type="range"
                      name="master-volume"
                      aria-label="Master Volume"
                      className="c1-range-input"
                      min={VOLUME_BOUNDS.min}
                      max={VOLUME_BOUNDS.max}
                      step={VOLUME_BOUNDS.step}
                      value={volVal}
                      onPointerDown={handleSelectMaster}
                      onClick={(e) => e.stopPropagation()}
                      onDoubleClick={() => handleMasterVolumeChange(VOLUME_BOUNDS.default)}
                      onChange={(e) => handleMasterVolumeChange(parseFloat(e.target.value))}
                    />
                  </div>
                  <div className="c1-msr-row">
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
                  </div>
                </div>
                <TrackMeter trackId="master" stereo />
              </>
            )}

            {masterRemixTakes.length > 0 && (
              <div
                className="c1-remix-strip"
                aria-label="Remix version controls"
                onClick={(e) => e.stopPropagation()}
              >
                {masterRemixTakes.map((tk, idx) => {
                  const isActive = masterTrack?.activeVersionTakeId === tk.id;
                  return (
                    <button
                      key={tk.id}
                      type="button"
                      aria-pressed={isActive}
                      className={`c1-btn c1-btn-xs ${isActive ? 'c1-btn-green' : ''}`}
                      onClick={() => void selectMasterVersion(tk.id)}
                    >
                      #TK{idx + 1}
                    </button>
                  );
                })}
                {masterTrack?.activeVersionTakeId && masterTrack.activeVersionTakeId !== 'MST' && (
                  <>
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
                  </>
                )}
              </div>
            )}
          </>
        )}
      </div>

      {/* RIGHT STEREO WAVEFORM AREA */}
      <div ref={laneRef} className="c1-lane-wave-area">
        <StageWave
          songId={song.id}
          track={masterTrack}
          trackId="master"
          clip={masterTrack?.clips[0]}
          audioUrl={masterTrack?.originalUrl ?? masterTrack?.clips[0]?.url ?? song.url}
          totalDuration={totalDuration}
          viewStart={viewStart}
          viewEnd={viewEnd}
          color="#4ef5b8"
          rmsColor="rgba(190, 255, 232, 0.72)"
          stereoSplit={isSingleTrack || !isCompactPro}
          spectralMode={spectralMode}
          showAutomation={isAutoExpanded}
          automationLane={automationLane}
          guideAnchor="board.waveform"
          onSelectTrack={handleSelectMaster}
          onSeek={(sec) => {
            handleSelectMaster();
            useDawStore.getState().setPlayhead(sec, true);
            dawEngine.seek(sec);
          }}
          onClearActiveExtracted={() => onSelectActiveExtracted(null)}
          onZoomWheel={onZoomWheel}
        />

        {/* Single-track selection & playhead (in multi-track mode a shared overlay spans all lanes) */}
        {isSingleTrack && selGeometry && !activeExtractedTake && (
          <div
            className="c1-selection-region"
            style={{ left: `${selGeometry.leftPct}%`, width: `${selGeometry.widthPct}%` }}
          >
            <div className="c1-selection-tag">
              <span>{selGeometry.rangeText}</span>
              <span className="c1-sel-bars">· {selGeometry.barsText}</span>
            </div>
          </div>
        )}

        {isSingleTrack && (
          <BoardPlayheadLine
            totalDuration={totalDuration}
            viewStart={viewStart}
            viewEnd={viewEnd}
            showCap
          />
        )}

        {/* Preserved AI Take Dents, Drag Bars, Extracted Selector & Section HUD (when Master focused) */}
        {isMasterFocused && (
          <>
            <MasterDents
              variant="stage"
              allExtractedTakes={allExtractedTakes}
              overlays={overlays}
              totalDuration={totalDuration}
              drag={drag}
              activeExtractedTakeId={activeExtractedTake?.id ?? null}
              isMasterFocused
              onFocusDent={onFocusDent}
            />
            <ClipDragBars
              clips={liveMasterClips}
              duration={duration}
              totalDuration={totalDuration}
              clipDrag={clipDrag}
              onClipDragChange={onClipDragChange}
            />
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
            {(activeExtractedTake || isManualSelection) && (
              <div className="board-hud-anchor c1-hud-anchor">
                <ExtractedSelector
                  part="hud"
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
                {isManualSelection && (
                  <SegmentHud
                    totalDuration={totalDuration}
                    laneWidth={effectiveLaneWidth}
                    laneViewport={laneViewport}
                    laneKind="master"
                    onEditSection={onEditSection}
                  />
                )}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
};
