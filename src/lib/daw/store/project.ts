import type { StateCreator } from 'zustand';
import { dawEngine } from '../engine';
import { getStemColor } from '../palette';
import { retained } from '../takes';
import {
  DEFAULT_FX,
  createDefaultBus,
  createDefaultMasterEq,
  createDefaultSpatial,
  extractProvenance,
  type DAWState,
  type DAWTrack,
} from '../types';
import { setMusicalTypingTargetGlobal } from '../keymap';
import type { HistoryRuntime } from './history';
import type { WatcherRegistry } from './remote';
import { consolidateCanonicalTracks } from './tracks';

export type ProjectSlice = Pick<
  DAWState,
  | 'songId'
  | 'songTitle'
  | 'originalMasterUrl'
  | 'keyScale'
  | 'stylePrompt'
  | 'lyrics'
  | 'lyricsAlignment'
  | 'initProject'
  | 'resetDaw'
>;

export function createProjectSlice(
  history: HistoryRuntime,
  watchers: WatcherRegistry,
  onProjectInit?: () => void,
): StateCreator<DAWState, [], [], ProjectSlice> {
  return (set, get) => ({
    songId: '',
    songTitle: '',
    originalMasterUrl: null,
    keyScale: undefined,
    stylePrompt: undefined,
    lyrics: undefined,
    lyricsAlignment: null,

    initProject: (songId, songTitle, duration, masterUrl, project) => {
      onProjectInit?.();
      watchers.abortAll();
      const dur = duration > 0 ? duration : 60;
      const masterTrack: DAWTrack = {
        id: 'master',
        name: songTitle ? `${songTitle} (Master)` : 'Master Mix',
        type: 'stem',
        color: getStemColor('master'),
        volume: 1.0,
        pan: 0,
        muted: false,
        solo: false,
        mixer: { volume: 1.0, pan: 0, muted: false, solo: false },
        fx: structuredClone(DEFAULT_FX),
        devices: [],
        bus: createDefaultBus(),
        spatial: createDefaultSpatial(),
        automationLanes: [],
        modRoutes: [],
        hasOriginalStem: true,
        originalUrl: masterUrl || undefined,
        activeVersionTakeId: null,
        clips: masterUrl
          ? [
              {
                id: 'clip-master',
                name: songTitle || 'Full Track',
                url: masterUrl,
                startTime: 0,
                duration: dur,
                offset: 0,
              },
            ]
          : [],
      };

      const takesList = project?.takes ?? [];
      const provenance = extractProvenance(takesList);

      set({
        songId,
        songTitle,
        duration: dur,
        tracks: [masterTrack],
        selectedTrackId: 'master',
        loopEnd: Math.min(30, dur),
        selection: null,
        sectionEdits: [],
        originalMasterUrl: masterUrl || null,
        legoContextTrackIds: ['master'],
        takes: takesList,
        commits: project?.commits ?? [],
        isPlaying: false,
        playhead: 0,
        pendingTake: null,
        originals: [],
        operations: [],
        auditionId: null,
        anchor: null,
        pendingModalTrackId: null,
        pendingModalTool: null,
        bpm: provenance.bpm ?? 128,
        bpmSource: provenance.bpm ? 'song' : 'unknown',
        keyScale: provenance.keyScale ? String(provenance.keyScale) : undefined,
        stylePrompt: provenance.stylePrompt ? String(provenance.stylePrompt) : undefined,
        lyrics: provenance.lyrics ? String(provenance.lyrics) : undefined,
        lyricsAlignment: provenance.lyricsAlignment,
        hasExistingLyrics: Boolean(provenance.lyrics),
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
        modRoutes: [],
        automationLanes: [],
      });
      setMusicalTypingTargetGlobal(null);

      if (project) get().restoreSession(project.commits);
      if (project?.stems.length) get().syncStems(project.stems);
      if (project?.session) {
        const saved = consolidateCanonicalTracks(retained(project.session.tracks, project.takes), true);
        set({
          ...project.session,
          tracks: saved,
          selectedTrackId: 'master',
          selection: get().selection,
          operations: project.session.operations.filter(
            (operation) => operation.status !== 'submitting' && operation.status !== 'error',
          ),
        });
        if (project.stems.length) get().syncStems(project.stems);
        const finalTracks = consolidateCanonicalTracks(get().tracks, true);
        set({ tracks: finalTracks });
        for (const track of finalTracks) {
          if (track.fx) dawEngine.updateTrackFx(track.id, track.fx);
          if (track.mixer) dawEngine.updateTrackMixer(track.id, track.mixer as any);
          for (const clip of track.clips) {
            if (clip.url) {
              void dawEngine.loadClip(track.id, clip.id, clip.url, clip.startTime, clip.offset, clip.duration);
            }
          }
          if (track.sculpt || track.clips.some((c) => Boolean(c.sculpt))) {
            dawEngine.applyTrackSculpt(track.id);
          }
        }
      }
      get().syncLayerTracks();
    },

    resetDaw: () => {
      watchers.abortAll();
      history.reset();
      setMusicalTypingTargetGlobal(null);
      dawEngine.resetProject();
      set({
        songId: '',
        songTitle: '',
        tracks: [],
        selectedTrackId: 'master',
        activeView: 'timeline',
        sculptMode: 'granular',
        activeWorkbenchTab: 'master',
        activeRightTab: 'create',
        masterEq: createDefaultMasterEq(),
        matchTargetLufs: -14,
        abCompareOriginal: false,
        songScore: null,
        musicalTypingTarget: null,
        automationVisible: false,
        spectralMode: 'wave',
        modRoutes: [],
        automationLanes: [],
        isPlaying: false,
        playhead: 0,
        duration: 60,
        bpm: 128,
        bpmSource: 'unknown',
        keyScale: undefined,
        stylePrompt: undefined,
        lyrics: undefined,
        lyricsAlignment: null,
        vocalLanguage: 'en',
        hasExistingLyrics: false,
        isTranscribingLyrics: false,
        isAligningLyrics: false,
        timeSignature: [4, 4],
        loop: false,
        loopStart: 0,
        loopEnd: 30,
        snapToGrid: true,
        gridSnap: '1/16',
        selection: null,
        sectionEdits: [],
        originalMasterUrl: null,
        originals: [],
        operations: [],
        auditionId: null,
        legoContextTrackIds: [],
        takes: [],
        commits: [],
        past: [],
        future: [],
        clipboard: null,
        anchor: null,
        pendingTake: null,
        pendingModalTrackId: null,
        pendingModalTool: null,
        sequencerSteps: {},
      });
    },
  });
}
