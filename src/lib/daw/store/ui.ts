import type { StateCreator } from 'zustand';
import { dawEngine } from '../engine';
import { setMusicalTypingTargetGlobal } from '../keymap';
import { expandCalBandsForMonitor } from '../monitor';
import {
  DEFAULT_FX,
  createDefaultBus,
  createDefaultControlRoomState,
  createDefaultMeterMap,
  createDefaultModMacros,
  createDefaultModSources,
  createDefaultSpatial,
  createDefaultTempoMap,
  createDefaultVcaGroups,
  type ControlRoomState,
  type DAWState,
  type DAWTrack,
  type GlobalModRoute,
  type Marker,
  type MeterNode,
  type TempoNode,
  type VcaStrip,
} from '../types';

export type UiSlice = Pick<
  DAWState,
  | 'activeView'
  | 'sculptMode'
  | 'pendingModalTrackId'
  | 'pendingModalTool'
  | 'vocalLanguage'
  | 'hasExistingLyrics'
  | 'isTranscribingLyrics'
  | 'isAligningLyrics'
  | 'activeWorkbenchTab'
  | 'activeRightTab'
  | 'tempoMap'
  | 'meterMap'
  | 'markers'
  | 'vcaGroups'
  | 'modMacros'
  | 'modSources'
  | 'globalModRoutes'
  | 'controlRoom'
  | 'auxBuses'
  | 'matchTargetLufs'
  | 'abCompareOriginal'
  | 'songScore'
  | 'musicalTypingTarget'
  | 'automationVisible'
  | 'stageTool'
  | 'autoPassByTrack'
  | 'spectralMode'
  | 'spectralViewMode'
  | 'spectralTool'
  | 'spectralDeltaAudition'
  | 'spectralBrushSize'
  | 'spectralGainDb'
  | 'metronomeEnabled'
  | 'countInBars'
  | 'mixerRoutingOpen'
  | 'dimSolo'
  | 'monoMaster'
  | 'midiConnectedDevices'
  | 'midiLearnTarget'
  | 'midiMappings'
  | 'setActiveView'
  | 'setSculptMode'
  | 'openSynthModal'
  | 'clearPendingModalTrackId'
  | 'clearPendingModalTool'
  | 'setLyrics'
  | 'setVocalLanguage'
  | 'setLyricsAlignment'
  | 'setLyricsStatus'
  | 'setActiveWorkbenchTab'
  | 'setActiveRightTab'
  | 'setTempoMap'
  | 'setMeterMap'
  | 'setTimeSignature'
  | 'setMarkers'
  | 'addMarker'
  | 'removeMarker'
  | 'setVcaGroups'
  | 'setVcaGain'
  | 'setVcaMute'
  | 'setVcaSolo'
  | 'setModMacro'
  | 'setModSource'
  | 'setGlobalModRoutes'
  | 'addGlobalModRoute'
  | 'clearGlobalModRoutes'
  | 'setControlRoom'
  | 'resetControlRoom'
  | 'setAuxBus'
  | 'ensureDynamicAuxTrack'
  | 'setMatchTargetLufs'
  | 'setAbCompareOriginal'
  | 'toggleAbCompare'
  | 'setSongScore'
  | 'setMusicalTypingTarget'
  | 'setAutomationVisible'
  | 'setStageTool'
  | 'setTrackAutoPassMode'
  | 'setSpectralMode'
  | 'setSpectralViewMode'
  | 'setSpectralTool'
  | 'setSpectralDeltaAudition'
  | 'setSpectralBrushSize'
  | 'setSpectralGainDb'
  | 'setMetronomeEnabled'
  | 'toggleMetronome'
  | 'setCountInBars'
  | 'setMixerRoutingOpen'
  | 'dimSolo'
  | 'setDimSolo'
  | 'toggleDimSolo'
  | 'setMonoMaster'
  | 'setMidiConnectedDevices'
  | 'setMidiLearnTarget'
  | 'setMidiMappings'
  | 'upsertMidiMapping'
  | 'removeMidiMapping'
>;

export const createUiSlice: StateCreator<DAWState, [], [], UiSlice> = (set, get) => ({
  activeView: 'timeline',
  sculptMode: 'granular',
  pendingModalTrackId: null,
  pendingModalTool: null,
  vocalLanguage: 'en',
  hasExistingLyrics: false,
  isTranscribingLyrics: false,
  isAligningLyrics: false,
  activeWorkbenchTab: 'master',
  activeRightTab: 'create',
  tempoMap: createDefaultTempoMap(128),
  meterMap: createDefaultMeterMap([4, 4]),
  markers: [],
  vcaGroups: createDefaultVcaGroups(),
  modMacros: createDefaultModMacros(),
  modSources: createDefaultModSources(),
  globalModRoutes: [],
  controlRoom: createDefaultControlRoomState(),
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
  midiConnectedDevices: [],
  midiLearnTarget: null,
  midiMappings: [],

  setActiveView: (activeView) => set({ activeView }),
  setSculptMode: (sculptMode) => set({ sculptMode }),
  openSynthModal: (type) => set({ pendingModalTool: type, activeView: type }),
  clearPendingModalTrackId: () => set({ pendingModalTrackId: null }),
  clearPendingModalTool: () => set({ pendingModalTool: null }),
  setLyrics: (lyrics) => set({ lyrics }),
  setVocalLanguage: (vocalLanguage) => set({ vocalLanguage }),
  setLyricsAlignment: (lyricsAlignment) => set({ lyricsAlignment }),
  setLyricsStatus: (partial) => set(partial),
  setActiveWorkbenchTab: (activeWorkbenchTab) => set({ activeWorkbenchTab }),
  setActiveRightTab: (activeRightTab) => set({ activeRightTab }),

  setTempoMap: (nodes) => {
    const sorted: TempoNode[] = [...nodes]
      .map((n) => ({
        beat: Math.max(0, Number(n.beat) || 0),
        bpm: Math.max(20, Math.min(360, Number(n.bpm) || 120)),
        curve: Number(n.curve) || 0,
      }))
      .sort((a, b) => a.beat - b.beat);
    const next = sorted.length > 0 ? sorted : createDefaultTempoMap(get().bpm);
    set({
      tempoMap: next,
      ...(next[0] && next[0].beat === 0 ? { bpm: next[0].bpm, bpmSource: 'user' as const } : {}),
    });
    dawEngine.setTempoMap(next);
    if (next[0] && next[0].beat === 0) {
      dawEngine.setBpm(next[0].bpm);
    }
  },

  setMeterMap: (nodes) => {
    const sorted: MeterNode[] = [...nodes]
      .map((m) => ({
        bar: Math.max(0, Math.round(m.bar || 0)),
        num: Math.max(1, Math.round(m.num || 4)),
        den: Math.max(1, Math.round(m.den || 4)),
      }))
      .sort((a, b) => a.bar - b.bar);
    const next = sorted.length > 0 ? sorted : createDefaultMeterMap(get().timeSignature);
    set({
      meterMap: next,
      ...(next[0] ? { timeSignature: [next[0].num, next[0].den] as [number, number] } : {}),
    });
    dawEngine.setMeterMap(next);
  },

  setTimeSignature: (sig) => {
    const num = Math.max(1, Math.round(sig[0] || 4));
    const den = Math.max(1, Math.round(sig[1] || 4));
    const existing = get().meterMap ?? [];
    const tail = existing
      .filter((m) => Math.round(m.bar || 0) > 0)
      .map((m) => ({
        bar: Math.max(1, Math.round(m.bar || 0)),
        num: Math.max(1, Math.round(m.num || 4)),
        den: Math.max(1, Math.round(m.den || 4)),
      }))
      .sort((a, b) => a.bar - b.bar);
    const next: MeterNode[] = [{ bar: 0, num, den }, ...tail];
    set({
      timeSignature: [num, den],
      meterMap: next,
    });
    dawEngine.setMeterMap(next);
  },

  setMarkers: (markers) => {
    const sorted = [...markers]
      .map((m) => ({ ...m, timeSec: Math.max(0, Number(m.timeSec) || 0) }))
      .sort((a, b) => a.timeSec - b.timeSec);
    set({ markers: sorted });
  },

  addMarker: (marker) => {
    const existing = get().markers;
    const created: Marker = {
      id: marker.id || `mk-${Date.now().toString(36)}-${existing.length + 1}`,
      timeSec: Math.max(0, Number(marker.timeSec) || 0),
      label: marker.label,
      ...(marker.color ? { color: marker.color } : {}),
      custom: marker.custom ?? true,
    };
    const next = [...existing, created].sort((a, b) => a.timeSec - b.timeSec);
    set({ markers: next });
    return created;
  },

  removeMarker: (id) => {
    set((state) => ({ markers: state.markers.filter((m) => m.id !== id) }));
  },

  setVcaGroups: (groups) => {
    const normalized: VcaStrip[] =
      groups.length > 0
        ? groups.map((g, idx) => ({
            index: Number.isFinite(g.index) ? Math.max(0, Math.min(15, Math.round(g.index))) : idx,
            name: g.name || `VCA ${idx + 1}`,
            gain: Math.max(0, Math.min(2.5, Number.isFinite(g.gain) ? g.gain : 1)),
            muted: Boolean(g.muted),
            solo: Boolean(g.solo),
            ...(g.color ? { color: g.color } : {}),
          }))
        : createDefaultVcaGroups();
    set({ vcaGroups: normalized });
    dawEngine.syncVcaGroups(normalized);
  },

  setVcaGain: (vcaIdx, gain) => {
    const idx = Math.max(0, Math.min(15, Math.round(vcaIdx)));
    const safeGain = Math.max(0, Math.min(2.5, Number.isFinite(gain) ? gain : 1));
    set((state) => {
      const existing = state.vcaGroups.length > 0 ? state.vcaGroups : createDefaultVcaGroups();
      const targetLen = Math.min(16, Math.max(existing.length, idx + 1));
      const base: VcaStrip[] = existing.map((v) => ({ ...v }));
      for (let i = base.length; i < targetLen; i += 1) {
        base.push({ index: i, name: `VCA ${i + 1}`, gain: 1, muted: false, solo: false });
      }
      return {
        vcaGroups: base.map((v, i) => (v.index === idx || i === idx ? { ...v, gain: safeGain } : v)),
      };
    });
    dawEngine.setVcaGain(idx, safeGain);
  },

  setVcaMute: (vcaIdx, muted) => {
    const idx = Math.max(0, Math.min(15, Math.round(vcaIdx)));
    const nextMuted = Boolean(muted);
    set((state) => {
      const existing = state.vcaGroups.length > 0 ? state.vcaGroups : createDefaultVcaGroups();
      const targetLen = Math.min(16, Math.max(existing.length, idx + 1));
      const base: VcaStrip[] = existing.map((v) => ({ ...v }));
      for (let i = base.length; i < targetLen; i += 1) {
        base.push({ index: i, name: `VCA ${i + 1}`, gain: 1, muted: false, solo: false });
      }
      return {
        vcaGroups: base.map((v, i) => (v.index === idx || i === idx ? { ...v, muted: nextMuted } : v)),
      };
    });
    dawEngine.setVcaMute(idx, nextMuted);
  },

  setVcaSolo: (vcaIdx, solo) => {
    const idx = Math.max(0, Math.min(15, Math.round(vcaIdx)));
    const nextSolo = Boolean(solo);
    set((state) => {
      const existing = state.vcaGroups.length > 0 ? state.vcaGroups : createDefaultVcaGroups();
      const targetLen = Math.min(16, Math.max(existing.length, idx + 1));
      const base: VcaStrip[] = existing.map((v) => ({ ...v }));
      for (let i = base.length; i < targetLen; i += 1) {
        base.push({ index: i, name: `VCA ${i + 1}`, gain: 1, muted: false, solo: false });
      }
      return {
        vcaGroups: base.map((v, i) => (v.index === idx || i === idx ? { ...v, solo: nextSolo } : v)),
      };
    });
    dawEngine.setVcaSolo(idx, nextSolo);
  },

  setModMacro: (idx, value) => {
    const safeIdx = Math.max(0, Math.min(3, Math.round(idx)));
    const safeVal = Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0.5));
    set((state) => {
      const next: [number, number, number, number] = [...state.modMacros] as [number, number, number, number];
      next[safeIdx] = safeVal;
      return { modMacros: next };
    });
    dawEngine.setModMacro(safeIdx, safeVal);
  },

  setModSource: (src) => {
    set((state) => {
      const exists = state.modSources.some((s) => s.id === src.id);
      const next = exists
        ? state.modSources.map((s) => (s.id === src.id ? { ...src } : s))
        : [...state.modSources, { ...src }];
      return { modSources: next };
    });
    if (src.kind === 'macro') {
      dawEngine.setModMacro(src.id, src.p0);
    } else {
      dawEngine.setGlobalModSource(src);
    }
  },

  setGlobalModRoutes: (routes) => {
    const next = routes.map((r) => ({ ...r }));
    set({ globalModRoutes: next });
    const st = get();
    dawEngine.syncGlobalMods(st.modMacros, st.modSources, next, st.tracks);
  },

  addGlobalModRoute: (route) => {
    const st = get();
    const created: GlobalModRoute = {
      ...route,
      id: route.id || `mod-${Date.now().toString(36)}-${st.globalModRoutes.length + 1}`,
    };
    const next = [...st.globalModRoutes, created];
    set({ globalModRoutes: next });
    const targetTrack = st.tracks.find((t) => t.id === created.targetTrackId);
    const targetDev = (targetTrack?.devices ?? []).find((d) => d.id === created.targetDeviceId);
    dawEngine.addGlobalModRoute(created, created.deviceKind ?? targetDev?.kind);
    return created;
  },

  clearGlobalModRoutes: (trackId) => {
    if (trackId) {
      const st = get();
      const remaining = st.globalModRoutes.filter((r) => r.targetTrackId !== trackId);
      set({ globalModRoutes: remaining });
      dawEngine.syncGlobalMods(st.modMacros, st.modSources, remaining, st.tracks);
      return;
    }
    set({ globalModRoutes: [] });
    dawEngine.clearGlobalMods();
  },

  setControlRoom: (patch) => {
    const prev = get().controlRoom;
    const nextDimDb =
      patch.dimDb !== undefined && Number.isFinite(patch.dimDb)
        ? Math.max(-30, Math.min(-3, patch.dimDb))
        : (prev.dimDb ?? -12);
    const nextMonitorLevelDb =
      patch.monitorLevelDb !== undefined && Number.isFinite(patch.monitorLevelDb)
        ? Math.max(-60, Math.min(6, patch.monitorLevelDb))
        : (prev.monitorLevelDb ?? 0);
    const next: ControlRoomState = {
      ...prev,
      ...patch,
      dimDb: nextDimDb,
      monitorLevelDb: nextMonitorLevelDb,
      refDelta: patch.refDelta !== undefined ? Boolean(patch.refDelta) : Boolean(prev.refDelta),
      ...(patch.calBands ? { calBands: patch.calBands.map((b) => ({ ...b })) } : {}),
    };
    set({ controlRoom: next });
    if (
      patch.refClipId !== undefined ||
      patch.refActive !== undefined ||
      patch.refGainDb !== undefined ||
      patch.checkMode !== undefined ||
      patch.crossfeed !== undefined ||
      patch.dim !== undefined ||
      patch.dimDb !== undefined ||
      patch.monitorLevelDb !== undefined ||
      patch.refDelta !== undefined
    ) {
      dawEngine.setMonitorState(next);
    }
    if (patch.calBands) {
      for (const band of expandCalBandsForMonitor(patch.calBands)) {
        dawEngine.setMonitorCalBand(band.band, band.freq, band.gainDb, band.q);
      }
    }
    if (patch.talkbackDim !== undefined) {
      dawEngine.setMonitorTalkbackDim(Boolean(next.talkbackDim));
    }
    if (patch.muted !== undefined) {
      dawEngine.setMonitorMute(Boolean(next.muted));
    }
  },

  resetControlRoom: () => {
    const fresh = createDefaultControlRoomState();
    set({ controlRoom: fresh, monoMaster: false });
    dawEngine.setMonitorState(fresh);
    if (fresh.calBands) {
      for (const band of expandCalBandsForMonitor(fresh.calBands)) {
        dawEngine.setMonitorCalBand(band.band, band.freq, band.gainDb, band.q);
      }
    }
    dawEngine.setMonitorTalkbackDim(false);
    dawEngine.setMonitorMute(false);
  },

  setAuxBus: (auxIdx, trackId) => {
    const idx = Math.max(2, Math.min(15, Math.round(auxIdx)));
    set((state) => {
      const next = { ...state.auxBuses };
      if (trackId) next[idx] = trackId;
      else delete next[idx];
      return { auxBuses: next };
    });
    dawEngine.setAuxBus(idx, trackId);
  },

  ensureDynamicAuxTrack: (auxIdx) => {
    const idx = Math.max(2, Math.min(15, Math.round(auxIdx)));
    const state = get();
    const mappedId = state.auxBuses[idx];
    const existing = mappedId
      ? state.tracks.find((t) => t.id === mappedId && t.type === 'aux')
      : state.tracks.find((t) => t.id === `aux-${idx}` && t.type === 'aux');
    if (existing) {
      if (state.auxBuses[idx] !== existing.id) {
        set((s) => ({ auxBuses: { ...s.auxBuses, [idx]: existing.id } }));
      }
      dawEngine.setAuxBus(idx, existing.id);
      return existing;
    }
    const auxId = `aux-${idx}`;
    const auxTrack: DAWTrack = {
      id: auxId,
      name: `Aux ${idx + 1}`,
      type: 'aux',
      color: 'var(--cyan)',
      volume: 1.0,
      pan: 0,
      muted: false,
      solo: false,
      mixer: { volume: 1.0, pan: 0, muted: false, solo: false },
      fx: structuredClone(DEFAULT_FX),
      devices: [],
      bus: { ...createDefaultBus(), outBus: 'master', soloSafe: true },
      spatial: createDefaultSpatial(),
      clips: [],
      mounted: true,
    };
    set((s) => ({
      tracks: s.tracks.some((t) => t.id === auxId) ? s.tracks : [...s.tracks, auxTrack],
      auxBuses: { ...s.auxBuses, [idx]: auxId },
    }));
    dawEngine.updateTrackBus(auxId, auxTrack.bus!);
    dawEngine.updateTrackMixer(auxId, auxTrack.mixer);
    dawEngine.setAuxBus(idx, auxId);
    return auxTrack;
  },

  setMatchTargetLufs: (matchTargetLufs) => set({ matchTargetLufs }),

  setAbCompareOriginal: (abCompareOriginal) => {
    set({ abCompareOriginal });
    dawEngine.setAbCompare(abCompareOriginal);
  },

  toggleAbCompare: () => {
    get().setAbCompareOriginal(!get().abCompareOriginal);
  },

  setSongScore: (songScore) => set({ songScore }),

  setMusicalTypingTarget: (musicalTypingTarget) => {
    setMusicalTypingTargetGlobal(musicalTypingTarget);
    set({ musicalTypingTarget });
  },

  setAutomationVisible: (automationVisible) => set({ automationVisible }),
  setStageTool: (stageTool) => set({ stageTool }),
  setTrackAutoPassMode: (trackId, mode) =>
    set((state) => {
      const prev = state.autoPassByTrack[trackId] ?? null;
      if (prev === mode) return state;
      const next = { ...state.autoPassByTrack };
      if (mode === null) delete next[trackId];
      else next[trackId] = mode;
      return { autoPassByTrack: next };
    }),
  setSpectralMode: (spectralMode) => set({ spectralMode, spectralViewMode: spectralMode }),
  setSpectralViewMode: (spectralViewMode) => set({ spectralViewMode, spectralMode: spectralViewMode }),
  setSpectralTool: (spectralTool) => set({ spectralTool }),
  setSpectralDeltaAudition: (spectralDeltaAudition) => set({ spectralDeltaAudition }),
  setSpectralBrushSize: (size) =>
    set({
      spectralBrushSize: Math.max(4, Math.min(128, Number.isFinite(size) ? Math.round(size) : 24)),
    }),
  setSpectralGainDb: (db) =>
    set({
      spectralGainDb: Math.max(-60, Math.min(24, Number.isFinite(db) ? Number(db.toFixed(1)) : -18)),
    }),
  setMetronomeEnabled: (metronomeEnabled) => {
    set({ metronomeEnabled });
    dawEngine.setMetronome(metronomeEnabled);
  },
  toggleMetronome: () => {
    const next = !get().metronomeEnabled;
    set({ metronomeEnabled: next });
    dawEngine.setMetronome(next);
  },
  setCountInBars: (countInBars) => set({ countInBars }),
  setMixerRoutingOpen: (mixerRoutingOpen) => set({ mixerRoutingOpen }),
  setDimSolo: (dimSolo) => {
    const next = Boolean(dimSolo);
    set({ dimSolo: next });
    dawEngine.setDimSolo(next);
  },
  toggleDimSolo: () => {
    const next = !get().dimSolo;
    set({ dimSolo: next });
    dawEngine.setDimSolo(next);
  },
  setMonoMaster: (monoMaster) => {
    const next = Boolean(monoMaster);
    const prevCr = get().controlRoom;
    const nextCheckMode: ControlRoomState['checkMode'] = next
      ? 'mono'
      : prevCr.checkMode === 'mono'
        ? 'stereo'
        : prevCr.checkMode;
    const nextCr: ControlRoomState = { ...prevCr, checkMode: nextCheckMode };
    set({ monoMaster: next, controlRoom: nextCr });
    dawEngine.setMonitorState(nextCr);
  },
  setMidiConnectedDevices: (devices) =>
    set({ midiConnectedDevices: devices.map((d) => ({ id: d.id, name: d.name })) }),
  setMidiLearnTarget: (midiLearnTarget) =>
    set({ midiLearnTarget: midiLearnTarget ? { ...midiLearnTarget } : null }),
  setMidiMappings: (mappings) =>
    set({ midiMappings: mappings.map((m) => ({ ...m })) }),
  upsertMidiMapping: (mapping) =>
    set((state) => {
      const clean = {
        ...mapping,
        cc: Math.max(0, Math.min(127, Math.round(mapping.cc))),
        channel: Math.max(0, Math.min(15, Math.round(mapping.channel))),
      };
      const filtered = state.midiMappings.filter(
        (m) => !(m.cc === clean.cc && m.channel === clean.channel),
      );
      return {
        midiMappings: [...filtered, clean],
        midiLearnTarget: null,
      };
    }),
  removeMidiMapping: (cc, channel) =>
    set((state) => ({
      midiMappings: state.midiMappings.filter((m) => !(m.cc === cc && m.channel === channel)),
    })),
});
