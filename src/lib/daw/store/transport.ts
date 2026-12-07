import type { StateCreator } from 'zustand';
import type { DAWState } from '../types';

export type TransportSlice = Pick<
  DAWState,
  | 'isPlaying'
  | 'playhead'
  | 'duration'
  | 'bpm'
  | 'bpmSource'
  | 'timeSignature'
  | 'loop'
  | 'loopStart'
  | 'loopEnd'
  | 'snapToGrid'
  | 'gridSnap'
  | 'selection'
  | 'anchor'
  | 'auditionId'
  | 'setPlaying'
  | 'setPlayhead'
  | 'setDuration'
  | 'setBpm'
  | 'setLoop'
  | 'setLoopRange'
  | 'setSnapToGrid'
  | 'setGridSnap'
  | 'setSelection'
>;

export const createTransportSlice: StateCreator<DAWState, [], [], TransportSlice> = (set, get) => ({
  isPlaying: false,
  playhead: 0,
  duration: 60,
  bpm: 128,
  bpmSource: 'unknown',
  timeSignature: [4, 4],
  loop: false,
  loopStart: 0,
  loopEnd: 30,
  snapToGrid: true,
  gridSnap: '1/16',
  selection: null,
  anchor: null,
  auditionId: null,

  setPlaying: (isPlaying) => set({ isPlaying }),
  setPlayhead: (playhead, manual = false) => {
    if (!manual) {
      set({ playhead });
      return;
    }
    const sel = get().selection;
    const insideSelection = Boolean(
      sel &&
        sel.end > sel.start + 0.01 &&
        playhead >= sel.start - 0.05 &&
        playhead <= sel.end + 0.05,
    );
    set({ playhead, anchor: insideSelection ? null : playhead });
  },
  setDuration: (duration) => set({ duration }),
  setBpm: (bpm, source = 'user') => set({ bpm, bpmSource: source }),
  setLoop: (loop) => set({ loop }),
  setLoopRange: (loopStart, loopEnd) => set({ loopStart, loopEnd }),
  setSnapToGrid: (snapToGrid) => set({ snapToGrid }),
  setGridSnap: (gridSnap) => set({ gridSnap }),
  setSelection: (selection) =>
    set({
      selection,
      ...(selection !== null ? { anchor: null } : {}),
    }),
});
