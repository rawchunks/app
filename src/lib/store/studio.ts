import type { Track, VoiceDelivery } from '../schema';

export interface VoicePreset {
  id: string;
  delivery?: VoiceDelivery;
  resemblance?: number;
  pitch?: 'auto' | number;
  harmony?: boolean;
}

export interface StudioSlice {
  tracks: Track[];
  isGenerating: boolean;
  pendingVoiceId: string | null;
  pendingVoicePreset: VoicePreset | null;
}

export interface StudioActions {
  setGenerating: (isGenerating: boolean) => void;
  addTracks: (tracks: Track[]) => void;
  updateTrack: (id: string, updates: Partial<Track>) => void;
  setPendingVoiceId: (id: string | null, preset?: Omit<VoicePreset, 'id'> | null) => void;
}

export const initialStudioState: StudioSlice = {
  tracks: [],
  isGenerating: false,
  pendingVoiceId: null,
  pendingVoicePreset: null,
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
    setPendingVoiceId(id: string | null, preset?: Omit<VoicePreset, 'id'> | null) {
      set({
        pendingVoiceId: id,
        pendingVoicePreset: id && preset ? { id, ...preset } : null,
      });
    },
  };
}
