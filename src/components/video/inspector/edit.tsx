import React from 'react';
import { Clapperboard, Loader2, Maximize2, Wand2 } from 'lucide-react';
import { Tooltip } from '@/components/ui/tooltip';
import { formatCr } from '@/lib/video/pricing';
import type { EditKind, Shot } from '@/lib/video/types';
import { EDIT_KINDS, shotNumber, type PromptDraft } from '../meta';

export interface EditTabProps {
  baseId: string;
  shot: Shot;
  shotCr: number;
  isBusy: boolean;
  isPlanningFresh: boolean;
  clipEditKind: EditKind;
  clipEditInput: string;
  retakeFrom: string;
  retakeTo: string;
  onClipEditKindChange: (kind: EditKind) => void;
  onClipEditInputChange: (val: string) => void;
  onRetakeFromChange: (val: string) => void;
  onRetakeToChange: (val: string) => void;
  onEditClip: () => void;
  onRenderShot: () => void;
  onOpenPromptEditor: (draft: PromptDraft) => void;
}

export const EditTab: React.FC<EditTabProps> = ({
  baseId,
  shot,
  shotCr,
  isBusy,
  isPlanningFresh,
  clipEditKind,
  clipEditInput,
  retakeFrom,
  retakeTo,
  onClipEditKindChange,
  onClipEditInputChange,
  onRetakeFromChange,
  onRetakeToChange,
  onEditClip,
  onRenderShot,
  onOpenPromptEditor,
}) => {
  const num = shotNumber(shot);
  const rawMax =
    typeof shot.qa?.durationSec === 'number' && Number.isFinite(shot.qa.durationSec)
      ? shot.qa.durationSec
      : typeof shot.renderSec === 'number' && Number.isFinite(shot.renderSec)
        ? shot.renderSec
        : Math.max(1, shot.endSec - shot.startSec);
  const retakeMax = Math.max(1, Number((Number.isFinite(rawMax) ? rawMax : 5).toFixed(1)));

  return (
    <div className="video-shot-pane">
      {shot.clipUrl ? (
        <form
          className="video-clip-edit-stack"
          onSubmit={(e) => {
            e.preventDefault();
            onEditClip();
          }}
        >
          <div className="video-edit-mode-grid" role="radiogroup" aria-label="Edit mode">
            {EDIT_KINDS.map((k) => (
              <Tooltip key={k.value} title={k.label} description={k.description}>
                <button
                  type="button"
                  role="radio"
                  aria-checked={clipEditKind === k.value}
                  className={`video-seg-btn ${clipEditKind === k.value ? 'active' : ''}`}
                  disabled={isBusy}
                  onClick={() => onClipEditKindChange(k.value)}
                >
                  {k.label}
                </button>
              </Tooltip>
            ))}
          </div>

          {clipEditKind === 'retake' && (
            <div className="video-retake-bounds" aria-label="Retake window in seconds">
              <span className="video-dim">Window</span>
              <input
                type="number"
                step="0.1"
                min="0"
                max={retakeMax}
                className="video-input video-retake-num"
                aria-label="Retake start seconds"
                value={retakeFrom}
                disabled={isBusy}
                onChange={(e) => onRetakeFromChange(e.target.value)}
              />
              <span className="video-dim">–</span>
              <input
                type="number"
                step="0.1"
                min="0.5"
                max={retakeMax}
                className="video-input video-retake-num"
                aria-label="Retake end seconds"
                value={retakeTo}
                disabled={isBusy}
                onChange={(e) => onRetakeToChange(e.target.value)}
              />
              <span className="video-dim">s</span>
            </div>
          )}

          <div className="video-field video-field-grow">
            <div className="video-field-head">
              <label htmlFor={`${baseId}-clip-edit`} className="video-field-label">
                Instruction
              </label>
              <Tooltip title="Expand Edit Prompt" description="Write clip edit instruction in a larger dialog">
                <button
                  type="button"
                  className="video-detail-trigger"
                  aria-label="Expand clip edit prompt editor"
                  onClick={() =>
                    onOpenPromptEditor({
                      kind: 'clipEdit',
                      shotId: shot.id,
                      title: `Shot ${num} · Clip Edit`,
                      value: clipEditInput,
                    })
                  }
                >
                  <Maximize2 size={11} aria-hidden="true" />
                </button>
              </Tooltip>
            </div>
            <textarea
              id={`${baseId}-clip-edit`}
              name="clipEdit"
              rows={3}
              className="video-textarea"
              value={clipEditInput}
              disabled={isBusy}
              onChange={(e) => onClipEditInputChange(e.target.value)}
              placeholder={
                clipEditKind === 'retake'
                  ? 'Describe action for this window…'
                  : 'Edit clip (style, lighting, props)…'
              }
            />
          </div>

          <button type="submit" className="video-primary-btn" disabled={isBusy || !clipEditInput.trim()}>
            {isBusy ? <Loader2 size={12} className="video-spin" /> : <Wand2 size={12} />}
            <span>Apply · {formatCr(shotCr)}</span>
          </button>
        </form>
      ) : (
        <div className="video-clip-edit-empty">
          <strong>Render shot first</strong>
          <p>Render this shot to unlock restyle, relight, and windowed retakes.</p>
          <button
            type="button"
            className="video-primary-btn"
            disabled={isBusy || isPlanningFresh}
            onClick={onRenderShot}
          >
            {isBusy ? <Loader2 size={12} className="video-spin" /> : <Clapperboard size={12} aria-hidden="true" />}
            <span>{isBusy ? 'Rendering…' : 'Render Shot'}</span>
          </button>
        </div>
      )}
    </div>
  );
};
