import React from 'react';
import { Modal } from './modal';
import { Button } from './button';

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
}) => (
  <Modal isOpen={isOpen} onClose={onClose} title={title} size={size}>
    <div className="editor-shortcuts-sheet">
      {groups.map((group) => (
        <div key={group.title} className="editor-shortcuts-group">
          <div className="editor-shortcuts-group-title">{group.title}</div>
          <div className="editor-shortcuts-list">
            {group.items.map((item) => (
              <div key={`${item.keys}:${item.label}`} className="editor-shortcuts-row">
                <span className="editor-shortcuts-label">{item.label}</span>
                <kbd className="editor-shortcuts-kbd">{item.keys}</kbd>
              </div>
            ))}
          </div>
        </div>
      ))}
      <div className="modal-footer-row">
        <Button size="sm" variant="primary" onClick={onClose}>
          DONE
        </Button>
      </div>
    </div>
  </Modal>
);
