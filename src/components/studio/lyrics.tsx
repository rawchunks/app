import React from 'react';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { Pages } from '@/components/ui/pages';
import { Tooltip } from '@/components/ui/tooltip';
import { useMobile } from '@/hooks/use-viewport';
import type { StudioController } from '@/hooks/use-studio';
import { createBlock } from '@/lib/lyrics/blocks';
import {
  CATEGORY_METADATA,
  getTagCategory,
  getTagDescription,
  STRUCTURED_TAGS,
  type LyricCategory,
} from '@/lib/lyrics/tags';

const INSTRUMENTAL_TOKENS = new Set([
  ...STRUCTURED_TAGS.filter((t) => t.category === 'solo').map((t) => t.token.toLowerCase()),
  '[silence]',
]);

export interface StudioLyricsModalProps {
  ctrl: StudioController;
}

export const StudioLyricsModal: React.FC<StudioLyricsModalProps> = ({ ctrl }) => {
  const isMobile = useMobile();
  const {
    state,
    patch,
    switchLyricsMode,
    updateBlockText,
    addTagToBlock,
    removeTagFromBlock,
    insertLyricsSection,
    moveLyricsBlock,
    deleteLyricsBlock,
    applyLyrics,
  } = ctrl;

  const togglePaletteCategory = (cat: LyricCategory | 'all') => {
    patch({ lyricsPaletteCategory: state.lyricsPaletteCategory === cat ? null : cat });
  };

  const renderLyricsTagTray = (
    trayTitle: string,
    onSelectTag: (token: string) => void,
    onCloseTray: () => void,
    guideAnchor?: string,
  ) => (
    <div data-guide={guideAnchor} className="studio-lyrics-tray">
      <div className="studio-lyrics-tray-head">
        <span className="studio-lyrics-tray-title">{trayTitle}</span>
        <button
          type="button"
          className="studio-lang-search-clear"
          aria-label="Close tag tray"
          onClick={onCloseTray}
        >
          ✕
        </button>
      </div>
      <div className="studio-lyrics-palette-tabs" role="tablist" aria-label="Lyric tag categories">
        {(['structure', 'intensity', 'solo', 'vocal'] as const).map((cat) => {
          const isActive = state.lyricsTrayTab === cat;
          return (
            <button
              key={cat}
              type="button"
              role="tab"
              aria-selected={isActive}
              className={`studio-lyrics-cat-tab ${cat} ${isActive ? 'active' : ''}`}
              onClick={() => patch({ lyricsTrayTab: cat })}
            >
              <span>{CATEGORY_METADATA[cat].label}</span>
            </button>
          );
        })}
      </div>
      <div className="studio-lyrics-tray-grid">
        {STRUCTURED_TAGS.filter((t) => t.category === state.lyricsTrayTab).map((tag) => (
          <button
            key={tag.token}
            type="button"
            className={`studio-lyrics-tray-card ${tag.category}`}
            data-guide-draft-action
            onClick={() => onSelectTag(tag.token)}
          >
            <span className="studio-lyrics-tray-token">{tag.token}</span>
            <span className="studio-lyrics-tray-desc">{tag.description}</span>
          </button>
        ))}
      </div>
    </div>
  );

  const wordCount =
    state.lyricsMode === 'raw'
      ? state.lyricsRawText.trim().split(/\s+/).filter(Boolean).length
      : state.lyricsBlocks.reduce(
          (acc, b) => acc + b.text.trim().split(/\s+/).filter(Boolean).length,
          0,
        );

  return (
    <Modal
      guideOwner="studio"
      guideAnchor="lyrics.dialog"
      guideDraft
      isOpen={state.activeModal === 'lyrics'}
      onClose={() => patch({ activeModal: null })}
      title="LYRICS CANVAS"
      size="xl"
      className="studio-lyrics-modal-dialog"
    >
      <div className="studio-lyrics-modal-content">
        <div className="studio-lyrics-head">
          <div className="studio-lyrics-stats">
            <span className="studio-lyrics-stat-chip highlight">
              {state.lyricsBlocks.length}{' '}
              {state.lyricsBlocks.length === 1 ? 'SECTION' : 'SECTIONS'}
            </span>
            <span className="studio-lyrics-stat-chip">
              {state.lyricsBlocks.reduce((acc, b) => acc + b.tags.length, 0)} TAGS
            </span>
            <span className="studio-lyrics-stat-chip">{wordCount} WORDS</span>
          </div>

          <div data-guide="lyrics.mode-switch" className="studio-lyrics-mode-switch">
            <button
              type="button"
              className={`studio-lyrics-mode-btn ${state.lyricsMode === 'canvas' ? 'active' : ''}`}
              onClick={() => switchLyricsMode('canvas')}
            >
              CANVAS
            </button>
            <button
              type="button"
              className={`studio-lyrics-mode-btn ${state.lyricsMode === 'raw' ? 'active' : ''}`}
              onClick={() => switchLyricsMode('raw')}
            >
              RAW [TAGS]
            </button>
          </div>
        </div>

        {state.lyricsMode === 'canvas' ? (
          <>
            <div className="studio-lyrics-palette">
              <div className="studio-lyrics-palette-tabs">
                <span className="studio-field-label studio-field-label-compact">TAG PALETTE:</span>
                {(['all', 'structure', 'intensity', 'solo', 'vocal'] as const).map((cat) => {
                  const isSelected = state.lyricsPaletteCategory === cat;
                  return (
                    <Tooltip
                      key={cat}
                      title={
                        isSelected
                          ? 'Click to collapse sub-tags'
                          : `Click to reveal ${cat === 'all' ? 'ALL' : CATEGORY_METADATA[cat].label} tags`
                      }
                    >
                      <button
                        type="button"
                        className={`studio-lyrics-cat-tab ${cat} ${isSelected ? 'active' : ''}`}
                        onClick={() => togglePaletteCategory(cat)}
                      >
                        <span>{cat === 'all' ? 'ALL' : CATEGORY_METADATA[cat].label}</span>
                        <span className="studio-lyrics-cat-arrow">{isSelected ? '▲' : '▼'}</span>
                      </button>
                    </Tooltip>
                  );
                })}
              </div>

              {state.lyricsPaletteCategory !== null && (
                <div data-guide="lyrics.category-palette" className="studio-lyrics-palette-box">
                  <Pages
                    items={STRUCTURED_TAGS.filter(
                      (t) =>
                        state.lyricsPaletteCategory === 'all' ||
                        t.category === state.lyricsPaletteCategory,
                    )}
                    perPage={isMobile ? 8 : 16}
                    intrinsic
                    resetKey={state.lyricsPaletteCategory}
                    label="lyric tags"
                    pageClassName="studio-lyrics-palette-chips"
                    renderItem={(tag) => (
                      <Tooltip key={tag.token} title={tag.description}>
                        <button
                          type="button"
                          className={`studio-lyrics-chip ${tag.category}`}
                          data-guide-draft-action
                          onClick={() => insertLyricsSection(state.lyricsBlocks.length, tag.token)}
                        >
                          <span>{tag.token}</span>
                        </button>
                      </Tooltip>
                    )}
                  />
                </div>
              )}
            </div>

            <div data-guide="lyrics.canvas" className="studio-lyrics-canvas">
              <div className="studio-lyrics-separator">
                <Tooltip title="Insert section at start">
                  <button
                    type="button"
                    data-guide="lyrics.add-section"
                    className="studio-lyrics-add-sep-btn"
                    onClick={() =>
                      patch({ insertingSepIndex: state.insertingSepIndex === -1 ? null : -1 })
                    }
                  >
                    <span className="studio-lyrics-add-plus">+</span>
                    <span>ADD SECTION</span>
                  </button>
                </Tooltip>
              </div>

              {state.insertingSepIndex === -1 &&
                renderLyricsTagTray(
                  'SELECT STRUCTURED TAG TO INSERT AT START',
                  (token) => insertLyricsSection(0, token),
                  () => patch({ insertingSepIndex: null }),
                  'lyrics.section-tray',
                )}

              <Pages
                items={state.lyricsBlocks}
                perPage={
                  isMobile ||
                  state.lyricsPaletteCategory !== null ||
                  state.insertingSepIndex !== null ||
                  state.addingTagBlockId !== null
                    ? 1
                    : 2
                }
                intrinsic
                label="lyric sections"
                pageClassName="studio-lyrics-canvas-page"
                renderItem={(block, index) => {
                  const primaryTag = block.tags[0];
                  const primaryCategory = primaryTag ? getTagCategory(primaryTag) : 'structure';
                  const isInstrumentalSection = block.tags.some((t) =>
                    INSTRUMENTAL_TOKENS.has(t.toLowerCase()),
                  );

                  return (
                    <React.Fragment key={block.id}>
                      <div
                        data-guide-entity={block.id}
                        className={`studio-lyrics-block ${primaryCategory}`}
                      >
                        <div className="studio-lyrics-block-header">
                          <div className="studio-lyrics-block-header-left">
                            <span className="studio-lyrics-block-idx">
                              {String(index + 1).padStart(2, '0')}
                            </span>

                            <div className="studio-lyrics-badges-wrap">
                              {block.tags.map((tag, tIdx) => {
                                const cat = getTagCategory(tag);
                                return (
                                  <span
                                    key={`${tag}-${tIdx}`}
                                    className={`studio-lyrics-badge ${cat}`}
                                  >
                                    <Tooltip title={getTagDescription(tag)}>
                                      <span>{tag}</span>
                                    </Tooltip>
                                    <button
                                      type="button"
                                      className="studio-lyrics-badge-close"
                                      aria-label={`Remove ${tag}`}
                                      data-guide-draft-action
                                      onClick={() => removeTagFromBlock(block.id, tIdx)}
                                    >
                                      ✕
                                    </button>
                                  </span>
                                );
                              })}

                              <Tooltip title="Add structured tag to this section">
                                <button
                                  type="button"
                                  className="studio-lyrics-add-tag-btn"
                                  onClick={() =>
                                    patch({
                                      addingTagBlockId:
                                        state.addingTagBlockId === block.id ? null : block.id,
                                    })
                                  }
                                >
                                  + TAG
                                </button>
                              </Tooltip>
                            </div>
                          </div>

                          <div data-guide="lyrics.section-controls" className="studio-lyrics-block-actions">
                            <Tooltip title="Move section up">
                              <button
                                type="button"
                                className="studio-lyrics-icon-btn"
                                disabled={index === 0}
                                aria-label="Move section up"
                                data-guide-draft-action
                                onClick={() => moveLyricsBlock(index, 'up')}
                              >
                                ▲
                              </button>
                            </Tooltip>
                            <Tooltip title="Move section down">
                              <button
                                type="button"
                                className="studio-lyrics-icon-btn"
                                disabled={index === state.lyricsBlocks.length - 1}
                                aria-label="Move section down"
                                data-guide-draft-action
                                onClick={() => moveLyricsBlock(index, 'down')}
                              >
                                ▼
                              </button>
                            </Tooltip>
                            <Tooltip title="Delete section">
                              <button
                                type="button"
                                className="studio-lyrics-icon-btn danger"
                                aria-label="Delete section"
                                data-guide-draft-action
                                onClick={() => deleteLyricsBlock(index)}
                              >
                                ✕
                              </button>
                            </Tooltip>
                          </div>
                        </div>

                        {state.addingTagBlockId === block.id &&
                          renderLyricsTagTray(
                            `APPEND STRUCTURED TAG TO SECTION ${index + 1}`,
                            (token) => addTagToBlock(block.id, token),
                            () => patch({ addingTagBlockId: null }),
                            'lyrics.tag-tray',
                          )}

                        <textarea
                          className="studio-lyrics-block-textarea"
                          placeholder={
                            isInstrumentalSection
                              ? '(Instrumental section — no vocal synthesis required)'
                              : 'Type lyrics for this section...'
                          }
                          value={block.text}
                          onChange={(e) => updateBlockText(block.id, e.target.value)}
                        />
                      </div>

                      <div className="studio-lyrics-separator">
                        <Tooltip title="Split and add a new section">
                          <button
                            type="button"
                            data-guide="lyrics.add-section"
                            className="studio-lyrics-add-sep-btn"
                            onClick={() =>
                              patch({
                                insertingSepIndex: state.insertingSepIndex === index ? null : index,
                              })
                            }
                          >
                            <span className="studio-lyrics-add-plus">+</span>
                            <span>ADD SECTION</span>
                          </button>
                        </Tooltip>
                      </div>

                      {state.insertingSepIndex === index &&
                        renderLyricsTagTray(
                          'SELECT STRUCTURED TAG FOR NEW SECTION',
                          (token) => insertLyricsSection(index + 1, token),
                          () => patch({ insertingSepIndex: null }),
                        )}
                    </React.Fragment>
                  );
                }}
              />
            </div>
          </>
        ) : (
          <div className="studio-lyrics-raw-wrap">
            <div className="studio-lyrics-raw-hint">
              STRUCTURED TAGS — EDIT DIRECTLY OR PASTE FULL SONG:
            </div>
            <textarea
              data-guide="lyrics.raw-editor"
              aria-label="Raw lyrics and tags"
              className="studio-lyrics-raw-textarea"
              value={state.lyricsRawText}
              onChange={(e) => patch({ lyricsRawText: e.target.value })}
              placeholder={'[Intro]\n[Instrumental]\n\n[Verse 1]\n[intimate vocal]\nFirst verse lines...\n\n[Chorus]\n[building energy]\nChorus lines...'}
              autoFocus
            />
          </div>
        )}

        <div
          data-guide="lyrics.footer"
          className="studio-param-actions-row studio-lyrics-modal-actions"
        >
          <Button
            variant="ghost"
            size="sm"
            onClick={() =>
              patch({
                lyricsBlocks: [createBlock(['[Intro]'], '')],
                lyricsRawText: '',
              })
            }
          >
            CLEAR CANVAS
          </Button>
          <div className="studio-lyrics-modal-actions-right">
            <Button variant="ghost" size="sm" onClick={() => patch({ activeModal: null })}>
              CANCEL
            </Button>
            <Button variant="primary" size="sm" data-guide="lyrics.done" onClick={applyLyrics}>
              DONE
            </Button>
          </div>
        </div>
      </div>
    </Modal>
  );
};
