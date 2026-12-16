import { getMusicalTypingTarget, isMusicalTypingReservedKey } from './keymap';
import type { TypingTarget } from './types';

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
  onExitTool?: () => boolean;
  onToggleHelp: () => void;
  onTogglePalette?: () => void;
  onSplitClip?: () => void;
  onToggleMetronome?: () => void;
  onToggleRecord?: () => void;
  onToggleAutomation?: () => void;
  onCaptureAutomation?: () => void;
  hasSelection: () => boolean;
  hasClipboard: () => boolean;
}

export function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  const raw = `${navigator.platform || ''} ${navigator.userAgent || ''}`.toLowerCase();
  return raw.includes('mac') || raw.includes('iphone') || raw.includes('ipad') || raw.includes('ipod');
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
        { keys: `${m}Z`, label: 'Undo previous edit' },
        { keys: `${ms}Z / ${m}Y`, label: 'Redo reverted edit' },
        { keys: `${m}X`, label: 'Cut selected segment' },
        { keys: `${m}C`, label: 'Copy selected segment' },
        { keys: `${m}V / ${ms}V`, label: 'Paste at playhead (Shift = overlay layer)' },
        { keys: `${m}D / Del / Backspace`, label: 'Delete selected segment' },
        { keys: `${m}A`, label: 'Select full arrangement' },
        { keys: `${m}S`, label: 'Save / commit snapshot' },
      ],
    },
    {
      title: 'TRANSPORT & PLAYHEAD',
      items: [
        { keys: 'Space', label: 'Play / Pause' },
        { keys: 'Shift+Space', label: 'Audition selected segment' },
        { keys: '0 / Home', label: 'Return playhead to start' },
        { keys: 'L', label: 'Toggle loop playback' },
        { keys: 'K', label: 'Toggle metronome click' },
        { keys: 'R', label: 'Toggle live recording' },
        { keys: '← / →', label: 'Nudge playhead 1 beat (Shift = 1 bar)' },
      ],
    },
    {
      title: 'SELECTION & LANES',
      items: [
        { keys: `${m}K`, label: 'Open / close command palette' },
        { keys: '[ / ]', label: 'Shift selection 1 beat (Shift = 1 bar)' },
        { keys: 'S', label: 'Split clip at playhead (Shift+S = Solo)' },
        { keys: 'A / Shift+A', label: 'Toggle / capture automation lane' },
        { keys: 'M', label: 'Mute / unmute focused track' },
        { keys: 'Shift+R', label: 'Edit selected segment' },
        { keys: 'Esc', label: 'Clear selection / exit active tool' },
        { keys: `? / ${m}/`, label: 'Show / hide keyboard shortcuts' },
      ],
    },
    {
      title: 'INSTRUMENTS',
      items: [
        { keys: '1–4 Q–R A–F Z–V', label: 'Drums: trigger 16 pads (Bank A & B)' },
        { keys: "A–'", label: 'Piano: play chromatic notes' },
        { keys: 'Z / X', label: 'Piano: octave down / up' },
        { keys: 'C / V', label: 'Piano: velocity down / up' },
        { keys: '← / →', label: 'Piano & Drums: move step cursor' },
        { keys: 'Shift+Enter', label: 'Evaluate pattern in Code' },
        { keys: `${m}Enter`, label: 'Save snapshot / Run prompt' },
      ],
    },
  ];
}

function getOpenModals(): Element[] {
  if (typeof document === 'undefined') return [];
  return Array.from(
    document.querySelectorAll(
      '.modal-overlay:not([aria-hidden="true"]), [role="dialog"]:not([aria-hidden="true"]):not(.board-vault-popover), [role="alertdialog"]:not([aria-hidden="true"])',
    ),
  );
}

const INSTRUMENT_PLAY_MODAL_SELECTOR =
  '[data-guide="keys.roll"], [data-guide="drums.matrix"], [data-guide="sampler.pad"], [data-instrument-modal="keys"], [data-instrument-modal="drums"], [data-instrument-modal="sampler"]';

function isInstrumentPlayModalOnly(modals: Element[]): boolean {
  if (modals.length === 0) return false;
  return modals.every((m) =>
    Boolean(
      m.matches(INSTRUMENT_PLAY_MODAL_SELECTOR) ||
        m.querySelector(INSTRUMENT_PLAY_MODAL_SELECTOR),
    ),
  );
}

const PALETTE_MODAL_SELECTOR = '.c1-palette-card, [aria-label="Command Palette"]';

function isPaletteModalOnly(modals: Element[]): boolean {
  if (modals.length === 0) return false;
  return modals.every((m) =>
    Boolean(
      m.matches(PALETTE_MODAL_SELECTOR) ||
        m.querySelector(PALETTE_MODAL_SELECTOR),
    ),
  );
}

const SHORTCUTS_MODAL_SELECTOR = '.editor-shortcuts-sheet';

function isShortcutsModalOnly(modals: Element[]): boolean {
  if (modals.length === 0) return false;
  return modals.every((m) =>
    Boolean(
      m.matches(SHORTCUTS_MODAL_SELECTOR) ||
        m.querySelector(SHORTCUTS_MODAL_SELECTOR),
    ),
  );
}

export function isTextInputTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || typeof el.tagName !== 'string') return false;
  const tag = el.tagName.toUpperCase();
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') {
    const type = (el as HTMLInputElement).type?.toLowerCase() || 'text';
    return type !== 'range' && type !== 'button' && type !== 'checkbox' && type !== 'radio';
  }
  return Boolean(el.isContentEditable);
}

/**
 * Central DAW keyboard shortcut dispatcher.
 * Crucially NEVER locks out shortcuts when a toolbar <button> retains focus.
 */
export function dispatchDawShortcut(
  e: KeyboardEvent,
  handlers: DawShortcutHandlers,
  typingTarget?: TypingTarget,
): boolean {
  if (e.defaultPrevented || e.isComposing) return false;
  const el = e.target as HTMLElement | null;
  if (el?.closest?.('[data-guide-navigation]')) return false;

  const mod = e.metaKey || e.ctrlKey;
  const key = e.key;
  const lower = key.toLowerCase();
  const openModals = getOpenModals();

  // Cmd/Ctrl+K: Toggle Command Palette (closes Palette even while its search input is focused;
  // never stacks Palette over another open modal)
  const isPaletteKey =
    mod && !e.altKey && !e.shiftKey && (lower === 'k' || e.code === 'KeyK');
  if (isPaletteKey && handlers.onTogglePalette) {
    if (openModals.length === 0) {
      if (isTextInputTarget(e.target)) return false;
      e.preventDefault();
      handlers.onTogglePalette();
      return true;
    }
    if (isPaletteModalOnly(openModals)) {
      e.preventDefault();
      handlers.onTogglePalette();
      return true;
    }
    return false;
  }

  if (isTextInputTarget(e.target)) return false;

  const activeTyping = typingTarget !== undefined ? typingTarget : getMusicalTypingTarget();

  // ? / Cmd+/ : Toggle Shortcuts modal (blocked over other modals; allowed to close Shortcuts itself)
  const isHelpKey =
    (key === '?' && !mod && !e.altKey) ||
    (mod && !e.altKey && (key === '/' || e.code === 'Slash'));
  if (isHelpKey) {
    if (openModals.length === 0 || isShortcutsModalOnly(openModals)) {
      e.preventDefault();
      handlers.onToggleHelp();
      return true;
    }
    return false;
  }

  const isUndoKey = mod && !e.altKey && (lower === 'z' || e.code === 'KeyZ');
  const isRedoKey = mod && !e.altKey && (lower === 'y' || e.code === 'KeyY') && !e.shiftKey;

  if (openModals.length > 0) {
    if (!isInstrumentPlayModalOnly(openModals)) return false;
    if (isUndoKey) {
      e.preventDefault();
      if (e.shiftKey) handlers.onRedo();
      else handlers.onUndo();
      return true;
    }
    if (isRedoKey) {
      e.preventDefault();
      handlers.onRedo();
      return true;
    }
    if (e.code === 'Space' && !mod && !e.altKey) {
      const inMenu = Boolean(el?.closest?.('[role="menu"], [role="listbox"]'));
      const isControl =
        el?.tagName === 'BUTTON' ||
        el?.tagName === 'A' ||
        el?.getAttribute?.('role') === 'tab' ||
        el?.getAttribute?.('role') === 'slider' ||
        (el?.tagName === 'INPUT' && (el as HTMLInputElement).type === 'range');
      if (inMenu || isControl) return false;
      e.preventDefault();
      handlers.onTogglePlay();
      return true;
    }
    return false;
  }

  // Modifier shortcuts (Cmd/Ctrl + ...) always take priority even when buttons/sliders have focus
  if (mod && !e.altKey) {
    if (isUndoKey) {
      e.preventDefault();
      if (e.shiftKey) handlers.onRedo();
      else handlers.onUndo();
      return true;
    }
    if (isRedoKey) {
      e.preventDefault();
      handlers.onRedo();
      return true;
    }
    if (lower === 'x' && !e.shiftKey) {
      if (handlers.hasSelection()) {
        e.preventDefault();
        handlers.onCut();
        return true;
      }
      return false;
    }
    if (lower === 'c' && !e.shiftKey) {
      const docSelection = typeof window !== 'undefined' ? window.getSelection()?.toString() : '';
      if (!docSelection && handlers.hasSelection()) {
        e.preventDefault();
        handlers.onCopy();
        return true;
      }
      return false;
    }
    if (lower === 'v') {
      if (handlers.hasClipboard()) {
        e.preventDefault();
        handlers.onPaste(e.shiftKey);
        return true;
      }
      return false;
    }
    if (lower === 'd' && !e.shiftKey) {
      if (handlers.hasSelection()) {
        e.preventDefault();
        handlers.onDelete();
        return true;
      }
      return false;
    }
    if (lower === 's' && !e.shiftKey) {
      e.preventDefault();
      handlers.onSave();
      return true;
    }
    if (lower === 'a' && !e.shiftKey) {
      e.preventDefault();
      handlers.onSelectAll();
      return true;
    }
    return false;
  }

  if (e.altKey || mod) return false;

  // Musical typing collision guard: NEVER hijack S/L/R/M/←/→ or QWERTY instrument keys
  // while Keys or Drums musical typing is active!
  if (activeTyping && isMusicalTypingReservedKey(key, activeTyping)) {
    return false;
  }

  // Don't hijack navigation inside open menus / listboxes / sliders
  const inMenu = Boolean(el?.closest?.('[role="menu"], [role="listbox"]'));
  if (inMenu) return false;

  const isRangeOrSlider =
    (el?.tagName === 'INPUT' && (el as HTMLInputElement).type === 'range') ||
    el?.getAttribute?.('role') === 'slider';

  if (e.code === 'Space') {
    if (el?.tagName === 'A' || el?.getAttribute?.('role') === 'tab' || isRangeOrSlider) {
      return false;
    }
    e.preventDefault();
    if (e.shiftKey) handlers.onAuditionSelection();
    else handlers.onTogglePlay();
    return true;
  }

  if (key === 'Delete' || key === 'Backspace') {
    if (handlers.hasSelection()) {
      e.preventDefault();
      handlers.onDelete();
      return true;
    }
    return false;
  }

  if (key === 'ArrowLeft' || key === 'ArrowRight') {
    if (isRangeOrSlider) return false;
    e.preventDefault();
    handlers.onNudgePlayhead(key === 'ArrowLeft' ? -1 : 1, e.shiftKey);
    return true;
  }

  if (lower === 'l' && !e.shiftKey) {
    e.preventDefault();
    handlers.onToggleLoop();
    return true;
  }

  if (lower === 'k' && !e.shiftKey) {
    if (handlers.onToggleMetronome) {
      e.preventDefault();
      handlers.onToggleMetronome();
      return true;
    }
    return false;
  }

  if (lower === 'a') {
    if (e.shiftKey) {
      if (handlers.onCaptureAutomation) {
        e.preventDefault();
        handlers.onCaptureAutomation();
        return true;
      }
      return false;
    }
    if (handlers.onToggleAutomation) {
      e.preventDefault();
      handlers.onToggleAutomation();
      return true;
    }
    return false;
  }

  if (key === 'Home' || key === '0') {
    e.preventDefault();
    handlers.onReturnToZero();
    return true;
  }

  if (lower === 'm' && !e.shiftKey) {
    e.preventDefault();
    handlers.onToggleMute();
    return true;
  }

  if (lower === 's') {
    e.preventDefault();
    if (e.shiftKey || !handlers.onSplitClip) {
      handlers.onToggleSolo();
    } else {
      handlers.onSplitClip();
    }
    return true;
  }

  if (lower === 'r') {
    if (e.shiftKey) {
      if (handlers.hasSelection()) {
        e.preventDefault();
        handlers.onEditSection();
        return true;
      }
      return false;
    }
    if (handlers.onToggleRecord) {
      e.preventDefault();
      handlers.onToggleRecord();
      return true;
    }
    if (handlers.hasSelection()) {
      e.preventDefault();
      handlers.onEditSection();
      return true;
    }
    return false;
  }

  if (key === '[' || key === ']' || key === '{' || key === '}') {
    if (handlers.hasSelection()) {
      e.preventDefault();
      handlers.onNudgeSelection(key === '[' || key === '{' ? -1 : 1, e.shiftKey);
      return true;
    }
    return false;
  }

  if (key === 'Escape') {
    if (handlers.hasSelection()) {
      e.preventDefault();
      handlers.onClearSelection();
      return true;
    }
    if (handlers.onExitTool && handlers.onExitTool()) {
      e.preventDefault();
      return true;
    }
    return false;
  }

  return false;
}
