import type { StateCreator } from 'zustand';
import { api } from '../../api/client';
import { clearWip } from '../../storage/project';
import { dawEngine } from '../engine';
import { wclapHost } from '../wclap';
import { stripClipBuffer } from '../clips';
import { isMasterTargetTake } from '../takes';
import { dawDoc, hydrateStoreFromLoro, isHydratingFromLoro, roomSync, syncStoreToLoro } from './index';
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
  createDefaultWaveSculpt,
  mergeIntervals,
  type DAWState,
  type DAWTrack,
  type HistorySnapshot,
} from '../types';

export const MAX_HISTORY = 200;

export function getActiveMasterTakeId(state: Pick<DAWState, 'tracks' | 'takes'>): string | null {
  const activeBase = state.takes.find((t) => isMasterTargetTake(t) && t.is_active);
  if (activeBase) return activeBase.id;
  const masterTrack = state.tracks.find((t) => t.id === 'master');
  return masterTrack?.activeTakeId ?? null;
}

export function cloneTracksSafe(tracks: DAWTrack[]): DAWTrack[] {
  return tracks.map((t) => {
    const cleanClips = (t.clips ?? []).map(stripClipBuffer);
    return structuredClone({ ...t, clips: cleanClips });
  });
}

export function captureHistorySnapshot(state: DAWState): HistorySnapshot {
  return {
    tracks: cloneTracksSafe(state.tracks),
    localTakes: structuredClone(state.takes.filter((t) => t.id.startsWith('paste-'))),
    bpm: state.bpm,
    originals: mergeIntervals(state.originals),
    selection: state.selection ? { ...state.selection } : null,
    duration: state.duration,
    sectionEdits: structuredClone(state.sectionEdits),
    serverMasterTakeId: getActiveMasterTakeId(state),
    matchTargetLufs: state.matchTargetLufs ?? -14,
    abCompareOriginal: Boolean(state.abCompareOriginal),
    modRoutes: structuredClone(state.modRoutes ?? []),
    automationLanes: structuredClone(state.automationLanes ?? []),
    auxReturns: state.auxReturns ? structuredClone(state.auxReturns) : createDefaultAuxReturns(),
    auxBuses: { ...(state.auxBuses ?? {}) },
    tempoMap: structuredClone(state.tempoMap ?? createDefaultTempoMap(state.bpm)),
    meterMap: structuredClone(state.meterMap ?? createDefaultMeterMap(state.timeSignature)),
    markers: structuredClone(state.markers ?? []),
    vcaGroups: structuredClone(state.vcaGroups ?? createDefaultVcaGroups()),
    modMacros: [...(state.modMacros ?? createDefaultModMacros())] as [number, number, number, number],
    modSources: structuredClone(state.modSources ?? createDefaultModSources()),
    globalModRoutes: structuredClone(state.globalModRoutes ?? []),
    midiMappings: structuredClone(state.midiMappings ?? []),
    metronomeEnabled: Boolean(state.metronomeEnabled),
    countInBars: state.countInBars ?? 0,
    dimSolo: Boolean(state.dimSolo),
    monoMaster: Boolean(state.monoMaster),
    controlRoom: state.controlRoom
      ? structuredClone(state.controlRoom)
      : createDefaultControlRoomState(),
  };
}

export interface HistoryRuntime {
  isApplying: () => boolean;
  runApplying: <T>(fn: () => T) => T;
  runApplyingAsync: <T>(fn: () => Promise<T>) => Promise<T>;
  beginGesture: () => void;
  endGesture: () => boolean;
  isGestureActive: () => boolean;
  hasGestureSnapshot: () => boolean;
  markGestureSnapshot: () => void;
  markSkipNextPassive: () => void;
  consumeSkipNextPassive: () => boolean;
  getLastPassivePushAt: () => number;
  setLastPassivePushAt: (ts: number) => void;
  reset: () => void;
}

export function createHistoryRuntime(): HistoryRuntime {
  let applyingDepth = 0;
  let gestureDepth = 0;
  let gestureHasSnapshot = false;
  let skipNextPassive = false;
  let lastPassivePushAt = 0;

  return {
    isApplying: () => applyingDepth > 0,
    runApplying: <T>(fn: () => T): T => {
      applyingDepth++;
      try {
        return fn();
      } finally {
        applyingDepth = Math.max(0, applyingDepth - 1);
      }
    },
    runApplyingAsync: async <T>(fn: () => Promise<T>): Promise<T> => {
      applyingDepth++;
      try {
        return await fn();
      } finally {
        applyingDepth = Math.max(0, applyingDepth - 1);
      }
    },
    beginGesture: () => {
      if (gestureDepth === 0) {
        gestureHasSnapshot = false;
      }
      gestureDepth++;
    },
    endGesture: () => {
      if (gestureDepth === 0) return false;
      gestureDepth--;
      if (gestureDepth === 0) {
        const had = gestureHasSnapshot;
        gestureHasSnapshot = false;
        return had;
      }
      return false;
    },
    isGestureActive: () => gestureDepth > 0,
    hasGestureSnapshot: () => gestureHasSnapshot,
    markGestureSnapshot: () => {
      gestureHasSnapshot = true;
    },
    markSkipNextPassive: () => {
      skipNextPassive = true;
    },
    consumeSkipNextPassive: () => {
      if (!skipNextPassive) return false;
      skipNextPassive = false;
      return true;
    },
    getLastPassivePushAt: () => lastPassivePushAt,
    setLastPassivePushAt: (ts: number) => {
      lastPassivePushAt = ts;
    },
    reset: () => {
      applyingDepth = 0;
      gestureDepth = 0;
      gestureHasSnapshot = false;
      skipNextPassive = false;
      lastPassivePushAt = 0;
    },
  };
}

function syncLocalSnapshotAfterServerSwitch(
  snap: HistorySnapshot,
  getState: () => DAWState,
  setState: (partial: Partial<DAWState>) => void,
  runtime: HistoryRuntime,
): void {
  const cur = getState();
  const hadLocalPaste =
    cur.tracks.some((t) => t.id.startsWith('paste-')) ||
    cur.takes.some((t) => t.id.startsWith('paste-'));
  const hasLocalPasteRestore = (snap.localTakes?.length ?? 0) > 0;
  const hasSectionEditsRestore = (snap.sectionEdits?.length ?? 0) > 0 || cur.sectionEdits.length > 0;
  if (!hadLocalPaste && !hasLocalPasteRestore && !hasSectionEditsRestore) return;

  runtime.runApplying(() => {
    const localTakes = structuredClone(snap.localTakes ?? []);
    const localIds = new Set(localTakes.map((t) => t.id));
    const restoredLocalTracks = cloneTracksSafe(snap.tracks).filter((t) => localIds.has(t.id));
    for (const stale of cur.tracks) {
      if (stale.id.startsWith('paste-') && !localIds.has(stale.id)) {
        dawEngine.disposeTrack(stale.id);
      }
    }
    const restoredSectionEdits = structuredClone(snap.sectionEdits ?? []);
    const localOriginals = hasLocalPasteRestore
      ? mergeIntervals(snap.originals).filter((r) =>
          restoredLocalTracks.some(
            (t) =>
              !(t.mixer?.muted ?? t.muted) &&
              t.clips.some((c) => c.startTime < r.end && c.startTime + c.duration > r.start),
          ),
        )
      : [];
    const nextTracks = [
      ...cur.tracks.filter((t) => !t.id.startsWith('paste-')),
      ...restoredLocalTracks,
    ];
    setState({
      takes: [...cur.takes.filter((t) => !t.id.startsWith('paste-')), ...localTakes],
      tracks: nextTracks,
      originals: localOriginals,
      sectionEdits: restoredSectionEdits,
    });
    for (const lt of restoredLocalTracks) {
      dawEngine.syncTrackClips(lt);
      dawEngine.updateTrackMixer(lt.id, lt.mixer as any);
    }
    dawEngine.syncOriginals();
    dawEngine.syncSectionEdits(restoredSectionEdits);
    if (
      restoredSectionEdits.some((e) => Boolean(e.sculpt)) ||
      cur.sectionEdits.some((e) => Boolean(e.sculpt))
    ) {
      dawEngine.applyTrackSculpt('master');
    }
  });
}

function clearBothWipKeys(songId: string): void {
  if (!songId) return;
  clearWip(songId);
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(`wip:${songId}`);
      localStorage.removeItem(`rawchunks:wip:${songId}`);
    }
  } catch (err) {
    console.warn('[history] failed to clear localStorage WIP keys:', err);
  }
}

export type HistorySlice = Pick<
  DAWState,
  | 'past'
  | 'future'
  | 'pushHistory'
  | 'recordPassiveHistory'
  | 'clearHistory'
  | 'undo'
  | 'redo'
  | 'revertLastChange'
  | 'revertAllChanges'
>;

export function createHistorySlice(
  runtime: HistoryRuntime,
): StateCreator<DAWState, [], [], HistorySlice> {
  return (set, get) => {
    const stepHistory = (direction: 'undo' | 'redo'): boolean => {
      const state = get();

      // Use Loro's peer-scoped UndoManager exclusively whenever connected in a collaborative room
      // so local undo/redo NEVER falls through to Zustand snapshots or clobbers concurrent remote edits.
      if (roomSync.getStatus() === 'connected') {
        if (roomSync.getRole() === 'viewer') return false;
        const canLoroStep = direction === 'undo' ? dawDoc.canUndo() : dawDoc.canRedo();
        if (!canLoroStep) return false;
        const currentSnap = captureHistorySnapshot(state);
        const stepped = direction === 'undo' ? dawDoc.undo() : dawDoc.redo();
        if (!stepped) return false;
        const rawPast =
          direction === 'undo'
            ? state.past.slice(0, -1)
            : [...state.past.slice(-(MAX_HISTORY - 1)), currentSnap];
        const rawFuture =
          direction === 'undo'
            ? [...state.future.slice(-(MAX_HISTORY - 1)), currentSnap]
            : state.future.slice(0, -1);
        const nextPast = dawDoc.canUndo() ? (rawPast.length > 0 ? rawPast : [currentSnap]) : [];
        const nextFuture = dawDoc.canRedo()
          ? rawFuture.length > 0
            ? rawFuture
            : [currentSnap]
          : [];
        hydrateStoreFromLoro(dawDoc, {
          recordHistory: false,
          historyPatch: { past: nextPast, future: nextFuture },
        });
        return true;
      }

      const sourceStack = direction === 'undo' ? state.past : state.future;
      if (sourceStack.length === 0) return false;

      const targetSnap = sourceStack[sourceStack.length - 1];
      const currentSnap = captureHistorySnapshot(state);
      const nextPast =
        direction === 'undo'
          ? state.past.slice(0, -1)
          : [...state.past.slice(-(MAX_HISTORY - 1)), currentSnap];
      const nextFuture =
        direction === 'undo'
          ? [...state.future.slice(-(MAX_HISTORY - 1)), currentSnap]
          : state.future.slice(0, -1);

      const currentMasterTakeId = getActiveMasterTakeId(state);
      const targetMasterTakeId = targetSnap.serverMasterTakeId ?? null;
      const isServerMasterSwitch = Boolean(
        targetMasterTakeId &&
          currentMasterTakeId &&
          targetMasterTakeId !== currentMasterTakeId &&
          state.takes.some((t) => t.id === targetMasterTakeId),
      );

      if (isServerMasterSwitch && targetMasterTakeId) {
        runtime.runApplying(() => {
          set({ past: nextPast, future: nextFuture });
        });
        void get()
          .activateTake(targetMasterTakeId, 'base', true)
          .then(() => {
            syncLocalSnapshotAfterServerSwitch(targetSnap, get, set, runtime);
          });
        return true;
      }

      runtime.runApplying(() => {
        const serverTakes = state.takes.filter((t) => !t.id.startsWith('paste-'));
        const restoredTakes = [...serverTakes, ...structuredClone(targetSnap.localTakes ?? [])];
        const validTakeIds = new Set(restoredTakes.map((t) => t.id));
        const restoredTracks = cloneTracksSafe(targetSnap.tracks).filter(
          (t) => t.id === 'master' || t.id !== t.activeTakeId || validTakeIds.has(t.id),
        );
        const restoredSectionEdits = structuredClone(targetSnap.sectionEdits ?? []);
        const restoredOriginals = mergeIntervals(targetSnap.originals);
        const restoredModRoutes = structuredClone(targetSnap.modRoutes ?? []);
        const restoredAutomationLanes = structuredClone(targetSnap.automationLanes ?? []);
        const restoredAuxReturns = targetSnap.auxReturns
          ? structuredClone(targetSnap.auxReturns)
          : createDefaultAuxReturns();
        const restoredAuxBuses = targetSnap.auxBuses ? { ...targetSnap.auxBuses } : {};
        const restoredTempoMap = targetSnap.tempoMap
          ? structuredClone(targetSnap.tempoMap)
          : createDefaultTempoMap(targetSnap.bpm);
        const restoredMeterMap = targetSnap.meterMap
          ? structuredClone(targetSnap.meterMap)
          : createDefaultMeterMap(state.timeSignature);
        const restoredMarkers = targetSnap.markers ? structuredClone(targetSnap.markers) : [];
        const restoredVcaGroups = targetSnap.vcaGroups
          ? structuredClone(targetSnap.vcaGroups)
          : createDefaultVcaGroups();
        const restoredModMacros = targetSnap.modMacros
          ? ([...targetSnap.modMacros] as [number, number, number, number])
          : createDefaultModMacros();
        const restoredModSources = targetSnap.modSources
          ? structuredClone(targetSnap.modSources)
          : createDefaultModSources();
        const restoredGlobalModRoutes = targetSnap.globalModRoutes
          ? structuredClone(targetSnap.globalModRoutes)
          : [];
        const restoredMidiMappings =
          targetSnap.midiMappings !== undefined
            ? structuredClone(targetSnap.midiMappings)
            : state.midiMappings;
        const restoredMetronome =
          targetSnap.metronomeEnabled !== undefined
            ? Boolean(targetSnap.metronomeEnabled)
            : state.metronomeEnabled;
        const restoredCountIn =
          targetSnap.countInBars !== undefined ? targetSnap.countInBars : state.countInBars;
        const restoredDimSolo =
          targetSnap.dimSolo !== undefined ? Boolean(targetSnap.dimSolo) : state.dimSolo;
        const restoredMonoMaster =
          targetSnap.monoMaster !== undefined ? Boolean(targetSnap.monoMaster) : state.monoMaster;
        const restoredControlRoom = targetSnap.controlRoom
          ? { ...createDefaultControlRoomState(), ...structuredClone(targetSnap.controlRoom) }
          : state.controlRoom;

        set({
          tracks: restoredTracks,
          takes: restoredTakes,
          bpm: targetSnap.bpm,
          originals: restoredOriginals,
          selection: targetSnap.selection ? { ...targetSnap.selection } : null,
          duration: targetSnap.duration,
          sectionEdits: restoredSectionEdits,
          matchTargetLufs: targetSnap.matchTargetLufs ?? -14,
          abCompareOriginal: Boolean(targetSnap.abCompareOriginal),
          modRoutes: restoredModRoutes,
          automationLanes: restoredAutomationLanes,
          auxReturns: restoredAuxReturns,
          auxBuses: restoredAuxBuses,
          tempoMap: restoredTempoMap,
          meterMap: restoredMeterMap,
          markers: restoredMarkers,
          vcaGroups: restoredVcaGroups,
          modMacros: restoredModMacros,
          modSources: restoredModSources,
          globalModRoutes: restoredGlobalModRoutes,
          midiMappings: restoredMidiMappings,
          metronomeEnabled: restoredMetronome,
          countInBars: restoredCountIn,
          dimSolo: restoredDimSolo,
          monoMaster: restoredMonoMaster,
          controlRoom: restoredControlRoom,
          past: nextPast,
          future: nextFuture,
          anchor: null,
        });

        // Unconditionally sync all tracks (including master.devices, bus, spatial, pitchBlobs) + auxReturns + automation + modRoutes + A/B + WCLAP + Loro
        dawEngine.syncAllTracks(restoredTracks, targetSnap.bpm);
        dawEngine.setTempoMap(restoredTempoMap);
        dawEngine.setMeterMap(restoredMeterMap);
        dawEngine.syncVcaGroups(restoredVcaGroups);
        dawEngine.syncAuxReturns(restoredAuxReturns);
        dawEngine.syncAuxBuses(restoredAuxBuses);
        dawEngine.setMetronome(restoredMetronome);
        dawEngine.setDimSolo(restoredDimSolo);
        dawEngine.updateTrackBus('master', { mono: restoredMonoMaster });
        dawEngine.syncGraph();
        dawEngine.syncOriginals();
        for (const t of restoredTracks) {
          dawEngine.clearAutomation(t.id);
        }
        for (const lane of restoredAutomationLanes) {
          dawEngine.setAutomationLane(lane);
        }
        dawEngine.syncSectionEdits(restoredSectionEdits);
        dawEngine.syncModRoutes(restoredModRoutes, restoredTracks);
        dawEngine.syncGlobalMods(restoredModMacros, restoredModSources, restoredGlobalModRoutes, restoredTracks);
        dawEngine.setAbCompare(Boolean(targetSnap.abCompareOriginal));
        const sculptTrackIds = new Set<string>(['master']);
        for (const t of state.tracks) {
          if (t.type !== 'sequencer' && t.type !== 'pianoroll' && t.type !== 'strudel') {
            sculptTrackIds.add(t.id);
          }
        }
        for (const t of restoredTracks) {
          if (t.type !== 'sequencer' && t.type !== 'pianoroll' && t.type !== 'strudel') {
            sculptTrackIds.add(t.id);
          }
        }
        for (const tid of sculptTrackIds) {
          dawEngine.applyTrackSculpt(tid);
        }
        dawEngine.setMonitorState(restoredControlRoom);
        void wclapHost.hydrateTracks(restoredTracks, restoredAuxReturns, restoredAuxBuses);
        if (roomSync.getStatus() !== 'connected' && roomSync.getRole() !== 'viewer') {
          syncStoreToLoro(direction === 'undo' ? 'local:undo' : 'local:redo', false);
        }
      });
      return true;
    };

    let pendingLoroEditSync = false;

    return {
      past: [],
      future: [],

      pushHistory: () => {
        if (runtime.isGestureActive()) {
          if (runtime.hasGestureSnapshot()) return;
          runtime.markGestureSnapshot();
        }
        const snap = captureHistorySnapshot(get());
        runtime.markSkipNextPassive();
        set((state) => ({
          past: [...state.past.slice(-(MAX_HISTORY - 1)), snap],
          future: [],
        }));
        // Defer Loro sync until after the caller's synchronous Zustand `set(...)` mutation completes.
        if (!runtime.isGestureActive() && roomSync.getRole() !== 'viewer' && !pendingLoroEditSync) {
          pendingLoroEditSync = true;
          queueMicrotask(() => {
            pendingLoroEditSync = false;
            if (!runtime.isApplying() && !isHydratingFromLoro() && roomSync.getRole() !== 'viewer') {
              syncStoreToLoro('local:edit', true);
            }
          });
        }
      },

      recordPassiveHistory: (previous) => {
        if (runtime.isApplying() || runtime.isGestureActive() || isHydratingFromLoro()) return;
        if (runtime.consumeSkipNextPassive()) return;
        const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
        const state = get();
        if (now - runtime.getLastPassivePushAt() > 400 || state.past.length === 0) {
          const snap = captureHistorySnapshot(previous);
          set({
            past: [...state.past.slice(-(MAX_HISTORY - 1)), snap],
            future: [],
          });
          if (roomSync.getRole() !== 'viewer') {
            syncStoreToLoro('local:passive', true);
          }
        } else if (state.future.length > 0) {
          set({ future: [] });
        }
        runtime.setLastPassivePushAt(now);
      },

      clearHistory: () => {
        runtime.reset();
        dawDoc.clearUndoHistory();
        set({ past: [], future: [] });
      },

      undo: () => stepHistory('undo'),
      redo: () => stepHistory('redo'),

      revertLastChange: () => stepHistory('undo'),

      revertAllChanges: async () => {
        const state = get();
        const songId = state.songId;

        clearBothWipKeys(songId);
        if (songId) {
          try {
            await api.fetch(`/api/editing/wip/${encodeURIComponent(songId)}`, { method: 'DELETE' });
          } catch (err) {
            console.warn('[history] failed to clear remote WIP during revert:', err);
          }
        }

        const dur = state.duration > 0 ? state.duration : 60;

        runtime.runApplying(() => {
          for (const t of state.tracks) {
            dawEngine.clearAutomation(t.id);
            if (
              t.type === 'pianoroll' ||
              t.type === 'sequencer' ||
              t.type === 'strudel' ||
              t.type === 'aux' ||
              t.type === 'bus' ||
              t.kind === 'bus' ||
              Boolean(t.instrumentKind) ||
              t.id.startsWith('paste-')
            ) {
              dawEngine.disposeTrack(t.id);
            }
          }

          const cleanTracks: DAWTrack[] = state.tracks
            .filter(
              (t) =>
                t.type !== 'pianoroll' &&
                t.type !== 'sequencer' &&
                t.type !== 'strudel' &&
                t.type !== 'aux' &&
                t.type !== 'bus' &&
                t.kind !== 'bus' &&
                !t.instrumentKind &&
                !t.id.startsWith('paste-'),
            )
            .map((t) => {
              const resetMixer = { volume: 1.0, pan: 0, muted: false, solo: false };
              const resetFx = structuredClone(DEFAULT_FX);
              return {
                ...t,
                volume: 1.0,
                pan: 0,
                muted: false,
                solo: false,
                mixer: resetMixer,
                fx: resetFx,
                devices: [],
                bus: createDefaultBus(),
                spatial: createDefaultSpatial(),
                automationLanes: [],
                modRoutes: [],
                versions: undefined,
                activeVersionId: undefined,
                sequencerVoices: undefined,
                activeVersionTakeId: t.hasOriginalStem ? (t.id === 'master' ? 'MST' : 'ORG') : null,
                sculpt: createDefaultWaveSculpt(),
                clips: t.originalUrl
                  ? [
                      {
                        id: t.id === 'master' ? 'clip-master' : `clip-${t.id}`,
                        name: t.name,
                        url: t.originalUrl,
                        startTime: 0,
                        offset: 0,
                        duration: dur,
                      },
                    ]
                  : t.clips.map((c) => ({ ...c, sculpt: undefined })),
              };
            });

          const cleanTakes = state.takes.filter((tk) => !tk.id.startsWith('paste-'));
          const freshAux = createDefaultAuxReturns();
          const freshTempo = createDefaultTempoMap(get().bpm);
          const freshMeter = createDefaultMeterMap(get().timeSignature);
          const freshVca = createDefaultVcaGroups();
          const freshMacros = createDefaultModMacros();
          const freshSources = createDefaultModSources();

          set({
            tracks: cleanTracks,
            takes: cleanTakes,
            selectedTrackId: 'master',
            selection: null,
            sectionEdits: [],
            originals: [],
            matchTargetLufs: -14,
            abCompareOriginal: false,
            automationLanes: [],
            modRoutes: [],
            auxReturns: freshAux,
            auxBuses: {},
            tempoMap: freshTempo,
            meterMap: freshMeter,
            markers: [],
            vcaGroups: freshVca,
            modMacros: freshMacros,
            modSources: freshSources,
            globalModRoutes: [],
            metronomeEnabled: false,
            dimSolo: false,
            monoMaster: false,
            past: [],
            future: [],
            clipboard: null,
            anchor: null,
          });

          // Unconditionally sync engine even when devices === []
          wclapHost.destroyAll();
          dawEngine.syncAllTracks(cleanTracks, get().bpm);
          dawEngine.setTempoMap(freshTempo);
          dawEngine.setMeterMap(freshMeter);
          dawEngine.syncVcaGroups(freshVca);
          dawEngine.syncAuxReturns(freshAux);
          dawEngine.syncAuxBuses({});
          dawEngine.setMetronome(false);
          dawEngine.syncSectionEdits([]);
          dawEngine.syncModRoutes([], cleanTracks);
          dawEngine.clearGlobalMods();
          dawEngine.setAbCompare(false);
          for (const t of cleanTracks) {
            dawEngine.applyTrackSculpt(t.id);
          }
          dawEngine.syncGraph();
          dawEngine.syncOriginals();
          if (roomSync.getRole() !== 'viewer') {
            syncStoreToLoro('local:revert', false);
          }
        });
      },
    };
  };
}
