import React, { useEffect, useState } from 'react';
import { Modal } from './modal';
import { Button } from './button';
import { Pages } from './pages';

export interface ShortcutEntry {
  keys: string;
  label: string;
}

export interface ShortcutSection {
  title: string;
  items: readonly ShortcutEntry[];
}

export interface ShortcutsProps {
  isOpen: boolean;
  onClose: () => void;
  groups: readonly ShortcutSection[];
  title?: string;
  size?: 'sm' | 'md' | 'lg';
}

export const Shortcuts: React.FC<ShortcutsProps> = ({
  isOpen,
  onClose,
  groups,
  title = 'KEYBOARD SHORTCUTS',
  size = 'md',
}) => {
  const [activeIndex, setActiveIndex] = useState(0);

  useEffect(() => {
    if (isOpen) setActiveIndex(0);
  }, [isOpen]);

  const safeIndex = groups.length > 0 ? Math.max(0, Math.min(activeIndex, groups.length - 1)) : 0;
  const activeGroup = groups[safeIndex] ?? null;

  return (
    <Modal isOpen={isOpen} onClose={onClose} title={title} size={size}>
      <div className="editor-shortcuts-sheet">
        {groups.length > 1 && (
          <div className="editor-shortcuts-tabs" role="tablist" aria-label="Shortcut categories">
            {groups.map((group, idx) => {
              const selected = idx === safeIndex;
              return (
                <button
                  key={group.title}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  className={`editor-shortcuts-tab ${selected ? 'active' : ''}`}
                  onClick={() => setActiveIndex(idx)}
                >
                  <span>{group.title}</span>
                  <span className="editor-shortcuts-tab-count">{group.items.length}</span>
                </button>
              );
            })}
          </div>
        )}

        {activeGroup && (
          <div className="editor-shortcuts-group" role="tabpanel" aria-label={activeGroup.title}>
            {groups.length === 1 && (
              <div className="editor-shortcuts-group-title">{activeGroup.title}</div>
            )}
            <Pages
              items={activeGroup.items}
              perPage={8}
              intrinsic
              resetKey={safeIndex}
              label={activeGroup.title.toLowerCase()}
              pageClassName="editor-shortcuts-list"
              renderItem={(item) => (
                <div key={`${item.keys}:${item.label}`} className="editor-shortcuts-row">
                  <span className="editor-shortcuts-label">{item.label}</span>
                  <kbd className="editor-shortcuts-kbd">{item.keys}</kbd>
                </div>
              )}
            />
          </div>
        )}

        <div className="modal-footer-row">
          <Button size="sm" variant="primary" onClick={onClose}>
            DONE
          </Button>
        </div>
      </div>
    </Modal>
  );
};
