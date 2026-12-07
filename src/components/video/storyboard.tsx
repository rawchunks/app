import React from 'react';
import {
  ChevronRight,
  Clapperboard,
  Image as ImageIcon,
  Loader2,
  Maximize2,
  Mic,
  Sliders,
  Sparkles,
} from 'lucide-react';
import { Pager } from '@/components/ui/pager';
import { Tooltip } from '@/components/ui/tooltip';
import { usePager } from '@/hooks/use-pager';
import { clock as formatClock, duration as formatTime } from '@/lib/format';
import type { Bible, Cut, Section, Shot } from '@/lib/video/types';
import { SectionActions } from './controls';
import {
  buildSectionDetail,
  buildShotDetail,
  buildWorldDetail,
  sectionProgressLabel,
  shotLyricSummary,
  shotNumber,
  shotStatusLabel,
  shotVisualStatus,
  transitionLabel,
  type DetailState,
} from './meta';

export interface StoryboardProps {
  baseId: string;
  songTitle: string;
  hasPlan: boolean;
  isPlanning: boolean;
  isPlanningFresh: boolean;
  isSketchingAll: boolean;
  bible: Bible | null;
  sections: Section[];
  selectedSection: Section | null;
  selectedShot: Shot | null;
  sketchingIds: string[];
  busyFrames: Set<string>;
  busyShotIds: Set<string>;
  isCompactViewport: boolean;
  isTabletViewport: boolean;
  isShortViewport: boolean;
  edlCutByShotId: Map<string, Cut>;
  onStartPlan: () => void;
  onSelectSection: (sec: Section, jumpAudio?: boolean) => void;
  onSelectShot: (shot: Shot, openInspector?: boolean) => void;
  onSketchSection: (sectionId: string) => void;
  onRenderSection: (sectionId: string) => void;
  onReplanSection: (sectionId: string) => void;
  onSketchShot: (shotId: string) => void;
  onRenderShot: (shotId: string) => void;
  onOpenDetail: (anchor: HTMLElement | null, detail: DetailState) => void;
}

export const Storyboard: React.FC<StoryboardProps> = ({
  baseId,
  songTitle,
  hasPlan,
  isPlanning,
  isPlanningFresh,
  isSketchingAll,
  bible,
  sections,
  selectedSection,
  selectedShot,
  sketchingIds,
  busyFrames,
  busyShotIds,
  isCompactViewport,
  isTabletViewport,
  isShortViewport,
  edlCutByShotId,
  onStartPlan,
  onSelectSection,
  onSelectShot,
  onSketchSection,
  onRenderSection,
  onReplanSection,
  onSketchShot,
  onRenderShot,
  onOpenDetail,
}) => {
  const sectionShots = selectedSection?.shots ?? [];
  const perPage = isCompactViewport ? 2 : isTabletViewport || isShortViewport ? 4 : 6;
  const pager = usePager(sectionShots, perPage, selectedSection?.id);
  const unsketchedInSection = sectionShots.filter((sh) => !sh.startFrame?.url).length;

  return (
    <div className="video-storyboard-view" role="tabpanel" aria-labelledby={`${baseId}-tab-storyboard`}>
      {!hasPlan ? (
        <div className="video-center-state">
          <span>No storyboard yet.</span>
          <button
            type="button"
            className="video-primary-btn is-hero"
            disabled={isPlanningFresh}
            onClick={onStartPlan}
          >
            <Sparkles size={13} />
            <span>Plan Storyboard</span>
          </button>
        </div>
      ) : (
        <>
          {/* Bounded progressive-disclosure Visual World summary */}
          {bible?.concept && (
            <details className="video-world-disclosure">
              <summary className="video-world-summary">
                <ChevronRight size={13} className="video-world-chevron" aria-hidden="true" />
                <span className="video-world-label">Visual World</span>
                <Tooltip title="Visual World" description={bible.concept}>
                  <span className="video-world-preview">{bible.concept}</span>
                </Tooltip>
                <Tooltip title="Expand Visual World" description="Read full concept, look, palette, lens & lighting">
                  <button
                    type="button"
                    className="video-detail-trigger"
                    aria-label="Inspect full Visual World"
                    onClick={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      onOpenDetail(e.currentTarget, buildWorldDetail(bible, songTitle));
                    }}
                  >
                    <Maximize2 size={11} aria-hidden="true" />
                  </button>
                </Tooltip>
              </summary>
              <div className="video-world-expanded">
                <p className="video-world-concept">{bible.concept}</p>
                {bible.motif && (
                  <div className="video-world-motif">
                    <strong>Motif:</strong> {bible.motif}
                  </div>
                )}
                <div className="video-world-grid">
                  <div>
                    <strong>Look:</strong> {bible.look}
                  </div>
                  <div>
                    <strong>Palette:</strong> {bible.palette}
                  </div>
                  <div>
                    <strong>Lens:</strong> {bible.lens}
                  </div>
                  <div>
                    <strong>Lighting:</strong> {bible.lighting}
                  </div>
                </div>
              </div>
            </details>
          )}

          {/* Section Switcher Pills + Per-Section Actions */}
          <div className="video-sb-head">
            <div className="video-sb-sections" role="tablist" aria-label="Song Sections">
              {sections.map((sec) => {
                const active = selectedSection?.id === sec.id;
                return (
                  <Tooltip
                    key={sec.id}
                    title={sec.label}
                    description={`${formatTime(sec.startSec)}–${formatTime(sec.endSec)} · ${sec.shots.length} shots`}
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={active}
                      className="video-sb-sec-pill"
                      onClick={() => onSelectSection(sec, false)}
                    >
                      <span>{sec.label}</span>
                      <span className="video-sb-sec-count">{sectionProgressLabel(sec)}</span>
                    </button>
                  </Tooltip>
                );
              })}
            </div>

            {selectedSection && (
              <div className="video-sb-actions">
                <SectionActions
                  section={selectedSection}
                  unsketchedCount={unsketchedInSection}
                  isSketchingAll={isSketchingAll}
                  isPlanningFresh={isPlanningFresh}
                  isPlanning={isPlanning}
                  onSketch={onSketchSection}
                  onRender={onRenderSection}
                  onReplan={onReplanSection}
                />
              </div>
            )}
          </div>

          {/* Section Note & Pagination */}
          {selectedSection && (
            <div className="video-sb-subbar">
              <div className="video-sb-note-wrap">
                <span className="video-sb-note">
                  <strong>{selectedSection.label}</strong> · {formatTime(selectedSection.startSec)}–
                  {formatTime(selectedSection.endSec)}
                  {selectedSection.location ? ` · ${selectedSection.location}` : ''}
                  {selectedSection.notes ? ` — ${selectedSection.notes}` : ''}
                </span>
                {(selectedSection.notes || selectedSection.location || selectedSection.tags.length > 0) && (
                  <Tooltip title="Section Notes" description="Read full section notes, location & tags">
                    <button
                      type="button"
                      className="video-detail-trigger"
                      aria-label={`Inspect ${selectedSection.label} notes`}
                      onClick={(e) => onOpenDetail(e.currentTarget, buildSectionDetail(selectedSection))}
                    >
                      <Maximize2 size={11} aria-hidden="true" />
                    </button>
                  </Tooltip>
                )}
              </div>
              <Pager
                page={pager.page}
                totalPages={pager.totalPages}
                onPageChange={pager.setPage}
                label="shots"
                className="video-pager"
              />
            </div>
          )}

          {/* Adaptive Shot Card Grid (6 on tall desktop, 4 on short/tablet, 2 on compact mobile) */}
          <div className="video-sb-grid" data-per-page={perPage}>
            {pager.items.map((shot) => {
              const active = selectedShot?.id === shot.id;
              const isSketching = sketchingIds.includes(shot.id) || busyFrames.has(`${shot.id}:start`);
              const isShotBusy = busyShotIds.has(shot.id);
              const lyrics = shotLyricSummary(shot);
              const visualStatus = shotVisualStatus(shot);
              return (
                <article
                  key={shot.id}
                  className={`video-sb-card ${active ? 'is-active' : ''}`}
                  onClick={() => onSelectShot(shot)}
                >
                  <div className="video-sb-media">
                    {shot.clipUrl ? (
                      <video
                        src={shot.startFrame?.url ? shot.clipUrl : `${shot.clipUrl}#t=0.5`}
                        poster={shot.startFrame?.url}
                        muted
                        playsInline
                        preload="metadata"
                        className="video-sb-img"
                      />
                    ) : shot.startFrame?.url ? (
                      <img src={shot.startFrame.url} alt={shot.prompt} className="video-sb-img" />
                    ) : isSketching ? (
                      <div className="video-shimmer">
                        <Loader2 size={16} className="video-spin" />
                        <span>Sketching frame…</span>
                      </div>
                    ) : (
                      <div className="video-sb-placeholder">
                        <button
                          type="button"
                          className="video-mini-btn"
                          disabled={isSketching}
                          onClick={(e) => {
                            e.stopPropagation();
                            onSketchShot(shot.id);
                          }}
                        >
                          <ImageIcon size={12} />
                          <span>Sketch Frame</span>
                        </button>
                      </div>
                    )}

                    {(isSketching || isShotBusy) && (shot.clipUrl || shot.startFrame?.url) && (
                      <div className="video-sb-busy-badge" aria-live="polite">
                        <Loader2 size={11} className="video-spin" />
                        <span>
                          {isSketching
                            ? 'Sketching…'
                            : shot.status === 'queued'
                              ? 'Queued…'
                              : shot.status === 'checking'
                                ? 'Reviewing…'
                                : 'Rendering…'}
                        </span>
                      </div>
                    )}

                    <div className="video-sb-badges">
                      <span className="video-sb-id">SHOT {shotNumber(shot)}</span>
                      <span className="video-sb-time">
                        {formatClock(shot.startSec)}–{formatClock(shot.endSec)}
                      </span>
                      {(shot.takes?.length ?? 0) > 1 && (
                        <Tooltip title={`${shot.takes!.length} cuts available`}>
                          <span className="video-take-badge">{shot.takes!.length}T</span>
                        </Tooltip>
                      )}
                      {shot.lipSync && (
                        <span className="video-sync-chip">
                          <Mic size={10} /> SYNC
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="video-sb-body">
                    {lyrics && <p className="video-sb-lyrics">“{lyrics}”</p>}
                    <p className="video-sb-prompt">{shot.prompt || 'Direction pending…'}</p>
                    <div className="video-sb-meta-row">
                      <span className="video-sb-chip">{transitionLabel(shot.transition)}</span>
                      <div className="video-sb-meta-right">
                        <Tooltip title={shot.error || (shot.status === 'failed' ? 'Render failed' : 'Shot status')}>
                          <span className={`video-sb-status is-${visualStatus}`}>
                            <span className={`video-micro-ball is-${visualStatus}`} aria-hidden="true" />
                            <span>{shotStatusLabel(shot)}</span>
                          </span>
                        </Tooltip>
                        <Tooltip title="Full Shot Details" description="Read prompt, quality & cut notes">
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
                            <Maximize2 size={11} aria-hidden="true" />
                          </button>
                        </Tooltip>
                      </div>
                    </div>
                    <div className="video-sb-card-actions" onClick={(e) => e.stopPropagation()}>
                      <Tooltip title={shot.startFrame?.url ? 'Re-sketch Frame' : 'Sketch Frame'}>
                        <button
                          type="button"
                          className="video-mini-btn"
                          disabled={isSketching}
                          onClick={() => onSketchShot(shot.id)}
                          aria-label={shot.startFrame?.url ? 'Re-sketch Frame' : 'Sketch Frame'}
                        >
                          {isSketching ? <Loader2 size={11} className="video-spin" /> : <ImageIcon size={11} />}
                          <span className="video-btn-label">{shot.startFrame?.url ? 'Re-sketch' : 'Sketch'}</span>
                        </button>
                      </Tooltip>
                      <Tooltip title="Edit Shot">
                        <button
                          type="button"
                          className="video-mini-btn"
                          onClick={() => onSelectShot(shot, true)}
                          aria-label="Edit Shot"
                        >
                          <Sliders size={11} />
                          <span className="video-btn-label">Edit</span>
                        </button>
                      </Tooltip>
                      <Tooltip title={shot.clipUrl ? 'Re-render Shot' : 'Render Shot'}>
                        <button
                          type="button"
                          className="video-mini-btn"
                          disabled={isShotBusy}
                          onClick={() => onRenderShot(shot.id)}
                          aria-label={shot.clipUrl ? 'Re-render Shot' : 'Render Shot'}
                        >
                          {isShotBusy ? <Loader2 size={11} className="video-spin" /> : <Clapperboard size={11} />}
                          <span className="video-btn-label">
                            {isShotBusy
                              ? shot.status === 'queued'
                                ? 'Queued'
                                : 'Busy'
                              : shot.clipUrl
                                ? 'Re-render'
                                : 'Render'}
                          </span>
                        </button>
                      </Tooltip>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
};
