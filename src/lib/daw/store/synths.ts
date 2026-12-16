import type { StateCreator } from 'zustand';
import { dawEngine } from '../engine';
import { DRUM_STEPS } from '../notes';
import {
  isDrumStem,
  type DAWState,
  type DAWTrack,
  type SequencerVoice,
  type SynthTrackVersion,
} from '../types';

function makeDrumVoice(
  name: string,
  voiceId: number,
  defaultVelocity: number,
  chokeGroup = 0,
): SequencerVoice {
  return {
    name,
    voiceId,
    chokeGroup,
    steps: new Array(DRUM_STEPS).fill(false),
    velocity: new Array(DRUM_STEPS).fill(defaultVelocity),
    muted: false,
  };
}

export const DEFAULT_SEQUENCER_VOICES: SequencerVoice[] = [
  makeDrumVoice('KICK', 0, 0.92, 0),
  makeDrumVoice('SNARE', 1, 0.85, 0),
  makeDrumVoice('CLOSED HH', 2, 0.72, 1),
  makeDrumVoice('OPEN HH', 3, 0.74, 1),
  makeDrumVoice('CLAP', 4, 0.84, 0),
  makeDrumVoice('RIM', 5, 0.78, 0),
  makeDrumVoice('LOW TOM', 6, 0.82, 0),
  makeDrumVoice('MID TOM', 7, 0.8, 0),
  makeDrumVoice('HIGH TOM', 8, 0.78, 0),
  makeDrumVoice('RIDE', 9, 0.7, 0),
  makeDrumVoice('CRASH', 10, 0.76, 0),
  makeDrumVoice('COWBELL', 11, 0.74, 0),
  makeDrumVoice('CLAVE', 12, 0.72, 0),
  makeDrumVoice('SHAKER', 13, 0.68, 0),
  makeDrumVoice('PERC', 14, 0.75, 0),
  makeDrumVoice('SUB 808', 15, 0.9, 0),
];

export function syncActiveSynthVersion(track: DAWTrack): DAWTrack {
  if (!track.versions || track.versions.length === 0) return track;
  const activeId = track.activeVersionId || track.versions[track.versions.length - 1].id;
  const activeVoices = track.drumPattern ?? track.sequencerVoices;
  const activeNotes = track.midiNotes ?? track.pianoRollNotes;
  const activeCode = track.patternCode ?? track.strudelCode;
  return {
    ...track,
    activeVersionId: activeId,
    versions: track.versions.map((v) =>
      v.id === activeId
        ? {
            ...v,
            sequencerVoices: activeVoices ? structuredClone(activeVoices) : v.sequencerVoices,
            pianoRollNotes: activeNotes ? structuredClone(activeNotes) : v.pianoRollNotes,
            strudelCode: activeCode ?? v.strudelCode,
          }
        : v,
    ),
  };
}

export type SynthsSlice = Pick<
  DAWState,
  | 'sequencerSteps'
  | 'setSequencerStep'
  | 'addSynthVersion'
  | 'selectSynthVersion'
  | 'deleteSynthVersion'
  | 'toggleSequencerStep'
  | 'setSequencerVoiceVolume'
  | 'clearSequencerSteps'
  | 'randomizeSequencerSteps'
  | 'addPianoRollNote'
  | 'removePianoRollNote'
  | 'clearPianoRollNotes'
  | 'quantizePianoRoll'
  | 'updateStrudelCode'
>;

export const createSynthsSlice: StateCreator<DAWState, [], [], SynthsSlice> = (set, get) => ({
  sequencerSteps: {},

  setSequencerStep: (trackId, step) =>
    set((state) => ({
      sequencerSteps: { ...state.sequencerSteps, [trackId]: step },
    })),

  addSynthVersion: (trackId) => {
    const track = get().tracks.find((t) => t.id === trackId);
    const drumStem = isDrumStem(track);
    if (
      !track ||
      (track.type !== 'pianoroll' && track.type !== 'sequencer' && track.type !== 'strudel' && !drumStem)
    ) {
      return null;
    }
    const effectiveSynthType = drumStem ? 'sequencer' : track.type;
    const syncedTrack = syncActiveSynthVersion(track);
    const initVoices = track.drumPattern ?? track.sequencerVoices;
    const initNotes = track.midiNotes ?? track.pianoRollNotes;
    const initCode = track.patternCode ?? track.strudelCode;
    const existingVersions =
      syncedTrack.versions && syncedTrack.versions.length > 0
        ? syncedTrack.versions
        : drumStem
          ? []
          : [
              {
                id: `ver-${effectiveSynthType}-1`,
                versionNumber: 1,
                number: 1,
                createdAt: new Date().toISOString(),
                sequencerVoices: initVoices ? structuredClone(initVoices) : undefined,
                pianoRollNotes: initNotes ? structuredClone(initNotes) : undefined,
                strudelCode: initCode,
              },
            ];

    const nextVerNum = Math.max(0, ...existingVersions.map((v) => v.versionNumber)) + 1;
    const newVersion: SynthTrackVersion = {
      id: `ver-${effectiveSynthType}-${nextVerNum}-${Date.now().toString(36)}`,
      versionNumber: nextVerNum,
      number: nextVerNum,
      createdAt: new Date().toISOString(),
      sequencerVoices: effectiveSynthType === 'sequencer' ? structuredClone(DEFAULT_SEQUENCER_VOICES) : undefined,
      pianoRollNotes: effectiveSynthType === 'pianoroll' ? [] : undefined,
      strudelCode: effectiveSynthType === 'strudel' ? '' : undefined,
    };

    const nextMounted = true;
    const nextMuted = false;
    const nextMixer = {
      volume: track.mixer?.volume ?? track.volume ?? 1.0,
      pan: track.mixer?.pan ?? track.pan ?? 0,
      muted: nextMuted,
      solo: track.mixer?.solo ?? track.solo ?? false,
    };

    if (effectiveSynthType === 'sequencer') {
      dawEngine.clearTrackSources(trackId);
    }

    set((state) => ({
      selectedTrackId: trackId,
      tracks: state.tracks.map((t) => {
        if (t.id !== trackId) return t;
        const nextVoices = newVersion.sequencerVoices
          ? structuredClone(newVersion.sequencerVoices)
          : (t.drumPattern ?? t.sequencerVoices);
        const nextNotes = newVersion.pianoRollNotes
          ? structuredClone(newVersion.pianoRollNotes)
          : (t.midiNotes ?? t.pianoRollNotes);
        const nextCode = newVersion.strudelCode ?? t.patternCode ?? t.strudelCode;
        return {
          ...syncedTrack,
          mounted: nextMounted,
          isWip: true,
          muted: nextMuted,
          mixer: nextMixer,
          versions: [...existingVersions, newVersion],
          activeVersionId: newVersion.id,
          activeVersionTakeId: drumStem ? newVersion.id : syncedTrack.activeVersionTakeId,
          sequencerVoices: nextVoices,
          ...(newVersion.sequencerVoices !== undefined || t.drumPattern !== undefined || t.instrumentKind === 'drums'
            ? { drumPattern: nextVoices ? structuredClone(nextVoices) : undefined }
            : {}),
          pianoRollNotes: nextNotes,
          ...(newVersion.pianoRollNotes !== undefined || t.midiNotes !== undefined || t.instrumentKind === 'keys'
            ? { midiNotes: nextNotes ? structuredClone(nextNotes) : undefined }
            : {}),
          strudelCode: nextCode,
          ...(newVersion.strudelCode !== undefined || t.patternCode !== undefined || t.instrumentKind === 'pattern'
            ? { patternCode: nextCode }
            : {}),
        };
      }),
    }));

    const updated = get().tracks.find((t) => t.id === trackId);
    if (updated) {
      dawEngine.scheduleTrack(updated);
      dawEngine.updateTrackMixer(trackId, nextMixer);
    }

    return newVersion;
  },

  selectSynthVersion: (trackId, versionId) => {
    const track = get().tracks.find((t) => t.id === trackId);
    if (!track || !track.versions) return;
    const drumStem = isDrumStem(track);
    const syncedTrack = syncActiveSynthVersion(track);
    const targetVer = syncedTrack.versions?.find((v) => v.id === versionId);
    if (!targetVer) return;

    const nextMounted = true;
    const nextMuted = false;
    const nextMixer = {
      volume: track.mixer?.volume ?? track.volume ?? 1.0,
      pan: track.mixer?.pan ?? track.pan ?? 0,
      muted: nextMuted,
      solo: track.mixer?.solo ?? track.solo ?? false,
    };

    if (track.type === 'sequencer' || drumStem) {
      dawEngine.clearTrackSources(trackId);
    }

    set((state) => ({
      selectedTrackId: trackId,
      tracks: state.tracks.map((t) => {
        if (t.id !== trackId) return t;
        const nextVoices = targetVer.sequencerVoices
          ? structuredClone(targetVer.sequencerVoices)
          : (t.drumPattern ?? t.sequencerVoices);
        const nextNotes = targetVer.pianoRollNotes
          ? structuredClone(targetVer.pianoRollNotes)
          : (t.midiNotes ?? t.pianoRollNotes);
        const nextCode = targetVer.strudelCode ?? t.patternCode ?? t.strudelCode;
        return {
          ...syncedTrack,
          mounted: nextMounted,
          muted: nextMuted,
          mixer: nextMixer,
          activeVersionId: targetVer.id,
          activeVersionTakeId: drumStem ? targetVer.id : syncedTrack.activeVersionTakeId,
          sequencerVoices: nextVoices,
          ...(targetVer.sequencerVoices !== undefined || t.drumPattern !== undefined || t.instrumentKind === 'drums'
            ? { drumPattern: nextVoices ? structuredClone(nextVoices) : undefined }
            : {}),
          pianoRollNotes: nextNotes,
          ...(targetVer.pianoRollNotes !== undefined || t.midiNotes !== undefined || t.instrumentKind === 'keys'
            ? { midiNotes: nextNotes ? structuredClone(nextNotes) : undefined }
            : {}),
          strudelCode: nextCode,
          ...(targetVer.strudelCode !== undefined || t.patternCode !== undefined || t.instrumentKind === 'pattern'
            ? { patternCode: nextCode }
            : {}),
        };
      }),
    }));

    const updated = get().tracks.find((t) => t.id === trackId);
    if (updated) {
      dawEngine.scheduleTrack(updated);
      if (updated.fx) dawEngine.updateTrackFx(trackId, updated.fx);
      dawEngine.updateTrackMixer(trackId, nextMixer);
    }
  },

  deleteSynthVersion: (trackId, versionId) => {
    const track = get().tracks.find((t) => t.id === trackId);
    if (!track || !track.versions) return;
    const drumStem = isDrumStem(track);
    const remaining = track.versions.filter((v) => v.id !== versionId);
    if (remaining.length === 0) {
      if (track.hasOriginalStem || drumStem) {
        set((state) => ({
          tracks: state.tracks.map((t) =>
            t.id === trackId
              ? {
                  ...t,
                  versions: [],
                  activeVersionId: undefined,
                  sequencerVoices: undefined,
                  drumPattern: undefined,
                }
              : t,
          ),
        }));
        void get().selectLaneVersion(trackId, 'ORG');
        return;
      }
      get().removeTrack(trackId);
      return;
    }
    const nextActive = remaining.find((v) => v.id === track.activeVersionId) || remaining[remaining.length - 1];
    set((state) => ({
      tracks: state.tracks.map((t) => {
        if (t.id !== trackId) return t;
        const nextVoices = nextActive.sequencerVoices
          ? structuredClone(nextActive.sequencerVoices)
          : (t.drumPattern ?? t.sequencerVoices);
        const nextNotes = nextActive.pianoRollNotes
          ? structuredClone(nextActive.pianoRollNotes)
          : (t.midiNotes ?? t.pianoRollNotes);
        const nextCode = nextActive.strudelCode ?? t.patternCode ?? t.strudelCode;
        return {
          ...t,
          versions: remaining,
          activeVersionId: nextActive.id,
          activeVersionTakeId: drumStem ? nextActive.id : t.activeVersionTakeId,
          sequencerVoices: nextVoices,
          ...(nextActive.sequencerVoices !== undefined || t.drumPattern !== undefined || t.instrumentKind === 'drums'
            ? { drumPattern: nextVoices ? structuredClone(nextVoices) : undefined }
            : {}),
          pianoRollNotes: nextNotes,
          ...(nextActive.pianoRollNotes !== undefined || t.midiNotes !== undefined || t.instrumentKind === 'keys'
            ? { midiNotes: nextNotes ? structuredClone(nextNotes) : undefined }
            : {}),
          strudelCode: nextCode,
          ...(nextActive.strudelCode !== undefined || t.patternCode !== undefined || t.instrumentKind === 'pattern'
            ? { patternCode: nextCode }
            : {}),
        };
      }),
    }));
    const updated = get().tracks.find((t) => t.id === trackId);
    if (updated && updated.mounted !== false) {
      dawEngine.scheduleTrack(updated);
    }
  },

  toggleSequencerStep: (trackId, voiceIdx, stepIdx) => {
    set((state) => ({
      tracks: state.tracks.map((t) => {
        const srcVoices = t.drumPattern ?? t.sequencerVoices;
        if (
          t.id !== trackId ||
          !srcVoices ||
          voiceIdx < 0 ||
          voiceIdx >= srcVoices.length ||
          stepIdx < 0 ||
          stepIdx >= (srcVoices[voiceIdx]?.steps?.length ?? 0)
        ) {
          return t;
        }
        const newVoices = [...srcVoices];
        const v = { ...newVoices[voiceIdx] };
        const newSteps = [...v.steps];
        newSteps[stepIdx] = !newSteps[stepIdx];
        v.steps = newSteps;
        newVoices[voiceIdx] = v;
        return syncActiveSynthVersion({
          ...t,
          isWip: true,
          mounted: true,
          muted: false,
          mixer: t.mixer ? { ...t.mixer, muted: false } : undefined,
          sequencerVoices: newVoices,
          ...(t.drumPattern !== undefined || t.instrumentKind === 'drums' ? { drumPattern: newVoices } : {}),
        });
      }),
    }));
    const updated = get().tracks.find((t) => t.id === trackId);
    if (updated?.drumPattern || updated?.sequencerVoices) {
      dawEngine.scheduleTrack(updated);
      dawEngine.updateTrackMixer(trackId, updated.mixer as any);
    }
  },

  setSequencerVoiceVolume: (trackId, voiceIdx, stepIdx, velocity) => {
    set((state) => ({
      tracks: state.tracks.map((t) => {
        const srcVoices = t.drumPattern ?? t.sequencerVoices;
        if (
          t.id !== trackId ||
          !srcVoices ||
          voiceIdx < 0 ||
          voiceIdx >= srcVoices.length ||
          stepIdx < 0 ||
          stepIdx >= (srcVoices[voiceIdx]?.velocity?.length ?? 0)
        ) {
          return t;
        }
        const newVoices = [...srcVoices];
        const v = { ...newVoices[voiceIdx] };
        const newVel = [...v.velocity];
        newVel[stepIdx] = velocity;
        v.velocity = newVel;
        newVoices[voiceIdx] = v;
        return syncActiveSynthVersion({
          ...t,
          isWip: true,
          sequencerVoices: newVoices,
          ...(t.drumPattern !== undefined || t.instrumentKind === 'drums' ? { drumPattern: newVoices } : {}),
        });
      }),
    }));
    const updated = get().tracks.find((t) => t.id === trackId);
    if ((updated?.drumPattern || updated?.sequencerVoices) && updated.mounted !== false) {
      dawEngine.scheduleTrack(updated);
    }
  },

  clearSequencerSteps: (trackId) => {
    set((state) => ({
      tracks: state.tracks.map((t) => {
        const srcVoices = t.drumPattern ?? t.sequencerVoices;
        if (t.id !== trackId || !srcVoices) return t;
        const newVoices = srcVoices.map((v) => ({
          ...v,
          steps: new Array(v.steps.length).fill(false),
        }));
        return syncActiveSynthVersion({
          ...t,
          isWip: true,
          sequencerVoices: newVoices,
          ...(t.drumPattern !== undefined || t.instrumentKind === 'drums' ? { drumPattern: newVoices } : {}),
        });
      }),
    }));
    const updated = get().tracks.find((t) => t.id === trackId);
    if (updated?.drumPattern || updated?.sequencerVoices) {
      dawEngine.scheduleTrack(updated);
    }
  },

  randomizeSequencerSteps: (trackId, density = 0.3) => {
    set((state) => ({
      tracks: state.tracks.map((t) => {
        const srcVoices = t.drumPattern ?? t.sequencerVoices;
        if (t.id !== trackId || !srcVoices) return t;
        const newVoices = srcVoices.map((v) => ({
          ...v,
          steps: v.steps.map(() => Math.random() < density),
        }));
        return syncActiveSynthVersion({
          ...t,
          isWip: true,
          mounted: true,
          muted: false,
          mixer: t.mixer ? { ...t.mixer, muted: false } : undefined,
          sequencerVoices: newVoices,
          ...(t.drumPattern !== undefined || t.instrumentKind === 'drums' ? { drumPattern: newVoices } : {}),
        });
      }),
    }));
    const updated = get().tracks.find((t) => t.id === trackId);
    if (updated?.drumPattern || updated?.sequencerVoices) {
      dawEngine.scheduleTrack(updated);
      dawEngine.updateTrackMixer(trackId, updated.mixer as any);
    }
  },

  addPianoRollNote: (trackId, note) => {
    const id = `note-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    set((state) => ({
      tracks: state.tracks.map((t) => {
        if (t.id !== trackId) return t;
        const notes = t.pianoRollNotes || t.midiNotes || [];
        const nextNotes = [...notes, { ...note, id }];
        return syncActiveSynthVersion({
          ...t,
          isWip: true,
          mounted: true,
          muted: false,
          mixer: t.mixer ? { ...t.mixer, muted: false } : undefined,
          pianoRollNotes: nextNotes,
          ...(t.midiNotes !== undefined || t.instrumentKind === 'keys' ? { midiNotes: nextNotes } : {}),
        });
      }),
    }));
    const updated = get().tracks.find((t) => t.id === trackId);
    if (updated?.pianoRollNotes) {
      dawEngine.scheduleTrack(updated);
      dawEngine.updateTrackMixer(trackId, updated.mixer as any);
    }
  },

  removePianoRollNote: (trackId, noteId) => {
    set((state) => ({
      tracks: state.tracks.map((t) => {
        if (t.id !== trackId || (!t.pianoRollNotes && !t.midiNotes)) return t;
        const nextNotes = (t.pianoRollNotes ?? t.midiNotes ?? []).filter((n) => n.id !== noteId);
        return syncActiveSynthVersion({
          ...t,
          isWip: true,
          pianoRollNotes: nextNotes,
          ...(t.midiNotes !== undefined || t.instrumentKind === 'keys' ? { midiNotes: nextNotes } : {}),
        });
      }),
    }));
    const updated = get().tracks.find((t) => t.id === trackId);
    if (updated?.pianoRollNotes && updated.mounted !== false) {
      dawEngine.scheduleTrack(updated);
    }
  },

  clearPianoRollNotes: (trackId) => {
    set((state) => ({
      tracks: state.tracks.map((t) => {
        if (t.id !== trackId) return t;
        return syncActiveSynthVersion({
          ...t,
          isWip: true,
          pianoRollNotes: [],
          ...(t.midiNotes !== undefined || t.instrumentKind === 'keys' ? { midiNotes: [] } : {}),
        });
      }),
    }));
    const updated = get().tracks.find((t) => t.id === trackId);
    if (updated?.pianoRollNotes) {
      dawEngine.scheduleTrack(updated);
    }
  },

  quantizePianoRoll: (trackId, gridDivision) => {
    set((state) => ({
      tracks: state.tracks.map((t) => {
        const src = t.pianoRollNotes ?? t.midiNotes;
        if (t.id !== trackId || !src) return t;
        const nextNotes = src.map((n) => ({
          ...n,
          startTime: Math.round(n.startTime / gridDivision) * gridDivision,
          duration: Math.max(gridDivision, Math.round(n.duration / gridDivision) * gridDivision),
        }));
        return syncActiveSynthVersion({
          ...t,
          isWip: true,
          pianoRollNotes: nextNotes,
          ...(t.midiNotes !== undefined || t.instrumentKind === 'keys' ? { midiNotes: nextNotes } : {}),
        });
      }),
    }));
    const updated = get().tracks.find((t) => t.id === trackId);
    if (updated?.pianoRollNotes && updated.mounted !== false) {
      dawEngine.scheduleTrack(updated);
    }
  },

  updateStrudelCode: (trackId, strudelCode) => {
    const prevTrack = get().tracks.find((t) => t.id === trackId);
    const wasMutedOrUnmounted = Boolean(
      prevTrack && (prevTrack.muted || prevTrack.mixer?.muted || prevTrack.mounted === false),
    );
    set((state) => ({
      tracks: state.tracks.map((t) =>
        t.id === trackId
          ? syncActiveSynthVersion({
              ...t,
              isWip: true,
              mounted: true,
              muted: false,
              mixer: t.mixer ? { ...t.mixer, muted: false } : undefined,
              strudelCode,
              ...(t.patternCode !== undefined || t.instrumentKind === 'pattern'
                ? { patternCode: strudelCode }
                : {}),
            })
          : t,
      ),
    }));
    const updated = get().tracks.find((t) => t.id === trackId);
    if (updated) {
      dawEngine.scheduleTrack(updated);
      if (wasMutedOrUnmounted) {
        dawEngine.updateTrackMixer(trackId, updated.mixer as any);
      }
    }
  },
});
