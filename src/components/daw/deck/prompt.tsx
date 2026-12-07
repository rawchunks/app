import React, { useMemo, useState } from 'react';
import { ArrowUp, ChevronLeft, ChevronRight, FilePenLine, Sliders } from 'lucide-react';
import { useMobile } from '@/hooks/use-viewport';
import { Modal } from '@/components/ui/modal';
import { Button } from '@/components/ui/button';
import { taskLabel } from '@/lib/daw/takes';
import type { Task } from '@/lib/schema';
import type { Summary } from './params';

export interface PromptProps {
  isOpen: boolean;
  onClose: () => void;
  task: Task;
  prompt: string;
  onPromptChange: (prompt: string) => void;
  placeholder: string;
  promptTags: readonly string[];
  contextChipText: string;
  activeSummary: Summary;
  filterDescription: string;
  canExecute: boolean;
  onOpenParams: () => void;
  onOpenLyrics: () => void;
  onExecute: () => void;
}

export const PromptModal: React.FC<PromptProps> = ({
  isOpen,
  onClose,
  task,
  prompt,
  onPromptChange,
  placeholder,
  promptTags,
  contextChipText,
  activeSummary,
  filterDescription,
  canExecute,
  onOpenParams,
  onOpenLyrics,
  onExecute,
}) => {
  const isMobile = useMobile();
  const [tagPage, setTagPage] = useState(0);

  const tagsPerPage = isMobile ? 8 : 12;
  const pageCount = Math.max(1, Math.ceil(promptTags.length / tagsPerPage));
  const safePage = Math.max(0, Math.min(pageCount - 1, tagPage));
  const visibleTags = useMemo(
    () => promptTags.slice(safePage * tagsPerPage, (safePage + 1) * tagsPerPage),
    [promptTags, safePage, tagsPerPage],
  );

  const activeTagSet = useMemo(
    () =>
      new Set(
        prompt
          .split(',')
          .map((part) => part.trim().toLowerCase())
          .filter(Boolean),
      ),
    [prompt],
  );

  const handleToggleTag = (tag: string) => {
    const parts = prompt
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean);
    const exists = parts.some((part) => part.toLowerCase() === tag.toLowerCase());
    if (exists) {
      onPromptChange(parts.filter((part) => part.toLowerCase() !== tag.toLowerCase()).join(', '));
      return;
    }
    onPromptChange(parts.length > 0 ? `${parts.join(', ')}, ${tag}` : tag);
  };

  return (
    <Modal
      guideOwner="ai"
      guideAnchor="ai.prompt-dialog"
      isOpen={isOpen}
      onClose={onClose}
      title={`AI STUDIO PROMPT // ${taskLabel(task).toUpperCase()}`}
      size="md"
    >
      <div className="toolbox-prompt-editor-modal">
        <div className="toolbox-prompt-modal-meta">
          <div className="toolbox-prompt-modal-badges">
            <span className="toolbox-prompt-modal-badge">{contextChipText}</span>
            <button
              type="button"
              className="toolbox-prompt-modal-tag is-interactive"
              onClick={onOpenParams}
            >
              <Sliders size={11} />
              <span>
                {activeSummary.tag}: {activeSummary.value}
              </span>
            </button>
          </div>
          {prompt.trim().length > 0 && (
            <button
              type="button"
              className="toolbox-prompt-clear-btn"
              onClick={() => onPromptChange('')}
            >
              CLEAR
            </button>
          )}
        </div>

        {filterDescription && <p className="toolbox-prompt-modal-desc">{filterDescription}</p>}

        <textarea
          className="toolbox-prompt-modal-textarea"
          placeholder={placeholder}
          value={prompt}
          onChange={(e) => onPromptChange(e.target.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && canExecute) {
              e.preventDefault();
              onClose();
              onExecute();
            }
          }}
          autoFocus
          rows={5}
        />

        {promptTags.length > 0 && (
          <div className="toolbox-prompt-tags-section">
            <div className="toolbox-prompt-tags-head">
              <span className="daw-field-label">STYLE TAGS</span>
              {pageCount > 1 && (
                <div className="toolbox-prompt-tags-pager">
                  <button
                    type="button"
                    className="toolbox-prompt-page-btn"
                    disabled={safePage <= 0}
                    onClick={() => setTagPage((p) => Math.max(0, p - 1))}
                    aria-label="Previous style tags"
                  >
                    <ChevronLeft size={12} />
                  </button>
                  <span className="toolbox-prompt-page-indicator">
                    {safePage + 1}/{pageCount}
                  </span>
                  <button
                    type="button"
                    className="toolbox-prompt-page-btn"
                    disabled={safePage >= pageCount - 1}
                    onClick={() => setTagPage((p) => Math.min(pageCount - 1, p + 1))}
                    aria-label="Next style tags"
                  >
                    <ChevronRight size={12} />
                  </button>
                </div>
              )}
            </div>
            <div className="toolbox-prompt-modal-tags">
              {visibleTags.map((tag) => {
                const isSelected = activeTagSet.has(tag.toLowerCase());
                return (
                  <button
                    key={tag}
                    type="button"
                    aria-pressed={isSelected}
                    className={`toolbox-prompt-quick-tag ${isSelected ? 'active' : ''}`}
                    onClick={() => handleToggleTag(tag)}
                  >
                    {isSelected ? '✓ ' : '+ '}
                    {tag}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <div className="toolbox-prompt-modal-footer">
          {task !== 'extract' && (
            <Button variant="secondary" size="sm" onClick={onOpenLyrics}>
              <FilePenLine size={12} />
              <span>EDIT LYRICS</span>
            </Button>
          )}
          <div className="toolbox-prompt-modal-actions">
            <Button variant="ghost" size="sm" onClick={onClose}>
              DONE
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={!canExecute}
              onClick={() => {
                onClose();
                onExecute();
              }}
            >
              <ArrowUp size={12} />
              <span>{taskLabel(task).toUpperCase()}</span>
            </Button>
          </div>
        </div>
      </div>
    </Modal>
  );
};
