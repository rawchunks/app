import React from 'react';
import { ChevronDown, Loader2, Plus, Upload, Wand2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { Select, SelectContent, SelectItem, SelectTrigger } from '@/components/ui/select';
import { formatCr, VIDEO_COSTS } from '@/lib/video/pricing';
import type { Asset } from '@/lib/video/types';
import { ScaleControl } from '../controls';
import { assetRoleLabel, type AssetDraft } from '../meta';

export interface AssetModalProps {
  draft: AssetDraft | null;
  busyFrames: Set<string>;
  onChange: (updater: (prev: AssetDraft | null) => AssetDraft | null) => void;
  onClose: () => void;
  onSubmit: (draft: AssetDraft) => void;
  onUpload: (role: Asset['role'], label: string) => void;
}

export const AssetModal: React.FC<AssetModalProps> = ({
  draft,
  busyFrames,
  onChange,
  onClose,
  onSubmit,
  onUpload,
}) => {
  const isCreate = draft?.mode === 'create';
  const busyKey = draft?.assetId ? `asset:${draft.assetId}` : 'asset';
  const isBusy = busyFrames.has(busyKey);

  return (
    <Modal
      isOpen={Boolean(draft)}
      onClose={onClose}
      title={
        !draft
          ? 'Reference'
          : isCreate
            ? 'New Reference'
            : `Reference · ${draft.label}`
      }
      size="sm"
    >
      {draft && (
        <form
          className="video-asset-edit-modal"
          onSubmit={(e) => {
            e.preventDefault();
            onSubmit(draft);
          }}
        >
          {isCreate ? (
            <div className="video-two-col">
              <input
                name="assetLabel"
                className="video-input"
                value={draft.label}
                onChange={(e) => onChange((prev) => (prev ? { ...prev, label: e.target.value } : null))}
                placeholder="Name (e.g. Lead Singer)"
                aria-label="Reference name"
              />
              <Select
                value={draft.role}
                onValueChange={(v) => onChange((prev) => (prev ? { ...prev, role: v as Asset['role'] } : null))}
              >
                <SelectTrigger className="video-select select-field-trigger" aria-label="Reference role">
                  <span className="select-field-label">{assetRoleLabel(draft.role)}</span>
                  <ChevronDown size={11} aria-hidden="true" />
                </SelectTrigger>
                <SelectContent sheetTitle="REFERENCE ROLE" align="end">
                  <SelectItem value="character">Character</SelectItem>
                  <SelectItem value="world">Location</SelectItem>
                  <SelectItem value="style">Style</SelectItem>
                  <SelectItem value="prop">Prop</SelectItem>
                </SelectContent>
              </Select>
            </div>
          ) : (
            <div className="video-asset-edit-head">
              {draft.url && (
                <div className="video-asset-edit-thumb-wrap">
                  <img src={draft.url} alt={draft.label} className="video-asset-edit-thumb" />
                  <span className="video-ref-role-badge">{assetRoleLabel(draft.role)}</span>
                </div>
              )}
              <div className="video-asset-edit-controls">
                <div className="video-source-toggle" role="group" aria-label="Reference update mode">
                  {(
                    [
                      { id: 'edit', label: 'Edit' },
                      { id: 'regenerate', label: 'Regenerate' },
                    ] as const
                  ).map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      className={`video-seg-btn ${draft.mode === m.id ? 'active' : ''}`}
                      aria-pressed={draft.mode === m.id}
                      onClick={() =>
                        onChange((prev) => {
                          if (!prev || prev.mode === m.id) return prev;
                          const nextPrompt =
                            m.id === 'regenerate'
                              ? prev.prompt.trim() || prev.savedPrompt
                              : prev.prompt === prev.savedPrompt
                                ? ''
                                : prev.prompt;
                          return { ...prev, mode: m.id, prompt: nextPrompt };
                        })
                      }
                    >
                      {m.label}
                    </button>
                  ))}
                </div>
                <ScaleControl
                  value={draft.imageSize}
                  ariaLabel="Reference output size"
                  noun="Reference"
                  withTooltips={false}
                  onChange={(sz) => onChange((prev) => (prev ? { ...prev, imageSize: sz } : null))}
                />
              </div>
            </div>
          )}

          {isCreate && (
            <div className="video-frames-head">
              <span className="video-field-label">Resolution</span>
              <ScaleControl
                value={draft.imageSize}
                ariaLabel="Reference resolution"
                noun="Reference"
                onChange={(sz) => onChange((prev) => (prev ? { ...prev, imageSize: sz } : null))}
              />
            </div>
          )}

          <textarea
            rows={4}
            className="video-textarea"
            value={draft.prompt}
            onChange={(e) => onChange((prev) => (prev ? { ...prev, prompt: e.target.value } : null))}
            placeholder={
              draft.mode === 'edit'
                ? 'Describe what to change (lighting, outfit, pose, angle)…'
                : 'Describe the reference sheet to generate fresh…'
            }
            aria-label="Reference prompt"
          />

          <div className="modal-footer-row">
            {isCreate && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={isBusy}
                onClick={() => {
                  onUpload(draft.role, draft.label);
                  onClose();
                }}
              >
                <Upload size={12} />
                <span>Upload</span>
              </Button>
            )}
            <Button variant="ghost" size="sm" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" size="sm" disabled={isBusy || !draft.prompt.trim()}>
              {isBusy ? (
                <Loader2 size={12} className="video-spin" />
              ) : isCreate ? (
                <Plus size={12} />
              ) : (
                <Wand2 size={12} />
              )}
              <span>
                {isCreate ? 'Generate' : draft.mode === 'edit' ? 'Apply' : 'Regenerate'} ·{' '}
                {formatCr(VIDEO_COSTS.sketchUnit)}
              </span>
            </Button>
          </div>
        </form>
      )}
    </Modal>
  );
};
