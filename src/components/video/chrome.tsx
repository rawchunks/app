import React from 'react';
import {
  ArrowLeft,
  Clapperboard,
  Download,
  Film,
  Image as ImageIcon,
  Keyboard,
  Layers,
  Loader2,
  MoreHorizontal,
  Save,
  Sparkles,
  Square,
  Trash2,
} from 'lucide-react';
import { AccountChip } from '@/components/auth/chip';
import { Session } from '@/components/session/trigger';
import { Button } from '@/components/ui/button';
import { Glitch } from '@/components/ui/glitch';
import { Popover } from '@/components/ui/popover';
import { Tooltip } from '@/components/ui/tooltip';
import { Transport } from '@/components/ui/transport';
import type { Song } from '@/lib/schema';
import { formatCr, VIDEO_COSTS } from '@/lib/video/pricing';
import type { Quality, Score } from '@/lib/video/types';
import { QualityControl } from './controls';
import type { CenterView, HeroCta, MobilePane } from './meta';

export interface HeaderProps {
  song: Song;
  score: Score | null;
  hasPlan: boolean;
  readyCount: number;
  sketchedCount: number;
  shotCount: number;
  playing: boolean;
  loop: boolean;
  displayTime: number;
  durationSec: number;
  onBack: () => void;
  onTogglePlay: () => void;
  onStop: () => void;
  onReturnToZero: () => void;
  onToggleLoop: () => void;
  onOpenShortcuts: () => void;
}

export const Header: React.FC<HeaderProps> = ({
  song,
  score,
  hasPlan,
  readyCount,
  sketchedCount,
  shotCount,
  playing,
  loop,
  displayTime,
  durationSec,
  onBack,
  onTogglePlay,
  onStop,
  onReturnToZero,
  onToggleLoop,
  onOpenShortcuts,
}) => (
  <header className="editor-header-bar">
    <div className="editor-header-left">
      <Tooltip title="Return to Workspace" description="Back to your songs">
        <Button variant="ghost" size="sm" onClick={onBack} className="editor-back-btn" aria-label="Return to Workspace">
          <ArrowLeft size={14} /> <span className="editor-btn-label">WORKSPACE</span>
        </Button>
      </Tooltip>
      <div className="editor-header-text">
        <div className="editor-title-row">
          <Tooltip title={song.title} description="Active track">
            <Glitch text={song.title} className="editor-track-title" />
          </Tooltip>
        </div>
        <div className="editor-track-sub">
          {score ? (
            <>
              <span>{score.bpm} BPM</span>
              <span>•</span>
              <span>{score.meter}/4</span>
              {hasPlan && (
                <>
                  <span>•</span>
                  <span>
                    {readyCount > 0 ? `${readyCount}/${shotCount} CLIPS` : `${sketchedCount}/${shotCount} SKETCHES`}
                  </span>
                </>
              )}
            </>
          ) : (
            <span>Analyzing…</span>
          )}
        </div>
      </div>
    </div>

    <Transport
      isPlaying={playing}
      loop={loop}
      currentTime={displayTime}
      duration={durationSec}
      onTogglePlay={onTogglePlay}
      onStop={onStop}
      onReturnToZero={onReturnToZero}
      onToggleLoop={onToggleLoop}
      ariaLabel="Playback Transport"
    />

    <div className="editor-header-actions">
      <Tooltip title="Keyboard Shortcuts" description="View video editor shortcuts" shortcut="?">
        <button
          type="button"
          className="editor-transport-btn editor-shortcuts-btn"
          onClick={onOpenShortcuts}
          aria-label="Keyboard shortcuts"
        >
          <Keyboard size={13} />
        </button>
      </Tooltip>
      <Session />
      <AccountChip />
    </div>
  </header>
);

export interface ToolbarProps {
  baseId: string;
  centerView: CenterView;
  score: Score | null;
  quality: Quality;
  hasPlan: boolean;
  hasPendingConcepts: boolean;
  hasApprovedConcept: boolean;
  conceptCount: number;
  sectionCount: number;
  shotCount: number;
  readyCount: number;
  sketchedCount: number;
  unsketchedCount: number;
  sketchEstimate: { halfCr: number; allCr: number };
  remainingRenderCount: number;
  renderBatchCr: number;
  hasAssembledMaster: boolean;
  isAssemblyStale: boolean;
  downloadableUrl: string | null;
  downloadingKey: string | null;
  heroCta: HeroCta;
  isPlanningFresh: boolean;
  isSketchingAll: boolean;
  isAssembling: boolean;
  busySaving: boolean;
  runningOpsCount: number;
  hasOverflowActions: boolean;
  overflowOpen: boolean;
  overflowBtnRef: React.RefObject<HTMLButtonElement | null>;
  onFocusPane: (pane: MobilePane) => void;
  onQualityChange: (q: Quality) => void;
  onStopPipeline: () => void;
  onOpenConcepts: () => void;
  onStartPlan: () => void;
  onOpenSketchModal: () => void;
  onRenderBatch: () => void;
  onOpenUpscale: (mode: 'assemble' | 'save') => void;
  onDownloadMaster: () => void;
  onOpenDiscard: () => void;
  onToggleOverflow: () => void;
}

export const Toolbar: React.FC<ToolbarProps> = ({
  baseId,
  centerView,
  score,
  quality,
  hasPlan,
  hasPendingConcepts,
  hasApprovedConcept,
  conceptCount,
  sectionCount,
  shotCount,
  readyCount,
  sketchedCount,
  unsketchedCount,
  sketchEstimate,
  remainingRenderCount,
  renderBatchCr,
  hasAssembledMaster,
  isAssemblyStale,
  downloadableUrl,
  downloadingKey,
  heroCta,
  isPlanningFresh,
  isSketchingAll,
  isAssembling,
  busySaving,
  runningOpsCount,
  hasOverflowActions,
  overflowOpen,
  overflowBtnRef,
  onFocusPane,
  onQualityChange,
  onStopPipeline,
  onOpenConcepts,
  onStartPlan,
  onOpenSketchModal,
  onRenderBatch,
  onOpenUpscale,
  onDownloadMaster,
  onOpenDiscard,
  onToggleOverflow,
}) => (
  <div className="video-toolbar" role="toolbar" aria-label="Workspace Controls">
    <div className="video-view-tabs" role="tablist" aria-label="Canvas View">
      <Tooltip title="Cinema Player" description="Preview synced video against audio timeline">
        <button
          type="button"
          role="tab"
          id={`${baseId}-tab-player`}
          aria-selected={centerView === 'player'}
          className="video-view-tab"
          onClick={() => onFocusPane('player')}
        >
          <Film size={13} aria-hidden="true" />
          <span>Player</span>
        </button>
      </Tooltip>
      <Tooltip title="Storyboard Grid" description="Review section script, keyframes, and per-shot status">
        <button
          type="button"
          role="tab"
          id={`${baseId}-tab-storyboard`}
          aria-selected={centerView === 'storyboard'}
          className="video-view-tab"
          onClick={() => onFocusPane('storyboard')}
        >
          <Layers size={13} aria-hidden="true" />
          <span>Storyboard{hasPlan ? ` (${sectionCount})` : ''}</span>
        </button>
      </Tooltip>
    </div>

    <div className="video-toolbar-mobile-meta" aria-live="polite">
      <span className="video-toolbar-quality-tag">{quality}</span>
      {hasPlan ? (
        <span className="video-dim">
          {readyCount > 0 ? `${readyCount}/${shotCount} clips` : `${sketchedCount}/${shotCount} sketches`}
        </span>
      ) : (
        <span className="video-dim">{score ? `${score.bpm} BPM` : 'Analyzing…'}</span>
      )}
    </div>

    <div className="video-toolbar-right" role="group" aria-label="Output & Actions">
      <QualityControl value={quality} disabled={isAssembling} onChange={onQualityChange} />

      {!hasPlan ? (
        <>
          {isPlanningFresh ? (
            <Tooltip title="Stop Planning" description="Cancel concept or storyboard generation">
              <button
                type="button"
                className="video-stop-btn"
                onClick={onStopPipeline}
                aria-label="Stop planning"
              >
                <Square size={12} aria-hidden="true" />
                <span className="video-hero-label">Stop</span>
              </button>
            </Tooltip>
          ) : hasPendingConcepts ? (
            <Tooltip
              title="Choose Concept"
              description={`Review your visual concepts, refine, or approve to build the storyboard (${formatCr(VIDEO_COSTS.storyboard)})`}
            >
              <button
                type="button"
                className="video-primary-btn is-hero"
                onClick={onOpenConcepts}
                aria-label="Choose visual concept"
              >
                <Sparkles size={13} aria-hidden="true" />
                <span className="video-hero-label">Concepts</span>
                <span className="video-btn-count">{conceptCount}</span>
              </button>
            </Tooltip>
          ) : hasApprovedConcept ? (
            <Tooltip
              title={`Build Storyboard (${formatCr(VIDEO_COSTS.storyboard)})`}
              description="Generate beat-locked storyboard scenes from your approved concept"
            >
              <button
                type="button"
                className="video-primary-btn is-hero"
                onClick={onStartPlan}
                aria-label={`Build Storyboard (${formatCr(VIDEO_COSTS.storyboard)})`}
              >
                <Sparkles size={13} aria-hidden="true" />
                <span className="video-hero-label">Storyboard</span>
                <span className="video-btn-count">{formatCr(VIDEO_COSTS.storyboard)}</span>
              </button>
            </Tooltip>
          ) : (
            <Tooltip
              title={`Start Concepts (${formatCr(VIDEO_COSTS.conceptsAll)})`}
              description="Propose 3 visual concepts with opening frames and references"
            >
              <button
                type="button"
                className="video-primary-btn is-hero"
                onClick={onStartPlan}
                aria-label={`Start Concepts (${formatCr(VIDEO_COSTS.conceptsAll)})`}
              >
                <Sparkles size={13} aria-hidden="true" />
                <span className="video-hero-label">Plan</span>
                <span className="video-btn-count">{formatCr(VIDEO_COSTS.conceptsAll)}</span>
              </button>
            </Tooltip>
          )}
          {downloadableUrl && (
            <Tooltip title="Download MP4" description="Download saved video with audio">
              <button
                type="button"
                className="video-icon-btn video-download-btn video-toolbar-secondary"
                disabled={downloadingKey !== null}
                onClick={onDownloadMaster}
                aria-label="Download MP4"
              >
                {downloadingKey === 'master' ? <Loader2 size={13} className="video-spin" /> : <Download size={13} />}
              </button>
            </Tooltip>
          )}
        </>
      ) : (
        <>
          {unsketchedCount > 0 && (
            <Tooltip
              title={`Sketch Frames (${formatCr(sketchEstimate.halfCr)} – ${formatCr(sketchEstimate.allCr)})`}
              description="Choose half or all remaining storyboard opening frames"
            >
              <button
                type="button"
                className="video-mini-btn video-sketch-all-btn video-toolbar-secondary"
                disabled={isSketchingAll}
                onClick={onOpenSketchModal}
                aria-label={`Choose sketch option for ${unsketchedCount} missing frames`}
              >
                {isSketchingAll ? (
                  <Loader2 size={13} className="video-spin" />
                ) : (
                  <ImageIcon size={13} aria-hidden="true" />
                )}
                <span className="video-btn-label">Sketch</span>
                <span className="video-btn-count">{unsketchedCount}</span>
              </button>
            </Tooltip>
          )}

          <Tooltip
            title={
              readyCount === 0
                ? `Render Clips (${formatCr(renderBatchCr)})`
                : remainingRenderCount > 0
                  ? `Render Left (${remainingRenderCount} · ${formatCr(renderBatchCr)})`
                  : `Re-render Clips (${formatCr(renderBatchCr)})`
            }
            description={`Render unlocked shots (${formatCr(VIDEO_COSTS.renderPerMin)} per generated minute)`}
          >
            <button
              type="button"
              className={
                heroCta === 'render' ? 'video-primary-btn is-hero' : 'video-mini-btn video-toolbar-secondary'
              }
              disabled={isPlanningFresh || isAssembling}
              onClick={onRenderBatch}
              aria-label={
                readyCount === 0
                  ? 'Render Clips'
                  : remainingRenderCount > 0
                    ? `Render Left (${remainingRenderCount})`
                    : 'Re-render Clips'
              }
            >
              <Clapperboard size={13} aria-hidden="true" />
              <span className={heroCta === 'render' ? 'video-hero-label' : 'video-btn-label'}>
                {readyCount === 0 ? 'Render' : remainingRenderCount > 0 ? 'Render' : 'Re-render'}
              </span>
              {remainingRenderCount > 0 && <span className="video-btn-count">{remainingRenderCount}</span>}
            </button>
          </Tooltip>

          {readyCount > 0 && (
            <Tooltip
              title={
                hasAssembledMaster
                  ? `Re-assemble Master (${formatCr(VIDEO_COSTS.assemble)})`
                  : `Assemble Master (${formatCr(VIDEO_COSTS.assemble)})`
              }
              description={
                isAssemblyStale
                  ? 'Shots changed since last assembly — re-assemble final video'
                  : 'Combine rendered clips into your final video'
              }
            >
              <button
                type="button"
                className={
                  heroCta === 'assemble'
                    ? `video-primary-btn is-hero${isAssemblyStale ? ' is-stale' : ''}`
                    : `video-mini-btn video-toolbar-secondary${isAssemblyStale ? ' is-stale' : ''}`
                }
                disabled={isAssembling}
                onClick={() => onOpenUpscale('assemble')}
                aria-label={hasAssembledMaster ? 'Re-assemble Master' : 'Assemble Master'}
              >
                {isAssembling ? <Loader2 size={13} className="video-spin" /> : <Film size={13} aria-hidden="true" />}
                <span className={heroCta === 'assemble' ? 'video-hero-label' : 'video-btn-label'}>
                  {hasAssembledMaster ? 'Re-assemble' : 'Assemble'}
                </span>
              </button>
            </Tooltip>
          )}

          {hasAssembledMaster && (
            <Tooltip title="Save to Song" description="Attach assembled video to this song">
              <button
                type="button"
                className={
                  heroCta === 'save' ? 'video-primary-btn is-hero' : 'video-mini-btn video-toolbar-secondary'
                }
                disabled={busySaving || isAssembling}
                onClick={() => onOpenUpscale('save')}
                aria-label="Save video to song"
              >
                {busySaving ? <Loader2 size={13} className="video-spin" /> : <Save size={13} />}
                <span className={heroCta === 'save' ? 'video-hero-label' : 'video-btn-label'}>Save</span>
              </button>
            </Tooltip>
          )}

          {runningOpsCount > 0 && (
            <Tooltip
              title={runningOpsCount > 1 ? `Stop All (${runningOpsCount})` : 'Stop Active Task'}
              description="Cancel all running operations"
            >
              <button
                type="button"
                className="video-stop-btn"
                onClick={onStopPipeline}
                aria-label="Stop running tasks"
              >
                <Square size={11} aria-hidden="true" />
                <span className="video-hero-label">Stop</span>
                {runningOpsCount > 1 && <span className="video-btn-count">{runningOpsCount}</span>}
              </button>
            </Tooltip>
          )}

          {downloadableUrl && (
            <Tooltip title="Download MP4" description="Download assembled video with master audio">
              <button
                type="button"
                className="video-icon-btn video-download-btn video-toolbar-secondary"
                disabled={downloadingKey !== null}
                onClick={onDownloadMaster}
                aria-label="Download MP4"
              >
                {downloadingKey === 'master' ? <Loader2 size={13} className="video-spin" /> : <Download size={13} />}
              </button>
            </Tooltip>
          )}

          <Tooltip title="Discard Draft" description="Clear storyboard and start fresh">
            <button
              type="button"
              className="video-icon-btn is-danger video-toolbar-secondary"
              disabled={busySaving}
              onClick={onOpenDiscard}
              aria-label="Discard draft"
            >
              <Trash2 size={13} />
            </button>
          </Tooltip>
        </>
      )}

      {hasOverflowActions && (
        <button
          ref={overflowBtnRef}
          type="button"
          className="video-icon-btn video-overflow-btn"
          aria-haspopup="dialog"
          aria-expanded={overflowOpen}
          aria-label="More project actions"
          onClick={onToggleOverflow}
        >
          <MoreHorizontal size={15} aria-hidden="true" />
        </button>
      )}
    </div>
  </div>
);

export interface OverflowProps {
  open: boolean;
  onClose: () => void;
  anchorRef: React.RefObject<HTMLButtonElement | null>;
  quality: Quality;
  hasPlan: boolean;
  unsketchedCount: number;
  sketchEstimate: { halfCr: number; allCr: number };
  readyCount: number;
  remainingRenderCount: number;
  hasAssembledMaster: boolean;
  isAssemblyStale: boolean;
  downloadableUrl: string | null;
  downloadingKey: string | null;
  heroCta: HeroCta;
  isPlanningFresh: boolean;
  isSketchingAll: boolean;
  isAssembling: boolean;
  busySaving: boolean;
  onQualityChange: (q: Quality) => void;
  onOpenSketchModal: () => void;
  onRenderBatch: () => void;
  onOpenUpscale: (mode: 'assemble' | 'save') => void;
  onDownloadMaster: () => void;
  onOpenDiscard: () => void;
}

export const Overflow: React.FC<OverflowProps> = ({
  open,
  onClose,
  anchorRef,
  quality,
  hasPlan,
  unsketchedCount,
  sketchEstimate,
  readyCount,
  remainingRenderCount,
  hasAssembledMaster,
  isAssemblyStale,
  downloadableUrl,
  downloadingKey,
  heroCta,
  isPlanningFresh,
  isSketchingAll,
  isAssembling,
  busySaving,
  onQualityChange,
  onOpenSketchModal,
  onRenderBatch,
  onOpenUpscale,
  onDownloadMaster,
  onOpenDiscard,
}) => (
  <Popover
    open={open}
    onClose={onClose}
    anchorRef={anchorRef}
    placement="bottom"
    align="end"
    mobileSheet
    sheetTitle="Project Actions"
    role="dialog"
    ariaLabel="Project actions"
    className="video-overflow-menu"
  >
    <div className="video-menu-quality-row">
      <span className="video-field-label">Quality</span>
      <QualityControl value={quality} disabled={isAssembling} withTooltips={false} onChange={onQualityChange} />
    </div>

    {hasPlan && unsketchedCount > 0 && (
      <button
        type="button"
        className="video-menu-item"
        disabled={isSketchingAll}
        onClick={() => {
          onClose();
          onOpenSketchModal();
        }}
      >
        <ImageIcon size={14} aria-hidden="true" />
        <span>
          Sketch Frames ({unsketchedCount} · {formatCr(sketchEstimate.halfCr)}–{formatCr(sketchEstimate.allCr)})
        </span>
      </button>
    )}

    {hasPlan && heroCta !== 'render' && (
      <button
        type="button"
        className="video-menu-item"
        disabled={isPlanningFresh || isAssembling}
        onClick={() => {
          onClose();
          onRenderBatch();
        }}
      >
        <Clapperboard size={14} aria-hidden="true" />
        <span>{remainingRenderCount > 0 ? `Render Left (${remainingRenderCount})` : 'Re-render Clips'}</span>
      </button>
    )}

    {hasPlan && readyCount > 0 && heroCta !== 'assemble' && (
      <button
        type="button"
        className={`video-menu-item ${isAssemblyStale ? 'is-warning' : ''}`}
        disabled={isAssembling}
        onClick={() => {
          onClose();
          onOpenUpscale('assemble');
        }}
      >
        <Film size={14} aria-hidden="true" />
        <span>{hasAssembledMaster ? 'Re-assemble Master' : 'Assemble Master'}</span>
      </button>
    )}

    {hasPlan && hasAssembledMaster && heroCta !== 'save' && (
      <button
        type="button"
        className="video-menu-item"
        disabled={busySaving || isAssembling}
        onClick={() => {
          onClose();
          onOpenUpscale('save');
        }}
      >
        <Save size={14} aria-hidden="true" />
        <span>Save to Song</span>
      </button>
    )}

    {downloadableUrl && (
      <button
        type="button"
        className="video-menu-item"
        disabled={downloadingKey !== null}
        onClick={() => {
          onClose();
          onDownloadMaster();
        }}
      >
        <Download size={14} aria-hidden="true" />
        <span>Download MP4</span>
      </button>
    )}

    {hasPlan && (
      <button
        type="button"
        className="video-menu-item is-danger"
        disabled={busySaving}
        onClick={() => {
          onClose();
          onOpenDiscard();
        }}
      >
        <Trash2 size={14} aria-hidden="true" />
        <span>Discard Draft</span>
      </button>
    )}
  </Popover>
);
