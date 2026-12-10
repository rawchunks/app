import React, { useRef } from 'react';
import { AudioLines, Code, Drum, Key as KeyIcon, Music, Plus, Sparkles } from 'lucide-react';
import { Popover } from '@/components/ui/popover';
import { Tooltip } from '@/components/ui/tooltip';
import type { TrackType } from '@/lib/daw/types';
import type { Task } from '@/lib/schema';

export interface AddLanePopoverProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAddTrack?: (type: TrackType, opts?: { createNew?: boolean; name?: string }) => void;
  onOpenTool?: (
    tool: 'studio' | 'mixer' | 'keys' | 'drums' | 'strudel' | 'dsp' | 'sample' | 'history',
    studioTask?: Task,
  ) => void;
  label?: string;
  className?: string;
}

export const AddLanePopover: React.FC<AddLanePopoverProps> = ({
  open,
  onOpenChange,
  onAddTrack,
  onOpenTool,
  label,
  className = '',
}) => {
  const addBtnRef = useRef<HTMLButtonElement | null>(null);

  return (
    <div className="board-add-dropdown" onClick={(e) => e.stopPropagation()}>
      <Tooltip
        title="Add Lane / Tool"
        description="Add an instrument lane or open a generator tool"
      >
        <button
          ref={addBtnRef}
          type="button"
          data-guide="board.add-track"
          className={`c1-btn ${label ? 'c1-btn-sm c1-btn-green' : 'c1-btn-xs'} board-add-trigger ${open ? 'active' : ''} ${className}`.trim()}
          onClick={() => onOpenChange(!open)}
          aria-expanded={open}
          aria-haspopup="menu"
          aria-label="Add track or tool"
        >
          <Plus size={11} />
          {label && <span>{label}</span>}
        </button>
      </Tooltip>

      <Popover
        open={open}
        onClose={() => onOpenChange(false)}
        anchorRef={addBtnRef}
        placement="bottom"
        align="start"
        mobileSheet
        sheetTitle="ADD LANE / TOOL"
        guideAnchor="board.add-menu"
        className="board-add-menu"
        role="menu"
        ariaLabel="Add lane or tool"
      >
        <button
          type="button"
          role="menuitem"
          className="board-add-menu-item"
          onClick={() => {
            onOpenChange(false);
            onOpenTool?.('studio', 'lego');
          }}
        >
          <Sparkles size={12} />
          <span>AI LAYER</span>
        </button>
        <button
          type="button"
          role="menuitem"
          className="board-add-menu-item"
          onClick={() => {
            onOpenChange(false);
            onAddTrack?.('stem', { createNew: true });
          }}
        >
          <AudioLines size={12} />
          <span>+ AUDIO TRACK</span>
        </button>
        <hr className="board-add-menu-divider" />
        <button
          type="button"
          role="menuitem"
          className="board-add-menu-item"
          onClick={() => {
            onOpenChange(false);
            onAddTrack?.('pianoroll', { createNew: true });
          }}
        >
          <KeyIcon size={12} />
          <span>KEYS SYNTH</span>
        </button>
        <button
          type="button"
          role="menuitem"
          className="board-add-menu-item"
          onClick={() => {
            onOpenChange(false);
            onAddTrack?.('sequencer', { createNew: true });
          }}
        >
          <Drum size={12} />
          <span>DRUM SEQ</span>
        </button>
        <hr className="board-add-menu-divider" />
        <button
          type="button"
          role="menuitem"
          className="board-add-menu-item"
          onClick={() => {
            onOpenChange(false);
            onAddTrack?.('sample', { createNew: true });
          }}
        >
          <Music size={12} />
          <span>SAMPLER</span>
        </button>
        <button
          type="button"
          role="menuitem"
          className="board-add-menu-item"
          onClick={() => {
            onOpenChange(false);
            onAddTrack?.('strudel', { createNew: true });
          }}
        >
          <Code size={12} />
          <span>PATTERN CODE</span>
        </button>
      </Popover>
    </div>
  );
};
