import type { StateCreator } from 'zustand';
import type { DAWState } from '../types';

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
  | 'setActiveView'
  | 'setSculptMode'
  | 'openSynthModal'
  | 'clearPendingModalTrackId'
  | 'clearPendingModalTool'
  | 'setLyrics'
  | 'setVocalLanguage'
  | 'setLyricsAlignment'
  | 'setLyricsStatus'
>;

export const createUiSlice: StateCreator<DAWState, [], [], UiSlice> = (set) => ({
  activeView: 'timeline',
  sculptMode: 'granular',
  pendingModalTrackId: null,
  pendingModalTool: null,
  vocalLanguage: 'en',
  hasExistingLyrics: false,
  isTranscribingLyrics: false,
  isAligningLyrics: false,

  setActiveView: (activeView) => set({ activeView }),
  setSculptMode: (sculptMode) => set({ sculptMode }),
  openSynthModal: (type) => set({ pendingModalTool: type, activeView: type }),
  clearPendingModalTrackId: () => set({ pendingModalTrackId: null }),
  clearPendingModalTool: () => set({ pendingModalTool: null }),
  setLyrics: (lyrics) => set({ lyrics }),
  setVocalLanguage: (vocalLanguage) => set({ vocalLanguage }),
  setLyricsAlignment: (lyricsAlignment) => set({ lyricsAlignment }),
  setLyricsStatus: (partial) => set(partial),
});
