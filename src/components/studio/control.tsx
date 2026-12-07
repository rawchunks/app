import React from 'react';
import {
  CircleAlert,
  Cpu,
  Globe,
  Maximize2,
  Mic2,
  SlidersHorizontal,
} from 'lucide-react';
import { Artwork } from '@/components/songs/artwork';
import { Tooltip } from '@/components/ui/tooltip';
import type { StudioController, TagDimension } from '@/hooks/use-studio';
import { formatTagSummary } from '@/lib/songs/meta';

export interface StudioControlProps {
  ctrl: StudioController;
}

export const StudioControl: React.FC<StudioControlProps> = ({ ctrl }) => {
  const {
    state,
    patch,
    albums,
    generation,
    voiceName,
    allSelectedTags,
    durationMin,
    durationMax,
    bpmMin,
    bpmMax,
    applyResolvedCover,
    handleUploadCover,
    handleGenerateCover,
    openLyricsModal,
  } = ctrl;

  const openTagModal = (dim: TagDimension) => {
    patch({ tagDimension: dim, activeModal: 'tags' });
  };

  const selectSection = (section: 'details' | 'params') => {
    const compactMobile =
      typeof window !== 'undefined' && window.innerWidth <= 768 && window.innerHeight <= 620;
    patch(compactMobile ? { activeSection: section, financialsOpen: false } : { activeSection: section });
  };

  const canGenerateCover = Boolean(
    state.prompt.trim() || state.lyrics.trim() || state.title.trim(),
  );

  const tsLabel = state.timeSignature
    ? (generation?.timeSignatures ?? []).find((ts) => ts.id === state.timeSignature)?.label ??
      state.timeSignature
    : null;
  const tempoSummary =
    state.bpm && tsLabel
      ? `${state.bpm} BPM · ${tsLabel}`
      : state.bpm
        ? `${state.bpm} BPM`
        : tsLabel || 'AUTO';

  return (
    <>
      {/* 1. DETAILS Section */}
      <div className={`studio-card-section details ${state.activeSection === 'details' ? 'active' : ''}`}>
        <button
          type="button"
          className="studio-card-header"
          aria-expanded={state.activeSection === 'details'}
          onClick={() => selectSection('details')}
        >
          <div className="studio-card-header-left">
            <span className="studio-card-icon">
              <Cpu size={15} strokeWidth={2} color="#00ccff" />
            </span>
            <span className="studio-card-title">DETAILS</span>
            <span className="studio-card-badge">CORE</span>
          </div>
          <span className="studio-card-chevron">▲</span>
        </button>

        {state.activeSection === 'details' && (
          <div className="studio-card-body">
            {/* Aligned Identity Inputs & Avatar Upload Frame */}
            <div className="studio-identity-grid">
              <Artwork
                variant="studio"
                guideAnchor="studio.artwork-actions"
                image={state.coverUrl}
                generating={state.isGeneratingCover}
                canGenerate={canGenerateCover}
                alt="Cover preview"
                onUploadFile={handleUploadCover}
                onRemove={() => applyResolvedCover(null)}
                onGenerate={handleGenerateCover}
                onExpand={() => patch({ activeModal: 'cover' })}
              />

              <div className="studio-identity-inputs">
                <div className="studio-field-group">
                  <label className="studio-field-label">
                    <span>TITLE</span>
                    <span className="studio-field-optional">OPTIONAL</span>
                  </label>
                  <input
                    type="text"
                    className="cyber-input-field"
                    placeholder="Untitled"
                    value={state.title}
                    onChange={(e) => patch({ title: e.target.value })}
                  />
                </div>
              </div>
            </div>

            {/* Prompt Input */}
            <div data-guide="studio.details" className="studio-field-group studio-field-group-prompt">
              <label className="studio-field-label">
                <span>PROMPT</span>
                <span className="studio-field-optional">
                  {state.instrumental
                    ? 'REQUIRED'
                    : state.lyrics.trim().length >= 3
                      ? 'OPTIONAL'
                      : 'OR LYRICS'}
                </span>
              </label>
              <textarea
                className="cyber-input-field"
                placeholder="Describe style, rhythm, soundscapes, instruments..."
                value={state.prompt}
                onChange={(e) => patch({ prompt: e.target.value })}
              />
            </div>

            {/* Lyrics Input */}
            <div className="studio-field-group studio-field-group-lyrics">
              <div className="studio-lyrics-row">
                <label className="studio-field-label studio-field-label-flush">
                  <span>LYRICS</span>
                  <span className="studio-field-optional">
                    {state.instrumental
                      ? '(MUTED)'
                      : state.prompt.trim().length >= 3
                        ? '(OPTIONAL)'
                        : '(OR PROMPT)'}
                  </span>
                </label>
                <div className="studio-lyrics-toggles">
                  <label className={`studio-checkbox-label ${state.instrumental ? 'active' : ''}`}>
                    <input
                      type="checkbox"
                      data-guide="studio.instrumental"
                      aria-label="Instrumental"
                      checked={state.instrumental}
                      onChange={(e) => patch({ instrumental: e.target.checked })}
                      className="cyber-checkbox"
                    />
                    <span>INSTRUMENTAL</span>
                  </label>

                  <Tooltip
                    title="Vocal Language"
                    description={
                      state.instrumental
                        ? 'Muted in instrumental mode'
                        : state.selectedLanguage
                          ? `Language: ${state.selectedLanguage.toUpperCase()}`
                          : 'Auto-detect language'
                    }
                  >
                    <button
                      type="button"
                      disabled={state.instrumental}
                      className={`studio-param-pill-mini ${state.selectedLanguage ? 'configured' : ''}`}
                      onClick={() => patch({ activeModal: 'language' })}
                      aria-label="Configure vocal language"
                    >
                      <Globe size={11} className="studio-param-pill-icon" aria-hidden="true" />
                      <span className="studio-param-pill-val">
                        {state.instrumental
                          ? 'OFF'
                          : state.selectedLanguage
                            ? state.selectedLanguage.toUpperCase()
                            : 'AUTO'}
                      </span>
                    </button>
                  </Tooltip>

                  <Tooltip
                    title="Voice Profile"
                    description={
                      state.instrumental
                        ? 'Muted in instrumental mode'
                        : state.useVoice && voiceName
                          ? `Voice: ${voiceName}`
                          : 'Default vocal synthesis'
                    }
                  >
                    <button
                      type="button"
                      disabled={state.instrumental}
                      className={`studio-param-pill-mini ${state.useVoice && voiceName ? 'configured' : ''}`}
                      onClick={() => patch({ activeModal: 'voice' })}
                      aria-label="Configure voice profile"
                    >
                      <Mic2 size={11} className="studio-param-pill-icon" aria-hidden="true" />
                      <span className="studio-param-pill-val">
                        {state.instrumental
                          ? 'OFF'
                          : state.useVoice && voiceName
                            ? voiceName.toUpperCase()
                            : 'DEFAULT'}
                      </span>
                    </button>
                  </Tooltip>
                </div>
              </div>
              {state.instrumental ? (
                <div className="studio-instrumental-strip">
                  INSTRUMENTAL ONLY — VOCAL SYNTHESIS MUTED
                </div>
              ) : (
                <div className="studio-lyrics-box-wrap">
                  <textarea
                    className="cyber-input-field studio-lyrics-box-textarea"
                    placeholder="Enter custom lyrics or leave empty for auto-generated lyrics..."
                    value={state.lyrics}
                    onChange={(e) => patch({ lyrics: e.target.value })}
                  />
                  <Tooltip title="Expand Structured Lyrics Canvas" className="studio-lyrics-expand-wrap">
                    <button
                      type="button"
                      className={`studio-lyrics-box-expand-btn ${state.lyrics.trim() ? 'configured' : ''}`}
                      onClick={openLyricsModal}
                      aria-label="Expand Structured Lyrics Canvas"
                    >
                      <Maximize2 size={12} strokeWidth={2.2} />
                    </button>
                  </Tooltip>
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* 2. PARAMETERS Section */}
      <div className={`studio-card-section params ${state.activeSection === 'params' ? 'active' : ''}`}>
        <button
          type="button"
          className="studio-card-header"
          aria-expanded={state.activeSection === 'params'}
          onClick={() => selectSection('params')}
        >
          <div className="studio-card-header-left">
            <span className="studio-card-icon">
              <SlidersHorizontal size={15} strokeWidth={2} color="#00ff41" />
            </span>
            <span className="studio-card-title">MORE OPTIONS</span>
            <span className="studio-card-badge">{allSelectedTags.length} TAGS</span>
          </div>
          <span className="studio-card-chevron">▲</span>
        </button>

        {state.activeSection === 'params' && (
          <div className="studio-card-body">
            <div className="studio-params-pills-grid">
              <Tooltip title="Select up to 3 genres and sub-genres">
                <button
                  type="button"
                  className={`studio-param-pill ${state.activeGenres.length > 0 ? 'configured' : ''}`}
                  onClick={() => openTagModal('genres')}
                >
                  <div className="studio-param-pill-header">
                    <span className="studio-param-pill-label">
                      GENRES ({state.activeGenres.length}/3)
                    </span>
                    <span className="studio-param-pill-icon">⚙</span>
                  </div>
                  <div className="studio-param-pill-val">
                    {formatTagSummary(state.activeGenres)}
                  </div>
                </button>
              </Tooltip>

              <Tooltip title="Select up to 1 tag per section: Timbre, Production, Mix, and Era">
                <button
                  type="button"
                  className={`studio-param-pill ${state.activeProduction.length > 0 ? 'configured' : ''}`}
                  onClick={() => openTagModal('production')}
                >
                  <div className="studio-param-pill-header">
                    <span className="studio-param-pill-label">
                      PRODUCTION ({state.activeProduction.length}/4)
                    </span>
                    <span className="studio-param-pill-icon">⚙</span>
                  </div>
                  <div className="studio-param-pill-val">
                    {formatTagSummary(state.activeProduction)}
                  </div>
                </button>
              </Tooltip>

              <Tooltip title="Select up to 3 emotional tones and sonic atmospheres">
                <button
                  type="button"
                  className={`studio-param-pill ${state.activeMoods.length > 0 ? 'configured' : ''}`}
                  onClick={() => openTagModal('mood')}
                >
                  <div className="studio-param-pill-header">
                    <span className="studio-param-pill-label">
                      MOOD ({state.activeMoods.length}/3)
                    </span>
                    <span className="studio-param-pill-icon">⚙</span>
                  </div>
                  <div className="studio-param-pill-val">
                    {formatTagSummary(state.activeMoods)}
                  </div>
                </button>
              </Tooltip>

              <Tooltip title="Select up to 1 tag per section: Type, Register, Timbre, and Delivery">
                <button
                  type="button"
                  disabled={state.instrumental}
                  className={`studio-param-pill ${!state.instrumental && state.activeVocals.length > 0 ? 'configured' : ''}`}
                  onClick={() => openTagModal('vocal')}
                >
                  <div className="studio-param-pill-header">
                    <span className="studio-param-pill-label">
                      VOCAL ({state.instrumental ? 0 : state.activeVocals.length}/4)
                    </span>
                    <span className="studio-param-pill-icon">⚙</span>
                  </div>
                  <div className="studio-param-pill-val">
                    {state.instrumental ? 'MUTED' : formatTagSummary(state.activeVocals)}
                  </div>
                </button>
              </Tooltip>

              <Tooltip title={`Configure target track length from ${durationMin}s to ${durationMax}s`}>
                <button
                  type="button"
                  className={`studio-param-pill ${state.audioDurationSeconds ? 'configured' : ''}`}
                  data-guide="studio.options"
                  onClick={() => patch({ activeModal: 'duration' })}
                >
                  <div className="studio-param-pill-header">
                    <span className="studio-param-pill-label">DURATION</span>
                    <span className="studio-param-pill-icon">⚙</span>
                  </div>
                  <div className="studio-param-pill-val">
                    {state.audioDurationSeconds ? `${state.audioDurationSeconds}s` : '120s (DEFAULT)'}
                  </div>
                </button>
              </Tooltip>

              <Tooltip
                title={`Configure beats per minute (${bpmMin}–${bpmMax} BPM) and time signature`}
              >
                <button
                  type="button"
                  className={`studio-param-pill ${state.bpm || state.timeSignature ? 'configured' : ''}`}
                  onClick={() => patch({ activeModal: 'bpm' })}
                >
                  <div className="studio-param-pill-header">
                    <span className="studio-param-pill-label">TEMPO & METER</span>
                    <span className="studio-param-pill-icon">⚙</span>
                  </div>
                  <div className="studio-param-pill-val">{tempoSummary}</div>
                </button>
              </Tooltip>

              <Tooltip title="Configure musical root note and major/minor scale mode">
                <button
                  type="button"
                  className={`studio-param-pill ${state.keyScale ? 'configured' : ''}`}
                  onClick={() => patch({ activeModal: 'key' })}
                >
                  <div className="studio-param-pill-header">
                    <span className="studio-param-pill-label">KEY & SCALE</span>
                    <span className="studio-param-pill-icon">⚙</span>
                  </div>
                  <div className="studio-param-pill-val">
                    {state.keyScale ? state.keyScale.toUpperCase() : 'AUTO'}
                  </div>
                </button>
              </Tooltip>

              <Tooltip title="Assign generated tracks to Workspace or a custom Album">
                <button
                  type="button"
                  className={`studio-param-pill ${state.selectedAlbumId ? 'configured' : ''}`}
                  onClick={() => patch({ activeModal: 'collection' })}
                >
                  <div className="studio-param-pill-header">
                    <span className="studio-param-pill-label">COLLECTION</span>
                    <span className="studio-param-pill-icon">⚙</span>
                  </div>
                  <div className="studio-param-pill-val">
                    {albums.find((a) => a.id === state.selectedAlbumId)?.title.toUpperCase() ||
                      'WORKSPACE'}
                  </div>
                </button>
              </Tooltip>
            </div>
          </div>
        )}
      </div>

      {/* 3. FINANCIALS Section */}
      <div className={`studio-card-section financials ${state.financialsOpen ? 'active' : ''}`}>
        <button
          type="button"
          className="studio-card-header"
          aria-expanded={state.financialsOpen}
          onClick={() => patch({ financialsOpen: !state.financialsOpen })}
        >
          <div className="studio-card-header-left">
            <span className="studio-card-icon">
              <CircleAlert size={15} strokeWidth={2} color="#ff00a0" />
            </span>
            <span className="studio-card-title">FINANCIALS</span>
            <span className="studio-card-badge">RATES</span>
          </div>
          <span className="studio-card-chevron">▲</span>
        </button>

        {state.financialsOpen && (
          <div className="studio-card-body">
            <div data-guide="studio.financials" className="studio-pricing-grid">
              <div className="studio-pricing-input-wrap">
                <label className="studio-field-label">STREAM ($/M)</label>
                <input
                  type="number"
                  step="0.01"
                  min="0.01"
                  value={state.streamPriceInput}
                  onChange={(e) => {
                    const raw = e.target.value;
                    const parsed = parseFloat(raw);
                    patch({
                      streamPriceInput: raw,
                      ...(Number.isFinite(parsed) && parsed > 0 ? { streamPrice: parsed } : {}),
                    });
                  }}
                  onBlur={() => {
                    const parsed = parseFloat(state.streamPriceInput);
                    const next = Number.isFinite(parsed) && parsed > 0 ? parsed : 0.01;
                    patch({ streamPrice: next, streamPriceInput: String(next) });
                  }}
                  className="cyber-input-field"
                />
              </div>
              <div className="studio-pricing-input-wrap">
                <label className="studio-field-label">LICENSE ($)</label>
                <input
                  type="number"
                  step="1"
                  min="1"
                  value={state.licensePriceInput}
                  onChange={(e) => {
                    const raw = e.target.value;
                    const parsed = parseFloat(raw);
                    patch({
                      licensePriceInput: raw,
                      ...(Number.isFinite(parsed) && parsed > 0 ? { licensePrice: parsed } : {}),
                    });
                  }}
                  onBlur={() => {
                    const parsed = parseFloat(state.licensePriceInput);
                    const next = Number.isFinite(parsed) && parsed > 0 ? parsed : 5;
                    patch({ licensePrice: next, licensePriceInput: String(next) });
                  }}
                  className="cyber-input-field"
                />
              </div>
              <div className="studio-pricing-input-wrap">
                <label className="studio-field-label">LICENSES</label>
                <input
                  type="number"
                  step="1"
                  min="0"
                  value={state.licensesInput}
                  onChange={(e) => {
                    const raw = e.target.value;
                    const parsed = parseInt(raw, 10);
                    patch({
                      licensesInput: raw,
                      ...(Number.isFinite(parsed) && parsed >= 0 ? { licenses: parsed } : {}),
                    });
                  }}
                  onBlur={() => {
                    const parsed = parseInt(state.licensesInput, 10);
                    const next = Number.isFinite(parsed) && parsed >= 0 ? parsed : 20;
                    patch({ licenses: next, licensesInput: String(next) });
                  }}
                  className="cyber-input-field"
                />
              </div>
            </div>
          </div>
        )}
      </div>
    </>
  );
};
