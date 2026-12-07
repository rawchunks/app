import React, { useRef, useState } from 'react';
import { Image as ImageIcon, Mic } from 'lucide-react';
import { Tooltip } from '@/components/ui/tooltip';
import type { StudioController } from '@/hooks/use-studio';
import { duration as formatDuration } from '@/lib/format';

export interface StudioVibeProps {
  ctrl: StudioController;
}

export const StudioVibe: React.FC<StudioVibeProps> = ({ ctrl }) => {
  const {
    state,
    patch,
    attachVibeImageFile,
    startVibeAudioRecording,
    stopVibeAudioRecording,
    togglePlayVibeAudio,
    clearVibeAudio,
  } = ctrl;

  const [isDraggingVibeImage, setIsDraggingVibeImage] = useState(false);
  const vibeFileInputRef = useRef<HTMLInputElement>(null);

  const handleVibeImageChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) void attachVibeImageFile(file);
    if (vibeFileInputRef.current) vibeFileInputRef.current.value = '';
  };

  return (
    <div className="studio-card-section details active">
      <div className="studio-card-body">
        <div className="studio-field-group studio-field-group-vibe-prompt">
          <label className="studio-field-label">
            <span>PROMPT</span>
            <span className="studio-field-optional" />
          </label>
          <textarea
            data-guide="studio.vibe-prompt"
            aria-label="Song idea"
            className="cyber-input-field studio-vibe-textarea"
            placeholder="Describe your song idea/vibe/story — or attach an image or record a hum/voice below..."
            value={state.prompt}
            onChange={(e) => patch({ prompt: e.target.value })}
          />
        </div>

        <div className="studio-vibe-media-grid">
          <div className="studio-field-group studio-vibe-image-group">
            <label className="studio-field-label">
              <span>IMAGE PROMPT</span>
            </label>
            <input
              type="file"
              ref={vibeFileInputRef}
              accept="image/*"
              className="hidden-file-input"
              onChange={handleVibeImageChange}
            />
            {state.vibeImage ? (
              <div data-guide="studio.vibe-image" className="studio-vibe-image-card">
                <div
                  className="studio-vibe-image-info"
                  onClick={() => vibeFileInputRef.current?.click()}
                >
                  <img
                    src={state.vibeImage}
                    alt="Visual vibe prompt"
                    className="studio-vibe-image-thumb"
                  />
                  <div className="studio-vibe-image-meta">
                    <span className="studio-vibe-image-name">
                      {state.vibeImageName || 'IMAGE'}
                    </span>
                  </div>
                </div>
                <div className="studio-vibe-image-actions">
                  <Tooltip title="Remove image prompt">
                    <button
                      type="button"
                      className="daw-ui-btn studio-vibe-image-clear"
                      onClick={() => patch({ vibeImage: null, vibeImageName: null })}
                      aria-label="Remove image prompt"
                    >
                      ✕
                    </button>
                  </Tooltip>
                </div>
              </div>
            ) : (
              <div
                data-guide="studio.vibe-image"
                role="button"
                tabIndex={0}
                aria-label="Upload image"
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    vibeFileInputRef.current?.click();
                  }
                }}
                className={`studio-vibe-dropzone ${isDraggingVibeImage ? 'drag-over' : ''}`}
                onClick={() => vibeFileInputRef.current?.click()}
                onDragOver={(e) => {
                  e.preventDefault();
                  setIsDraggingVibeImage(true);
                }}
                onDragLeave={() => setIsDraggingVibeImage(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setIsDraggingVibeImage(false);
                  const file = e.dataTransfer.files?.[0];
                  if (file) void attachVibeImageFile(file);
                }}
              >
                <ImageIcon size={15} strokeWidth={2} className="studio-vibe-dropzone-icon" />
                <span className="studio-vibe-dropzone-text">UPLOAD IMAGE</span>
              </div>
            )}
          </div>

          <div className="studio-field-group studio-vibe-image-group">
            <label className="studio-field-label">
              <span>HUM / VOICE</span>
            </label>
            {state.isRecordingVibeAudio ? (
              <button
                type="button"
                data-guide="studio.vibe-audio"
                className="studio-vibe-dropzone studio-vibe-audio-recording"
                onClick={() => void stopVibeAudioRecording()}
              >
                <span className="studio-vibe-rec-dot" />
                <span className="studio-vibe-dropzone-text">
                  STOP · {formatDuration(state.vibeRecordingSeconds)}
                </span>
              </button>
            ) : state.vibeAudio ? (
              <div
                data-guide="studio.vibe-audio"
                className="studio-vibe-image-card studio-vibe-audio-card"
              >
                <Tooltip
                  title={state.isPlayingVibeAudio ? 'Pause preview' : 'Play preview'}
                  className="studio-vibe-info-wrap"
                >
                  <div
                    className="studio-vibe-image-info"
                    role="button"
                    tabIndex={0}
                    aria-label={
                      state.isPlayingVibeAudio ? 'Pause hum preview' : 'Play hum preview'
                    }
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        togglePlayVibeAudio();
                      }
                    }}
                    onClick={togglePlayVibeAudio}
                  >
                    <span className="studio-vibe-audio-play-badge">
                      {state.isPlayingVibeAudio ? '❚❚' : '▶'}
                    </span>
                    <div className="studio-vibe-image-meta">
                      <span className="studio-vibe-image-name">
                        HUM · {formatDuration(state.vibeAudioDuration)}
                      </span>
                    </div>
                  </div>
                </Tooltip>
                <div className="studio-vibe-image-actions">
                  <Tooltip title="Re-record hum or voice">
                    <button
                      type="button"
                      className="daw-ui-btn"
                      onClick={() => void startVibeAudioRecording()}
                    >
                      MIC
                    </button>
                  </Tooltip>
                  <Tooltip title="Remove voice/hum prompt">
                    <button
                      type="button"
                      className="daw-ui-btn studio-vibe-image-clear"
                      onClick={clearVibeAudio}
                      aria-label="Remove voice/hum prompt"
                    >
                      ✕
                    </button>
                  </Tooltip>
                </div>
              </div>
            ) : (
              <button
                type="button"
                data-guide="studio.vibe-audio"
                className="studio-vibe-dropzone studio-vibe-audio-trigger"
                onClick={() => void startVibeAudioRecording()}
              >
                <Mic size={15} strokeWidth={2} className="studio-vibe-dropzone-icon" />
                <span className="studio-vibe-dropzone-text">HUM / SPEAK</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
