import { create } from 'zustand';
import { onBackgroundStemsReady } from '../../api/editing';
import { bus } from '../../bus';
import {
  createDawDoc,
  DawDoc,
  RoomSync,
  type LoroProjectState,
} from '../doc';
import { dawEngine } from '../engine';
import { dspHost } from '../host';
import { wclapHost } from '../wclap';
import {
  DEFAULT_AUX_RETURN_CHANNEL,
  DEFAULT_BUS,
  DEFAULT_FX,
  DEFAULT_SPATIAL,
  createDefaultBus,
  createDefaultControlRoomState,
  createDefaultSpatial,
  isMasterLocallyModified,
  type AuxReturns,
  type ControlRoomState,
  type DAWState,
  type DAWTrack,
  type GlobalModRoute,
  type GlobalModSource,
  type HistorySnapshot,
  type Marker,
  type MeterNode,
  type TempoNode,
  type VcaStrip,
} from '../types';
import { createHistoryRuntime, createHistorySlice } from './history';
import { createProjectSlice } from './project';
import { createRemoteSlice, createWatcherRegistry } from './remote';
import {
  createDefaultSectionEdit,
  createSectionsSlice,
  normalizeSectionEdits,
  trimSectionEditsForRange,
} from './sections';
import { createSynthsSlice, DEFAULT_SEQUENCER_VOICES } from './synths';
import { createTakesSlice } from './takes';
import {
  consolidateCanonicalTracks,
  createTracksSlice,
  ensureInstrumentTrackOnCommit,
  findInstrumentTrack,
  hasInstrumentContent,
  type InstrumentTrackKind,
} from './tracks';
import { createTransportSlice } from './transport';
import { createUiSlice } from './ui';
import { createWipSlice } from './wip';

export {
  DEFAULT_SEQUENCER_VOICES,
  createDefaultSectionEdit,
  ensureInstrumentTrackOnCommit,
  findInstrumentTrack,
  hasInstrumentContent,
  isMasterLocallyModified,
  trimSectionEditsForRange,
};
export type { DAWState, InstrumentTrackKind };

const historyRuntime = createHistoryRuntime();
const watcherRegistry = createWatcherRegistry();
export const dawDoc = createDawDoc();
export const roomSync = new RoomSync(dawDoc);

let hydratingFromLoro = false;
let loroBound = false;
let unbindLoroHandler: (() => void) | null = null;
let busBound = false;
let unbindBusHandlers: (() => void) | null = null;

export function isHydratingFromLoro(): boolean {
  return hydratingFromLoro;
}

export function isApplyingHistory(): boolean {
  return historyRuntime.isApplying();
}

export function isHistoryGestureActive(): boolean {
  return historyRuntime.isGestureActive();
}

export function beginHistoryGesture(): void {
  if (!historyRuntime.isGestureActive() && roomSync.getRole() !== 'viewer') {
    syncStoreToLoro('sync:gesture-base', false);
  }
  historyRuntime.beginGesture();
}

export function endHistoryGesture(origin = 'local:edit'): void {
  const hadSnapshot = historyRuntime.endGesture();
  if (hadSnapshot) {
    historyRuntime.markSkipNextPassive();
    if (roomSync.getRole() !== 'viewer') {
      syncStoreToLoro(origin, true);
    }
  }
}

function mergeIncomingTracksWithLocalBuffers(
  incomingTracks: readonly DAWTrack[],
  currentTracks: readonly DAWTrack[],
): DAWTrack[] {
  const byId = new Map<string, DAWTrack>();
  for (const t of currentTracks) {
    byId.set(t.id, t);
  }
  const merged = incomingTracks.map((inc) => {
    const prev = byId.get(inc.id);
    const prevClipById = new Map((prev?.clips ?? []).map((c) => [c.id, c]));
    const vol =
      typeof inc.volume === 'number' && Number.isFinite(inc.volume)
        ? inc.volume
        : (inc.mixer?.volume ?? prev?.volume ?? 1);
    const pan =
      typeof inc.pan === 'number' && Number.isFinite(inc.pan)
        ? inc.pan
        : (inc.mixer?.pan ?? prev?.pan ?? 0);
    const muted =
      typeof inc.muted === 'boolean'
        ? inc.muted
        : Boolean(inc.mixer?.muted ?? prev?.muted ?? false);
    const solo =
      typeof inc.solo === 'boolean'
        ? inc.solo
        : Boolean(inc.mixer?.solo ?? prev?.solo ?? false);
    const nextClips = Array.isArray(inc.clips)
      ? inc.clips.map((c) => {
          const prevClip = prevClipById.get(c.id);
          const preserveBuf = prevClip && prevClip.url === c.url ? prevClip.buffer : undefined;
          return {
            ...c,
            ...(preserveBuf ? { buffer: preserveBuf } : {}),
          };
        })
      : prev?.clips ?? [];

    const localOnlyFromPrev: Partial<DAWTrack> = prev
      ? {
          ...(prev.stemType !== undefined ? { stemType: prev.stemType } : {}),
          ...(prev.takeLanesExpanded !== undefined ? { takeLanesExpanded: prev.takeLanesExpanded } : {}),
          ...(prev.versions !== undefined ? { versions: prev.versions } : {}),
          ...(prev.activeVersionId !== undefined ? { activeVersionId: prev.activeVersionId } : {}),
          ...(prev.isWip !== undefined ? { isWip: prev.isWip } : {}),
          ...(prev.activeTakeId !== undefined ? { activeTakeId: prev.activeTakeId } : {}),
          ...(prev.hasOriginalStem !== undefined ? { hasOriginalStem: prev.hasOriginalStem } : {}),
          ...(prev.activeVersionTakeId !== undefined
            ? { activeVersionTakeId: prev.activeVersionTakeId }
            : {}),
        }
      : {};
    const resolvedOriginalUrl = inc.originalUrl ?? prev?.originalUrl;

    return {
      ...localOnlyFromPrev,
      ...inc,
      volume: vol,
      pan,
      muted,
      solo,
      mixer: { volume: vol, pan, muted, solo },
      fx: inc.fx ? { ...DEFAULT_FX, ...inc.fx } : prev?.fx ?? structuredClone(DEFAULT_FX),
      devices: Array.isArray(inc.devices) ? structuredClone(inc.devices) : (prev?.devices ?? []),
      bus: inc.bus ? { ...DEFAULT_BUS, ...inc.bus } : prev?.bus ?? createDefaultBus(),
      spatial: inc.spatial ? { ...DEFAULT_SPATIAL, ...inc.spatial } : prev?.spatial ?? createDefaultSpatial(),
      ...(resolvedOriginalUrl !== undefined ? { originalUrl: resolvedOriginalUrl } : {}),
      clips: nextClips,
    } as DAWTrack;
  });
  return consolidateCanonicalTracks(merged, false);
}

function normalizeAuxReturns(raw: unknown): AuxReturns | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, any>;
  return {
    a: {
      ...DEFAULT_AUX_RETURN_CHANNEL,
      ...(obj.a ?? {}),
      devices: Array.isArray(obj.a?.devices) ? structuredClone(obj.a.devices) : [],
    },
    b: {
      ...DEFAULT_AUX_RETURN_CHANNEL,
      ...(obj.b ?? {}),
      devices: Array.isArray(obj.b?.devices) ? structuredClone(obj.b.devices) : [],
    },
  };
}

/**
 * Hydrates Zustand store AND live audio engine (`dawEngine` + `dspHost` + `wclapHost`)
 * from a `DawDoc`, raw Loro binary snapshot, or structured branch/snapshot state object.
 * Sets a re-entrancy guard so remote/branch hydration NEVER echoes back into `DawDoc` or `RoomSync`.
 */
export function hydrateStoreFromLoro(
  source: DawDoc | Uint8Array | LoroProjectState | Record<string, unknown> | null = dawDoc,
  options?: {
    recordHistory?: boolean;
    historyPatch?: {
      past?: HistorySnapshot[];
      future?: HistorySnapshot[];
    };
  },
): boolean {
  if (!source) return false;
  let extracted: Partial<LoroProjectState> | null = null;
  if (source instanceof DawDoc) {
    extracted = source.extractProjectState();
  } else if (source instanceof Uint8Array) {
    if (source.byteLength === 0) return false;
    const temp = createDawDoc();
    try {
      temp.importLoroBytes(source);
      extracted = temp.extractProjectState();
    } finally {
      temp.dispose();
    }
  } else if (typeof source === 'object') {
    extracted = source as Partial<LoroProjectState>;
  }

  if (!extracted) return false;
  const current = useDawStore.getState();

  const hasTracks = Array.isArray(extracted.tracks) && extracted.tracks.length > 0;
  const nextTracks = hasTracks
    ? mergeIncomingTracksWithLocalBuffers(extracted.tracks as DAWTrack[], current.tracks)
    : current.tracks;
  const normalizedAuxRaw = normalizeAuxReturns(extracted.auxReturns);
  const rawAuxBuses =
    extracted.auxBuses && typeof extracted.auxBuses === 'object'
      ? ({ ...(extracted.auxBuses as Record<number, any>) })
      : undefined;

  const removedTrackIds = hasTracks
    ? current.tracks
        .filter((old) => !nextTracks.some((nt) => nt.id === old.id))
        .map((old) => old.id)
    : [];

  const nextBpm =
    typeof extracted.bpm === 'number' && Number.isFinite(extracted.bpm) && extracted.bpm > 0
      ? extracted.bpm
      : current.bpm;
  const nextDuration =
    typeof extracted.duration === 'number' && Number.isFinite(extracted.duration) && extracted.duration > 0
      ? extracted.duration
      : current.duration;
  const nextTimeSignature =
    Array.isArray(extracted.timeSignature) &&
    extracted.timeSignature.length === 2 &&
    typeof extracted.timeSignature[0] === 'number' &&
    typeof extracted.timeSignature[1] === 'number'
      ? (extracted.timeSignature as [number, number])
      : current.timeSignature;
  const nextSectionEdits = Array.isArray(extracted.sectionEdits)
    ? normalizeSectionEdits(extracted.sectionEdits, false)
    : undefined;
  const nextAutomationLanes = Array.isArray(extracted.automationLanes)
    ? structuredClone(extracted.automationLanes)
    : undefined;
  const nextModRoutes = Array.isArray(extracted.modRoutes)
    ? structuredClone(extracted.modRoutes)
    : undefined;
  const nextAuxReturns = normalizedAuxRaw;
  const nextAuxBuses = rawAuxBuses as Record<number, string> | undefined;
  const nextTempoMap = Array.isArray(extracted.tempoMap)
    ? structuredClone(extracted.tempoMap as TempoNode[])
    : undefined;
  const nextMeterMap = Array.isArray(extracted.meterMap)
    ? structuredClone(extracted.meterMap as MeterNode[])
    : undefined;
  const nextMarkers = Array.isArray(extracted.markers)
    ? structuredClone(extracted.markers as Marker[])
    : undefined;
  const nextVcaGroups = Array.isArray(extracted.vcaGroups)
    ? structuredClone(extracted.vcaGroups as VcaStrip[])
    : undefined;
  const nextModMacros =
    Array.isArray(extracted.modMacros) && extracted.modMacros.length === 4
      ? ([...extracted.modMacros] as [number, number, number, number])
      : undefined;
  const nextModSources = Array.isArray(extracted.modSources)
    ? structuredClone(extracted.modSources as GlobalModSource[])
    : undefined;
  const nextGlobalModRoutes = Array.isArray(extracted.globalModRoutes)
    ? structuredClone(extracted.globalModRoutes as GlobalModRoute[])
    : undefined;
  const nextControlRoom: ControlRoomState | undefined =
    extracted.controlRoom && typeof extracted.controlRoom === 'object'
      ? {
          ...createDefaultControlRoomState(),
          ...structuredClone(extracted.controlRoom),
        }
      : undefined;

  hydratingFromLoro = true;
  try {
    if (options?.recordHistory) {
      current.pushHistory();
    }
    const applyPatch = () => {
      useDawStore.setState({
        ...(extracted.songId && !current.songId ? { songId: extracted.songId } : {}),
        ...(hasTracks ? { tracks: nextTracks } : {}),
        selectedTrackId: nextTracks.some((t) => t.id === current.selectedTrackId)
          ? current.selectedTrackId
          : 'master',
        bpm: nextBpm,
        duration: nextDuration,
        timeSignature: nextTimeSignature,
        ...(typeof extracted.lyrics === 'string' ? { lyrics: extracted.lyrics } : {}),
        ...(nextSectionEdits ? { sectionEdits: nextSectionEdits } : {}),
        ...(nextAutomationLanes ? { automationLanes: nextAutomationLanes } : {}),
        ...(nextModRoutes ? { modRoutes: nextModRoutes } : {}),
        ...(nextAuxReturns ? { auxReturns: nextAuxReturns } : {}),
        ...(nextAuxBuses ? { auxBuses: nextAuxBuses } : {}),
        ...(nextTempoMap ? { tempoMap: nextTempoMap } : {}),
        ...(nextMeterMap ? { meterMap: nextMeterMap } : {}),
        ...(nextMarkers ? { markers: nextMarkers } : {}),
        ...(nextVcaGroups ? { vcaGroups: nextVcaGroups } : {}),
        ...(nextModMacros ? { modMacros: nextModMacros } : {}),
        ...(nextModSources ? { modSources: nextModSources } : {}),
        ...(nextGlobalModRoutes ? { globalModRoutes: nextGlobalModRoutes } : {}),
        ...(typeof extracted.metronomeEnabled === 'boolean'
          ? { metronomeEnabled: extracted.metronomeEnabled }
          : {}),
        ...(typeof extracted.dimSolo === 'boolean' ? { dimSolo: extracted.dimSolo } : {}),
        ...(typeof extracted.monoMaster === 'boolean' ? { monoMaster: extracted.monoMaster } : {}),
        ...(nextControlRoom ? { controlRoom: nextControlRoom } : {}),
        ...(options?.historyPatch?.past !== undefined ? { past: options.historyPatch.past } : {}),
        ...(options?.historyPatch?.future !== undefined ? { future: options.historyPatch.future } : {}),
      });
    };

    if (options?.recordHistory) {
      applyPatch();
    } else {
      historyRuntime.runApplying(applyPatch);
    }

    const hydrated = useDawStore.getState();

    // Dispose removed tracks from audio engine & plugin host
    for (const removedId of removedTrackIds) {
      dawEngine.disposeTrack(removedId);
      wclapHost.destroyTrack(removedId);
    }

    // Sync transport + master + aux + per-track audio/DSP/plugin state
    dawEngine.setBpm(hydrated.bpm);
    dspHost.setBpm(hydrated.bpm);
    if (nextTempoMap) dawEngine.setTempoMap(hydrated.tempoMap);
    if (nextMeterMap) dawEngine.setMeterMap(hydrated.meterMap);
    if (nextVcaGroups) dawEngine.syncVcaGroups(hydrated.vcaGroups);
    if (nextAuxReturns) {
      dawEngine.syncAuxReturns(nextAuxReturns);
    }
    if (nextAuxBuses) {
      dawEngine.syncAuxBuses(hydrated.auxBuses);
    }
    if (typeof extracted.metronomeEnabled === 'boolean') {
      dawEngine.setMetronome(extracted.metronomeEnabled);
    }
    if (typeof extracted.dimSolo === 'boolean') {
      dawEngine.setDimSolo(extracted.dimSolo);
    }
    if (typeof extracted.monoMaster === 'boolean') {
      dawEngine.updateTrackBus('master', { mono: extracted.monoMaster });
    }
    if (nextControlRoom) {
      dawEngine.setMonitorState(nextControlRoom);
      if (Array.isArray(nextControlRoom.calBands)) {
        for (const b of nextControlRoom.calBands) {
          dawEngine.setMonitorCalBand(b.band, b.freq, b.gainDb, b.q);
        }
      }
      dawEngine.setMonitorTalkbackDim(Boolean(nextControlRoom.talkbackDim));
      dawEngine.setMonitorMute(Boolean(nextControlRoom.muted));
    }

    for (const track of hydrated.tracks) {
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
      if (track.type !== 'sequencer' && track.type !== 'pianoroll' && track.type !== 'strudel') {
        dawEngine.syncTrackClips(track);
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
          .catch((err) => console.warn('[store] setPitchBlobs hydrate failed:', err));
      }
      if (track.bus) dawEngine.updateTrackBus(track.id, track.bus);
      if (track.spatial) dawEngine.updateTrackSpatial(track.id, track.spatial);
      if (track.mixer) dawEngine.updateTrackMixer(track.id, track.mixer as any);
      if (track.type !== 'sequencer' && track.type !== 'pianoroll' && track.type !== 'strudel') {
        dawEngine.applyTrackSculpt(track.id);
      }
    }

    if (nextAutomationLanes) {
      for (const track of hydrated.tracks) {
        dawEngine.clearAutomation(track.id);
      }
      for (const lane of hydrated.automationLanes) {
        dawEngine.setAutomationLane(lane);
      }
    }
    if (nextSectionEdits) {
      dawEngine.syncSectionEdits(nextSectionEdits);
    }
    if (nextModRoutes) {
      dawEngine.syncModRoutes(hydrated.modRoutes, hydrated.tracks);
    }
    if (nextModMacros || nextModSources || nextGlobalModRoutes) {
      dawEngine.syncGlobalMods(
        hydrated.modMacros,
        hydrated.modSources,
        hydrated.globalModRoutes,
        hydrated.tracks,
      );
    }
    void wclapHost.hydrateTracks(hydrated.tracks, hydrated.auxReturns, hydrated.auxBuses);
    return true;
  } finally {
    hydratingFromLoro = false;
  }
}

/**
 * Projects current local Zustand state into `dawDoc` (skipped automatically during remote hydration).
 */
export function syncStoreToLoro(origin = 'local:store', recordUndo = false): boolean {
  if (hydratingFromLoro) return false;
  const st = useDawStore.getState();
  if (!st.songId && st.tracks.length === 0) return false;
  return dawDoc.syncFromProjectState(
    {
      songId: st.songId,
      bpm: st.bpm,
      duration: st.duration,
      timeSignature: st.timeSignature,
      ...(typeof st.lyrics === 'string' ? { lyrics: st.lyrics } : {}),
      tracks: st.tracks,
      sectionEdits: st.sectionEdits,
      automationLanes: st.automationLanes,
      modRoutes: st.modRoutes,
      auxReturns: st.auxReturns,
      auxBuses: st.auxBuses,
      tempoMap: st.tempoMap,
      meterMap: st.meterMap,
      markers: st.markers,
      vcaGroups: st.vcaGroups,
      modMacros: st.modMacros,
      modSources: st.modSources,
      globalModRoutes: st.globalModRoutes,
      metronomeEnabled: st.metronomeEnabled,
      dimSolo: st.dimSolo,
      monoMaster: st.monoMaster,
      controlRoom: st.controlRoom,
    },
    { recordUndo, origin },
  );
}

/**
 * Idempotently subscribes `dawDoc` remote imports/checkouts -> `hydrateStoreFromLoro`.
 * Strictly filters `evt.by === 'import' || evt.by === 'checkout'` so local edits never re-hydrate or echo.
 */
export function bindLoroStoreSync(doc: DawDoc = dawDoc): () => void {
  if (doc === dawDoc && loroBound && unbindLoroHandler) {
    return unbindLoroHandler;
  }
  const unsub = doc.subscribe((evt) => {
    if (evt.by === 'import' || evt.by === 'checkout') {
      hydrateStoreFromLoro(doc);
    }
  });
  if (doc === dawDoc) {
    loroBound = true;
    unbindLoroHandler = () => {
      unsub();
      loroBound = false;
      unbindLoroHandler = null;
    };
    return unbindLoroHandler;
  }
  return unsub;
}

/**
 * Idempotently binds cross-tab logout/account-switch resets, background stem sync, and Loro remote hydration.
 * Invoked lazily on editor mount or project initialization (zero eager boot-time side effects).
 */
export function bindDawBus(): () => void {
  if (busBound && unbindBusHandlers) {
    return unbindBusHandlers;
  }
  busBound = true;
  const unsubLoro = bindLoroStoreSync(dawDoc);
  const unsubLogout = bus.onRemoteLogout(() => {
    roomSync.disconnect();
    dawDoc.reset();
    useDawStore.getState().resetDaw();
  });
  const unsubSwitch = bus.onRemoteAccountSwitch(() => {
    roomSync.disconnect();
    dawDoc.reset();
    useDawStore.getState().resetDaw();
  });
  const unsubSession = bus.onSessionReset(() => {
    roomSync.disconnect();
    dawDoc.reset();
    useDawStore.getState().resetDaw();
  });
  const unsubStems = onBackgroundStemsReady((songId, stems) => {
    if (useDawStore.getState().songId === songId && stems.length > 0) {
      useDawStore.getState().syncStems(stems);
    }
  });
  unbindBusHandlers = () => {
    unsubLoro();
    unsubLogout();
    unsubSwitch();
    unsubSession();
    unsubStems();
    busBound = false;
    unbindBusHandlers = null;
  };
  return unbindBusHandlers;
}

export function getActiveStemWatcherCount(): number {
  return watcherRegistry.size();
}

export const useDawStore = create<DAWState>((set, get, api) => ({
  ...createTransportSlice(set, get, api),
  ...createUiSlice(set, get, api),
  ...createSectionsSlice(set, get, api),
  ...createHistorySlice(historyRuntime)(set, get, api),
  ...createSynthsSlice(set, get, api),
  ...createTracksSlice(set, get, api),
  ...createTakesSlice(historyRuntime)(set, get, api),
  ...createRemoteSlice(historyRuntime, watcherRegistry)(set, get, api),
  ...createWipSlice(historyRuntime)(set, get, api),
  ...createProjectSlice(historyRuntime, watcherRegistry, () => {
    bindDawBus();
  })(set, get, api),
}));

// Dependency inversion: inject narrow Session adapter into dawEngine once here so engine/* NEVER imports store/*
dawEngine.connectSession({
  getState: () => {
    const state = useDawStore.getState();
    return {
      songId: state.songId,
      tracks: state.tracks,
      takes: state.takes,
      duration: state.duration,
      bpm: state.bpm,
      timeSignature: state.timeSignature,
      originals: state.originals,
      sectionEdits: state.sectionEdits,
      selectedTrackId: state.selectedTrackId,
      automationLanes: state.automationLanes,
      modRoutes: state.modRoutes,
      auxReturns: state.auxReturns,
      auxBuses: state.auxBuses,
      tempoMap: state.tempoMap,
      meterMap: state.meterMap,
      markers: state.markers,
      vcaGroups: state.vcaGroups,
      modMacros: state.modMacros,
      modSources: state.modSources,
      globalModRoutes: state.globalModRoutes,
      abCompareOriginal: state.abCompareOriginal,
      metronomeEnabled: state.metronomeEnabled,
      dimSolo: state.dimSolo,
      monoMaster: state.monoMaster,
      controlRoom: state.controlRoom,
    };
  },
  setPlaying: (playing) => {
    useDawStore.getState().setPlaying(playing);
  },
  setAuditionId: (id) => {
    useDawStore.setState({ auditionId: id });
  },
  setSequencerStep: (trackId, step) => {
    useDawStore.getState().setSequencerStep(trackId, step);
  },
  armTrack: (trackId, armed) => {
    useDawStore.getState().toggleTrackArm(trackId, armed);
  },
  attachClipCasManifest: (trackId, clipId, manifest) => {
    let changed = false;
    useDawStore.setState((state) => ({
      tracks: state.tracks.map((track) => {
        if (track.id !== trackId) return track;
        let trackChanged = false;
        const nextClips = track.clips.map((c) => {
          if (c.id !== clipId) return c;
          trackChanged = true;
          return { ...c, cas: manifest };
        });
        const nextLanes = track.takeLanes?.map((lane) => {
          if (!lane.sourceClips?.some((sc) => sc.id === clipId)) return lane;
          trackChanged = true;
          return {
            ...lane,
            sourceClips: lane.sourceClips.map((sc) =>
              sc.id === clipId ? { ...sc, cas: manifest } : sc,
            ),
          };
        });
        if (!trackChanged) return track;
        changed = true;
        return {
          ...track,
          clips: nextClips,
          ...(nextLanes ? { takeLanes: nextLanes } : {}),
        };
      }),
    }));
    if (changed && roomSync.getRole() !== 'viewer') {
      syncStoreToLoro('local:cas', true);
    }
  },
  commitRecordedClip: (trackId, clip, opts) => {
    const store = useDawStore.getState();
    const track = store.tracks.find((t) => t.id === trackId);
    if (!track) return;
    const endSec = clip.startTime + clip.duration;
    const hasOverlap =
      opts?.overdub !== false &&
      track.clips.some(
        (c) => !c.muted && c.startTime < endSec - 0.01 && c.startTime + c.duration > clip.startTime + 0.01,
      );

    if (hasOverlap) {
      const existingLanes = track.takeLanes && track.takeLanes.length > 0 ? track.takeLanes : [];
      const baseLanes =
        existingLanes.length > 0
          ? existingLanes
          : [
              {
                id: `lane-${trackId}-take-1`,
                name: 'Take 1',
                clipIds: track.clips.map((c) => c.id),
                compRanges: track.clips.map((c) => ({
                  start: c.startTime,
                  end: c.startTime + c.duration,
                })),
                sourceClips: track.clips.map((c) => ({ ...c, buffer: undefined, takeLaneId: `lane-${trackId}-take-1` })),
              },
            ];
      const nextNum = baseLanes.length + 1;
      const newLaneId = `lane-${trackId}-take-${nextNum}-${Date.now().toString(36)}`;
      const taggedClip = { ...clip, takeLaneId: newLaneId };
      const seededLanes = [
        ...baseLanes,
        {
          id: newLaneId,
          name: `Take ${nextNum}`,
          clipIds: [taggedClip.id],
          compRanges: [],
          sourceUrl: taggedClip.url,
          sourceClips: [{ ...taggedClip, buffer: undefined }],
        },
      ];
      useDawStore.setState((state) => ({
        tracks: state.tracks.map((t) =>
          t.id === trackId
            ? {
                ...t,
                takeLanesExpanded: true,
                takeLanes: seededLanes,
                clips: [
                  ...t.clips.map((c) =>
                    c.takeLaneId ? c : { ...c, takeLaneId: baseLanes[0].id },
                  ),
                  taggedClip,
                ],
              }
            : t,
        ),
      }));
      useDawStore.getState().promoteTakeLaneCompRange(trackId, newLaneId, {
        start: clip.startTime,
        end: endSec,
      });
      if (endSec > useDawStore.getState().duration) {
        useDawStore.getState().setDuration(Math.ceil(endSec));
      }
      return { overdubLaneId: newLaneId };
    }

    store.pushHistory();
    store.addClip(trackId, clip);
    if (endSec > useDawStore.getState().duration) {
      useDawStore.getState().setDuration(Math.ceil(endSec));
    }
    return undefined;
  },
});
