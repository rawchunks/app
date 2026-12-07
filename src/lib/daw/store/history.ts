import type { StateCreator } from 'zustand';
import { dawEngine } from '../engine';
import { stripClipBuffer } from '../clips';
import { isMasterTargetTake } from '../takes';
import {
  mergeIntervals,
  type DAWState,
  type DAWTrack,
  type HistorySnapshot,
} from '../types';

export const MAX_HISTORY = 30;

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
  };
}

export interface HistoryRuntime {
  isApplying: () => boolean;
  runApplying: <T>(fn: () => T) => T;
  runApplyingAsync: <T>(fn: () => Promise<T>) => Promise<T>;
  markSkipNextPassive: () => void;
  consumeSkipNextPassive: () => boolean;
  getLastPassivePushAt: () => number;
  setLastPassivePushAt: (ts: number) => void;
  reset: () => void;
}

export function createHistoryRuntime(): HistoryRuntime {
  let applyingDepth = 0;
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

export type HistorySlice = Pick<
  DAWState,
  'past' | 'future' | 'pushHistory' | 'recordPassiveHistory' | 'clearHistory' | 'undo' | 'redo'
>;

export function createHistorySlice(
  runtime: HistoryRuntime,
): StateCreator<DAWState, [], [], HistorySlice> {
  return (set, get) => {
    const stepHistory = (direction: 'undo' | 'redo'): boolean => {
      const state = get();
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
        set({
          tracks: restoredTracks,
          takes: restoredTakes,
          bpm: targetSnap.bpm,
          originals: restoredOriginals,
          selection: targetSnap.selection ? { ...targetSnap.selection } : null,
          duration: targetSnap.duration,
          sectionEdits: restoredSectionEdits,
          past: nextPast,
          future: nextFuture,
          anchor: null,
        });
        dawEngine.syncAllTracks(restoredTracks, targetSnap.bpm);
        dawEngine.syncOriginals();
        dawEngine.syncSectionEdits(restoredSectionEdits);
        dawEngine.applyTrackSculpt('master');
      });
      return true;
    };

    return {
      past: [],
      future: [],

      pushHistory: () => {
        const snap = captureHistorySnapshot(get());
        runtime.markSkipNextPassive();
        set((state) => ({
          past: [...state.past.slice(-(MAX_HISTORY - 1)), snap],
          future: [],
        }));
      },

      recordPassiveHistory: (previous) => {
        if (runtime.isApplying()) return;
        if (runtime.consumeSkipNextPassive()) return;
        const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
        const state = get();
        if (now - runtime.getLastPassivePushAt() > 400 || state.past.length === 0) {
          const snap = captureHistorySnapshot(previous);
          set({
            past: [...state.past.slice(-(MAX_HISTORY - 1)), snap],
            future: [],
          });
        } else if (state.future.length > 0) {
          set({ future: [] });
        }
        runtime.setLastPassivePushAt(now);
      },

      clearHistory: () => {
        runtime.reset();
        set({ past: [], future: [] });
      },

      undo: () => stepHistory('undo'),
      redo: () => stepHistory('redo'),
    };
  };
}
