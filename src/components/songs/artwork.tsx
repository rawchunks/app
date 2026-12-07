import React, { useRef } from 'react';
import { Sparkles, Upload } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Tooltip } from '@/components/ui/tooltip';

export interface ArtworkProps {
  variant?: 'studio' | 'modal';
  image: string | null;
  busy?: boolean;
  uploading?: boolean;
  generating?: boolean;
  canGenerate?: boolean;
  alt?: string;
  hint?: string;
  guideAnchor?: string;
  onUploadFile: (file: File) => void | Promise<void>;
  onRemove: () => void;
  onGenerate: () => void | Promise<void>;
  onExpand?: () => void;
}

export const Artwork: React.FC<ArtworkProps> = ({
  variant = 'modal',
  image,
  busy = false,
  uploading = false,
  generating = false,
  canGenerate = true,
  alt = 'Cover preview',
  hint = 'Upload an image or generate a new artwork.',
  guideAnchor,
  onUploadFile,
  onRemove,
  onGenerate,
  onExpand,
}) => {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const isBusy = busy || uploading || generating;

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      void onUploadFile(file);
    }
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  if (variant === 'studio') {
    return (
      <div
        data-guide={guideAnchor}
        className={`studio-avatar-box ${image ? 'has-image' : ''} ${isBusy ? 'is-generating' : ''}`}
      >
        <input
          type="file"
          ref={fileInputRef}
          accept="image/*"
          className="hidden-file-input"
          onChange={handleFileChange}
        />
        {image ? (
          <>
            <Tooltip title="Expand cover" className="studio-avatar-preview-wrap">
              <img
                src={image}
                alt={alt}
                className="studio-avatar-preview"
                onClick={() => (onExpand ? onExpand() : fileInputRef.current?.click())}
              />
            </Tooltip>
            <Tooltip title="Remove cover" className="studio-avatar-remove-wrap">
              <button
                type="button"
                className="studio-avatar-remove"
                aria-label="Remove cover"
                onClick={(e) => {
                  e.stopPropagation();
                  onRemove();
                  if (fileInputRef.current) fileInputRef.current.value = '';
                }}
              >
                ✕
              </button>
            </Tooltip>
            <Tooltip title="Regenerate Cover with AI" className="studio-avatar-sparkle-wrap">
              <button
                type="button"
                className="studio-avatar-sparkle-btn"
                aria-label="Regenerate cover with AI"
                onClick={(e) => {
                  e.stopPropagation();
                  void onGenerate();
                }}
                disabled={isBusy || !canGenerate}
              >
                {isBusy ? '...' : <Sparkles size={13} strokeWidth={2.4} />}
              </button>
            </Tooltip>
          </>
        ) : (
          <>
            <div
              className="studio-avatar-upload-trigger"
              onClick={() => fileInputRef.current?.click()}
            >
              {isBusy ? (
                <>
                  <span className="studio-avatar-spinner" aria-hidden="true" />
                  <span className="studio-avatar-label">ART...</span>
                </>
              ) : (
                <>
                  <span className="studio-avatar-upload-icon">
                    <Upload size={18} strokeWidth={2} />
                  </span>
                  <span className="studio-avatar-label">COVER</span>
                </>
              )}
            </div>
            <Tooltip title="Generate Cover with AI" className="studio-avatar-sparkle-wrap">
              <button
                type="button"
                className="studio-avatar-sparkle-btn"
                aria-label="Generate cover with AI"
                onClick={(e) => {
                  e.stopPropagation();
                  void onGenerate();
                }}
                disabled={isBusy || !canGenerate}
              >
                {isBusy ? '...' : <Sparkles size={13} strokeWidth={2.4} />}
              </button>
            </Tooltip>
          </>
        )}
      </div>
    );
  }

  return (
    <div className="edit-song-cover-row">
      <div className={`studio-avatar-box ${image ? 'has-image' : ''}`}>
        <input
          type="file"
          ref={fileInputRef}
          accept="image/*"
          className="hidden-file-input"
          onChange={handleFileChange}
        />
        {image ? (
          <>
            <img
              src={image}
              alt={alt}
              className="studio-avatar-preview"
              onClick={() => fileInputRef.current?.click()}
            />
            <Tooltip title="Remove cover" className="studio-avatar-remove-wrap">
              <button
                type="button"
                className="studio-avatar-remove"
                aria-label="Remove cover"
                onClick={(e) => {
                  e.stopPropagation();
                  onRemove();
                }}
              >
                ✕
              </button>
            </Tooltip>
          </>
        ) : (
          <button
            type="button"
            className="studio-avatar-upload-trigger"
            onClick={() => fileInputRef.current?.click()}
          >
            <span className="studio-avatar-upload-icon">
              <Upload size={22} strokeWidth={2} />
            </span>
            <span className="studio-avatar-label">
              {uploading ? 'UPLOADING…' : 'PICK IMAGE'}
            </span>
          </button>
        )}
      </div>

      <div className="edit-song-cover-actions">
        <Button
          variant="secondary"
          size="sm"
          onClick={() => void onGenerate()}
          disabled={isBusy || !canGenerate}
        >
          <Sparkles size={12} />
          {generating ? 'GENERATING…' : 'GENERATE AI COVER'}
        </Button>
        <div className="edit-song-cover-hint">{hint}</div>
      </div>
    </div>
  );
};
