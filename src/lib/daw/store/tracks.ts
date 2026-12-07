import type { StateCreator } from 'zustand';
import { dirtyRange as computeSculptDirtyRange } from '../../audio/sculpt';
import { dawEngine } from '../engine';
import { buildPastedLayerClips, carveClips, copyClipsInRange } from '../clips';
import { getStemColor } from '../palette';
import { isMasterTargetTake } from '../takes';
import {
  DEFAULT_BUS,
  DEFAULT_FX,
  DEFAULT_SPATIAL,
  createDefaultBus,
  createDefaultDevice,
  createDefaultSpatial,
  createDefaultWaveSculpt,
  isDrumStem,
  isIdentityWaveSculpt,
  isTrackSynthModified,
  type AutomationLane,
  type DAWState,
  type DAWTrack,
  type ModRoute,
  type SequencerVoice,
  type SynthTrackVersion,
  type Take,
  type WaveSculptState,
} from '../types';
import { trimSectionEditsForRange } from './sections';
import { DEFAULT_SEQUENCER_VOICES } from './synths';

const PASTE_LAYER_COLORS = ['#ff00a0', '#00ccff', '#ffaa00', '#c084fc', '#00ff41'] as const;
let pasteLayerSeq = 0;

export type InstrumentTrackKind = 'pianoroll' | 'sequencer' | 'strudel' | 'sample';

/**
 * Pure read-only lookup for an existing canonical instrument/sampler track.
 * Use in UI modals (`Keys`, `Drums`, `Sampler`, `Code`) during preview/audition so
 * opening or previewing NEVER eagerly mutates `useDawStore.tracks`.
 */
export function findInstrumentTrack(
  tracks: readonly DAWTrack[],
  type: InstrumentTrackKind,
): DAWTrack | undefined {
  if (type === 'sequencer') {
    return tracks.find((t) => t.type === 'sequencer' || isDrumStem(t));
  }
  if (type === 'sample') {
    return tracks.find((t) => t.type === 'sample' && !t.activeTakeId);
  }
  return tracks.find((t) => t.type === type);
}

/**
 * Returns true iff an instrument/sampler track contains actual committed musical content
 * (notes, active drum steps, non-empty pattern code, or audio clips).
 */
export function hasInstrumentContent(track?: DAWTrack | null): boolean {
  if (!track) return false;
  if (track.type === 'pianoroll' || track.type === 'sequencer' || track.type === 'strudel') {
    return isTrackSynthModified(track);
  }
  if (track.type === 'sample') {
    return track.clips.length > 0;
  }
  return track.clips.length > 0 || isTrackSynthModified(track);
}

/**
 * Materializes a canonical instrument/sampler track ONLY when the user commits real content
 * (first note, drum step, non-empty code pattern, or imported sample slice).
 */
export function ensureInstrumentTrackOnCommit(
  state: Pick<DAWState, 'tracks' | 'addTrack'>,
  type: InstrumentTrackKind,
  name?: string,
): DAWTrack {
  const existing = findInstrumentTrack(state.tracks, type);
  if (existing) return existing;
  return state.addTrack(type, name, { openModal: false });
}

export function formatLayerDisplayName(layerName: string): string {
  return layerName
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

export function consolidateCanonicalTracks(tracks: DAWTrack[], resetSynthMount = false): DAWTrack[] {
  const result: DAWTrack[] = [];
  const drumStemIdx = tracks.findIndex((t) => isDrumStem(t));
  const seqTracks = tracks.filter((t) => t.type === 'sequencer');

  const mergeVersionLists = (
    a: SynthTrackVersion[] | undefined,
    b: SynthTrackVersion[] | undefined,
  ): SynthTrackVersion[] => {
    const map = new Map<string, SynthTrackVersion>();
    for (const v of a ?? []) map.set(v.id, v);
    for (const v of b ?? []) {
      if (!map.has(v.id)) map.set(v.id, v);
    }
    return Array.from(map.values()).map((v, idx) => ({
      ...v,
      versionNumber: idx + 1,
      number: idx + 1,
    }));
  };

  let mergedSeqVersions: SynthTrackVersion[] = [];
  let mergedSeqVoices: SequencerVoice[] | undefined;
  let mergedSeqActiveVerId: string | undefined;

  if (drumStemIdx >= 0 && seqTracks.length > 0) {
    for (const st of seqTracks) {
      const stVers =
        st.versions && st.versions.length > 0
          ? st.versions
          : st.sequencerVoices
            ? [
                {
                  id: 'ver-sequencer-1',
                  versionNumber: 1,
                  number: 1,
                  createdAt: new Date().toISOString(),
                  sequencerVoices: st.sequencerVoices,
                },
              ]
            : [];
      mergedSeqVersions = mergeVersionLists(mergedSeqVersions, stVers);
      if (st.sequencerVoices) mergedSeqVoices = st.sequencerVoices;
      if (st.activeVersionId) mergedSeqActiveVerId = st.activeVersionId;
      dawEngine.disposeTrack(st.id);
    }
  }

  const seenSynthType = new Map<string, number>();
  const seenStemCategory = new Map<string, number>();
  const canonicalStemCategories = new Set(['vocals', 'drums', 'bass', 'other', 'instrumental']);

  for (let i = 0; i < tracks.length; i++) {
    const t = tracks[i];
    if (drumStemIdx >= 0 && t.type === 'sequencer') {
      continue;
    }
    if (i === drumStemIdx && seqTracks.length > 0) {
      const combinedVersions = mergeVersionLists(t.versions, mergedSeqVersions);
      const keepOnOrg = resetSynthMount || !t.activeVersionId;
      seenStemCategory.set('drums', result.length);
      result.push({
        ...t,
        versions: combinedVersions.length > 0 ? combinedVersions : t.versions,
        sequencerVoices: t.sequencerVoices ?? mergedSeqVoices,
        activeVersionId: keepOnOrg ? undefined : (t.activeVersionId ?? mergedSeqActiveVerId),
        activeVersionTakeId: keepOnOrg
          ? t.activeVersionTakeId && !t.activeVersionTakeId.startsWith('ver-')
            ? t.activeVersionTakeId
            : combinedVersions.length > 0
              ? 'ORG'
              : null
          : (t.activeVersionTakeId ?? mergedSeqActiveVerId ?? null),
      });
      continue;
    }

    if (t.id !== 'master' && t.id !== t.activeTakeId && (t.type === 'stem' || t.type === 'sample')) {
      const cat = (t.stemType || t.layerName || t.name || '').toLowerCase().trim();
      const normCat = cat.includes('drum') ? 'drums' : cat;
      if (canonicalStemCategories.has(normCat)) {
        const prevStemIdx = seenStemCategory.get(normCat);
        if (prevStemIdx !== undefined) {
          const prev = result[prevStemIdx];
          if (t.versions?.length) {
            const combined = mergeVersionLists(prev.versions, t.versions);
            result[prevStemIdx] = {
              ...prev,
              versions: combined,
              sequencerVoices: prev.sequencerVoices ?? t.sequencerVoices,
            };
          }
          if (prev.id !== t.id) dawEngine.disposeTrack(t.id);
          continue;
        }
        seenStemCategory.set(normCat, result.length);
      }
    }

    if (t.type === 'pianoroll' || t.type === 'sequencer' || t.type === 'strudel') {
      if (resetSynthMount && !isTrackSynthModified(t)) {
        dawEngine.disposeTrack(t.id);
        continue;
      }
      const baseVersions: SynthTrackVersion[] =
        t.versions && t.versions.length > 0
          ? t.versions
          : [
              {
                id: `ver-${t.type}-1`,
                versionNumber: 1,
                number: 1,
                createdAt: new Date().toISOString(),
                sequencerVoices: t.sequencerVoices,
                pianoRollNotes: t.pianoRollNotes,
                strudelCode: t.strudelCode,
              },
            ];

      const prevIdx = seenSynthType.get(t.type);
      if (prevIdx !== undefined) {
        const prev = result[prevIdx];
        const combined = mergeVersionLists(prev.versions, baseVersions);
        if (prev.id !== t.id) dawEngine.disposeTrack(t.id);
        result[prevIdx] = {
          ...prev,
          versions: combined,
          activeVersionId: prev.activeVersionId || combined[combined.length - 1]?.id,
        };
        continue;
      }

      const normalized: DAWTrack = {
        ...t,
        id: t.id.startsWith('synth-') ? t.id : `synth-${t.type}`,
        name: t.type === 'pianoroll' ? 'Keys' : t.type === 'sequencer' ? 'Drums' : 'Code',
        versions: baseVersions,
        activeVersionId: t.activeVersionId || baseVersions[baseVersions.length - 1].id,
        ...(resetSynthMount
          ? {
              mounted: false,
              isWip: true,
              muted: true,
              solo: false,
              mixer: {
                volume: t.mixer?.volume ?? t.volume ?? 1.0,
                pan: t.mixer?.pan ?? t.pan ?? 0,
                muted: true,
                solo: false,
              },
            }
          : {}),
      };
      seenSynthType.set(t.type, result.length);
      result.push(normalized);
      continue;
    }

    if (resetSynthMount && t.type === 'sample' && !t.activeTakeId && t.clips.length === 0) {
      dawEngine.disposeTrack(t.id);
      continue;
    }

    result.push(t);
  }

  return result;
}

function applySculptPatch(
  base: WaveSculptState,
  updater: Partial<WaveSculptState> | ((prev: WaveSculptState) => WaveSculptState),
): { next: WaveSculptState; range?: [number, number] } {
  const patch = typeof updater === 'function' ? updater(base) : updater;
  const next: WaveSculptState = {
    ...base,
    ...patch,
    nodes: patch.nodes ? [...patch.nodes].sort((a, b) => a.position - b.position) : base.nodes,
    anchors: patch.anchors ? [...patch.anchors].sort((a, b) => a.position - b.position) : base.anchors,
  };
  const range = patch.anchors ? computeSculptDirtyRange(base, next) : undefined;
  return { next, range };
}

export type TracksSlice = Pick<
  DAWState,
  | 'tracks'
  | 'selectedTrackId'
  | 'legoContextTrackIds'
  | 'clipboard'
  | 'modRoutes'
  | 'automationLanes'
  | 'setSelectedTrackId'
  | 'setTracks'
  | 'addTrack'
  | 'removeTrack'
  | 'toggleTrackMounted'
  | 'updateTrackMixer'
  | 'updateTrackFx'
  | 'setTrackDevices'
  | 'addTrackDevice'
  | 'updateTrackDevice'
  | 'removeTrackDevice'
  | 'reorderTrackDevices'
  | 'updateTrackBus'
  | 'updateTrackSpatial'
  | 'clearAllSolos'
  | 'setModRoutes'
  | 'addModRoute'
  | 'removeModRoute'
  | 'upsertAutomationLane'
  | 'setAutomationPoint'
  | 'removeAutomationPoint'
  | 'setAutomationLaneMode'
  | 'setAutomationTrim'
  | 'addClip'
  | 'updateClip'
  | 'removeClip'
  | 'updateTrackSculpt'
  | 'updateClipSculpt'
  | 'resetTrackSculpt'
  | 'carveSelection'
  | 'copySelection'
  | 'cutSelection'
  | 'pasteClipboard'
  | 'moveClip'
  | 'toggleLegoContext'
>;

export const createTracksSlice: StateCreator<DAWState, [], [], TracksSlice> = (set, get) => {
  const carveRange = (trackId: string | undefined, copyToClipboard: boolean): boolean => {
    const state = get();
    const sel = state.selection;
    if (!sel || sel.end <= sel.start + 0.01) return false;
    const targetId = trackId || state.selectedTrackId || 'master';
    const targetTrack = state.tracks.find((t) => t.id === targetId);
    if (!targetTrack || targetTrack.clips.length === 0) return false;

    const copied = copyToClipboard ? copyClipsInRange(targetId, targetTrack.clips, sel.start, sel.end) : null;
    const carved = carveClips(targetTrack.clips, sel.start, sel.end);
    const nextSectionEdits =
      targetId === 'master'
        ? trimSectionEditsForRange(state.sectionEdits, sel.start, sel.end, state.duration)
        : state.sectionEdits;
    state.pushHistory();
    set((s) => ({
      ...(copyToClipboard ? { clipboard: copied ?? s.clipboard } : {}),
      tracks: s.tracks.map((t) => (t.id === targetId ? { ...t, clips: carved } : t)),
      selection: null,
      sectionEdits: nextSectionEdits,
      playhead: sel.start,
      anchor: null,
    }));
    if (targetId === 'master') {
      dawEngine.syncSectionEdits(nextSectionEdits);
    }
    const updated = get().tracks.find((t) => t.id === targetId);
    if (updated) {
      dawEngine.syncTrackClips(updated);
      dawEngine.updateTrackMixer(updated.id);
    }
    dawEngine.seek(sel.start);
    return true;
  };

  return {
    tracks: [],
    selectedTrackId: 'master',
    legoContextTrackIds: [],
    clipboard: null,
    modRoutes: [],
    automationLanes: [],

    setSelectedTrackId: (selectedTrackId) => set({ selectedTrackId }),
    setTracks: (tracks) => set({ tracks }),

    carveSelection: (trackId) => carveRange(trackId, false),

    copySelection: (trackId) => {
      const state = get();
      const sel = state.selection;
      if (!sel || sel.end <= sel.start + 0.01) return false;
      const targetId = trackId || state.selectedTrackId || 'master';
      const targetTrack = state.tracks.find((t) => t.id === targetId);
      if (!targetTrack || targetTrack.clips.length === 0) return false;

      const copied = copyClipsInRange(targetId, targetTrack.clips, sel.start, sel.end);
      if (!copied) return false;
      set({ clipboard: copied, anchor: null });
      return true;
    },

    cutSelection: (trackId) => carveRange(trackId, true),

    pasteClipboard: (targetTime, _trackId, _overlay = true) => {
      const state = get();
      const clipData = state.clipboard;
      if (!clipData || clipData.clips.length === 0) return false;

      const pasteAt = Math.max(
        0,
        targetTime !== undefined
          ? targetTime
          : state.anchor !== null
            ? state.anchor
            : state.selection
              ? state.selection.start
              : state.playhead,
      );
      const pastedClips = buildPastedLayerClips(clipData, pasteAt);
      const pasteEnd = Number((pasteAt + clipData.duration).toFixed(4));
      const firstClip = pastedClips[0];
      if (!firstClip) return false;

      const existingPasteCount = state.takes.filter((t) => t.id.startsWith('paste-')).length;
      pasteLayerSeq += 1;
      const nextTakeNumber = Math.max(0, ...state.takes.map((t) => Number(t.take_number) || 0)) + 1;
      const layerId = `paste-${Date.now().toString(36)}-${pasteLayerSeq}`;
      const layerColor = PASTE_LAYER_COLORS[existingPasteCount % PASTE_LAYER_COLORS.length];

      const newTake: Take = {
        id: layerId,
        song_id: state.songId,
        take_number: nextTakeNumber,
        model: 'sample',
        task: 'sample' as Take['task'],
        url: firstClip.url,
        is_active: false,
        created_at: new Date().toISOString(),
        editing_start: pasteAt,
        editing_end: pasteEnd,
        provenance: {
          target: 'master',
          region: { start: pasteAt, end: pasteEnd },
          audioOffset: firstClip.offset,
        },
      };

      const newTrack: DAWTrack = {
        id: layerId,
        activeTakeId: layerId,
        name: `Take #${nextTakeNumber}`,
        type: 'sample',
        color: layerColor,
        volume: 1,
        pan: 0,
        muted: false,
        solo: false,
        mounted: true,
        mixer: { volume: 1, pan: 0, muted: false, solo: false },
        clips: pastedClips,
        fx: structuredClone(DEFAULT_FX),
      };

      state.pushHistory();
      set((s) => ({
        takes: [...s.takes, newTake],
        tracks: [...s.tracks, newTrack],
        selection: { start: Number(pasteAt.toFixed(3)), end: Number(pasteEnd.toFixed(3)) },
        playhead: pasteAt,
        anchor: null,
      }));
      dawEngine.syncTrackClips(newTrack);
      dawEngine.updateTrackMixer(newTrack.id, newTrack.mixer as any);
      dawEngine.seek(pasteAt);
      return true;
    },

    moveClip: (trackId, clipId, newStartTime) => {
      const state = get();
      const targetTrack = state.tracks.find((t) => t.id === trackId);
      const targetClip = targetTrack?.clips.find((c) => c.id === clipId);
      if (!targetTrack || !targetClip || !Number.isFinite(newStartTime)) return;
      const nextStart = Math.max(0, Number(newStartTime.toFixed(4)));
      if (Math.abs(nextStart - targetClip.startTime) < 0.005) return;

      state.pushHistory();
      set((s) => ({
        tracks: s.tracks.map((t) =>
          t.id === trackId
            ? {
                ...t,
                clips: t.clips
                  .map((c) => (c.id === clipId ? { ...c, startTime: nextStart } : c))
                  .sort((a, b) => a.startTime - b.startTime),
              }
            : t,
        ),
      }));
      dawEngine.updateClipTransport(trackId, clipId, nextStart, targetClip.offset, targetClip.duration);
      if (trackId === 'master') {
        dawEngine.syncOriginals();
      }
    },

    addTrack: (type, name, options) => {
      const isInstrumentModalTrack = type === 'sequencer' || type === 'pianoroll' || type === 'strudel';
      const shouldAutoOpenModal =
        options?.openModal !== undefined ? options.openModal : type === 'sequencer' || type === 'pianoroll';
      if (isInstrumentModalTrack) {
        const existing =
          type === 'sequencer'
            ? get().tracks.find((t) => t.type === 'sequencer' || isDrumStem(t))
            : get().tracks.find((t) => t.type === type);
        if (existing) {
          get().addSynthVersion(existing.id);
          set((state) => ({
            selectedTrackId: existing.id,
            activeView: type,
            pendingModalTrackId: shouldAutoOpenModal ? existing.id : state.pendingModalTrackId,
          }));
          return get().tracks.find((t) => t.id === existing.id) || existing;
        }
      }

      const canonicalName =
        name ||
        (type === 'pianoroll'
          ? 'Keys'
          : type === 'sequencer'
            ? 'Drums'
            : type === 'strudel'
              ? 'Code'
              : `${type.toUpperCase()} ${get().tracks.length + 1}`);

      const id = isInstrumentModalTrack
        ? `synth-${type}`
        : `track-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

      const trackColor = isInstrumentModalTrack
        ? getStemColor(type)
        : name
          ? getStemColor(name)
          : getStemColor(type);

      const initialVoices = type === 'sequencer' ? structuredClone(DEFAULT_SEQUENCER_VOICES) : undefined;
      const initialNotes = type === 'pianoroll' ? [] : undefined;
      const initialCode = type === 'strudel' ? '' : undefined;
      const initialVersionId = `ver-${type}-1`;
      const initialVersions: SynthTrackVersion[] | undefined = isInstrumentModalTrack
        ? [
            {
              id: initialVersionId,
              versionNumber: 1,
              number: 1,
              createdAt: new Date().toISOString(),
              sequencerVoices: initialVoices ? structuredClone(initialVoices) : undefined,
              pianoRollNotes: initialNotes ? [] : undefined,
              strudelCode: initialCode,
            },
          ]
        : undefined;

      const newTrack: DAWTrack = {
        id,
        name: canonicalName,
        type,
        color: trackColor,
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
        hasOriginalStem: false,
        mounted: true,
        isWip: isInstrumentModalTrack,
        clips: [],
        sequencerVoices: initialVoices,
        pianoRollNotes: initialNotes,
        strudelCode: initialCode,
        versions: initialVersions,
        activeVersionId: isInstrumentModalTrack ? initialVersionId : undefined,
      };

      set((state) => ({
        tracks: [...state.tracks, newTrack],
        selectedTrackId: id,
        activeView:
          type === 'sequencer'
            ? 'sequencer'
            : type === 'pianoroll'
              ? 'pianoroll'
              : type === 'strudel'
                ? 'strudel'
                : state.activeView,
        pendingModalTrackId: shouldAutoOpenModal ? id : state.pendingModalTrackId,
      }));

      return newTrack;
    },

    toggleTrackMounted: (trackId, explicitMounted) => {
      const track = get().tracks.find((t) => t.id === trackId);
      if (!track) return;
      const currentlyMounted = track.mounted !== false;
      const nextMounted = explicitMounted !== undefined ? explicitMounted : !currentlyMounted;
      const nextMuted = !nextMounted;
      const nextMixer = {
        volume: track.mixer?.volume ?? track.volume ?? 1.0,
        pan: track.mixer?.pan ?? track.pan ?? 0,
        muted: nextMuted,
        solo: nextMounted ? (track.mixer?.solo ?? track.solo ?? false) : false,
      };

      set((state) => ({
        tracks: state.tracks.map((t) =>
          t.id === trackId
            ? {
                ...t,
                mounted: nextMounted,
                muted: nextMuted,
                solo: nextMixer.solo,
                mixer: nextMixer,
              }
            : t,
        ),
      }));

      const updated = get().tracks.find((t) => t.id === trackId);
      if (!updated) return;

      if (nextMounted) {
        const isSynth =
          updated.type === 'sequencer' ||
          updated.type === 'pianoroll' ||
          updated.type === 'strudel' ||
          Boolean(updated.activeVersionId && updated.sequencerVoices);
        if (isSynth) {
          dawEngine.scheduleTrack(updated);
        } else {
          for (const clip of updated.clips) {
            if (clip.url) {
              void dawEngine.loadClip(trackId, clip.id, clip.url, clip.startTime, clip.offset, clip.duration);
            }
          }
        }
        if (updated.fx) dawEngine.updateTrackFx(trackId, updated.fx);
      }
      dawEngine.updateTrackMixer(trackId, nextMixer);
    },

    removeTrack: (trackId) => {
      if (trackId === 'master') return;
      const removed = get().tracks.find((t) => t.id === trackId);
      const take = get().takes.find((tk) => tk.id === trackId);
      const isReplacement = Boolean(
        take && isMasterTargetTake(take) && ['edit', 'complete', 'remix'].includes(take.task),
      );
      if (removed && !take) {
        get().pushHistory();
      }
      dawEngine.disposeTrack(trackId);
      set((state) => {
        let nextOriginals = state.originals;
        if (isReplacement && removed?.clips.length) {
          for (const clip of removed.clips) {
            const rStart = clip.startTime;
            const rEnd = clip.startTime + clip.duration;
            nextOriginals = nextOriginals.flatMap((item) =>
              item.end <= rStart || item.start >= rEnd
                ? [item]
                : [
                    ...(item.start < rStart ? [{ start: item.start, end: rStart }] : []),
                    ...(item.end > rEnd ? [{ start: rEnd, end: item.end }] : []),
                  ],
            );
          }
        }
        return {
          tracks: state.tracks.filter((t) => t.id !== trackId),
          selectedTrackId: state.selectedTrackId === trackId ? 'master' : state.selectedTrackId,
          legoContextTrackIds: state.legoContextTrackIds.filter((id) => id !== trackId),
          originals: nextOriginals,
        };
      });
      if (isReplacement) dawEngine.syncOriginals();
    },

    updateTrackMixer: (trackId, partial) => {
      let wasJustMounted = false;
      set((state) => ({
        tracks: state.tracks.map((t) => {
          if (t.id !== trackId) return t;
          const updated = { ...t, ...partial };
          if (partial.muted === false && t.mounted === false) {
            updated.mounted = true;
            wasJustMounted = true;
          }
          updated.mixer = {
            volume: updated.volume,
            pan: updated.pan,
            muted: updated.muted,
            solo: updated.solo,
          };
          return updated;
        }),
      }));
      const targetTrack = get().tracks.find((t) => t.id === trackId);
      if (wasJustMounted && targetTrack) {
        dawEngine.scheduleTrack(targetTrack);
      }
      if (
        targetTrack &&
        (!targetTrack.muted || targetTrack.solo) &&
        (partial.muted === false || partial.solo === true)
      ) {
        for (const clip of targetTrack.clips) {
          if (clip.url) {
            void dawEngine.loadClip(trackId, clip.id, clip.url, clip.startTime, clip.offset, clip.duration);
          }
        }
      }
      const mixer =
        targetTrack?.mixer ||
        (targetTrack
          ? {
              volume: targetTrack.volume,
              pan: targetTrack.pan,
              muted: targetTrack.muted,
              solo: targetTrack.solo,
            }
          : partial);
      dawEngine.updateTrackMixer(trackId, mixer as any);
    },

    updateTrackFx: (trackId: string, fxKeyOrConfig: any, partial?: any) => {
      set((state) => ({
        tracks: state.tracks.map((t) => {
          if (t.id !== trackId) return t;
          if (typeof fxKeyOrConfig === 'string') {
            const fxKey = fxKeyOrConfig;
            const baseFx = t.fx || structuredClone(DEFAULT_FX);
            const currentFxObj = (baseFx as any)[fxKey] || {};
            return {
              ...t,
              fx: {
                ...baseFx,
                [fxKey]: {
                  ...currentFxObj,
                  ...partial,
                },
              },
            };
          }
          return {
            ...t,
            fx: { ...fxKeyOrConfig },
          };
        }),
      }));
      const targetTrack = get().tracks.find((t) => t.id === trackId);
      if (targetTrack) {
        dawEngine.updateTrackFx(trackId, targetTrack.fx);
      } else if (typeof fxKeyOrConfig !== 'string') {
        dawEngine.updateTrackFx(trackId, fxKeyOrConfig);
      }
    },

    setTrackDevices: (trackId, devices) => {
      const cloned = structuredClone(devices);
      set((state) => ({
        tracks: state.tracks.map((t) => (t.id === trackId ? { ...t, devices: cloned } : t)),
      }));
      dawEngine.updateTrackDevices(trackId, cloned);
    },

    addTrackDevice: (trackId, kind, preset) => {
      const created = createDefaultDevice(kind, preset);
      get().pushHistory();
      set((state) => ({
        tracks: state.tracks.map((t) =>
          t.id === trackId ? { ...t, devices: [...(t.devices ?? []), created] } : t,
        ),
      }));
      const target = get().tracks.find((t) => t.id === trackId);
      dawEngine.updateTrackDevices(trackId, target?.devices ?? [created]);
      return created;
    },

    updateTrackDevice: (trackId, deviceId, partial) => {
      set((state) => ({
        tracks: state.tracks.map((t) => {
          if (t.id !== trackId) return t;
          const nextDevices = (t.devices ?? []).map((dev) =>
            dev.id === deviceId
              ? {
                  ...dev,
                  ...partial,
                  params: partial.params ? { ...dev.params, ...partial.params } : dev.params,
                }
              : dev,
          );
          return { ...t, devices: nextDevices };
        }),
      }));
      const target = get().tracks.find((t) => t.id === trackId);
      if (target) dawEngine.updateTrackDevices(trackId, target.devices ?? []);
    },

    removeTrackDevice: (trackId, deviceId) => {
      get().pushHistory();
      set((state) => ({
        tracks: state.tracks.map((t) =>
          t.id === trackId
            ? { ...t, devices: (t.devices ?? []).filter((d) => d.id !== deviceId) }
            : t,
        ),
      }));
      const target = get().tracks.find((t) => t.id === trackId);
      dawEngine.updateTrackDevices(trackId, target?.devices ?? []);
    },

    reorderTrackDevices: (trackId, fromIndex, toIndex) => {
      const track = get().tracks.find((t) => t.id === trackId);
      const list = [...(track?.devices ?? [])];
      if (
        fromIndex < 0 ||
        fromIndex >= list.length ||
        toIndex < 0 ||
        toIndex >= list.length ||
        fromIndex === toIndex
      ) {
        return;
      }
      get().pushHistory();
      const [moved] = list.splice(fromIndex, 1);
      list.splice(toIndex, 0, moved);
      set((state) => ({
        tracks: state.tracks.map((t) => (t.id === trackId ? { ...t, devices: list } : t)),
      }));
      dawEngine.updateTrackDevices(trackId, list);
    },

    updateTrackBus: (trackId, partial) => {
      set((state) => ({
        tracks: state.tracks.map((t) =>
          t.id === trackId ? { ...t, bus: { ...DEFAULT_BUS, ...t.bus, ...partial } } : t,
        ),
      }));
      const target = get().tracks.find((t) => t.id === trackId);
      if (target?.bus) dawEngine.updateTrackBus(trackId, target.bus);
    },

    updateTrackSpatial: (trackId, partial) => {
      set((state) => ({
        tracks: state.tracks.map((t) =>
          t.id === trackId
            ? {
                ...t,
                spatial: {
                  ...DEFAULT_SPATIAL,
                  ...t.spatial,
                  ...partial,
                  orbitKeyframes: partial.orbitKeyframes
                    ? structuredClone(partial.orbitKeyframes)
                    : (t.spatial?.orbitKeyframes ?? []),
                },
              }
            : t,
        ),
      }));
      const target = get().tracks.find((t) => t.id === trackId);
      if (target?.spatial) dawEngine.updateTrackSpatial(trackId, target.spatial);
    },

    clearAllSolos: () => {
      const hasAnySolo = get().tracks.some((t) => t.solo || t.mixer?.solo);
      if (!hasAnySolo) return;
      set((state) => ({
        tracks: state.tracks.map((t) => ({
          ...t,
          solo: false,
          mixer: {
            volume: t.mixer?.volume ?? t.volume,
            pan: t.mixer?.pan ?? t.pan,
            muted: t.mixer?.muted ?? t.muted,
            solo: false,
          },
        })),
      }));
      for (const t of get().tracks) {
        dawEngine.updateTrackMixer(t.id, t.mixer as any);
      }
    },

    setModRoutes: (modRoutes) => set({ modRoutes: structuredClone(modRoutes) }),

    addModRoute: (route) => {
      const created: ModRoute = {
        ...route,
        id: route.id || `mod-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      };
      set((state) => ({ modRoutes: [...state.modRoutes, created] }));
      return created;
    },

    removeModRoute: (routeId) => {
      set((state) => ({ modRoutes: state.modRoutes.filter((r) => r.id !== routeId) }));
    },

    upsertAutomationLane: (lane) => {
      const cloned = structuredClone(lane);
      set((state) => {
        const exists = state.automationLanes.some(
          (l) => l.trackId === cloned.trackId && l.param === cloned.param,
        );
        const nextLanes = exists
          ? state.automationLanes.map((l) =>
              l.trackId === cloned.trackId && l.param === cloned.param ? cloned : l,
            )
          : [...state.automationLanes, cloned];
        return {
          automationLanes: nextLanes,
          tracks: state.tracks.map((t) =>
            t.id === cloned.trackId
              ? {
                  ...t,
                  automationLanes: nextLanes.filter((l) => l.trackId === t.id),
                }
              : t,
          ),
        };
      });
      dawEngine.setAutomationLane(cloned);
    },

    setAutomationPoint: (trackId, param, point) => {
      const id = point.id || `apt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
      const existing = get().automationLanes.find((l) => l.trackId === trackId && l.param === param);
      const baseLane: AutomationLane = existing
        ? structuredClone(existing)
        : {
            id: `lane-${trackId}-${param}`,
            trackId,
            param,
            mode: 'read',
            visible: true,
            trimOffset: 0,
            points: [],
          };
      const idx = baseLane.points.findIndex((p) => p.id === id);
      const nextPt = { ...point, id };
      if (idx >= 0) baseLane.points[idx] = nextPt;
      else baseLane.points.push(nextPt);
      baseLane.points.sort((a, b) => a.time - b.time);
      get().upsertAutomationLane(baseLane);
    },

    removeAutomationPoint: (trackId, param, pointId) => {
      const existing = get().automationLanes.find((l) => l.trackId === trackId && l.param === param);
      if (!existing) return;
      const nextLane: AutomationLane = {
        ...structuredClone(existing),
        points: existing.points.filter((p) => p.id !== pointId),
      };
      get().upsertAutomationLane(nextLane);
    },

    setAutomationLaneMode: (trackId, param, mode) => {
      const existing = get().automationLanes.find((l) => l.trackId === trackId && l.param === param);
      if (!existing) return;
      get().upsertAutomationLane({ ...structuredClone(existing), mode });
    },

    setAutomationTrim: (trackId, param, trimOffset) => {
      const existing = get().automationLanes.find((l) => l.trackId === trackId && l.param === param);
      if (!existing) return;
      get().upsertAutomationLane({ ...structuredClone(existing), trimOffset });
    },

    addClip: (trackId, clip) => {
      set((state) => ({
        tracks: state.tracks.map((t) => (t.id === trackId ? { ...t, clips: [...t.clips, clip] } : t)),
      }));
    },

    updateClip: (trackId, clipId, partial) => {
      set((state) => ({
        tracks: state.tracks.map((t) =>
          t.id === trackId
            ? { ...t, clips: t.clips.map((c) => (c.id === clipId ? { ...c, ...partial } : c)) }
            : t,
        ),
      }));
    },

    removeClip: (trackId, clipId) => {
      set((state) => ({
        tracks: state.tracks.map((t) =>
          t.id === trackId ? { ...t, clips: t.clips.filter((c) => c.id !== clipId) } : t,
        ),
      }));
    },

    updateTrackSculpt: (trackId, sculpt) => {
      let range: [number, number] | undefined;
      set((state) => ({
        tracks: state.tracks.map((t) => {
          if (t.id !== trackId) return t;
          const base = t.sculpt || t.clips[0]?.sculpt || createDefaultWaveSculpt();
          const applied = applySculptPatch(base, sculpt);
          range = applied.range;
          return {
            ...t,
            sculpt: applied.next,
            clips: t.clips.map((c) => ({ ...c, sculpt: applied.next })),
          };
        }),
      }));
      dawEngine.applyTrackSculpt(trackId, undefined, range);
    },

    updateClipSculpt: (trackId, clipId, sculpt) => {
      let range: [number, number] | undefined;
      set((state) => ({
        tracks: state.tracks.map((t) => {
          if (t.id !== trackId) return t;
          let updatedSculpt: WaveSculptState | undefined;
          const nextClips = t.clips.map((c) => {
            if (c.id !== clipId) return c;
            const base = c.sculpt || t.sculpt || createDefaultWaveSculpt();
            const applied = applySculptPatch(base, sculpt);
            range = applied.range;
            updatedSculpt = applied.next;
            return { ...c, sculpt: applied.next };
          });
          return {
            ...t,
            sculpt: updatedSculpt ?? t.sculpt,
            clips: nextClips,
          };
        }),
      }));
      dawEngine.applyTrackSculpt(trackId, clipId, range);
    },

    resetTrackSculpt: (trackId, clipId) => {
      const targetTrack = get().tracks.find((t) => t.id === trackId);
      const hasSculpt = Boolean(
        targetTrack &&
          (!isIdentityWaveSculpt(targetTrack.sculpt) ||
            targetTrack.clips.some((c) => (!clipId || c.id === clipId) && !isIdentityWaveSculpt(c.sculpt))),
      );
      if (hasSculpt) {
        get().pushHistory();
      }
      set((state) => ({
        tracks: state.tracks.map((t) => {
          if (t.id !== trackId) return t;
          const fresh = createDefaultWaveSculpt();
          if (clipId) {
            return {
              ...t,
              sculpt: fresh,
              clips: t.clips.map((c) => (c.id === clipId ? { ...c, sculpt: fresh } : c)),
            };
          }
          return {
            ...t,
            sculpt: fresh,
            clips: t.clips.map((c) => ({ ...c, sculpt: fresh })),
          };
        }),
      }));
      dawEngine.applyTrackSculpt(trackId, clipId);
    },

    toggleLegoContext: (trackId) => {
      set((state) => {
        const exists = state.legoContextTrackIds.includes(trackId);
        return {
          legoContextTrackIds: exists
            ? state.legoContextTrackIds.filter((id) => id !== trackId)
            : trackId === 'master'
              ? ['master']
              : [...state.legoContextTrackIds.filter((id) => id !== 'master'), trackId],
        };
      });
    },
  };
};
