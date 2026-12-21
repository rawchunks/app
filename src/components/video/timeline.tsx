import React, { useEffect } from 'react';
import { Loader2, Lock, Maximize2, Mic, RefreshCw } from 'lucide-react';
import { Pager } from '@/components/ui/pager';
import { Tooltip } from '@/components/ui/tooltip';
import { Preview } from '@/components/wave/preview';
import { usePager } from '@/hooks/use-pager';
import { useScrub } from '@/hooks/use-scrub';
import { clock as formatClock, duration as formatTime } from '@/lib/format';
import type { Song } from '@/lib/schema';
import type { DeckVisualState } from '@/lib/video/deck';
import type { Cut, Score, Section, Shot } from '@/lib/video/types';
import { SectionActions } from './controls';
import {
  buildShotDetail,
  sectionTagBadge,
  sectionVisualStatus,
  shortSectionCode,
  shotNumber,
  shotStatusTitle,
  shotVisualStatus,
  type DetailState,
  type MobilePane,
} from './meta';

export interface TimelineProps {
  song: Song;
  score: Score | null;
  hasPlan: boolean;
  sections: Section[];
  shots: Shot[];
  selectedSection: Section | null;
  selectedShot: Shot | null;
  completedSectionIds: string[];
  sketchingIds: string[];
  busyFrames: Set<string>;
  busyShotIds: Set<string>;
  isSketchingAll: boolean;
  isPlanningFresh: boolean;
  playing: boolean;
  stageView: 'full' | 'shot';
  deckVisual: DeckVisualState;
  durationSec: number;
  displayTime: number;
  isCompactViewport: boolean;
  isTabletViewport: boolean;
  edlCutByShotId: Map<string, Cut>;
  playheadRef: React.RefObject<HTMLDivElement | null>;
  railPlayheadRef: React.RefObject<HTMLDivElement | null>;
  onSelectSection: (sec: Section, jumpAudio?: boolean) => void;
  onSelectShot: (shot: Shot, openInspector?: boolean) => void;
  onSetStageView: (view: 'full' | 'shot') => void;
  onSeek: (sec: number) => void;
  onScrubSeek: (sec: number) => void;
  onSketchSection: (sectionId: string) => void;
  onRenderSection: (sectionId: string) => void;
  onRenderShot: (shotId: string) => void;
  onFocusPane: (pane: MobilePane) => void;
  onOpenDetail: (anchor: HTMLElement | null, detail: DetailState) => void;
}

export const Timeline: React.FC<TimelineProps> = ({
  song,
  score,
  hasPlan,
  sections,
  shots,
  selectedSection,
  selectedShot,
  completedSectionIds,
  sketchingIds,
  busyFrames,
  busyShotIds,
  isSketchingAll,
  isPlanningFresh,
  playing,
  stageView,
  deckVisual,
  durationSec,
  displayTime,
  isCompactViewport,
  isTabletViewport,
  edlCutByShotId,
  playheadRef,
  railPlayheadRef,
  onSelectSection,
  onSelectShot,
  onSetStageView,
  onSeek,
  onScrubSeek,
  onSketchSection,
  onRenderSection,
  onRenderShot,
  onFocusPane,
  onOpenDetail,
}) => {
  const sectionShots = selectedSection?.shots ?? [];
  const perPage = isCompactViewport ? 2 : isTabletViewport ? 3 : 6;
  const pager = usePager(sectionShots, perPage, selectedSection?.id);
  const unsketchedInSection = sectionShots.filter((sh) => !sh.startFrame?.url).length;

  const scrub = useScrub<HTMLDivElement>({
    duration: durationSec,
    currentTime: displayTime,
    onSeek: onScrubSeek,
    step: 1,
    coarseStep: 5,
  });

  // Auto-follow active playing/selected shot across filmstrip pages
  const setFilmstripPage = pager.setPage;
  useEffect(() => {
    const focusId =
      playing && stageView === 'full' ? (deckVisual.activeShotId ?? selectedShot?.id) : selectedShot?.id;
    if (!focusId || sectionShots.length <= perPage) return;
    const idx = sectionShots.findIndex((s) => s.id === focusId);
    if (idx >= 0) {
      const targetPage = Math.floor(idx / perPage);
      setFilmstripPage((prev) => (prev === targetPage ? prev : targetPage));
    }
  }, [playing, stageView, deckVisual.activeShotId, selectedShot?.id, sectionShots, perPage, setFilmstripPage]);

  return (
    <section className="video-timeline" aria-label="Song Timeline">
      {/* Track 1: Clickable Song Sections with Section Status Micro-Balls */}
      <div className="video-track-sections">
        {!hasPlan && !score ? (
          <div className="video-sec-loading" aria-live="polite">
            Analyzing sections…
          </div>
        ) : (
          (hasPlan ? sections : score?.sections ?? []).map((sec) => {
            const pct = durationSec > 0 ? ((sec.endSec - sec.startSec) / durationSec) * 100 : 12.5;
            const active = selectedSection?.id === sec.id;
            const justDone = completedSectionIds.includes(sec.id);
            const secStatus = hasPlan ? sectionVisualStatus(sec as Section) : 'draft';
            return (
              <Tooltip
                key={sec.id}
                title={sec.label}
                description={`${formatTime(sec.startSec)}–${formatTime(sec.endSec)}`}
                style={{ width: `${pct}%`, display: 'flex' }}
              >
                <button
                  type="button"
                  className={`video-sec-tab ${active ? 'is-active' : ''} ${justDone ? 'is-done' : ''}`}
                  style={{ width: '100%' }}
                  aria-label={sec.label}
                  onClick={() => {
                    if (hasPlan) {
                      onSelectSection(sec as Section, true);
                    } else {
                      onSeek(sec.startSec);
                    }
                  }}
                >
                  {hasPlan && <span className={`video-sec-ball is-${secStatus}`} aria-hidden="true" />}
                  <span className="video-sec-tab-full">{sec.label}</span>
                  <span className="video-sec-tab-short" aria-hidden="true">
                    {shortSectionCode(sec.label)}
                  </span>
                </button>
              </Tooltip>
            );
          })
        )}
      </div>

      {/* Track 2: Master Waveform + Energy Shifts + Playhead */}
      <div
        ref={scrub.ref}
        className="video-wave-track"
        aria-label="Timeline scrubber"
        aria-valuetext={formatClock(displayTime)}
        {...scrub.ariaProps}
        {...scrub.handlers}
      >
        <Preview
          audioUrl={song.url}
          songId={song.id}
          timelineDuration={durationSec}
          progress={durationSec > 0 ? displayTime / durationSec : 0}
          showPlayhead={false}
          height={isCompactViewport ? 30 : 46}
          className="video-wave-canvas"
        />
        {score && durationSec > 0 && (
          <div className="video-markers" aria-hidden="true">
            {(score.segments ?? [])
              .filter((t) => t > 0)
              .map((segT, i) => (
                <span
                  key={`seg-${i}`}
                  className="video-shift-line is-drop"
                  style={{ left: `${(segT / durationSec) * 100}%` }}
                />
              ))}
          </div>
        )}
        <div ref={playheadRef} className="video-playhead" aria-hidden="true" />
      </div>

      {/* Track 3: Full-Song All-Scenes Rail */}
      {hasPlan && shots.length > 0 && durationSec > 0 && (
        <div className="video-all-shots-rail" role="group" aria-label="All Song Scenes">
          {shots.map((shot) => {
            const pct = Math.max(0.6, ((shot.endSec - shot.startSec) / durationSec) * 100);
            const isPlayingHere = playing && stageView === 'full' && deckVisual.activeShotId === shot.id;
            const isSelectedHere = selectedShot?.id === shot.id;
            const visualStatus = shotVisualStatus(shot);
            const title = shot.approved ? `${shotStatusTitle(shot)} · Locked` : shotStatusTitle(shot);
            return (
              <Tooltip key={shot.id} title={title} style={{ width: `${pct}%`, display: 'flex' }}>
                <button
                  type="button"
                  className={`video-rail-shot is-${visualStatus} ${shot.approved ? 'is-approved' : ''} ${shot.startFrame?.url ? 'has-sketch' : ''} ${isSelectedHere ? 'is-selected' : ''} ${isPlayingHere ? 'is-playing' : ''}`}
                  style={{ width: '100%' }}
                  onClick={() => {
                    onSelectShot(shot);
                    if (stageView === 'shot') onSetStageView('full');
                  }}
                  aria-label={title}
                >
                  <span className={`video-micro-ball is-${visualStatus}`} aria-hidden="true" />
                  <span className="video-rail-shot-num">{shotNumber(shot)}</span>
                </button>
              </Tooltip>
            );
          })}
          <div ref={railPlayheadRef} className="video-playhead" aria-hidden="true" />
        </div>
      )}

      {/* Track 4: Active Section Paginated Filmstrip */}
      {hasPlan && selectedSection ? (
        <div className="video-filmstrip-wrap">
          <div className="video-filmstrip-head">
            <div className="video-filmstrip-title">
              <strong>{selectedSection.label}</strong>
              <span className="video-dim">
                {formatTime(selectedSection.startSec)}–{formatTime(selectedSection.endSec)}
              </span>
              {sectionTagBadge(selectedSection.label, selectedSection.tags) && (
                <span className="video-tag-chip">
                  [{sectionTagBadge(selectedSection.label, selectedSection.tags)}]
                </span>
              )}
              <Pager
                page={pager.page}
                totalPages={pager.totalPages}
                onPageChange={pager.setPage}
                label="section shots"
                className="video-pager"
              />
            </div>
            <div className="video-filmstrip-actions">
              <SectionActions
                section={selectedSection}
                unsketchedCount={unsketchedInSection}
                isSketchingAll={isSketchingAll}
                isPlanningFresh={isPlanningFresh}
                onSketch={onSketchSection}
                onRender={onRenderSection}
                onOpenBoard={() => onFocusPane('storyboard')}
              />
            </div>
          </div>

          <div
            className="video-filmstrip-grid"
            style={{ gridTemplateColumns: `repeat(${Math.max(1, pager.items.length)}, minmax(0, 1fr))` }}
          >
            {pager.items.map((shot) => {
              const active = selectedShot?.id === shot.id;
              const isPlayingHere = playing && stageView === 'full' && deckVisual.activeShotId === shot.id;
              const isSketching = sketchingIds.includes(shot.id) || busyFrames.has(`${shot.id}:start`);
              const visualStatus = shotVisualStatus(shot);
              const hasTopRightCluster =
                shot.approved || shot.lipSync || (visualStatus === 'failed' && !busyShotIds.has(shot.id));
              return (
                <Tooltip key={shot.id} title={shotStatusTitle(shot)}>
                  <div
                    role="button"
                    tabIndex={0}
                    className={`video-strip-card ${active ? 'is-active' : ''} ${isPlayingHere ? 'is-playing' : ''} is-${visualStatus}`}
                    onClick={() => onSelectShot(shot)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onSelectShot(shot);
                      }
                    }}
                  >
                    <div className="video-strip-thumb">
                      {shot.startFrame?.url ? (
                        <img src={shot.startFrame.url} alt="" className="video-strip-img" />
                      ) : shot.clipUrl ? (
                        <video
                          src={`${shot.clipUrl}#t=0.5`}
                          muted
                          playsInline
                          preload="metadata"
                          className="video-strip-img"
                        />
                      ) : isSketching ? (
                        <div className="video-shimmer">
                          <Loader2 size={14} className="video-spin" />
                        </div>
                      ) : (
                        <div className="video-strip-empty">
                          <span>{shotNumber(shot)}</span>
                        </div>
                      )}
                      <span className="video-strip-num">{shotNumber(shot)}</span>
                      <span className="video-strip-dur">{(shot.endSec - shot.startSec).toFixed(1)}s</span>
                      {hasTopRightCluster && (
                        <div className="video-strip-top-right">
                          {shot.approved && (
                            <span className="video-strip-lock" aria-label="Locked shot">
                              <Lock size={9} aria-hidden="true" />
                            </span>
                          )}
                          {shot.lipSync && (
                            <span className="video-strip-sync" aria-label="Lip-synced vocals">
                              <Mic size={10} aria-hidden="true" />
                            </span>
                          )}
                          {visualStatus === 'failed' && !busyShotIds.has(shot.id) && (
                            <button
                              type="button"
                              className="video-strip-retry"
                              onClick={(e) => {
                                e.stopPropagation();
                                onRenderShot(shot.id);
                              }}
                              aria-label={`Retry Shot ${shotNumber(shot)}`}
                            >
                              <RefreshCw size={10} />
                            </button>
                          )}
                        </div>
                      )}
                      <span className={`video-strip-dot is-${visualStatus}`} aria-hidden="true" />
                    </div>
                    <div className="video-strip-foot">
                      <span className="video-strip-caption">
                        {visualStatus === 'failed' && shot.error ? shot.error : shot.prompt || 'Waiting for direction…'}
                      </span>
                      <button
                        type="button"
                        className="video-detail-trigger"
                        onClick={(e) => {
                          e.stopPropagation();
                          onOpenDetail(
                            e.currentTarget,
                            buildShotDetail(shot, selectedSection, edlCutByShotId.get(shot.id) ?? null),
                          );
                        }}
                        aria-label={`Inspect Shot ${shotNumber(shot)} details`}
                      >
                        <Maximize2 size={10} aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                </Tooltip>
              );
            })}
          </div>
        </div>
      ) : (
        <div className="video-idle-strip">
          <span>Click Plan above or describe a visual concept in the Director panel to map every section.</span>
        </div>
      )}
    </section>
  );
};
