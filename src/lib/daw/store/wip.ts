import type { StateCreator } from 'zustand';
import { toast } from 'sonner';
import { api } from '../../api/client';
import { clearWip } from '../../storage/project';
import { dawEngine } from '../engine';
import { opfsStore } from '../worker/pool';
import { wclapHost } from '../wclap';
import { stripClipBuffer } from '../clips';
import { getStemColor } from '../palette';
import { pruneStaleTakeLanes } from '../takes';
import {
  DEFAULT_AUX_RETURN_CHANNEL,
  DEFAULT_BUS,
  DEFAULT_FX,
  DEFAULT_SPATIAL,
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
  isDrumStem,
  isTrackSynthModified,
  synthVersionHasContent,
  type AuxReturns,
  type DAWState,
  type DAWTrack,
  type Freeze,
  type Revision,
  type Revisions,
  type SynthTrackVersion,
  type WaveSculptState,
} from '../types';
import { normalizeSectionEdits } from './sections';
import { syncActiveSynthVersion } from './synths';
import { consolidateCanonicalTracks } from './tracks';
import type { HistoryRuntime } from './history';

function serializeRevision(rev: Revision): Revision {
  return {
    clips: (rev.clips ?? []).map(stripClipBuffer),
    devices: structuredClone(rev.devices ?? []),
    ...(rev.sculpt ? { sculpt: structuredClone(rev.sculpt) } : {}),
    ...(rev.pianoRollNotes ? { pianoRollNotes: structuredClone(rev.pianoRollNotes) } : {}),
    ...(rev.sequencerVoices ? { sequencerVoices: structuredClone(rev.sequencerVoices) } : {}),
    ...(rev.strudelCode !== undefined ? { strudelCode: rev.strudelCode } : {}),
  };
}

function serializeRevisions(revs: Revisions): Revisions {
  return {
    active: revs.active === 'Alt' ? 'Alt' : 'Main',
    main: serializeRevision(revs.main),
    ...(revs.alt ? { alt: serializeRevision(revs.alt) } : {}),
  };
}

function hydrateRevisions(raw: unknown): Revisions | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Partial<Revisions>;
  if (!obj.main || typeof obj.main !== 'object') return undefined;
  const cleanRev = (r: Partial<Revision>): Revision => ({
    clips: Array.isArray(r.clips) ? structuredClone(r.clips) : [],
    devices: Array.isArray(r.devices) ? structuredClone(r.devices) : [],
    ...(r.sculpt && typeof r.sculpt === 'object' ? { sculpt: structuredClone(r.sculpt) } : {}),
    ...(Array.isArray(r.pianoRollNotes) ? { pianoRollNotes: structuredClone(r.pianoRollNotes) } : {}),
    ...(Array.isArray(r.sequencerVoices) ? { sequencerVoices: structuredClone(r.sequencerVoices) } : {}),
    ...(typeof r.strudelCode === 'string' ? { strudelCode: r.strudelCode } : {}),
  });
  return {
    active: obj.active === 'Alt' ? 'Alt' : 'Main',
    main: cleanRev(obj.main),
    ...(obj.alt && typeof obj.alt === 'object' ? { alt: cleanRev(obj.alt) } : {}),
  };
}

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
          Boolean(t.instrumentKind) ||
          ((t.type === 'pianoroll' ||
            t.type === 'sequencer' ||
            t.type === 'strudel' ||
            Boolean(t.versions && t.versions.length > 0)) &&
            isTrackSynthModified(t)),
      )
      .map((t) => {
        const synced = syncActiveSynthVersion(t);
        const effectiveType = isDrumStem(synced) ? 'sequencer' : synced.type;
        return {
          id: synced.id,
          name: synced.name,
          type: effectiveType,
          ...(synced.instrumentKind ? { instrumentKind: synced.instrumentKind } : {}),
          color: synced.color,
          volume: synced.mixer?.volume ?? synced.volume,
          pan: synced.mixer?.pan ?? synced.pan,
          muted: Boolean(synced.mixer?.muted ?? synced.muted),
          solo: Boolean(synced.mixer?.solo ?? synced.solo),
          fx: synced.fx,
          devices: synced.devices ?? [],
          bus: synced.bus,
          spatial: synced.spatial,
          armed: synced.armed,
          monitor: synced.monitor,
          ...(synced.inputChannel ? { inputChannel: synced.inputChannel } : {}),
          autoMode: synced.autoMode,
          ...(synced.sculpt ? { sculpt: synced.sculpt } : {}),
          ...(synced.frozen
            ? {
                frozen: {
                  ...(synced.frozen.opfsKey ? { opfsKey: synced.frozen.opfsKey } : {}),
                  clips: synced.frozen.clips.map(stripClipBuffer),
                  devices: structuredClone(synced.frozen.devices),
                  ...(synced.frozen.fx ? { fx: structuredClone(synced.frozen.fx) } : {}),
                  ...(synced.frozen.spatial ? { spatial: structuredClone(synced.frozen.spatial) } : {}),
                  ...(synced.frozen.sculpt ? { sculpt: structuredClone(synced.frozen.sculpt) } : {}),
                },
              }
            : {}),
          ...(synced.revisions ? { revisions: serializeRevisions(synced.revisions) } : {}),
          clips: synced.clips.map(stripClipBuffer),
          sequencerVoices: synced.sequencerVoices,
          drumPattern: synced.drumPattern,
          pianoRollNotes: synced.pianoRollNotes,
          midiNotes: synced.midiNotes,
          samplerZones: synced.samplerZones,
          strudelCode: synced.strudelCode,
          patternCode: synced.patternCode,
          versions: synced.versions,
          activeVersionId: synced.activeVersionId,
        };
      });

    const synthTrackIds = new Set(synthTracks.map((t) => t.id));
    const customTracks = state.tracks
      .filter(
        (t) =>
          !synthTrackIds.has(t.id) &&
          t.id !== 'master' &&
          (t.type === 'aux' ||
            t.type === 'bus' ||
            t.kind === 'bus' ||
            t.id.startsWith('paste-') ||
            (t.type === 'sample' && !t.hasOriginalStem) ||
            (t.type !== 'stem' && !t.hasOriginalStem)),
      )
      .map((t) => ({
        id: t.id,
        name: t.name,
        type: t.type,
        ...(t.kind ? { kind: t.kind } : {}),
        color: t.color,
        ...(t.layerName ? { layerName: t.layerName } : {}),
        ...(t.stemType ? { stemType: t.stemType } : {}),
        ...(t.activeTakeId ? { activeTakeId: t.activeTakeId } : {}),
        volume: t.mixer?.volume ?? t.volume,
        pan: t.mixer?.pan ?? t.pan,
        muted: Boolean(t.mixer?.muted ?? t.muted),
        solo: Boolean(t.mixer?.solo ?? t.solo),
        fx: t.fx,
        devices: t.devices ?? [],
        bus: t.bus,
        spatial: t.spatial,
        armed: t.armed,
        monitor: t.monitor,
        ...(t.inputChannel ? { inputChannel: t.inputChannel } : {}),
        autoMode: t.autoMode,
        sculpt: t.sculpt,
        ...(Array.isArray(t.pitchBlobs) ? { pitchBlobs: structuredClone(t.pitchBlobs) } : {}),
        ...(Array.isArray(t.samplerZones) ? { samplerZones: structuredClone(t.samplerZones) } : {}),
        ...(Array.isArray(t.takeLanes) ? { takeLanes: structuredClone(t.takeLanes) } : {}),
        ...(typeof t.takeLanesExpanded === 'boolean' ? { takeLanesExpanded: t.takeLanesExpanded } : {}),
        mounted: t.mounted !== false,
        ...(t.frozen
          ? {
              frozen: {
                ...(t.frozen.opfsKey ? { opfsKey: t.frozen.opfsKey } : {}),
                clips: t.frozen.clips.map(stripClipBuffer),
                devices: structuredClone(t.frozen.devices),
                ...(t.frozen.fx ? { fx: structuredClone(t.frozen.fx) } : {}),
                ...(t.frozen.spatial ? { spatial: structuredClone(t.frozen.spatial) } : {}),
                ...(t.frozen.sculpt ? { sculpt: structuredClone(t.frozen.sculpt) } : {}),
              },
            }
          : {}),
        ...(t.revisions ? { revisions: serializeRevisions(t.revisions) } : {}),
        clips: t.clips.map(stripClipBuffer),
      }));

    const trackEdits: Record<string, any> = {};
    for (const t of state.tracks) {
      const key = t.id === 'master' ? 'master' : (t.layerName || t.id);
      const clipSculpts: Record<string, WaveSculptState> = {};
      for (const c of t.clips) {
        if (c.sculpt) clipSculpts[c.id] = c.sculpt;
      }
      trackEdits[key] = {
        trackId: t.id,
        name: t.name,
        type: t.type,
        ...(t.kind ? { kind: t.kind } : {}),
        color: t.color,
        ...(t.layerName ? { layerName: t.layerName } : {}),
        ...(t.stemType ? { stemType: t.stemType } : {}),
        ...(t.activeTakeId ? { activeTakeId: t.activeTakeId } : {}),
        volume: t.mixer?.volume ?? t.volume,
        pan: t.mixer?.pan ?? t.pan,
        muted: t.mounted === false ? false : Boolean(t.mixer?.muted ?? t.muted),
        solo: Boolean(t.mixer?.solo ?? t.solo),
        fx: t.fx,
        devices: t.devices ?? [],
        bus: t.bus,
        spatial: t.spatial,
        armed: t.armed,
        monitor: t.monitor,
        ...(t.inputChannel ? { inputChannel: t.inputChannel } : {}),
        takeLanes: t.takeLanes,
        takeLanesExpanded: t.takeLanesExpanded,
        autoMode: t.autoMode,
        sculpt: t.sculpt,
        ...(Array.isArray(t.pitchBlobs) ? { pitchBlobs: structuredClone(t.pitchBlobs) } : {}),
        ...(Array.isArray(t.samplerZones) ? { samplerZones: structuredClone(t.samplerZones) } : {}),
        clipSculpts,
        ...(t.frozen
          ? {
              frozen: {
                ...(t.frozen.opfsKey ? { opfsKey: t.frozen.opfsKey } : {}),
                clips: t.frozen.clips.map(stripClipBuffer),
                devices: structuredClone(t.frozen.devices),
                ...(t.frozen.fx ? { fx: structuredClone(t.frozen.fx) } : {}),
                ...(t.frozen.spatial ? { spatial: structuredClone(t.frozen.spatial) } : {}),
                ...(t.frozen.sculpt ? { sculpt: structuredClone(t.frozen.sculpt) } : {}),
              },
            }
          : {}),
        ...(t.revisions ? { revisions: serializeRevisions(t.revisions) } : {}),
        clips: t.clips.map(stripClipBuffer),
      };
    }

    return {
      songId: state.songId,
      ...(state.bpmSource === 'user' ? { bpm: state.bpm } : {}),
      sectionEdits: state.sectionEdits,
      originals: state.originals,
      matchTargetLufs: state.matchTargetLufs,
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
      midiMappings: state.midiMappings,
      metronomeEnabled: state.metronomeEnabled,
      countInBars: state.countInBars,
      dimSolo: state.dimSolo,
      monoMaster: state.monoMaster,
      controlRoom: structuredClone(state.controlRoom),
      synthTracks,
      customTracks,
      trackEdits,
    };
  },

  hydrateWipSnapshot: (wip) => {
    if (!wip || typeof wip !== 'object') return;
    const state = get();
    let nextTracks = [...state.tracks];

    // Hydrate synthTracks FIRST so subsequent trackEdits match newly restored instrument/synth tracks
    const savedSynthetics = Array.isArray(wip.synthTracks) ? wip.synthTracks : [];
    for (const rawSynth of savedSynthetics) {
      if (!rawSynth || !rawSynth.type) continue;
      if (rawSynth.instrumentKind) {
        const vol = typeof rawSynth.volume === 'number' ? rawSynth.volume : 1.0;
        const pan = typeof rawSynth.pan === 'number' ? rawSynth.pan : 0;
        const muted = typeof rawSynth.muted === 'boolean' ? rawSynth.muted : false;
        const solo = typeof rawSynth.solo === 'boolean' ? rawSynth.solo : false;
        const hydratedInst: DAWTrack = {
          id: rawSynth.id || `inst-${rawSynth.instrumentKind}-${Date.now().toString(36)}`,
          name: rawSynth.name || 'Instrument',
          type: rawSynth.type,
          instrumentKind: rawSynth.instrumentKind,
          color: rawSynth.color || getStemColor(rawSynth.type),
          volume: vol,
          pan,
          muted,
          solo,
          mixer: { volume: vol, pan, muted, solo },
          fx: rawSynth.fx ? { ...DEFAULT_FX, ...rawSynth.fx } : structuredClone(DEFAULT_FX),
          devices: Array.isArray(rawSynth.devices) ? structuredClone(rawSynth.devices) : [],
          bus: rawSynth.bus ? { ...DEFAULT_BUS, ...rawSynth.bus } : createDefaultBus(),
          spatial: rawSynth.spatial ? { ...DEFAULT_SPATIAL, ...rawSynth.spatial } : createDefaultSpatial(),
          ...(typeof rawSynth.armed === 'boolean' ? { armed: rawSynth.armed, recordArmed: rawSynth.armed } : {}),
          ...(typeof rawSynth.monitor === 'string' ? { monitor: rawSynth.monitor } : {}),
          ...(rawSynth.inputChannel === 'stereo' || rawSynth.inputChannel === 'left' || rawSynth.inputChannel === 'right'
            ? { inputChannel: rawSynth.inputChannel }
            : {}),
          ...(typeof rawSynth.autoMode === 'string' ? { autoMode: rawSynth.autoMode } : {}),
          ...(rawSynth.frozen && typeof rawSynth.frozen === 'object'
            ? { frozen: structuredClone(rawSynth.frozen) as Freeze }
            : {}),
          ...(hydrateRevisions(rawSynth.revisions) ? { revisions: hydrateRevisions(rawSynth.revisions) } : {}),
          hasOriginalStem: false,
          mounted: true,
          isWip: true,
          clips: Array.isArray(rawSynth.clips) ? structuredClone(rawSynth.clips) : [],
          ...(rawSynth.sequencerVoices ? { sequencerVoices: structuredClone(rawSynth.sequencerVoices) } : {}),
          ...(rawSynth.drumPattern ? { drumPattern: structuredClone(rawSynth.drumPattern) } : {}),
          ...(rawSynth.pianoRollNotes ? { pianoRollNotes: structuredClone(rawSynth.pianoRollNotes) } : {}),
          ...(rawSynth.midiNotes ? { midiNotes: structuredClone(rawSynth.midiNotes) } : {}),
          ...(Array.isArray(rawSynth.samplerZones) ? { samplerZones: structuredClone(rawSynth.samplerZones) } : {}),
          ...(typeof rawSynth.strudelCode === 'string' ? { strudelCode: rawSynth.strudelCode } : {}),
          ...(typeof rawSynth.patternCode === 'string' ? { patternCode: rawSynth.patternCode } : {}),
        };
        const idxById = nextTracks.findIndex((t) => t.id === hydratedInst.id);
        if (idxById >= 0) nextTracks[idxById] = hydratedInst;
        else nextTracks.push(hydratedInst);
        continue;
      }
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
      const muted = typeof rawSynth.muted === 'boolean' ? rawSynth.muted : true;
      const solo = typeof rawSynth.solo === 'boolean' ? rawSynth.solo : false;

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
        muted,
        solo,
        mixer: { volume: vol, pan, muted, solo },
        fx: rawSynth.fx ? { ...DEFAULT_FX, ...rawSynth.fx } : structuredClone(DEFAULT_FX),
        devices: Array.isArray(rawSynth.devices) ? structuredClone(rawSynth.devices) : [],
        bus: rawSynth.bus ? { ...DEFAULT_BUS, ...rawSynth.bus } : createDefaultBus(),
        spatial: rawSynth.spatial ? { ...DEFAULT_SPATIAL, ...rawSynth.spatial } : createDefaultSpatial(),
        ...(typeof rawSynth.armed === 'boolean' ? { armed: rawSynth.armed, recordArmed: rawSynth.armed } : {}),
        ...(typeof rawSynth.monitor === 'string' ? { monitor: rawSynth.monitor } : {}),
        ...(typeof rawSynth.autoMode === 'string' ? { autoMode: rawSynth.autoMode } : {}),
        ...(rawSynth.sculpt ? { sculpt: structuredClone(rawSynth.sculpt) } : {}),
        ...(rawSynth.frozen && typeof rawSynth.frozen === 'object'
          ? { frozen: structuredClone(rawSynth.frozen) as Freeze }
          : {}),
        ...(hydrateRevisions(rawSynth.revisions) ? { revisions: hydrateRevisions(rawSynth.revisions) } : {}),
        hasOriginalStem: false,
        mounted: !muted,
        isWip: true,
        clips: Array.isArray(rawSynth.clips) ? structuredClone(rawSynth.clips) : [],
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

    // Hydrate persisted non-instrument custom tracks (dynamic Aux 3–16, paste-*, custom sample tracks)
    const upsertCustomTrack = (rawCustom: any, fallbackId?: string) => {
      const id = String(rawCustom?.id || rawCustom?.trackId || fallbackId || '').trim();
      if (!id || id === 'master') return;
      const isBusTrack =
        rawCustom?.type === 'bus' ||
        rawCustom?.kind === 'bus' ||
        id === 'group1' ||
        id === 'group2' ||
        id === 'group3' ||
        id === 'group4';
      const trackType: DAWTrack['type'] =
        isBusTrack
          ? 'bus'
          : rawCustom?.type === 'aux' || id.startsWith('aux-')
            ? 'aux'
            : rawCustom?.type === 'sample' || id.startsWith('paste-')
              ? 'sample'
              : rawCustom?.type === 'stem'
                ? 'stem'
                : 'sample';
      const vol = typeof rawCustom?.volume === 'number' ? rawCustom.volume : 1.0;
      const pan = typeof rawCustom?.pan === 'number' ? rawCustom.pan : 0;
      const muted = typeof rawCustom?.muted === 'boolean' ? rawCustom.muted : false;
      const solo = typeof rawCustom?.solo === 'boolean' ? rawCustom.solo : false;
      const defaultBus =
        trackType === 'aux'
          ? { ...createDefaultBus(), outBus: 'master', soloSafe: true }
          : createDefaultBus();
      const hydratedCustom: DAWTrack = {
        id,
        name:
          rawCustom?.name ||
          (trackType === 'bus' && id.startsWith('group')
            ? `Group ${id.slice(5)}`
            : trackType === 'aux' && id.startsWith('aux-')
              ? `Aux ${Number(id.slice(4)) + 1}`
              : trackType === 'aux'
                ? 'Aux'
                : 'Sample'),
        type: trackType,
        ...(trackType === 'bus' ? { kind: 'bus' as const } : {}),
        color:
          rawCustom?.color ||
          (trackType === 'bus'
            ? 'var(--amber)'
            : trackType === 'aux'
              ? 'var(--cyan)'
              : getStemColor(trackType)),
        ...(typeof rawCustom?.layerName === 'string' ? { layerName: rawCustom.layerName } : {}),
        ...(typeof rawCustom?.stemType === 'string' ? { stemType: rawCustom.stemType } : {}),
        ...(typeof rawCustom?.activeTakeId === 'string' ? { activeTakeId: rawCustom.activeTakeId } : {}),
        volume: vol,
        pan,
        muted,
        solo,
        mixer: { volume: vol, pan, muted, solo },
        fx: rawCustom?.fx ? { ...DEFAULT_FX, ...rawCustom.fx } : structuredClone(DEFAULT_FX),
        devices: Array.isArray(rawCustom?.devices) ? structuredClone(rawCustom.devices) : [],
        bus: rawCustom?.bus ? { ...defaultBus, ...rawCustom.bus } : defaultBus,
        spatial: rawCustom?.spatial ? { ...DEFAULT_SPATIAL, ...rawCustom.spatial } : createDefaultSpatial(),
        ...(typeof rawCustom?.armed === 'boolean' ? { armed: rawCustom.armed, recordArmed: rawCustom.armed } : {}),
        ...(typeof rawCustom?.monitor === 'string' ? { monitor: rawCustom.monitor } : {}),
        ...(rawCustom?.inputChannel === 'stereo' || rawCustom?.inputChannel === 'left' || rawCustom?.inputChannel === 'right'
          ? { inputChannel: rawCustom.inputChannel }
          : {}),
        ...(typeof rawCustom?.autoMode === 'string' ? { autoMode: rawCustom.autoMode } : {}),
        ...(rawCustom?.sculpt ? { sculpt: structuredClone(rawCustom.sculpt) } : {}),
        ...(Array.isArray(rawCustom?.pitchBlobs) ? { pitchBlobs: structuredClone(rawCustom.pitchBlobs) } : {}),
        ...(Array.isArray(rawCustom?.samplerZones) ? { samplerZones: structuredClone(rawCustom.samplerZones) } : {}),
        ...(Array.isArray(rawCustom?.takeLanes) ? { takeLanes: structuredClone(rawCustom.takeLanes) } : {}),
        ...(typeof rawCustom?.takeLanesExpanded === 'boolean'
          ? { takeLanesExpanded: rawCustom.takeLanesExpanded }
          : {}),
        ...(rawCustom?.frozen && typeof rawCustom.frozen === 'object'
          ? { frozen: structuredClone(rawCustom.frozen) as Freeze }
          : {}),
        ...(hydrateRevisions(rawCustom?.revisions) ? { revisions: hydrateRevisions(rawCustom.revisions) } : {}),
        hasOriginalStem: false,
        mounted: rawCustom?.mounted !== false,
        isWip: true,
        clips: Array.isArray(rawCustom?.clips) ? structuredClone(rawCustom.clips) : [],
      };
      const existingIdx = nextTracks.findIndex((t) => t.id === hydratedCustom.id);
      if (existingIdx >= 0) nextTracks[existingIdx] = hydratedCustom;
      else nextTracks.push(hydratedCustom);
    };

    const savedCustomTracks = Array.isArray(wip.customTracks) ? wip.customTracks : [];
    for (const rawCustom of savedCustomTracks) {
      if (rawCustom && typeof rawCustom === 'object') {
        upsertCustomTrack(rawCustom);
      }
    }

    const trackEditsPre = wip.trackEdits && typeof wip.trackEdits === 'object' ? wip.trackEdits : {};
    for (const [editKey, editVal] of Object.entries(trackEditsPre)) {
      if (!editVal || typeof editVal !== 'object') continue;
      const tid = String((editVal as any).trackId || editKey);
      if (tid === 'master' || nextTracks.some((t) => t.id === tid || t.layerName === editKey)) {
        continue;
      }
      const isDynamicAux = (editVal as any).type === 'aux' || tid.startsWith('aux-');
      const isGroupBus =
        (editVal as any).type === 'bus' ||
        (editVal as any).kind === 'bus' ||
        tid === 'group1' ||
        tid === 'group2' ||
        tid === 'group3' ||
        tid === 'group4';
      const isPasteTrack = tid.startsWith('paste-');
      const isCustomSample = (editVal as any).type === 'sample';
      if (isDynamicAux || isGroupBus || isPasteTrack || isCustomSample) {
        upsertCustomTrack(editVal, tid);
      }
    }

    if (wip.auxBuses && typeof wip.auxBuses === 'object') {
      for (const [idxStr, auxTrackId] of Object.entries(wip.auxBuses)) {
        const idx = Number(idxStr);
        if (!Number.isFinite(idx) || idx < 2 || idx >= 16 || typeof auxTrackId !== 'string' || !auxTrackId) {
          continue;
        }
        if (!nextTracks.some((t) => t.id === auxTrackId)) {
          upsertCustomTrack(
            {
              id: auxTrackId,
              name: `Aux ${Math.round(idx) + 1}`,
              type: 'aux',
              bus: { ...createDefaultBus(), outBus: 'master', soloSafe: true },
            },
            auxTrackId,
          );
        }
      }
    }

    nextTracks = consolidateCanonicalTracks(nextTracks, true);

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
            .filter(
              (c: any) =>
                c &&
                (typeof c.url === 'string' || typeof c.opfsKey === 'string') &&
                typeof c.duration === 'number' &&
                c.duration > 0,
            )
            .map((c: any) => {
              const clipId = String(c.id || `clip-${t.id}`);
              const opfsKey =
                typeof c.opfsKey === 'string' && c.opfsKey.trim().length > 0
                  ? c.opfsKey.trim()
                  : undefined;
              const rawUrl = typeof c.url === 'string' ? c.url : '';
              const useFreshCanonical = Boolean(
                !opfsKey &&
                  canonicalOriginalUrl &&
                  rawUrl !== canonicalOriginalUrl &&
                  (clipId === canonicalClipId || historicalTakeUrls?.has(rawUrl)),
              );
              const resolvedUrl = opfsKey
                ? !rawUrl || rawUrl.startsWith('blob:') || rawUrl.startsWith('opfs://')
                  ? `opfs://${opfsKey}`
                  : rawUrl
                : useFreshCanonical
                  ? canonicalOriginalUrl!
                  : rawUrl;
              const startTime = Number(c.startTime || 0);
              const offset = Number(c.offset || 0);
              const duration =
                useFreshCanonical && clipId === canonicalClipId && startTime === 0 && offset === 0 && canonicalDur
                  ? canonicalDur
                  : Number(c.duration);
              return {
                id: clipId,
                name: String(c.name || t.name),
                url: resolvedUrl,
                ...(opfsKey ? { opfsKey } : {}),
                ...(c.cas && typeof c.cas === 'object' ? { cas: structuredClone(c.cas) } : {}),
                startTime,
                offset,
                duration,
                ...(typeof c.origin === 'number' ? { origin: c.origin } : {}),
                ...(typeof c.fadeIn === 'number' ? { fadeIn: c.fadeIn } : {}),
                ...(typeof c.fadeOut === 'number' ? { fadeOut: c.fadeOut } : {}),
                ...(typeof c.fadeCurve === 'string' ? { fadeCurve: c.fadeCurve } : {}),
                ...(typeof c.fadeInShape === 'number' ? { fadeInShape: c.fadeInShape } : {}),
                ...(typeof c.fadeInBend === 'number' ? { fadeInBend: c.fadeInBend } : {}),
                ...(typeof c.fadeOutShape === 'number' ? { fadeOutShape: c.fadeOutShape } : {}),
                ...(typeof c.fadeOutBend === 'number' ? { fadeOutBend: c.fadeOutBend } : {}),
                ...(typeof c.gainDb === 'number' ? { gainDb: c.gainDb } : {}),
                ...(typeof c.pan === 'number' ? { pan: c.pan } : {}),
                ...(Array.isArray(c.gainEnvelope) ? { gainEnvelope: structuredClone(c.gainEnvelope) } : {}),
                ...(Array.isArray(c.devices) ? { devices: structuredClone(c.devices) } : {}),
                ...(typeof c.reversed === 'boolean' ? { reversed: c.reversed } : {}),
                ...(typeof c.warpMode === 'string' ? { warpMode: c.warpMode } : {}),
                ...(Array.isArray(c.warpMarkers) ? { warpMarkers: structuredClone(c.warpMarkers) } : {}),
                ...(Array.isArray(c.anchors) ? { anchors: structuredClone(c.anchors) } : {}),
                ...(Array.isArray(c.pitchBlobs) ? { pitchBlobs: structuredClone(c.pitchBlobs) } : {}),
                ...(typeof c.takeLaneId === 'string' ? { takeLaneId: c.takeLaneId } : {}),
                ...(typeof c.muted === 'boolean' ? { muted: c.muted } : {}),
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
        ...(typeof edit.armed === 'boolean' ? { armed: edit.armed, recordArmed: edit.armed } : {}),
        ...(typeof edit.monitor === 'string' ? { monitor: edit.monitor } : {}),
        ...(edit.inputChannel === 'stereo' || edit.inputChannel === 'left' || edit.inputChannel === 'right'
          ? { inputChannel: edit.inputChannel }
          : {}),
        ...(Array.isArray(edit.takeLanes) ? { takeLanes: structuredClone(edit.takeLanes) } : {}),
        ...(typeof edit.takeLanesExpanded === 'boolean' ? { takeLanesExpanded: edit.takeLanesExpanded } : {}),
        ...(typeof edit.autoMode === 'string' ? { autoMode: edit.autoMode } : {}),
        ...(Array.isArray(edit.pitchBlobs) ? { pitchBlobs: structuredClone(edit.pitchBlobs) } : {}),
        ...(Array.isArray(edit.samplerZones) ? { samplerZones: structuredClone(edit.samplerZones) } : {}),
        ...(edit.frozen && typeof edit.frozen === 'object'
          ? { frozen: structuredClone(edit.frozen) as Freeze }
          : {}),
        ...(hydrateRevisions(edit.revisions) ? { revisions: hydrateRevisions(edit.revisions) } : {}),
        sculpt,
        clips: restoredClips,
      };
    });

    nextTracks = consolidateCanonicalTracks(nextTracks, true);
    nextTracks = pruneStaleTakeLanes(nextTracks, state.takes, state.duration);
    const restoredSectionEdits = normalizeSectionEdits(wip.sectionEdits, true);

    const restoredAuxReturnsRaw: AuxReturns | undefined =
      wip.auxReturns && typeof wip.auxReturns === 'object'
        ? {
            a: {
              ...DEFAULT_AUX_RETURN_CHANNEL,
              ...(wip.auxReturns.a ?? {}),
              devices: Array.isArray(wip.auxReturns.a?.devices)
                ? structuredClone(wip.auxReturns.a.devices)
                : [],
            },
            b: {
              ...DEFAULT_AUX_RETURN_CHANNEL,
              ...(wip.auxReturns.b ?? {}),
              devices: Array.isArray(wip.auxReturns.b?.devices)
                ? structuredClone(wip.auxReturns.b.devices)
                : [],
            },
          }
        : undefined;

    const restoredAuxReturns = restoredAuxReturnsRaw;
    const restoredAuxBuses =
      wip.auxBuses && typeof wip.auxBuses === 'object'
        ? ({ ...wip.auxBuses } as Record<number, any>)
        : undefined;
    const restoredOriginals = Array.isArray(wip.originals)
      ? wip.originals
          .filter(
            (r: any) =>
              r &&
              typeof r.start === 'number' &&
              Number.isFinite(r.start) &&
              typeof r.end === 'number' &&
              Number.isFinite(r.end) &&
              r.end > r.start,
          )
          .map((r: any) => ({ start: Number(r.start), end: Number(r.end) }))
      : undefined;

    history.runApplying(() => {
      set({
        tracks: nextTracks,
        selectedTrackId: nextTracks.some((t) => t.id === state.selectedTrackId) ? state.selectedTrackId : 'master',
        sectionEdits: restoredSectionEdits,
        ...(restoredOriginals !== undefined ? { originals: restoredOriginals } : {}),
        ...(typeof wip.matchTargetLufs === 'number' ? { matchTargetLufs: wip.matchTargetLufs } : {}),
        ...(Array.isArray(wip.automationLanes) ? { automationLanes: structuredClone(wip.automationLanes) } : {}),
        ...(Array.isArray(wip.modRoutes) ? { modRoutes: structuredClone(wip.modRoutes) } : {}),
        ...(restoredAuxReturns ? { auxReturns: restoredAuxReturns } : {}),
        ...(restoredAuxBuses ? { auxBuses: restoredAuxBuses } : {}),
        ...(Array.isArray(wip.tempoMap) ? { tempoMap: structuredClone(wip.tempoMap) } : {}),
        ...(Array.isArray(wip.meterMap) ? { meterMap: structuredClone(wip.meterMap) } : {}),
        ...(Array.isArray(wip.markers) ? { markers: structuredClone(wip.markers) } : {}),
        ...(Array.isArray(wip.vcaGroups) ? { vcaGroups: structuredClone(wip.vcaGroups) } : {}),
        ...(Array.isArray(wip.modMacros) && wip.modMacros.length === 4
          ? { modMacros: [...wip.modMacros] as [number, number, number, number] }
          : {}),
        ...(Array.isArray(wip.modSources) ? { modSources: structuredClone(wip.modSources) } : {}),
        ...(Array.isArray(wip.globalModRoutes) ? { globalModRoutes: structuredClone(wip.globalModRoutes) } : {}),
        ...(Array.isArray(wip.midiMappings) ? { midiMappings: structuredClone(wip.midiMappings) } : {}),
        ...(typeof wip.metronomeEnabled === 'boolean' ? { metronomeEnabled: wip.metronomeEnabled } : {}),
        ...(wip.countInBars === 0 || wip.countInBars === 1 || wip.countInBars === 2
          ? { countInBars: wip.countInBars }
          : {}),
        ...(typeof wip.dimSolo === 'boolean' ? { dimSolo: wip.dimSolo } : {}),
        ...(typeof wip.monoMaster === 'boolean' ? { monoMaster: wip.monoMaster } : {}),
        ...(wip.controlRoom && typeof wip.controlRoom === 'object'
          ? {
              controlRoom: {
                ...createDefaultControlRoomState(),
                ...structuredClone(wip.controlRoom),
              },
            }
          : {}),
        ...(typeof wip.bpm === 'number' && wip.bpm > 0 ? { bpm: wip.bpm, bpmSource: 'user' as const } : {}),
      });
    });

    const hydratedState = get();
    if (typeof wip.bpm === 'number' && wip.bpm > 0) {
      dawEngine.setBpm(hydratedState.bpm);
    }
    if (Array.isArray(wip.tempoMap)) dawEngine.setTempoMap(hydratedState.tempoMap);
    if (Array.isArray(wip.meterMap)) dawEngine.setMeterMap(hydratedState.meterMap);
    if (Array.isArray(wip.vcaGroups)) dawEngine.syncVcaGroups(hydratedState.vcaGroups);
    if (restoredAuxReturns) dawEngine.syncAuxReturns(hydratedState.auxReturns);
    if (wip.auxBuses && typeof wip.auxBuses === 'object') dawEngine.syncAuxBuses(hydratedState.auxBuses);
    if (typeof wip.metronomeEnabled === 'boolean') {
      dawEngine.setMetronome(hydratedState.metronomeEnabled);
    }
    if (typeof wip.monoMaster === 'boolean' && !(wip.controlRoom && typeof wip.controlRoom === 'object')) {
      const nextCr = {
        ...hydratedState.controlRoom,
        checkMode: (hydratedState.monoMaster ? 'mono' : 'stereo') as typeof hydratedState.controlRoom.checkMode,
      };
      set({ controlRoom: nextCr });
      dawEngine.setMonitorState(nextCr);
    }
    if (typeof wip.dimSolo === 'boolean') {
      dawEngine.setDimSolo(hydratedState.dimSolo);
    }
    if (wip.controlRoom && typeof wip.controlRoom === 'object') {
      dawEngine.setMonitorState(hydratedState.controlRoom);
      if (Array.isArray(hydratedState.controlRoom.calBands)) {
        for (const b of hydratedState.controlRoom.calBands) {
          dawEngine.setMonitorCalBand(b.band, b.freq, b.gainDb, b.q);
        }
      }
      dawEngine.setMonitorTalkbackDim(Boolean(hydratedState.controlRoom.talkbackDim));
      dawEngine.setMonitorMute(Boolean(hydratedState.controlRoom.muted));
    }

    for (const track of nextTracks) {
      const hasSamplerZones = Array.isArray(track.samplerZones) && track.samplerZones.length > 0;
      const isSynthOrSampler =
        track.type === 'sequencer' ||
        track.type === 'pianoroll' ||
        track.type === 'strudel' ||
        track.instrumentKind === 'sampler' ||
        hasSamplerZones;
      if (isSynthOrSampler) {
        dawEngine.scheduleTrack(track);
      }
      if (track.type !== 'sequencer' && track.type !== 'pianoroll' && track.type !== 'strudel') {
        dawEngine.syncTrackClips(track);
      }
      if (track.fx) {
        dawEngine.updateTrackFx(track.id, track.fx);
      }
      dawEngine.updateTrackDevices(track.id, track.devices ?? []);
      const trackBlobs =
        track.clips.find((c) => Array.isArray(c.pitchBlobs) && c.pitchBlobs.length > 0)?.pitchBlobs ??
        track.pitchBlobs;
      const pitchDev = (track.devices ?? []).find((d) => d.kind === 'pitch');
      if (pitchDev && trackBlobs && trackBlobs.length > 0) {
        void dawEngine
          .setPitchBlobs(track.id, pitchDev.id, trackBlobs)
          .catch((err) => console.warn('[wip] setPitchBlobs hydrate failed:', err));
      }
      if (track.bus) {
        dawEngine.updateTrackBus(track.id, track.bus);
      }
      if (track.spatial) {
        dawEngine.updateTrackSpatial(track.id, track.spatial);
      }
      if (track.mixer) {
        dawEngine.updateTrackMixer(track.id, track.mixer as any);
      }
      if (track.sculpt || track.clips.some((c) => Boolean(c.sculpt))) {
        dawEngine.applyTrackSculpt(track.id);
      }
    }

    for (const track of nextTracks) {
      dawEngine.clearAutomation(track.id);
    }
    for (const lane of hydratedState.automationLanes) {
      dawEngine.setAutomationLane(lane);
    }
    dawEngine.syncSectionEdits(restoredSectionEdits);
    if (restoredOriginals !== undefined) {
      dawEngine.syncOriginals();
    }
    dawEngine.syncModRoutes(hydratedState.modRoutes, nextTracks);
    if (Array.isArray(wip.modMacros) || Array.isArray(wip.modSources) || Array.isArray(wip.globalModRoutes)) {
      dawEngine.syncGlobalMods(
        hydratedState.modMacros,
        hydratedState.modSources,
        hydratedState.globalModRoutes,
        nextTracks,
      );
    }
    void wclapHost.hydrateTracks(nextTracks, hydratedState.auxReturns, hydratedState.auxBuses);
  },

  discardWipEdits: async () => {
    const state = get();
    const songId = state.songId;
    if (!songId) return;
    for (const t of state.tracks) {
      for (const c of t.clips) {
        if (c.opfsKey) {
          void opfsStore.delete(c.opfsKey).catch((err) => {
            console.warn('[wip] failed to delete cached clip audio:', err);
          });
        }
      }
    }
    clearWip(songId);
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.removeItem(`wip:${songId}`);
        localStorage.removeItem(`rawchunks:wip:${songId}`);
      }
    } catch (err) {
      console.warn('[wip] failed to remove localStorage WIP keys:', err);
    }
    try {
      await api.fetch(`/api/editing/wip/${encodeURIComponent(songId)}`, {
        method: 'DELETE',
      });
    } catch (err) {
      console.warn('[wip] failed to delete remote WIP snapshot:', err);
    }
    try {
      await api.fetch('/api/editing/reset', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ songId }),
      });
    } catch (err) {
      console.warn('[wip] failed to reset remote editing state:', err);
    }

    for (const t of state.tracks) {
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

    const cleanTracks = state.tracks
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

    const freshAux = createDefaultAuxReturns();
    const freshTempo = createDefaultTempoMap(state.bpm);
    const freshMeter = createDefaultMeterMap(state.timeSignature);
    const freshVca = createDefaultVcaGroups();
    const freshMacros = createDefaultModMacros();
    const freshSources = createDefaultModSources();
    set({
      tracks: cleanTracks,
      selectedTrackId: 'master',
      selection: null,
      sectionEdits: [],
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

    wclapHost.destroyAll();
    for (const t of cleanTracks) {
      dawEngine.clearAutomation(t.id);
    }
    dawEngine.syncSectionEdits([]);
    dawEngine.setTempoMap(freshTempo);
    dawEngine.setMeterMap(freshMeter);
    dawEngine.syncVcaGroups(freshVca);
    dawEngine.syncAuxReturns(freshAux);
    dawEngine.syncAuxBuses({});
    dawEngine.setMetronome(false);
    dawEngine.setAbCompare(false);
    dawEngine.syncModRoutes([], cleanTracks);
    dawEngine.clearGlobalMods();
    dawEngine.syncAllTracks(cleanTracks, get().bpm);
    toast.success('All uncommitted WIP layers, mixer, FX, and wave sculpts discarded');
  },
  });
}
