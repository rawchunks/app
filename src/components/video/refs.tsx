import React from 'react';
import { Loader2, Plus, Trash2, Upload, Wand2 } from 'lucide-react';
import { Tooltip } from '@/components/ui/tooltip';
import { formatCr, VIDEO_COSTS } from '@/lib/video/pricing';
import { MAX_ASSETS, type Asset, type Shot } from '@/lib/video/types';
import { assetRoleLabel, type AssetDraft, type ImageScale } from './meta';

export interface RefsProps {
  baseId: string;
  assets: Asset[];
  selectedShot: Shot | null;
  busyFrames: Set<string>;
  assetImageSize: ImageScale;
  onToggleAssetOnShot: (shot: Shot, assetId: string) => void;
  onOpenAssetModal: (draft: AssetDraft) => void;
  onDeleteAsset: (assetId: string) => void;
  onUploadAsset: () => void;
}

export const Refs: React.FC<RefsProps> = ({
  baseId,
  assets,
  selectedShot,
  busyFrames,
  assetImageSize,
  onToggleAssetOnShot,
  onOpenAssetModal,
  onDeleteAsset,
  onUploadAsset,
}) => (
  <div className="video-rail-panel video-refs-panel" role="tabpanel" aria-labelledby={`${baseId}-rail-refs`}>
    {assets.length === 0 ? (
      <div className="video-chat-empty">
        <strong>No visual references yet</strong>
        <p>Generate or upload character, location, style, or prop sheets to keep scenes visually consistent.</p>
      </div>
    ) : (
      <div className="video-assets-grid">
        {assets.map((asset) => {
          const bound = Boolean(Array.isArray(selectedShot?.assetIds) && selectedShot.assetIds.includes(asset.id));
          const isUserRef = Boolean(asset.userProvided || asset.source === 'uploaded');
          const busyAsset = busyFrames.has(`asset:${asset.id}`);
          return (
            <div key={asset.id} className={`video-asset-card ${bound ? 'is-bound' : ''}`}>
              <Tooltip
                title={asset.label}
                description={
                  selectedShot
                    ? bound
                      ? 'Attached to selected shot — click to remove'
                      : 'Click to attach to selected shot'
                    : asset.prompt || 'Visual reference'
                }
              >
                <button
                  type="button"
                  className="video-asset-img-btn"
                  onClick={() => selectedShot && onToggleAssetOnShot(selectedShot, asset.id)}
                  aria-label={bound ? `Unbind ${asset.label} from shot` : `Attach ${asset.label} to shot`}
                  aria-pressed={bound}
                >
                  <img src={asset.url} alt={asset.label} className="video-asset-img" />
                  <span className={`video-ref-role-badge ${isUserRef ? 'is-user' : ''}`}>
                    {assetRoleLabel(asset.role)}
                  </span>
                </button>
              </Tooltip>
              <div className="video-asset-meta">
                <Tooltip title={asset.label} description={asset.prompt || undefined}>
                  <span className="video-asset-label">{asset.label}</span>
                </Tooltip>
                <div className="video-asset-meta-actions">
                  <Tooltip
                    title={`Edit ${asset.label} (${formatCr(VIDEO_COSTS.sketchUnit)})`}
                    description="Edit or regenerate this reference"
                  >
                    <button
                      type="button"
                      className="video-clear-btn"
                      disabled={busyAsset}
                      onClick={() =>
                        onOpenAssetModal({
                          mode: 'edit',
                          assetId: asset.id,
                          label: asset.label,
                          role: asset.role,
                          url: asset.url,
                          prompt: '',
                          savedPrompt: asset.prompt ?? '',
                          imageSize: assetImageSize,
                        })
                      }
                      aria-label={`Edit ${asset.label}`}
                    >
                      {busyAsset ? <Loader2 size={11} className="video-spin" /> : <Wand2 size={11} />}
                    </button>
                  </Tooltip>
                  <Tooltip title={`Remove ${asset.label}`}>
                    <button
                      type="button"
                      className="video-clear-btn is-danger"
                      disabled={busyAsset}
                      onClick={() => onDeleteAsset(asset.id)}
                      aria-label={`Remove ${asset.label}`}
                    >
                      <Trash2 size={11} />
                    </button>
                  </Tooltip>
                </div>
              </div>
            </div>
          );
        })}
      </div>
    )}

    {assets.length < MAX_ASSETS && (
      <div className="video-refs-footer">
        <Tooltip
          title={`New Reference (${formatCr(VIDEO_COSTS.sketchUnit)})`}
          description="Generate a consistent character, location, style, or prop sheet"
        >
          <button
            type="button"
            className="video-primary-btn"
            disabled={busyFrames.has('asset')}
            onClick={() =>
              onOpenAssetModal({
                mode: 'create',
                label: '',
                role: 'character',
                prompt: '',
                savedPrompt: '',
                imageSize: assetImageSize,
              })
            }
          >
            {busyFrames.has('asset') ? <Loader2 size={12} className="video-spin" /> : <Plus size={12} />}
            <span>New Reference · {formatCr(VIDEO_COSTS.sketchUnit)}</span>
          </button>
        </Tooltip>
        <Tooltip title="Upload Reference" description="Upload a custom character, location, or style image">
          <button
            type="button"
            className="video-ghost-btn"
            disabled={busyFrames.has('asset')}
            onClick={onUploadAsset}
          >
            <Upload size={12} />
            <span>Upload</span>
          </button>
        </Tooltip>
      </div>
    )}
  </div>
);
