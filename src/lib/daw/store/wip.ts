import type { StateCreator } from 'zustand';
import { toast } from 'sonner';
import { api } from '../../api/client';
import { clearWip } from '../../storage/project';
import { dawEngine } from '../engine';
import { stripClipBuffer } from '../clips';
import { getStemColor } from '../palette';
import {
  DEFAULT_BUS,
  DEFAULT_FX,
  DEFAULT_SPATIAL,
  createDefaultBus,
  createDefaultMasterEq,
  createDefaultSpatial,
  createDefaultWaveSculpt,
  isDrumStem,
  isTrackSynthModified,
  synthVersionHasContent,
  type DAWState,
  type DAWTrack,
  type SynthTrackVersion,
  type WaveSculptState,
} from '../types';
import { normalizeSectionEdits } from './sections';
import { syncActiveSynthVersion } from './synths';
import { consolidateCanonicalTracks } from './tracks';
import type { HistoryRuntime } from './history';

export type WipSlice = Pick<DAWState, 'buildWipSnapshot' | 'hydrateWipSnapshot' | 'discardWipEdits'>;

export function createWipSlice(
  history: HistoryRuntime,
): StateCreator<DAWState, [], [], WipSlice> {
  return (set, get) => ({
  buildWipSnapshot: () => {
    const state = get();
    const synthTracks = state.tracks
      .filter(
        (t) =>
          (t.type === 'pianoroll' ||
            t.type === 'sequencer' ||
            t.type === 'strudel' ||
            Boolean(t.versions && t.versions.length > 0)) &&
          isTrackSynthModified(t),
      )
      .map((t) => {
        const synced = syncActiveSynthVersion(t);
        const effectiveType = isDrumStem(synced) ? 'sequencer' : synced.type;
        return {
          id: synced.id,
          name: synced.name,
          type: effectiveType,
          color: synced.color,
          volume: synced.volume,
          pan: synced.pan,
          fx: synced.fx,
          sequencerVoices: synced.sequencerVoices,
          pianoRollNotes: synced.pianoRollNotes,
          strudelCode: synced.strudelCode,
          versions: synced.versions,
          activeVersionId: synced.activeVersionId,
        };
      });

    const trackEdits: Record<string, any> = {};
    for (const t of state.tracks) {
      const key = t.id === 'master' ? 'master' : (t.layerName || t.id);
      const clipSculpts: Record<string, WaveSculptState> = {};
      for (const c of t.clips) {
        if (c.sculpt) clipSculpts[c.id] = c.sculpt;
      }
      trackEdits[key] = {
        trackId: t.id,
        volume: t.mixer?.volume ?? t.volume,
        pan: t.mixer?.pan ?? t.pan,
        muted: t.mounted === false ? false : Boolean(t.mixer?.muted ?? t.muted),
        solo: Boolean(t.mixer?.solo ?? t.solo),
        fx: t.fx,
        devices: t.devices ?? [],
        bus: t.bus,
        spatial: t.spatial,
        sculpt: t.sculpt,
        clipSculpts,
        clips: t.clips.map(stripClipBuffer),
      };
    }

    return {
      songId: state.songId,
      ...(state.bpmSource === 'user' ? { bpm: state.bpm } : {}),
      sectionEdits: state.sectionEdits,
      originals: state.originals,
      masterEq: state.masterEq,
      matchTargetLufs: state.matchTargetLufs,
      automationLanes: state.automationLanes,
      modRoutes: state.modRoutes,
      synthTracks,
      trackEdits,
    };
  },

  hydrateWipSnapshot: (wip) => {
    if (!wip || typeof wip !== 'object') return;
    const state = get();
    let nextTracks = [...state.tracks];

    const trackEdits = wip.trackEdits && typeof wip.trackEdits === 'object' ? wip.trackEdits : {};
    nextTracks = nextTracks.map((t) => {
      const key = t.id === 'master' ? 'master' : (t.layerName || t.id);
      const edit = trackEdits[key] || trackEdits[t.id];
      if (!edit) return t;
      const vol = typeof edit.volume === 'number' ? edit.volume : t.volume;
      const pan = typeof edit.pan === 'number' ? edit.pan : t.pan;
      const muted = typeof edit.muted === 'boolean' ? edit.muted : t.muted;
      const solo = typeof edit.solo === 'boolean' ? edit.solo : t.solo;
      const fx = edit.fx ? { ...DEFAULT_FX, ...edit.fx } : t.fx;
      const sculpt = edit.sculpt || t.sculpt;
      const clipSculpts = edit.clipSculpts && typeof edit.clipSculpts === 'object' ? edit.clipSculpts : {};
      const canonicalOriginalUrl =
        t.id === 'master'
          ? !t.activeVersionTakeId || t.activeVersionTakeId === 'MST'
            ? t.originalUrl
            : undefined
          : t.type === 'stem' && (!t.activeVersionTakeId || t.activeVersionTakeId === 'ORG') && !t.activeVersionId
            ? t.originalUrl
            : undefined;
      const historicalTakeUrls = canonicalOriginalUrl
        ? new Set(
            state.takes
              .filter((tk) =>
                t.id === 'master'
                  ? !tk.stem_id ||
                    tk.stem_id === t.stemId ||
                    tk.stem_id.startsWith('stem-master') ||
                    tk.stem_id.startsWith('stm-master')
                  : tk.stem_id === t.id,
              )
              .map((tk) => tk.url)
              .filter((u): u is string => Boolean(u) && u !== canonicalOriginalUrl),
          )
        : null;
      const canonicalClipId = t.id === 'master' ? 'clip-master' : `clip-${t.id}`;
      const canonicalDur = t.clips[0]?.duration ?? (state.duration > 0 ? state.duration : undefined);
      const restoredClips = Array.isArray(edit.clips)
        ? edit.clips
            .filter((c: any) => c && typeof c.url === 'string' && typeof c.duration === 'number' && c.duration > 0)
            .map((c: any) => {
              const clipId = String(c.id || `clip-${t.id}`);
              const rawUrl = String(c.url);
              const useFreshCanonical = Boolean(
                canonicalOriginalUrl &&
                  rawUrl !== canonicalOriginalUrl &&
                  (clipId === canonicalClipId || historicalTakeUrls?.has(rawUrl)),
              );
              const startTime = Number(c.startTime || 0);
              const offset = Number(c.offset || 0);
              const duration =
                useFreshCanonical && clipId === canonicalClipId && startTime === 0 && offset === 0 && canonicalDur
                  ? canonicalDur
                  : Number(c.duration);
              return {
                id: clipId,
                name: String(c.name || t.name),
                url: useFreshCanonical ? canonicalOriginalUrl! : rawUrl,
                startTime,
                offset,
                duration,
                ...(typeof c.origin === 'number' ? { origin: c.origin } : {}),
                ...(typeof c.fadeIn === 'number' ? { fadeIn: c.fadeIn } : {}),
                ...(typeof c.fadeOut === 'number' ? { fadeOut: c.fadeOut } : {}),
                ...(c.sculpt ? { sculpt: c.sculpt } : clipSculpts[c.id] ? { sculpt: clipSculpts[c.id] } : {}),
              };
            })
        : t.clips.map((c) => (clipSculpts[c.id] ? { ...c, sculpt: clipSculpts[c.id] } : c));
      return {
        ...t,
        volume: vol,
        pan,
        muted,
        solo,
        mixer: { volume: vol, pan, muted, solo },
        fx,
        devices: Array.isArray(edit.devices) ? structuredClone(edit.devices) : (t.devices ?? []),
        bus: edit.bus ? { ...DEFAULT_BUS, ...edit.bus } : t.bus,
        spatial: edit.spatial ? { ...DEFAULT_SPATIAL, ...edit.spatial } : t.spatial,
        sculpt,
        clips: restoredClips,
      };
    });

    nextTracks = consolidateCanonicalTracks(nextTracks, true);
    const savedSynthetics = Array.isArray(wip.synthTracks) ? wip.synthTracks : [];
    for (const rawSynth of savedSynthetics) {
      if (!rawSynth || !rawSynth.type) continue;
      const hasContent =
        synthVersionHasContent(rawSynth) ||
        (Array.isArray(rawSynth.versions) && rawSynth.versions.some((v: any) => synthVersionHasContent(v)));
      if (!hasContent) continue;
      const drumStemTargetIdx =
        rawSynth.type === 'sequencer' ? nextTracks.findIndex((t) => isDrumStem(t)) : -1;
      const existingIdx =
        drumStemTargetIdx >= 0
          ? drumStemTargetIdx
          : nextTracks.findIndex((t) => t.id === rawSynth.id || t.type === rawSynth.type);
      const versions: SynthTrackVersion[] =
        Array.isArray(rawSynth.versions) && rawSynth.versions.length > 0
          ? rawSynth.versions.map((v: any, idx: number) => ({
              ...v,
              versionNumber: v.versionNumber ?? v.number ?? idx + 1,
              number: v.number ?? v.versionNumber ?? idx + 1,
            }))
          : [
              {
                id: `ver-${rawSynth.type}-1`,
                versionNumber: 1,
                number: 1,
                createdAt: new Date().toISOString(),
                sequencerVoices: rawSynth.sequencerVoices,
                pianoRollNotes: rawSynth.pianoRollNotes,
                strudelCode: rawSynth.strudelCode,
              },
            ];
      const activeVersionId = rawSynth.activeVersionId || versions[versions.length - 1].id;
      const activeVer = versions.find((v) => v.id === activeVersionId) || versions[versions.length - 1];
      const vol = typeof rawSynth.volume === 'number' ? rawSynth.volume : 1.0;
      const pan = typeof rawSynth.pan === 'number' ? rawSynth.pan : 0;

      if (existingIdx >= 0 && nextTracks[existingIdx].type === 'stem') {
        const stemTarget = nextTracks[existingIdx];
        nextTracks[existingIdx] = {
          ...stemTarget,
          versions,
          sequencerVoices: activeVer.sequencerVoices ?? rawSynth.sequencerVoices ?? stemTarget.sequencerVoices,
          activeVersionId: undefined,
          activeVersionTakeId: stemTarget.activeVersionTakeId || 'ORG',
        };
        continue;
      }

      const hydratedSynth: DAWTrack = {
        id: rawSynth.id || `synth-${rawSynth.type}`,
        name:
          rawSynth.name ||
          (rawSynth.type === 'pianoroll' ? 'Keys' : rawSynth.type === 'sequencer' ? 'Drums' : 'Code'),
        type: rawSynth.type,
        color: rawSynth.color || getStemColor(rawSynth.type),
        volume: vol,
        pan,
        muted: true,
        solo: false,
        mixer: { volume: vol, pan, muted: true, solo: false },
        fx: rawSynth.fx ? { ...DEFAULT_FX, ...rawSynth.fx } : structuredClone(DEFAULT_FX),
        hasOriginalStem: false,
        mounted: false,
        isWip: true,
        clips: [],
        sequencerVoices: activeVer.sequencerVoices ?? rawSynth.sequencerVoices,
        pianoRollNotes: activeVer.pianoRollNotes ?? rawSynth.pianoRollNotes,
        strudelCode: activeVer.strudelCode ?? rawSynth.strudelCode,
        versions,
        activeVersionId,
      };

      if (existingIdx >= 0) {
        nextTracks[existingIdx] = hydratedSynth;
      } else {
        nextTracks.push(hydratedSynth);
      }
    }

    nextTracks = consolidateCanonicalTracks(nextTracks, true);
    const restoredSectionEdits = normalizeSectionEdits(wip.sectionEdits, true);

    history.runApplying(() => {
      set({
        tracks: nextTracks,
        selectedTrackId: nextTracks.some((t) => t.id === state.selectedTrackId) ? state.selectedTrackId : 'master',
        sectionEdits: restoredSectionEdits,
        ...(wip.masterEq ? { masterEq: structuredClone(wip.masterEq) } : {}),
        ...(typeof wip.matchTargetLufs === 'number' ? { matchTargetLufs: wip.matchTargetLufs } : {}),
        ...(Array.isArray(wip.automationLanes) ? { automationLanes: structuredClone(wip.automationLanes) } : {}),
        ...(Array.isArray(wip.modRoutes) ? { modRoutes: structuredClone(wip.modRoutes) } : {}),
        ...(typeof wip.bpm === 'number' && wip.bpm > 0 ? { bpm: wip.bpm, bpmSource: 'user' as const } : {}),
      });
    });

    dawEngine.syncSectionEdits(restoredSectionEdits);
    if (wip.masterEq) dawEngine.setMasterEq(wip.masterEq);

    for (const track of nextTracks) {
      if (track.type === 'sequencer' || track.type === 'pianoroll' || track.type === 'strudel') {
        dawEngine.scheduleTrack(track);
      } else {
        dawEngine.syncTrackClips(track);
      }
      if (track.fx) {
        dawEngine.updateTrackFx(track.id, track.fx);
      }
      if (track.mixer) {
        dawEngine.updateTrackMixer(track.id, track.mixer as any);
      }
      if (track.sculpt || track.clips.some((c) => Boolean(c.sculpt))) {
        dawEngine.applyTrackSculpt(track.id);
      }
    }
  },

  discardWipEdits: async () => {
    const state = get();
    const songId = state.songId;
    if (!songId) return;
    clearWip(songId);
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.removeItem(`wip:${songId}`);
        localStorage.removeItem(`rawchunks:wip:${songId}`);
      }
    } catch {}
    try {
      await api.fetch(`/api/editing/wip/${encodeURIComponent(songId)}`, {
        method: 'DELETE',
      });
    } catch {}
    try {
      await api.fetch('/api/editing/reset', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ songId }),
      });
    } catch {}

    for (const t of state.tracks) {
      if (t.type === 'pianoroll' || t.type === 'sequencer' || t.type === 'strudel') {
        dawEngine.disposeTrack(t.id);
      }
    }

    const cleanTracks = state.tracks
      .filter((t) => t.type !== 'pianoroll' && t.type !== 'sequencer' && t.type !== 'strudel')
      .map((t) => {
        const defaultVol = 1.0;
        const resetMixer = { volume: defaultVol, pan: 0, muted: false, solo: false };
        const resetFx = structuredClone(DEFAULT_FX);
        return {
          ...t,
          volume: defaultVol,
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
                  duration: state.duration > 0 ? state.duration : 60,
                },
              ]
            : t.clips.map((c) => ({ ...c, sculpt: undefined })),
        };
      });

    const freshMasterEq = createDefaultMasterEq();
    set({
      tracks: cleanTracks,
      selectedTrackId: 'master',
      selection: null,
      sectionEdits: [],
      masterEq: freshMasterEq,
      matchTargetLufs: -14,
      abCompareOriginal: false,
      automationLanes: [],
      modRoutes: [],
      past: [],
      future: [],
      clipboard: null,
      anchor: null,
    });

    dawEngine.syncSectionEdits([]);
    dawEngine.setMasterEq(freshMasterEq);
    dawEngine.syncAllTracks(cleanTracks, get().bpm);
    toast.success('All uncommitted WIP layers, mixer, FX, and wave sculpts discarded');
  },
  });
}
