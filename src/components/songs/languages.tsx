import React, { useMemo, useState } from 'react';
import { Check, Search, X } from 'lucide-react';
import { Modal } from '@/components/ui/modal';
import { Button } from '@/components/ui/button';
import { Pager } from '@/components/ui/pager';
import { usePager } from '@/hooks/use-pager';
import { useOptions } from '@/hooks/use-options';

export interface LanguageOption {
  id: string;
  label: string;
}

export interface LanguagesProps {
  isOpen: boolean;
  onClose: () => void;
  value: string | null;
  onChange: (lang: string | null) => void;
  languages?: LanguageOption[];
  allowAuto?: boolean;
  guideOwner?: string;
  guideAnchor?: string;
}

const LANGUAGES_PER_PAGE = 12;

export const Languages: React.FC<LanguagesProps> = ({
  isOpen,
  onClose,
  value,
  onChange,
  languages,
  allowAuto = true,
  guideOwner = 'studio',
  guideAnchor = 'studio.language-list',
}) => {
  const [search, setSearch] = useState('');
  const options = useOptions();
  const list = languages && languages.length > 0 ? languages : (options.data?.generation?.languages ?? []);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (l) => l.id.toLowerCase().includes(q) || l.label.toLowerCase().includes(q),
    );
  }, [list, search]);

  const pager = usePager(filtered, LANGUAGES_PER_PAGE, search);

  const activeId = allowAuto ? value : (value || 'en');
  const activeLabel = activeId
    ? `${activeId.toUpperCase()} — ${(list.find((l) => l.id === activeId)?.label || activeId).toUpperCase()}`
    : 'AUTO';

  return (
    <Modal
      guideOwner={guideOwner}
      guideAnchor={guideAnchor}
      isOpen={isOpen}
      onClose={onClose}
      title="LANGUAGE"
      size="md"
    >
      <div className="studio-param-modal-content studio-param-modal-compact">
        <div className="studio-lang-search-wrap">
          <span className="studio-lang-search-icon" aria-hidden="true">
            <Search size={13} />
          </span>
          <input
            type="text"
            placeholder={`SEARCH ${list.length} LANGUAGES...`}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="cyber-input-field studio-lang-search-input"
            autoFocus
          />
          {search && (
            <button
              type="button"
              className="studio-lang-search-clear"
              onClick={() => setSearch('')}
              aria-label="Clear language search"
            >
              <X size={12} />
            </button>
          )}
        </div>

        <div className="studio-lang-scroll-body">
          <div className="studio-lang-section-title">
            <span>{search ? `RESULTS (${filtered.length})` : `ALL (${list.length})`}</span>
            <Pager
              page={pager.page}
              totalPages={pager.totalPages}
              onPageChange={pager.setPage}
              label="languages"
            />
          </div>

          <div className="studio-lang-grid">
            {pager.items.map((lang) => {
              const isSelected = activeId === lang.id;
              return (
                <button
                  key={lang.id}
                  type="button"
                  className={`studio-lang-card ${isSelected ? 'active' : ''}`}
                  onClick={() => onChange(lang.id)}
                >
                  <span className="studio-lang-badge">{lang.id.toUpperCase()}</span>
                  <span className="studio-lang-name">{lang.label}</span>
                  {isSelected && (
                    <span className="studio-lang-check" aria-hidden="true">
                      <Check size={12} />
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          {filtered.length === 0 && (
            <div className="studio-lang-empty">
              NO LANGUAGES FOUND MATCHING &quot;{search.toUpperCase()}&quot;
            </div>
          )}
        </div>

        <div className="studio-lang-selected-strip">
          <div className="studio-field-label studio-field-label-flush">
            <span>LANGUAGE</span>
            <span className="studio-highlight">{activeLabel}</span>
          </div>
        </div>

        <div className="studio-param-actions-row studio-param-actions-compact">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              onChange(allowAuto ? null : 'en');
              onClose();
            }}
          >
            {allowAuto ? 'AUTO' : 'RESET'}
          </Button>
          <Button variant="primary" size="sm" onClick={onClose}>
            DONE
          </Button>
        </div>
      </div>
    </Modal>
  );
};
