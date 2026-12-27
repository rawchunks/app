import type { StateCreator } from 'zustand';
import { dawEngine } from '../engine';
import { wclapHost } from '../wclap';
import { getStemColor } from '../palette';
import { retained } from '../takes';
import {
  DEFAULT_FX,
  createDefaultAuxReturns,
  createDefaultBus,
  createDefaultControlRoomState,
  createDefaultMeterMap,
  createDefaultModMacros,
  createDefaultModSources,
  createDefaultSpatial,
  createDefaultTempoMap,
  createDefaultVcaGroups,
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
      wclapHost.destroyAll();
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
      const prevControlRoom = get().controlRoom;
      const initialControlRoom =
        project?.session?.controlRoom && typeof project.session.controlRoom === 'object'
          ? {
              ...createDefaultControlRoomState(),
              ...structuredClone(project.session.controlRoom),
            }
          : prevControlRoom
            ? structuredClone(prevControlRoom)
            : createDefaultControlRoomState();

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
        tempoMap: createDefaultTempoMap(provenance.bpm ?? 128),
        meterMap: createDefaultMeterMap([4, 4]),
        markers: [],
        vcaGroups: createDefaultVcaGroups(),
        modMacros: createDefaultModMacros(),
        modSources: createDefaultModSources(),
        globalModRoutes: [],
        controlRoom: initialControlRoom,
        auxBuses: {},
        matchTargetLufs: -14,
        abCompareOriginal: false,
        songScore: null,
        musicalTypingTarget: null,
        automationVisible: false,
        stageTool: 'select',
        autoPassByTrack: {},
        spectralMode: 'wave',
        spectralViewMode: 'wave',
        spectralTool: 'box',
        spectralDeltaAudition: false,
        spectralBrushSize: 24,
        spectralGainDb: -18,
        metronomeEnabled: false,
        countInBars: 0,
        mixerRoutingOpen: false,
        dimSolo: false,
        monoMaster: false,
        midiLearnTarget: null,
        midiMappings: [],
        auxReturns: createDefaultAuxReturns(),
        modRoutes: [],
        automationLanes: [],
      });
      setMusicalTypingTargetGlobal(null);

      if (project) get().restoreSession(project.commits);
      if (project?.stems.length) get().syncStems(project.stems);
      if (project?.session) {
        const saved = consolidateCanonicalTracks(retained(project.session.tracks, project.takes), true);
        const restoredControlRoom =
          project.session.controlRoom && typeof project.session.controlRoom === 'object'
            ? {
                ...createDefaultControlRoomState(),
                ...structuredClone(project.session.controlRoom),
              }
            : initialControlRoom;
        set({
          ...project.session,
          tracks: saved,
          controlRoom: restoredControlRoom,
          selectedTrackId: 'master',
          selection: get().selection,
          operations: project.session.operations.filter(
            (operation) => operation.status !== 'submitting' && operation.status !== 'error',
          ),
        });
        if (project.stems.length) get().syncStems(project.stems);
        const finalTracks = consolidateCanonicalTracks(get().tracks, true);
        set({
          tracks: finalTracks,
        });
        const restoredState = get();
        for (const track of finalTracks) {
          const hasSamplerZones = Array.isArray(track.samplerZones) && track.samplerZones.length > 0;
          if (
            track.type === 'sequencer' ||
            track.type === 'pianoroll' ||
            track.type === 'strudel' ||
            track.instrumentKind === 'sampler' ||
            hasSamplerZones
          ) {
            dawEngine.scheduleTrack(track);
          }
          if (track.fx) dawEngine.updateTrackFx(track.id, track.fx);
          dawEngine.updateTrackDevices(track.id, track.devices ?? []);
          const trackBlobs =
            track.clips.find((c) => Array.isArray(c.pitchBlobs) && c.pitchBlobs.length > 0)?.pitchBlobs ??
            track.pitchBlobs;
          const pitchDev = (track.devices ?? []).find((d) => d.kind === 'pitch');
          if (pitchDev && trackBlobs && trackBlobs.length > 0) {
            void dawEngine
              .setPitchBlobs(track.id, pitchDev.id, trackBlobs)
              .catch((err) => console.warn('[project] setPitchBlobs hydrate failed:', err));
          }
          if (track.bus) dawEngine.updateTrackBus(track.id, track.bus);
          if (track.spatial) dawEngine.updateTrackSpatial(track.id, track.spatial);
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
        if (restoredState.bpm > 0) dawEngine.setBpm(restoredState.bpm);
        if (Array.isArray(restoredState.tempoMap) && restoredState.tempoMap.length > 0) {
          dawEngine.setTempoMap(restoredState.tempoMap);
        }
        if (Array.isArray(restoredState.meterMap) && restoredState.meterMap.length > 0) {
          dawEngine.setMeterMap(restoredState.meterMap);
        }
        if (Array.isArray(restoredState.vcaGroups) && restoredState.vcaGroups.length > 0) {
          dawEngine.syncVcaGroups(restoredState.vcaGroups);
        }
        if (restoredState.auxReturns) dawEngine.syncAuxReturns(restoredState.auxReturns);
        if (restoredState.auxBuses && typeof restoredState.auxBuses === 'object') {
          dawEngine.syncAuxBuses(restoredState.auxBuses);
        }
        dawEngine.setMetronome(Boolean(restoredState.metronomeEnabled));
        dawEngine.setDimSolo(Boolean(restoredState.dimSolo));
        if (restoredState.monoMaster) {
          dawEngine.updateTrackBus('master', { mono: true });
        }
        for (const track of finalTracks) {
          dawEngine.clearAutomation(track.id);
        }
        for (const lane of restoredState.automationLanes) {
          dawEngine.setAutomationLane(lane);
        }
        dawEngine.syncSectionEdits(restoredState.sectionEdits);
        dawEngine.syncModRoutes(restoredState.modRoutes, finalTracks);
        dawEngine.syncGlobalMods(
          restoredState.modMacros ?? createDefaultModMacros(),
          restoredState.modSources ?? createDefaultModSources(),
          restoredState.globalModRoutes ?? [],
          finalTracks,
        );
        dawEngine.setAbCompare(Boolean(restoredState.abCompareOriginal));
        if (restoredState.controlRoom) {
          dawEngine.setMonitorState(restoredState.controlRoom);
          if (Array.isArray(restoredState.controlRoom.calBands)) {
            for (const b of restoredState.controlRoom.calBands) {
              dawEngine.setMonitorCalBand(b.band, b.freq, b.gainDb, b.q);
            }
          }
          dawEngine.setMonitorTalkbackDim(Boolean(restoredState.controlRoom.talkbackDim));
          dawEngine.setMonitorMute(Boolean(restoredState.controlRoom.muted));
        }
      }
      get().syncLayerTracks();
      void wclapHost.hydrateTracks(get().tracks, get().auxReturns, get().auxBuses);
    },

    resetDaw: () => {
      watchers.abortAll();
      history.reset();
      setMusicalTypingTargetGlobal(null);
      dawEngine.resetProject();
      const preservedControlRoom = get().controlRoom
        ? structuredClone(get().controlRoom)
        : createDefaultControlRoomState();
      set({
        songId: '',
        songTitle: '',
        tracks: [],
        selectedTrackId: 'master',
        activeView: 'timeline',
        sculptMode: 'granular',
        activeWorkbenchTab: 'master',
        activeRightTab: 'create',
        tempoMap: createDefaultTempoMap(128),
        meterMap: createDefaultMeterMap([4, 4]),
        markers: [],
        vcaGroups: createDefaultVcaGroups(),
        modMacros: createDefaultModMacros(),
        modSources: createDefaultModSources(),
        globalModRoutes: [],
        controlRoom: preservedControlRoom,
        auxBuses: {},
        matchTargetLufs: -14,
        abCompareOriginal: false,
        songScore: null,
        musicalTypingTarget: null,
        automationVisible: false,
        stageTool: 'select',
        autoPassByTrack: {},
        spectralMode: 'wave',
        spectralViewMode: 'wave',
        spectralTool: 'box',
        spectralDeltaAudition: false,
        spectralBrushSize: 24,
        spectralGainDb: -18,
        metronomeEnabled: false,
        countInBars: 0,
        mixerRoutingOpen: false,
        dimSolo: false,
        monoMaster: false,
        midiLearnTarget: null,
        midiMappings: [],
        auxReturns: createDefaultAuxReturns(),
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
