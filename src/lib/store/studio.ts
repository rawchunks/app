import type { Track } from '../schema';

export interface StudioSlice {
  tracks: Track[];
  isGenerating: boolean;
}

export interface StudioActions {
  setGenerating: (isGenerating: boolean) => void;
  addTracks: (tracks: Track[]) => void;
  updateTrack: (id: string, updates: Partial<Track>) => void;
}

export const initialStudioState: StudioSlice = {
  tracks: [],
  isGenerating: false,
};

export function createStudioActions(
  set: (partial: Partial<StudioSlice> | ((state: StudioSlice) => Partial<StudioSlice>)) => void,
): StudioActions {
  return {
    setGenerating(isGenerating: boolean) {
      set({ isGenerating });
    },
    addTracks(tracks: Track[]) {
      set((state) => ({
        tracks: [...tracks, ...state.tracks],
      }));
    },
    updateTrack(id: string, updates: Partial<Track>) {
      set((state) => ({
        tracks: state.tracks.map((t) => (t.id === id ? { ...t, ...updates } : t)),
      }));
    },
  };
}
