import React, { useRef } from 'react';
import { Check, Play, RotateCcw, Square, Trash2, Volume2 } from 'lucide-react';
import { toast } from 'sonner';
import { Tooltip } from '@/components/ui/tooltip';
import type { Viewport } from '@/components/wave/geometry';
import { Range } from '@/components/wave/range';
import { useSize } from '@/hooks/use-viewport';
import { computeSilenceGaps } from '@/lib/daw/clips';
import { dawEngine } from '@/lib/daw/engine';
import { formatTrackBadgeFull, getStemColor } from '@/lib/daw/palette';
import { useDawStore } from '@/lib/daw/store';
import { isLayerTake, layerTrackName } from '@/lib/daw/takes';
import { VOLUME_BOUNDS, isIdentityWaveSculpt, type DAWTrack } from '@/lib/daw/types';
import { Clip } from '../clip/clip';
import { Notes } from '../notes';
import { SynthVersionPills } from '../toolbox/shared';
import { BoardPlayheadLine } from './chrome';
import {
  ClipDragBar,
  SegmentHud,
  useBackgroundRangeDrag,
  type ClipDragState,
} from './overlays';

const STATIC_VIEWPORT: Viewport = { zoomFactor: 1, viewOffset: 0 };

export interface LaneStageProps {
  trackItem: DAWTrack;
  selectedTrackId: string;
  laneTracks: readonly DAWTrack[];
  playingTakeId: string | null;
  totalDuration: number;
  laneWidth: number;
  laneViewport: Viewport;
  isCoarse: boolean;
  isManualSelection: boolean;
  clipDrag: ClipDragState | null;
  addLaneTrigger: React.ReactNode;
  utilities: React.ReactNode;
  masterHorizon: React.ReactNode;
  onSelectTrack?: (trackId: string) => void;
  onEditSection?: () => void;
  onViewportChange: (viewport: Viewport) => void;
  onClipDragChange: (drag: ClipDragState | null) => void;
  onClearActiveExtracted: () => void;
}

export const LaneStage: React.FC<LaneStageProps> = ({
  trackItem,
  selectedTrackId,
  laneTracks,
  playingTakeId,
  totalDuration,
  laneWidth,
  laneViewport,
  isCoarse,
  isManualSelection,
  clipDrag,
  addLaneTrigger,
  utilities,
  masterHorizon,
  onSelectTrack,
  onEditSection,
  onViewportChange,
  onClipDragChange,
  onClearActiveExtracted,
}) => {
  const tracks = useDawStore((s) => s.tracks);
  const takes = useDawStore((s) => s.takes);
  const bpm = useDawStore((s) => s.bpm);
  const isPlaying = useDawStore((s) => s.isPlaying);
  const selection = useDawStore((s) => s.selection);
  const pendingTake = useDawStore((s) => s.pendingTake);
  const setPlayhead = useDawStore((s) => s.setPlayhead);
  const setSelection = useDawStore((s) => s.setSelection);
  const updateTrackMixer = useDawStore((s) => s.updateTrackMixer);
  const toggleTrackMounted = useDawStore((s) => s.toggleTrackMounted);
  const selectLaneVersion = useDawStore((s) => s.selectLaneVersion);
  const selectSynthVersion = useDawStore((s) => s.selectSynthVersion);
  const resetTrackSculpt = useDawStore((s) => s.resetTrackSculpt);
  const activateTake = useDawStore((s) => s.activateTake);
  const mergeTakes = useDawStore((s) => s.mergeTakes);
  const deleteTake = useDawStore((s) => s.deleteTake);
  const removeTrack = useDawStore((s) => s.removeTrack);

  const laneRef = useRef<HTMLDivElement | null>(null);
  const { width: ownLaneWidth } = useSize(laneRef);
  const effectiveLaneWidth = ownLaneWidth || laneWidth;
  const startBackgroundDrag = useBackgroundRangeDrag(totalDuration, onClearActiveExtracted);

  const isSelected = selectedTrackId === trackItem.id;
  const anySoloed = tracks.some((t) => t.solo);
  const isDimmed =
    (anySoloed && !trackItem.solo) ||
    (laneTracks.some((track) => track.id === selectedTrackId) && !isSelected && !anySoloed);
  const isLaneMounted = trackItem.mounted !== false && !trackItem.muted;
  const isTrackPlaying =
    isPlaying &&
    (playingTakeId === trackItem.id ||
      (!playingTakeId && isLaneMounted && (!anySoloed || trackItem.solo)));

  const brandColor = getStemColor(trackItem.name);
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
  const safeDur = Math.max(totalDuration, 1);

  return (
    <div
      key={`stage-lane-${trackItem.id}`}
      data-track-id={trackItem.id}
      className={`board-row board-stage-card is-focus ${laneLayerTakes.length > 0 || hasSynthVersions ? 'has-versions' : ''} ${isSelected ? 'selected' : ''} ${isDimmed ? 'dimmed' : ''}`}
      onClick={() => {
        onSelectTrack?.(trackItem.id);
        dawEngine.auditionTrack(trackItem.id);
      }}
    >
      <div className="board-track-header board-lane-controller-row">
        <div className="board-controller-left">
          {addLaneTrigger}
          <Tooltip title={trackItem.name} description={`Stem channel: ${trackItem.name}`}>
            <span
              className="board-track-badge board-badge-track board-track-badge-colored"
              style={{ '--track-color': brandColor } as React.CSSProperties}
            >
              {formatTrackBadgeFull(trackItem)}
            </span>
          </Tooltip>

          {(hasSynthVersions || laneLayerTakes.length > 0) && (
            <div
              data-guide="board.layer-versions"
              data-guide-entity={trackItem.id}
              className="board-category-badges-row"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="board-category-badges-list">
                {hasOriginal && (
                  <Tooltip title="Original Stem" description={`Original ${trackItem.name} stem`}>
                    <button
                      type="button"
                      aria-pressed={!activeLayerTakeId && !activeSynthVerId}
                      className={`board-take-badge-pill board-badge-sub ${!activeLayerTakeId && !activeSynthVerId ? 'selected mix-active' : ''}`}
                      onClick={() => {
                        if (hasSynthVersions) {
                          selectSynthVersion(trackItem.id, 'ORG');
                        }
                        void selectLaneVersion(trackItem.id, null).then(() => {
                          dawEngine.auditionTrack(trackItem.id);
                        });
                      }}
                    >
                      ORG
                    </button>
                  </Tooltip>
                )}
                {laneLayerTakes.map((take, idx) => {
                  const isVersionActive = activeLayerTakeId === take.id && !activeSynthVerId;
                  return (
                    <Tooltip
                      key={take.id}
                      title={`${trackItem.name} Layer #${idx + 1}`}
                      description={take.prompt || `Layer Take #${take.take_number}`}
                    >
                      <button
                        type="button"
                        aria-pressed={isVersionActive}
                        className={`board-take-badge-pill board-badge-sub ${isVersionActive ? 'selected mix-active' : ''}`}
                        onClick={() => {
                          if (hasSynthVersions) {
                            selectSynthVersion(trackItem.id, 'ORG');
                          }
                          void selectLaneVersion(trackItem.id, take.id).then(() => {
                            dawEngine.auditionTrack(trackItem.id);
                          });
                        }}
                      >
                        #{idx + 1}
                      </button>
                    </Tooltip>
                  );
                })}
                {hasSynthVersions && (
                  <SynthVersionPills
                    track={trackItem}
                    variant="board"
                    onAfterSwitch={() => dawEngine.auditionTrack(trackItem.id)}
                  />
                )}
              </div>
            </div>
          )}
        </div>

        <div className="board-controller-right">
          <div className="board-fader-wrap">
            <Volume2 size={12} color={brandColor} />
            <Tooltip
              title="Double-click to reset volume to 100%"
              className="board-fader-slider-wrap"
            >
              <input
                type="range"
                name={`track-volume-${trackItem.id}`}
                aria-label={`${trackItem.name} Volume`}
                className="board-slider"
                min={VOLUME_BOUNDS.min}
                max={VOLUME_BOUNDS.max}
                step={VOLUME_BOUNDS.step}
                value={trackItem.volume}
                onClick={(e) => e.stopPropagation()}
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  updateTrackMixer(trackItem.id, { volume: VOLUME_BOUNDS.default });
                }}
                onChange={(e) =>
                  updateTrackMixer(trackItem.id, { volume: parseFloat(e.target.value) })
                }
              />
            </Tooltip>
            <span className="board-fader-val">{Math.round(trackItem.volume * 100)}%</span>
          </div>

          <div className="board-track-controls">
            <Tooltip
              title={isTrackPlaying ? 'Stop track' : 'Audition track'}
              description={`Solo audition of ${trackItem.name}`}
            >
              <button
                type="button"
                data-guide="board.lane-play"
                aria-label={isTrackPlaying ? `Stop ${trackItem.name}` : `Play ${trackItem.name}`}
                className={`board-btn-mini play ${isTrackPlaying ? 'active playing' : ''}`}
                onClick={(e) => {
                  e.stopPropagation();
                  if (isTrackPlaying) {
                    dawEngine.pauseTransport();
                  } else {
                    onSelectTrack?.(trackItem.id);
                    dawEngine.auditionTrack(trackItem.id);
                  }
                }}
              >
                {isTrackPlaying ? <Square size={10} /> : <Play size={10} />}
              </button>
            </Tooltip>

            <Tooltip
              title={isLaneMounted ? 'Mute / Unmount from Master' : 'Unmute / Mount on Master'}
              description={`Toggle ${trackItem.name} on/off in Master playback`}
            >
              <button
                type="button"
                aria-label={`Mute ${trackItem.name}`}
                aria-pressed={!isLaneMounted}
                className={`board-btn-mini mute ${!isLaneMounted ? 'active' : ''}`}
                onClick={(e) => {
                  e.stopPropagation();
                  toggleTrackMounted(trackItem.id);
                }}
              >
                M
              </button>
            </Tooltip>

            <Tooltip
              title="Solo"
              description={`Play only ${trackItem.name} (or together with Master when off)`}
            >
              <button
                type="button"
                aria-label={`Solo ${trackItem.name}`}
                aria-pressed={Boolean(trackItem.solo)}
                className={`board-btn-mini solo ${trackItem.solo ? 'active' : ''}`}
                onClick={(e) => {
                  e.stopPropagation();
                  dawEngine.clearAuditionFilter();
                  updateTrackMixer(trackItem.id, { solo: !trackItem.solo });
                }}
              >
                S
              </button>
            </Tooltip>

            {(isTrackSculpted || activeLayerTakeId || (trackItem.type === 'stem' && activeSynthVerId)) && (
              <Tooltip
                title="Reset Track"
                description={`Reset ${trackItem.name} to original unsculpted stem`}
              >
                <button
                  type="button"
                  className="board-btn-mini"
                  aria-label={`Reset ${trackItem.name}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    resetTrackSculpt(trackItem.id);
                    if (activeLayerTakeId) {
                      void selectLaneVersion(trackItem.id, null);
                    }
                    if (trackItem.type === 'stem' && activeSynthVerId) {
                      selectSynthVersion(trackItem.id, 'ORG');
                    }
                    toast.success(`${trackItem.name} reset to original`);
                  }}
                >
                  <RotateCcw size={10} />
                </button>
              </Tooltip>
            )}

            {canMergeLane && (
              <Tooltip
                title={`Merge ${trackItem.name}`}
                description={
                  activeLayerTakeId
                    ? `Merge this layer into the ${trackItem.name} lane`
                    : `Bake ${trackItem.name} directly into Master`
                }
              >
                <button
                  type="button"
                  className="board-btn-mini active"
                  data-guide-entity={trackItem.id}
                  data-guide={activeLayerTakeId ? 'board.layer-merge' : 'board.lane-merge'}
                  aria-label={
                    activeLayerTakeId
                      ? `Merge Layer into ${trackItem.name}`
                      : `Merge ${trackItem.name} into Master`
                  }
                  disabled={Boolean(pendingTake)}
                  onClick={(e) => {
                    e.stopPropagation();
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
                  <Check size={10} />
                </button>
              </Tooltip>
            )}

            {canDeleteLaneOrTake && (
              <Tooltip
                title={
                  activeLayerTakeId || laneLayerTakes.length > 0
                    ? 'Discard Layer'
                    : `Delete ${trackItem.name}`
                }
                description={
                  activeLayerTakeId || laneLayerTakes.length > 0
                    ? 'Remove unmerged layer take'
                    : `Delete ${trackItem.name} lane`
                }
              >
                <button
                  type="button"
                  className="board-btn-mini delete"
                  aria-label={
                    activeLayerTakeId || laneLayerTakes.length > 0
                      ? 'Discard Layer take'
                      : `Delete ${trackItem.name} lane`
                  }
                  disabled={Boolean(pendingTake)}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (activeLayerTakeId) {
                      void deleteTake(activeLayerTakeId);
                    } else if (laneLayerTakes.length > 0) {
                      void deleteTake(laneLayerTakes[laneLayerTakes.length - 1].id);
                    } else if (!hasOriginal) {
                      removeTrack(trackItem.id);
                    }
                  }}
                >
                  <Trash2 size={10} />
                </button>
              </Tooltip>
            )}
          </div>

          {utilities}
        </div>
      </div>

      <div className="board-stage-body">
        <div
          ref={laneRef}
          className="board-track-lane board-lane-waveform-row"
          onPointerDown={startBackgroundDrag}
          onClick={(e) => {
            e.stopPropagation();
            const rect = e.currentTarget.getBoundingClientRect();
            const ratio =
              rect.width > 0 ? Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)) : 0;
            const targetTime = ratio * totalDuration;
            onSelectTrack?.(trackItem.id);
            setPlayhead(targetTime, true);
            dawEngine.auditionTrack(trackItem.id, targetTime);
          }}
        >
          <div className="board-lane-grid" />

          {masterHorizon}

          {(isSynthTrack || isSynthVersionActiveOnStem) && (
            <Notes track={trackItem} bpm={bpm} duration={totalDuration} color={brandColor} />
          )}

          {!isSynthVersionActiveOnStem &&
            (trackItem.clips.length > 0 || Boolean(trackItem.originalUrl)) &&
            computeSilenceGaps(trackItem.clips, totalDuration).map((gap) => (
              <div
                key={`hole-${trackItem.id}-${gap.start.toFixed(3)}`}
                className="board-silence-hole"
                aria-label="Silence hole"
                style={
                  {
                    '--start-pct': `${(gap.start / totalDuration) * 100}%`,
                    '--width-pct': `${((gap.end - gap.start) / totalDuration) * 100}%`,
                  } as React.CSSProperties
                }
              />
            ))}

          {!isSynthVersionActiveOnStem &&
            trackItem.clips
              .filter((c) => Boolean(c.url))
              .map((c) => {
                const isDraggingThis =
                  clipDrag?.trackId === trackItem.id && clipDrag.clipId === c.id;
                const liveStart = isDraggingThis ? clipDrag.startTime : c.startTime;
                const canDragClip =
                  trackItem.clips.length > 1 ||
                  c.startTime > 0.02 ||
                  c.duration < totalDuration - 0.1;
                return (
                  <div
                    key={c.id}
                    className="board-clip-container"
                    style={
                      {
                        '--start-pct': `${(liveStart / totalDuration) * 100}%`,
                        '--width-pct': `${(c.duration / totalDuration) * 100}%`,
                      } as React.CSSProperties
                    }
                  >
                    {canDragClip && (
                      <ClipDragBar
                        trackId={trackItem.id}
                        clip={c}
                        liveStart={liveStart}
                        totalDuration={totalDuration}
                        color={brandColor}
                        ariaLabel={`Drag ${c.name}`}
                        inLane
                        isDragging={isDraggingThis}
                        onDragChange={onClipDragChange}
                      />
                    )}
                    <Clip
                      clip={c}
                      color={brandColor}
                      trackId={trackItem.id}
                      enableSelection
                      onViewportChange={onViewportChange}
                    />
                  </div>
                );
              })}

          {(isSynthTrack || isSynthVersionActiveOnStem) &&
            selection &&
            selection.end > selection.start && (
              <Range
                selection={{
                  start: Math.max(0, Math.min(1, selection.start / safeDur)),
                  end: Math.max(0, Math.min(1, selection.end / safeDur)),
                }}
                viewport={STATIC_VIEWPORT}
                laneWidth={effectiveLaneWidth}
                isCoarse={isCoarse}
                containerRef={laneRef}
                className="board-universal-selection"
                minSpan={Math.min(0.5 / safeDur, 0.25)}
                onChange={(next) => {
                  const nextStart = Math.max(0, Math.min(safeDur - 0.5, next.start * safeDur));
                  const nextEnd = Math.min(safeDur, Math.max(nextStart + 0.5, next.end * safeDur));
                  setSelection({
                    start: Number(nextStart.toFixed(2)),
                    end: Number(nextEnd.toFixed(2)),
                  });
                }}
                onTap={(clientX) => {
                  const rect = laneRef.current?.getBoundingClientRect();
                  if (!rect || rect.width <= 0) return;
                  const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
                  const sec = ratio * safeDur;
                  setPlayhead(sec, true);
                  onSelectTrack?.(trackItem.id);
                  dawEngine.auditionTrack(trackItem.id, sec);
                }}
              />
            )}

          <BoardPlayheadLine totalDuration={totalDuration} />
        </div>

        {selection && selection.end > selection.start && (
          <div className="board-hud-anchor">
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
