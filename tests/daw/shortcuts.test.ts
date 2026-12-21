// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  carveClips,
  computeSilenceGaps,
  copyClipsInRange,
  pasteClipsAt,
} from '@/lib/daw/clips';
import { dawEngine, resolveClipOffset } from '@/lib/daw/engine';
import { extractBipolarPeaksFromBuffer, readPeaks, seedResolvedPeaks } from '@/lib/audio/peaks';
import {
  dispatchDawShortcut,
  getDawShortcutGroups,
  type DawShortcutHandlers,
} from '@/lib/daw/shortcuts';
import { useDawStore } from '@/lib/daw/store';
import type { DAWClip, DAWTrack } from '@/lib/daw/types';

function makeClip(overrides: Partial<DAWClip> = {}): DAWClip {
  return {
    id: 'clip-1',
    name: 'Master',
    url: 'https://example.test/master.wav',
    startTime: 0,
    duration: 60,
    offset: 0,
    ...overrides,
  };
}

function makeTrack(clips: DAWClip[]): DAWTrack {
  return {
    id: 'master',
    name: 'Master',
    type: 'stem',
    color: '#00ff41',
    volume: 0,
    pan: 0,
    muted: false,
    solo: false,
    clips,
    fx: {
      eq: { enabled: false, low: 0, mid: 0, high: 0 },
      compressor: { enabled: false, threshold: -24, ratio: 4, attack: 0.01, release: 0.2 },
      reverb: { enabled: false, decay: 2, wet: 0 },
      delay: { enabled: false, delayTime: 0.25, feedback: 0.3, wet: 0 },
      distortion: { enabled: false, drive: 0, wet: 0 },
      chorus: { enabled: false, rate: 1.5, depth: 0.4, wet: 0 },
      filter: { enabled: false, cutoff: 12000, resonance: 1, type: 'lowpass' },
      spatial: { enabled: false, azimuth: 0, elevation: 0, distance: 1 },
    },
  };
}

function createShortcutHandlers(overrides: Partial<DawShortcutHandlers> = {}): DawShortcutHandlers {
  return {
    onUndo: vi.fn(),
    onRedo: vi.fn(),
    onCut: vi.fn(),
    onCopy: vi.fn(),
    onPaste: vi.fn(),
    onDelete: vi.fn(),
    onSave: vi.fn(),
    onSelectAll: vi.fn(),
    onTogglePlay: vi.fn(),
    onAuditionSelection: vi.fn(),
    onToggleLoop: vi.fn(),
    onReturnToZero: vi.fn(),
    onNudgePlayhead: vi.fn(),
    onNudgeSelection: vi.fn(),
    onToggleMute: vi.fn(),
    onToggleSolo: vi.fn(),
    onEditSection: vi.fn(),
    onClearSelection: vi.fn(),
    onToggleHelp: vi.fn(),
    onTogglePalette: vi.fn(),
    hasSelection: () => true,
    hasClipboard: () => true,
    ...overrides,
  };
}

function keyEvent(
  key: string,
  init: KeyboardEventInit & { target?: EventTarget } = {},
): KeyboardEvent {
  const { target, ...eventInit } = init;
  const ev = new KeyboardEvent('keydown', {
    key,
    code: eventInit.code ?? (key === ' ' ? 'Space' : undefined),
    cancelable: true,
    bubbles: true,
    ...eventInit,
  });
  if (target) {
    Object.defineProperty(ev, 'target', { value: target, configurable: true });
  }
  return ev;
}

describe('DAW clip geometry & silence holes (lib/daw/clips.ts)', () => {
  it('carves a middle range into left/right fragments with an exact silence gap', () => {
    const carved = carveClips([makeClip()], 10, 20);
    expect(carved).toHaveLength(2);
    expect(carved[0]).toMatchObject({ startTime: 0, offset: 0, duration: 10 });
    expect(carved[1]).toMatchObject({ startTime: 20, offset: 20, duration: 40 });
    expect(computeSilenceGaps(carved, 60)).toEqual([{ start: 10, end: 20 }]);
  });

  it('preserves small (<0.5s) positive offsets after carving from the start', () => {
    const carved = carveClips([makeClip({ duration: 10 })], 0, 0.25);
    expect(carved).toHaveLength(1);
    expect(carved[0]).toMatchObject({ startTime: 0.25, offset: 0.25, duration: 9.75 });
    expect(computeSilenceGaps(carved, 10)).toEqual([{ start: 0, end: 0.25 }]);
  });

  it('copies a selected range rebased to t = 0 and strips AudioBuffer handles', () => {
    const clipWithBuffer = makeClip({
      buffer: { duration: 60 } as unknown as AudioBuffer,
    });
    const copied = copyClipsInRange('master', [clipWithBuffer], 12, 20);
    expect(copied).not.toBeNull();
    expect(copied!.duration).toBe(8);
    expect(copied!.clips).toHaveLength(1);
    expect(copied!.clips[0]).toMatchObject({ startTime: 0, offset: 12, duration: 8 });
    expect('buffer' in copied!.clips[0]).toBe(false);
  });

  it('pastes cleanly as overlay by default and optionally overwrites', () => {
    const clip = makeClip({ duration: 40 });
    const copied = copyClipsInRange('master', [clip], 2, 7)!;

    const overlaid = pasteClipsAt([clip], copied, 15);
    expect(overlaid).toHaveLength(2);
    expect(overlaid[0]).toMatchObject({ startTime: 0, duration: 40, offset: 0 });
    expect(overlaid[1]).toMatchObject({ startTime: 15, duration: 5, offset: 2 });

    const overwritten = pasteClipsAt([clip], copied, 15, true);
    expect(overwritten).toHaveLength(3);
    expect(overwritten[0]).toMatchObject({ startTime: 0, duration: 15, offset: 0 });
    expect(overwritten[1]).toMatchObject({ startTime: 15, duration: 5, offset: 2 });
    expect(overwritten[2]).toMatchObject({ startTime: 20, duration: 20, offset: 20 });
  });
});

describe('DAW sub-0.5s offset preservation (engine & peaks)', () => {
  it('resolveClipOffset preserves positive offsets < 0.5s and only resets past buffer end', () => {
    expect(resolveClipOffset(60, 0.25)).toBe(0.25);
    expect(resolveClipOffset(60, 0.08)).toBe(0.08);
    expect(resolveClipOffset(60, 20)).toBe(20);
    expect(resolveClipOffset(60, 59.98)).toBe(0);
    expect(resolveClipOffset(60, 65)).toBe(0);
  });

  it('extractBipolarPeaksFromBuffer respects sub-0.5s offset without snapping back to 0', () => {
    const sampleRate = 1000;
    const length = 1000;
    const samples = new Float32Array(length);
    for (let i = 250; i < length; i++) {
      samples[i] = i % 2 === 0 ? 0.8 : -0.8;
    }
    const fakeBuffer = {
      length,
      numberOfChannels: 1,
      sampleRate,
      duration: length / sampleRate,
      getChannelData: () => samples,
    } as unknown as AudioBuffer;

    const silentHead = extractBipolarPeaksFromBuffer(fakeBuffer, 16, 0, 0.2);
    expect(Math.max(...silentHead.maxs)).toBe(0);

    const afterOffset = extractBipolarPeaksFromBuffer(fakeBuffer, 16, 0.25, 0.5);
    expect(Math.max(...afterOffset.maxs)).toBeGreaterThan(0.7);
    expect(Math.min(...afterOffset.mins)).toBeLessThan(-0.7);
  });

  it('readPeaks slices sub-ranges synchronously from cached full-track peaks in O(1) RAM without re-fetching', () => {
    const url = 'https://example.test/cached-full-track.wav';
    const mins = Array.from({ length: 120 }, (_, i) => (i >= 60 ? -0.9 : -0.1));
    const maxs = Array.from({ length: 120 }, (_, i) => (i >= 60 ? 0.9 : 0.1));
    seedResolvedPeaks(url, { mins, maxs, duration: 60 });

    const firstHalf = readPeaks(url, 16, 0, 20);
    const secondHalf = readPeaks(url, 16, 35, 20);
    expect(firstHalf).not.toBeNull();
    expect(secondHalf).not.toBeNull();
    expect(Math.max(...firstHalf!.maxs)).toBeLessThan(0.2);
    expect(Math.max(...secondHalf!.maxs)).toBeGreaterThan(0.8);
  });
});

describe('DAW keyboard shortcut dispatcher (lib/daw/shortcuts.ts)', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('dispatches core Cmd/Ctrl edit, clipboard, transport, and help shortcuts', () => {
    const h = createShortcutHandlers();
    const cases: Array<[KeyboardEvent, keyof DawShortcutHandlers, unknown[]?]> = [
      [keyEvent('z', { metaKey: true }), 'onUndo'],
      [keyEvent('z', { ctrlKey: true }), 'onUndo'],
      [keyEvent('z', { metaKey: true, shiftKey: true }), 'onRedo'],
      [keyEvent('y', { ctrlKey: true }), 'onRedo'],
      [keyEvent('x', { metaKey: true }), 'onCut'],
      [keyEvent('c', { metaKey: true }), 'onCopy'],
      [keyEvent('v', { metaKey: true }), 'onPaste', [false]],
      [keyEvent('v', { metaKey: true, shiftKey: true }), 'onPaste', [true]],
      [keyEvent('d', { metaKey: true }), 'onDelete'],
      [keyEvent('Delete'), 'onDelete'],
      [keyEvent('Backspace'), 'onDelete'],
      [keyEvent('s', { metaKey: true }), 'onSave'],
      [keyEvent('a', { metaKey: true }), 'onSelectAll'],
      [keyEvent(' ', { code: 'Space' }), 'onTogglePlay'],
      [keyEvent(' ', { code: 'Space', shiftKey: true }), 'onAuditionSelection'],
      [keyEvent('?'), 'onToggleHelp'],
      [keyEvent('/', { metaKey: true, code: 'Slash' }), 'onToggleHelp'],
    ];

    for (const [ev, handlerKey, expectedArgs] of cases) {
      const handled = dispatchDawShortcut(ev, h);
      expect(handled).toBe(true);
      expect(ev.defaultPrevented).toBe(true);
      if (expectedArgs) {
        expect(h[handlerKey]).toHaveBeenCalledWith(...expectedArgs);
      } else {
        expect(h[handlerKey]).toHaveBeenCalled();
      }
    }
  });

  it('NEVER locks out shortcuts when a toolbar <button> retains focus', () => {
    const h = createShortcutHandlers();
    const btn = document.createElement('button');
    document.body.appendChild(btn);
    btn.focus();

    expect(dispatchDawShortcut(keyEvent('z', { metaKey: true, target: btn }), h)).toBe(true);
    expect(dispatchDawShortcut(keyEvent('x', { metaKey: true, target: btn }), h)).toBe(true);
    expect(dispatchDawShortcut(keyEvent('d', { metaKey: true, target: btn }), h)).toBe(true);
    expect(dispatchDawShortcut(keyEvent(' ', { code: 'Space', target: btn }), h)).toBe(true);

    expect(h.onUndo).toHaveBeenCalledTimes(1);
    expect(h.onCut).toHaveBeenCalledTimes(1);
    expect(h.onDelete).toHaveBeenCalledTimes(1);
    expect(h.onTogglePlay).toHaveBeenCalledTimes(1);
  });

  it('suppresses shortcuts inside text inputs, textareas, and open modals', () => {
    const h = createShortcutHandlers();
    const input = document.createElement('input');
    input.type = 'text';
    const textarea = document.createElement('textarea');
    document.body.append(input, textarea);

    expect(dispatchDawShortcut(keyEvent('z', { metaKey: true, target: input }), h)).toBe(false);
    expect(dispatchDawShortcut(keyEvent(' ', { code: 'Space', target: textarea }), h)).toBe(false);
    expect(h.onUndo).not.toHaveBeenCalled();
    expect(h.onTogglePlay).not.toHaveBeenCalled();

    const modal = document.createElement('div');
    modal.setAttribute('role', 'dialog');
    document.body.appendChild(modal);

    expect(dispatchDawShortcut(keyEvent('z', { metaKey: true, target: document.body }), h)).toBe(false);
    expect(dispatchDawShortcut(keyEvent('d', { metaKey: true, target: document.body }), h)).toBe(false);
    expect(h.onUndo).not.toHaveBeenCalled();
    expect(h.onDelete).not.toHaveBeenCalled();
  });

  it('matches Cmd+Z/Cmd+Shift+Z via physical KeyZ code and allows Space + Undo/Redo inside Keys/Drums modals', () => {
    const h = createShortcutHandlers();

    // Non-ASCII key with physical KeyZ code (e.g., international keyboard layout)
    expect(dispatchDawShortcut(keyEvent('Ω', { metaKey: true, code: 'KeyZ' }), h)).toBe(true);
    expect(dispatchDawShortcut(keyEvent('Ω', { metaKey: true, shiftKey: true, code: 'KeyZ' }), h)).toBe(true);
    expect(h.onUndo).toHaveBeenCalledTimes(1);
    expect(h.onRedo).toHaveBeenCalledTimes(1);

    // Keys modal open: Space + Cmd+Z + Cmd+Shift+Z still work, while unrelated shortcuts stay blocked
    const keysOverlay = document.createElement('div');
    keysOverlay.className = 'modal-overlay';
    const keysDialog = document.createElement('div');
    keysDialog.setAttribute('role', 'dialog');
    keysDialog.setAttribute('data-guide', 'keys.roll');
    keysOverlay.appendChild(keysDialog);
    document.body.appendChild(keysOverlay);

    expect(dispatchDawShortcut(keyEvent(' ', { code: 'Space', target: keysDialog }), h)).toBe(true);
    expect(dispatchDawShortcut(keyEvent('z', { metaKey: true, target: keysDialog }), h)).toBe(true);
    expect(dispatchDawShortcut(keyEvent('z', { metaKey: true, shiftKey: true, target: keysDialog }), h)).toBe(true);
    expect(dispatchDawShortcut(keyEvent('d', { metaKey: true, target: keysDialog }), h)).toBe(false);
    expect(h.onTogglePlay).toHaveBeenCalledTimes(1);
    expect(h.onUndo).toHaveBeenCalledTimes(2);
    expect(h.onRedo).toHaveBeenCalledTimes(2);
    expect(h.onDelete).not.toHaveBeenCalled();
  });

  it('NEVER hijacks S, L, R, ArrowLeft, or ArrowRight while Keys or Drums musical typing is active', () => {
    const h = createShortcutHandlers();

    // Piano musical typing active: S (D note), L (D+1), ArrowLeft/Right step cursor MUST NOT trigger DAW shortcuts
    expect(dispatchDawShortcut(keyEvent('s'), h, 'keys')).toBe(false);
    expect(dispatchDawShortcut(keyEvent('l'), h, 'keys')).toBe(false);
    expect(dispatchDawShortcut(keyEvent('ArrowLeft'), h, 'keys')).toBe(false);
    expect(dispatchDawShortcut(keyEvent('ArrowRight'), h, 'keys')).toBe(false);
    expect(h.onToggleSolo).not.toHaveBeenCalled();
    expect(h.onToggleLoop).not.toHaveBeenCalled();
    expect(h.onNudgePlayhead).not.toHaveBeenCalled();

    // Drum musical typing active: R (Hi-hat), ArrowLeft/Right MUST NOT trigger AI Edit or Playhead Nudge
    expect(dispatchDawShortcut(keyEvent('r'), h, 'drums')).toBe(false);
    expect(dispatchDawShortcut(keyEvent('ArrowLeft'), h, 'drums')).toBe(false);
    expect(dispatchDawShortcut(keyEvent('ArrowRight'), h, 'drums')).toBe(false);
    expect(h.onEditSection).not.toHaveBeenCalled();
    expect(h.onNudgePlayhead).not.toHaveBeenCalled();

    // When musical typing is inactive (null), all bare shortcuts work normally
    expect(dispatchDawShortcut(keyEvent('s'), h, null)).toBe(true);
    expect(dispatchDawShortcut(keyEvent('l'), h, null)).toBe(true);
    expect(dispatchDawShortcut(keyEvent('r'), h, null)).toBe(true);
    expect(dispatchDawShortcut(keyEvent('ArrowRight'), h, null)).toBe(true);
    expect(h.onToggleSolo).toHaveBeenCalledTimes(1);
    expect(h.onToggleLoop).toHaveBeenCalledTimes(1);
    expect(h.onEditSection).toHaveBeenCalledTimes(1);
    expect(h.onNudgePlayhead).toHaveBeenCalledTimes(1);
  });
});

describe('useDawStore clipboard, silence holes, and engine-synced undo/redo', () => {
  beforeEach(() => {
    vi.spyOn(dawEngine, 'syncTrackClips').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncAllTracks').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackMixer').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateClipTransport').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncOriginals').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'seek').mockImplementation(() => {});

    useDawStore.setState({
      tracks: [makeTrack([makeClip({ buffer: { duration: 60 } as unknown as AudioBuffer })])],
      takes: [],
      selectedTrackId: 'master',
      selection: null,
      clipboard: null,
      anchor: null,
      duration: 60,
      playhead: 0,
      past: [],
      future: [],
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('cuts a selection into a true silence hole, pastes as a layer on top without replacing master, moves separated clips, and undoes/redoes cleanly', async () => {
    const store = useDawStore.getState();

    // Cut [10, 20] -> leaves genuine silence hole on Master
    store.setSelection({ start: 10, end: 20 });
    expect(useDawStore.getState().cutSelection()).toBe(true);

    let s = useDawStore.getState();
    expect(s.tracks[0].clips).toHaveLength(2);
    expect(computeSilenceGaps(s.tracks[0].clips, 60)).toEqual([{ start: 10, end: 20 }]);
    expect(s.clipboard).not.toBeNull();
    expect(s.clipboard!.duration).toBe(10);
    expect('buffer' in s.clipboard!.clips[0]).toBe(false);
    expect(s.past).toHaveLength(1);
    expect('buffer' in s.past[0].tracks[0].clips[0]).toBe(false);
    expect(dawEngine.syncTrackClips).toHaveBeenCalled();

    // Drag separated right clip from 20s -> 25s
    const rightClipId = s.tracks[0].clips[1].id;
    useDawStore.getState().moveClip('master', rightClipId, 25);
    s = useDawStore.getState();
    expect(s.tracks[0].clips[1].startTime).toBe(25);
    expect(computeSilenceGaps(s.tracks[0].clips, 65)).toEqual([{ start: 10, end: 25 }]);
    expect(dawEngine.updateClipTransport).toHaveBeenCalledWith('master', rightClipId, 25, 20, 40);

    // Paste at 30s -> creates a native Take (task: 'sample') + mounted overlay track using identical Extracted controllers!
    const masterClipsBeforePaste = useDawStore.getState().tracks[0].clips.length;
    expect(useDawStore.getState().pasteClipboard(30)).toBe(true);
    s = useDawStore.getState();
    expect(s.tracks).toHaveLength(2);
    expect(s.tracks[0].clips).toHaveLength(masterClipsBeforePaste);
    const pastedLayer = s.tracks[1];
    expect(pastedLayer.id.startsWith('paste-')).toBe(true);
    expect(pastedLayer.activeTakeId).toBe(pastedLayer.id);
    expect(pastedLayer.type).toBe('sample');
    expect(pastedLayer.mounted).toBe(true);
    expect(pastedLayer.clips[0]).toMatchObject({ startTime: 30, offset: 10, duration: 10 });
    expect(s.takes.some((t) => t.id === pastedLayer.id && t.task === ('sample' as any))).toBe(true);

    // Move pasted take past 60s via native moveTake -> extends timeline cleanly without disposing players
    await useDawStore.getState().moveTake(pastedLayer.id, 35);
    expect(useDawStore.getState().tracks[1].clips[0].startTime).toBe(65);

    // Undo moveTake -> Undo paste -> Undo moveClip -> Undo cut
    expect(useDawStore.getState().undo()).toBe(true);
    expect(useDawStore.getState().tracks[1].clips[0].startTime).toBe(30);
    expect(useDawStore.getState().undo()).toBe(true);
    expect(useDawStore.getState().tracks).toHaveLength(1);
    expect(useDawStore.getState().takes.some((t) => t.id === pastedLayer.id)).toBe(false);
    expect(useDawStore.getState().undo()).toBe(true);
    expect(computeSilenceGaps(useDawStore.getState().tracks[0].clips, 60)).toEqual([{ start: 10, end: 20 }]);
    expect(useDawStore.getState().undo()).toBe(true);
    expect(computeSilenceGaps(useDawStore.getState().tracks[0].clips, 60)).toEqual([]);
    expect(dawEngine.syncAllTracks).toHaveBeenCalled();

    // Redo cut
    expect(useDawStore.getState().redo()).toBe(true);
    expect(computeSilenceGaps(useDawStore.getState().tracks[0].clips, 60)).toEqual([{ start: 10, end: 20 }]);

    // Delete (carveSelection) leaves hole without clobbering clipboard
    const prevClipId = useDawStore.getState().clipboard!.clips[0].id;
    useDawStore.getState().setSelection({ start: 2, end: 6 });
    expect(useDawStore.getState().carveSelection()).toBe(true);
    expect(computeSilenceGaps(useDawStore.getState().tracks[0].clips, 60)).toEqual([
      { start: 2, end: 6 },
      { start: 10, end: 20 },
    ]);
    expect(useDawStore.getState().clipboard!.clips[0].id).toBe(prevClipId);
  });

  it('resolves paste target across N, N+1, inside-selection seek, external seek (pinned against playback roll), and passive playback', () => {
    const latestPastedStart = () => {
      const tracks = useDawStore.getState().tracks;
      const pasted = tracks[tracks.length - 1];
      return pasted.clips[0].startTime;
    };

    // 1. Copy N ([10, 20]) -> immediate paste lands at N.start (10s)
    useDawStore.getState().setSelection({ start: 10, end: 20 });
    expect(useDawStore.getState().copySelection()).toBe(true);
    expect(useDawStore.getState().pasteClipboard()).toBe(true);
    expect(latestPastedStart()).toBe(10);

    // 2. Draw new selection N+1 ([32, 42]) -> paste lands at (N+1).start (32s)
    useDawStore.getState().setSelection({ start: 32, end: 42 });
    expect(useDawStore.getState().pasteClipboard()).toBe(true);
    expect(latestPastedStart()).toBe(32);

    // 3. Manual seek INSIDE active selection [32, 42] (e.g. 36s) -> still pastes at selection.start (32s)
    useDawStore.getState().setPlayhead(36, true);
    expect(useDawStore.getState().selection).toEqual({ start: 32, end: 42 });
    expect(useDawStore.getState().anchor).toBeNull();
    expect(useDawStore.getState().pasteClipboard()).toBe(true);
    expect(latestPastedStart()).toBe(32);

    // 4. Manual seek OUTSIDE active selection [32, 42] at 48.25s + passive playback rolling to 50.9s ->
    //    selection stays visible untouched, and paste lands at the EXACT clicked timestamp (48.25s)
    useDawStore.getState().setPlayhead(48.25, true);
    useDawStore.getState().setPlayhead(49.5);
    useDawStore.getState().setPlayhead(50.9);
    expect(useDawStore.getState().selection).toEqual({ start: 32, end: 42 });
    expect(useDawStore.getState().anchor).toBe(48.25);
    expect(useDawStore.getState().pasteClipboard()).toBe(true);
    expect(latestPastedStart()).toBe(48.25);

    // 5. External seek at 5s, THEN user draws a new selection N+1 ([18, 24]) -> new selection wins (18s)
    useDawStore.getState().setPlayhead(5, true);
    expect(useDawStore.getState().anchor).toBe(5);
    useDawStore.getState().setSelection({ start: 18, end: 24 });
    expect(useDawStore.getState().anchor).toBeNull();
    expect(useDawStore.getState().pasteClipboard()).toBe(true);
    expect(latestPastedStart()).toBe(18);

    // 6. Passive playback rolling past active selection [18, 28] without manual seek -> selection still wins (18s)
    useDawStore.getState().setPlayhead(45);
    expect(useDawStore.getState().anchor).toBeNull();
    expect(useDawStore.getState().pasteClipboard()).toBe(true);
    expect(latestPastedStart()).toBe(18);

    // 7. Cut N ([4, 9]) -> manual seek to 27.5s + passive playback rolling to 29.1s -> pastes at 27.5s
    useDawStore.getState().setSelection({ start: 4, end: 9 });
    expect(useDawStore.getState().cutSelection()).toBe(true);
    useDawStore.getState().setPlayhead(27.5, true);
    useDawStore.getState().setPlayhead(29.1);
    expect(useDawStore.getState().pasteClipboard()).toBe(true);
    expect(latestPastedStart()).toBe(27.5);
  });

  it('does not pollute undo/redo stacks during background syncStems or hydrateWipSnapshot', () => {
    const store = useDawStore.getState();
    store.setSelection({ start: 10, end: 20 });
    expect(useDawStore.getState().cutSelection()).toBe(true);
    expect(useDawStore.getState().undo()).toBe(true);
    expect(useDawStore.getState().future).toHaveLength(1);

    // Simulate passive history subscriber (same check as Editor's useAutosave)
    const unsub = useDawStore.subscribe((state, previous) => {
      if (
        state.tracks !== previous.tracks ||
        state.bpm !== previous.bpm ||
        state.originals !== previous.originals ||
        state.sectionEdits !== previous.sectionEdits
      ) {
        useDawStore.getState().recordPassiveHistory(previous);
      }
    });

    try {
      useDawStore.getState().syncStems([
        { id: 'stem-vocals', name: 'vocals', url: 'https://example.test/vocals.wav' },
      ]);
      useDawStore.getState().hydrateWipSnapshot({
        bpm: 124,
        trackEdits: {},
      });
      // Background sync MUST NOT wipe future or inject bogus past entries
      expect(useDawStore.getState().future).toHaveLength(1);
      expect(useDawStore.getState().past).toHaveLength(0);
    } finally {
      unsub();
    }
  });
});

describe('DAW ? modal shortcut groups, ⌘K dispatch, and modal stacking guards', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('includes ⌘K/Ctrl+K, Backspace, Shift+Enter, ⌘Enter, and INSTRUMENTS typing with <= 8 items per tab', () => {
    const groups = getDawShortcutGroups();
    expect(groups.length).toBe(4);
    for (const group of groups) {
      expect(group.items.length).toBeLessThanOrEqual(8);
    }

    const allItems = groups.flatMap((g) => g.items);
    expect(allItems.some((item) => item.keys.endsWith('K') && item.label.toLowerCase().includes('command palette'))).toBe(true);
    expect(allItems.some((item) => item.keys.includes('Backspace'))).toBe(true);
    expect(allItems.some((item) => item.keys === 'Shift+Enter')).toBe(true);
    expect(allItems.some((item) => item.keys.endsWith('Enter') && item.label.toLowerCase().includes('snapshot'))).toBe(true);

    const instruments = groups.find((g) => g.title === 'INSTRUMENTS');
    expect(instruments).toBeDefined();
    expect(instruments!.items.some((item) => item.keys.includes('1–4') && item.keys.includes('Z–V'))).toBe(true);
    expect(instruments!.items.some((item) => item.keys.includes("A–'"))).toBe(true);
  });

  it('dispatches Cmd/Ctrl+K cleanly, allows closing Palette from its search input, and blocks stacking over other modals', () => {
    const h = createShortcutHandlers();

    // 1. Open Palette with Cmd+K and Ctrl+K (and physical KeyK)
    expect(dispatchDawShortcut(keyEvent('k', { metaKey: true, code: 'KeyK' }), h)).toBe(true);
    expect(dispatchDawShortcut(keyEvent('k', { ctrlKey: true, code: 'KeyK' }), h)).toBe(true);
    expect(h.onTogglePalette).toHaveBeenCalledTimes(2);

    // 2. Blocked inside [data-guide-navigation]
    const guideNav = document.createElement('div');
    guideNav.setAttribute('data-guide-navigation', 'true');
    const guideBtn = document.createElement('button');
    guideNav.appendChild(guideBtn);
    document.body.appendChild(guideNav);
    expect(dispatchDawShortcut(keyEvent('k', { metaKey: true, code: 'KeyK', target: guideBtn }), h)).toBe(false);
    expect(h.onTogglePalette).toHaveBeenCalledTimes(2);
    guideNav.remove();

    // 3. Allowed to close Palette even when focus is inside Palette's search <input>
    const paletteCard = document.createElement('div');
    paletteCard.className = 'c1-palette-card';
    paletteCard.setAttribute('role', 'dialog');
    paletteCard.setAttribute('aria-label', 'Command Palette');
    const paletteInput = document.createElement('input');
    paletteInput.type = 'text';
    paletteCard.appendChild(paletteInput);
    document.body.appendChild(paletteCard);
    expect(dispatchDawShortcut(keyEvent('k', { metaKey: true, code: 'KeyK', target: paletteInput }), h)).toBe(true);
    expect(h.onTogglePalette).toHaveBeenCalledTimes(3);
    paletteCard.remove();

    // 4. Blocked over Commit / Export / Shortcuts modals (no modal stacking!)
    const otherModal = document.createElement('div');
    otherModal.className = 'modal-overlay';
    const otherDialog = document.createElement('div');
    otherDialog.setAttribute('role', 'dialog');
    otherModal.appendChild(otherDialog);
    document.body.appendChild(otherModal);
    expect(dispatchDawShortcut(keyEvent('k', { metaKey: true, code: 'KeyK', target: otherDialog }), h)).toBe(false);
    expect(h.onTogglePalette).toHaveBeenCalledTimes(3);
  });

  it('prevents ? and Cmd+/ from stacking over open modals while allowing them to close the Shortcuts modal itself', () => {
    const h = createShortcutHandlers();

    // Other modal open -> ? and Cmd+/ MUST NOT stack Shortcuts on top
    const commitOverlay = document.createElement('div');
    commitOverlay.className = 'modal-overlay';
    const commitDialog = document.createElement('div');
    commitDialog.setAttribute('role', 'dialog');
    commitOverlay.appendChild(commitDialog);
    document.body.appendChild(commitOverlay);

    expect(dispatchDawShortcut(keyEvent('?', { target: commitDialog }), h)).toBe(false);
    expect(dispatchDawShortcut(keyEvent('/', { metaKey: true, code: 'Slash', target: commitDialog }), h)).toBe(false);
    expect(h.onToggleHelp).not.toHaveBeenCalled();
    commitOverlay.remove();

    // Shortcuts modal open -> ? and Cmd+/ close it cleanly
    const shortcutsOverlay = document.createElement('div');
    shortcutsOverlay.className = 'modal-overlay';
    const shortcutsDialog = document.createElement('div');
    shortcutsDialog.setAttribute('role', 'dialog');
    const sheet = document.createElement('div');
    sheet.className = 'editor-shortcuts-sheet';
    shortcutsDialog.appendChild(sheet);
    shortcutsOverlay.appendChild(shortcutsDialog);
    document.body.appendChild(shortcutsOverlay);

    expect(dispatchDawShortcut(keyEvent('?', { target: sheet }), h)).toBe(true);
    expect(dispatchDawShortcut(keyEvent('/', { metaKey: true, code: 'Slash', target: sheet }), h)).toBe(true);
    expect(h.onToggleHelp).toHaveBeenCalledTimes(2);
  });

  it('whitelists Sampler modal for Space playback via InstrumentModalTabs marker', () => {
    const h = createShortcutHandlers();
    const samplerOverlay = document.createElement('div');
    samplerOverlay.className = 'modal-overlay';
    const samplerDialog = document.createElement('div');
    samplerDialog.setAttribute('role', 'dialog');
    const tabs = document.createElement('div');
    tabs.setAttribute('data-instrument-modal', 'sampler');
    samplerDialog.appendChild(tabs);
    samplerOverlay.appendChild(samplerDialog);
    document.body.appendChild(samplerOverlay);

    expect(dispatchDawShortcut(keyEvent(' ', { code: 'Space', target: samplerDialog }), h)).toBe(true);
    expect(h.onTogglePlay).toHaveBeenCalledTimes(1);
    // Unrelated modal-blocked shortcut still blocked
    expect(dispatchDawShortcut(keyEvent('d', { metaKey: true, target: samplerDialog }), h)).toBe(false);
    expect(h.onDelete).not.toHaveBeenCalled();
  });
});
