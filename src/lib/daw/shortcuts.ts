export interface ShortcutItem {
  keys: string;
  label: string;
}

export interface ShortcutGroup {
  title: string;
  items: ShortcutItem[];
}

export interface DawShortcutHandlers {
  onUndo: () => void;
  onRedo: () => void;
  onCut: () => void;
  onCopy: () => void;
  onPaste: (overlay?: boolean) => void;
  onDelete: () => void;
  onSave: () => void;
  onSelectAll: () => void;
  onTogglePlay: () => void;
  onAuditionSelection: () => void;
  onToggleLoop: () => void;
  onReturnToZero: () => void;
  onNudgePlayhead: (direction: -1 | 1, coarse: boolean) => void;
  onNudgeSelection: (direction: -1 | 1, coarse: boolean) => void;
  onToggleMute: () => void;
  onToggleSolo: () => void;
  onEditSection: () => void;
  onClearSelection: () => void;
  onToggleHelp: () => void;
  hasSelection: () => boolean;
  hasClipboard: () => boolean;
}

export function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '');
}

export function modKeyLabel(): string {
  return isMacPlatform() ? '⌘' : 'Ctrl+';
}

export function shortcutLabel(key: string, shift = false): string {
  const mod = modKeyLabel();
  const isMac = isMacPlatform();
  if (shift) {
    return isMac ? `${mod}⇧${key}` : `${mod}Shift+${key}`;
  }
  return `${mod}${key}`;
}

export function getDawShortcutGroups(): ShortcutGroup[] {
  const m = modKeyLabel();
  const ms = isMacPlatform() ? '⌘⇧' : 'Ctrl+Shift+';
  return [
    {
      title: 'EDIT & CLIPBOARD',
      items: [
        { keys: `${m}Z`, label: 'Undo immediately-prior edit' },
        { keys: `${ms}Z / ${m}Y`, label: 'Redo reverted edit' },
        { keys: `${m}X`, label: 'Cut selected segment (leaves silence hole)' },
        { keys: `${m}C`, label: 'Copy selected segment' },
        { keys: `${m}V`, label: 'Paste segment as a layer on top' },
        { keys: `${m}D / Del`, label: 'Delete selected segment (leaves silence hole)' },
        { keys: `${m}A`, label: 'Select full arrangement' },
        { keys: `${m}S`, label: 'Save / commit arrangement snapshot' },
      ],
    },
    {
      title: 'TRANSPORT & PLAYHEAD',
      items: [
        { keys: 'Space', label: 'Play / Pause' },
        { keys: 'Shift+Space', label: 'Audition selected segment' },
        { keys: '0 / Home', label: 'Return playhead to start' },
        { keys: 'L', label: 'Toggle loop playback' },
        { keys: '← / →', label: 'Nudge playhead 1 beat (Shift = 1 bar)' },
      ],
    },
    {
      title: 'SELECTION & LANES',
      items: [
        { keys: '[ / ]', label: 'Shift selection 1 beat (Shift = 1 bar)' },
        { keys: 'M', label: 'Mute / unmute focused track' },
        { keys: 'S', label: 'Solo / unsolo focused track' },
        { keys: 'R', label: 'Open AI Edit on selected segment' },
        { keys: 'Esc', label: 'Clear active selection' },
        { keys: `? / ${m}/`, label: 'Show / hide keyboard shortcuts' },
      ],
    },
  ];
}