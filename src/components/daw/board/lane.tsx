import React, { useRef } from 'react';
import { Check, Play, RotateCcw, Square, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { Tooltip } from '@/components/ui/tooltip';
import type { Viewport } from '@/components/wave/geometry';
import { useSize } from '@/hooks/use-viewport';
import { dawEngine } from '@/lib/daw/engine';
import { dspHost } from '@/lib/daw/host';
import { formatTrackBadgeCode } from '@/lib/daw/palette';
import { useDawStore } from '@/lib/daw/store';
import { isLayerTake, layerTrackName } from '@/lib/daw/takes';
import {
  VOLUME_BOUNDS,
  isIdentityWaveSculpt,
  type AutomationLane,
  type DAWTrack,
  type SpectralMode,
} from '@/lib/daw/types';
import { StageWave } from '../clip/clip';
import { Notes } from '../notes';
import { SynthVersionPills } from '../toolbox/shared';
import { TrackMeter } from './chrome';
import { SegmentHud, type ClipDragState } from './overlays';

function resolveConcept1LaneColor(track: DAWTrack): string {
  const low = (track.stemType || track.name || '').toLowerCase();
  if (low.includes('vocal')) return '#00f0ff';
  if (low.includes('drum') || track.type === 'sequencer') return '#ff5500';
  if (low.includes('bass')) return '#ffb700';
  if (track.type === 'pianoroll' || low.includes('key') || low.includes('synth') || low.includes('piano')) {
    return '#ff00a0';
  }
  if (track.type === 'strudel') return '#00ff41';
  if (track.type === 'sample') return '#00ccff';
  return '#00e676';
}

function resolveConcept1Badge(track: DAWTrack): string {
  const low = (track.stemType || track.name || '').toLowerCase();
  if (low.includes('vocal')) return 'VOC';
  if (low.includes('drum') || track.type === 'sequencer') return 'DRM';
  if (low.includes('bass')) return 'BAS';
  if (track.type === 'pianoroll' || low.includes('key')) return 'KEY';
  if (track.type === 'strudel') return 'COD';
  if (track.type === 'sample') return 'SMP';
  if (low.includes('other')) return 'OTH';
  return formatTrackBadgeCode(track).slice(0, 3).toUpperCase();
}

function formatGainDb(linear: number): string {
  if (!(linear > 0.001)) return '-∞dB';
  const db = 20 * Math.log10(linear);
  if (Math.abs(db) < 0.05) return '0.0dB';
  return `${db > 0 ? '+' : ''}${db.toFixed(1)}dB`;
}

export interface LaneStageProps {
  songId: string;
  trackItem: DAWTrack;
  selectedTrackId: string;
  laneTracks: readonly DAWTrack[];
  playingTakeId: string | null;
  totalDuration: number;
  viewStart: number;
  viewEnd: number;
  laneWidth: number;
  laneViewport: Viewport;
  isCoarse: boolean;
  isManualSelection: boolean;
  isCompactPro?: boolean;
  isAutoExpanded?: boolean;
  spectralMode: SpectralMode;
  automationLane: AutomationLane | null;
  clipDrag: ClipDragState | null;
  addLaneTrigger?: React.ReactNode;
  utilities?: React.ReactNode;
  masterHorizon?: React.ReactNode;
  onSelectTrack?: (trackId: string) => void;
  onEditSection?: () => void;
  onViewportChange: (viewport: Viewport) => void;
  onZoomWheel?: (deltaY: number, anchorRatio: number) => void;
  onClipDragChange: (drag: ClipDragState | null) => void;
  onClearActiveExtracted: () => void;
}

export const LaneStage: React.FC<LaneStageProps> = ({
  songId,
  trackItem,
  selectedTrackId,
  playingTakeId,
  totalDuration,
  viewStart,
  viewEnd,
  laneWidth,
  laneViewport,
  isManualSelection,
  isCompactPro = false,
  isAutoExpanded = false,
  spectralMode,
  automationLane,
  masterHorizon,
  onSelectTrack,
  onEditSection,
  onZoomWheel,
  onClearActiveExtracted,
}) => {
  const takes = useDawStore((s) => s.takes);
  const bpm = useDawStore((s) => s.bpm);
  const isPlaying = useDawStore((s) => s.isPlaying);
  const selection = useDawStore((s) => s.selection);
  const pendingTake = useDawStore((s) => s.pendingTake);
  const setSelectedTrackId = useDawStore((s) => s.setSelectedTrackId);
  const updateTrackMixer = useDawStore((s) => s.updateTrackMixer);
  const toggleTrackMounted = useDawStore((s) => s.toggleTrackMounted);
  const selectLaneVersion = useDawStore((s) => s.selectLaneVersion);
  const selectSynthVersion = useDawStore((s) => s.selectSynthVersion);
  const resetTrackSculpt = useDawStore((s) => s.resetTrackSculpt);
  const activateTake = useDawStore((s) => s.activateTake);
  const mergeTakes = useDawStore((s) => s.mergeTakes);
  const deleteTake = useDawStore((s) => s.deleteTake);
  const removeTrack = useDawStore((s) => s.removeTrack);
  const setAutomationPoint = useDawStore((s) => s.setAutomationPoint);
  const setAutomationLaneMode = useDawStore((s) => s.setAutomationLaneMode);

  const laneRef = useRef<HTMLDivElement | null>(null);
  const { width: ownLaneWidth } = useSize(laneRef);
  const effectiveLaneWidth = ownLaneWidth || laneWidth;

  const isSelected = selectedTrackId === trackItem.id;
  const isLaneMounted = trackItem.mounted !== false && !trackItem.muted;
  const isAuditioningThisLane = isPlaying && playingTakeId === trackItem.id;

  const laneColor = resolveConcept1LaneColor(trackItem);
  const badgeCode = resolveConcept1Badge(trackItem);
  const normalizedLaneName = (trackItem.layerName || trackItem.name)
    .toLowerCase()
    .replace(/\s+/g, '_');
  const laneLayerTakes = takes
    .filter(
      (t) =>
        isLayerTake(t) &&
        !t.provenance?.mergedInto &&
        !t.is_active &&
        (layerTrackName(t) ?? 'other') === normalizedLaneName,
    )
    .sort((a, b) => a.take_number - b.take_number);
  const activeLayerTakeId =
    trackItem.activeVersionTakeId && trackItem.activeVersionTakeId !== 'ORG'
      ? trackItem.activeVersionTakeId
      : null;
  const hasOriginal =
    trackItem.type === 'stem' &&
    trackItem.hasOriginalStem !== false &&
    !trackItem.id.startsWith('layer-');
  const isSynthTrack =
    trackItem.type === 'pianoroll' ||
    trackItem.type === 'sequencer' ||
    trackItem.type === 'strudel';
  const hasSynthVersions =
    isSynthTrack || Boolean(trackItem.versions && trackItem.versions.length > 0);
  const synthVersions = hasSynthVersions
    ? trackItem.versions && trackItem.versions.length > 0
      ? trackItem.versions
      : [{ id: '1', number: 1, createdAt: '' }]
    : [];
  const activeSynthVerId = isSynthTrack
    ? trackItem.activeVersionId || synthVersions[synthVersions.length - 1]?.id || '1'
    : trackItem.activeVersionId || null;
  const isSynthVersionActiveOnStem =
    trackItem.type === 'stem' && Boolean(activeSynthVerId && trackItem.sequencerVoices?.length);
  const isTrackSculpted = !isIdentityWaveSculpt(trackItem.sculpt);
  const canDeleteLaneOrTake =
    Boolean(activeLayerTakeId) || !hasOriginal || laneLayerTakes.length > 0;
  const canMergeLane = Boolean(activeLayerTakeId) || !hasOriginal;

  const volVal = trackItem.volume ?? VOLUME_BOUNDS.default;
  const volPct = Math.max(0, Math.min(100, (volVal / VOLUME_BOUNDS.max) * 100));
  const dbLabel = formatGainDb(volVal);
  const autoMode = automationLane?.mode ?? 'read';

  const selectLane = () => {
    setSelectedTrackId(trackItem.id);
    onSelectTrack?.(trackItem.id);
  };

  const handleVolumeChange = (nextVol: number) => {
    updateTrackMixer(trackItem.id, { volume: nextVol });
    if (isAutoExpanded && autoMode === 'write') {
      const tSec = Number(
        (dspHost.getPlayhead() || useDawStore.getState().playhead || 0).toFixed(3),
      );
      const norm = Math.max(0, Math.min(1, nextVol / VOLUME_BOUNDS.max));
      setAutomationPoint(trackItem.id, 'volume', {
        time: tSec,
        value: Number(norm.toFixed(3)),
      });
    }
  };

  return (
    <div
      data-track-id={trackItem.id}
      data-selected={isSelected ? 'true' : 'false'}
      className={`c1-track-lane is-multi-track ${isSelected ? 'is-focused' : ''} ${
        isCompactPro ? 'is-compact-pro' : ''
      } ${isAutoExpanded ? 'is-auto-expanded' : ''} ${!isLaneMounted ? 'is-muted' : ''}`}
      style={{ '--lane-color': laneColor } as React.CSSProperties}
      onClick={selectLane}
    >
      <div className="c1-lane-hdr" onClick={selectLane}>
        {isCompactPro ? (
          <div className="c1-compact-pro-row">
            <div className="c1-lane-id">
              <button
                type="button"
                className="c1-stem-badge"
                style={{ color: laneColor, borderColor: laneColor }}
                onClick={(e) => {
                  e.stopPropagation();
                  selectLane();
                }}
              >
                {badgeCode}
              </button>
              <span className="c1-stem-name">{trackItem.name}</span>
            </div>
            <div className="c1-msr-row">
              <span className="c1-lane-db">{dbLabel}</span>
              <button
                type="button"
                className={`c1-msr-btn ${!isLaneMounted ? 'm-on' : ''}`}
                aria-label={`Mute ${trackItem.name}`}
                aria-pressed={!isLaneMounted}
                onClick={(e) => {
                  e.stopPropagation();
                  selectLane();
                  toggleTrackMounted(trackItem.id);
                }}
              >
                M
              </button>
              <button
                type="button"
                className={`c1-msr-btn ${trackItem.solo ? 's-on' : ''}`}
                aria-label={`Solo ${trackItem.name}`}
                aria-pressed={Boolean(trackItem.solo)}
                onClick={(e) => {
                  e.stopPropagation();
                  selectLane();
                  dawEngine.clearAuditionFilter();
                  updateTrackMixer(trackItem.id, { solo: !trackItem.solo });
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
                <button
                  type="button"
                  className="c1-stem-badge"
                  style={{ color: laneColor, borderColor: laneColor }}
                  onClick={(e) => {
                    e.stopPropagation();
                    selectLane();
                  }}
                >
                  {badgeCode}
                </button>
                <span className="c1-stem-name" style={isSelected ? { color: laneColor } : undefined}>
                  {trackItem.name}
                </span>
              </div>

              <div className="c1-lane-top-right">
                <div className="c1-lane-micro-actions" onClick={(e) => e.stopPropagation()}>
                  <Tooltip
                    title={isAuditioningThisLane ? 'Stop track' : 'Audition track'}
                    description={`Solo audition of ${trackItem.name}`}
                  >
                    <button
                      type="button"
                      data-guide={isSelected ? 'board.lane-play' : undefined}
                      aria-label={isAuditioningThisLane ? `Stop ${trackItem.name}` : `Play ${trackItem.name}`}
                      className={`c1-micro-icon-btn ${isAuditioningThisLane ? 'is-green' : ''}`}
                      onClick={() => {
                        if (isAuditioningThisLane) {
                          dawEngine.pauseTransport();
                        } else {
                          selectLane();
                          const sel = useDawStore.getState().selection;
                          if (sel && sel.end > sel.start + 0.05) {
                            dawEngine.auditionTrack(trackItem.id, sel.start, sel.end);
                          } else {
                            dawEngine.auditionTrack(trackItem.id);
                          }
                        }
                      }}
                    >
                      {isAuditioningThisLane ? <Square size={9} /> : <Play size={9} />}
                    </button>
                  </Tooltip>

                  {isSelected && (isTrackSculpted || activeLayerTakeId || (trackItem.type === 'stem' && activeSynthVerId)) && (
                    <button
                      type="button"
                      className="c1-micro-icon-btn"
                      aria-label={`Reset ${trackItem.name}`}
                      onClick={() => {
                        resetTrackSculpt(trackItem.id);
                        if (activeLayerTakeId) void selectLaneVersion(trackItem.id, null);
                        if (trackItem.type === 'stem' && activeSynthVerId) {
                          selectSynthVersion(trackItem.id, 'ORG');
                        }
                        toast.success(`${trackItem.name} reset`);
                      }}
                    >
                      <RotateCcw size={9} />
                    </button>
                  )}

                  {isSelected && canMergeLane && (
                    <Tooltip
                      title={`Merge ${trackItem.name}`}
                      description={
                        activeLayerTakeId
                          ? `Merge this layer into ${trackItem.name}`
                          : `Bake ${trackItem.name} into Master`
                      }
                    >
                      <button
                        type="button"
                        className="c1-micro-icon-btn is-green"
                        data-guide-entity={trackItem.id}
                        data-guide={activeLayerTakeId ? 'board.layer-merge' : 'board.lane-merge'}
                        aria-label={
                          activeLayerTakeId
                            ? `Merge Layer into ${trackItem.name}`
                            : `Merge ${trackItem.name} into Master`
                        }
                        disabled={Boolean(pendingTake)}
                        onClick={() => {
                          if (activeLayerTakeId) {
                            void activateTake(activeLayerTakeId, 'merge');
                          } else {
                            void mergeTakes(
                              [trackItem.id],
                              isManualSelection && selection ? selection : undefined,
                            );
                          }
                        }}
                      >
                        <Check size={9} />
                      </button>
                    </Tooltip>
                  )}

                  {isSelected && canDeleteLaneOrTake && (
                    <button
                      type="button"
                      className="c1-micro-icon-btn is-danger"
                      aria-label={
                        activeLayerTakeId || laneLayerTakes.length > 0
                          ? 'Discard Layer take'
                          : `Delete ${trackItem.name} lane`
                      }
                      disabled={Boolean(pendingTake)}
                      onClick={() => {
                        if (activeLayerTakeId) {
                          void deleteTake(activeLayerTakeId);
                        } else if (laneLayerTakes.length > 0) {
                          void deleteTake(laneLayerTakes[laneLayerTakes.length - 1].id);
                        } else if (!hasOriginal) {
                          removeTrack(trackItem.id);
                        }
                      }}
                    >
                      <Trash2 size={9} />
                    </button>
                  )}
                </div>

                <span
                  className={`c1-lane-db ${isAutoExpanded ? 'is-amber' : volVal > 1.005 ? 'is-pos' : ''}`}
                >
                  {dbLabel}
                </span>
              </div>
            </div>

            {isAutoExpanded && (
              <div className="c1-auto-hdr-row" onClick={(e) => e.stopPropagation()}>
                <span className="c1-btn c1-btn-xs c1-btn-amber">⟿ VOL AUTO</span>
                <button
                  type="button"
                  className={`c1-auto-mode-btn ${autoMode === 'write' ? 'is-write' : ''}`}
                  aria-pressed={autoMode === 'write'}
                  onClick={() =>
                    setAutomationLaneMode(
                      trackItem.id,
                      'volume',
                      autoMode === 'write' ? 'read' : 'write',
                    )
                  }
                >
                  {autoMode === 'write' ? 'WRITE ●' : 'READ'}
                </button>
              </div>
            )}

            {isSelected && (laneLayerTakes.length > 0 || (hasSynthVersions && synthVersions.length > 1)) && (
              <div
                data-guide="board.layer-versions"
                data-guide-entity={trackItem.id}
                className="c1-version-pills"
                onClick={(e) => e.stopPropagation()}
              >
                {hasOriginal && (
                  <button
                    type="button"
                    aria-pressed={!activeLayerTakeId && !activeSynthVerId}
                    className={`c1-btn c1-btn-xs ${!activeLayerTakeId && !activeSynthVerId ? 'c1-btn-green' : ''}`}
                    onClick={() => {
                      if (hasSynthVersions) selectSynthVersion(trackItem.id, 'ORG');
                      void selectLaneVersion(trackItem.id, null);
                    }}
                  >
                    ORG
                  </button>
                )}
                {laneLayerTakes.map((tk, idx) => {
                  const active = activeLayerTakeId === tk.id && !activeSynthVerId;
                  return (
                    <button
                      key={tk.id}
                      type="button"
                      aria-pressed={active}
                      className={`c1-btn c1-btn-xs ${active ? 'c1-btn-cyan' : ''}`}
                      onClick={() => {
                        if (hasSynthVersions) selectSynthVersion(trackItem.id, 'ORG');
                        void selectLaneVersion(trackItem.id, tk.id);
                      }}
                    >
                      #{idx + 1}
                    </button>
                  );
                })}
                {hasSynthVersions && synthVersions.length > 1 && (
                  <SynthVersionPills
                    track={trackItem}
                    variant="board"
                    onAfterSwitch={() => {
                      const sel = useDawStore.getState().selection;
                      if (sel && sel.end > sel.start + 0.05) {
                        dawEngine.auditionTrack(trackItem.id, sel.start, sel.end);
                      } else {
                        dawEngine.auditionTrack(trackItem.id);
                      }
                    }}
                  />
                )}
              </div>
            )}

            <div className="c1-lane-mid-row">
              <div
                className="c1-range-wrap"
                style={{ '--accent-color': isAutoExpanded ? '#ffb700' : laneColor } as React.CSSProperties}
              >
                <div className="c1-slider-track">
                  <div className="c1-slider-fill" style={{ width: `${volPct}%` }} />
                  <div className="c1-slider-thumb" style={{ left: `${volPct}%` }} />
                </div>
                <input
                  type="range"
                  name={`track-volume-${trackItem.id}`}
                  aria-label={`${trackItem.name} Volume`}
                  className="c1-range-input"
                  min={VOLUME_BOUNDS.min}
                  max={VOLUME_BOUNDS.max}
                  step={VOLUME_BOUNDS.step}
                  value={volVal}
                  onPointerDown={selectLane}
                  onClick={(e) => e.stopPropagation()}
                  onDoubleClick={() => handleVolumeChange(VOLUME_BOUNDS.default)}
                  onChange={(e) => handleVolumeChange(parseFloat(e.target.value))}
                />
              </div>

              <div className="c1-msr-row">
                <button
                  type="button"
                  className={`c1-msr-btn ${!isLaneMounted ? 'm-on' : ''}`}
                  aria-label={`Mute ${trackItem.name}`}
                  aria-pressed={!isLaneMounted}
                  onClick={(e) => {
                    e.stopPropagation();
                    selectLane();
                    toggleTrackMounted(trackItem.id);
                  }}
                >
                  M
                </button>
                <button
                  type="button"
                  className={`c1-msr-btn ${trackItem.solo ? 's-on' : ''}`}
                  aria-label={`Solo ${trackItem.name}`}
                  aria-pressed={Boolean(trackItem.solo)}
                  onClick={(e) => {
                    e.stopPropagation();
                    selectLane();
                    dawEngine.clearAuditionFilter();
                    updateTrackMixer(trackItem.id, { solo: !trackItem.solo });
                  }}
                >
                  S
                </button>
              </div>
            </div>

            {!isAutoExpanded && <TrackMeter trackId={trackItem.id} stereo />}
          </>
        )}
      </div>

      <div ref={laneRef} className="c1-lane-wave-area">
        <StageWave
          songId={songId}
          track={trackItem}
          trackId={trackItem.id}
          clip={trackItem.clips[0]}
          audioUrl={trackItem.clips[0]?.url || trackItem.originalUrl}
          totalDuration={totalDuration}
          viewStart={viewStart}
          viewEnd={viewEnd}
          color={laneColor}
          rmsColor={`${laneColor}bb`}
          stereoSplit={false}
          spectralMode={spectralMode}
          showAutomation={isAutoExpanded}
          automationLane={automationLane}
          onSelectTrack={selectLane}
          onSeek={(sec) => {
            selectLane();
            const st = useDawStore.getState();
            st.setPlayhead(sec, true);
            if (st.isPlaying && dawEngine.audition.auditionTrackId !== trackItem.id) {
              dawEngine.auditionTrack(trackItem.id, sec);
            } else {
              dawEngine.seek(sec);
            }
          }}
          onClearActiveExtracted={onClearActiveExtracted}
          onZoomWheel={onZoomWheel}
        />

        {(isSynthTrack || isSynthVersionActiveOnStem) && (
          <div className="c1-notes-overlay">
            <Notes track={trackItem} bpm={bpm} duration={totalDuration} color={laneColor} />
          </div>
        )}

        {isSelected && masterHorizon}

        {isSelected && isManualSelection && selection && selection.end > selection.start && (
          <div className="board-hud-anchor c1-hud-anchor">
            <SegmentHud
              totalDuration={totalDuration}
              laneWidth={effectiveLaneWidth}
              laneViewport={laneViewport}
              laneKind="stem"
              onEditSection={onEditSection}
            />
          </div>
        )}
      </div>
    </div>
  );
};
