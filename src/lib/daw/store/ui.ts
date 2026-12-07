import type { StateCreator } from 'zustand';
import { dawEngine } from '../engine';
import { setMusicalTypingTargetGlobal } from '../keymap';
import { createDefaultMasterEq, type DAWState } from '../types';

export type UiSlice = Pick<
  DAWState,
  | 'activeView'
  | 'sculptMode'
  | 'pendingModalTrackId'
  | 'pendingModalTool'
  | 'vocalLanguage'
  | 'hasExistingLyrics'
  | 'isTranscribingLyrics'
  | 'isAligningLyrics'
  | 'activeWorkbenchTab'
  | 'activeRightTab'
  | 'masterEq'
  | 'matchTargetLufs'
  | 'abCompareOriginal'
  | 'songScore'
  | 'musicalTypingTarget'
  | 'automationVisible'
  | 'spectralMode'
  | 'setActiveView'
  | 'setSculptMode'
  | 'openSynthModal'
  | 'clearPendingModalTrackId'
  | 'clearPendingModalTool'
  | 'setLyrics'
  | 'setVocalLanguage'
  | 'setLyricsAlignment'
  | 'setLyricsStatus'
  | 'setActiveWorkbenchTab'
  | 'setActiveRightTab'
  | 'updateMasterEq'
  | 'updateMasterEqBand'
  | 'resetMasterEq'
  | 'setMatchTargetLufs'
  | 'setAbCompareOriginal'
  | 'toggleAbCompare'
  | 'setSongScore'
  | 'setMusicalTypingTarget'
  | 'setAutomationVisible'
  | 'setSpectralMode'
>;

export const createUiSlice: StateCreator<DAWState, [], [], UiSlice> = (set, get) => ({
  activeView: 'timeline',
  sculptMode: 'granular',
  pendingModalTrackId: null,
  pendingModalTool: null,
  vocalLanguage: 'en',
  hasExistingLyrics: false,
  isTranscribingLyrics: false,
  isAligningLyrics: false,
  activeWorkbenchTab: 'master',
  activeRightTab: 'create',
  masterEq: createDefaultMasterEq(),
  matchTargetLufs: -14,
  abCompareOriginal: false,
  songScore: null,
  musicalTypingTarget: null,
  automationVisible: false,
  spectralMode: 'wave',

  setActiveView: (activeView) => set({ activeView }),
  setSculptMode: (sculptMode) => set({ sculptMode }),
  openSynthModal: (type) => set({ pendingModalTool: type, activeView: type }),
  clearPendingModalTrackId: () => set({ pendingModalTrackId: null }),
  clearPendingModalTool: () => set({ pendingModalTool: null }),
  setLyrics: (lyrics) => set({ lyrics }),
  setVocalLanguage: (vocalLanguage) => set({ vocalLanguage }),
  setLyricsAlignment: (lyricsAlignment) => set({ lyricsAlignment }),
  setLyricsStatus: (partial) => set(partial),
  setActiveWorkbenchTab: (activeWorkbenchTab) => set({ activeWorkbenchTab }),
  setActiveRightTab: (activeRightTab) => set({ activeRightTab }),

  updateMasterEq: (partial) => {
    const next = {
      ...get().masterEq,
      ...partial,
      ...(partial.bands ? { bands: partial.bands.map((b) => ({ ...b })) } : {}),
    };
    set({ masterEq: next });
    dawEngine.setMasterEq(next);
  },

  updateMasterEqBand: (bandId, partial) => {
    const cur = get().masterEq;
    const next = {
      ...cur,
      bands: cur.bands.map((b) => (b.id === bandId ? { ...b, ...partial } : b)),
    };
    set({ masterEq: next });
    dawEngine.setMasterEq(next);
  },

  resetMasterEq: () => {
    const fresh = createDefaultMasterEq();
    set({ masterEq: fresh });
    dawEngine.setMasterEq(fresh);
  },

  setMatchTargetLufs: (matchTargetLufs) => set({ matchTargetLufs }),

  setAbCompareOriginal: (abCompareOriginal) => {
    set({ abCompareOriginal });
    const curEq = get().masterEq;
    dawEngine.setMasterEq({ ...curEq, bypassed: abCompareOriginal ? true : curEq.bypassed });
  },

  toggleAbCompare: () => {
    get().setAbCompareOriginal(!get().abCompareOriginal);
  },

  setSongScore: (songScore) => set({ songScore }),

  setMusicalTypingTarget: (musicalTypingTarget) => {
    setMusicalTypingTargetGlobal(musicalTypingTarget);
    set({ musicalTypingTarget });
  },

  setAutomationVisible: (automationVisible) => set({ automationVisible }),
  setSpectralMode: (spectralMode) => set({ spectralMode }),
});
