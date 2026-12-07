import React, { useRef, useState } from 'react';
import { FileAudio, Mic2, UploadCloud } from 'lucide-react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { Pager } from '@/components/ui/pager';
import { usePager } from '@/hooks/use-pager';
import type { StudioController } from '@/hooks/use-studio';
import { voiceReady, voiceStatus } from '@/hooks/use-voices';

const VOICES_PER_PAGE = 5;

export interface StudioVoiceModalProps {
  ctrl: StudioController;
}

export const StudioVoiceModal: React.FC<StudioVoiceModalProps> = ({ ctrl }) => {
  const {
    state,
    patch,
    readAddress,
    voices,
    loadingVoices,
    voicesError,
    refreshVoices,
    voiceOutput,
    selectedVoice,
    canUseVoice,
    selectVoiceFile,
    selectSavedVoice,
    clearVoice,
  } = ctrl;

  const [isDraggingVoice, setIsDraggingVoice] = useState(false);
  const voiceFileInputRef = useRef<HTMLInputElement>(null);

  const pager = usePager(voices, VOICES_PER_PAGE, state.activeModal);

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      selectVoiceFile(file);
    }
  };

  return (
    <Modal
      guideOwner="studio"
      guideAnchor="voice.dialog"
      isOpen={state.activeModal === 'voice'}
      onClose={() => patch({ activeModal: null })}
      title="VOICE"
      size="md"
    >
      <div className="studio-param-modal-content">
        <input
          type="file"
          ref={voiceFileInputRef}
          accept="audio/*"
          className="hidden-file-input"
          onChange={handleFileChange}
        />

        <div className="studio-voice-mode-switch">
          <button
            type="button"
            className={`studio-voice-mode-btn ${state.voiceTab === 'saved' ? 'active' : ''}`}
            onClick={() => patch({ voiceTab: 'saved' })}
          >
            <Mic2 size={13} />
            <span>SAVED</span>
            <span className="studio-voice-count-badge">{voices.length}</span>
          </button>
          <button
            type="button"
            className={`studio-voice-mode-btn ${state.voiceTab === 'upload' ? 'active' : ''}`}
            onClick={() => patch({ voiceTab: 'upload' })}
          >
            <UploadCloud size={13} />
            <span>UPLOAD</span>
          </button>
        </div>

        {state.voiceTab === 'saved' && (
          <>
            {voicesError && (
              <div className="studio-voice-status-box error" role="alert">
                <span className="studio-voice-status-title">{voicesError}</span>
                <Button variant="ghost" size="xs" onClick={() => void refreshVoices()}>
                  RETRY
                </Button>
              </div>
            )}

            {loadingVoices && (
              <div className="studio-voice-status-box" role="status">
                <span className="studio-voice-status-title">LOADING VOICES...</span>
              </div>
            )}

            {!loadingVoices && !voicesError && !readAddress && (
              <div className="studio-voice-status-box">
                <span className="studio-voice-status-title">DISCONNECTED</span>
                <span className="studio-voice-status-desc">
                  Log in to access your saved custom vocal profiles.
                </span>
              </div>
            )}

            {!loadingVoices && !voicesError && readAddress && voices.length === 0 && (
              <div
                data-guide="voice.saved-list"
                tabIndex={-1}
                aria-label="Saved voices"
                className="studio-voice-empty-state"
              >
                <Mic2 size={24} className="studio-voice-empty-icon" />
                <span className="studio-voice-empty-title">NO VOICES</span>
                <span className="studio-voice-empty-desc">
                  Upload an audio sample to use as a vocal reference, or save a vocal profile from
                  one of your generated songs.
                </span>
                <Button variant="ghost" size="sm" onClick={() => patch({ voiceTab: 'upload' })}>
                  UPLOAD
                </Button>
              </div>
            )}

            {!loadingVoices && !voicesError && voices.length > 0 && (
              <>
                <div data-guide="voice.saved-list" className="studio-voice-list">
                  {pager.items.map((voice) => {
                    const isSelected =
                      state.voiceMode === 'trained' && state.selectedVoiceId === voice.id;
                    const isReady = voiceReady(voice, voiceOutput);
                    const availability = voice.availability.sft;
                    const activeTraining = ['queued', 'training'].includes(availability.status);
                    const hasSteps =
                      availability.total_steps != null && availability.total_steps > 0;

                    return (
                      <button
                        type="button"
                        key={voice.id}
                        disabled={!isReady}
                        className={`studio-voice-card ${isSelected ? 'active' : ''}`}
                        onClick={() => {
                          if (isReady) selectSavedVoice(voice.id);
                        }}
                      >
                        <div className="studio-voice-card-header">
                          <div className="studio-voice-card-title-wrap">
                            <Mic2 size={13} className="studio-voice-card-icon" />
                            <span className="studio-voice-card-name">{voice.name}</span>
                          </div>
                          <div className="studio-voice-card-badges">
                            {voice.status !== 'ready' && (
                              <Badge variant={voice.status === 'error' ? 'warning' : 'primary'}>
                                {voiceStatus(voice).toUpperCase()}
                              </Badge>
                            )}
                            {isSelected && <span className="studio-voice-card-check">✓</span>}
                          </div>
                        </div>

                        {(activeTraining || availability.error) && (
                          <span className="studio-voice-detail">
                            Master:{' '}
                            {availability.error ||
                              (hasSteps
                                ? `Training · ${availability.step ?? 0} / ${availability.total_steps}`
                                : availability.status === 'training'
                                  ? 'Preparing'
                                  : 'Queued')}
                          </span>
                        )}
                        {voice.error && (
                          <span className="studio-voice-detail" role="alert">
                            {voice.error}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
                <Pager
                  page={pager.page}
                  totalPages={pager.totalPages}
                  onPageChange={pager.setPage}
                  label="voices"
                />
              </>
            )}
          </>
        )}

        {state.voiceTab === 'upload' && (
          <div data-guide="voice.upload" className="studio-voice-upload-container">
            <div
              role="button"
              tabIndex={0}
              aria-label="Choose voice sample"
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  voiceFileInputRef.current?.click();
                }
              }}
              className={`studio-voice-upload-zone ${isDraggingVoice ? 'drag-over' : ''} ${state.voiceMode === 'reference' && state.voiceFile ? 'has-file' : ''}`}
              onClick={() => voiceFileInputRef.current?.click()}
              onDragOver={(e) => {
                e.preventDefault();
                setIsDraggingVoice(true);
              }}
              onDragLeave={() => setIsDraggingVoice(false)}
              onDrop={(e) => {
                e.preventDefault();
                setIsDraggingVoice(false);
                const file = e.dataTransfer.files?.[0];
                if (file && file.type.startsWith('audio/')) {
                  selectVoiceFile(file);
                } else if (file) {
                  toast.error('Please drop a valid audio file');
                }
              }}
            >
              <UploadCloud size={24} className="studio-voice-upload-icon" />
              <span className="studio-voice-upload-title">DROP OR SELECT AUDIO SAMPLE</span>
              <span className="studio-voice-upload-sub">WAV, MP3, FLAC, OGG, WebM</span>
            </div>

            {state.voiceMode === 'reference' && state.voiceFile && (
              <div className="studio-voice-file-card">
                <div className="studio-voice-file-info">
                  <FileAudio size={18} className="studio-voice-file-icon" />
                  <div className="studio-voice-file-meta">
                    <span className="studio-voice-file-name">{state.voiceFile.name}</span>
                    <span className="studio-voice-file-size">
                      {(state.voiceFile.size / 1024 / 1024).toFixed(2)} MB
                    </span>
                  </div>
                </div>
                <div className="studio-voice-file-actions">
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={() => voiceFileInputRef.current?.click()}
                  >
                    REPLACE
                  </Button>
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={() => {
                      selectVoiceFile(null);
                      if (voiceFileInputRef.current) voiceFileInputRef.current.value = '';
                    }}
                  >
                    REMOVE
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}

        <div
          data-guide="voice.selection-status"
          tabIndex={-1}
          className="studio-voice-active-strip"
        >
          <div className="studio-field-label studio-field-label-flush">
            <span>VOICE</span>
            <span className="studio-highlight">
              {state.voiceMode === 'reference' && state.voiceFile
                ? state.voiceFile.name
                : state.voiceMode === 'trained' && selectedVoice
                  ? selectedVoice.name.toUpperCase()
                  : 'NONE'}
            </span>
          </div>
        </div>

        {(state.voiceFile || selectedVoice) && (
          <div className="studio-param-slider-wrap">
            <div className="studio-field-label">
              <span>RESEMBLANCE</span>
              <span className="studio-highlight">
                {Math.round(state.voiceCoverStrength * 100)}%
              </span>
            </div>
            <input
              type="range"
              aria-label="Vocal resemblance"
              min="0.1"
              max="1.0"
              step="0.05"
              data-guide="voice.resemblance"
              value={state.voiceCoverStrength}
              onChange={(e) => patch({ voiceCoverStrength: parseFloat(e.target.value) })}
              className="cyber-slider"
            />
            <div className="studio-voice-slider-hint">
              <span>LOOSE</span>
              <span>EXACT</span>
            </div>
          </div>
        )}

        <div className="studio-param-actions-row">
          {(state.useVoice || state.voiceFile || selectedVoice) && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                clearVoice();
                if (voiceFileInputRef.current) voiceFileInputRef.current.value = '';
              }}
            >
              CLEAR
            </Button>
          )}
          <Button variant="ghost" size="sm" onClick={() => patch({ activeModal: null })}>
            CANCEL
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={!canUseVoice}
            onClick={() => patch({ useVoice: true, activeModal: null })}
          >
            DONE
          </Button>
        </div>
      </div>
    </Modal>
  );
};
