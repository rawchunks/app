import React from 'react';
import { Disc3, Trash2, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Tooltip } from '@/components/ui/tooltip';

export interface BatchBarProps {
  selectedCount: number;
  allVisibleSelected: boolean;
  someVisibleSelected: boolean;
  busy?: boolean;
  onToggleVisibleAll: () => void;
  onAddToCollection: () => void;
  onDelete: () => void;
  onClear: () => void;
}

export const BatchBar: React.FC<BatchBarProps> = ({
  selectedCount,
  allVisibleSelected,
  someVisibleSelected,
  busy = false,
  onToggleVisibleAll,
  onAddToCollection,
  onDelete,
  onClear,
}) => {
  const selectAllTitle = allVisibleSelected ? 'Deselect visible' : 'Select visible';

  return (
    <div className="batch-select-bar" role="toolbar" aria-label="Selected track actions">
      <div className="batch-select-left">
        <Tooltip title={selectAllTitle} description="Applies to current page only">
          <Checkbox
            checked={allVisibleSelected}
            indeterminate={someVisibleSelected}
            onCheckedChange={onToggleVisibleAll}
            disabled={busy}
            ariaLabel={selectAllTitle}
          />
        </Tooltip>
        <span className="batch-select-count">
          {selectedCount}
          <span className="batch-select-suffix"> SELECTED</span>
        </span>
      </div>

      <div className="batch-select-actions">
        <Tooltip title="Add to Collection" description="Assign selected tracks to an album">
          <Button
            variant="ghost"
            size="xs"
            className="batch-action-btn"
            disabled={busy || selectedCount === 0}
            onClick={onAddToCollection}
            aria-label="Add selected to collection"
          >
            <Disc3 size={12} />
            <span className="batch-action-label">COLLECTION</span>
          </Button>
        </Tooltip>

        <Tooltip title="Delete Selected" description="Permanently delete selected tracks">
          <Button
            variant="danger"
            size="xs"
            className="batch-action-btn"
            disabled={busy || selectedCount === 0}
            onClick={onDelete}
            aria-label="Delete selected tracks"
          >
            <Trash2 size={12} />
            <span className="batch-action-label">DELETE</span>
          </Button>
        </Tooltip>

        <Tooltip title="Clear Selection" description="Exit selection mode (Esc)">
          <Button
            variant="ghost"
            size="xs"
            className="batch-action-btn batch-action-close"
            disabled={busy}
            onClick={onClear}
            aria-label="Clear selection"
          >
            <X size={12} />
          </Button>
        </Tooltip>
      </div>
    </div>
  );
};
