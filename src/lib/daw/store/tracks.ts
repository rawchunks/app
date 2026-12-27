import type { StateCreator } from 'zustand';
import { dirtyRange as computeSculptDirtyRange } from '../../audio/sculpt';
import { dawEngine } from '../engine';
import { buildStrudelEvents } from '../engine/synths';
import { syncOpfsAssetToCas } from '../cas';
import { dspHost, normalizeDeviceParam, volumeToAutomationNorm } from '../host';
import { SHARP_NOTES } from '../../audio/theory';
import { createStereoAudioBuffer } from '../logger';
import { wclapHost } from '../wclap';
import { opfsStore } from '../worker/pool';
import {
  buildCompClipsFromLanes,
  buildPastedLayerClips,
  carveClips,
  clampClipFades,
  copyClipsInRange,
  pasteClipsAt,
  promoteCompRangeAcrossLanes,
  removeWarpMarker,
  slipClip,
  splitClipAtTime,
  stripClipBuffer,
  upsertWarpMarker,
} from '../clips';
import { getStemColor } from '../palette';
import { isMasterTargetTake } from '../takes';
import {
  DEFAULT_BUS,
  DEFAULT_FX,
  DEFAULT_SPATIAL,
  createDefaultAuxReturns,
  createDefaultBus,
  createDefaultDevice,
  createDefaultSpatial,
  createDefaultWaveSculpt,
  createSynthDevice,
  isDrumStem,
  isIdentityWaveSculpt,
  isTrackSynthModified,
  type AutomationLane,
  type AuxReturns,
  type DAWClip,
  type DAWState,
  type DAWTrack,
  type Device,
  type DeviceKind,
  type Freeze,
  type InstrumentKind,
  type ModRoute,
  type PianoRollNote,
  type Revision,
  type Revisions,
  type SequencerVoice,
  type SynthTrackVersion,
  type Take,
  type TrackType,
  type WarpMarker,
  type WaveSculptState,
} from '../types';
import { trimSectionEditsForRange } from './sections';
import { DEFAULT_SEQUENCER_VOICES } from './synths';

const PASTE_LAYER_COLORS = [
  'var(--secondary)',
  'var(--accent)',
  'var(--warning)',
  'var(--violet)',
  'var(--primary)',
] as const;
const GROUP_BUS_SPECS: Readonly<Record<string, { id: string; name: string; color: string }>> = {
  group1: { id: 'group1', name: 'Group 1', color: 'var(--amber)' },
  group2: { id: 'group2', name: 'Group 2', color: 'var(--violet)' },
  group3: { id: 'group3', name: 'Group 3', color: 'var(--mint)' },
  group4: { id: 'group4', name: 'Group 4', color: 'var(--orange)' },
};
let pasteLayerSeq = 0;
let instrumentTrackSeq = 0;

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
  const seqTracks = tracks.filter((t) => t.type === 'sequencer' && !t.instrumentKind);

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
    // Multi-instance instrument tracks created via addInstrumentTrack stay completely independent
    if (t.instrumentKind) {
      result.push(t);
      continue;
    }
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
  const rawAnchors = patch.anchors ?? patch.granularAnchors;
  const nextAnchors = rawAnchors
    ? [...rawAnchors].sort((a, b) => a.position - b.position)
    : (base.anchors ?? base.granularAnchors ?? []);
  const next: WaveSculptState = {
    ...base,
    ...patch,
    nodes: patch.nodes ? [...patch.nodes].sort((a, b) => a.position - b.position) : base.nodes,
    anchors: nextAnchors,
    granularAnchors: nextAnchors,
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
  | 'auxReturns'
  | 'setSelectedTrackId'
  | 'setTracks'
  | 'addTrack'
  | 'ensureGroupBusTrack'
  | 'addInstrumentTrack'
  | 'freezeTrack'
  | 'unfreezeTrack'
  | 'removeTrack'
  | 'toggleTrackMounted'
  | 'toggleTrackArm'
  | 'setTrackMonitor'
  | 'toggleTakeLanes'
  | 'promoteTakeLaneCompRange'
  | 'setTrackAutoMode'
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
  | 'setAuxReturns'
  | 'updateAuxReturn'
  | 'addAuxReturnDevice'
  | 'updateAuxReturnDevice'
  | 'removeAuxReturnDevice'
  | 'reorderAuxReturnDevices'
  | 'setModRoutes'
  | 'addModRoute'
  | 'removeModRoute'
  | 'upsertAutomationLane'
  | 'setAutomationPoint'
  | 'setAutomationPointCurve'
  | 'removeAutomationPoint'
  | 'setAutomationLaneMode'
  | 'setAutomationTrim'
  | 'trimAutomationLane'
  | 'captureAutomationSnapshot'
  | 'addClip'
  | 'updateClip'
  | 'removeClip'
  | 'updateClipFades'
  | 'updateClipGainPan'
  | 'splitClipAt'
  | 'slipClipContent'
  | 'upsertClipWarpMarker'
  | 'setClipWarpMarkers'
  | 'setClipWarpMode'
  | 'removeClipWarpMarker'
  | 'toggleTrackVersion'
  | 'setClipPitchBlobs'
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
    auxReturns: createDefaultAuxReturns(),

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

    pasteClipboard: (targetTime, trackId, overlay = true) => {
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
      const pasteEnd = Number((pasteAt + clipData.duration).toFixed(4));

      // Non-overlay splice/replace paste (Cmd+V): replaces [pasteAt, pasteEnd] on the target track
      if (!overlay) {
        const targetId = trackId || state.selectedTrackId || clipData.sourceTrackId || 'master';
        const targetTrack = state.tracks.find((t) => t.id === targetId);
        if (targetTrack) {
          const nextClips = pasteClipsAt(targetTrack.clips, clipData, pasteAt, true);
          const nextDuration = Math.max(state.duration, pasteEnd);
          const nextSectionEdits =
            targetId === 'master'
              ? trimSectionEditsForRange(state.sectionEdits, pasteAt, pasteEnd, nextDuration)
              : state.sectionEdits;

          state.pushHistory();
          set((s) => ({
            tracks: s.tracks.map((t) => (t.id === targetId ? { ...t, clips: nextClips } : t)),
            duration: nextDuration,
            sectionEdits: nextSectionEdits,
            selection: { start: Number(pasteAt.toFixed(3)), end: Number(pasteEnd.toFixed(3)) },
            playhead: pasteAt,
            anchor: null,
          }));
          const updatedTrack = get().tracks.find((t) => t.id === targetId);
          if (updatedTrack) {
            dawEngine.syncTrackClips(updatedTrack);
          }
          if (targetId === 'master') {
            dawEngine.syncOriginals();
            dawEngine.syncSectionEdits(nextSectionEdits);
          }
          dawEngine.seek(pasteAt);
          return true;
        }
      }

      // Overlay paste (Cmd+Shift+V & default): layers pasted segment on a new mounted track without modifying underlying clips
      const pastedClips = buildPastedLayerClips(clipData, pasteAt);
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

    addInstrumentTrack: (kind: InstrumentKind, name?: string) => {
      instrumentTrackSeq += 1;
      const trackType: TrackType =
        kind === 'keys'
          ? 'pianoroll'
          : kind === 'drums'
            ? 'sequencer'
            : kind === 'pattern'
              ? 'strudel'
              : 'sample';

      const kindLabelMap: Record<InstrumentKind, string> = {
        keys: 'Keys',
        drums: 'Drums',
        sampler: 'Sampler',
        pattern: 'Pattern',
        wclap: 'Plugin',
      };
      const existingCount = get().tracks.filter((t) => t.instrumentKind === kind).length;
      const displayName = name?.trim() || `${kindLabelMap[kind]} ${existingCount + 1}`;
      const id = `inst-${kind}-${Date.now().toString(36)}-${instrumentTrackSeq}`;
      const colorKey = kind === 'keys' ? 'pianoroll' : kind === 'drums' ? 'sequencer' : kind === 'pattern' ? 'strudel' : kind;

      const initialDevice =
        kind === 'keys' || kind === 'pattern'
          ? createSynthDevice()
          : createDefaultDevice(
              kind === 'drums'
                ? 'drums'
                : kind === 'sampler'
                  ? 'sampler'
                  : 'wclap',
            );
      const initialVoices = kind === 'drums' ? structuredClone(DEFAULT_SEQUENCER_VOICES) : undefined;
      const initialNotes = kind === 'keys' ? [] : undefined;
      const initialCode = kind === 'pattern' ? '' : undefined;

      const newTrack: DAWTrack = {
        id,
        name: displayName,
        type: trackType,
        instrumentKind: kind,
        color: getStemColor(colorKey),
        volume: 1.0,
        pan: 0,
        muted: false,
        solo: false,
        mixer: { volume: 1.0, pan: 0, muted: false, solo: false },
        fx: structuredClone(DEFAULT_FX),
        devices: [initialDevice],
        bus: createDefaultBus(),
        spatial: createDefaultSpatial(),
        automationLanes: [],
        modRoutes: [],
        armed: false,
        recordArmed: false,
        monitor: 'off',
        takeLanes: [],
        takeLanesExpanded: false,
        autoMode: 'read',
        hasOriginalStem: false,
        mounted: true,
        isWip: true,
        clips: [],
        ...(initialNotes ? { pianoRollNotes: initialNotes, midiNotes: [] } : {}),
        ...(initialVoices
          ? { sequencerVoices: initialVoices, drumPattern: structuredClone(initialVoices) }
          : {}),
        ...(kind === 'sampler' ? { samplerZones: [] } : {}),
        ...(initialCode !== undefined ? { strudelCode: initialCode, patternCode: initialCode } : {}),
      };

      get().pushHistory();
      set((state) => ({
        tracks: [...state.tracks, newTrack],
        selectedTrackId: id,
      }));
      dawEngine.updateTrackDevices(id, newTrack.devices ?? []);
      if (newTrack.bus) dawEngine.updateTrackBus(id, newTrack.bus);
      if (newTrack.spatial) dawEngine.updateTrackSpatial(id, newTrack.spatial);
      dawEngine.updateTrackMixer(id, newTrack.mixer as any);
      if (trackType === 'pianoroll' || trackType === 'sequencer' || trackType === 'strudel') {
        dawEngine.scheduleTrack(newTrack);
      }
      return newTrack;
    },

    toggleTrackArm: (trackId, armed) => {
      const track = get().tracks.find((t) => t.id === trackId);
      if (!track) return;
      const nextArmed = armed !== undefined ? Boolean(armed) : !Boolean(track.armed ?? track.recordArmed);
      set((state) => ({
        tracks: state.tracks.map((t) =>
          t.id === trackId
            ? {
                ...t,
                armed: nextArmed,
                recordArmed: nextArmed,
              }
            : t,
        ),
      }));
      dawEngine.setRecordArm(trackId, nextArmed, track.monitor ?? 'auto');
    },

    setTrackMonitor: (trackId, monitor) => {
      const track = get().tracks.find((t) => t.id === trackId);
      set((state) => ({
        tracks: state.tracks.map((t) => (t.id === trackId ? { ...t, monitor } : t)),
      }));
      if (track) {
        dawEngine.setRecordArm(trackId, Boolean(track.armed ?? track.recordArmed), monitor);
      }
    },

    toggleTakeLanes: (trackId, expanded) => {
      const track = get().tracks.find((t) => t.id === trackId);
      if (!track) return;
      const nextExpanded = expanded !== undefined ? Boolean(expanded) : !Boolean(track.takeLanesExpanded);
      set((state) => ({
        tracks: state.tracks.map((t) =>
          t.id === trackId ? { ...t, takeLanesExpanded: nextExpanded } : t,
        ),
      }));
    },

    promoteTakeLaneCompRange: (trackId, laneId, range, seed) => {
      const stateBefore = get();
      const track = stateBefore.tracks.find((t) => t.id === trackId);
      if (!track) return;
      if (!Number.isFinite(range.start) || !Number.isFinite(range.end) || range.end <= range.start + 0.005) {
        return;
      }

      const rawLanes =
        track.takeLanes && track.takeLanes.length > 0
          ? track.takeLanes
          : seed?.lanes && seed.lanes.length > 0
            ? seed.lanes
            : [];
      if (rawLanes.length === 0 || !rawLanes.some((l) => l.id === laneId)) return;

      const safeDur = Math.max(
        stateBefore.duration || 0,
        ...track.clips.map((c) => c.startTime + c.duration),
        range.end,
      );

      // Ensure every lane has pristine full-length `sourceClips` tagged with `takeLaneId`
      // (supporting both clip-backed takes AND virtual `vtake-*` takes from TakeCompStrip!)
      const normalizedLanes = rawLanes.map((lane) => {
        if (lane.sourceClips && lane.sourceClips.length > 0) {
          return {
            ...lane,
            sourceClips: lane.sourceClips.map((c) => ({ ...c, takeLaneId: lane.id, muted: false })),
          };
        }
        const matchedClips = track.clips
          .filter((c) => c.takeLaneId === lane.id || lane.clipIds.includes(c.id))
          .map((c) => ({ ...stripClipBuffer(c), takeLaneId: lane.id, muted: false }));
        if (matchedClips.length > 0) {
          return { ...lane, sourceClips: matchedClips };
        }
        let resolvedUrl = seed?.sourceUrls?.[lane.id] ?? lane.sourceUrl;
        if (!resolvedUrl && lane.id.startsWith('vtake-org-')) {
          resolvedUrl = track.originalUrl ?? track.clips[0]?.url;
        } else if (!resolvedUrl && lane.id.startsWith('vtake-')) {
          const takeId = lane.id.slice('vtake-'.length);
          resolvedUrl = stateBefore.takes.find((tk) => tk.id === takeId)?.url;
        }
        if (resolvedUrl) {
          const baseClip = track.clips[0];
          const dur = baseClip?.duration && baseClip.duration > 0 ? baseClip.duration : safeDur;
          return {
            ...lane,
            sourceUrl: resolvedUrl,
            sourceClips: [
              {
                id: `${lane.id}__src`,
                name: lane.name,
                url: resolvedUrl,
                startTime: 0,
                offset: 0,
                duration: dur,
                takeLaneId: lane.id,
                muted: false,
              },
            ],
          };
        }
        return { ...lane, sourceClips: [] };
      });

      const promotedLanes = promoteCompRangeAcrossLanes(normalizedLanes, laneId, range);
      const hasVirtualOrigin = normalizedLanes.some((l) => l.id.startsWith('vtake-'));
      const existingBaseClips = hasVirtualOrigin
        ? track.clips.filter((c) => Boolean(c.takeLaneId))
        : track.clips;
      const { clips: nextClips, lanes: finalLanes } = buildCompClipsFromLanes(
        promotedLanes,
        existingBaseClips,
        0.015,
      );

      get().pushHistory();
      set((state) => ({
        tracks: state.tracks.map((t) =>
          t.id === trackId
            ? {
                ...t,
                takeLanes: finalLanes,
                clips: nextClips,
              }
            : t,
        ),
      }));
      const updated = get().tracks.find((t) => t.id === trackId);
      if (updated) dawEngine.syncTrackClips(updated);
    },

    setTrackAutoMode: (trackId, mode) => {
      set((state) => {
        const nextLanes = state.automationLanes.map((l) =>
          l.trackId === trackId ? { ...l, mode } : l,
        );
        return {
          automationLanes: nextLanes,
          tracks: state.tracks.map((t) =>
            t.id === trackId
              ? {
                  ...t,
                  autoMode: mode,
                  automationLanes: nextLanes.filter((l) => l.trackId === t.id),
                }
              : t,
          ),
        };
      });
      for (const lane of get().automationLanes) {
        if (lane.trackId === trackId) {
          dawEngine.setAutomationLane(lane);
        }
      }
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
      wclapHost.destroyTrack(trackId);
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
        const nextRoutes = state.modRoutes.filter(
          (r) => r.targetTrackId !== trackId && r.sourceTrackId !== trackId,
        );
        const nextAutoLanes = state.automationLanes.filter((l) => l.trackId !== trackId);
        return {
          tracks: state.tracks.filter((t) => t.id !== trackId),
          selectedTrackId: state.selectedTrackId === trackId ? 'master' : state.selectedTrackId,
          legoContextTrackIds: state.legoContextTrackIds.filter((id) => id !== trackId),
          originals: nextOriginals,
          modRoutes: nextRoutes,
          automationLanes: nextAutoLanes,
        };
      });
      dawEngine.clearAutomation(trackId);
      dawEngine.syncModRoutes(get().modRoutes, get().tracks);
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
      const prevTrack = get().tracks.find((t) => t.id === trackId);
      const cloned = structuredClone(devices);
      const nextIds = new Set(cloned.map((d) => d.id));
      for (const prev of prevTrack?.devices ?? []) {
        if (prev.kind === 'wclap' && !nextIds.has(prev.id)) {
          wclapHost.destroy(prev.id);
        }
      }
      set((state) => ({
        tracks: state.tracks.map((t) => (t.id === trackId ? { ...t, devices: cloned } : t)),
      }));
      dawEngine.updateTrackDevices(trackId, cloned);
      if (get().modRoutes.some((r) => r.targetTrackId === trackId || r.sourceTrackId === trackId)) {
        dawEngine.syncModRoutes(get().modRoutes, get().tracks);
      }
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
      const prevTrack = get().tracks.find((t) => t.id === trackId);
      const removedDev = prevTrack?.devices?.find((d) => d.id === deviceId);
      if (removedDev?.kind === 'wclap') {
        wclapHost.destroy(deviceId);
      }
      get().pushHistory();
      set((state) => ({
        tracks: state.tracks.map((t) =>
          t.id === trackId
            ? { ...t, devices: (t.devices ?? []).filter((d) => d.id !== deviceId) }
            : t,
        ),
        modRoutes: state.modRoutes.filter(
          (r) =>
            !(r.targetTrackId === trackId && r.targetDeviceId === deviceId) &&
            !(r.sourceTrackId === trackId && r.sourceId === deviceId),
        ),
      }));
      const target = get().tracks.find((t) => t.id === trackId);
      dawEngine.updateTrackDevices(trackId, target?.devices ?? []);
      dawEngine.syncModRoutes(get().modRoutes, get().tracks);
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

    ensureGroupBusTrack: (busId) => {
      const spec = GROUP_BUS_SPECS[busId] ?? {
        id: busId,
        name: busId.startsWith('group') ? `Group ${busId.slice(5)}` : busId,
        color: 'var(--amber)',
      };
      const existing = get().tracks.find((t) => t.id === spec.id);
      if (existing) {
        if (existing.kind !== 'bus' || existing.type !== 'bus') {
          set((state) => ({
            tracks: state.tracks.map((t) =>
              t.id === spec.id ? { ...t, type: 'bus', kind: 'bus', mounted: true } : t,
            ),
          }));
        }
        dspHost.getNumericTrackId(spec.id);
        return get().tracks.find((t) => t.id === spec.id) ?? existing;
      }
      const busTrack: DAWTrack = {
        id: spec.id,
        name: spec.name,
        type: 'bus',
        kind: 'bus',
        color: spec.color,
        volume: 1.0,
        pan: 0,
        muted: false,
        solo: false,
        mixer: { volume: 1.0, pan: 0, muted: false, solo: false },
        fx: structuredClone(DEFAULT_FX),
        devices: [],
        bus: { ...createDefaultBus(), outBus: 'master' },
        spatial: createDefaultSpatial(),
        clips: [],
        mounted: true,
      };
      set((state) => ({
        tracks: state.tracks.some((t) => t.id === spec.id) ? state.tracks : [...state.tracks, busTrack],
      }));
      dspHost.getNumericTrackId(busTrack.id);
      dawEngine.updateTrackBus(busTrack.id, busTrack.bus!);
      dawEngine.updateTrackMixer(busTrack.id, busTrack.mixer!);
      dawEngine.updateTrackDevices(busTrack.id, busTrack.devices ?? []);
      return busTrack;
    },

    updateTrackBus: (trackId, partial) => {
      const requestedOutBus = partial.outBus;
      if (requestedOutBus && requestedOutBus in GROUP_BUS_SPECS && requestedOutBus !== trackId) {
        get().ensureGroupBusTrack(requestedOutBus);
      }
      set((state) => ({
        ...(trackId === 'master' && partial.mono !== undefined
          ? { monoMaster: Boolean(partial.mono) }
          : {}),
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

    setAuxReturns: (auxReturns: AuxReturns) => {
      const cloned = structuredClone(auxReturns);
      set({ auxReturns: cloned });
      dawEngine.syncAuxReturns(cloned);
    },

    updateAuxReturn: (auxId, partial) => {
      set((state) => ({
        auxReturns: {
          ...state.auxReturns,
          [auxId]: {
            ...state.auxReturns[auxId],
            ...partial,
            ...(partial.gainDb !== undefined
              ? { gainDb: Math.max(-60, Math.min(12, Number(partial.gainDb.toFixed(2)))) }
              : {}),
            ...(partial.pan !== undefined
              ? { pan: Math.max(-1, Math.min(1, Number(partial.pan.toFixed(3)))) }
              : {}),
          },
        },
      }));
      dawEngine.syncAuxReturns(get().auxReturns);
    },

    addAuxReturnDevice: (auxId, kind, preset) => {
      const created = createDefaultDevice(kind, preset);
      get().pushHistory();
      set((state) => ({
        auxReturns: {
          ...state.auxReturns,
          [auxId]: {
            ...state.auxReturns[auxId],
            devices: [...state.auxReturns[auxId].devices, created],
          },
        },
      }));
      dawEngine.syncAuxReturns(get().auxReturns);
      return created;
    },

    updateAuxReturnDevice: (auxId, deviceId, partial) => {
      set((state) => ({
        auxReturns: {
          ...state.auxReturns,
          [auxId]: {
            ...state.auxReturns[auxId],
            devices: state.auxReturns[auxId].devices.map((dev) =>
              dev.id === deviceId
                ? {
                    ...dev,
                    ...partial,
                    params: partial.params ? { ...dev.params, ...partial.params } : dev.params,
                  }
                : dev,
            ),
          },
        },
      }));
      dawEngine.syncAuxReturns(get().auxReturns);
    },

    removeAuxReturnDevice: (auxId, deviceId) => {
      const removedDev = get().auxReturns[auxId].devices.find((d) => d.id === deviceId);
      if (removedDev?.kind === 'wclap') {
        wclapHost.destroy(deviceId);
      }
      get().pushHistory();
      set((state) => ({
        auxReturns: {
          ...state.auxReturns,
          [auxId]: {
            ...state.auxReturns[auxId],
            devices: state.auxReturns[auxId].devices.filter((d) => d.id !== deviceId),
          },
        },
      }));
      dawEngine.syncAuxReturns(get().auxReturns);
    },

    reorderAuxReturnDevices: (auxId, fromIndex, toIndex) => {
      const list = [...get().auxReturns[auxId].devices];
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
        auxReturns: {
          ...state.auxReturns,
          [auxId]: {
            ...state.auxReturns[auxId],
            devices: list,
          },
        },
      }));
      dawEngine.syncAuxReturns(get().auxReturns);
    },

    setModRoutes: (modRoutes) => {
      const cloned = structuredClone(modRoutes);
      set({ modRoutes: cloned });
      dawEngine.syncModRoutes(cloned, get().tracks);
    },

    addModRoute: (route) => {
      const created: ModRoute = {
        ...route,
        id: route.id || `mod-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      };
      set((state) => ({ modRoutes: [...state.modRoutes, created] }));
      dawEngine.syncModRoutes(get().modRoutes, get().tracks);
      return created;
    },

    removeModRoute: (routeId) => {
      set((state) => ({ modRoutes: state.modRoutes.filter((r) => r.id !== routeId) }));
      dawEngine.syncModRoutes(get().modRoutes, get().tracks);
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
      let resolvedKind: DeviceKind | undefined;
      let resolvedPluginId: string | undefined;
      if (cloned.deviceId || cloned.param.startsWith('device:')) {
        const devId = cloned.deviceId || cloned.param.split(':')[1] || '';
        const dev = get()
          .tracks.find((t) => t.id === cloned.trackId)
          ?.devices?.find((d) => d.id === devId);
        resolvedKind = dev?.kind;
        resolvedPluginId = dev?.pluginId;
      }
      dawEngine.setAutomationLane(cloned, resolvedKind, resolvedPluginId);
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
      const nextPt = {
        ...point,
        id,
        ...(point.curve !== undefined
          ? { curve: Math.max(-1, Math.min(1, Number(point.curve.toFixed(4)))) }
          : {}),
      };
      if (idx >= 0) baseLane.points[idx] = nextPt;
      else baseLane.points.push(nextPt);
      baseLane.points.sort((a, b) => a.time - b.time);
      get().upsertAutomationLane(baseLane);
    },

    setAutomationPointCurve: (trackId, param, pointId, curve) => {
      const existing = get().automationLanes.find((l) => l.trackId === trackId && l.param === param);
      if (!existing) return;
      const clampedCurve = Math.max(-1, Math.min(1, Number.isFinite(curve) ? Number(curve.toFixed(4)) : 0));
      const nextLane: AutomationLane = {
        ...structuredClone(existing),
        points: existing.points.map((p) => (p.id === pointId ? { ...p, curve: clampedCurve } : p)),
      };
      get().upsertAutomationLane(nextLane);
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
      const clampedOffset = Math.max(-1, Math.min(1, Number.isFinite(trimOffset) ? trimOffset : 0));
      get().upsertAutomationLane({
        ...structuredClone(existing),
        trimOffset: clampedOffset,
        trimDb: Number((clampedOffset * 24).toFixed(2)),
      });
    },

    trimAutomationLane: (trackId, param, trimDb) => {
      const existing = get().automationLanes.find((l) => l.trackId === trackId && l.param === param);
      if (!existing) return;
      const clampedDb = Math.max(-24, Math.min(24, Number.isFinite(trimDb) ? Number(trimDb.toFixed(2)) : 0));
      get().upsertAutomationLane({
        ...structuredClone(existing),
        trimDb: clampedDb,
        trimOffset: Number((clampedDb / 24).toFixed(4)),
      });
    },

    captureAutomationSnapshot: (trackId, timeSec, entries) => {
      const track = get().tracks.find((t) => t.id === trackId);
      if (!track || !Number.isFinite(timeSec)) return;
      const t = Math.max(0, Number(timeSec.toFixed(4)));
      const snapshotEntries: Array<{
        param: string;
        value: number;
        deviceId?: string;
        paramKey?: string;
        curve?: number;
      }> =
        entries && entries.length > 0
          ? entries
          : [
              { param: 'volume', value: volumeToAutomationNorm(track.mixer?.volume ?? track.volume) },
              { param: 'pan', value: Math.max(0, Math.min(1, ((track.mixer?.pan ?? track.pan) + 1) * 0.5)) },
              ...(track.devices ?? [])
                .filter((d: Device) => d.enabled && !d.bypassed)
                .flatMap((d: Device) =>
                  Object.entries(d.params)
                    .filter(([, v]) => typeof v === 'number' && Number.isFinite(v))
                    .map(([k, v]) => ({
                      param: `device:${d.id}:${k}`,
                      value: normalizeDeviceParam(d.kind, k, Number(v), d.pluginId),
                      deviceId: d.id,
                      paramKey: k,
                    })),
                ),
            ];
      if (snapshotEntries.length === 0) return;

      get().pushHistory();
      for (const entry of snapshotEntries) {
        const existing = get().automationLanes.find(
          (l) => l.trackId === trackId && l.param === entry.param,
        );
        const baseLane: AutomationLane = existing
          ? structuredClone(existing)
          : {
              id: `lane-${trackId}-${entry.param}`,
              trackId,
              param: entry.param,
              ...(entry.deviceId ? { deviceId: entry.deviceId } : {}),
              ...(entry.paramKey ? { paramKey: entry.paramKey } : {}),
              mode: track.autoMode ?? 'read',
              visible: true,
              trimOffset: 0,
              trimDb: 0,
              points: [],
            };
        if (entry.deviceId) baseLane.deviceId = entry.deviceId;
        if (entry.paramKey) baseLane.paramKey = entry.paramKey;
        const pointId = `apt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
        const nearIdx = baseLane.points.findIndex((p) => Math.abs(p.time - t) < 0.005);
        const pt = {
          id: nearIdx >= 0 ? baseLane.points[nearIdx].id : pointId,
          time: t,
          value: entry.value,
          ...(entry.curve !== undefined ? { curve: Math.max(-1, Math.min(1, entry.curve)) } : {}),
        };
        if (nearIdx >= 0) baseLane.points[nearIdx] = pt;
        else baseLane.points.push(pt);
        baseLane.points.sort((a, b) => a.time - b.time);
        get().upsertAutomationLane(baseLane);
      }
    },

    addClip: (trackId, clip) => {
      set((state) => ({
        tracks: state.tracks.map((t) => (t.id === trackId ? { ...t, clips: [...t.clips, clip] } : t)),
      }));
      const updated = get().tracks.find((t) => t.id === trackId);
      if (updated) dawEngine.syncTrackClips(updated);
    },

    updateClip: (trackId, clipId, partial) => {
      set((state) => ({
        tracks: state.tracks.map((t) =>
          t.id === trackId
            ? { ...t, clips: t.clips.map((c) => (c.id === clipId ? { ...c, ...partial } : c)) }
            : t,
        ),
      }));
      if (partial.warpMode !== undefined) {
        dawEngine.setClipWarpMode(trackId, clipId, partial.warpMode);
      }
      const updated = get().tracks.find((t) => t.id === trackId);
      if (updated) dawEngine.syncTrackClips(updated);
    },

    removeClip: (trackId, clipId) => {
      set((state) => ({
        tracks: state.tracks.map((t) =>
          t.id === trackId ? { ...t, clips: t.clips.filter((c) => c.id !== clipId) } : t,
        ),
      }));
      const updated = get().tracks.find((t) => t.id === trackId);
      if (updated) dawEngine.syncTrackClips(updated);
    },

    updateClipFades: (trackId, clipId, fades) => {
      const track = get().tracks.find((t) => t.id === trackId);
      const clip = track?.clips.find((c) => c.id === clipId);
      if (!track || !clip) return;
      const clamped = clampClipFades(
        clip.duration,
        fades.fadeIn !== undefined ? fades.fadeIn : (clip.fadeIn ?? 0),
        fades.fadeOut !== undefined ? fades.fadeOut : (clip.fadeOut ?? 0),
      );
      const clampShape = (v: number | undefined) =>
        v !== undefined && Number.isFinite(v) ? Math.max(-1, Math.min(1, Number(v.toFixed(3)))) : undefined;
      const clampBend = (v: number | undefined) =>
        v !== undefined && Number.isFinite(v) ? Math.max(0, Math.min(1, Number(v.toFixed(3)))) : undefined;
      const fiShape = clampShape(fades.fadeInShape);
      const fiBend = clampBend(fades.fadeInBend);
      const foShape = clampShape(fades.fadeOutShape);
      const foBend = clampBend(fades.fadeOutBend);
      set((state) => ({
        tracks: state.tracks.map((t) =>
          t.id === trackId
            ? {
                ...t,
                clips: t.clips.map((c) =>
                  c.id === clipId
                    ? {
                        ...c,
                        fadeIn: clamped.fadeIn,
                        fadeOut: clamped.fadeOut,
                        ...(fades.fadeCurve ? { fadeCurve: fades.fadeCurve } : {}),
                        ...(fiShape !== undefined ? { fadeInShape: fiShape } : {}),
                        ...(fiBend !== undefined ? { fadeInBend: fiBend } : {}),
                        ...(foShape !== undefined ? { fadeOutShape: foShape } : {}),
                        ...(foBend !== undefined ? { fadeOutBend: foBend } : {}),
                      }
                    : c,
                ),
              }
            : t,
        ),
      }));
      const updated = get().tracks.find((t) => t.id === trackId);
      if (updated) dawEngine.syncTrackClips(updated);
    },

    updateClipGainPan: (trackId, clipId, gainPan, maybePan) => {
      const track = get().tracks.find((t) => t.id === trackId);
      const clip = track?.clips.find((c) => c.id === clipId);
      if (!track || !clip) return;
      const rawGainDb = typeof gainPan === 'number' ? gainPan : gainPan.gainDb;
      const rawPan = typeof gainPan === 'number' ? maybePan : gainPan.pan;
      const nextGainDb =
        rawGainDb !== undefined && Number.isFinite(rawGainDb)
          ? Math.max(-60, Math.min(24, Number(rawGainDb.toFixed(2))))
          : clip.gainDb;
      const nextPan =
        rawPan !== undefined && Number.isFinite(rawPan)
          ? Math.max(-1, Math.min(1, Number(rawPan.toFixed(3))))
          : clip.pan;
      set((state) => ({
        tracks: state.tracks.map((t) =>
          t.id === trackId
            ? {
                ...t,
                clips: t.clips.map((c) =>
                  c.id === clipId
                    ? {
                        ...c,
                        ...(nextGainDb !== undefined ? { gainDb: nextGainDb } : {}),
                        ...(nextPan !== undefined ? { pan: nextPan } : {}),
                      }
                    : c,
                ),
              }
            : t,
        ),
      }));
      const updated = get().tracks.find((t) => t.id === trackId);
      if (updated) dawEngine.syncTrackClips(updated);
    },

    splitClipAt: (trackId, clipId, splitTimeSec) => {
      const track = get().tracks.find((t) => t.id === trackId);
      if (!track || track.clips.length === 0) return null;
      const res = splitClipAtTime(track.clips, clipId || null, splitTimeSec);
      if (!res) return null;
      get().pushHistory();
      set((state) => ({
        tracks: state.tracks.map((t) => (t.id === trackId ? { ...t, clips: res.clips } : t)),
      }));
      const updated = get().tracks.find((t) => t.id === trackId);
      if (updated) dawEngine.syncTrackClips(updated);
      return { leftId: res.leftId, rightId: res.rightId };
    },

    slipClipContent: (trackId, clipId, deltaSec, maxSourceDuration) => {
      const track = get().tracks.find((t) => t.id === trackId);
      const clip = track?.clips.find((c) => c.id === clipId);
      if (!track || !clip || !Number.isFinite(deltaSec) || Math.abs(deltaSec) < 1e-5) return;
      const slipped = slipClip(clip, deltaSec, maxSourceDuration);
      if (Math.abs(slipped.offset - clip.offset) < 1e-5) return;
      get().pushHistory();
      set((state) => ({
        tracks: state.tracks.map((t) =>
          t.id === trackId
            ? { ...t, clips: t.clips.map((c) => (c.id === clipId ? slipped : c)) }
            : t,
        ),
      }));
      dawEngine.updateClipTransport(trackId, clipId, slipped.startTime, slipped.offset, slipped.duration);
    },

    upsertClipWarpMarker: (trackId, clipId, marker) => {
      const track = get().tracks.find((t) => t.id === trackId);
      const clip = track?.clips.find((c) => c.id === clipId);
      if (!track || !clip || !Number.isFinite(marker.sourceSec) || !Number.isFinite(marker.timelineSec)) {
        return null;
      }
      const { markers, created } = upsertWarpMarker(clip.warpMarkers, marker);
      const nextMode = clip.warpMode ?? 'elastic';
      get().pushHistory();
      set((state) => ({
        tracks: state.tracks.map((t) =>
          t.id === trackId
            ? {
                ...t,
                clips: t.clips.map((c) =>
                  c.id === clipId
                    ? { ...c, warpMode: nextMode, warpMarkers: markers }
                    : c,
                ),
              }
            : t,
        ),
      }));
      dawEngine.setClipWarpMarkers(trackId, clipId, markers, nextMode);
      const updated = get().tracks.find((t) => t.id === trackId);
      if (updated) dawEngine.syncTrackClips(updated);
      return created as WarpMarker;
    },

    setClipWarpMarkers: (trackId, clipId, markers) => {
      const track = get().tracks.find((t) => t.id === trackId);
      const clip = track?.clips.find((c) => c.id === clipId);
      if (!track || !clip) return [];
      const sanitized: WarpMarker[] = markers
        .filter((m) => Number.isFinite(m.sourceSec) && Number.isFinite(m.timelineSec))
        .map((m, idx) => ({
          id: m.id && m.id.trim().length > 0 ? m.id : `warp-${idx}-${Date.now().toString(36)}`,
          sourceSec: Math.max(0, m.sourceSec),
          timelineSec: Math.max(0, m.timelineSec),
        }))
        .sort((a, b) => a.timelineSec - b.timelineSec);
      const nextMode = clip.warpMode ?? 'elastic';
      get().pushHistory();
      set((state) => ({
        tracks: state.tracks.map((t) =>
          t.id === trackId
            ? {
                ...t,
                clips: t.clips.map((c) =>
                  c.id === clipId
                    ? { ...c, warpMode: nextMode, warpMarkers: sanitized }
                    : c,
                ),
              }
            : t,
        ),
      }));
      dawEngine.setClipWarpMarkers(trackId, clipId, sanitized, nextMode);
      const updated = get().tracks.find((t) => t.id === trackId);
      if (updated) dawEngine.syncTrackClips(updated);
      return sanitized;
    },

    setClipWarpMode: (trackId, clipId, warpMode) => {
      const track = get().tracks.find((t) => t.id === trackId);
      const clip = track?.clips.find((c) => c.id === clipId);
      if (!track || !clip) return;
      if (clip.warpMode === warpMode) {
        dawEngine.setClipWarpMode(trackId, clipId, warpMode);
        return;
      }
      get().pushHistory();
      set((state) => ({
        tracks: state.tracks.map((t) =>
          t.id === trackId
            ? {
                ...t,
                clips: t.clips.map((c) =>
                  c.id === clipId ? { ...c, warpMode } : c,
                ),
              }
            : t,
        ),
      }));
      dawEngine.setClipWarpMode(trackId, clipId, warpMode);
      const updated = get().tracks.find((t) => t.id === trackId);
      if (updated) dawEngine.syncTrackClips(updated);
    },

    removeClipWarpMarker: (trackId, clipId, markerId) => {
      const track = get().tracks.find((t) => t.id === trackId);
      const clip = track?.clips.find((c) => c.id === clipId);
      if (!track || !clip || !clip.warpMarkers?.some((m) => m.id === markerId)) return;
      const nextMarkers = removeWarpMarker(clip.warpMarkers, markerId);
      get().pushHistory();
      set((state) => ({
        tracks: state.tracks.map((t) =>
          t.id === trackId
            ? {
                ...t,
                clips: t.clips.map((c) =>
                  c.id === clipId ? { ...c, warpMarkers: nextMarkers } : c,
                ),
              }
            : t,
        ),
      }));
      dawEngine.setClipWarpMarkers(trackId, clipId, nextMarkers, clip.warpMode);
      const updated = get().tracks.find((t) => t.id === trackId);
      if (updated) dawEngine.syncTrackClips(updated);
    },

    toggleTrackVersion: (trackId) => {
      const live = get().tracks.find((t) => t.id === trackId);
      if (!live) return null;
      const snapshot = (tr: DAWTrack): Revision => ({
        clips: (tr.clips ?? []).map(stripClipBuffer),
        devices: (tr.devices ?? []).map((d) => ({ ...d, params: { ...d.params } })),
        ...(tr.sculpt ? { sculpt: structuredClone(tr.sculpt) } : {}),
        ...(tr.pianoRollNotes ? { pianoRollNotes: structuredClone(tr.pianoRollNotes) } : {}),
        ...(tr.sequencerVoices ? { sequencerVoices: structuredClone(tr.sequencerVoices) } : {}),
        ...(tr.strudelCode !== undefined ? { strudelCode: tr.strudelCode } : {}),
      });

      const currentSnap = snapshot(live);
      const prev: Revisions = live.revisions
        ? {
            active: live.revisions.active === 'Alt' ? 'Alt' : 'Main',
            main: structuredClone(live.revisions.main),
            ...(live.revisions.alt ? { alt: structuredClone(live.revisions.alt) } : {}),
          }
        : { active: 'Main', main: currentSnap };

      const nextRevisions: Revisions =
        prev.active === 'Main'
          ? {
              active: 'Alt',
              main: currentSnap,
              alt: prev.alt ?? snapshot(live),
            }
          : {
              active: 'Main',
              main: prev.main,
              alt: currentSnap,
            };

      const target = nextRevisions.active === 'Main' ? nextRevisions.main : nextRevisions.alt!;
      get().pushHistory();
      set((state) => ({
        tracks: state.tracks.map((t) =>
          t.id !== trackId
            ? t
            : {
                ...t,
                clips: target.clips.map((c) => ({ ...c })),
                devices: target.devices.map((d) => ({ ...d, params: { ...d.params } })),
                sculpt: target.sculpt ? structuredClone(target.sculpt) : undefined,
                ...(target.pianoRollNotes ? { pianoRollNotes: structuredClone(target.pianoRollNotes) } : {}),
                ...(target.sequencerVoices ? { sequencerVoices: structuredClone(target.sequencerVoices) } : {}),
                ...(target.strudelCode !== undefined ? { strudelCode: target.strudelCode } : {}),
                revisions: nextRevisions,
              },
        ),
      }));
      const updated = get().tracks.find((t) => t.id === trackId);
      if (updated) {
        dawEngine.syncTrackClips(updated);
        dawEngine.updateTrackDevices(updated.id, updated.devices ?? []);
        dawEngine.applyTrackSculpt(updated.id);
      }
      return nextRevisions.active;
    },

    setClipPitchBlobs: (trackId, clipId, blobs) => {
      const track = get().tracks.find((t) => t.id === trackId);
      if (!track) return;
      const cloned = blobs.map((b) => ({ ...b }));
      get().pushHistory();
      let pitchDevId = (track.devices ?? []).find((d) => d.kind === 'pitch')?.id;
      set((state) => ({
        tracks: state.tracks.map((t) => {
          if (t.id !== trackId) return t;
          const nextDevices = [...(t.devices ?? [])];
          let pIdx = nextDevices.findIndex((d) => d.kind === 'pitch');
          if (pIdx === -1 && cloned.length > 0) {
            const created = createDefaultDevice('pitch');
            created.params = { ...created.params, blobMode: 1 };
            nextDevices.push(created);
            pIdx = nextDevices.length - 1;
            pitchDevId = created.id;
          } else if (pIdx >= 0) {
            const cur = nextDevices[pIdx];
            pitchDevId = cur.id;
            nextDevices[pIdx] = {
              ...cur,
              enabled: true,
              bypassed: false,
              params: { ...cur.params, blobMode: cloned.length > 0 ? 1 : 0 },
            };
          }
          return {
            ...t,
            pitchBlobs: cloned,
            devices: nextDevices,
            clips: t.clips.map((c) => (c.id === clipId ? { ...c, pitchBlobs: cloned } : c)),
          };
        }),
      }));
      const updated = get().tracks.find((t) => t.id === trackId);
      if (updated) {
        dawEngine.updateTrackDevices(trackId, updated.devices ?? []);
        if (pitchDevId) {
          void dawEngine
            .setPitchBlobs(trackId, pitchDevId, cloned)
            .catch((err) => console.warn('[tracks] setPitchBlobs sync failed:', err));
        }
      }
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
          const isMultiClip = t.clips.length > 1;
          let updatedSculpt: WaveSculptState | undefined;
          const nextClips = t.clips.map((c) => {
            if (c.id !== clipId) return c;
            const base = c.sculpt || (!isMultiClip ? t.sculpt : undefined) || createDefaultWaveSculpt();
            const applied = applySculptPatch(base, sculpt);
            range = applied.range;
            updatedSculpt = applied.next;
            return { ...c, sculpt: applied.next };
          });
          return {
            ...t,
            sculpt: isMultiClip ? t.sculpt : (updatedSculpt ?? t.sculpt),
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
          (((!clipId || targetTrack.clips.length <= 1) && !isIdentityWaveSculpt(targetTrack.sculpt)) ||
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
            const isMultiClip = t.clips.length > 1;
            return {
              ...t,
              sculpt: isMultiClip ? t.sculpt : fresh,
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

    freezeTrack: async (trackId) => {
      const state = get();
      const live = state.tracks.find((t) => t.id === trackId);
      if (!live || live.frozen) return false;

      const preFreezeClips = live.clips.map((c) => ({ ...c }));
      const preFreezeDevices = (live.devices ?? []).map((d) => ({ ...d, params: { ...d.params } }));

      // Isolated pre-fader render: unity fader/center pan/unmuted/no sends/no solo on target,
      // all other tracks solo=false, neutralized Master & VCAs
      const stateOverride = {
        ...state,
        monoMaster: false,
        sectionEdits: trackId === 'master' ? state.sectionEdits : [],
        originals: trackId === 'master' ? state.originals : [],
        vcaGroups: (state.vcaGroups ?? []).map((v) => ({
          ...v,
          gain: 1,
          muted: false,
          solo: false,
        })),
        tracks: state.tracks.map((t) => {
          if (t.id === trackId) {
            return {
              ...t,
              volume: 1,
              pan: 0,
              muted: false,
              solo: false,
              mounted: true,
              mixer: { volume: 1, pan: 0, muted: false, solo: false },
              bus: {
                ...DEFAULT_BUS,
                outBus: 'master',
                sendA: 0,
                sendB: 0,
                sends: [],
              },
            };
          }
          if (t.id === 'master') {
            return {
              ...t,
              volume: 1,
              pan: 0,
              muted: false,
              solo: false,
              mixer: { volume: 1, pan: 0, muted: false, solo: false },
              devices: [],
              fx: structuredClone(DEFAULT_FX),
              bus: { ...DEFAULT_BUS },
            };
          }
          return {
            ...t,
            solo: false,
            mixer: t.mixer
              ? { ...t.mixer, solo: false }
              : { volume: t.volume, pan: t.pan, muted: t.muted, solo: false },
          };
        }),
      };

      const clipEndMax = live.clips.reduce(
        (acc, c) => Math.max(acc, (c.startTime || 0) + (c.duration || 0)),
        0,
      );
      const renderDur = Math.max(1, state.duration || 0, clipEndMax);
      const pcm = await dawEngine.renderPcm([trackId], renderDur, 0, {
        dry: false,
        stateOverride,
      });
      const left = pcm.channels[0] ?? new Float32Array(0);
      const right = pcm.channels[1] ?? left;
      const buf = createStereoAudioBuffer(left, right, pcm.sampleRate);
      const freezeClipId = `freeze-${trackId}-${Date.now().toString(36)}`;
      const applied = await dawEngine.applyAudioBufferToClip(trackId, freezeClipId, buf, 0);

      let opfsKey: string | undefined;
      if (typeof applied.wavBlob?.arrayBuffer === 'function') {
        const candidateKey = `freeze:${trackId}:${Date.now().toString(36)}`;
        try {
          const ab = await applied.wavBlob.arrayBuffer();
          await opfsStore.put(candidateKey, ab, 'audio/wav');
          opfsKey = candidateKey;
        } catch (err) {
          console.warn('[tracks] failed to persist frozen PCM to OPFS:', err);
        }
      }

      const preFreezeFx = structuredClone(live.fx ?? DEFAULT_FX);
      const preFreezeSpatial = live.spatial ? structuredClone(live.spatial) : undefined;
      const preFreezeSculpt = live.sculpt ? structuredClone(live.sculpt) : undefined;
      const persistedFreeze: Freeze = {
        ...(opfsKey ? { opfsKey } : {}),
        clips: preFreezeClips.map(({ buffer: _buf, ...rest }) => rest),
        devices: preFreezeDevices,
        fx: preFreezeFx,
        ...(preFreezeSpatial ? { spatial: preFreezeSpatial } : {}),
        ...(preFreezeSculpt ? { sculpt: preFreezeSculpt } : {}),
      };

      const frozenClip: DAWClip = {
        id: freezeClipId,
        name: `${live.name} (Frozen)`,
        url: applied.url,
        ...(opfsKey ? { opfsKey } : {}),
        startTime: 0,
        offset: 0,
        duration: applied.duration,
        buffer: buf,
      };
      const bypassedDevices = preFreezeDevices.map((d) => ({ ...d, bypassed: true }));
      const bypassedFx = {
        ...structuredClone(DEFAULT_FX),
        eq: { ...DEFAULT_FX.eq, enabled: false },
      };
      const bypassedSpatial = live.spatial ? { ...live.spatial, enabled: false } : undefined;
      const bypassedSculpt = createDefaultWaveSculpt();

      // Preserve editable MIDI notes when freezing a Strudel / pattern track
      const patternCode = live.patternCode ?? live.strudelCode ?? '';
      const isStrudelTrack =
        live.type === 'strudel' ||
        live.instrumentKind === 'pattern' ||
        Boolean(patternCode.trim());
      let extractedMidiNotes: PianoRollNote[] | undefined;
      if (isStrudelTrack && patternCode.trim()) {
        const freezeBpm = Math.max(20, state.bpm || 120);
        const stepSec = 15 / freezeBpm;
        const { synthNotes } = buildStrudelEvents(patternCode, freezeBpm, renderDur, {
          timeSignature: state.timeSignature,
          meterMap: state.meterMap,
          tempoMap: state.tempoMap,
        });
        if (synthNotes.length > 0) {
          extractedMidiNotes = synthNotes.map((n, idx) => {
            const midi = Math.max(0, Math.min(127, Math.round(n.midi)));
            const pitch = `${SHARP_NOTES[midi % 12]}${Math.floor(midi / 12) - 1}`;
            const startSteps = Math.max(0, (Number(n.startSec) || 0) / stepSec);
            const durSteps = Math.max(0.25, (Number(n.durationSec) || stepSec) / stepSec);
            return {
              id: `strudel-midi-${trackId}-${idx}`,
              pitch,
              midi,
              startTime: Number(startSteps.toFixed(4)),
              duration: Number(durSteps.toFixed(4)),
              velocity: Math.max(0.05, Math.min(1, Number(n.velocity) || 0.8)),
              ...(typeof n.pitchBend === 'number' ? { pitchBend: n.pitchBend } : {}),
              ...(typeof n.slide === 'number' ? { slide: n.slide } : {}),
              ...(typeof n.pressure === 'number' ? { pressure: n.pressure } : {}),
            };
          });
        }
      }

      get().pushHistory();
      set((s) => ({
        tracks: s.tracks.map((t) =>
          t.id !== trackId
            ? t
            : {
                ...t,
                clips: [frozenClip],
                devices: bypassedDevices,
                fx: bypassedFx,
                ...(bypassedSpatial ? { spatial: bypassedSpatial } : {}),
                ...(preFreezeSculpt ? { sculpt: bypassedSculpt } : {}),
                ...(extractedMidiNotes && extractedMidiNotes.length > 0
                  ? {
                      midiNotes: extractedMidiNotes,
                      pianoRollNotes: extractedMidiNotes,
                    }
                  : {}),
                frozen: persistedFreeze,
              },
        ),
      }));

      // Background OPFS -> R2 CAS sync for frozen track audio when project has a songId
      if (opfsKey && state.songId) {
        const targetSongId = state.songId;
        void syncOpfsAssetToCas(targetSongId, opfsKey, 'freeze', 'audio/wav')
          .then((casManifest) => {
            if (!casManifest) return;
            set((s) => ({
              tracks: s.tracks.map((t) =>
                t.id !== trackId
                  ? t
                  : {
                      ...t,
                      clips: t.clips.map((c) =>
                        c.id === freezeClipId ? { ...c, cas: casManifest } : c,
                      ),
                    },
              ),
            }));
          })
          .catch((err) => {
            console.warn('[tracks] background CAS sync for frozen track skipped:', err);
          });
      }

      const updated = get().tracks.find((t) => t.id === trackId);
      if (updated) {
        dawEngine.syncTrackClips(updated);
        if (preFreezeSculpt) {
          dawEngine.applyTrackSculpt(updated.id);
        }
        dawEngine.updateTrackFx(updated.id, bypassedFx);
        if (bypassedSpatial) {
          dawEngine.updateTrackSpatial(updated.id, bypassedSpatial);
        }
        dawEngine.updateTrackDevices(updated.id, bypassedDevices);
        dawEngine.scheduleTrack(updated);
      }
      return true;
    },

    unfreezeTrack: async (trackId) => {
      const state = get();
      const live = state.tracks.find((t) => t.id === trackId);
      const existingFreeze = live?.frozen;
      if (!live || !existingFreeze) return false;

      const replacedBlobUrls = live.clips
        .map((c) => c.url)
        .filter((u): u is string => typeof u === 'string' && u.startsWith('blob:'));

      get().pushHistory();
      set((s) => ({
        tracks: s.tracks.map((t) =>
          t.id !== trackId
            ? t
            : {
                ...t,
                clips: existingFreeze.clips.map((c) => ({ ...c })),
                devices: existingFreeze.devices.map((d) => ({ ...d, params: { ...d.params } })),
                ...(existingFreeze.fx ? { fx: structuredClone(existingFreeze.fx) } : {}),
                ...(existingFreeze.spatial ? { spatial: structuredClone(existingFreeze.spatial) } : {}),
                ...(existingFreeze.sculpt ? { sculpt: structuredClone(existingFreeze.sculpt) } : {}),
                frozen: undefined,
              },
        ),
      }));

      const restored = get().tracks.find((t) => t.id === trackId);
      if (restored) {
        for (const clip of restored.clips) {
          if (clip.url && !dawEngine.getClipAudioBuffer(restored.id, clip.id)) {
            const loadUrl =
              clip.opfsKey && clip.url.startsWith('blob:') ? `opfs://${clip.opfsKey}` : clip.url;
            void dawEngine
              .loadClip(restored.id, clip.id, loadUrl, clip.startTime, clip.offset, clip.duration)
              .catch((err) => {
                console.warn('[tracks] failed to reload restored clip after unfreeze:', err);
              });
          }
        }
        dawEngine.syncTrackClips(restored);
        if (restored.sculpt) {
          dawEngine.applyTrackSculpt(restored.id);
        }
        if (restored.fx) {
          dawEngine.updateTrackFx(restored.id, restored.fx);
        }
        if (restored.spatial) {
          dawEngine.updateTrackSpatial(restored.id, restored.spatial);
        }
        dawEngine.updateTrackDevices(restored.id, restored.devices ?? []);
        dawEngine.scheduleTrack(restored);
        const latest = get();
        void wclapHost.hydrateTracks(latest.tracks, latest.auxReturns, latest.auxBuses);
      }

      // Revoke replaced blob: URLs while keeping OPFS key intact for Undo-after-Unfreeze reload
      if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        const activeUrls = new Set(
          get()
            .tracks.flatMap((t) => t.clips)
            .map((c) => c.url)
            .filter((u): u is string => typeof u === 'string'),
        );
        for (const url of replacedBlobUrls) {
          if (!activeUrls.has(url)) {
            URL.revokeObjectURL(url);
          }
        }
      }
      return true;
    },
  };
};
