import React, { useRef } from 'react';
import {
  Check,
  Layers,
  Minimize2,
  Play,
  RotateCcw,
  Split,
  Square,
  Trash2,
  Volume2,
} from 'lucide-react';
import { toast } from 'sonner';
import { Tooltip } from '@/components/ui/tooltip';
import type { Viewport } from '@/components/wave/geometry';
import { Master } from '@/components/wave/master';
import { useSize } from '@/hooks/use-viewport';
import { dawEngine } from '@/lib/daw/engine';
import { formatTrackBadgeCode, getStemColor } from '@/lib/daw/palette';
import { useDawStore } from '@/lib/daw/store';
import type { MasterSegment } from '@/lib/daw/takes';
import {
  VOLUME_BOUNDS,
  findSectionEditForRegion,
  type DAWClip,
  type DAWTrack,
  type Take,
} from '@/lib/daw/types';
import type { Song } from '@/lib/schema';
import { BoardPlayheadLine } from './chrome';
import {
  ClipDragBars,
  ExtractedSelector,
  MasterDents,
  SegmentHud,
  clearNonMasterSolos,
  type ClipDragState,
  type ExtractedTakeDrag,
} from './overlays';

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
  laneWidth: number;
  laneViewport: Viewport;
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
  addLaneTrigger: React.ReactNode;
  utilities: React.ReactNode;
  onSelectTrack?: (trackId: string) => void;
  onIsolateStems?: () => void;
  onToggleMasterExpanded: () => void;
  onExpandMaster: () => void;
  onEditSection?: () => void;
  onViewportChange: (viewport: Viewport) => void;
  onDragChange: (drag: ExtractedTakeDrag | null) => void;
  onClipDragChange: (drag: ClipDragState | null) => void;
  onFocusDent: (take: Take, overlayTrack: DAWTrack | undefined) => void;
  onSelectActiveExtracted: (takeId: string | null | false) => void;
}

export const MasterStage: React.FC<MasterStageProps> = ({
  song,
  masterTrack,
  liveMasterClips,
  masterSegments,
  masterLanes,
  mountableLanes,
  masterRemixTakes,
  allExtractedTakes,
  activeExtractedTake,
  overlays,
  highlighted,
  selectedTrackId,
  duration,
  totalDuration,
  laneWidth,
  laneViewport,
  masterExpanded,
  hasExtractedStems,
  isSeparating,
  isMasterPlaying,
  isManualSelection,
  selectionMatchesTake,
  hasMasterLocalEdits,
  hasNonOriginalActiveTake,
  canRevertMaster,
  mergeableMountedIds,
  drag,
  clipDrag,
  addLaneTrigger,
  utilities,
  onSelectTrack,
  onIsolateStems,
  onToggleMasterExpanded,
  onExpandMaster,
  onEditSection,
  onViewportChange,
  onDragChange,
  onClipDragChange,
  onFocusDent,
  onSelectActiveExtracted,
}) => {
  const takes = useDawStore((s) => s.takes);
  const selection = useDawStore((s) => s.selection);
  const sectionEdits = useDawStore((s) => s.sectionEdits);
  const pendingTake = useDawStore((s) => s.pendingTake);
  const updateTrackMixer = useDawStore((s) => s.updateTrackMixer);
  const updateSectionMixer = useDawStore((s) => s.updateSectionMixer);
  const toggleTrackMounted = useDawStore((s) => s.toggleTrackMounted);
  const selectMasterVersion = useDawStore((s) => s.selectMasterVersion);
  const resetMasterEdits = useDawStore((s) => s.resetMasterEdits);
  const revertToOriginalMaster = useDawStore((s) => s.revertToOriginalMaster);
  const activateTake = useDawStore((s) => s.activateTake);
  const deleteTake = useDawStore((s) => s.deleteTake);
  const mergeTakes = useDawStore((s) => s.mergeTakes);
  const laneRef = useRef<HTMLDivElement | null>(null);
  const { width: ownLaneWidth } = useSize(laneRef);
  const effectiveLaneWidth = ownLaneWidth || laneWidth;

  const isSectionVol = Boolean(selection);
  const activeSectionEdit = isSectionVol ? findSectionEditForRegion(sectionEdits, selection) : null;
  const volVal = isSectionVol
    ? (activeSectionEdit?.volume ?? VOLUME_BOUNDS.default)
    : (masterTrack?.volume ?? VOLUME_BOUNDS.default);

  return (
    <div
      key="stage-master"
      data-track-id="master"
      className={`board-row master board-stage-card is-focus ${takes.some((take) => take.provenance?.region) ? 'expanded' : ''}`}
      onClick={() => {
        onSelectTrack?.('master');
        clearNonMasterSolos();
        dawEngine.stopAuditionTake(true);
        void dawEngine.startTransport(false);
      }}
    >
      <div className="board-track-header board-lane-controller-row">
        <div className="board-controller-left">
          {addLaneTrigger}
          <Tooltip title="Master" description={song.title}>
            <button
              type="button"
              data-guide="board.master-focus"
              className={`board-track-badge board-badge-mst board-track-badge-btn ${
                masterRemixTakes.length > 0 &&
                (!masterTrack?.activeVersionTakeId || masterTrack.activeVersionTakeId === 'MST')
                  ? 'selected'
                  : ''
              }`}
              onClick={(e) => {
                e.stopPropagation();
                if (masterRemixTakes.length > 0) {
                  void selectMasterVersion(null);
                } else {
                  onSelectTrack?.('master');
                }
                clearNonMasterSolos();
                dawEngine.stopAuditionTake(true);
                void dawEngine.startTransport(false);
              }}
            >
              MST
            </button>
          </Tooltip>

          {masterRemixTakes.length > 0 && (
            <div className="board-master-badges" aria-label="Remix version controls">
              {masterRemixTakes.map((take, idx) => {
                const isVersionActive = masterTrack?.activeVersionTakeId === take.id;
                return (
                  <Tooltip
                    key={take.id}
                    title={`Remix #TK${idx + 1}`}
                    description={take.prompt || `Full-song Remix Take #${take.take_number}`}
                  >
                    <button
                      type="button"
                      aria-pressed={isVersionActive}
                      className={`board-take-badge-pill board-badge-sub ${isVersionActive ? 'selected mix-active' : ''}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        void selectMasterVersion(take.id);
                      }}
                    >
                      #TK{idx + 1}
                    </button>
                  </Tooltip>
                );
              })}
            </div>
          )}

          {mountableLanes.length > 0 && (
            <div
              className="board-lane-mount-pills"
              aria-label="Lane mount controls"
              onClick={(e) => e.stopPropagation()}
            >
              {mountableLanes.map((lane) => {
                const isLaneMounted = lane.mounted !== false && !lane.muted;
                const laneColor = getStemColor(lane.name);
                return (
                  <Tooltip
                    key={`mount-pill-${lane.id}`}
                    title={`${lane.name} (${isLaneMounted ? 'Mounted on Master' : 'Unmounted'})`}
                    description={`Click to ${isLaneMounted ? 'unmount/mute' : 'mount/unmute'} ${lane.name} on Master`}
                  >
                    <button
                      type="button"
                      aria-label={`Mount ${lane.name} on Master`}
                      aria-pressed={isLaneMounted}
                      className={`board-track-badge board-badge-sub board-stem-mount-pill ${isLaneMounted ? 'is-mounted selected' : 'is-muted'}`}
                      style={{ '--track-color': laneColor } as React.CSSProperties}
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleTrackMounted(lane.id);
                      }}
                    >
                      {formatTrackBadgeCode(lane)}
                    </button>
                  </Tooltip>
                );
              })}
            </div>
          )}
        </div>

        <div className="board-track-header-bottom board-controller-right">
          <div className="board-fader-wrap">
            <Volume2 size={12} color="var(--accent)" />
            <input
              type="range"
              name="master-volume"
              aria-label={isSectionVol ? 'Master Section Volume' : 'Master Volume'}
              className="board-slider"
              min={VOLUME_BOUNDS.min}
              max={isSectionVol ? VOLUME_BOUNDS.sectionMax : VOLUME_BOUNDS.max}
              step={VOLUME_BOUNDS.step}
              value={volVal}
              onClick={(e) => e.stopPropagation()}
              onDoubleClick={(e) => {
                e.stopPropagation();
                if (isSectionVol) updateSectionMixer({ volume: VOLUME_BOUNDS.default });
                else updateTrackMixer('master', { volume: VOLUME_BOUNDS.default });
              }}
              onChange={(e) => {
                const next = parseFloat(e.target.value);
                if (isSectionVol) updateSectionMixer({ volume: next });
                else updateTrackMixer('master', { volume: next });
              }}
            />
            <span className="board-fader-val">{Math.round(volVal * 100)}%</span>
          </div>

          <div className="board-track-controls">
            <Tooltip
              title={isMasterPlaying ? 'Stop Master' : 'Play Master'}
              description="Toggle Master track playback (Space)"
            >
              <button
                type="button"
                aria-label={isMasterPlaying ? 'Stop Master' : 'Play Master'}
                className={`board-btn-mini play ${isMasterPlaying ? 'active playing' : ''}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onSelectTrack?.('master');
                  clearNonMasterSolos();
                  dawEngine.stopAuditionTake(true);
                  if (isMasterPlaying) {
                    dawEngine.pauseTransport();
                  } else {
                    void dawEngine
                      .startTransport(false)
                      .catch((error) =>
                        toast.error(
                          error instanceof Error ? error.message : 'Could not play the arrangement',
                        ),
                      );
                  }
                }}
              >
                {isMasterPlaying ? <Square size={10} /> : <Play size={10} />}
              </button>
            </Tooltip>

            <Tooltip
              title="Mute"
              description="Silence the original recording. Enabled mounted layers keep playing."
            >
              <button
                type="button"
                aria-label={masterTrack?.muted ? 'Unmute Master' : 'Mute Master'}
                aria-pressed={Boolean(masterTrack?.muted)}
                className={`board-btn-mini mute ${masterTrack?.muted ? 'active' : ''}`}
                onClick={(e) => {
                  e.stopPropagation();
                  updateTrackMixer('master', { muted: !masterTrack?.muted });
                }}
              >
                M
              </button>
            </Tooltip>

            <Tooltip title="Solo" description="Solo master output">
              <button
                type="button"
                aria-label={masterTrack?.solo ? 'Unsolo Master' : 'Solo Master'}
                aria-pressed={Boolean(masterTrack?.solo)}
                className={`board-btn-mini solo ${masterTrack?.solo ? 'active' : ''}`}
                onClick={(e) => {
                  e.stopPropagation();
                  updateTrackMixer('master', { solo: !masterTrack?.solo });
                }}
              >
                S
              </button>
            </Tooltip>

            {canRevertMaster && (
              <Tooltip
                title={hasMasterLocalEdits ? 'Reset Master Edits' : 'Revert to Original Master'}
                description={
                  hasMasterLocalEdits
                    ? 'Reset uncommitted Master volume, mixer, FX, wave, and clip edits'
                    : 'Restore the original recording as the active Master base'
                }
              >
                <button
                  type="button"
                  className="board-btn-mini reset"
                  aria-label="Reset Master"
                  onClick={(e) => {
                    e.stopPropagation();
                    if (hasMasterLocalEdits) {
                      resetMasterEdits();
                      toast.success('Master edits reset');
                      return;
                    }
                    if (hasNonOriginalActiveTake) {
                      void revertToOriginalMaster();
                    }
                  }}
                >
                  <RotateCcw size={10} />
                </button>
              </Tooltip>
            )}

            {masterTrack?.activeVersionTakeId && masterTrack.activeVersionTakeId !== 'MST' && (
              <>
                <Tooltip title="Merge Remix" description="Merge this remix as the new master.">
                  <button
                    type="button"
                    className="board-btn-mini active"
                    data-guide="board.remix-actions"
                    aria-label="Merge Remix version into Master"
                    disabled={Boolean(pendingTake)}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (
                        masterTrack.activeVersionTakeId &&
                        masterTrack.activeVersionTakeId !== 'MST'
                      ) {
                        void activateTake(masterTrack.activeVersionTakeId, 'merge');
                      }
                    }}
                  >
                    <Check size={11} />
                  </button>
                </Tooltip>
                <Tooltip
                  title="Discard Remix"
                  description="Delete this Remix version and restore Master."
                >
                  <button
                    type="button"
                    className="board-btn-mini delete"
                    aria-label="Discard Remix version"
                    disabled={Boolean(pendingTake)}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (
                        masterTrack.activeVersionTakeId &&
                        masterTrack.activeVersionTakeId !== 'MST'
                      ) {
                        void deleteTake(masterTrack.activeVersionTakeId);
                      }
                    }}
                  >
                    <Trash2 size={10} />
                  </button>
                </Tooltip>
              </>
            )}

            <Tooltip
              title={
                !hasExtractedStems
                  ? 'Extract stems'
                  : masterExpanded
                    ? 'Compact waveform'
                    : 'Expand stems'
              }
              description={
                !hasExtractedStems
                  ? 'Isolate the recording into instruments and vocals.'
                  : masterExpanded
                    ? 'Show the master as one waveform. Keep the extracted lanes.'
                    : 'Show instrument and vocal colors in the master waveform.'
              }
            >
              <button
                type="button"
                className="board-btn-mini"
                data-guide="board.separate"
                aria-label={
                  !hasExtractedStems
                    ? 'Extract stems'
                    : masterExpanded
                      ? 'Compact waveform'
                      : 'Expand stems'
                }
                disabled={isSeparating}
                onClick={(event) => {
                  event.stopPropagation();
                  if (!hasExtractedStems) {
                    onExpandMaster();
                    onIsolateStems?.();
                  } else {
                    onToggleMasterExpanded();
                    if (masterExpanded) onSelectTrack?.('master');
                  }
                }}
              >
                {hasExtractedStems && masterExpanded ? <Minimize2 size={11} /> : <Split size={11} />}
              </button>
            </Tooltip>

            <Tooltip
              title="Merge all"
              description={
                hasMasterLocalEdits && !mergeableMountedIds.length
                  ? 'Merge Master edits into the saved master.'
                  : 'Merge all enabled sections and lanes into the master.'
              }
            >
              <button
                type="button"
                className={`board-btn-mini ${hasMasterLocalEdits ? 'active' : ''}`}
                data-guide="board.merge-all"
                aria-label="Merge all mounted sections"
                disabled={Boolean(pendingTake) || (!mergeableMountedIds.length && !hasMasterLocalEdits)}
                onClick={(event) => {
                  event.stopPropagation();
                  void mergeTakes(mergeableMountedIds);
                }}
              >
                <Layers size={11} />
              </button>
            </Tooltip>
          </div>

          {utilities}
        </div>
      </div>

      <div className="board-stage-body">
        <div
          ref={laneRef}
          className="board-track-lane board-lane-waveform-row"
          onClick={(e) => {
            e.stopPropagation();
          }}
        >
          <div className="board-lane-grid" />

          <Master
            audioUrl={masterTrack?.originalUrl ?? masterTrack?.clips[0]?.url}
            timelineDuration={totalDuration}
            segments={masterSegments}
            interactive
            showSelection={isManualSelection}
            onEditSection={onEditSection}
            onSelectTrack={onSelectTrack}
            onViewportChange={onViewportChange}
            lanes={masterExpanded ? masterLanes : []}
            selectedTrackId={selectedTrackId}
            highlighted={highlighted}
            className="board-master-waveform"
          />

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

          <BoardPlayheadLine totalDuration={totalDuration} />
        </div>

        {(activeExtractedTake || isManualSelection) && (
          <div className="board-hud-anchor">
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
      </div>
    </div>
  );
};
