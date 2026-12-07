import React, { useRef } from 'react';
import { Tooltip } from '@/components/ui/tooltip';
import type { Viewport } from '@/components/wave/geometry';
import { Range } from '@/components/wave/range';
import { useSize } from '@/hooks/use-viewport';
import { dawEngine } from '@/lib/daw/engine';
import { useDawStore } from '@/lib/daw/store';
import { mounted, preview, taskLabel } from '@/lib/daw/takes';
import type { DAWTrack, Take } from '@/lib/daw/types';
import { mmss } from '@/lib/format';
import { Clip } from '../clip/clip';
import { BoardPlayheadLine } from './chrome';
import {
  SegmentHud,
  TakeActions,
  getExtractedTakeInterval,
  useBackgroundRangeDrag,
  type ExtractedTakeDrag,
} from './overlays';

const STATIC_VIEWPORT: Viewport = { zoomFactor: 1, viewOffset: 0 };

export interface TakeStageProps {
  category: string;
  catTakes: Take[];
  currentTake: Take;
  allExtractedTakes: readonly Take[];
  overlays: readonly DAWTrack[];
  selectedTrackId: string;
  playingTakeId: string | null;
  totalDuration: number;
  laneWidth: number;
  laneViewport: Viewport;
  isCoarse: boolean;
  drag: ExtractedTakeDrag | null;
  addLaneTrigger: React.ReactNode;
  utilities: React.ReactNode;
  masterHorizon: React.ReactNode;
  onEditSection?: () => void;
  onViewportChange: (viewport: Viewport) => void;
  onSwapCategoryTake: (category: string, take: Take, catTakes: Take[]) => void;
  onPlayTake: (
    take: Take,
    e?: React.MouseEvent<HTMLElement>,
    focusTake?: boolean,
    targetSec?: number,
  ) => Promise<void>;
  onSelectCategoryTakeId: (category: string, takeId: string) => void;
  onClearActiveExtracted: () => void;
}

export const TakeStage: React.FC<TakeStageProps> = ({
  category,
  catTakes,
  currentTake,
  allExtractedTakes,
  overlays,
  selectedTrackId,
  playingTakeId,
  totalDuration,
  laneWidth,
  laneViewport,
  isCoarse,
  drag,
  addLaneTrigger,
  utilities,
  masterHorizon,
  onEditSection,
  onViewportChange,
  onSwapCategoryTake,
  onPlayTake,
  onSelectCategoryTakeId,
  onClearActiveExtracted,
}) => {
  const tracks = useDawStore((s) => s.tracks);
  const takes = useDawStore((s) => s.takes);
  const isPlaying = useDawStore((s) => s.isPlaying);
  const selection = useDawStore((s) => s.selection);
  const setPlayhead = useDawStore((s) => s.setPlayhead);
  const setSelection = useDawStore((s) => s.setSelection);
  const toggleTake = useDawStore((s) => s.toggleTake);

  const laneRef = useRef<HTMLDivElement | null>(null);
  const { width: ownLaneWidth } = useSize(laneRef);
  const effectiveLaneWidth = ownLaneWidth || laneWidth;
  const startBackgroundDrag = useBackgroundRangeDrag(totalDuration, onClearActiveExtracted);

  const categoryTitle = taskLabel(category);
  const takeRange = getExtractedTakeInterval(currentTake, overlays, totalDuration, drag);
  const isCurrentActive = Boolean(takeRange.overlayTrack && !takeRange.overlayTrack.muted);
  const isTakePlaying =
    isPlaying &&
    (playingTakeId === currentTake.id || (!playingTakeId && isCurrentActive));
  const isSelected = selectedTrackId === currentTake.id;
  const safeDur = Math.max(totalDuration, 1);

  return (
    <div
      key={`stage-take-${currentTake.id}`}
      data-track-id={currentTake.id}
      className={`board-row board-stage-card is-focus ${isSelected ? 'selected' : ''} ${isCurrentActive ? 'active-take' : ''}`}
      onClick={() => {
        void onPlayTake(currentTake);
      }}
    >
      <div className="board-track-header board-lane-controller-row">
        <div className="board-controller-left">
          {addLaneTrigger}
          <Tooltip
            title={categoryTitle}
            description={`Take #${currentTake.take_number} • Click to color/uncolor on Master`}
          >
            <button
              type="button"
              className={`board-track-badge board-badge-track board-track-badge-category ${isCurrentActive ? 'active' : ''}`}
              aria-label={`Category: ${categoryTitle}, Take #${currentTake.take_number}`}
              onClick={(e) => {
                e.stopPropagation();
                onSelectCategoryTakeId(category, currentTake.id);
                void toggleTake(currentTake.id);
              }}
            >
              {categoryTitle}
            </button>
          </Tooltip>

          <div
            className="board-category-badges-row"
            aria-label={`${categoryTitle} take selector`}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="board-category-badges-list">
              {catTakes.map((take) => {
                const isTakeSelected = currentTake.id === take.id;
                const isTakeMixActive = mounted(take, tracks, takes);
                return (
                  <Tooltip
                    key={take.id}
                    title={`${categoryTitle} #${take.take_number}${isTakeMixActive ? ' · Mounted on Master' : ''}`}
                    description={`Swap ${categoryTitle} lane to Take #${take.take_number}`}
                  >
                    <button
                      type="button"
                      aria-label={`Swap ${categoryTitle} to Take #${take.take_number}`}
                      aria-pressed={isTakeSelected}
                      className={`board-take-badge-pill board-badge-sub ${isTakeSelected ? 'selected' : ''} ${isTakeMixActive ? 'mix-active' : ''}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        onSwapCategoryTake(category, take, catTakes);
                      }}
                    >
                      #{take.take_number}
                    </button>
                  </Tooltip>
                );
              })}
            </div>
          </div>

          {currentTake.editing_start != null && currentTake.editing_end != null && (
            <span className="board-take-interval-label">
              [{mmss(currentTake.editing_start)} ➔ {mmss(currentTake.editing_end)}]
            </span>
          )}
        </div>

        <div className="board-controller-right">
          <div className="board-track-controls">
            <TakeActions
              variant="header"
              take={currentTake}
              allExtractedTakes={allExtractedTakes}
              overlays={overlays}
              totalDuration={totalDuration}
              drag={drag}
              isPlayingTarget={isTakePlaying}
              onPlayHeader={() => void onPlayTake(currentTake)}
            />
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
            void onPlayTake(currentTake, e);
          }}
        >
          <div className="board-lane-grid" />

          {masterHorizon}

          {currentTake.url ? (
            <div
              className="board-clip-container"
              style={
                {
                  '--start-pct': `${(takeRange.start / totalDuration) * 100}%`,
                  '--width-pct': `${((takeRange.end - takeRange.start) / totalDuration) * 100}%`,
                } as React.CSSProperties
              }
            >
              <Clip
                clip={{
                  id: currentTake.id,
                  name: `Take #${currentTake.take_number}`,
                  url: currentTake.url,
                  startTime: takeRange.start,
                  duration: takeRange.end - takeRange.start,
                  offset: preview(currentTake).start,
                }}
                color={isCurrentActive ? '#00ff41' : '#00ccff'}
                enableSelection
                onSeek={(sec) => void onPlayTake(currentTake, undefined, true, sec)}
                onViewportChange={onViewportChange}
              />
            </div>
          ) : null}

          {!currentTake.url && selection && selection.end > selection.start && (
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
                dawEngine.stopAuditionTake(true);
                dawEngine.seek(sec);
                void dawEngine.startTransport(false);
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
