import React from 'react';
import { Loader2, Sparkles, Upload, Wand2 } from 'lucide-react';
import { Tooltip } from '@/components/ui/tooltip';
import { formatCr, VIDEO_COSTS } from '@/lib/video/pricing';
import type { Asset, Shot } from '@/lib/video/types';
import { resolveFramePrompt } from '@/lib/video/wip';
import { ScaleControl } from '../controls';
import { shotNumber, type ImageScale, type PromptDraft } from '../meta';

export interface FramesTabProps {
  shot: Shot;
  bibleAssets: Asset[];
  frameImageSize: ImageScale;
  onFrameImageSizeChange: (scale: ImageScale) => void;
  frameEditTarget: 'start' | 'end' | null;
  frameEditInput: string;
  onFrameEditTargetChange: (target: 'start' | 'end' | null) => void;
  onFrameEditInputChange: (val: string) => void;
  busyFrames: Set<string>;
  sketchingIds: string[];
  onGenerateFrame: (shotId: string, target: 'start' | 'end', edit: boolean) => void;
  onUploadFrame: (target: 'start' | 'end', shotId: string) => void;
  onToggleAssetOnShot: (shot: Shot, assetId: string) => void;
  onOpenPromptEditor: (draft: PromptDraft) => void;
}

export const FramesTab: React.FC<FramesTabProps> = ({
  shot,
  bibleAssets,
  frameImageSize,
  onFrameImageSizeChange,
  frameEditTarget,
  frameEditInput,
  onFrameEditTargetChange,
  onFrameEditInputChange,
  busyFrames,
  sketchingIds,
  onGenerateFrame,
  onUploadFrame,
  onToggleAssetOnShot,
  onOpenPromptEditor,
}) => {
  const shotAssetIds = Array.isArray(shot.assetIds) ? shot.assetIds : [];
  const num = shotNumber(shot);

  return (
    <div className="video-shot-pane">
      <div className="video-frames-head">
        <span className="video-field-label">Keyframes</span>
        <ScaleControl
          value={frameImageSize}
          ariaLabel="Keyframe resolution"
          noun="Keyframe"
          onChange={onFrameImageSizeChange}
        />
      </div>

      <div className="video-frames-row">
        {(['start', 'end'] as const).map((slot) => {
          const frame = slot === 'start' ? shot.startFrame : shot.endFrame;
          const slotKey = `${shot.id}:${slot}`;
          const busy = busyFrames.has(slotKey) || (slot === 'start' && sketchingIds.includes(shot.id));
          return (
            <div key={slot} className="video-frame-card">
              <div className="video-frame-box">
                {frame?.url ? (
                  <img src={frame.url} alt={`${slot} keyframe`} className="video-frame-img" />
                ) : (
                  <span className="video-frame-empty">{slot === 'start' ? 'Start' : 'End'}</span>
                )}
              </div>
              <div className="video-frame-btns">
                <Tooltip
                  title={
                    frame
                      ? `New ${slot} frame (${formatCr(VIDEO_COSTS.sketchUnit)})`
                      : `Sketch ${slot} frame (${formatCr(VIDEO_COSTS.sketchUnit)})`
                  }
                  description="Generate fresh frame from frame prompt & refs"
                >
                  <button
                    type="button"
                    className="video-mini-btn video-frame-act-btn"
                    disabled={busy}
                    onClick={() => onGenerateFrame(shot.id, slot, false)}
                    aria-label={frame ? `New ${slot} frame` : `Sketch ${slot} frame`}
                  >
                    {busy ? <Loader2 size={11} className="video-spin" /> : <Sparkles size={11} />}
                    <span>{frame ? 'New' : 'Sketch'}</span>
                  </button>
                </Tooltip>
                {frame && (
                  <Tooltip
                    title={`Edit ${slot} image (${formatCr(VIDEO_COSTS.sketchUnit)})`}
                    description="Modify current image with an instruction"
                  >
                    <button
                      type="button"
                      className={`video-mini-btn video-frame-act-btn ${frameEditTarget === slot ? 'active' : ''}`}
                      disabled={busy}
                      onClick={() => {
                        onFrameEditTargetChange(frameEditTarget === slot ? null : slot);
                        onFrameEditInputChange('');
                      }}
                      aria-label={`Edit ${slot} image`}
                    >
                      <Wand2 size={11} />
                      <span>Edit</span>
                    </button>
                  </Tooltip>
                )}
                <Tooltip title="Upload Image" description="Use a custom keyframe">
                  <button
                    type="button"
                    className="video-mini-btn"
                    disabled={busy}
                    onClick={() => onUploadFrame(slot, shot.id)}
                    aria-label={`Upload ${slot} frame`}
                  >
                    <Upload size={11} />
                  </button>
                </Tooltip>
              </div>
            </div>
          );
        })}
      </div>

      {frameEditTarget ? (
        <form
          className="video-inline-form"
          onSubmit={(e) => {
            e.preventDefault();
            onGenerateFrame(shot.id, frameEditTarget, true);
          }}
        >
          <input
            name="frameEdit"
            className="video-input"
            value={frameEditInput}
            onChange={(e) => onFrameEditInputChange(e.target.value)}
            placeholder={`Edit ${frameEditTarget} image (lighting, pose, prop)…`}
          />
          <button
            type="submit"
            className="video-mini-btn"
            disabled={busyFrames.has(`${shot.id}:${frameEditTarget}`)}
          >
            Apply
          </button>
        </form>
      ) : (
        <div className="video-frame-prompt-bar">
          <span className="video-frame-prompt-preview">
            {resolveFramePrompt(shot, 'start') || 'No frame prompt yet'}
          </span>
          <div className="video-frame-prompt-btns">
            <Tooltip title="Start Frame Prompt" description="Edit the start keyframe visual prompt">
              <button
                type="button"
                className="video-mini-btn"
                onClick={() =>
                  onOpenPromptEditor({
                    kind: 'startFrame',
                    shotId: shot.id,
                    title: `Shot ${num} · Start Frame`,
                    value: shot.startFramePrompt ?? shot.prompt,
                  })
                }
                aria-label="Edit start frame prompt"
              >
                <span>Start</span>
              </button>
            </Tooltip>
            <Tooltip title="End Frame Prompt" description="Edit the end keyframe visual prompt">
              <button
                type="button"
                className="video-mini-btn"
                onClick={() =>
                  onOpenPromptEditor({
                    kind: 'endFrame',
                    shotId: shot.id,
                    title: `Shot ${num} · End Frame`,
                    value: shot.endFramePrompt ?? '',
                  })
                }
                aria-label="Edit end frame prompt"
              >
                <span>End</span>
              </button>
            </Tooltip>
          </div>
        </div>
      )}

      {bibleAssets.length > 0 && (
        <div className="video-ref-row">
          <span className="video-field-label">
            Refs ({shotAssetIds.length}/{bibleAssets.length})
          </span>
          <div className="video-ref-pills">
            {bibleAssets.map((asset) => {
              const bound = shotAssetIds.includes(asset.id);
              return (
                <Tooltip
                  key={asset.id}
                  title={asset.label}
                  description={bound ? 'Remove ref from shot' : 'Attach ref to shot'}
                >
                  <button
                    type="button"
                    className="video-ref-pill"
                    aria-pressed={bound}
                    onClick={() => onToggleAssetOnShot(shot, asset.id)}
                  >
                    <img src={asset.url} alt="" className="video-ref-mini" />
                    <span>{asset.label}</span>
                  </button>
                </Tooltip>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};
