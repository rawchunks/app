import React from 'react';
import {
  AlertTriangle,
  AlignLeft,
  Clapperboard,
  Download,
  Image as ImageIcon,
  Loader2,
  Lock,
  Maximize2,
  Merge,
  RefreshCw,
  Scissors,
  ShieldCheck,
  Sliders,
  Trash2,
  Unlock,
  Wand2,
} from 'lucide-react';
import { Tooltip } from '@/components/ui/tooltip';
import { estimateDurationCr, formatCr, VIDEO_COSTS } from '@/lib/video/pricing';
import type { Asset, Cut, EditKind, Shot } from '@/lib/video/types';
import { Takes } from './controls';
import { FramesTab } from './inspector/frames';
import { PromptTab } from './inspector/prompt';
import { CutTab } from './inspector/cut';
import { EditTab } from './inspector/edit';
import {
  buildQaDetail,
  cleanMessage,
  formatQaPercent,
  qaSummaryLabel,
  qaSummaryTone,
  SHOT_LIMITS,
  shotNumber,
  type DetailState,
  type ImageScale,
  type PromptDraft,
  type ShotTab,
} from './meta';

export interface InspectorProps {
  baseId: string;
  selectedShot: Shot | null;
  sectionShots: Shot[];
  bibleAssets: Asset[];
  selectedEdlCut: Cut | null;
  shotTab: ShotTab;
  onShotTabChange: (tab: ShotTab) => void;
  frameImageSize: ImageScale;
  onFrameImageSizeChange: (scale: ImageScale) => void;
  frameEditTarget: 'start' | 'end' | null;
  frameEditInput: string;
  onFrameEditTargetChange: (target: 'start' | 'end' | null) => void;
  onFrameEditInputChange: (val: string) => void;
  clipEditInput: string;
  onClipEditInputChange: (val: string) => void;
  clipEditKind: EditKind;
  onClipEditKindChange: (kind: EditKind) => void;
  retakeFrom: string;
  retakeTo: string;
  onRetakeFromChange: (val: string) => void;
  onRetakeToChange: (val: string) => void;
  busyFrames: Set<string>;
  sketchingIds: string[];
  busyShotIds: Set<string>;
  isPlanningFresh: boolean;
  downloadingKey: string | null;
  onPatchShotLocal: (shotId: string, patch: Partial<Shot>) => void;
  onPatchShot: (shotId: string, patch: Record<string, unknown>) => void;
  onSplitShot: (shot: Shot) => void;
  onDownloadShot: (shot: Shot) => void;
  onRenderShot: (shotId: string) => void;
  onGenerateFrame: (shotId: string, target: 'start' | 'end', edit: boolean) => void;
  onUploadFrame: (target: 'start' | 'end', shotId: string) => void;
  onToggleAssetOnShot: (shot: Shot, assetId: string) => void;
  onEditClip: () => void;
  onOpenDetail: (anchor: HTMLElement | null, detail: DetailState) => void;
  onOpenPromptEditor: (draft: PromptDraft) => void;
}

export const Inspector: React.FC<InspectorProps> = ({
  baseId,
  selectedShot,
  sectionShots,
  bibleAssets,
  selectedEdlCut,
  shotTab,
  onShotTabChange,
  frameImageSize,
  onFrameImageSizeChange,
  frameEditTarget,
  frameEditInput,
  onFrameEditTargetChange,
  onFrameEditInputChange,
  clipEditInput,
  onClipEditInputChange,
  clipEditKind,
  onClipEditKindChange,
  retakeFrom,
  retakeTo,
  onRetakeFromChange,
  onRetakeToChange,
  busyFrames,
  sketchingIds,
  busyShotIds,
  isPlanningFresh,
  downloadingKey,
  onPatchShotLocal,
  onPatchShot,
  onSplitShot,
  onDownloadShot,
  onRenderShot,
  onGenerateFrame,
  onUploadFrame,
  onToggleAssetOnShot,
  onEditClip,
  onOpenDetail,
  onOpenPromptEditor,
}) => {
  if (!selectedShot) {
    return (
      <div className="video-rail-panel" role="tabpanel" aria-labelledby={`${baseId}-rail-shot`}>
        <div className="video-chat-empty">
          <strong>No shot selected</strong>
          <p>Plan your storyboard first, then click any shot to edit its sketch, lyrics sync, camera, or cut.</p>
        </div>
      </div>
    );
  }

  const num = shotNumber(selectedShot);
  const shotDur = Math.max(0.4, selectedShot.endSec - selectedShot.startSec);
  const selectedShotCr = estimateDurationCr(shotDur);
  const isBusy = busyShotIds.has(selectedShot.id);
  const pos = sectionShots.findIndex((s) => s.id === selectedShot.id);
  const nextInSec = pos >= 0 ? sectionShots[pos + 1] : undefined;
  const canMerge = Boolean(
    nextInSec &&
      !busyShotIds.has(nextInSec.id) &&
      nextInSec.endSec - selectedShot.startSec <= SHOT_LIMITS.maxMergeDurationSec,
  );

  return (
    <div className="video-rail-panel" role="tabpanel" aria-labelledby={`${baseId}-rail-shot`}>
      <div className="video-inspector">
        <div className="video-inspector-head">
          <div className="video-inspector-title">
            <strong className="video-shot-code">
              <span className="video-shot-code-full">Shot {num}</span>
              <span className="video-shot-code-short" aria-hidden="true">
                S{num}
              </span>
            </strong>
            <span className="video-inspector-sep" aria-hidden="true">
              ·
            </span>
            <span className="video-dim">{(selectedShot.endSec - selectedShot.startSec).toFixed(2)}s</span>
            <Takes
              shot={selectedShot}
              showSingleBadge
              onSelectTake={(id, takeId) => onPatchShot(id, { activeTakeId: takeId })}
            />
          </div>

          <div className="video-inspector-actions">
            <Tooltip
              title={selectedShot.approved ? 'Unlock Shot' : 'Lock Shot'}
              description={
                selectedShot.approved
                  ? 'Allow batch renders and assembly to modify this shot'
                  : 'Keep this shot intact during batch renders and assembly'
              }
            >
              <button
                type="button"
                className={`video-icon-btn video-lock-btn ${selectedShot.approved ? 'is-locked' : ''}`}
                aria-pressed={Boolean(selectedShot.approved)}
                aria-label={selectedShot.approved ? 'Unlock shot' : 'Lock shot'}
                onClick={() => onPatchShot(selectedShot.id, { approved: !selectedShot.approved })}
              >
                {selectedShot.approved ? <Lock size={11} /> : <Unlock size={11} />}
              </button>
            </Tooltip>
            <Tooltip title="Split at Playhead" description="Split this shot at playhead or midpoint" shortcut="S">
              <button
                type="button"
                className="video-icon-btn"
                disabled={isBusy || selectedShot.endSec - selectedShot.startSec < SHOT_LIMITS.minSplitDurationSec}
                onClick={() => onSplitShot(selectedShot)}
                aria-label="Split shot at playhead"
              >
                <Scissors size={11} />
              </button>
            </Tooltip>
            <Tooltip title="Merge Next" description="Merge with the next shot in this section">
              <button
                type="button"
                className="video-icon-btn"
                disabled={isBusy || !canMerge}
                onClick={() => onPatchShot(selectedShot.id, { mergeWithNext: true })}
                aria-label="Merge with next shot"
              >
                <Merge size={11} />
              </button>
            </Tooltip>
            <Tooltip title="Delete Shot" description="Remove shot and extend adjacent shot">
              <button
                type="button"
                className="video-icon-btn is-danger"
                disabled={isBusy || sectionShots.length <= 1}
                onClick={() => onPatchShot(selectedShot.id, { delete: true })}
                aria-label="Delete shot"
              >
                <Trash2 size={11} />
              </button>
            </Tooltip>
            {selectedShot.clipUrl && (
              <Tooltip title={`Download Shot ${num}`} description="Download active take as MP4">
                <button
                  type="button"
                  className="video-icon-btn"
                  disabled={downloadingKey !== null}
                  onClick={() => onDownloadShot(selectedShot)}
                  aria-label={`Download Shot ${num} MP4`}
                >
                  {downloadingKey === selectedShot.id ? (
                    <Loader2 size={11} className="video-spin" />
                  ) : (
                    <Download size={11} />
                  )}
                </button>
              </Tooltip>
            )}
            <Tooltip
              title={
                selectedShot.clipUrl
                  ? `Re-render Shot (${formatCr(selectedShotCr)})`
                  : `Render Shot (${formatCr(selectedShotCr)})`
              }
              description={`Render this shot clip (${formatCr(VIDEO_COSTS.renderPerMin)} per generated minute)`}
            >
              <button
                type="button"
                className="video-mini-btn"
                disabled={isBusy}
                onClick={() => onRenderShot(selectedShot.id)}
                aria-label={selectedShot.clipUrl ? 'Re-render shot' : 'Render shot'}
              >
                {isBusy ? (
                  <Loader2 size={11} className="video-spin" />
                ) : (
                  <Clapperboard size={11} aria-hidden="true" />
                )}
                <span className="video-btn-label">
                  {isBusy
                    ? selectedShot.status === 'queued'
                      ? 'Queued'
                      : 'Rendering'
                    : selectedShot.clipUrl
                      ? 'Re-render'
                      : 'Render'}
                </span>
              </button>
            </Tooltip>
          </div>
        </div>

        {/* Compact Quality Check Status Bar */}
        {selectedShot.qa &&
          (() => {
            const qa = selectedShot.qa!;
            const tone = qaSummaryTone(qa);
            const scorePct = formatQaPercent(qa.score);
            return (
              <div className={`video-qa-bar is-${tone}`}>
                <span className="video-qa-badge">
                  {tone === 'primary' ? (
                    <ShieldCheck size={12} aria-hidden="true" />
                  ) : (
                    <AlertTriangle size={12} aria-hidden="true" />
                  )}
                  <span>Quality {qaSummaryLabel(qa)}</span>
                  {scorePct && <span className="video-qa-score">{scorePct}</span>}
                </span>
                {qa.notes && <span className="video-qa-note">{cleanMessage(qa.notes)}</span>}
                <Tooltip title="Quality Details" description="Inspect full quality metrics & notes">
                  <button
                    type="button"
                    className="video-detail-trigger"
                    onClick={(e) => {
                      const payload = buildQaDetail(selectedShot);
                      if (payload) onOpenDetail(e.currentTarget, payload);
                    }}
                    aria-label="Inspect quality notes"
                  >
                    <Maximize2 size={11} aria-hidden="true" />
                  </button>
                </Tooltip>
              </div>
            );
          })()}

        {/* 4-Subtab Switcher */}
        <div className="video-shot-subtabs" role="tablist" aria-label="Shot inspector sections">
          <Tooltip title="Frames & Refs" description="Start/end keyframes and attached references">
            <button
              type="button"
              role="tab"
              className="video-shot-subtab"
              aria-selected={shotTab === 'frames'}
              onClick={() => onShotTabChange('frames')}
              aria-label="Frames"
            >
              <ImageIcon size={12} aria-hidden="true" />
              <span className="video-shot-subtab-label">Frames</span>
            </button>
          </Tooltip>
          <Tooltip title="Prompt & Motion" description="Scene, camera, motion, and lip-sync cues">
            <button
              type="button"
              role="tab"
              className="video-shot-subtab"
              aria-selected={shotTab === 'prompt'}
              onClick={() => onShotTabChange('prompt')}
              aria-label="Prompt"
            >
              <AlignLeft size={12} aria-hidden="true" />
              <span className="video-shot-subtab-label">Prompt</span>
            </button>
          </Tooltip>
          <Tooltip title="Cut & Timing" description="Takes, trim-in, lip-sync nudge, transition & beat">
            <button
              type="button"
              role="tab"
              className="video-shot-subtab"
              aria-selected={shotTab === 'timing'}
              onClick={() => onShotTabChange('timing')}
              aria-label="Cut"
            >
              <Sliders size={12} aria-hidden="true" />
              <span className="video-shot-subtab-label">Cut</span>
            </button>
          </Tooltip>
          <Tooltip title="Clip Edit" description="Restyle, relight, or retake rendered clip">
            <button
              type="button"
              role="tab"
              className="video-shot-subtab"
              aria-selected={shotTab === 'edit'}
              onClick={() => onShotTabChange('edit')}
              aria-label="Edit"
            >
              <Wand2 size={12} aria-hidden="true" />
              <span className="video-shot-subtab-label">Edit</span>
            </button>
          </Tooltip>
        </div>

        {selectedShot.status === 'failed' && selectedShot.error && (
          <div className="alert alert-error video-shot-error-alert" role="alert">
            <AlertTriangle size={14} aria-hidden="true" />
            <span className="video-alert-body">{selectedShot.error}</span>
            <button
              type="button"
              className="video-mini-btn video-retry-btn"
              disabled={isBusy}
              onClick={() => onRenderShot(selectedShot.id)}
            >
              <RefreshCw size={11} />
              <span>Retry</span>
            </button>
          </div>
        )}

        {shotTab === 'frames' && (
          <FramesTab
            shot={selectedShot}
            bibleAssets={bibleAssets}
            frameImageSize={frameImageSize}
            onFrameImageSizeChange={onFrameImageSizeChange}
            frameEditTarget={frameEditTarget}
            frameEditInput={frameEditInput}
            onFrameEditTargetChange={onFrameEditTargetChange}
            onFrameEditInputChange={onFrameEditInputChange}
            busyFrames={busyFrames}
            sketchingIds={sketchingIds}
            onGenerateFrame={onGenerateFrame}
            onUploadFrame={onUploadFrame}
            onToggleAssetOnShot={onToggleAssetOnShot}
            onOpenPromptEditor={onOpenPromptEditor}
          />
        )}

        {shotTab === 'prompt' && (
          <PromptTab
            baseId={baseId}
            shot={selectedShot}
            onPatchShotLocal={onPatchShotLocal}
            onPatchShot={onPatchShot}
            onOpenDetail={onOpenDetail}
            onOpenPromptEditor={onOpenPromptEditor}
          />
        )}

        {shotTab === 'timing' && (
          <CutTab
            shot={selectedShot}
            edlCut={selectedEdlCut}
            onPatchShot={onPatchShot}
            onOpenDetail={onOpenDetail}
          />
        )}

        {shotTab === 'edit' && (
          <EditTab
            baseId={baseId}
            shot={selectedShot}
            shotCr={selectedShotCr}
            isBusy={isBusy}
            isPlanningFresh={isPlanningFresh}
            clipEditKind={clipEditKind}
            clipEditInput={clipEditInput}
            retakeFrom={retakeFrom}
            retakeTo={retakeTo}
            onClipEditKindChange={onClipEditKindChange}
            onClipEditInputChange={onClipEditInputChange}
            onRetakeFromChange={onRetakeFromChange}
            onRetakeToChange={onRetakeToChange}
            onEditClip={onEditClip}
            onRenderShot={() => onRenderShot(selectedShot.id)}
            onOpenPromptEditor={onOpenPromptEditor}
          />
        )}
      </div>
    </div>
  );
};
