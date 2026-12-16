import type { StateCreator } from 'zustand';
import { dawEngine } from '../engine';
import { wclapHost } from '../wclap';
import {
  DEFAULT_FX,
  createDefaultBus,
  createDefaultSpatial,
  createDefaultWaveSculpt,
  isIdentityWaveSculpt,
  isMasterLocallyModified,
  isSectionEditModified,
  type DAWClip,
  type DAWState,
  type DAWTrack,
  type DSPFxConfig,
  type SectionEditRegion,
  type WaveSculptState,
} from '../types';

let sectionEditSeq = 0;

function nextSectionId(): string {
  sectionEditSeq += 1;
  return `sec-${Date.now().toString(36)}-${sectionEditSeq}`;
}

export function createDefaultSectionEdit(
  region: { start: number; end: number },
  id?: string,
): SectionEditRegion {
  return {
    id: id ?? nextSectionId(),
    region: {
      start: Number(Math.max(0, region.start).toFixed(3)),
      end: Number(Math.max(region.start, region.end).toFixed(3)),
    },
    volume: 1.0,
    pan: 0,
    fx: structuredClone(DEFAULT_FX),
  };
}

export function normalizeSectionEdits(raw: unknown, filterModified = false): SectionEditRegion[] {
  if (!Array.isArray(raw)) return [];
  const list: SectionEditRegion[] = raw
    .filter(
      (item: any) =>
        item &&
        typeof item === 'object' &&
        item.region &&
        typeof item.region.start === 'number' &&
        typeof item.region.end === 'number' &&
        item.region.end > item.region.start + 0.01,
    )
    .map((item: any) => ({
      id: typeof item.id === 'string' && item.id ? item.id : nextSectionId(),
      region: { start: item.region.start, end: item.region.end },
      volume: typeof item.volume === 'number' ? item.volume : 1.0,
      pan: typeof item.pan === 'number' ? item.pan : 0,
      fx: item.fx ? structuredClone({ ...DEFAULT_FX, ...item.fx }) : structuredClone(DEFAULT_FX),
      ...(item.sculpt ? { sculpt: structuredClone(item.sculpt) } : {}),
    }));
  const filtered = filterModified ? list.filter((entry) => isSectionEditModified(entry)) : list;
  return filtered.sort((a, b) => a.region.start - b.region.start);
}

export function trimSectionEditsForRange(
  sectionEdits: SectionEditRegion[],
  cutStart: number,
  cutEnd: number,
  duration: number,
): SectionEditRegion[] {
  if (cutEnd <= cutStart + 0.01 || sectionEdits.length === 0) return sectionEdits;
  const dur = duration > 0 ? duration : 60;
  const result: SectionEditRegion[] = [];
  for (const edit of sectionEdits) {
    const { start, end } = edit.region;
    if (end <= cutStart + 0.01 || start >= cutEnd - 0.01) {
      result.push(edit);
      continue;
    }
    if (start < cutStart - 0.05) {
      const leftRegion = { start, end: Number(cutStart.toFixed(3)) };
      const leftSculpt = edit.sculpt
        ? {
            ...structuredClone(edit.sculpt),
            region: [
              Math.max(0, Math.min(1, leftRegion.start / dur)),
              Math.max(0, Math.min(1, leftRegion.end / dur)),
            ] as [number, number],
          }
        : undefined;
      result.push({
        ...structuredClone(edit),
        region: leftRegion,
        ...(leftSculpt ? { sculpt: leftSculpt } : {}),
      });
    }
    if (end > cutEnd + 0.05) {
      const rightRegion = { start: Number(cutEnd.toFixed(3)), end };
      const rightSculpt = edit.sculpt
        ? {
            ...structuredClone(edit.sculpt),
            region: [
              Math.max(0, Math.min(1, rightRegion.start / dur)),
              Math.max(0, Math.min(1, rightRegion.end / dur)),
            ] as [number, number],
          }
        : undefined;
      result.push({
        ...structuredClone(edit),
        id: nextSectionId(),
        region: rightRegion,
        ...(rightSculpt ? { sculpt: rightSculpt } : {}),
      });
    }
  }
  return result.sort((a, b) => a.region.start - b.region.start);
}

export function upsertSectionEdit(
  sectionEdits: SectionEditRegion[],
  selection: { start: number; end: number },
  duration: number,
  updater: (base: SectionEditRegion) => SectionEditRegion,
): SectionEditRegion[] {
  const start = Number(Math.max(0, selection.start).toFixed(3));
  const end = Number(Math.max(start, selection.end).toFixed(3));
  if (end <= start + 0.01) return sectionEdits;
  const dur = duration > 0 ? duration : 60;

  const exactIdx = sectionEdits.findIndex(
    (e) => Math.abs(e.region.start - start) <= 0.05 && Math.abs(e.region.end - end) <= 0.05,
  );
  if (exactIdx >= 0) {
    const existing = structuredClone(sectionEdits[exactIdx]);
    const updated = updater({
      ...existing,
      region: { start, end },
    });
    const next = [...sectionEdits];
    if (isSectionEditModified(updated)) {
      next[exactIdx] = updated;
    } else {
      next.splice(exactIdx, 1);
    }
    return next.sort((a, b) => a.region.start - b.region.start);
  }

  const enclosing = sectionEdits.find(
    (e) => e.region.start <= start + 0.05 && e.region.end >= end - 0.05,
  );
  const seedBase: SectionEditRegion = enclosing
    ? (() => {
        const cloned = structuredClone(enclosing);
        return {
          ...cloned,
          id: nextSectionId(),
          region: { start, end },
          ...(cloned.sculpt
            ? {
                sculpt: {
                  ...cloned.sculpt,
                  region: [
                    Math.max(0, Math.min(1, start / dur)),
                    Math.max(0, Math.min(1, end / dur)),
                  ] as [number, number],
                },
              }
            : {}),
        };
      })()
    : createDefaultSectionEdit({ start, end });

  const updated = updater(seedBase);
  const trimmed = trimSectionEditsForRange(sectionEdits, start, end, dur);
  if (isSectionEditModified(updated)) {
    trimmed.push(updated);
  }
  return trimmed.sort((a, b) => a.region.start - b.region.start);
}

export type SectionsSlice = Pick<
  DAWState,
  | 'sectionEdits'
  | 'updateSectionMixer'
  | 'updateSectionFx'
  | 'updateSectionSculpt'
  | 'resetSectionEdit'
  | 'resetMasterEdits'
>;

export const createSectionsSlice: StateCreator<DAWState, [], [], SectionsSlice> = (set, get) => ({
  sectionEdits: [],

  updateSectionMixer: (partial) => {
    const state = get();
    const region = state.selection;
    if (!region || region.end <= region.start + 0.01) return;
    const nextEdits = upsertSectionEdit(state.sectionEdits, region, state.duration, (base) => {
      const nextVolume =
        partial.volume !== undefined
          ? Math.max(0, Math.min(2.0, Number(partial.volume.toFixed(3))))
          : base.volume;
      const nextPan =
        partial.pan !== undefined
          ? Math.max(-1, Math.min(1, Number(partial.pan.toFixed(3))))
          : base.pan;
      return {
        ...base,
        region: { start: region.start, end: region.end },
        volume: nextVolume,
        pan: nextPan,
      };
    });
    set({ sectionEdits: nextEdits });
    dawEngine.syncSectionEdits(nextEdits);
  },

  updateSectionFx: (fxKey, partial) => {
    const state = get();
    const region = state.selection;
    if (!region || region.end <= region.start + 0.01) return;
    const nextEdits = upsertSectionEdit(state.sectionEdits, region, state.duration, (base) => {
      const currentFxObj = base.fx[fxKey] || DEFAULT_FX[fxKey];
      const nextFx: DSPFxConfig = {
        ...base.fx,
        [fxKey]: {
          ...currentFxObj,
          ...partial,
        },
      };
      return {
        ...base,
        region: { start: region.start, end: region.end },
        fx: nextFx,
      };
    });
    set({ sectionEdits: nextEdits });
    dawEngine.syncSectionEdits(nextEdits);
  },

  updateSectionSculpt: (updater) => {
    const state = get();
    const region = state.selection;
    if (!region || region.end <= region.start + 0.01) return;
    const dur = state.duration > 0 ? state.duration : 60;
    const normRegion: [number, number] = [
      Math.max(0, Math.min(1, region.start / dur)),
      Math.max(0, Math.min(1, region.end / dur)),
    ];
    const nextEdits = upsertSectionEdit(state.sectionEdits, region, state.duration, (base) => {
      const prevSculpt = base.sculpt ?? createDefaultWaveSculpt();
      const patch = typeof updater === 'function' ? updater(prevSculpt) : updater;
      const rawAnchors = patch.anchors ?? patch.granularAnchors;
      const nextAnchors = rawAnchors
        ? [...rawAnchors].sort((a, b) => a.position - b.position)
        : (prevSculpt.anchors ?? prevSculpt.granularAnchors ?? []);
      const nextSculpt: WaveSculptState = {
        ...prevSculpt,
        ...patch,
        region: normRegion,
        nodes: patch.nodes ? [...patch.nodes].sort((a, b) => a.position - b.position) : prevSculpt.nodes,
        anchors: nextAnchors,
        granularAnchors: nextAnchors,
      };
      return {
        ...base,
        region: { start: region.start, end: region.end },
        sculpt: isIdentityWaveSculpt(nextSculpt) ? undefined : nextSculpt,
      };
    });
    set({ sectionEdits: nextEdits });
    dawEngine.syncSectionEdits(nextEdits);
    dawEngine.applyTrackSculpt('master', undefined, normRegion);
  },

  resetSectionEdit: (region) => {
    const state = get();
    if (region && region.end > region.start + 0.01) {
      const affected = state.sectionEdits.filter(
        (e) => e.region.end > region.start + 0.01 && e.region.start < region.end - 0.01,
      );
      if (affected.length === 0) return;
      if (affected.some((e) => isSectionEditModified(e))) {
        state.pushHistory();
      }
      const hadSculpt = affected.some((e) => Boolean(e.sculpt && !isIdentityWaveSculpt(e.sculpt)));
      const nextEdits = trimSectionEditsForRange(state.sectionEdits, region.start, region.end, state.duration);
      set({ sectionEdits: nextEdits });
      dawEngine.syncSectionEdits(nextEdits);
      if (hadSculpt) {
        dawEngine.applyTrackSculpt('master');
      }
      return;
    }
    if (state.sectionEdits.some((e) => isSectionEditModified(e))) {
      state.pushHistory();
    }
    const hadSculpt = state.sectionEdits.some((e) => Boolean(e.sculpt && !isIdentityWaveSculpt(e.sculpt)));
    set({ sectionEdits: [] });
    dawEngine.syncSectionEdits([]);
    if (hadSculpt) {
      dawEngine.applyTrackSculpt('master');
    }
  },

  resetMasterEdits: () => {
    const state = get();
    if (!isMasterLocallyModified(state)) return;
    state.pushHistory();
    const dur = state.duration > 0 ? state.duration : 60;
    const resetMixer = { volume: 1.0, pan: 0, muted: false, solo: false };
    const resetFx: DSPFxConfig = structuredClone(DEFAULT_FX);
    const resetBus = createDefaultBus();
    const resetSpatial = createDefaultSpatial();
    let nextMasterTrack: DAWTrack | undefined;
    const nextTracks = state.tracks.map((t) => {
      if (t.id !== 'master') return t;
      const baseUrl = t.originalUrl || state.originalMasterUrl || t.clips[0]?.url || '';
      const cleanClips: DAWClip[] = baseUrl
        ? [{ id: 'clip-master', name: 'Master Output', url: baseUrl, startTime: 0, offset: 0, duration: dur }]
        : t.clips.map((c) => ({ ...c, sculpt: undefined }));
      nextMasterTrack = {
        ...t,
        volume: 1.0,
        pan: 0,
        muted: false,
        solo: false,
        mixer: resetMixer,
        fx: resetFx,
        devices: [],
        bus: resetBus,
        spatial: resetSpatial,
        sculpt: createDefaultWaveSculpt(),
        takeLanes: [],
        takeLanesExpanded: false,
        clips: cleanClips,
      };
      return nextMasterTrack;
    });
    const nextOriginals = state.originals.filter((region) =>
      state.tracks.some(
        (t) =>
          t.id !== 'master' &&
          Boolean(t.activeTakeId) &&
          !(t.mixer?.muted ?? t.muted) &&
          t.mounted !== false &&
          t.clips.some((c) => c.startTime < region.end && c.startTime + c.duration > region.start),
      ),
    );
    const nextAutomationLanes = state.automationLanes.filter((lane) => lane.trackId !== 'master');
    set({
      tracks: nextTracks,
      sectionEdits: [],
      originals: nextOriginals,
      automationLanes: nextAutomationLanes,
    });
    dawEngine.syncSectionEdits([]);
    dawEngine.clearAutomation('master');
    if (nextMasterTrack) {
      wclapHost.destroyTrack('master');
      dawEngine.syncTrackClips(nextMasterTrack);
      dawEngine.updateTrackFx('master', resetFx);
      dawEngine.updateTrackDevices('master', []);
      dawEngine.updateTrackBus('master', resetBus);
      dawEngine.updateTrackSpatial('master', resetSpatial);
      dawEngine.updateTrackMixer('master', resetMixer);
      dawEngine.applyTrackSculpt('master');
    }
    dawEngine.syncOriginals();
  },
});
