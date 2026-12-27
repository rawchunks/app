/**
 * Single-Path 64-Bit Rust/WASM Engine Host (`host.ts`)
 * Loads `@rawchunks/dsp` worklet (`processor 'dsp'`) + `engine.wasm` with ZERO COOP/COEP headers,
 * ZERO `clipPcmMirror` JS full-song clones, strict clip upload deduplication (`uploadedClipMeta`),
 * chunked 512KB clip streaming, monotonic `transportSeq` acks, and demand-driven <=60Hz/0Hz telemetry.
 */

import builtinShelf from '@rawchunks/dsp/shelf.json';
import {
  ORBIT_PLUGIN_ID,
  SWARM_PLUGIN_ID,
  SYNTH_PLUGIN_ID,
  encodeSynthWave,
  encodeWarpMode,
  isInstrumentPlugin,
  isOrbitPluginDevice,
  isSynthPluginDevice,
  resolveSynthWaveParams,
  spatialToOrbitParams,
  type AutomationLane,
  type AuxReturns,
  type Bus,
  type ClipAnchor,
  type ClipGainPoint,
  type ControlRoomState,
  type DAWTrack,
  type Device,
  type DeviceKind,
  type FadeCurve,
  type GlobalModRoute,
  type GlobalModSource,
  type MeterNode,
  type ModRoute,
  type PitchBlob,
  type SamplerLoopMode,
  type SamplerZone,
  type SendSlot,
  type Spatial,
  type Telemetry,
  type TempoNode,
  type TrackMonitorMode,
  type TrackTelemetry,
  type WarpMode,
} from './types';
import { expandCalBandsForMonitor, MONITOR_CAL_BAND_COUNT } from './monitor';
import type {
  ClapCapabilities,
  ClapNoteEventPayload,
  ClapNotePortsMeta,
} from './wclap';
import {
  AUTOMATION_VOLUME_MAX,
  CLIP_CHUNK_SAMPLES,
  CLIPPER_MODE_MAP,
  COMP_MODE_MAP,
  DELAY_DIV_MAP,
  DELAY_MODE_MAP,
  DEVICE_KIND_MAP,
  DITHER_SHAPE_MAP,
  DRUM_OUT_BUS_MAP,
  DRUM_VOICE_MAP,
  EQ_CHANNEL_MODE_MAP,
  EQ_PHASE_MODE_MAP,
  EQ_SLOPE_MAP,
  ERB_BANDS,
  ERB_BUFFER_LEN,
  ERB_TRACK_STRIDE,
  EXCITER_DEFAULTS,
  FADE_CURVE_MAP,
  FILTER_KIND_MAP,
  FILTER_MODE_MAP,
  GONIO_CORR_OFFSET,
  GONIO_LRA_OFFSET,
  KIT_MODE_MAP,
  LIMITER_STYLE_MAP,
  MOD_MODE_MAP,
  MOD_SHAPE_MAP,
  MOD_SOURCE_KIND_MAP,
  MONITOR_CHECK_MAP,
  MONITOR_MODE_MAP,
  OS_MODE_MAP,
  PITCH_QUALITY_MAP,
  PROCESSOR_NAME,
  REVERB_MODE_MAP,
  SAMPLER_MODE_MAP,
  SAT_MODE_MAP,
  SCALE_MASK_MAP,
  SCOPE_OFFSET,
  SEND_TAP_MAP,
  SPECTRUM_BINS,
  TELEMETRY_FLOATS,
  WASM_URL,
  WORKLET_URL,
  attachAudioContextTelemetry,
  automationNormToDb,
  automationNormToVolume,
  automationValueToNorm,
  encodeDeviceParams,
  encodeDrumVoice,
  instantiateEngine,
  resolveDeviceParamId,
  scaleAutomationPoint,
  volumeToAutomationNorm,
} from '@rawchunks/dsp';
import { audioLogger } from './logger';
import { WorkletTransport, type TransportMode } from './port';

export {
  AUTOMATION_VOLUME_MAX,
  CLIP_CHUNK_SAMPLES,
  CLIPPER_MODE_MAP,
  COMP_MODE_MAP,
  DELAY_DIV_MAP,
  DELAY_MODE_MAP,
  DEVICE_KIND_MAP,
  DITHER_SHAPE_MAP,
  DRUM_OUT_BUS_MAP,
  DRUM_VOICE_MAP,
  EQ_CHANNEL_MODE_MAP,
  EQ_PHASE_MODE_MAP,
  EQ_SLOPE_MAP,
  ERB_BANDS,
  ERB_BUFFER_LEN,
  ERB_TRACK_STRIDE,
  EXCITER_DEFAULTS,
  FADE_CURVE_MAP,
  FILTER_KIND_MAP,
  FILTER_MODE_MAP,
  GONIO_CORR_OFFSET,
  GONIO_LRA_OFFSET,
  KIT_MODE_MAP,
  LIMITER_STYLE_MAP,
  MOD_MODE_MAP,
  MOD_SHAPE_MAP,
  MOD_SOURCE_KIND_MAP,
  MONITOR_CHECK_MAP,
  MONITOR_MODE_MAP,
  OS_MODE_MAP,
  PITCH_QUALITY_MAP,
  PROCESSOR_NAME,
  REVERB_MODE_MAP,
  SAMPLER_MODE_MAP,
  SAT_MODE_MAP,
  SCALE_MASK_MAP,
  SCOPE_OFFSET,
  SEND_TAP_MAP,
  SPECTRUM_BINS,
  TELEMETRY_FLOATS,
  WASM_URL,
  WORKLET_URL,
  automationNormToDb,
  automationNormToVolume,
  automationValueToNorm,
  encodeDeviceParams,
  encodeDrumVoice,
  resolveDeviceParamId,
  scaleAutomationPoint,
  volumeToAutomationNorm,
};

export interface ParamRange {
  min: number;
  max: number;
}

export const DEVICE_PARAM_RANGES: Readonly<Record<string, Readonly<Record<string, ParamRange>>>> = {
  eq: {
    phaseMode: { min: 0, max: 2 },
    linearPhase: { min: 0, max: 2 },
    hpfHz: { min: 0, max: 2000 },
    hpf: { min: 0, max: 2000 },
    outputDb: { min: -18, max: 18 },
    outputGainDb: { min: -18, max: 18 },
    low: { min: -18, max: 18 },
    mid: { min: -18, max: 18 },
    high: { min: -18, max: 18 },
  },
  comp: {
    threshold: { min: -60, max: 0 },
    thresholdDb: { min: -60, max: 0 },
    ratio: { min: 1, max: 20 },
    attack: { min: 0.0005, max: 0.25 },
    attackSec: { min: 0.0005, max: 0.25 },
    attackMs: { min: 0.5, max: 250 },
    release: { min: 0.01, max: 2.5 },
    releaseSec: { min: 0.01, max: 2.5 },
    releaseMs: { min: 10, max: 2500 },
    knee: { min: 0, max: 24 },
    kneeDb: { min: 0, max: 24 },
    makeup: { min: -12, max: 24 },
    makeupDb: { min: -12, max: 24 },
    scHpfHz: { min: 20, max: 500 },
    sidechainHpf: { min: 20, max: 500 },
    mix: { min: 0, max: 1 },
    wet: { min: 0, max: 1 },
    mode: { min: 0, max: 6 },
    lookaheadMs: { min: 0, max: 20 },
    lookahead: { min: 0, max: 20 },
    useSidechain: { min: 0, max: 1 },
    sidechain: { min: 0, max: 1 },
    xoLowHz: { min: 60, max: 800 },
    xoHighHz: { min: 1200, max: 10000 },
    upRatio: { min: 1, max: 20 },
    upwardRatio: { min: 1, max: 20 },
    upThreshDb: { min: -60, max: 0 },
    upThresholdDb: { min: -60, max: 0 },
    upwardThreshold: { min: -60, max: 0 },
    hyperDepth: { min: 0, max: 1 },
    depth: { min: 0, max: 1 },
    stereoLink: { min: 0, max: 1 },
    link: { min: 0, max: 1 },
    msMode: { min: 0, max: 1 },
    midSide: { min: 0, max: 1 },
    mbBands: { min: 3, max: 6 },
    bands: { min: 3, max: 6 },
  },
  limiter: {
    ceiling: { min: -18, max: 0 },
    ceilingDb: { min: -18, max: 0 },
    ceilDb: { min: -18, max: 0 },
    drive: { min: 0, max: 18 },
    driveDb: { min: 0, max: 18 },
    release: { min: 0.01, max: 1.5 },
    releaseSec: { min: 0.01, max: 1.5 },
    releaseMs: { min: 10, max: 1500 },
    lookaheadMs: { min: 0.2, max: 10 },
    lookahead: { min: 0.2, max: 10 },
    targetLufs: { min: -24, max: -5 },
    lufsTarget: { min: -24, max: -5 },
    ditherBits: { min: 0, max: 24 },
    ditherShape: { min: 0, max: 2 },
    clipEnable: { min: 0, max: 1 },
    clipMode: { min: 0, max: 1 },
    hardClip: { min: 0, max: 1 },
    clipKnee: { min: 0, max: 1 },
    clipSoftness: { min: 0, max: 1 },
    softness: { min: 0, max: 1 },
    liftDb: { min: 0, max: 12 },
    lift: { min: 0, max: 12 },
    upwardLift: { min: 0, max: 12 },
    deltaListen: { min: 0, max: 1 },
    delta: { min: 0, max: 1 },
    style: { min: 0, max: 3 },
    transientLink: { min: 0, max: 1 },
    releaseLink: { min: 0, max: 1 },
    unityBypass: { min: 0, max: 1 },
    unity: { min: 0, max: 1 },
  },
  clipper: {
    ceiling: { min: -18, max: 0 },
    ceilingDb: { min: -18, max: 0 },
    ceilDb: { min: -18, max: 0 },
    drive: { min: -12, max: 24 },
    driveDb: { min: -12, max: 24 },
    knee: { min: 0, max: 1 },
    softness: { min: 0, max: 1 },
    mode: { min: 0, max: 4 },
    curve: { min: 0, max: 4 },
    bias: { min: -1, max: 1 },
    wet: { min: 0, max: 1 },
    mix: { min: 0, max: 1 },
    output: { min: -18, max: 12 },
    outputDb: { min: -18, max: 12 },
    delta: { min: 0, max: 1 },
    deltaListen: { min: 0, max: 1 },
    osMode: { min: 0, max: 3 },
    oversample: { min: 0, max: 3 },
  },
  reverb: {
    decay: { min: 0.2, max: 20 },
    decaySec: { min: 0.2, max: 20 },
    wet: { min: 0, max: 1 },
    mix: { min: 0, max: 1 },
    damping: { min: 0, max: 1 },
    dampHz: { min: 600, max: 18000 },
    preDelayMs: { min: 0, max: 150 },
    predelayMs: { min: 0, max: 150 },
    preDelay: { min: 0, max: 150 },
    size: { min: 0.3, max: 2.0 },
    width: { min: 0, max: 1 },
    shimmer: { min: 0, max: 1 },
    freeze: { min: 0, max: 1 },
    duck: { min: 0, max: 1 },
    mode: { min: 0, max: 4 },
    spaceMode: { min: 0, max: 4 },
    density: { min: 0, max: 1 },
    modDepth: { min: 0, max: 1 },
    mod: { min: 0, max: 1 },
    shimmerB: { min: -12, max: 12 },
    shimmerSemi: { min: -12, max: 12 },
    quantBits: { min: 4, max: 24 },
    bits: { min: 4, max: 24 },
    bloom: { min: 0, max: 1 },
    freezeHpf: { min: 20, max: 2000 },
    freezeHpfHz: { min: 20, max: 2000 },
  },
  delay: {
    time: { min: 0.005, max: 4.0 },
    timeSec: { min: 0.005, max: 4.0 },
    timeMs: { min: 5, max: 4000 },
    feedback: { min: 0, max: 0.95 },
    wet: { min: 0, max: 1 },
    mix: { min: 0, max: 1 },
    mode: { min: 0, max: 4 },
    hpfHz: { min: 20, max: 2500 },
    hpf: { min: 20, max: 2500 },
    lpfHz: { min: 600, max: 20000 },
    lpf: { min: 600, max: 20000 },
    filterHz: { min: 600, max: 20000 },
    spread: { min: 0, max: 1 },
    duck: { min: 0, max: 1 },
    throwGate: { min: 0, max: 1 },
    throw: { min: 0, max: 1 },
    unmask: { min: 0, max: 1 },
  },
  saturator: {
    drive: { min: 0, max: 1 },
    wet: { min: 0, max: 1 },
    mix: { min: 0, max: 1 },
    mode: { min: 0, max: 11 },
    bias: { min: -1, max: 1 },
    tone: { min: 0, max: 1 },
    toneHz: { min: 800, max: 20000 },
    output: { min: -18, max: 12 },
    outputDb: { min: -18, max: 12 },
    bump: { min: 0, max: 1 },
    headBump: { min: 0, max: 1 },
    flutter: { min: 0, max: 1 },
    wowFlutter: { min: 0, max: 1 },
    folds: { min: 1, max: 6 },
    foldCount: { min: 1, max: 6 },
    subBlend: { min: 0, max: 1 },
    sub: { min: 0, max: 1 },
    tiltDb: { min: -9, max: 9 },
    tilt: { min: -9, max: 9 },
    rmBias: { min: -1, max: 1 },
    rmFb: { min: 0, max: 0.95 },
    rmFeedback: { min: 0, max: 0.95 },
    clockHz: { min: 7500, max: 48000 },
    clock: { min: 7500, max: 48000 },
    combHz: { min: 30, max: 2000 },
    comb: { min: 30, max: 2000 },
    bitRate: { min: 8, max: 320 },
    kbps: { min: 8, max: 320 },
    bands: { min: 1, max: 4 },
  },
  filter: {
    cutoff: { min: 20, max: 20000 },
    freq: { min: 20, max: 20000 },
    resonance: { min: 0.5, max: 16 },
    q: { min: 0.5, max: 16 },
    mode: { min: 0, max: 11 },
    drive: { min: 0, max: 1 },
    wet: { min: 0, max: 1 },
    mix: { min: 0, max: 1 },
    subMode: { min: 0, max: 14 },
    voicing: { min: 0, max: 14 },
    accent: { min: 0, max: 1 },
    envDepth: { min: -1, max: 1 },
    env: { min: -1, max: 1 },
    fmDepth: { min: 0, max: 1 },
    fm: { min: 0, max: 1 },
    tamer: { min: 0, max: 1 },
    scEnv: { min: 0, max: 1 },
    sidechain: { min: 0, max: 1 },
    stereoInv: { min: 0, max: 1 },
    invertRight: { min: 0, max: 1 },
  },
  pitch: {
    semitones: { min: -24, max: 24 },
    pitch: { min: -24, max: 24 },
    cents: { min: -100, max: 100 },
    fine: { min: -100, max: 100 },
    formant: { min: -12, max: 12 },
    qualityMode: { min: 0, max: 1 },
    quality: { min: 0, max: 1 },
    wet: { min: 0, max: 1 },
    mix: { min: 0, max: 1 },
    retuneSpeed: { min: 0, max: 1 },
    retune: { min: 0, max: 1 },
    formantPreserve: { min: 0, max: 1 },
    humanize: { min: 0, max: 1 },
  },
  modulator: {
    rate: { min: 0.05, max: 2000 },
    rateHz: { min: 0.05, max: 2000 },
    depth: { min: 0, max: 1 },
    wet: { min: 0, max: 1 },
    mix: { min: 0, max: 1 },
    mode: { min: 0, max: 9 },
    phase: { min: 0, max: 360 },
    phaseDeg: { min: 0, max: 360 },
    modAmount: { min: -20000, max: 20000 },
    morph: { min: 0, max: 1 },
    audioRate: { min: 0, max: 1 },
  },
  sculpt: {
    crest: { min: -1, max: 1 },
    texture: { min: -1, max: 1 },
    drive: { min: 0, max: 1 },
    fadeIn: { min: 0, max: 60 },
    fadeOut: { min: 0, max: 60 },
    durationHint: { min: 0, max: 600 },
    mix: { min: 0, max: 1 },
    wet: { min: 0, max: 1 },
  },
  drums: {
    kit: { min: 0, max: 4 },
    tune: { min: -12, max: 12 },
    tuneSemi: { min: -12, max: 12 },
    decay: { min: 0.2, max: 2.5 },
    decayScale: { min: 0.2, max: 2.5 },
    drive: { min: 0, max: 1 },
    gain: { min: 0, max: 2 },
    punch: { min: 0, max: 1 },
    tone: { min: 0, max: 1 },
    swing: { min: 0, max: 0.75 },
    liveVar: { min: 0, max: 1 },
    variation: { min: 0, max: 1 },
    loadGlitch: { min: 0, max: 1 },
    glitch: { min: 0, max: 1 },
    subBody: { min: 0, max: 1 },
    sub: { min: 0, max: 1 },
    rotHat: { min: 0, max: 1 },
    hatGroove: { min: 0, max: 1 },
  },
  sampler: {
    attack: { min: 0.001, max: 4 },
    decay: { min: 0.005, max: 4 },
    sustain: { min: 0, max: 1 },
    release: { min: 0.005, max: 6 },
    cutoff: { min: 40, max: 20000 },
    resonance: { min: 0.5, max: 10 },
    gain: { min: 0, max: 2 },
    playbackMode: { min: 0, max: 6 },
    mode: { min: 0, max: 6 },
    grainMs: { min: 10, max: 250 },
    density: { min: 1, max: 32 },
    jitter: { min: 0, max: 1 },
    detune: { min: 0, max: 50 },
    spread: { min: 0, max: 1 },
    extremaQ: { min: 0, max: 1 },
    extremaWarp: { min: -1, max: 1 },
    vintage: { min: 0, max: 1 },
    playheads: { min: 1, max: 4 },
    seed: { min: 0, max: 65535 },
    chaos: { min: 0, max: 1 },
    crossFm: { min: 0, max: 1 },
    stemMask: { min: 0, max: 63 },
  },
  exciter: {
    cutoffHz: { min: 2500, max: 14000 },
    cutoff: { min: 2500, max: 14000 },
    drive: { min: 0, max: 1 },
    airMix: { min: 0, max: 1 },
    air: { min: 0, max: 1 },
    sibilanceGuard: { min: 0, max: 1 },
    guard: { min: 0, max: 1 },
    shelfDb: { min: -3, max: 6 },
    shelf: { min: -3, max: 6 },
    bias: { min: 0, max: 0.35 },
    wet: { min: 0, max: 1 },
    mix: { min: 0, max: 1 },
  },
};

export const SPATIAL_PARAM_RANGES: Readonly<Record<string, ParamRange>> = {
  azimuth: { min: -180, max: 180 },
  elevation: { min: -90, max: 90 },
  distance: { min: 0.2, max: 20 },
  spread: { min: 0, max: 1 },
  orbitHz: { min: 0, max: 4 },
  roomSize: { min: 0, max: 1 },
};

export const SPATIAL_PARAM_TO_ORBIT_ID: Readonly<Record<string, number>> = {
  azimuth: 0,
  elevation: 1,
  distance: 2,
  spread: 3,
  orbitHz: 4,
  roomSize: 5,
};

export interface WclapParamDescriptor {
  id: number;
  key?: string;
  name: string;
  min: number;
  max: number;
  default?: number;
  defaultValue?: number;
  hidden?: boolean;
  readonly?: boolean;
}

const wclapPluginParamSpecs = new Map<string, readonly WclapParamDescriptor[]>();
const wclapDevicePluginIds = new Map<string, string>();

if (Array.isArray((builtinShelf as { plugins?: unknown }).plugins)) {
  for (const plugin of (builtinShelf as { plugins: Array<{ id?: string; params?: WclapParamDescriptor[] }> }).plugins) {
    if (typeof plugin.id === 'string' && plugin.id && Array.isArray(plugin.params)) {
      wclapPluginParamSpecs.set(plugin.id, plugin.params);
    }
  }
}

export function registerWclapParamSpecs(
  pluginId: string,
  params: readonly WclapParamDescriptor[],
): void {
  if (!pluginId || !Array.isArray(params) || params.length === 0) return;
  wclapPluginParamSpecs.set(pluginId, params);
}

export function registerWclapDevicePlugin(
  trackId: string,
  deviceId: string,
  pluginId: string,
): void {
  if (!pluginId || !deviceId) return;
  if (trackId) wclapDevicePluginIds.set(`${trackId}:${deviceId}`, pluginId);
  wclapDevicePluginIds.set(deviceId, pluginId);
}

export function getWclapParamSpecs(
  pluginId?: string | null,
): readonly WclapParamDescriptor[] | undefined {
  if (!pluginId) return undefined;
  return wclapPluginParamSpecs.get(pluginId);
}

export function resolveWclapParamDescriptor(
  pluginId: string | undefined | null,
  paramKey: string,
): WclapParamDescriptor | null {
  if (!pluginId || !paramKey) return null;
  const specs = wclapPluginParamSpecs.get(pluginId);
  if (!specs) return null;
  const trimmed = paramKey.trim();
  const lower = trimmed.toLowerCase();
  const asNum = Number(trimmed);
  for (const p of specs) {
    if (
      (p.key ?? String(p.id)) === trimmed ||
      String(p.id) === trimmed ||
      (Number.isFinite(asNum) && p.id === asNum) ||
      p.name.trim().toLowerCase() === lower
    ) {
      return p;
    }
  }
  return null;
}

export function getDeviceParamRange(
  kind: DeviceKind | 'spatial' | undefined,
  paramKey: string,
  pluginId?: string,
): ParamRange | null {
  if (!kind || !paramKey) return null;
  if (kind === 'spatial') {
    return SPATIAL_PARAM_RANGES[paramKey] ?? null;
  }
  if (kind === 'wclap') {
    const spec = resolveWclapParamDescriptor(pluginId, paramKey);
    if (spec && Number.isFinite(spec.min) && Number.isFinite(spec.max) && spec.max > spec.min) {
      return { min: spec.min, max: spec.max };
    }
    return null;
  }
  if (kind === 'eq' && paramKey.length >= 3) {
    const c0 = paramKey.charCodeAt(0);
    if (c0 === 98 || c0 === 66) {
      let digitEnd = 1;
      while (digitEnd < paramKey.length && digitEnd < 3) {
        const c = paramKey.charCodeAt(digitEnd);
        if (c < 48 || c > 57) break;
        digitEnd += 1;
      }
      const bandIdx = digitEnd > 1 ? Number(paramKey.slice(1, digitEnd)) : 0;
      if (bandIdx >= 1 && bandIdx <= 24) {
        const field = paramKey.slice(digitEnd).toLowerCase();
        if (field === 'freq') return { min: 20, max: 20000 };
        if (field === 'gain' || field === 'dynrange') return { min: -18, max: 18 };
        if (field === 'q') return { min: 0.1, max: 18 };
        if (field === 'dynthreshold') return { min: -60, max: 0 };
        if (field === 'slope') return { min: 0, max: 8 };
        if (field === 'dynattack' || field === 'dynattackms') return { min: 0.5, max: 250 };
        if (field === 'dynrelease' || field === 'dynreleasems') return { min: 5, max: 2000 };
        if (field === 'dynknee' || field === 'dynkneedb') return { min: 0, max: 24 };
        if (field === 'spectraldyn' || field === 'spectral') return { min: 0, max: 1 };
      }
    }
  }
  if (kind === 'drums') {
    if (paramKey.startsWith('voicePitch')) return { min: -24, max: 24 };
    if (paramKey.startsWith('voiceDecay')) return { min: 0.15, max: 3 };
    if (paramKey.startsWith('voicePan')) return { min: -1, max: 1 };
    if (paramKey.startsWith('voiceOut')) return { min: -1, max: 15 };
    if (paramKey.startsWith('choke')) return { min: 0, max: 7 };
    if (paramKey.startsWith('duck')) return { min: 0, max: 65535 };
    if (paramKey.startsWith('xmod')) return { min: -1, max: 15 };
  }
  return DEVICE_PARAM_RANGES[kind]?.[paramKey] ?? null;
}

export function expandDrumChokeParams(
  params: Record<string, number | string | boolean> | undefined,
): {
  merged: Record<string, number | string | boolean>;
  chokeList: Array<{ voice: number; group: number }>;
} {
  const merged: Record<string, number | string | boolean> = { ...(params ?? {}) };
  const chokeList: Array<{ voice: number; group: number }> = [];
  const raw = params?.chokeGroups;
  let parsed: number[] | null = null;
  if (Array.isArray(raw)) {
    parsed = raw.map((v) => Math.max(0, Math.min(7, Math.round(Number(v) || 0))));
  } else if (typeof raw === 'string' && raw.trim().length > 0) {
    const parts = raw.split(',').map((s) => Number(s.trim()));
    if (parts.length > 0 && parts.every((n) => Number.isFinite(n))) {
      parsed = parts.map((n) => Math.max(0, Math.min(7, Math.round(n))));
    }
  }
  if (parsed) {
    for (let i = 0; i < Math.min(16, parsed.length); i++) {
      const key = `choke${i}`;
      if (merged[key] === undefined) {
        merged[key] = parsed[i];
      }
      chokeList.push({ voice: i, group: parsed[i] });
    }
  }
  for (let i = 0; i < 16; i++) {
    const key = `choke${i}`;
    if (params && params[key] !== undefined) {
      const g = Math.max(0, Math.min(7, Math.round(Number(params[key]) || 0)));
      const idx = chokeList.findIndex((c) => c.voice === i);
      if (idx >= 0) chokeList[idx].group = g;
      else chokeList.push({ voice: i, group: g });
    }
  }
  return { merged, chokeList };
}

export function normalizeDeviceParam(
  kind: DeviceKind | 'spatial' | undefined,
  paramKey: string,
  rawValue: number,
  pluginId?: string,
): number {
  if (!Number.isFinite(rawValue)) return 0.5;
  const range = getDeviceParamRange(kind, paramKey, pluginId);
  if (!range || range.max <= range.min) {
    return Math.max(0, Math.min(1, rawValue));
  }
  return Math.max(0, Math.min(1, (rawValue - range.min) / (range.max - range.min)));
}

const MS_TO_SEC_AUTOMATION_KEYS: Partial<Record<DeviceKind, ReadonlySet<string>>> = {
  comp: new Set(['attackMs', 'releaseMs']),
  limiter: new Set(['releaseMs']),
  delay: new Set(['timeMs']),
};

export function scaleDeviceAutomationUiValue(
  kind: DeviceKind | 'spatial' | undefined,
  paramKey: string,
  normValue: number,
  trimOffset = 0,
  pluginId?: string,
): number {
  const safeNorm = Number.isFinite(normValue) ? normValue : 0;
  const range = getDeviceParamRange(kind, paramKey, pluginId);
  if (!range || range.max <= range.min) {
    return safeNorm + trimOffset;
  }
  const clamped = Math.max(0, Math.min(1, safeNorm + trimOffset));
  return range.min + clamped * (range.max - range.min);
}

export function scaleDeviceAutomationPoint(
  kind: DeviceKind | 'spatial' | undefined,
  paramKey: string,
  normValue: number,
  trimOffset = 0,
  pluginId?: string,
): number {
  const raw = scaleDeviceAutomationUiValue(kind, paramKey, normValue, trimOffset, pluginId);
  if (kind && kind !== 'spatial' && MS_TO_SEC_AUTOMATION_KEYS[kind]?.has(paramKey)) {
    return raw / 1000;
  }
  if (kind === 'reverb' && paramKey === 'damping') {
    const clamped = Math.max(0, Math.min(1, raw));
    return 600 + (1 - clamped) * 17400;
  }
  if (kind === 'saturator' && paramKey === 'tone') {
    const clamped = Math.max(0, Math.min(1, raw));
    return 800 + clamped * 19200;
  }
  return raw;
}

export interface PushNotePayload {
  pitch: number;
  velocity?: number;
  isOn?: boolean | 0 | 1 | 2;
  sampleOffset?: number;
  channel?: number;
  pitchBend?: number;
  slide?: number;
  pressure?: number;
  kind?: 'synth' | 'drums' | 'sampler';
}

export interface PluginTelemetryMeter {
  inPeak: number;
  outPeak: number;
  grDb: number;
  cpuPct?: number;
  bypassed: boolean;
  params?: Record<string, number>;
  detectedHz?: number;
  cents?: number;
  confidence?: number;
  strobe?: number;
  erbDelta?: Float32Array | number[];
  vocoderBands?: Float32Array | number[];
}

export interface UploadedClipMeta {
  clipId: number;
  clipKey: string;
  url: string;
  signature: string;
  sampleRate: number;
  channels: number;
  frames: number;
  durationSec: number;
}

export const TELEMETRY_SCOPE_OFFSET = 666;
export const TELEMETRY_SCOPE_PAIRS = 32;

export function resolveScopeOffset(wasm?: { get_scope_offset?: () => number } | null): number {
  if (wasm && typeof wasm.get_scope_offset === 'function') {
    const off = wasm.get_scope_offset();
    if (Number.isFinite(off) && off >= 0) return Math.floor(off);
  }
  return TELEMETRY_SCOPE_OFFSET;
}

export function extractScopeSamplesFromTelemetry(
  view: Float32Array | readonly number[],
  scopeOffset = TELEMETRY_SCOPE_OFFSET,
): { left: Float32Array; right: Float32Array; interleaved: Float32Array; offset: number } {
  const left = new Float32Array(TELEMETRY_SCOPE_PAIRS);
  const right = new Float32Array(TELEMETRY_SCOPE_PAIRS);
  const interleaved = new Float32Array(TELEMETRY_SCOPE_PAIRS * 2);
  const base = Math.max(0, Math.floor(scopeOffset));
  const needed = base + TELEMETRY_SCOPE_PAIRS * 2;
  if (view.length >= needed) {
    for (let i = 0; i < TELEMETRY_SCOPE_PAIRS; i++) {
      const l = Number(view[base + i * 2]) || 0;
      const r = Number(view[base + i * 2 + 1]) || 0;
      left[i] = l;
      right[i] = r;
      interleaved[i * 2] = l;
      interleaved[i * 2 + 1] = r;
    }
  }
  return { left, right, interleaved, offset: base };
}

export interface ClipPlacement {
  clipKey: string;
  clipId?: string;
  startSec: number;
  offsetSec: number;
  durationSec: number;
  fadeInSec?: number;
  fadeOutSec?: number;
  fadeCurve?: FadeCurve;
  fadeInShape?: number;
  fadeInBend?: number;
  fadeOutShape?: number;
  fadeOutBend?: number;
  gain?: number;
  gainDb?: number;
  pan?: number;
  warpMode?: WarpMode | number;
  warpMarkers?: ReadonlyArray<{ timelineSec: number; sourceSec: number }>;
  anchors?: ReadonlyArray<ClipAnchor>;
  gainEnvelope?: ReadonlyArray<ClipGainPoint>;
  envShiftSec?: number;
  devices?: ReadonlyArray<Device>;
}

/**
 * Normalizes and time-shifts a pre-FX clip gain envelope relative to a split segment starting
 * `shiftSec` seconds after the original clip start, preserving exact linear and quadratic-Bezier
 * curve parity with `packages/dsp`'s `Envelope::eval_lin`.
 */
export function shiftGainEnvelopeForSegment(
  points: readonly ClipGainPoint[],
  shiftSec: number,
): ClipGainPoint[] {
  if (!points || points.length === 0) return [];
  const raw = points
    .filter((pt) => Number.isFinite(Number(pt.relSec)) && Number.isFinite(Number(pt.gainDb)))
    .map((pt) => ({
      relSec: Math.max(0, Number(pt.relSec) || 0),
      gainDb: Math.max(-60, Math.min(24, Number(pt.gainDb) || 0)),
      curve: Number.isFinite(pt.curve) ? Math.max(-1, Math.min(1, Number(pt.curve))) : 0,
    }))
    .sort((a, b) => a.relSec - b.relSec);

  const shift = Math.max(0, Number.isFinite(shiftSec) ? shiftSec : 0);
  if (raw.length === 0) return [];
  if (shift <= 1e-6) return raw;

  const sorted: ClipGainPoint[] = [];
  for (const pt of raw) {
    const prev = sorted[sorted.length - 1];
    if (prev && Math.abs(pt.relSec - prev.relSec) < 1e-4) {
      sorted[sorted.length - 1] = pt;
    } else {
      sorted.push(pt);
    }
  }
  if (sorted.length === 0) return [];

  const exact = sorted.find((pt) => Math.abs(pt.relSec - shift) <= 1e-4);
  const out: ClipGainPoint[] = [];

  if (exact) {
    out.push({ relSec: 0, gainDb: exact.gainDb, curve: exact.curve ?? 0 });
  } else if (sorted.length === 1 || shift <= sorted[0].relSec) {
    out.push({ relSec: 0, gainDb: sorted[0].gainDb, curve: 0 });
  } else if (shift >= sorted[sorted.length - 1].relSec) {
    out.push({ relSec: 0, gainDb: sorted[sorted.length - 1].gainDb, curve: 0 });
  } else {
    let idx = 0;
    for (let i = 0; i < sorted.length - 1; i++) {
      if (sorted[i].relSec <= shift) idx = i;
      else break;
    }
    const a = sorted[idx];
    const b = sorted[idx + 1];
    const span = Math.max(1e-9, b.relSec - a.relSec);
    const u0 = Math.max(0, Math.min(1, (shift - a.relSec) / span));
    const c = Math.max(-1, Math.min(1, a.curve ?? 0));
    const frac = Math.abs(c) > 1e-6 ? u0 + c * u0 * (1 - u0) : u0;
    const startDb = a.gainDb + (b.gainDb - a.gainDb) * frac;
    const denom = 1 - c * u0;
    const startCurve =
      Math.abs(c) > 1e-6 && denom > 1e-9
        ? Math.max(-1, Math.min(1, (c * (1 - u0)) / denom))
        : 0;
    out.push({ relSec: 0, gainDb: startDb, curve: startCurve });
  }

  for (const pt of sorted) {
    if (pt.relSec > shift + 1e-4) {
      out.push({
        relSec: pt.relSec - shift,
        gainDb: pt.gainDb,
        curve: pt.curve ?? 0,
      });
    }
  }
  return out;
}

export interface SynthNoteTrigger {
  midi: number;
  velocity: number;
  durationSec?: number;
  wave?: string;
  lpfHz?: number;
  hpfHz?: number;
  pan?: number;
  gain?: number;
  startSec?: number;
  pitchBend?: number;
  slide?: number;
  pressure?: number;
  reversed?: boolean;
}

export interface DrumHitTrigger {
  voice: string;
  velocity: number;
  pan?: number;
  tuneSemi?: number;
  decayScale?: number;
  durationSec?: number;
  startSec?: number;
  reversed?: boolean;
}

export interface SamplerZoneConfig {
  clipId: number;
  lowNote?: number;
  highNote?: number;
  rootNote?: number;
  lowVel?: number;
  highVel?: number;
  startSec?: number;
  endSec?: number;
  loopMode?: SamplerLoopMode | boolean | number;
  gainDb?: number;
  pan?: number;
}

export interface WclapWebviewMessage {
  trackId: string;
  deviceId: string;
  numericTrackId: number;
  slotId: number;
  data: ArrayBuffer;
}

export interface WclapWebviewResource {
  ok: boolean;
  path: string;
  mediaType: string;
  data: ArrayBuffer | null;
}

export interface TrackMixerPayload {
  volume?: number;
  pan?: number;
  trimDb?: number;
  hpfHz?: number;
  width?: number;
  polarity?: boolean;
  mono?: boolean;
  mute?: boolean;
  solo?: boolean;
  dim?: boolean;
  sendA?: number;
  sendB?: number;
  outBus?: string;
  sidechainSource?: string | null;
}

function createInitialTelemetry(): Telemetry {
  const fftBins = new Float32Array(SPECTRUM_BINS);
  fftBins.fill(-96);
  return {
    playheadSec: 0,
    playing: false,
    sampleRate: 48000,
    leftPeak: 0,
    rightPeak: 0,
    leftRms: 0,
    rightRms: 0,
    gainReductionDb: 0,
    lufsMomentary: -70,
    lufsShortTerm: -70,
    lufsIntegrated: -70,
    lra: 0,
    truePeakLeft: -96,
    truePeakRight: -96,
    truePeakMax: -96,
    phase: 0,
    correlation: 1,
    xyPairs: new Float32Array(TELEMETRY_SCOPE_PAIRS * 2),
    scopeLeft: new Float32Array(TELEMETRY_SCOPE_PAIRS),
    scopeRight: new Float32Array(TELEMETRY_SCOPE_PAIRS),
    scopeOffset: TELEMETRY_SCOPE_OFFSET,
    pdcSamples: 0,
    pdcMs: 0,
    cpuLoad: 0,
    fftBins,
    trackMeters: {},
    timestamp: 0,
  };
}

function encodeBase64(bytes: Uint8Array): string {
  if (typeof btoa === 'function') {
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }
  return Buffer.from(bytes).toString('base64');
}

function decodeBase64(b64: string): Uint8Array {
  if (typeof atob === 'function') {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  const buf = Buffer.from(b64, 'base64');
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

const MAX_REVERB_IR_FRAMES = 48000 * 6;

export function encodeIrFloat32Base64(interleaved: Float32Array): string {
  const byteLen = interleaved.length * 4;
  const bytes = new Uint8Array(byteLen);
  const dv = new DataView(bytes.buffer);
  for (let i = 0; i < interleaved.length; i++) {
    dv.setFloat32(i * 4, Number.isFinite(interleaved[i]) ? interleaved[i] : 0, true);
  }
  return encodeBase64(bytes);
}

export function decodeIrFloat32Base64(b64: string): Float32Array {
  if (!b64 || typeof b64 !== 'string') return new Float32Array(0);
  const bytes = decodeBase64(b64);
  const count = Math.floor(bytes.byteLength / 4);
  if (count <= 0) return new Float32Array(0);
  const out = new Float32Array(count);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, count * 4);
  for (let i = 0; i < count; i++) {
    out[i] = dv.getFloat32(i * 4, true);
  }
  return out;
}

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function encodeSpatialOrbitStateBase64(spatial: Spatial, includeEmpty = false): string | undefined {
  const kfs = Array.isArray(spatial.orbitKeyframes) ? spatial.orbitKeyframes : [];
  if (kfs.length === 0 && !includeEmpty) return undefined;
  const sorted = [...kfs]
    .filter((k) => Number.isFinite(k.time) && k.time >= 0)
    .sort((a, b) => a.time - b.time)
    .slice(0, 64);
  if (sorted.length === 0 && !includeEmpty) return undefined;

  const params = spatialToOrbitParams(spatial);
  const paramEntries = Object.entries(params)
    .map(([k, v]) => [Number(k), v] as const)
    .sort((a, b) => a[0] - b[0]);
  const orbPayloadLen = 4 + sorted.length * 16;
  const totalBytes = 8 + paramEntries.length * 12 + 8 + orbPayloadLen;
  const out = new Uint8Array(totalBytes);
  const dv = new DataView(out.buffer);

  out[0] = 0x52; // R
  out[1] = 0x43; // C
  out[2] = 0x53; // S
  out[3] = 0x54; // T
  dv.setUint32(4, paramEntries.length >>> 0, true);
  let pos = 8;
  for (const [id, val] of paramEntries) {
    dv.setUint32(pos, id >>> 0, true);
    dv.setFloat64(pos + 4, val, true);
    pos += 12;
  }
  out[pos + 0] = 0x4f; // O
  out[pos + 1] = 0x52; // R
  out[pos + 2] = 0x42; // B
  out[pos + 3] = 0x31; // 1
  dv.setUint32(pos + 4, orbPayloadLen >>> 0, true);
  pos += 8;
  dv.setUint32(pos, sorted.length >>> 0, true);
  pos += 4;
  for (const kf of sorted) {
    dv.setFloat32(pos + 0, kf.time, true);
    dv.setFloat32(pos + 4, Math.max(-180, Math.min(180, kf.azimuth)), true);
    dv.setFloat32(pos + 8, Math.max(-90, Math.min(90, kf.elevation)), true);
    dv.setFloat32(pos + 12, Math.max(0.2, Math.min(20, kf.distance)), true);
    pos += 16;
  }
  return encodeBase64(out);
}

function mapDeviceKindForWorklet(kind: DeviceKind): string {
  return kind;
}

function linearToDb(v: number): number {
  if (!(v > 1e-6)) return -96;
  return Math.max(-96, 20 * Math.log10(v));
}

export class DspHost {
  private audioCtx: AudioContext | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private transport: WorkletTransport = new WorkletTransport({ telemetryFloats: TELEMETRY_FLOATS });
  private micStream: MediaStream | null = null;
  private micSourceNode: MediaStreamAudioSourceNode | null = null;
  private lowLatencyHint = false;
  private initPromise: Promise<void> | null = null;
  private ready = false;
  private workletReadyResolve: (() => void) | null = null;
  private pendingOps: Array<{ msg: Record<string, unknown>; transfer?: Transferable[] }> = [];

  // Track placement index lookup (`trackId -> clipId[]` in placement order) for clip fade/gain/warp updates
  private trackPlacementClipIds = new Map<string, string[]>();
  private trackPlacementEnvShifts = new Map<string, number[]>();
  private lastTrackPlacements = new Map<string, ClipPlacement[]>();
  private clipAnchors = new Map<string, ClipAnchor[]>();
  private goniometerOffset = GONIO_CORR_OFFSET;
  private scopeOffset = SCOPE_OFFSET;
  private captureListeners = new Set<(left: Float32Array, right: Float32Array) => void>();
  private loggerActive = false;
  private retrospectiveCaptureArmed = false;
  private activeRecording = false;
  private armedTrackIds = new Set<string>();
  private beforeRebuildHooks = new Set<() => void>();
  private afterRebuildHooks = new Set<() => void | Promise<void>>();

  // Upload deduplication & chunked streaming state (ZERO full-song PCM clones kept in JS!)
  public readonly uploadedClipMeta = new Map<string, UploadedClipMeta>();
  private nextClipId = 1;
  private clipGeneration = 0;
  private pendingChunkUploads = new Map<
    string,
    { flush: () => void; promise: Promise<UploadedClipMeta> }
  >();

  // Track ID mapping ('master' -> 0, dynamic tracks -> 1..63)
  private trackIdToNum = new Map<string, number>([['master', 0]]);
  private numToTrackId = new Map<number, string>([[0, 'master']]);
  private nextTrackNum = 1;

  // Device slot mapping per track
  private deviceSlotIds = new Map<string, number>();
  private addedDeviceSlots = new Map<string, string>();
  private lastTrackDeviceOrder = new Map<string, string>();
  private slotUserBypassed = new Map<string, boolean>();
  private trackUserStripFx = new Map<
    string,
    { width?: number; hpfHz?: number; trimDb?: number; polarity?: boolean; mono?: boolean; sendA?: number; sendB?: number }
  >();
  private trackUserSends = new Map<string, Map<number, SendSlot>>();
  private activeModRouteSlots = new Map<string, { trackId: string; slotId: number }>();
  private activeModSourceSlots = new Map<string, { trackId: string; slotId: number }>();
  private loadedReverbIrSig = new Map<string, string>();
  private instrumentWclapKeys = new Set<string>();
  private devicePluginIds = new Map<string, string>();
  private orbitWclapTracks = new Set<string>();
  private desiredSpatial = new Map<string, Spatial>();
  private desiredSpatialOrbSig = new Map<string, string>();
  private mountedBuiltinSlots = new Set<string>();
  private pendingBuiltinMounts = new Map<string, Promise<void>>();
  private builtinPluginLoader:
    | ((
        pluginId: string,
        trackId: string,
        slotId: string,
        opts?: {
          initialParams?: Record<string, number>;
          stateBase64?: string;
          index?: number;
        },
      ) => Promise<void>)
    | null = null;
  private pendingHrirResolvers = new Map<
    string,
    (res: { ok: boolean; byteLength: number; loadedSlots: number }) => void
  >();
  private pendingWeightsResolvers = new Map<
    string,
    (res: { ok: boolean; pluginId: string; byteLength: number; loadedSlots: number }) => void
  >();
  private masterUserDeviceIds: string[] = [];
  private auxATrackId: string | null = null;
  private auxBTrackId: string | null = null;
  private abCompareActive = false;
  private dimSoloEnabled = false;
  private nextSlotId = 1;
  private idleSuspendTimer: ReturnType<typeof setTimeout> | null = null;
  private detachAudioTelemetry: (() => void) | null = null;
  private audioContextErrorCount = 0;
  private pendingBlobsAnalyzeResolvers = new Map<string, (blobs: PitchBlob[]) => void>();
  private pendingBlobsDoneResolvers = new Map<string, (ok: boolean) => void>();
  private pendingAlignPhaseResolvers = new Map<
    string,
    (res: { delaySamples: number; correlation: number; invertPolarity: boolean }) => void
  >();
  private pendingAlignDtwResolvers = new Map<
    string,
    (pins: Array<{ sourceSec: number; targetSec: number }>) => void
  >();

  private static spatialDevId(trackId: string): string {
    return trackId === 'master' ? '__spatial__' : `__spatial_${trackId}__`;
  }

  private static synthDevId(trackId: string): string {
    return `__inst_synth_${trackId}__`;
  }

  private static isInstrumentKey(key: string): boolean {
    const sep = key.indexOf(':');
    const devId = sep >= 0 ? key.slice(sep + 1) : key;
    return (
      devId === '__inst_synth__' ||
      devId.startsWith('__inst_synth_') ||
      devId === '__inst_drums__' ||
      devId === '__inst_sampler__'
    );
  }

  private static isReservedDeviceKey(key: string): boolean {
    const sep = key.indexOf(':');
    const devId = sep >= 0 ? key.slice(sep + 1) : key;
    return (
      devId === '__master_eq__' ||
      devId === '__master_limiter__' ||
      devId === '__spatial__' ||
      devId.startsWith('__spatial_') ||
      devId === '__inst_synth__' ||
      devId.startsWith('__inst_synth_') ||
      devId === '__inst_drums__' ||
      devId === '__inst_sampler__' ||
      devId.startsWith('__mod_route_')
    );
  }

  private isBrowserWorkletEnv(): boolean {
    return (
      typeof window !== 'undefined' &&
      typeof AudioWorkletNode !== 'undefined' &&
      Boolean(
        window.AudioContext ||
          (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext,
      )
    );
  }

  // Monotonic transport sequence ack preventing stale telemetry snap-back (< 16ms settle)
  private authPlaying = false;
  private authPlayheadSec = 0;
  private authAnchorMs = 0;
  private transportSeq = 0;
  private ackTransportSeq = 0;
  private bpm = 120;
  private loopEnabled = false;
  private loopStartSec = 0;
  private loopEndSec = 30;
  private timeSig: [number, number] = [4, 4];

  // Zero-re-render demand-driven telemetry & time pub/sub (<= 60 Hz active, 0 Hz idle)
  private telemetry: Telemetry = createInitialTelemetry();
  private telemetryListeners = new Set<(frame: Telemetry) => void>();
  private timeListeners = new Set<(seconds: number) => void>();
  private rafId: number | null = null;
  private dirtyTelemetry = false;
  private dirtyTime = false;
  private pendingLufsResolvers: Array<(res: { targetLufs: number; gainDb: number }) => void> = [];
  private pendingEqCurveResolvers = new Map<string, (res: { freqs: Float32Array; db: Float32Array }) => void>();
  private pendingPluginResolvers = new Map<
    string,
    {
      resolve: (ack: {
        pluginId: string;
        name?: string;
        vendor?: string;
        latencySamples?: number;
        tailSamples?: number;
        hasSidechain?: boolean;
        hrirLoaded?: boolean;
        weightsLoaded?: boolean;
        pdcSamples?: number;
        params?: Array<{
          id: number;
          key: string;
          name: string;
          min: number;
          max: number;
          default: number;
          flags?: number;
        }>;
        capabilities?: ClapCapabilities;
        notePorts?: ClapNotePortsMeta;
        webviewUri?: string;
        mode: string;
      }) => void;
      reject: (err: Error) => void;
    }
  >();
  private pendingStateSaveResolvers = new Map<string, (stateBase64: string | null) => void>();
  private pendingStateLoadResolvers = new Map<
    string,
    {
      trackId: string;
      deviceId: string;
      resolve: (params: Record<string, number> | null) => void;
    }
  >();
  private pendingWebviewReceiveResolvers = new Map<string, (ok: boolean) => void>();
  private pendingWebviewResourceResolvers = new Map<string, (res: WclapWebviewResource) => void>();
  private wclapWebviewListeners = new Set<(msg: WclapWebviewMessage) => void>();
  private slotIdToIdentity = new Map<number, { trackId: string; deviceId: string }>();
  private pendingPerfResolvers = new Map<string, (stats: Record<string, number>) => void>();
  private pluginTelemetryListeners = new Set<
    (meters: Record<string, PluginTelemetryMeter>) => void
  >();
  private slotLatencyListeners = new Set<() => void>();
  private trackErbMasking = new Map<string, Float32Array>();
  private compiledWasmModule: WebAssembly.Module | null = null;
  private reqCounter = 0;
  private static readonly MAX_PENDING_SYNTH_NOTES = 64;
  private readyExternalSlots = new Set<string>();
  private externalSlotLatencySamples = new Map<string, number>();
  private externalSlotTailSamples = new Map<string, number>();
  private pendingSynthNotes = new Map<
    string,
    Array<
      | {
          kind: 'event.note';
          cmd: {
            trackId: number;
            pitch: number;
            velocity: number;
            isOn: number;
            sampleOffset: number;
            channel: number;
            pitchBend: number;
            slide: number;
            pressure: number;
          };
        }
      | { kind: 'synth.noteOn'; payload: Record<string, unknown> }
      | { kind: 'synth.noteOff'; payload: Record<string, unknown> }
    >
  >();

  // Diagnostic command log for headless verification & tests (stores small metadata only, never PCM)
  private lastPostedCommand: string | null = null;

  public get isReady(): boolean {
    return this.ready;
  }

  public get transportMode(): TransportMode {
    return this.transport.mode;
  }

  public getAudioContext(): AudioContext | null {
    return this.audioCtx;
  }

  public setLowLatencyHint(enabled: boolean): void {
    this.lowLatencyHint = Boolean(enabled);
  }

  public isLowLatencyMonitor(): boolean {
    return this.lowLatencyHint;
  }

  /**
   * Reads `AudioContext.renderQuantumSize` dynamically (Chrome 153+ `renderSizeHint: 64` safe;
   * falls back cleanly to 128 on browsers that do not expose `renderQuantumSize`).
   */
  public getRenderQuantumSize(): number {
    const q = (this.audioCtx as (AudioContext & { renderQuantumSize?: number }) | null)?.renderQuantumSize;
    return typeof q === 'number' && Number.isFinite(q) && q > 0 ? Math.round(q) : 128;
  }

  public registerRebuildHooks(hooks: {
    beforeRebuild?: () => void;
    afterRebuild?: () => void | Promise<void>;
  }): () => void {
    if (hooks.beforeRebuild) this.beforeRebuildHooks.add(hooks.beforeRebuild);
    if (hooks.afterRebuild) this.afterRebuildHooks.add(hooks.afterRebuild);
    return () => {
      if (hooks.beforeRebuild) this.beforeRebuildHooks.delete(hooks.beforeRebuild);
      if (hooks.afterRebuild) this.afterRebuildHooks.delete(hooks.afterRebuild);
    };
  }

  /**
   * Tears down stale host-side worklet graph mirrors prior to rebuilding the AudioContext/AudioWorklet
   * (e.g. toggling low-latency monitor quantum size) so `afterRebuild` rehydrates into a clean WASM graph.
   */
  public clearWorkletGraphState(): void {
    if (this.micSourceNode) {
      try {
        this.micSourceNode.disconnect();
      } catch (err) {
        console.warn('[dsp-host] failed to disconnect mic input node during rebuild:', err);
      }
      this.micSourceNode = null;
    }
    for (const hook of this.beforeRebuildHooks) {
      try {
        hook();
      } catch (err) {
        console.warn('[dsp-host] beforeRebuild hook error:', err);
      }
    }
    this.clipGeneration += 1;
    this.uploadedClipMeta.clear();
    this.pendingChunkUploads.clear();
    this.addedDeviceSlots.clear();
    this.deviceSlotIds.clear();
    this.devicePluginIds.clear();
    this.mountedBuiltinSlots.clear();
    this.pendingBuiltinMounts.clear();
    this.readyExternalSlots.clear();
    const hadLatencies = this.externalSlotLatencySamples.size > 0;
    this.externalSlotLatencySamples.clear();
    this.externalSlotTailSamples.clear();
    this.instrumentWclapKeys.clear();
    this.loadedReverbIrSig.clear();
    this.lastTrackDeviceOrder.clear();
    this.slotUserBypassed.clear();
    this.activeModRouteSlots.clear();
    this.activeModSourceSlots.clear();
    this.orbitWclapTracks.clear();
    this.desiredSpatialOrbSig.clear();
    this.trackPlacementClipIds.clear();
    this.trackPlacementEnvShifts.clear();
    this.pendingSynthNotes.clear();
    this.pendingOps = [];
    this.trackIdToNum.clear();
    this.trackIdToNum.set('master', 0);
    this.numToTrackId.clear();
    this.numToTrackId.set(0, 'master');
    this.nextTrackNum = 1;
    this.nextClipId = 1;
    this.nextSlotId = 1;
    if (hadLatencies) {
      this.notifySlotLatencyListeners();
    }
  }

  /**
   * Opt-in low-latency monitoring toggle (`renderSizeHint: 64` on Chromium 153+).
   * Applies immediately on next AudioContext creation or live-rebuilds while stopped
   * and fully rehydrates clips, tracks, devices, WCLAPs, spatial, automation, and mod routes.
   */
  public async setLowLatencyMonitor(enabled: boolean): Promise<void> {
    const next = Boolean(enabled);
    if (this.lowLatencyHint === next) return;
    this.lowLatencyHint = next;
    // Rebuild context only when stopped and already initialized with a different quantum size
    if (
      this.ready &&
      this.audioCtx &&
      !this.authPlaying &&
      !this.activeRecording &&
      this.getRenderQuantumSize() !== (next ? 64 : 128)
    ) {
      const prevNode = this.workletNode;
      const prevCtx = this.audioCtx;
      this.detachAudioTelemetry?.();
      this.detachAudioTelemetry = null;
      this.clearWorkletGraphState();
      this.workletNode = null;
      this.audioCtx = null;
      this.ready = false;
      this.initPromise = null;
      try {
        prevNode?.disconnect();
      } catch (err) {
        console.warn('[dsp-host] failed to disconnect previous worklet node:', err);
      }
      try {
        await prevCtx.close();
      } catch (err) {
        console.warn('[dsp-host] failed to close previous AudioContext:', err);
      }
      await this.init();
      for (const hook of this.afterRebuildHooks) {
        try {
          await hook();
        } catch (err) {
          console.warn('[dsp-host] afterRebuild hook error:', err);
        }
      }
    }
  }

  public get currentTransportSeq(): number {
    return this.transportSeq;
  }

  public get acknowledgedTransportSeq(): number {
    return this.ackTransportSeq;
  }

  public get hasWorklet(): boolean {
    return this.workletNode !== null || this.isBrowserWorkletEnv();
  }

  public isClipUploaded(clipKey: string): boolean {
    return this.uploadedClipMeta.has(clipKey);
  }

  public hasTrackPlacement(trackId: string, clipId: string): boolean {
    const list = this.trackPlacementClipIds.get(trackId);
    return Boolean(list && list.includes(clipId));
  }

  public get sampleRate(): number {
    return this.audioCtx?.sampleRate || this.telemetry.sampleRate || 48000;
  }

  public get audioContextState(): AudioContextState | 'uninitialized' {
    return this.audioCtx?.state ?? 'uninitialized';
  }

  public getLastPostedCommand(): string | null {
    return this.lastPostedCommand;
  }

  public getNumericTrackId(trackId: string): number {
    if (trackId === 'master') return 0;
    const existing = this.trackIdToNum.get(trackId);
    if (existing !== undefined) return existing;
    const assigned = this.nextTrackNum++;
    this.trackIdToNum.set(trackId, assigned);
    this.numToTrackId.set(assigned, trackId);
    this.post({ type: 'track.create', trackId: assigned });
    return assigned;
  }

  public removeTrack(trackId: string): void {
    if (trackId === 'master') return;
    const num = this.trackIdToNum.get(trackId);
    if (num === undefined) return;
    this.post({ type: 'track.remove', trackId: num });
    this.trackIdToNum.delete(trackId);
    this.numToTrackId.delete(num);
    const prefix = `${trackId}:`;
    for (const key of [...this.deviceSlotIds.keys()]) {
      if (key.startsWith(prefix)) {
        this.deviceSlotIds.delete(key);
      }
    }
    for (const key of [...this.addedDeviceSlots.keys()]) {
      if (key.startsWith(prefix)) {
        this.addedDeviceSlots.delete(key);
      }
    }
    for (const key of [...this.slotUserBypassed.keys()]) {
      if (key.startsWith(prefix)) {
        this.slotUserBypassed.delete(key);
      }
    }
    for (const [routeId, meta] of [...this.activeModRouteSlots.entries()]) {
      if (meta.trackId === trackId) {
        this.activeModRouteSlots.delete(routeId);
      }
    }
    for (const [srcKey, meta] of [...this.activeModSourceSlots.entries()]) {
      if (meta.trackId === trackId) {
        this.activeModSourceSlots.delete(srcKey);
      }
    }
    for (const key of [...this.mountedBuiltinSlots]) {
      if (key.startsWith(prefix)) this.mountedBuiltinSlots.delete(key);
    }
    for (const key of [...this.instrumentWclapKeys]) {
      if (key.startsWith(prefix)) this.instrumentWclapKeys.delete(key);
    }
    for (const key of [...this.devicePluginIds.keys()]) {
      if (key.startsWith(prefix)) this.devicePluginIds.delete(key);
    }
    for (const key of [...this.readyExternalSlots]) {
      if (key.startsWith(prefix)) this.readyExternalSlots.delete(key);
    }
    let latencyRemoved = false;
    for (const key of [...this.externalSlotLatencySamples.keys()]) {
      if (key.startsWith(prefix)) {
        this.externalSlotLatencySamples.delete(key);
        latencyRemoved = true;
      }
    }
    for (const key of [...this.externalSlotTailSamples.keys()]) {
      if (key.startsWith(prefix)) this.externalSlotTailSamples.delete(key);
    }
    if (latencyRemoved) {
      this.notifySlotLatencyListeners();
    }
    this.pendingSynthNotes.delete(trackId);
    this.orbitWclapTracks.delete(trackId);
    this.desiredSpatial.delete(trackId);
    this.desiredSpatialOrbSig.delete(trackId);
    this.trackUserStripFx.delete(trackId);
    this.trackUserSends.delete(trackId);
    this.lastTrackDeviceOrder.delete(trackId);
    this.trackPlacementClipIds.delete(trackId);
    this.trackPlacementEnvShifts.delete(trackId);
    this.armedTrackIds.delete(trackId);
    delete this.telemetry.trackMeters[trackId];
  }

  public getDeviceSlotId(trackId: string, deviceId: string): number {
    const key = `${trackId}:${deviceId}`;
    const existing = this.deviceSlotIds.get(key);
    if (existing !== undefined) return existing;
    const slot = this.nextSlotId++;
    this.deviceSlotIds.set(key, slot);
    this.slotIdToIdentity.set(slot, { trackId, deviceId });
    return slot;
  }

  public registerBuiltinPluginLoader(
    loader: (
      pluginId: string,
      trackId: string,
      slotId: string,
      opts?: {
        initialParams?: Record<string, number>;
        stateBase64?: string;
        index?: number;
      },
    ) => Promise<void>,
  ): void {
    this.builtinPluginLoader = loader;
  }

  private async mountBuiltinPlugin(
    pluginId: string,
    trackId: string,
    devId: string,
    opts?: {
      initialParams?: Record<string, number>;
      stateBase64?: string;
      index?: number;
    },
  ): Promise<void> {
    const key = `${trackId}:${devId}`;
    const existing = this.pendingBuiltinMounts.get(key);
    if (existing) {
      await existing;
      return;
    }
    const task = (async () => {
      let loader = this.builtinPluginLoader;
      if (!loader) {
        const mod = await import('./wclap');
        loader = async (pid, tid, sid, mOpts) => {
          await mod.wclapHost.instantiateBuiltin(pid, tid, sid, {
            ...mOpts,
            targetHost: this as unknown as Parameters<typeof mod.wclapHost.instantiateBuiltin>[3] extends { targetHost?: infer H } ? H : never,
          });
        };
      }
      await loader(pluginId, trackId, devId, opts);
      this.mountedBuiltinSlots.add(key);
    })();
    this.pendingBuiltinMounts.set(key, task);
    try {
      await task;
    } finally {
      if (this.pendingBuiltinMounts.get(key) === task) {
        this.pendingBuiltinMounts.delete(key);
      }
    }
  }

  /**
   * Ensures a track has a live stock Rust/WASM instrument device slot (`drums` or `sampler`)
   * at index 0. For polyphonic synthesis, mounts flagship `space.rawchunks.synth` (`.wclap`) via `ensureSynthPlugin`.
   */
  public ensureInstrumentDevice(trackId: string, kind: 'drums' | 'sampler'): number {
    const numId = this.getNumericTrackId(trackId);
    const prefix = `${trackId}:`;
    for (const [key, addedKind] of this.addedDeviceSlots.entries()) {
      if (key.startsWith(prefix) && addedKind === kind) {
        const existingSlot = this.deviceSlotIds.get(key);
        if (existingSlot !== undefined) return existingSlot;
      }
    }
    const devId = `__inst_${kind}__`;
    const key = `${prefix}${devId}`;
    const slotId = this.getDeviceSlotId(trackId, devId);
    this.addedDeviceSlots.set(key, kind);
    const hasSynthWclap = [...this.instrumentWclapKeys].some((k) => k.startsWith(prefix));
    this.post({ type: 'device.add', trackId: numId, slotId, kind, index: hasSynthWclap ? 1 : 0 });
    return slotId;
  }

  private findExistingInstrumentSlot(
    trackId: string,
  ): { key: string; devId: string; slotId: number; kind: string } | null {
    const prefix = `${trackId}:`;
    for (const key of this.instrumentWclapKeys) {
      if (key.startsWith(prefix) && this.addedDeviceSlots.get(key) === 'wclap') {
        const slotId = this.deviceSlotIds.get(key);
        if (slotId !== undefined) {
          return { key, devId: key.slice(prefix.length), slotId, kind: 'wclap' };
        }
      }
    }
    for (const [key, addedKind] of this.addedDeviceSlots.entries()) {
      if (key.startsWith(prefix) && (addedKind === 'sampler' || addedKind === 'drums')) {
        const slotId = this.deviceSlotIds.get(key);
        if (slotId !== undefined) {
          return { key, devId: key.slice(prefix.length), slotId, kind: addedKind };
        }
      }
    }
    return null;
  }

  /**
   * Ensures a track has a live flagship `space.rawchunks.synth` CLAP 1.2.11 instrument slot at index 0
   * (or reuses an existing sampler, drums, or note-capable instrument plugin on the track without mounting
   * a phantom synth at slot 0).
   */
  public async ensureSynthPlugin(trackId: string, waveOrPatch?: string): Promise<number> {
    const prefix = `${trackId}:`;
    const existingInst = this.findExistingInstrumentSlot(trackId);
    if (existingInst) {
      if (
        existingInst.kind === 'wclap' &&
        waveOrPatch &&
        existingInst.devId.startsWith('__inst_synth_')
      ) {
        const presetParams = resolveSynthWaveParams(waveOrPatch);
        for (const [pid, val] of Object.entries(presetParams)) {
          this.setExternalParam(trackId, existingInst.devId, Number(pid), val);
        }
      }
      return existingInst.slotId;
    }

    const trackWclaps: Array<{ key: string; devId: string; slotId: number }> = [];
    for (const [key, addedKind] of this.addedDeviceSlots.entries()) {
      if (key.startsWith(prefix) && addedKind === 'wclap') {
        const slotId = this.deviceSlotIds.get(key);
        if (slotId !== undefined) {
          trackWclaps.push({ key, devId: key.slice(prefix.length), slotId });
        }
      }
    }
    if (trackWclaps.length > 0) {
      const mod = await import('./wclap');
      for (const entry of trackWclaps) {
        const inst = mod.wclapHost.getInstance(entry.devId);
        const manifest = inst?.manifest ?? mod.wclapHost.getManifest(this.devicePluginIds.get(entry.key));
        if (
          mod.wclapHost.canReceiveNotes(entry.devId) ||
          manifest?.category === 'instrument' ||
          inst?.capabilities?.isInstrument
        ) {
          this.instrumentWclapKeys.add(entry.key);
          return entry.slotId;
        }
      }
    }

    const devId = DspHost.synthDevId(trackId);
    const key = `${prefix}${devId}`;
    const slotId = this.getDeviceSlotId(trackId, devId);
    this.instrumentWclapKeys.add(key);
    const initialParams = resolveSynthWaveParams(waveOrPatch);
    await this.mountBuiltinPlugin(SYNTH_PLUGIN_ID, trackId, devId, {
      initialParams,
      index: 0,
    });
    this.readyExternalSlots.add(key);
    this.flushPendingSynthNotes(trackId);
    return slotId;
  }

  private hasPendingSynthMount(trackId: string): boolean {
    const prefix = `${trackId}:`;
    for (const key of this.pendingBuiltinMounts.keys()) {
      if (key.startsWith(prefix) && this.instrumentWclapKeys.has(key)) return true;
    }
    return false;
  }

  private isTrackInstrumentReady(trackId: string): boolean {
    const prefix = `${trackId}:`;
    for (const [key, addedKind] of this.addedDeviceSlots.entries()) {
      if (key.startsWith(prefix) && (addedKind === 'sampler' || addedKind === 'drums')) {
        return true;
      }
    }
    for (const key of this.instrumentWclapKeys) {
      if (!key.startsWith(prefix)) continue;
      if (this.pendingBuiltinMounts.has(key)) continue;
      if (this.mountedBuiltinSlots.has(key) || this.readyExternalSlots.has(key)) {
        return true;
      }
    }
    return false;
  }

  private enqueuePendingSynthNote(
    trackId: string,
    entry:
      | {
          kind: 'event.note';
          cmd: {
            trackId: number;
            pitch: number;
            velocity: number;
            isOn: number;
            sampleOffset: number;
            channel: number;
            pitchBend: number;
            slide: number;
            pressure: number;
          };
        }
      | { kind: 'synth.noteOn'; payload: Record<string, unknown> }
      | { kind: 'synth.noteOff'; payload: Record<string, unknown> },
  ): void {
    let queue = this.pendingSynthNotes.get(trackId);
    if (!queue) {
      queue = [];
      this.pendingSynthNotes.set(trackId, queue);
    }
    if (queue.length >= DspHost.MAX_PENDING_SYNTH_NOTES) {
      queue.shift();
    }
    queue.push(entry);
  }

  private dispatchRealtimeNoteCmd(cmd: {
    trackId: number;
    pitch: number;
    velocity: number;
    isOn: number;
    sampleOffset: number;
    channel: number;
    pitchBend: number;
    slide: number;
    pressure: number;
  }): void {
    this.lastPostedCommand = 'event.note';
    if (this.workletNode && this.ready) {
      this.transport.pushRealtimeNote(cmd);
    } else {
      this.post({ type: 'event.note', ...cmd });
    }
  }

  private flushPendingSynthNotes(trackId: string): void {
    const queue = this.pendingSynthNotes.get(trackId);
    if (!queue || queue.length === 0) return;
    this.pendingSynthNotes.delete(trackId);
    for (const item of queue) {
      if (item.kind === 'event.note') {
        this.dispatchRealtimeNoteCmd(item.cmd);
      } else {
        this.post(item.payload);
      }
    }
  }

  public getSlotLatencySamples(trackId: string, deviceId: string): number | undefined {
    return this.externalSlotLatencySamples.get(`${trackId}:${deviceId}`);
  }

  public getSlotTailSamples(trackId: string, deviceId: string): number | undefined {
    return this.externalSlotTailSamples.get(`${trackId}:${deviceId}`);
  }

  public subscribeSlotLatency(fn: () => void): () => void {
    this.slotLatencyListeners.add(fn);
    return () => {
      this.slotLatencyListeners.delete(fn);
    };
  }

  private notifySlotLatencyListeners(): void {
    for (const listener of this.slotLatencyListeners) {
      try {
        listener();
      } catch (err) {
        console.warn('[dsp-host] slot latency listener error:', err);
      }
    }
  }

  public async init(): Promise<void> {
    if (this.ready) {
      this.tryResumeAudioNonBlocking();
      return;
    }
    if (this.initPromise) return this.initPromise;

    this.initPromise = this.initializeInternal().finally(() => {
      if (!this.ready) this.initPromise = null;
    });
    return this.initPromise;
  }

  private async initializeInternal(): Promise<void> {
    const AudioCtx =
      typeof window !== 'undefined'
        ? window.AudioContext ||
          (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
        : undefined;

    // Headless / test environment without AudioWorkletNode: run clean deterministic host state
    if (!AudioCtx || typeof AudioWorkletNode === 'undefined') {
      this.ready = true;
      this.telemetry.sampleRate = 48000;
      this.pendingOps = [];
      return;
    }

    let ctx = this.audioCtx;
    if (!ctx) {
      const ctxOpts: AudioContextOptions & { renderSizeHint?: number | string } = {
        latencyHint: 'interactive',
        renderSizeHint: this.lowLatencyHint || this.armedTrackIds.size > 0 ? 64 : 'hardware',
      };
      try {
        ctx = new AudioCtx(ctxOpts);
      } catch (err) {
        console.warn('[daw-host] AudioContext renderSizeHint rejected, retrying default interactive latency:', err);
        ctx = new AudioCtx({ latencyHint: 'interactive' });
      }
    }
    this.audioCtx = ctx;
    this.detachAudioTelemetry?.();
    try {
      this.detachAudioTelemetry = attachAudioContextTelemetry(
        ctx,
        undefined,
        () => {
          this.audioContextErrorCount += 1;
        },
        500,
      );
    } catch (err) {
      console.warn('[daw-host] audio telemetry attach unavailable:', err);
      this.detachAudioTelemetry = null;
    }
    this.telemetry.sampleRate = ctx.sampleRate || 48000;
    // Kick off AudioContext unlock non-blockingly so pre-gesture hydration never hangs on autoplay policy
    if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
      void ctx.resume().catch((err) => {
        console.warn('[dsp-host] pre-gesture AudioContext resume deferred:', err);
      });
    }

    if (!ctx.audioWorklet || typeof ctx.audioWorklet.addModule !== 'function') {
      this.ready = true;
      this.pendingOps = [];
      return;
    }

    try {
      await ctx.audioWorklet.addModule(WORKLET_URL);
    } catch (err) {
      console.error('[dsp] AudioWorklet module load failed', err);
      throw new Error('Audio engine could not initialize. Please reload and try again.');
    }
    const wasmRes = await fetch(WASM_URL);
    if (!wasmRes.ok) {
      console.error('[dsp] WASM fetch failed', wasmRes.status);
      throw new Error('Audio engine could not load. Please reload and try again.');
    }
    const wasmBytes = await wasmRes.arrayBuffer();

    // Precompile WebAssembly.Module on main thread so AudioWorklet never stalls compiling WASM
    let wasmModule = this.compiledWasmModule;
    if (!wasmModule && typeof WebAssembly !== 'undefined' && typeof WebAssembly.compile === 'function') {
      try {
        wasmModule = await WebAssembly.compile(wasmBytes);
        this.compiledWasmModule = wasmModule;
      } catch (err) {
        console.warn('[host] main-thread WASM precompile skipped, worklet will compile:', err);
        wasmModule = null;
      }
    }

    const node = new AudioWorkletNode(ctx, PROCESSOR_NAME, {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [2],
    });
    node.connect(ctx.destination);
    this.workletNode = node;

    const readyWait = new Promise<void>((resolve) => {
      this.workletReadyResolve = resolve;
    });

    this.transport.attachPort(node.port, (data) => {
      this.handleWorkletMessage(data);
    });

    const sabHandshake = this.transport.getHandshakePayload();
    if (wasmModule) {
      node.port.postMessage({
        type: 'init',
        wasmModule,
        sampleRate: ctx.sampleRate,
        quantumSize: this.getRenderQuantumSize(),
        ...(sabHandshake.mode === 'sab' ? { sab: sabHandshake } : {}),
      });
    } else {
      node.port.postMessage(
        {
          type: 'init',
          wasmBytes,
          sampleRate: ctx.sampleRate,
          quantumSize: this.getRenderQuantumSize(),
          ...(sabHandshake.mode === 'sab' ? { sab: sabHandshake } : {}),
        },
        [wasmBytes],
      );
    }

    await Promise.race([
      readyWait,
      new Promise<void>((resolve) => setTimeout(resolve, 2500)),
    ]);

    this.ready = true;
    this.flushPendingOps();
    this.tryResumeAudioNonBlocking();
    if (this.armedTrackIds.size > 0 || this.activeRecording) {
      void this.ensureMicInputConnected();
    }
    if (this.isSabCaptureActive()) {
      this.scheduleUiFlush();
    } else if (!this.authPlaying) {
      this.scheduleIdleSuspend();
    }
  }

  public async ensureMicInputConnected(): Promise<boolean> {
    if (!this.audioCtx || !this.workletNode) return false;
    if (this.micSourceNode && this.micStream) return true;
    try {
      let stream = this.micStream;
      if (!stream || stream.active === false) {
        if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
          return false;
        }
        stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
          },
        });
        this.micStream = stream;
      }
      const src = this.audioCtx.createMediaStreamSource(stream);
      src.connect(this.workletNode);
      this.micSourceNode = src;
      return true;
    } catch (err) {
      console.warn('[host] microphone input attach failed:', err);
      return false;
    }
  }

  public disconnectMicInput(): void {
    if (this.micSourceNode) {
      try {
        this.micSourceNode.disconnect();
      } catch (err) {
        console.warn('[dsp-host] failed to disconnect mic input node:', err);
      }
      this.micSourceNode = null;
    }
    if (this.micStream) {
      try {
        this.micStream.getTracks().forEach((t) => t.stop());
      } catch (err) {
        console.warn('[dsp-host] failed to stop mic stream tracks:', err);
      }
      this.micStream = null;
    }
  }

  public subscribeCaptureChunks(listener: (left: Float32Array, right: Float32Array) => void): () => void {
    this.captureListeners.add(listener);
    return () => {
      this.captureListeners.delete(listener);
    };
  }

  public async setLoggerActive(active: boolean, connectMic = false): Promise<void> {
    this.loggerActive = Boolean(active);
    this.post({ type: 'logger.set', active: this.loggerActive });
    if (this.loggerActive) {
      this.cancelIdleSuspend();
      void this.resumeAudio();
      if (this.workletNode && (connectMic || this.armedTrackIds.size > 0 || this.activeRecording)) {
        await this.ensureMicInputConnected();
      }
      if (this.isSabCaptureActive()) this.scheduleUiFlush();
    } else {
      if (this.transport.mode === 'sab') this.drainCaptureRing();
      if (!this.activeRecording && this.armedTrackIds.size === 0) {
        this.disconnectMicInput();
      }
      if (this.telemetryListeners.size === 0 && this.timeListeners.size === 0 && !this.isSabCaptureActive()) {
        this.cancelUiFlush();
      }
      if (!this.authPlaying) this.scheduleIdleSuspend();
    }
  }

  private ensureOptInLoggerStarted(): void {
    if (!audioLogger.getState().active) {
      void audioLogger.start(this.telemetry.sampleRate);
    }
    if (this !== dspHost && !this.loggerActive) {
      void this.setLoggerActive(true);
    }
  }

  private maybeStopOptInLogger(): void {
    if (
      this.retrospectiveCaptureArmed ||
      this.activeRecording ||
      this.armedTrackIds.size > 0 ||
      this.authPlaying
    ) {
      return;
    }
    if (audioLogger.getState().active) {
      audioLogger.stop();
    }
    if (this !== dspHost && this.loggerActive) {
      void this.setLoggerActive(false);
    }
  }

  public setRetrospectiveCaptureArmed(armed: boolean): void {
    const next = Boolean(armed);
    this.retrospectiveCaptureArmed = next;
    if (next) {
      this.ensureOptInLoggerStarted();
    } else {
      this.maybeStopOptInLogger();
    }
  }

  public isRetrospectiveCaptureArmed(): boolean {
    return this.retrospectiveCaptureArmed;
  }

  public setCaptureActive(active: boolean): void {
    this.activeRecording = Boolean(active);
    this.post({ type: this.activeRecording ? 'capture.start' : 'capture.stop' });
    this.post({ type: 'transport.recording', recording: this.activeRecording });
    if (this.activeRecording) {
      this.ensureOptInLoggerStarted();
      this.cancelIdleSuspend();
      void this.resumeAudio();
      if (this.workletNode) {
        void this.ensureMicInputConnected();
      }
      if (this.isSabCaptureActive()) this.scheduleUiFlush();
    } else {
      if (this.transport.mode === 'sab') this.drainCaptureRing();
      this.maybeStopOptInLogger();
      if (!this.loggerActive && this.armedTrackIds.size === 0) {
        this.disconnectMicInput();
      }
      if (this.telemetryListeners.size === 0 && this.timeListeners.size === 0 && !this.isSabCaptureActive()) {
        this.cancelUiFlush();
      }
      if (!this.authPlaying) this.scheduleIdleSuspend();
    }
  }

  private handleWorkletMessage(msg: any): void {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'error') {
      console.error('[DspHost] AudioWorklet error:', msg.message);
      return;
    }
    if (msg.type === 'ready') {
      if (typeof msg.sampleRate === 'number' && msg.sampleRate > 0) {
        this.telemetry.sampleRate = msg.sampleRate;
      }
      if (
        typeof msg.goniometerOffset === 'number' &&
        Number.isFinite(msg.goniometerOffset) &&
        msg.goniometerOffset >= 0
      ) {
        this.goniometerOffset = Math.floor(msg.goniometerOffset);
      } else {
        this.goniometerOffset = GONIO_CORR_OFFSET;
      }
      if (
        typeof msg.scopeOffset === 'number' &&
        Number.isFinite(msg.scopeOffset) &&
        msg.scopeOffset >= 0
      ) {
        this.scopeOffset = Math.floor(msg.scopeOffset);
      } else {
        this.scopeOffset = SCOPE_OFFSET;
      }
      this.telemetry.scopeOffset = this.scopeOffset;
      if (typeof msg.pdcSamples === 'number') {
        this.telemetry.pdcSamples = msg.pdcSamples;
        this.telemetry.pdcMs = (msg.pdcSamples / Math.max(8000, this.telemetry.sampleRate)) * 1000;
      }
      this.workletReadyResolve?.();
      this.workletReadyResolve = null;
      return;
    }

    if (msg.type === 'telemetry' && msg.buffer instanceof ArrayBuffer) {
      const ackSeq = typeof msg.ackTransportSeq === 'number' ? msg.ackTransportSeq : undefined;
      const cpuLoad = typeof msg.cpuLoad === 'number' && Number.isFinite(msg.cpuLoad) ? msg.cpuLoad : undefined;
      this.ingestTelemetryBuffer(msg.buffer, ackSeq, cpuLoad);
      this.transport.recycleTelemetryBuffer(msg.buffer);
      return;
    }

    if (msg.type === 'telemetry.sab') {
      const snap = this.transport.pollSharedTelemetry();
      if (snap) {
        this.ingestTelemetryView(snap.view, snap.ackTransportSeq, snap.cpuLoad);
      }
      const erb = this.transport.pollSharedErb();
      if (erb) {
        this.ingestErbTelemetry(erb.count, erb.stride, erb.bands, erb.data);
      }
      this.drainCaptureRing();
      return;
    }

    if (msg.type === 'erb.sab') {
      const erb = this.transport.pollSharedErb();
      if (erb) {
        this.ingestErbTelemetry(erb.count, erb.stride, erb.bands, erb.data);
      }
      return;
    }

    if (msg.type === 'erb.telemetry' && msg.data instanceof Float32Array) {
      this.ingestErbTelemetry(
        Number(msg.count || 0),
        Number(msg.stride || ERB_TRACK_STRIDE),
        Number(msg.bands || ERB_BANDS),
        msg.data,
      );
      return;
    }

    if (msg.type === 'blobs.analyzed' && typeof msg.reqId === 'string') {
      const resolver = this.pendingBlobsAnalyzeResolvers.get(msg.reqId);
      if (resolver) {
        this.pendingBlobsAnalyzeResolvers.delete(msg.reqId);
        resolver(Array.isArray(msg.blobs) ? (msg.blobs as PitchBlob[]) : []);
      }
      return;
    }

    if (
      (msg.type === 'blobs.setList.done' || msg.type === 'blobs.resynth.done') &&
      typeof msg.reqId === 'string'
    ) {
      const resolver = this.pendingBlobsDoneResolvers.get(msg.reqId);
      if (resolver) {
        this.pendingBlobsDoneResolvers.delete(msg.reqId);
        resolver(Boolean(msg.ok));
      }
      return;
    }

    if (msg.type === 'align.phase.done' && typeof msg.reqId === 'string') {
      const resolver = this.pendingAlignPhaseResolvers.get(msg.reqId);
      if (resolver) {
        this.pendingAlignPhaseResolvers.delete(msg.reqId);
        resolver({
          delaySamples: Number(msg.delaySamples) || 0,
          correlation: Number(msg.correlation) || 0,
          invertPolarity: Boolean(msg.invertPolarity),
        });
      }
      return;
    }

    if (msg.type === 'align.dtw.done' && typeof msg.reqId === 'string') {
      const resolver = this.pendingAlignDtwResolvers.get(msg.reqId);
      if (resolver) {
        this.pendingAlignDtwResolvers.delete(msg.reqId);
        resolver(Array.isArray(msg.pins) ? msg.pins : []);
      }
      return;
    }

    if (msg.type === 'capture.chunk' && msg.left instanceof Float32Array && msg.right instanceof Float32Array) {
      this.dispatchCapturedChunk(msg.left, msg.right);
      const leftBuf = msg.left.buffer;
      const rightBuf = msg.right.buffer;
      if (
        leftBuf instanceof ArrayBuffer &&
        rightBuf instanceof ArrayBuffer &&
        leftBuf.byteLength > 0 &&
        rightBuf.byteLength > 0 &&
        leftBuf !== rightBuf
      ) {
        if (!this.transport.recycleCaptureBuffers(leftBuf, rightBuf) && this.workletNode?.port) {
          try {
            this.workletNode.port.postMessage(
              { type: 'capture.recycle', left: leftBuf, right: rightBuf },
              [leftBuf, rightBuf],
            );
          } catch (err) {
            console.warn('[dsp-host] capture buffer recycle failed:', err);
          }
        }
      }
      return;
    }

    if (msg.type === 'lufs.matched') {
      const res = {
        targetLufs: Number(msg.targetLufs ?? -14),
        gainDb: Number(msg.gainDb ?? 0),
      };
      const resolvers = this.pendingLufsResolvers.splice(0);
      for (const r of resolvers) r(res);
      return;
    }

    if (msg.type === 'eq.curve' && typeof msg.reqId === 'string') {
      const resolver = this.pendingEqCurveResolvers.get(msg.reqId);
      if (resolver) {
        this.pendingEqCurveResolvers.delete(msg.reqId);
        resolver({
          freqs: msg.freqs instanceof Float32Array ? msg.freqs : new Float32Array(msg.freqs ?? []),
          db: msg.db instanceof Float32Array ? msg.db : new Float32Array(msg.db ?? []),
        });
      }
      return;
    }

    if (msg.type === 'hrir.loaded' && typeof msg.reqId === 'string') {
      const resolver = this.pendingHrirResolvers.get(msg.reqId);
      if (resolver) {
        this.pendingHrirResolvers.delete(msg.reqId);
        resolver({
          ok: Boolean(msg.ok),
          byteLength: typeof msg.byteLength === 'number' ? msg.byteLength : 0,
          loadedSlots: typeof msg.loadedSlots === 'number' ? msg.loadedSlots : 0,
        });
      }
      return;
    }

    if (msg.type === 'weights.loaded' && typeof msg.reqId === 'string') {
      const resolver = this.pendingWeightsResolvers.get(msg.reqId);
      if (resolver) {
        this.pendingWeightsResolvers.delete(msg.reqId);
        resolver({
          ok: Boolean(msg.ok),
          pluginId: typeof msg.pluginId === 'string' ? msg.pluginId : '',
          byteLength: typeof msg.byteLength === 'number' ? msg.byteLength : 0,
          loadedSlots: typeof msg.loadedSlots === 'number' ? msg.loadedSlots : 0,
        });
      }
      return;
    }

    if (msg.type === 'plugin.ready') {
      const key = `${msg.trackId}:${msg.slotId}`;
      const pending = this.pendingPluginResolvers.get(key);
      if (pending) {
        this.pendingPluginResolvers.delete(key);
        pending.resolve({
          pluginId: String(msg.pluginId || 'wclap'),
          name: typeof msg.name === 'string' ? msg.name : undefined,
          vendor: typeof msg.vendor === 'string' ? msg.vendor : undefined,
          latencySamples: typeof msg.latencySamples === 'number' ? msg.latencySamples : 0,
          tailSamples: typeof msg.tailSamples === 'number' ? msg.tailSamples : 0,
          hasSidechain: typeof msg.hasSidechain === 'boolean' ? msg.hasSidechain : undefined,
          hrirLoaded: typeof msg.hrirLoaded === 'boolean' ? msg.hrirLoaded : undefined,
          weightsLoaded: typeof msg.weightsLoaded === 'boolean' ? msg.weightsLoaded : undefined,
          pdcSamples: typeof msg.pdcSamples === 'number' ? msg.pdcSamples : undefined,
          params: Array.isArray(msg.params) ? msg.params : undefined,
          capabilities: msg.capabilities && typeof msg.capabilities === 'object' ? msg.capabilities : undefined,
          notePorts: msg.notePorts && typeof msg.notePorts === 'object' ? msg.notePorts : undefined,
          webviewUri: typeof msg.webviewUri === 'string' && msg.webviewUri.length > 0 ? msg.webviewUri : undefined,
          mode: String(msg.mode || 'clap-c-abi'),
        });
      }
      return;
    }

    if (msg.type === 'wclap.webview.send') {
      const numericTrackId = typeof msg.trackId === 'number' ? msg.trackId >>> 0 : 0;
      const slotId = typeof msg.slotId === 'number' ? msg.slotId >>> 0 : 0;
      const identity = this.slotIdToIdentity.get(slotId);
      const trackId = identity?.trackId ?? this.numToTrackId.get(numericTrackId) ?? String(numericTrackId);
      const deviceId = identity?.deviceId ?? '';
      const rawData = msg.data;
      let data: ArrayBuffer | null = null;
      if (rawData instanceof ArrayBuffer) {
        data = rawData;
      } else if (ArrayBuffer.isView(rawData)) {
        const copy = new Uint8Array(rawData.byteLength);
        copy.set(new Uint8Array(rawData.buffer, rawData.byteOffset, rawData.byteLength));
        data = copy.buffer;
      }
      if (data) {
        const event: WclapWebviewMessage = { trackId, deviceId, numericTrackId, slotId, data };
        for (const listener of this.wclapWebviewListeners) {
          try {
            listener(event);
          } catch (err) {
            console.warn('[dsp-host] wclap webview listener error:', err);
          }
        }
      }
      return;
    }

    if (msg.type === 'wclap.webview.received' && typeof msg.reqId === 'string') {
      const resolver = this.pendingWebviewReceiveResolvers.get(msg.reqId);
      if (resolver) {
        this.pendingWebviewReceiveResolvers.delete(msg.reqId);
        resolver(Boolean(msg.ok));
      }
      return;
    }

    if (msg.type === 'wclap.webview.resource.res' && typeof msg.reqId === 'string') {
      const resolver = this.pendingWebviewResourceResolvers.get(msg.reqId);
      if (resolver) {
        this.pendingWebviewResourceResolvers.delete(msg.reqId);
        const rawData = msg.data;
        let data: ArrayBuffer | null = null;
        if (rawData instanceof ArrayBuffer) {
          data = rawData;
        } else if (ArrayBuffer.isView(rawData)) {
          const copy = new Uint8Array(rawData.byteLength);
          copy.set(new Uint8Array(rawData.buffer, rawData.byteOffset, rawData.byteLength));
          data = copy.buffer;
        }
        resolver({
          ok: Boolean(msg.ok && data),
          path: typeof msg.path === 'string' ? msg.path : '',
          mediaType: typeof msg.mediaType === 'string' ? msg.mediaType : '',
          data,
        });
      }
      return;
    }

    if (msg.type === 'plugin.error') {
      const key = `${msg.trackId}:${msg.slotId}`;
      const pending = this.pendingPluginResolvers.get(key);
      if (pending) {
        this.pendingPluginResolvers.delete(key);
        pending.reject(new Error('Audio plugin could not start'));
      }
      return;
    }

    if (msg.type === 'wclap.state.saved' && typeof msg.reqId === 'string') {
      const resolver = this.pendingStateSaveResolvers.get(msg.reqId);
      if (resolver) {
        this.pendingStateSaveResolvers.delete(msg.reqId);
        const bytes = msg.bytes instanceof Uint8Array ? msg.bytes : null;
        resolver(bytes && bytes.byteLength > 0 ? encodeBase64(bytes) : null);
      }
      return;
    }

    if (msg.type === 'wclap.state.loaded' && typeof msg.reqId === 'string') {
      if (typeof msg.pdcSamples === 'number' && Number.isFinite(msg.pdcSamples)) {
        this.telemetry.pdcSamples = Math.max(0, Math.round(msg.pdcSamples));
        this.telemetry.pdcMs =
          (this.telemetry.pdcSamples / Math.max(8000, this.telemetry.sampleRate)) * 1000;
        this.dirtyTelemetry = true;
        this.scheduleUiFlush();
      }
      const entry = this.pendingStateLoadResolvers.get(msg.reqId);
      if (entry) {
        this.pendingStateLoadResolvers.delete(msg.reqId);
        const fullKey = `${entry.trackId}:${entry.deviceId}`;
        if (typeof msg.latencySamples === 'number' && Number.isFinite(msg.latencySamples)) {
          const lat = Math.max(0, Math.round(msg.latencySamples));
          const prevLat = this.externalSlotLatencySamples.get(fullKey);
          this.externalSlotLatencySamples.set(fullKey, lat);
          if (prevLat !== lat) {
            this.notifySlotLatencyListeners();
          }
        }
        if (typeof msg.tailSamples === 'number' && Number.isFinite(msg.tailSamples)) {
          this.externalSlotTailSamples.set(fullKey, Math.max(0, Math.round(msg.tailSamples)));
        }
        entry.resolve(msg.params && typeof msg.params === 'object' ? msg.params : null);
      }
      return;
    }

    if (msg.type === 'plugin.telemetry' && msg.meters && typeof msg.meters === 'object') {
      for (const listener of this.pluginTelemetryListeners) {
        try {
          listener(msg.meters);
        } catch (err) {
          console.warn('[dsp-host] plugin telemetry listener error:', err);
        }
      }
      return;
    }

    if (msg.type === 'perf.res' && typeof msg.reqId === 'string') {
      const resolver = this.pendingPerfResolvers.get(msg.reqId);
      if (resolver) {
        this.pendingPerfResolvers.delete(msg.reqId);
        resolver(msg.stats ?? {});
      }
    }
  }

  private dispatchCapturedChunk(left: Float32Array, right: Float32Array): void {
    if (audioLogger.getState().active) {
      audioLogger.pushInterleavedOrStereo(left, right);
    }
    for (const listener of this.captureListeners) {
      try {
        listener(left, right);
      } catch (err) {
        console.warn('[dsp-host] capture listener error:', err);
      }
    }
  }

  private drainCaptureRing(): void {
    this.transport.drainSharedCapture((left, right) => {
      this.dispatchCapturedChunk(left, right);
    });
  }

  public ingestTelemetryBuffer(buffer: ArrayBuffer, ackSeq?: number, cpuLoad?: number): void {
    this.ingestTelemetryView(new Float32Array(buffer), ackSeq, cpuLoad);
  }

  public ingestTelemetryView(view: Float32Array, ackSeq?: number, cpuLoad?: number): void {
    if (view.length < 152) return;

    const now = nowMs();
    if (typeof ackSeq === 'number' && Number.isFinite(ackSeq) && ackSeq > this.ackTransportSeq) {
      this.ackTransportSeq = ackSeq;
    }
    const isAcked = this.ackTransportSeq >= this.transportSeq;

    const rawPlayhead = Number.isFinite(view[0]) ? view[0] : 0;
    const rawPlaying = view[1] >= 0.5;
    const pdcSamples = Math.max(0, Math.round(view[3] || 0));
    const sr = view[4] > 0 ? view[4] : this.telemetry.sampleRate;

    if (isAcked) {
      this.authPlayheadSec = rawPlayhead;
      this.authPlaying = rawPlaying;
      this.authAnchorMs = now;
    }

    this.telemetry.playheadSec = this.getPlayhead();
    this.telemetry.playing = this.authPlaying;
    this.telemetry.sampleRate = sr;
    this.telemetry.pdcSamples = pdcSamples;
    this.telemetry.pdcMs = (pdcSamples / Math.max(8000, sr)) * 1000;
    if (cpuLoad !== undefined && Number.isFinite(cpuLoad)) {
      this.telemetry.cpuLoad = Math.max(0, Math.min(2, cpuLoad));
    }
    this.telemetry.leftPeak = view[5] || 0;
    this.telemetry.rightPeak = view[6] || 0;
    this.telemetry.leftRms = view[7] || 0;
    this.telemetry.rightRms = view[8] || 0;
    this.telemetry.gainReductionDb = view[9] || 0;
    this.telemetry.lufsMomentary = Number.isFinite(view[10]) ? view[10] : -70;
    this.telemetry.lufsShortTerm = Number.isFinite(view[11]) ? view[11] : -70;
    this.telemetry.lufsIntegrated = Number.isFinite(view[12]) ? view[12] : -70;
    const corrOff = this.goniometerOffset;
    const lraOff = corrOff + (GONIO_LRA_OFFSET - GONIO_CORR_OFFSET);
    const lraHeader = Number.isFinite(view[13]) ? view[13] : 0;
    const lraGonio = view.length > lraOff && Number.isFinite(view[lraOff]) ? view[lraOff] : 0;
    this.telemetry.lra = Math.abs(lraGonio) > 1e-6 || Math.abs(lraHeader) < 1e-6 ? lraGonio : lraHeader;
    this.telemetry.truePeakLeft = Number.isFinite(view[14]) ? view[14] : -96;
    this.telemetry.truePeakRight = Number.isFinite(view[15]) ? view[15] : -96;
    this.telemetry.truePeakMax = Math.max(this.telemetry.truePeakLeft, this.telemetry.truePeakRight);
    const phaseHeader = Number.isFinite(view[16]) ? Math.max(-1, Math.min(1, view[16])) : 0;
    const corrGonio =
      view.length > corrOff && Number.isFinite(view[corrOff])
        ? Math.max(-1, Math.min(1, view[corrOff]))
        : phaseHeader;
    this.telemetry.phase = phaseHeader;
    this.telemetry.correlation =
      view.length > corrOff && (Math.abs(view[corrOff]) > 1e-6 || Math.abs(phaseHeader) < 1e-6)
        ? corrGonio
        : phaseHeader;
    this.telemetry.timestamp = now;

    // 128-bin log FFT spectrum at [24..152]
    for (let i = 0; i < SPECTRUM_BINS; i++) {
      this.telemetry.fftBins[i] = Number.isFinite(view[24 + i]) ? view[24 + i] : -96;
    }

    // Per-track meters at [152..664] (up to 64 tracks x 8 floats)
    const trackCount = Math.min(64, Math.max(0, Math.floor(view[20] || 0)));
    for (let t = 0; t < trackCount; t++) {
      const base = 152 + t * 8;
      if (base + 7 >= view.length) break;
      const numId = Math.round(view[base]);
      const trackId = this.numToTrackId.get(numId);
      if (!trackId) continue;
      const peakL = view[base + 1] || 0;
      const peakR = view[base + 2] || 0;
      const rmsL = view[base + 3] || 0;
      const rmsR = view[base + 4] || 0;
      const grDb = view[base + 5] || 0;
      this.telemetry.trackMeters[trackId] = {
        left: peakL,
        right: peakR,
        peakDb: linearToDb(Math.max(peakL, peakR)),
        rmsDb: linearToDb(Math.max(rmsL, rmsR)),
        grDb,
      };
    }

    // 32 interleaved (L, R) waveform oscilloscope & goniometer XY pairs at [scopeOffset..scopeOffset+64]
    const scopeBase = this.scopeOffset;
    const scopeLen = TELEMETRY_SCOPE_PAIRS * 2;
    if (view.length >= scopeBase + scopeLen) {
      if (!this.telemetry.xyPairs || this.telemetry.xyPairs.length !== scopeLen) {
        this.telemetry.xyPairs = new Float32Array(scopeLen);
      }
      if (!this.telemetry.scopeLeft || this.telemetry.scopeLeft.length !== TELEMETRY_SCOPE_PAIRS) {
        this.telemetry.scopeLeft = new Float32Array(TELEMETRY_SCOPE_PAIRS);
      }
      if (!this.telemetry.scopeRight || this.telemetry.scopeRight.length !== TELEMETRY_SCOPE_PAIRS) {
        this.telemetry.scopeRight = new Float32Array(TELEMETRY_SCOPE_PAIRS);
      }
      this.telemetry.scopeOffset = scopeBase;
      this.telemetry.xyPairs.set(view.subarray(scopeBase, scopeBase + scopeLen));
      for (let i = 0; i < TELEMETRY_SCOPE_PAIRS; i++) {
        this.telemetry.scopeLeft[i] = view[scopeBase + i * 2];
        this.telemetry.scopeRight[i] = view[scopeBase + i * 2 + 1];
      }
    }

    this.dirtyTelemetry = true;
    this.dirtyTime = true;
    this.scheduleUiFlush();
  }

  private isSabCaptureActive(): boolean {
    return (
      this.transport.mode === 'sab' &&
      (this.activeRecording ||
        this.armedTrackIds.size > 0 ||
        (this.loggerActive && this.micSourceNode !== null) ||
        this.transport.hasPendingCapture())
    );
  }

  private cancelIdleSuspend(): void {
    if (this.idleSuspendTimer !== null) {
      clearTimeout(this.idleSuspendTimer);
      this.idleSuspendTimer = null;
    }
  }

  private wakeForLiveTrigger(idleDelayMs = 4000): void {
    this.cancelIdleSuspend();
    void this.resumeAudio();
    if (
      !this.authPlaying &&
      !this.activeRecording &&
      this.armedTrackIds.size === 0 &&
      !this.loggerActive
    ) {
      this.scheduleIdleSuspend(idleDelayMs);
    }
  }

  private scheduleIdleSuspend(delayMs = 2000): void {
    this.cancelIdleSuspend();
    if (!this.audioCtx || typeof setTimeout !== 'function') return;
    if (
      this.authPlaying ||
      this.activeRecording ||
      this.armedTrackIds.size > 0 ||
      this.loggerActive
    ) {
      return;
    }
    this.idleSuspendTimer = setTimeout(() => {
      this.idleSuspendTimer = null;
      if (
        !this.authPlaying &&
        !this.activeRecording &&
        this.armedTrackIds.size === 0 &&
        !this.loggerActive
      ) {
        void this.suspendAudio();
      }
    }, delayMs);
  }

  private cancelUiFlush(): void {
    if (this.rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  private flushUiNow(): void {
    this.rafId = null;
    if (this.transport.mode === 'sab') {
      const snap = this.transport.pollSharedTelemetry();
      if (snap) {
        this.ingestTelemetryView(snap.view, snap.ackTransportSeq, snap.cpuLoad);
      }
      const erb = this.transport.pollSharedErb();
      if (erb) {
        this.ingestErbTelemetry(erb.count, erb.stride, erb.bands, erb.data);
      }
      this.drainCaptureRing();
    }
    const sec = this.getPlayhead();
    this.telemetry.playheadSec = sec;

    if (this.dirtyTelemetry) {
      this.dirtyTelemetry = false;
      for (const listener of this.telemetryListeners) {
        try {
          listener(this.telemetry);
        } catch (err) {
          console.warn('[dsp-host] telemetry listener error:', err);
        }
      }
    }

    if (this.dirtyTime || this.authPlaying) {
      this.dirtyTime = false;
      for (const listener of this.timeListeners) {
        try {
          listener(sec);
        } catch (err) {
          console.warn('[dsp-host] time listener error:', err);
        }
      }
    }

    // Demand-driven RAF: continue while playing with listeners, or while draining SAB capture/logger ring
    const hasListeners = this.telemetryListeners.size > 0 || this.timeListeners.size > 0;
    const sabCaptureActive = this.isSabCaptureActive();
    if ((hasListeners && (this.authPlaying || this.dirtyTelemetry || this.dirtyTime)) || sabCaptureActive) {
      this.scheduleUiFlush();
    }
  }

  private scheduleUiFlush(): void {
    const sabCaptureActive = this.isSabCaptureActive();
    if (this.telemetryListeners.size === 0 && this.timeListeners.size === 0 && !sabCaptureActive) return;
    if (typeof requestAnimationFrame !== 'function') {
      this.flushUiNow();
      return;
    }
    if (this.rafId !== null) return;
    this.rafId = requestAnimationFrame(() => this.flushUiNow());
  }

  public subscribeTelemetry(listener: (frame: Telemetry) => void): () => void {
    this.telemetryListeners.add(listener);
    if (this.dirtyTelemetry || this.authPlaying) {
      this.scheduleUiFlush();
    }
    return () => {
      this.telemetryListeners.delete(listener);
      if (this.telemetryListeners.size === 0 && this.timeListeners.size === 0 && !this.isSabCaptureActive()) {
        this.cancelUiFlush();
      }
    };
  }

  public subscribeTime(listener: (seconds: number) => void): () => void {
    this.timeListeners.add(listener);
    if (this.dirtyTime || this.authPlaying) {
      this.scheduleUiFlush();
    }
    return () => {
      this.timeListeners.delete(listener);
      if (this.telemetryListeners.size === 0 && this.timeListeners.size === 0 && !this.isSabCaptureActive()) {
        this.cancelUiFlush();
      }
    };
  }

  public ingestErbTelemetry(
    count: number,
    stride = ERB_TRACK_STRIDE,
    bands = ERB_BANDS,
    data: Float32Array,
  ): void {
    const safeBands = Math.max(1, Math.min(ERB_BANDS, Math.round(bands)));
    const safeStride = Math.max(safeBands + 1, Math.round(stride));
    const maxRows = Math.min(Math.max(0, Math.round(count)), Math.floor(data.length / safeStride));
    for (let r = 0; r < maxRows; r++) {
      const base = r * safeStride;
      const numId = Math.round(data[base]);
      const trackId = this.numToTrackId.get(numId);
      if (!trackId) continue;
      let dst = this.trackErbMasking.get(trackId);
      if (!dst || dst.length !== safeBands) {
        dst = new Float32Array(safeBands);
        this.trackErbMasking.set(trackId, dst);
      }
      for (let b = 0; b < safeBands; b++) {
        const v = data[base + 1 + b];
        dst[b] = Number.isFinite(v) ? v : -96;
      }
    }
  }

  public getTrackErbMasking(trackId: string): Float32Array | null {
    return this.trackErbMasking.get(trackId) ?? null;
  }

  public getAllTrackErbMasking(): Record<string, Float32Array> {
    const out: Record<string, Float32Array> = {};
    for (const [id, arr] of this.trackErbMasking.entries()) {
      out[id] = arr;
    }
    return out;
  }

  public getTelemetry(): Telemetry {
    return this.telemetry;
  }

  public getTrackLevelDb(trackId: string): number {
    const meter: TrackTelemetry | undefined = this.telemetry.trackMeters[trackId];
    if (meter) return meter.peakDb;
    if (trackId === 'master') {
      return linearToDb(Math.max(this.telemetry.leftPeak, this.telemetry.rightPeak));
    }
    return -Infinity;
  }

  private post(msg: Record<string, unknown>, transfer?: Transferable[]): boolean {
    this.lastPostedCommand = String(msg.type || '');
    if (this.workletNode && this.ready) {
      try {
        if (transfer && transfer.length > 0) {
          this.workletNode.port.postMessage(msg, transfer);
        } else {
          this.workletNode.port.postMessage(msg);
        }
        return true;
      } catch (err) {
        console.warn('[host] worklet postMessage failed:', err);
        return false;
      }
    }
    if (!this.ready && msg.type !== 'clip.begin' && msg.type !== 'clip.chunk') {
      // Queue ALL non-clip state commands (track.*, device.*, transport.*, automation.*, aux.*, batch, synth.*, drum.*, sampler.*)
      // whenever !this.workletNode || !this.ready so pre-init hydration state is never silently dropped!
      this.pendingOps.push({ msg, transfer });
    }
    return false;
  }

  private flushPendingOps(): void {
    const queued = this.pendingOps.splice(0);
    for (const item of queued) {
      this.post(item.msg, item.transfer);
    }
  }

  private tryResumeAudioNonBlocking(): void {
    this.cancelIdleSuspend();
    if (!this.audioCtx || this.audioCtx.state === 'running') return;
    if (typeof this.audioCtx.resume !== 'function') return;
    void this.audioCtx.resume().catch((err) => {
      console.warn('[dsp-host] pre-gesture AudioContext resume deferred:', err);
    });
  }

  public async resumeAudio(): Promise<void> {
    this.cancelIdleSuspend();
    if (!this.audioCtx) return;
    if (this.audioCtx.state !== 'running') {
      const userActivation =
        typeof navigator !== 'undefined'
          ? (navigator as Navigator & { userActivation?: { hasBeenActive?: boolean } }).userActivation
          : undefined;
      if (userActivation && userActivation.hasBeenActive === false) {
        this.tryResumeAudioNonBlocking();
        return;
      }
      try {
        await this.audioCtx.resume();
      } catch (err) {
        console.warn('[dsp-host] AudioContext resume failed:', err);
      }
    }
  }

  public async suspendAudio(): Promise<void> {
    this.cancelIdleSuspend();
    this.cancelUiFlush();
    if (!this.audioCtx) return;
    if (this.audioCtx.state === 'running') {
      try {
        await this.audioCtx.suspend();
      } catch (err) {
        console.warn('[dsp-host] AudioContext suspend failed:', err);
      }
    }
  }

  /**
   * Authoritative transport command sequenced with monotonic `transportSeq` ack (< 16ms lock).
   */
  public setTransport(action: 'play' | 'pause' | 'stop' | 'seek', sec?: number): void {
    const now = nowMs();
    const seq = ++this.transportSeq;
    if (action === 'play') {
      this.cancelIdleSuspend();
      void this.resumeAudio();
      if (sec !== undefined && Number.isFinite(sec)) {
        this.authPlayheadSec = Math.max(0, sec);
        this.post({
          type: 'batch',
          ops: [
            { type: 'transport.seek', sec: this.authPlayheadSec, seq },
            { type: 'transport.play', seq },
          ],
        });
      } else {
        this.authPlayheadSec = this.getPlayhead();
        this.post({ type: 'transport.play', seq });
      }
      this.authPlaying = true;
      this.authAnchorMs = now;
      this.telemetry.playing = true;
      this.telemetry.playheadSec = this.authPlayheadSec;
      this.dirtyTelemetry = true;
      this.dirtyTime = true;
      this.scheduleUiFlush();
      return;
    }

    if (action === 'pause') {
      if (sec !== undefined && Number.isFinite(sec)) {
        this.authPlayheadSec = Math.max(0, sec);
        this.post({
          type: 'batch',
          ops: [
            { type: 'transport.seek', sec: this.authPlayheadSec, seq },
            { type: 'transport.pause', seq },
          ],
        });
      } else {
        this.authPlayheadSec = this.getPlayhead();
        this.post({ type: 'transport.pause', seq });
      }
      this.authPlaying = false;
      this.authAnchorMs = now;
      this.telemetry.playing = false;
      this.telemetry.playheadSec = this.authPlayheadSec;
      this.dirtyTelemetry = true;
      this.dirtyTime = true;
      this.scheduleUiFlush();
      this.maybeStopOptInLogger();
      this.scheduleIdleSuspend();
      return;
    }

    if (action === 'stop') {
      this.authPlayheadSec = 0;
      this.authPlaying = false;
      this.authAnchorMs = now;
      this.telemetry.playing = false;
      this.telemetry.playheadSec = 0;
      this.telemetry.leftPeak = 0;
      this.telemetry.rightPeak = 0;
      this.telemetry.xyPairs?.fill(0);
      this.telemetry.scopeLeft?.fill(0);
      this.telemetry.scopeRight?.fill(0);
      this.post({ type: 'transport.stop', seq });
      this.dirtyTelemetry = true;
      this.dirtyTime = true;
      this.scheduleUiFlush();
      this.maybeStopOptInLogger();
      this.scheduleIdleSuspend();
      return;
    }

    if (action === 'seek') {
      const target = Math.max(0, Number.isFinite(sec) ? sec! : 0);
      this.authPlayheadSec = target;
      this.authAnchorMs = now;
      this.telemetry.playheadSec = target;
      this.post({ type: 'transport.seek', sec: target, seq });
      this.dirtyTelemetry = true;
      this.dirtyTime = true;
      this.scheduleUiFlush();
    }
  }

  public isPlaying(): boolean {
    return this.authPlaying;
  }

  public getPlayhead(): number {
    if (!this.authPlaying) return this.authPlayheadSec;
    const elapsedSec = Math.max(0, (nowMs() - this.authAnchorMs) / 1000);
    let pos = this.authPlayheadSec + elapsedSec;
    if (this.loopEnabled && this.loopEndSec > this.loopStartSec + 0.05 && pos >= this.loopEndSec) {
      const span = this.loopEndSec - this.loopStartSec;
      pos = this.loopStartSec + ((pos - this.loopStartSec) % span);
    }
    return pos;
  }

  public setBpm(bpm: number): void {
    const safe = Math.max(20, Math.min(360, Number.isFinite(bpm) ? bpm : 120));
    this.bpm = safe;
    this.post({ type: 'transport.bpm', bpm: safe });
  }

  public getBpm(): number {
    return this.bpm;
  }

  public setTimeSignature(num: number, den: number): void {
    this.timeSig = [Math.max(1, Math.round(num)), Math.max(1, Math.round(den))];
    this.post({ type: 'transport.timeSig', num: this.timeSig[0], den: this.timeSig[1] });
  }

  public setLoop(enabled: boolean, startSec = 0, endSec = 30): void {
    this.loopEnabled = enabled;
    this.loopStartSec = Math.max(0, startSec);
    this.loopEndSec = Math.max(this.loopStartSec, endSec);
    this.post({
      type: 'transport.loop',
      enabled: this.loopEnabled,
      startSec: this.loopStartSec,
      endSec: this.loopEndSec,
    });
  }

  /**
   * Streams clip PCM directly to WASM linear memory in bounded 512KB (`CLIP_CHUNK_SAMPLES`)
   * transferable chunks so real-time `process()` never overruns its 2.667ms quantum.
   * ZERO full-song PCM clone is retained on the JS heap!
   */
  public uploadClip(
    clipKey: string,
    url: string,
    buffer: AudioBuffer,
    signature?: string,
  ): UploadedClipMeta {
    const sig = signature ?? `${url}|${buffer.sampleRate}|${buffer.numberOfChannels}|${buffer.length}`;
    const existing = this.uploadedClipMeta.get(clipKey);
    if (existing && existing.signature === sig) {
      return existing;
    }

    // If a background chunked upload for this exact clipKey is already in-flight, flush remaining chunks immediately
    const inFlight = this.pendingChunkUploads.get(clipKey);
    if (inFlight) {
      inFlight.flush();
      const flushedMeta = this.uploadedClipMeta.get(clipKey);
      if (flushedMeta && flushedMeta.signature === sig) {
        return flushedMeta;
      }
    }

    const channels = Math.min(2, Math.max(1, buffer.numberOfChannels));
    const frames = buffer.length;
    const sr = buffer.sampleRate || 48000;

    // In browser AudioWorklet mode, NEVER mark a clip as uploaded unless the worklet actually exists & is ready!
    // Otherwise clips decoded during pre-init hydration would be cached in uploadedClipMeta while WASM gets 0 clips.
    const needsWorklet = this.workletNode !== null || this.isBrowserWorkletEnv();
    if (needsWorklet && (!this.workletNode || !this.ready)) {
      return {
        clipId: existing?.clipId ?? 0,
        clipKey,
        url,
        signature: sig,
        sampleRate: sr,
        channels,
        frames,
        durationSec: sr > 0 ? frames / sr : 0,
      };
    }

    const clipId = existing?.clipId ?? this.nextClipId++;
    const meta: UploadedClipMeta = {
      clipId,
      clipKey,
      url,
      signature: sig,
      sampleRate: sr,
      channels,
      frames,
      durationSec: sr > 0 ? frames / sr : 0,
    };

    if (this.workletNode && this.ready) {
      const begun = this.post({
        type: 'clip.begin',
        clipId,
        channels,
        frames,
        sampleRate: sr,
      });
      if (!begun) {
        return meta;
      }
      for (let ch = 0; ch < channels; ch++) {
        const src = buffer.getChannelData(ch);
        for (let offset = 0; offset < frames; offset += CLIP_CHUNK_SAMPLES) {
          const count = Math.min(CLIP_CHUNK_SAMPLES, frames - offset);
          const chunk = new Float32Array(count);
          chunk.set(src.subarray(offset, offset + count));
          const sent = this.post(
            {
              type: 'clip.chunk',
              clipId,
              channel: ch,
              offset,
              samples: chunk,
            },
            [chunk.buffer],
          );
          if (!sent) {
            return meta;
          }
        }
      }
    }

    this.uploadedClipMeta.set(clipKey, meta);
    return meta;
  }

  /**
   * Low-priority paced chunked clip upload (131,072 samples / 512KB per slice) for background
   * stem preloading without AudioWorklet bursts. Urgent `uploadClip()` calls flush any in-flight stream immediately.
   */
  public uploadClipAsync(
    clipKey: string,
    url: string,
    buffer: AudioBuffer,
    signature?: string,
  ): Promise<UploadedClipMeta> {
    const sig = signature ?? `${url}|${buffer.sampleRate}|${buffer.numberOfChannels}|${buffer.length}`;
    const existing = this.uploadedClipMeta.get(clipKey);
    if (existing && existing.signature === sig) {
      return Promise.resolve(existing);
    }
    const existingInFlight = this.pendingChunkUploads.get(clipKey);
    if (existingInFlight) {
      return existingInFlight.promise;
    }

    const channels = Math.min(2, Math.max(1, buffer.numberOfChannels));
    const frames = buffer.length;
    const sr = buffer.sampleRate || 48000;
    const needsWorklet = this.workletNode !== null || this.isBrowserWorkletEnv();
    if (!this.workletNode || !this.ready) {
      if (needsWorklet) {
        return Promise.resolve({
          clipId: existing?.clipId ?? 0,
          clipKey,
          url,
          signature: sig,
          sampleRate: sr,
          channels,
          frames,
          durationSec: sr > 0 ? frames / sr : 0,
        });
      }
      return Promise.resolve(this.uploadClip(clipKey, url, buffer, sig));
    }

    const clipId = existing?.clipId ?? this.nextClipId++;
    const meta: UploadedClipMeta = {
      clipId,
      clipKey,
      url,
      signature: sig,
      sampleRate: sr,
      channels,
      frames,
      durationSec: sr > 0 ? frames / sr : 0,
    };

    const gen = this.clipGeneration;
    if (!this.post({ type: 'clip.begin', clipId, channels, frames, sampleRate: sr })) {
      return Promise.resolve(meta);
    }

    let curCh = 0;
    let curOffset = 0;
    let completed = false;
    let aborted = false;

    const sendNextChunk = (): boolean => {
      if (aborted || completed || gen !== this.clipGeneration || !this.workletNode || !this.ready) {
        aborted = true;
        return false;
      }
      while (curCh < channels && curOffset >= frames) {
        curCh += 1;
        curOffset = 0;
      }
      if (curCh >= channels) {
        completed = true;
        this.uploadedClipMeta.set(clipKey, meta);
        this.pendingChunkUploads.delete(clipKey);
        return false;
      }
      const src = buffer.getChannelData(curCh);
      const count = Math.min(CLIP_CHUNK_SAMPLES, frames - curOffset);
      const chunk = new Float32Array(count);
      chunk.set(src.subarray(curOffset, curOffset + count));
      const sent = this.post(
        {
          type: 'clip.chunk',
          clipId,
          channel: curCh,
          offset: curOffset,
          samples: chunk,
        },
        [chunk.buffer],
      );
      if (!sent) {
        aborted = true;
        this.pendingChunkUploads.delete(clipKey);
        return false;
      }
      curOffset += count;
      if (curOffset >= frames) {
        curCh += 1;
        curOffset = 0;
      }
      if (curCh >= channels) {
        completed = true;
        this.uploadedClipMeta.set(clipKey, meta);
        this.pendingChunkUploads.delete(clipKey);
        return false;
      }
      return true;
    };

    const flush = () => {
      while (sendNextChunk()) {
        // drain remaining chunks synchronously
      }
    };

    const promise = (async () => {
      while (!completed && !aborted && gen === this.clipGeneration) {
        const more = sendNextChunk();
        if (!more) break;
        await new Promise<void>((resolve) => setTimeout(resolve, this.authPlaying ? 8 : 2));
      }
      this.pendingChunkUploads.delete(clipKey);
      return meta;
    })();

    this.pendingChunkUploads.set(clipKey, { flush, promise });
    return promise;
  }

  public removeClip(clipKey: string): void {
    this.pendingChunkUploads.delete(clipKey);
    const sep = clipKey.indexOf(':');
    if (sep > 0) {
      const trackId = clipKey.slice(0, sep);
      const clipId = clipKey.slice(sep + 1);
      const list = this.trackPlacementClipIds.get(trackId);
      if (list) {
        const next = list.filter((id) => id !== clipId);
        if (next.length > 0) this.trackPlacementClipIds.set(trackId, next);
        else this.trackPlacementClipIds.delete(trackId);
      }
    }
    const meta = this.uploadedClipMeta.get(clipKey);
    if (!meta) return;
    this.post({ type: 'clip.remove', clipId: meta.clipId });
    this.uploadedClipMeta.delete(clipKey);
  }

  public getScopeSamples(): {
    left: Float32Array;
    right: Float32Array;
    interleaved: Float32Array;
    offset: number;
  } {
    const left = this.telemetry.scopeLeft
      ? new Float32Array(this.telemetry.scopeLeft)
      : new Float32Array(TELEMETRY_SCOPE_PAIRS);
    const right = this.telemetry.scopeRight
      ? new Float32Array(this.telemetry.scopeRight)
      : new Float32Array(TELEMETRY_SCOPE_PAIRS);
    const interleaved = this.telemetry.xyPairs
      ? new Float32Array(this.telemetry.xyPairs)
      : new Float32Array(TELEMETRY_SCOPE_PAIRS * 2);
    return { left, right, interleaved, offset: this.scopeOffset };
  }

  public buildTrackPlacementsOps(trackId: string, placements: ClipPlacement[]): Record<string, unknown>[] {
    this.lastTrackPlacements.set(trackId, placements.map((p) => ({ ...p })));
    const numId = this.getNumericTrackId(trackId);
    const ops: Record<string, unknown>[] = [{ type: 'track.placements.clear', trackId: numId }];
    const clipIds: string[] = [];
    const envShifts: number[] = [];
    for (const p of placements) {
      const meta = this.uploadedClipMeta.get(p.clipKey);
      if (!meta) continue;
      const placementIdx = clipIds.length;
      const cid = p.clipId ?? (p.clipKey.includes(':') ? p.clipKey.slice(p.clipKey.indexOf(':') + 1) : p.clipKey);
      clipIds.push(cid);
      envShifts.push(Math.max(0, Number(p.envShiftSec) || 0));
      const effectiveAnchors =
        p.anchors && p.anchors.length > 0 ? p.anchors : (this.clipAnchors.get(p.clipKey) ?? undefined);
      ops.push({
        type: 'track.placement.add',
        trackId: numId,
        clipId: meta.clipId,
        startSec: p.startSec,
        offsetSec: p.offsetSec,
        durationSec: p.durationSec,
        ...(p.fadeInSec !== undefined ? { fadeInSec: p.fadeInSec } : {}),
        ...(p.fadeOutSec !== undefined ? { fadeOutSec: p.fadeOutSec } : {}),
        ...(p.fadeCurve !== undefined ? { fadeCurve: FADE_CURVE_MAP[p.fadeCurve] ?? 3 } : {}),
        ...(p.fadeInShape !== undefined ? { fadeInShape: p.fadeInShape } : {}),
        ...(p.fadeInBend !== undefined ? { fadeInBend: p.fadeInBend } : {}),
        ...(p.fadeOutShape !== undefined ? { fadeOutShape: p.fadeOutShape } : {}),
        ...(p.fadeOutBend !== undefined ? { fadeOutBend: p.fadeOutBend } : {}),
        ...(p.gain !== undefined ? { gain: p.gain } : {}),
        ...(p.gainDb !== undefined ? { gainDb: p.gainDb } : {}),
        ...(p.pan !== undefined ? { pan: p.pan } : {}),
        ...(p.warpMode !== undefined ? { warpMode: encodeWarpMode(p.warpMode) } : {}),
        ...(p.warpMarkers && p.warpMarkers.length > 0 ? { warpMarkers: p.warpMarkers } : {}),
        ...(effectiveAnchors && effectiveAnchors.length > 0
          ? {
              anchors: effectiveAnchors.map((a) => ({
                position: Math.max(0, Math.min(1, Number(a.position) || 0)),
                radius: Math.max(0.004, Math.min(0.5, Number(a.radius) || 0.02)),
                gainDb: Math.max(-24, Math.min(24, Number(a.gainDb) || 0)),
                timeShift: Math.max(-0.25, Math.min(0.25, Number(a.timeShift) || 0)),
                bend: Math.max(-1, Math.min(1, Number(a.bend) || 0)),
                smash: Math.max(0, Math.min(1, Number(a.smash) || 0)),
                smooth: Math.max(0, Math.min(1, Number(a.smooth) || 0)),
                sharpen: Math.max(0, Math.min(1, Number(a.sharpen) || 0)),
              })),
            }
          : {}),
      });
      if (p.warpMode !== undefined || (p.warpMarkers && p.warpMarkers.length > 0)) {
        ops.push({
          type: 'clip.warpMode',
          trackId: numId,
          placementIdx,
          warpMode: p.warpMode !== undefined ? encodeWarpMode(p.warpMode) : 2,
        });
      }
      if (p.gainEnvelope && p.gainEnvelope.length > 0) {
        ops.push({
          type: 'placement.gain.set',
          trackId: numId,
          placementIdx,
          points: p.gainEnvelope.map((pt) => ({
            relSec: Math.max(0, Number(pt.relSec) || 0),
            gainDb: Math.max(-60, Math.min(24, Number(pt.gainDb) || 0)),
            curve: Number(pt.curve) || 0,
          })),
        });
      }
      if (p.devices && p.devices.length > 0) {
        p.devices.forEach((dev, devIdx) => {
          if (!dev.enabled || dev.bypassed || dev.kind === 'wclap') return;
          const kindCode = DEVICE_KIND_MAP[dev.kind as keyof typeof DEVICE_KIND_MAP] ?? 0;
          if (!kindCode) return;
          const slotId = (devIdx + 1) >>> 0;
          ops.push({
            type: 'placement.fx.add',
            trackId: numId,
            placementIdx,
            slotId,
            kind: kindCode,
          });
          const encoded = encodeDeviceParams(dev.kind, dev.params ?? {});
          for (const [pidStr, val] of Object.entries(encoded)) {
            ops.push({
              type: 'placement.fx.param',
              trackId: numId,
              placementIdx,
              slotId,
              paramId: Number(pidStr) >>> 0,
              value: Number.isFinite(val) ? val : 0,
            });
          }
        });
      }
    }
    // Avoid queuing empty clears when placements reference clips waiting for post-init upload
    if (placements.length > 0 && ops.length === 1 && !this.ready) {
      return [];
    }
    this.trackPlacementClipIds.set(trackId, clipIds);
    this.trackPlacementEnvShifts.set(trackId, envShifts);
    return ops;
  }

  private resolvePlacementIndex(trackId: string, clipIdOrIndex: string | number): number {
    if (typeof clipIdOrIndex === 'number' && Number.isFinite(clipIdOrIndex)) {
      return Math.max(0, Math.round(clipIdOrIndex));
    }
    const list = this.trackPlacementClipIds.get(trackId);
    if (!list) return 0;
    const idx = list.indexOf(String(clipIdOrIndex));
    return idx >= 0 ? idx : 0;
  }

  public setClipFades(
    trackId: string,
    clipIdOrIndex: string | number,
    fadeInSec: number,
    fadeOutSec: number,
    fadeCurve: FadeCurve = 'equalPower',
    shapes?: {
      fadeInShape?: number;
      fadeInBend?: number;
      fadeOutShape?: number;
      fadeOutBend?: number;
    },
  ): void {
    const numId = this.getNumericTrackId(trackId);
    const placementIdx = this.resolvePlacementIndex(trackId, clipIdOrIndex);
    this.post({
      type: 'clip.fades',
      trackId: numId,
      placementIdx,
      fadeInSec: Math.max(0, Number.isFinite(fadeInSec) ? fadeInSec : 0),
      fadeOutSec: Math.max(0, Number.isFinite(fadeOutSec) ? fadeOutSec : 0),
      fadeCurve: FADE_CURVE_MAP[fadeCurve] ?? 3,
      ...(shapes?.fadeInShape !== undefined ? { fadeInShape: Math.max(-1, Math.min(1, shapes.fadeInShape)) } : {}),
      ...(shapes?.fadeInBend !== undefined ? { fadeInBend: Math.max(0, Math.min(1, shapes.fadeInBend)) } : {}),
      ...(shapes?.fadeOutShape !== undefined ? { fadeOutShape: Math.max(-1, Math.min(1, shapes.fadeOutShape)) } : {}),
      ...(shapes?.fadeOutBend !== undefined ? { fadeOutBend: Math.max(0, Math.min(1, shapes.fadeOutBend)) } : {}),
    });
  }

  public setClipGainPan(
    trackId: string,
    clipIdOrIndex: string | number,
    gainDb: number,
    pan = 0,
  ): void {
    const numId = this.getNumericTrackId(trackId);
    const placementIdx = this.resolvePlacementIndex(trackId, clipIdOrIndex);
    this.post({
      type: 'clip.gainPan',
      trackId: numId,
      placementIdx,
      gainDb: Math.max(-60, Math.min(24, Number.isFinite(gainDb) ? gainDb : 0)),
      pan: Math.max(-1, Math.min(1, Number.isFinite(pan) ? pan : 0)),
    });
  }

  public setClipWarpMarkers(
    trackId: string,
    clipIdOrIndex: string | number,
    markers: ReadonlyArray<{ timelineSec: number; sourceSec: number }>,
    warpMode?: WarpMode | number,
  ): void {
    const numId = this.getNumericTrackId(trackId);
    const placementIdx = this.resolvePlacementIndex(trackId, clipIdOrIndex);
    const encodedMode = warpMode !== undefined ? encodeWarpMode(warpMode) : undefined;
    this.post({
      type: 'clip.warp',
      trackId: numId,
      placementIdx,
      markers: markers.map((m) => ({
        timelineSec: Math.max(0, Number.isFinite(m.timelineSec) ? m.timelineSec : 0),
        sourceSec: Math.max(0, Number.isFinite(m.sourceSec) ? m.sourceSec : 0),
      })),
      ...(encodedMode !== undefined ? { warpMode: encodedMode } : {}),
    });
  }

  public setClipWarpMode(
    trackId: string,
    clipIdOrIndex: string | number,
    warpMode: WarpMode | number,
  ): void {
    const numId = this.getNumericTrackId(trackId);
    const placementIdx = this.resolvePlacementIndex(trackId, clipIdOrIndex);
    this.post({
      type: 'clip.warpMode',
      trackId: numId,
      placementIdx,
      warpMode: encodeWarpMode(warpMode),
    });
  }

  public setPlacementAnchors(
    trackId: string,
    clipId: string,
    anchors: readonly ClipAnchor[],
  ): void {
    const clipKey = `${trackId}:${clipId}`;
    const sanitized: ClipAnchor[] = anchors.map((a) => ({
      position: Math.max(0, Math.min(1, Number(a.position) || 0)),
      radius: Math.max(0.004, Math.min(0.5, Number(a.radius) || 0.02)),
      gainDb: Math.max(-24, Math.min(24, Number(a.gainDb) || 0)),
      timeShift: Math.max(-0.25, Math.min(0.25, Number(a.timeShift) || 0)),
      bend: Math.max(-1, Math.min(1, Number(a.bend) || 0)),
      smash: Math.max(0, Math.min(1, Number(a.smash) || 0)),
      smooth: Math.max(0, Math.min(1, Number(a.smooth) || 0)),
      sharpen: Math.max(0, Math.min(1, Number(a.sharpen) || 0)),
    }));
    if (sanitized.length === 0) {
      this.clipAnchors.delete(clipKey);
    } else {
      this.clipAnchors.set(clipKey, sanitized);
    }
    const cached = this.lastTrackPlacements.get(trackId);
    if (cached && cached.length > 0) {
      const updated = cached.map((p) =>
        p.clipKey === clipKey || p.clipId === clipId ? { ...p, anchors: sanitized } : p,
      );
      this.setTrackPlacements(trackId, updated);
    }
  }

  public addPlacementAnchor(trackId: string, clipId: string, anchor: ClipAnchor): void {
    const clipKey = `${trackId}:${clipId}`;
    const prev = this.clipAnchors.get(clipKey) ?? [];
    this.setPlacementAnchors(trackId, clipId, [...prev, anchor]);
  }

  public setMetronome(enabled: boolean, gain = 0.7): void {
    this.post({
      type: 'transport.metronome',
      enabled: Boolean(enabled),
      gain: Math.max(0, Math.min(2, Number.isFinite(gain) ? gain : 0.7)),
    });
  }

  public setRecordArm(
    trackId: string,
    armed: boolean,
    monitorMode: TrackMonitorMode | 0 | 1 | 2 = 'auto',
  ): void {
    const numId = this.getNumericTrackId(trackId);
    const monNum =
      typeof monitorMode === 'number'
        ? Math.max(0, Math.min(2, Math.round(monitorMode)))
        : (MONITOR_MODE_MAP[monitorMode] ?? 2);
    if (armed || monNum === 1) {
      this.armedTrackIds.add(trackId);
      this.ensureOptInLoggerStarted();
      this.cancelIdleSuspend();
      void this.resumeAudio();
      if (this.workletNode) {
        void this.ensureMicInputConnected();
      }
    } else {
      this.armedTrackIds.delete(trackId);
      this.maybeStopOptInLogger();
      if (this.armedTrackIds.size === 0 && !this.loggerActive && !this.activeRecording) {
        this.disconnectMicInput();
        if (!this.authPlaying) this.scheduleIdleSuspend();
      }
    }
    this.post({
      type: 'track.recordArm',
      trackId: numId,
      armed: Boolean(armed),
      monitorMode: monNum,
    });
  }

  private static resampleIrChannel(
    src: Float32Array,
    sourceSr: number,
    targetSr: number,
  ): Float32Array {
    if (src.length <= 1 || Math.abs(sourceSr - targetSr) <= 1) return src;
    const ratio = sourceSr / targetSr;
    const outLen = Math.min(MAX_REVERB_IR_FRAMES, Math.max(1, Math.round(src.length / ratio)));
    const out = new Float32Array(outLen);
    const last = src.length - 1;
    for (let i = 0; i < outLen; i++) {
      const pos = i * ratio;
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const s0 = src[Math.max(0, Math.min(last, idx - 1))];
      const s1 = src[Math.max(0, Math.min(last, idx))];
      const s2 = src[Math.max(0, Math.min(last, idx + 1))];
      const s3 = src[Math.max(0, Math.min(last, idx + 2))];
      const a0 = -0.5 * s0 + 1.5 * s1 - 1.5 * s2 + 0.5 * s3;
      const a1 = s0 - 2.5 * s1 + 2.0 * s2 - 0.5 * s3;
      const a2 = -0.5 * s0 + 0.5 * s2;
      const a3 = s1;
      out[i] = ((a0 * frac + a1) * frac + a2) * frac + a3;
    }
    return out;
  }

  public loadReverbIr(
    trackId: string,
    deviceId: string,
    buffer: AudioBuffer | Float32Array[],
    sampleRate?: number,
  ): void {
    const numId = this.getNumericTrackId(trackId);
    const slotId = this.getDeviceSlotId(trackId, deviceId);
    let ch0: Float32Array;
    let ch1: Float32Array | null = null;
    let sourceSr = typeof sampleRate === 'number' && Number.isFinite(sampleRate) && sampleRate > 0
      ? sampleRate
      : undefined;
    if (Array.isArray(buffer)) {
      if (buffer.length === 0) return;
      ch0 = buffer[0];
      ch1 = buffer.length > 1 ? buffer[1] : null;
    } else {
      ch0 = buffer.getChannelData(0);
      ch1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : null;
      if (sourceSr === undefined && Number.isFinite(buffer.sampleRate) && buffer.sampleRate > 0) {
        sourceSr = buffer.sampleRate;
      }
    }
    const targetSr = Math.max(8000, this.telemetry.sampleRate || this.audioCtx?.sampleRate || 48000);
    if (sourceSr !== undefined && Math.abs(sourceSr - targetSr) > 1) {
      ch0 = DspHost.resampleIrChannel(ch0, sourceSr, targetSr);
      if (ch1) ch1 = DspHost.resampleIrChannel(ch1, sourceSr, targetSr);
    }
    const maxFrames = Math.min(ch0.length, MAX_REVERB_IR_FRAMES);
    if (maxFrames <= 0) return;
    const channels = ch1 ? 2 : 1;
    const interleaved = new Float32Array(maxFrames * channels);
    if (channels === 2 && ch1) {
      for (let i = 0; i < maxFrames; i++) {
        interleaved[i * 2] = ch0[i];
        interleaved[i * 2 + 1] = ch1[i];
      }
    } else {
      interleaved.set(ch0.subarray(0, maxFrames));
    }
    this.post(
      {
        type: 'reverb.loadIr',
        trackId: numId,
        slotId,
        channels,
        samples: interleaved,
      },
      [interleaved.buffer],
    );
  }

  public loadReverbIrFromBase64(
    trackId: string,
    deviceId: string,
    irBase64: string,
    channels = 1,
    sourceSampleRate?: number,
  ): void {
    const samples = decodeIrFloat32Base64(irBase64);
    const ch = channels === 2 ? 2 : 1;
    const frames = Math.min(Math.floor(samples.length / ch), MAX_REVERB_IR_FRAMES);
    if (frames <= 0) return;
    const targetSr = Math.max(8000, this.telemetry.sampleRate || this.audioCtx?.sampleRate || 48000);
    if (
      typeof sourceSampleRate === 'number' &&
      Number.isFinite(sourceSampleRate) &&
      sourceSampleRate > 0 &&
      Math.abs(sourceSampleRate - targetSr) > 1
    ) {
      const ch0 = new Float32Array(frames);
      const ch1 = ch === 2 ? new Float32Array(frames) : null;
      if (ch === 2 && ch1) {
        for (let i = 0; i < frames; i++) {
          ch0[i] = samples[i * 2];
          ch1[i] = samples[i * 2 + 1];
        }
      } else {
        ch0.set(samples.subarray(0, frames));
      }
      this.loadReverbIr(trackId, deviceId, ch1 ? [ch0, ch1] : [ch0], sourceSampleRate);
      return;
    }
    const trimmed = samples.length === frames * ch ? samples : samples.slice(0, frames * ch);
    const numId = this.getNumericTrackId(trackId);
    const slotId = this.getDeviceSlotId(trackId, deviceId);
    this.post(
      {
        type: 'reverb.loadIr',
        trackId: numId,
        slotId,
        channels: ch,
        samples: trimmed,
      },
      [trimmed.buffer],
    );
  }

  public clearReverbIr(trackId: string, deviceId: string): void {
    const numId = this.getNumericTrackId(trackId);
    const slotId = this.getDeviceSlotId(trackId, deviceId);
    this.loadedReverbIrSig.delete(`${trackId}:${deviceId}`);
    this.post({
      type: 'reverb.clearIr',
      trackId: numId,
      slotId,
    });
  }

  public editReverbIr(
    trackId: string,
    deviceId: string,
    opts: {
      trimStart?: number;
      trimEnd?: number;
      fadeInMs?: number;
      fadeOutMs?: number;
      reverse?: boolean;
      hpfHz?: number;
      lpfHz?: number;
    },
  ): void {
    const numId = this.getNumericTrackId(trackId);
    const slotId = this.getDeviceSlotId(trackId, deviceId);
    this.post({
      type: 'reverb.editIr',
      trackId: numId,
      slotId,
      trimStart: Math.max(0, Math.min(1, Number(opts.trimStart) || 0)),
      trimEnd: Math.max(0, Math.min(1, opts.trimEnd !== undefined ? Number(opts.trimEnd) : 1)),
      fadeInMs: Math.max(0, Number(opts.fadeInMs) || 0),
      fadeOutMs: Math.max(0, Number(opts.fadeOutMs) || 0),
      reverse: Boolean(opts.reverse),
      hpfHz: Math.max(0, Number(opts.hpfHz) || 0),
      lpfHz: Math.max(0, Number(opts.lpfHz) || 0),
    });
  }

  public syncAuxReturns(auxReturns: AuxReturns): void {
    const syncOne = (auxTrackId: string, ch: AuxReturns['a']) => {
      const gainLinear = Math.pow(10, Math.max(-60, Math.min(12, ch.gainDb)) / 20);
      this.setTrackMixer(auxTrackId, {
        volume: gainLinear,
        pan: Math.max(-1, Math.min(1, ch.pan)),
        mute: Boolean(ch.mute),
        solo: Boolean(ch.solo),
      });
      this.syncTrackDevices(auxTrackId, ch.devices ?? []);
    };
    syncOne('__aux_a__', auxReturns.a);
    syncOne('__aux_b__', auxReturns.b);
    this.setAuxTracks('__aux_a__', '__aux_b__');
  }

  public setTrackPlacements(trackId: string, placements: ClipPlacement[]): void {
    const ops = this.buildTrackPlacementsOps(trackId, placements);
    if (ops.length === 0) return;
    this.post({ type: 'batch', ops });
  }

  public buildTrackMixerOp(trackId: string, mixer: TrackMixerPayload): Record<string, unknown> {
    const numId = this.getNumericTrackId(trackId);
    const hasSidechain = 'sidechainSource' in mixer;
    const sidechainNum =
      mixer.sidechainSource && mixer.sidechainSource !== 'none'
        ? this.getNumericTrackId(mixer.sidechainSource)
        : -1;
    const outBusNum = mixer.outBus && mixer.outBus !== 'master' ? this.getNumericTrackId(mixer.outBus) : 0;

    if (
      mixer.trimDb !== undefined ||
      mixer.hpfHz !== undefined ||
      mixer.width !== undefined ||
      mixer.polarity !== undefined ||
      mixer.mono !== undefined ||
      mixer.sendA !== undefined ||
      mixer.sendB !== undefined
    ) {
      const prev = this.trackUserStripFx.get(trackId) ?? {};
      this.trackUserStripFx.set(trackId, {
        ...prev,
        ...(mixer.trimDb !== undefined ? { trimDb: mixer.trimDb } : {}),
        ...(mixer.hpfHz !== undefined ? { hpfHz: mixer.hpfHz } : {}),
        ...(mixer.width !== undefined ? { width: mixer.width } : {}),
        ...(mixer.polarity !== undefined ? { polarity: mixer.polarity } : {}),
        ...(mixer.mono !== undefined ? { mono: mixer.mono } : {}),
        ...(mixer.sendA !== undefined ? { sendA: mixer.sendA } : {}),
        ...(mixer.sendB !== undefined ? { sendB: mixer.sendB } : {}),
      });
    }

    const bypass = this.abCompareActive;
    return {
      type: 'track.mixer',
      trackId: numId,
      ...(mixer.volume !== undefined ? { volume: mixer.volume } : {}),
      ...(mixer.pan !== undefined ? { pan: mixer.pan } : {}),
      ...(mixer.trimDb !== undefined ? { trimDb: bypass ? 0 : mixer.trimDb } : {}),
      ...(mixer.hpfHz !== undefined ? { hpfHz: bypass ? 0 : mixer.hpfHz } : {}),
      ...(mixer.width !== undefined ? { width: bypass ? 1.0 : mixer.width } : {}),
      ...(mixer.polarity !== undefined ? { polarity: bypass ? false : mixer.polarity } : {}),
      ...(mixer.mono !== undefined ? { mono: bypass ? false : mixer.mono } : {}),
      ...(mixer.mute !== undefined ? { mute: mixer.mute } : {}),
      ...(mixer.solo !== undefined ? { solo: mixer.solo } : {}),
      ...(mixer.dim !== undefined ? { dim: mixer.dim } : {}),
      ...(mixer.sendA !== undefined ? { sendA: bypass ? 0 : mixer.sendA } : {}),
      ...(mixer.sendB !== undefined ? { sendB: bypass ? 0 : mixer.sendB } : {}),
      ...(mixer.outBus !== undefined ? { outBus: outBusNum } : {}),
      ...(hasSidechain ? { sidechainSource: sidechainNum } : {}),
    };
  }

  public setTrackMixer(trackId: string, mixer: TrackMixerPayload): void {
    this.post(this.buildTrackMixerOp(trackId, mixer));
  }

  /**
   * Emits all track mixer updates (+ optional placement updates and seek) in ONE atomic `batch`
   * applied inside a single 128-frame AudioWorklet quantum (<= 2.67ms @ 48kHz).
   */
  public batchTrackMixers(
    updates: Array<{ trackId: string; mixer: TrackMixerPayload }>,
    options?: {
      placements?: Array<{ trackId: string; placements: ClipPlacement[] }>;
      seekSec?: number;
    },
  ): void {
    const hasPlacements = Boolean(options?.placements && options.placements.length > 0);
    const hasSeek = options?.seekSec !== undefined && Number.isFinite(options.seekSec);
    if (updates.length === 1 && !hasPlacements && !hasSeek) {
      this.setTrackMixer(updates[0].trackId, updates[0].mixer);
      return;
    }
    const ops: Record<string, unknown>[] = [];
    for (const u of updates) {
      ops.push(this.buildTrackMixerOp(u.trackId, u.mixer));
    }
    if (options?.placements) {
      for (const pl of options.placements) {
        ops.push(...this.buildTrackPlacementsOps(pl.trackId, pl.placements));
      }
    }
    if (options?.seekSec !== undefined && Number.isFinite(options.seekSec)) {
      const target = Math.max(0, options.seekSec);
      const seq = ++this.transportSeq;
      this.authPlayheadSec = target;
      this.authAnchorMs = nowMs();
      this.telemetry.playheadSec = target;
      ops.push({ type: 'transport.seek', sec: target, seq });
      this.dirtyTelemetry = true;
      this.dirtyTime = true;
      this.scheduleUiFlush();
    }
    if (ops.length === 0) return;
    this.post({ type: 'batch', ops });
  }

  public setAuxTracks(auxATrackId: string | null, auxBTrackId: string | null): void {
    this.auxATrackId = auxATrackId;
    this.auxBTrackId = auxBTrackId;
    this.post({
      type: 'aux.assign',
      auxA: auxATrackId ? this.getNumericTrackId(auxATrackId) : -1,
      auxB: auxBTrackId ? this.getNumericTrackId(auxBTrackId) : -1,
    });
  }

  public getAuxTracks(): { auxA: string | null; auxB: string | null } {
    return { auxA: this.auxATrackId, auxB: this.auxBTrackId };
  }

  public setTrackBus(trackId: string, bus: Bus): void {
    this.setTrackMixer(trackId, {
      trimDb: bus.trimDb,
      hpfHz: bus.hpfHz,
      width: bus.width,
      polarity: bus.polarity,
      mono: bus.mono,
      sendA: bus.sendA,
      sendB: bus.sendB,
      outBus: bus.outBus,
      sidechainSource: bus.sidechainSource,
      dim: bus.dim,
    });
    if (bus.soloSafe !== undefined) {
      this.setTrackSoloSafe(trackId, Boolean(bus.soloSafe));
    }
    if (bus.vcaIndex !== undefined) {
      this.setTrackVca(trackId, bus.vcaIndex);
    }
    if (Array.isArray(bus.sends)) {
      for (const send of bus.sends) {
        const authoritativeGain =
          send.auxIdx === 0 ? bus.sendA : send.auxIdx === 1 ? bus.sendB : send.gain;
        this.setTrackSend(trackId, { ...send, gain: authoritativeGain });
      }
    }
  }

  /**
   * Computes the canonical device order on Master (Track 0) strictly from `master.devices`
   * (single source of truth — zero phantom `__master_eq__` / `__master_limiter__` duplicates).
   */
  public getMasterSlotOrder(): string[] {
    const ordered: string[] = [];
    const seen = new Set<string>();
    const pushIfAdded = (devId: string) => {
      const fullKey = `master:${devId}`;
      if (!seen.has(devId) && this.addedDeviceSlots.has(fullKey)) {
        seen.add(devId);
        ordered.push(devId);
      }
    };

    // 1. Dedicated Master modulation routes (pre-FX)
    for (const [routeId, meta] of this.activeModRouteSlots.entries()) {
      if (meta.trackId === 'master') {
        pushIfAdded(`__mod_route_${routeId}__`);
      }
    }
    // 2. Master user devices & `.wclap` plugins in exact rack order
    for (const devId of this.masterUserDeviceIds) {
      pushIfAdded(devId);
    }
    // Include any external `.wclap` attached directly before syncTrackDevices ran
    for (const fullKey of this.addedDeviceSlots.keys()) {
      if (fullKey.startsWith('master:') && !DspHost.isReservedDeviceKey(fullKey)) {
        pushIfAdded(fullKey.slice('master:'.length));
      }
    }
    // 3. Master Spatializer (if enabled, placed before any terminal limiter in master.devices)
    const spatialKey = 'master:__spatial__';
    if (this.addedDeviceSlots.has(spatialKey) && !seen.has('__spatial__')) {
      let insertIdx = ordered.length;
      for (let i = ordered.length - 1; i >= 0; i--) {
        if (this.addedDeviceSlots.get(`master:${ordered[i]}`) === 'limiter') {
          insertIdx = i;
          break;
        }
      }
      ordered.splice(insertIdx, 0, '__spatial__');
      seen.add('__spatial__');
    }
    return ordered;
  }

  private buildMasterOrderOps(): Record<string, unknown>[] {
    const order = this.getMasterSlotOrder();
    if (order.length <= 1) return [];
    const ops: Record<string, unknown>[] = [];
    for (let idx = 0; idx < order.length; idx++) {
      const slotId = this.deviceSlotIds.get(`master:${order[idx]}`);
      if (slotId !== undefined) {
        ops.push({ type: 'device.move', trackId: 0, slotId, toIndex: idx });
      }
    }
    return ops;
  }

  private estimateTrackDurationSec(trackId: string): number {
    let maxEnd = 0;
    const checkPlacements = (list: ClipPlacement[] | undefined) => {
      if (!list) return;
      for (const p of list) {
        const end = (Number(p.startSec) || 0) + (Number(p.durationSec) || 0);
        if (Number.isFinite(end) && end > maxEnd) maxEnd = end;
      }
    };
    if (trackId === 'master') {
      for (const list of this.lastTrackPlacements.values()) {
        checkPlacements(list);
      }
      if (maxEnd <= 0) {
        for (const meta of this.uploadedClipMeta.values()) {
          if (Number.isFinite(meta.durationSec) && meta.durationSec > maxEnd) {
            maxEnd = meta.durationSec;
          }
        }
      }
    } else {
      checkPlacements(this.lastTrackPlacements.get(trackId));
      if (maxEnd <= 0) {
        const prefix = `${trackId}:`;
        for (const [k, meta] of this.uploadedClipMeta.entries()) {
          if (k.startsWith(prefix) && Number.isFinite(meta.durationSec) && meta.durationSec > maxEnd) {
            maxEnd = meta.durationSec;
          }
        }
      }
    }
    return maxEnd > 0 ? Math.max(0.1, Math.min(3600, maxEnd)) : 0;
  }

  /**
   * Unconditionally synchronizes a track's device rack (including clearing all slots when `devices === []`).
   */
  public syncTrackDevices(trackId: string, devices: Device[]): void {
    const numId = this.getNumericTrackId(trackId);
    const prefix = `${trackId}:`;
    const activeKeys = new Set(devices.map((d) => `${prefix}${d.id}`));
    const ops: Record<string, unknown>[] = [];
    let latencyChanged = false;
    if (trackId === 'master') {
      this.masterUserDeviceIds = devices.map((d) => d.id);
    }

    // Remove stale user/FX device slots unconditionally while preserving host-managed slots
    // (__master_eq__, __master_limiter__, __spatial_*, __inst_synth_*, __inst_drums__, __inst_sampler__)
    for (const [key, slotId] of [...this.deviceSlotIds.entries()]) {
      if (key.startsWith(prefix) && !DspHost.isReservedDeviceKey(key) && !activeKeys.has(key)) {
        ops.push({ type: 'device.remove', trackId: numId, slotId });
        this.deviceSlotIds.delete(key);
        this.addedDeviceSlots.delete(key);
        this.slotUserBypassed.delete(key);
        this.loadedReverbIrSig.delete(key);
        this.instrumentWclapKeys.delete(key);
        this.devicePluginIds.delete(key);
        this.readyExternalSlots.delete(key);
        if (this.externalSlotLatencySamples.delete(key)) {
          latencyChanged = true;
        }
        this.externalSlotTailSamples.delete(key);
      }
    }

    const hasUserOrbit = devices.some((d) => isOrbitPluginDevice(d) && d.enabled && !d.bypassed);
    if (hasUserOrbit) {
      this.orbitWclapTracks.add(trackId);
    } else {
      this.orbitWclapTracks.delete(trackId);
    }

    let instPrefixCount = 0;
    for (const key of this.addedDeviceSlots.keys()) {
      if (key.startsWith(prefix) && DspHost.isInstrumentKey(key)) {
        instPrefixCount += 1;
      }
    }

    const nextOrderSig = devices.map((d) => d.id).join(',');
    const orderChanged = this.lastTrackDeviceOrder.get(trackId) !== nextOrderSig;

    devices.forEach((dev, index) => {
      const key = `${prefix}${dev.id}`;
      const slotId = this.getDeviceSlotId(trackId, dev.id);
      const workletKind = mapDeviceKindForWorklet(dev.kind);
      const isInstrument =
        dev.kind === 'drums' ||
        dev.kind === 'sampler' ||
        isSynthPluginDevice(dev) ||
        (dev.kind === 'wclap' && isInstrumentPlugin(dev.pluginId));
      const prevPluginId = this.devicePluginIds.get(key);
      const prevKind = this.addedDeviceSlots.get(key);
      const pluginSwapped =
        dev.kind === 'wclap' &&
        Boolean(dev.pluginId) &&
        Boolean(prevPluginId) &&
        prevPluginId !== dev.pluginId;
      const kindChanged = Boolean(prevKind) && prevKind !== workletKind;

      if (pluginSwapped || kindChanged) {
        ops.push({ type: 'device.remove', trackId: numId, slotId });
        this.addedDeviceSlots.delete(key);
        this.slotUserBypassed.delete(key);
        this.loadedReverbIrSig.delete(key);
        this.instrumentWclapKeys.delete(key);
        this.devicePluginIds.delete(key);
        this.readyExternalSlots.delete(key);
        this.mountedBuiltinSlots.delete(key);
        if (this.externalSlotLatencySamples.delete(key)) {
          latencyChanged = true;
        }
        this.externalSlotTailSamples.delete(key);
      }

      if (dev.kind === 'wclap' && dev.pluginId) {
        this.devicePluginIds.set(key, dev.pluginId);
      }
      if (isSynthPluginDevice(dev) || (dev.kind === 'wclap' && dev.pluginId === SWARM_PLUGIN_ID)) {
        this.instrumentWclapKeys.add(key);
      }
      const alreadyAdded = this.addedDeviceSlots.get(key) === workletKind;

      if (!alreadyAdded) {
        ops.push({
          type: 'device.add',
          trackId: numId,
          slotId,
          kind: workletKind,
          index: isInstrument ? 0 : -1,
        });
        this.addedDeviceSlots.set(key, workletKind);
      } else if (orderChanged && trackId !== 'master') {
        ops.push({
          type: 'device.move',
          trackId: numId,
          slotId,
          toIndex: isInstrument ? 0 : instPrefixCount + index,
        });
      }

      const userBypassed = !dev.enabled || Boolean(dev.bypassed);
      if (!isInstrument) {
        this.slotUserBypassed.set(key, userBypassed);
      }
      ops.push({
        type: 'device.bypass',
        trackId: numId,
        slotId,
        bypassed: isInstrument ? userBypassed : this.abCompareActive || userBypassed,
      });

      let paramsToEncode = dev.params;
      if (dev.kind === 'drums') {
        const { merged, chokeList } = expandDrumChokeParams(dev.params);
        paramsToEncode = merged;
        for (const c of chokeList) {
          ops.push({
            type: 'drum.chokeGroup',
            trackId: numId,
            voice: c.voice,
            group: c.group,
          });
        }
      } else if (dev.kind === 'sculpt') {
        const explicitHint = Number(dev.params?.durationHint);
        if (!(Number.isFinite(explicitHint) && explicitHint > 0)) {
          const inferredDur = this.estimateTrackDurationSec(trackId);
          if (inferredDur > 0) {
            paramsToEncode = { ...(dev.params ?? {}), durationHint: inferredDur };
          }
        }
      }

      const encodedParams = encodeDeviceParams(dev.kind, paramsToEncode);
      if (dev.kind !== 'wclap' || Object.keys(encodedParams).length > 0) {
        ops.push({
          type: 'device.params',
          trackId: numId,
          slotId,
          params: encodedParams,
        });
      }
    });

    if (trackId === 'master') {
      ops.push(...this.buildMasterOrderOps());
    }

    this.lastTrackDeviceOrder.set(trackId, nextOrderSig);

    for (const [trackId, sendsMap] of this.trackUserSends.entries()) {
      const numId = trackId === 'master' ? 0 : this.trackIdToNum.get(trackId);
      if (numId === undefined) continue;
      for (const send of sendsMap.values()) {
        const tap =
          send.tap !== undefined
            ? (SEND_TAP_MAP[send.tap as keyof typeof SEND_TAP_MAP] ?? 2)
            : 2;
        ops.push({
          type: 'track.send',
          trackId: numId,
          auxIdx: Math.max(0, Math.min(15, Math.round(send.auxIdx))),
          gain: this.abCompareActive ? 0 : Math.max(0, Math.min(2, Number(send.gain) || 0)),
          pan: Math.max(-1, Math.min(1, Number(send.pan) || 0)),
          tap,
          followPan: send.followPan !== false,
          muted: Boolean(send.muted),
        });
      }
    }

    if (ops.length > 0) {
      this.post({ type: 'batch', ops });
    }
    if (latencyChanged) {
      this.notifySlotLatencyListeners();
    }

    for (const dev of devices) {
      if (dev.kind !== 'reverb') continue;
      const key = `${prefix}${dev.id}`;
      const irBase64 = typeof dev.params?.irBase64 === 'string' ? dev.params.irBase64 : '';
      const irChannels = Number(dev.params?.irChannels) === 2 ? 2 : 1;
      const irSampleRate = Number(dev.params?.irSampleRate);
      const sig = irBase64.length > 0 ? `${irChannels}:${Number.isFinite(irSampleRate) ? irSampleRate : ''}:${irBase64.length}:${irBase64.slice(0, 32)}:${irBase64.slice(-16)}` : '';
      const prevSig = this.loadedReverbIrSig.get(key) ?? '';
      if (sig && sig !== prevSig) {
        this.loadedReverbIrSig.set(key, sig);
        this.loadReverbIrFromBase64(
          trackId,
          dev.id,
          irBase64,
          irChannels,
          Number.isFinite(irSampleRate) && irSampleRate > 0 ? irSampleRate : undefined,
        );
      } else if (!sig && prevSig) {
        this.clearReverbIr(trackId, dev.id);
      }
    }
  }

  public detachExternalPlugin(trackId: string, deviceId: string): void {
    const key = `${trackId}:${deviceId}`;
    const numId = trackId === 'master' ? 0 : this.trackIdToNum.get(trackId);
    const slotId = this.deviceSlotIds.get(key);
    if (numId !== undefined && slotId !== undefined) {
      this.post({ type: 'device.remove', trackId: numId, slotId });
    }
    const hadLatency = this.externalSlotLatencySamples.delete(key);
    this.externalSlotTailSamples.delete(key);
    this.deviceSlotIds.delete(key);
    this.addedDeviceSlots.delete(key);
    this.slotUserBypassed.delete(key);
    this.loadedReverbIrSig.delete(key);
    this.instrumentWclapKeys.delete(key);
    this.devicePluginIds.delete(key);
    this.readyExternalSlots.delete(key);
    this.mountedBuiltinSlots.delete(key);
    this.pendingBuiltinMounts.delete(key);
    if (trackId === 'master') {
      const orderOps = this.buildMasterOrderOps();
      if (orderOps.length > 0) this.post({ type: 'batch', ops: orderOps });
    }
    if (hadLatency) {
      this.notifySlotLatencyListeners();
    }
  }

  public getExternalSlotKey(trackId: string, deviceId: string): string | null {
    const numId = trackId === 'master' ? 0 : this.trackIdToNum.get(trackId);
    const slotId = this.deviceSlotIds.get(`${trackId}:${deviceId}`);
    if (numId === undefined || slotId === undefined) return null;
    return `${numId}:${slotId}`;
  }

  public subscribePluginTelemetry(
    listener: (meters: Record<string, PluginTelemetryMeter>) => void,
  ): () => void {
    this.pluginTelemetryListeners.add(listener);
    return () => {
      this.pluginTelemetryListeners.delete(listener);
    };
  }

  public subscribeWclapWebview(
    listener: (msg: WclapWebviewMessage) => void,
  ): () => void {
    this.wclapWebviewListeners.add(listener);
    return () => {
      this.wclapWebviewListeners.delete(listener);
    };
  }

  public sendWclapWebviewReceive(
    trackId: string,
    deviceId: string,
    data: ArrayBuffer | Uint8Array,
  ): Promise<boolean> {
    if (!this.workletNode) return Promise.resolve(false);
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const numId = this.getNumericTrackId(trackId);
    const slotId = this.getDeviceSlotId(trackId, deviceId);
    const reqId = `wwv-recv-${++this.reqCounter}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingWebviewReceiveResolvers.delete(reqId);
        resolve(false);
      }, 1500);
      this.pendingWebviewReceiveResolvers.set(reqId, (ok) => {
        clearTimeout(timer);
        resolve(ok);
      });
      this.post(
        {
          type: 'wclap.webview.receive',
          reqId,
          trackId: numId,
          slotId,
          data: copy.buffer,
        },
        [copy.buffer],
      );
    });
  }

  public requestWclapWebviewResource(
    trackId: string,
    deviceId: string,
    path: string,
  ): Promise<WclapWebviewResource> {
    if (!this.workletNode || !path) {
      return Promise.resolve({ ok: false, path: path || '', mediaType: '', data: null });
    }
    const numId = this.getNumericTrackId(trackId);
    const slotId = this.getDeviceSlotId(trackId, deviceId);
    const reqId = `wwv-res-${++this.reqCounter}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingWebviewResourceResolvers.delete(reqId);
        resolve({ ok: false, path, mediaType: '', data: null });
      }, 1500);
      this.pendingWebviewResourceResolvers.set(reqId, (res) => {
        clearTimeout(timer);
        resolve(res);
      });
      this.post({
        type: 'wclap.webview.resource',
        reqId,
        trackId: numId,
        slotId,
        path,
      });
    });
  }

  public setExternalParam(trackId: string, deviceId: string, paramId: number, value: number): void {
    const numId = this.getNumericTrackId(trackId);
    const slotId = this.getDeviceSlotId(trackId, deviceId);
    this.post({
      type: 'wclap.param',
      trackId: numId,
      slotId,
      paramId,
      value,
    });
  }

  public pushWclapNoteMod(
    trackId: string,
    deviceId: string,
    paramId: number,
    amount: number,
    opts?: {
      sampleOffset?: number;
      noteId?: number;
      port?: number;
      channel?: number;
      key?: number;
    },
  ): void {
    if (!Number.isFinite(amount)) return;
    const numId = this.getNumericTrackId(trackId);
    const slotId = this.getDeviceSlotId(trackId, deviceId);
    this.post({
      type: 'wclap.paramMod',
      trackId: numId,
      slotId,
      paramId: paramId >>> 0,
      amount,
      sampleOffset: Math.max(0, Math.round(opts?.sampleOffset ?? 0)),
      ...(opts?.noteId !== undefined ? { noteId: opts.noteId | 0 } : {}),
      ...(opts?.port !== undefined ? { port: opts.port | 0 } : {}),
      ...(opts?.channel !== undefined ? { channel: opts.channel | 0 } : {}),
      ...(opts?.key !== undefined ? { key: opts.key | 0 } : {}),
    });
  }

  public sendExternalNote(trackId: string, deviceId: string, event: ClapNoteEventPayload): void {
    const numId = this.getNumericTrackId(trackId);
    const slotId = this.getDeviceSlotId(trackId, deviceId);
    this.post({
      type: 'wclap.note',
      trackId: numId,
      slotId,
      event,
    });
  }

  public saveExternalState(trackId: string, deviceId: string): Promise<string | null> {
    if (!this.workletNode) return Promise.resolve(null);
    const numId = this.getNumericTrackId(trackId);
    const slotId = this.getDeviceSlotId(trackId, deviceId);
    const reqId = `wsave-${++this.reqCounter}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingStateSaveResolvers.delete(reqId);
        resolve(null);
      }, 1500);
      this.pendingStateSaveResolvers.set(reqId, (b64) => {
        clearTimeout(timer);
        resolve(b64);
      });
      this.post({
        type: 'wclap.state.save',
        reqId,
        trackId: numId,
        slotId,
      });
    });
  }

  public loadExternalState(
    trackId: string,
    deviceId: string,
    stateBase64: string,
  ): Promise<Record<string, number> | null> {
    if (!this.workletNode || !stateBase64) return Promise.resolve(null);
    let bytes: Uint8Array;
    try {
      bytes = decodeBase64(stateBase64);
    } catch (err) {
      console.warn('[host] failed to decode plugin state base64:', err);
      return Promise.resolve(null);
    }
    if (bytes.byteLength === 0) return Promise.resolve(null);
    const numId = this.getNumericTrackId(trackId);
    const slotId = this.getDeviceSlotId(trackId, deviceId);
    const reqId = `wload-${++this.reqCounter}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingStateLoadResolvers.delete(reqId);
        resolve(null);
      }, 1500);
      this.pendingStateLoadResolvers.set(reqId, {
        trackId,
        deviceId,
        resolve: (params) => {
          clearTimeout(timer);
          resolve(params);
        },
      });
      this.post(
        {
          type: 'wclap.state.load',
          reqId,
          trackId: numId,
          slotId,
          bytes,
        },
        [bytes.buffer as ArrayBuffer],
      );
    });
  }

  /**
   * Loads the verified KEMAR/OBR HRIR dataset (`hrir.bin`) into the AudioWorklet so every
   * mounted and future `space.wasm` slot convolves real measured binaural IRs (zero fallback).
   */
  public loadHrir(
    bytes: Uint8Array | ArrayBuffer,
  ): Promise<{ ok: boolean; byteLength: number; loadedSlots: number }> {
    const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (view.byteLength === 0) {
      return Promise.resolve({ ok: false, byteLength: 0, loadedSlots: 0 });
    }
    const copy = new Uint8Array(view.byteLength);
    copy.set(view);
    if (!this.workletNode) {
      this.post({ type: 'hrir.load', bytes: copy }, [copy.buffer]);
      return Promise.resolve({ ok: true, byteLength: copy.byteLength, loadedSlots: 0 });
    }
    const reqId = `hrir-${++this.reqCounter}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingHrirResolvers.delete(reqId);
        resolve({ ok: false, byteLength: 0, loadedSlots: 0 });
      }, 2000);
      this.pendingHrirResolvers.set(reqId, (res) => {
        clearTimeout(timer);
        resolve(res);
      });
      this.post(
        {
          type: 'hrir.load',
          reqId,
          bytes: copy,
        },
        [copy.buffer],
      );
    });
  }

  /**
   * Loads verified neural weights (`amp.bin`, `denoise.bin`) into the AudioWorklet for matching
   * mounted and future plugins exposing `load_weights`.
   */
  public loadWeights(
    pluginId: string,
    bytes: Uint8Array | ArrayBuffer,
  ): Promise<{ ok: boolean; pluginId: string; byteLength: number; loadedSlots: number }> {
    const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (!pluginId || view.byteLength === 0) {
      return Promise.resolve({ ok: false, pluginId, byteLength: 0, loadedSlots: 0 });
    }
    const copy = new Uint8Array(view.byteLength);
    copy.set(view);
    if (!this.workletNode) {
      this.post({ type: 'weights.load', pluginId, bytes: copy }, [copy.buffer]);
      return Promise.resolve({ ok: true, pluginId, byteLength: copy.byteLength, loadedSlots: 0 });
    }
    const reqId = `weights-${++this.reqCounter}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingWeightsResolvers.delete(reqId);
        resolve({ ok: false, pluginId, byteLength: 0, loadedSlots: 0 });
      }, 2000);
      this.pendingWeightsResolvers.set(reqId, (res) => {
        clearTimeout(timer);
        resolve(res);
      });
      this.post(
        {
          type: 'weights.load',
          reqId,
          pluginId,
          bytes: copy,
        },
        [copy.buffer],
      );
    });
  }

  public attachExternalPlugin(
    trackId: string,
    deviceId: string,
    opts: {
      pluginId?: string;
      format?: 'wclap';
      wasmBytes?: ArrayBuffer;
      wasmModule?: WebAssembly.Module;
      hrirBytes?: Uint8Array;
      weightsBytes?: Uint8Array;
      index?: number;
      params?: Record<string, number>;
      stateBase64?: string;
      notePorts?: ClapNotePortsMeta;
      capabilities?: ClapCapabilities;
    },
  ): Promise<{
    pluginId: string;
    name?: string;
    vendor?: string;
    latencySamples?: number;
    tailSamples?: number;
    hasSidechain?: boolean;
    hrirLoaded?: boolean;
    weightsLoaded?: boolean;
    pdcSamples?: number;
    params?: Array<{
      id: number;
      key: string;
      name: string;
      min: number;
      max: number;
      default: number;
      flags?: number;
    }>;
    capabilities?: ClapCapabilities;
    notePorts?: ClapNotePortsMeta;
    webviewUri?: string;
    mode: string;
  }> {
    const numId = this.getNumericTrackId(trackId);
    const slotId = this.getDeviceSlotId(trackId, deviceId);
    const slotKey = `${numId}:${slotId}`;
    const fullKey = `${trackId}:${deviceId}`;
    this.addedDeviceSlots.set(fullKey, 'wclap');
    if (opts.pluginId) {
      this.devicePluginIds.set(fullKey, opts.pluginId);
      registerWclapDevicePlugin(trackId, deviceId, opts.pluginId);
    }
    if (
      opts.pluginId === SYNTH_PLUGIN_ID ||
      opts.pluginId === SWARM_PLUGIN_ID ||
      opts.capabilities?.isInstrument ||
      (opts.capabilities?.notePorts && (opts.notePorts?.inputs?.length ?? 0) > 0)
    ) {
      this.instrumentWclapKeys.add(fullKey);
    }
    const transfer: Transferable[] = !opts.wasmModule && opts.wasmBytes ? [opts.wasmBytes] : [];
    let stateBytes: Uint8Array | undefined;
    if (opts.stateBase64) {
      try {
        const decoded = decodeBase64(opts.stateBase64);
        if (decoded.byteLength > 0) {
          stateBytes = decoded;
          transfer.push(decoded.buffer as ArrayBuffer);
        }
      } catch (err) {
        console.warn('[dsp-host] invalid stateBase64 passed to attachExternalPlugin:', err);
      }
    }
    let hrirCopy: Uint8Array | undefined;
    if (opts.hrirBytes && opts.hrirBytes.byteLength > 0) {
      hrirCopy = new Uint8Array(opts.hrirBytes.byteLength);
      hrirCopy.set(opts.hrirBytes);
      transfer.push(hrirCopy.buffer);
    }
    let weightsCopy: Uint8Array | undefined;
    if (opts.weightsBytes && opts.weightsBytes.byteLength > 0) {
      weightsCopy = new Uint8Array(opts.weightsBytes.byteLength);
      weightsCopy.set(opts.weightsBytes);
      transfer.push(weightsCopy.buffer);
    }
    const payload = {
      type: 'wclap.load',
      trackId: numId,
      slotId,
      pluginId: opts.pluginId,
      format: 'wclap',
      ...(opts.wasmModule ? { wasmModule: opts.wasmModule } : {}),
      ...(!opts.wasmModule && opts.wasmBytes ? { wasmBytes: opts.wasmBytes } : {}),
      ...(hrirCopy ? { hrirBytes: hrirCopy } : {}),
      ...(weightsCopy ? { weightsBytes: weightsCopy } : {}),
      ...(opts.index !== undefined ? { index: opts.index } : {}),
      ...(opts.params ? { params: opts.params } : {}),
      ...(stateBytes ? { stateBytes } : {}),
    };

    if (!this.workletNode) {
      this.post(payload, transfer);
      this.readyExternalSlots.add(fullKey);
      const prevLat = this.externalSlotLatencySamples.get(fullKey);
      this.externalSlotLatencySamples.set(fullKey, 0);
      if (prevLat !== 0) {
        this.notifySlotLatencyListeners();
      }
      if (this.instrumentWclapKeys.has(fullKey)) {
        this.flushPendingSynthNotes(trackId);
      }
      if (trackId === 'master') {
        const orderOps = this.buildMasterOrderOps();
        if (orderOps.length > 0) this.post({ type: 'batch', ops: orderOps });
      }
      return Promise.resolve({
        pluginId: opts.pluginId || 'wclap',
        latencySamples: 0,
        ...(hrirCopy ? { hrirLoaded: true } : {}),
        ...(weightsCopy ? { weightsLoaded: true } : {}),
        ...(opts.capabilities ? { capabilities: opts.capabilities } : {}),
        ...(opts.notePorts ? { notePorts: opts.notePorts } : {}),
        mode: 'headless',
      });
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingPluginResolvers.delete(slotKey);
        reject(new Error('Audio plugin timed out while starting'));
      }, 4000);
      this.pendingPluginResolvers.set(slotKey, {
        resolve: (ack) => {
          clearTimeout(timer);
          this.readyExternalSlots.add(fullKey);
          if (typeof ack.latencySamples === 'number' && Number.isFinite(ack.latencySamples)) {
            const lat = Math.max(0, Math.round(ack.latencySamples));
            const prevLat = this.externalSlotLatencySamples.get(fullKey);
            this.externalSlotLatencySamples.set(fullKey, lat);
            if (prevLat !== lat) {
              this.notifySlotLatencyListeners();
            }
          }
          if (typeof ack.tailSamples === 'number' && Number.isFinite(ack.tailSamples)) {
            this.externalSlotTailSamples.set(fullKey, Math.max(0, Math.round(ack.tailSamples)));
          }
          if (typeof ack.pdcSamples === 'number' && Number.isFinite(ack.pdcSamples)) {
            this.telemetry.pdcSamples = Math.max(0, Math.round(ack.pdcSamples));
            this.telemetry.pdcMs =
              (this.telemetry.pdcSamples / Math.max(8000, this.telemetry.sampleRate)) * 1000;
            this.dirtyTelemetry = true;
            this.scheduleUiFlush();
          }
          if (this.instrumentWclapKeys.has(fullKey)) {
            this.flushPendingSynthNotes(trackId);
          }
          if (trackId === 'master') {
            const orderOps = this.buildMasterOrderOps();
            if (orderOps.length > 0) this.post({ type: 'batch', ops: orderOps });
          }
          resolve(ack);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.post(payload, transfer);
    });
  }

  public resetAudioPerfStats(): void {
    const ctx = this.audioCtx as unknown as { playbackStats?: { resetLatency?: () => void } } | null;
    try {
      ctx?.playbackStats?.resetLatency?.();
    } catch (err) {
      console.warn('[dsp-host] failed to reset AudioContext playbackStats:', err);
    }
    this.post({ type: 'perf.reset' });
  }

  public async getAudioPerfStats(): Promise<{
    worklet: Record<string, number>;
    playbackStats: {
      supported: boolean;
      averageLatencyMs?: number;
      minimumLatencyMs?: number;
      maximumLatencyMs?: number;
      underrunEvents?: number;
      underrunDurationMs?: number;
      totalDurationMs?: number;
    };
    baseLatencyMs: number;
    outputLatencyMs: number;
    audioState: AudioContextState | 'uninitialized';
  }> {
    const ctx = this.audioCtx as unknown as (AudioContext & {
      playbackStats?: {
        averageLatency: number;
        minimumLatency: number;
        maximumLatency: number;
        underrunEvents: number;
        underrunDuration: number;
        totalDuration: number;
      };
    }) | null;

    const worklet = await (this.workletNode
      ? new Promise<Record<string, number>>((resolve) => {
          const reqId = `perf-${++this.reqCounter}`;
          const timer = setTimeout(() => {
            this.pendingPerfResolvers.delete(reqId);
            resolve({});
          }, 500);
          this.pendingPerfResolvers.set(reqId, (stats) => {
            clearTimeout(timer);
            resolve(stats);
          });
          this.post({ type: 'perf.req', reqId });
        })
      : Promise.resolve({}));

    const ps = ctx?.playbackStats;
    return {
      worklet,
      playbackStats: ps
        ? {
            supported: true,
            averageLatencyMs: Number(((ps.averageLatency || 0) * 1000).toFixed(3)),
            minimumLatencyMs: Number(((ps.minimumLatency || 0) * 1000).toFixed(3)),
            maximumLatencyMs: Number(((ps.maximumLatency || 0) * 1000).toFixed(3)),
            underrunEvents: Number(ps.underrunEvents || 0),
            underrunDurationMs: Number(((ps.underrunDuration || 0) * 1000).toFixed(3)),
            totalDurationMs: Number(((ps.totalDuration || 0) * 1000).toFixed(3)),
          }
        : { supported: false },
      baseLatencyMs: Number(((ctx?.baseLatency || 0) * 1000).toFixed(3)),
      outputLatencyMs: Number(((ctx?.outputLatency || 0) * 1000).toFixed(3)),
      audioState: this.audioContextState,
    };
  }

  private applyMountedSpatialParams(trackId: string, spatial: Spatial): void {
    const numId = this.getNumericTrackId(trackId);
    const devId = DspHost.spatialDevId(trackId);
    const key = `${trackId}:${devId}`;
    const slotId = this.getDeviceSlotId(trackId, devId);
    const userBypassed = !spatial.enabled || this.orbitWclapTracks.has(trackId);
    this.slotUserBypassed.set(key, userBypassed);
    const orbitParams = spatialToOrbitParams(spatial);
    const ops: Record<string, unknown>[] = [
      {
        type: 'device.bypass',
        trackId: numId,
        slotId,
        bypassed: this.abCompareActive || userBypassed,
      },
    ];
    for (const [pid, val] of Object.entries(orbitParams)) {
      ops.push({
        type: 'wclap.param',
        trackId: numId,
        slotId,
        paramId: Number(pid),
        value: val,
      });
    }
    if (trackId === 'master') {
      ops.push(...this.buildMasterOrderOps());
    }
    this.post({ type: 'batch', ops });

    const kfs = spatial.orbitKeyframes ?? [];
    const orbSig = kfs.length > 0
      ? kfs.map((k) => `${k.time}:${k.azimuth}:${k.elevation}:${k.distance}`).join('|')
      : '';
    const prevOrbSig = this.desiredSpatialOrbSig.get(trackId) ?? '';
    if (orbSig !== prevOrbSig) {
      this.desiredSpatialOrbSig.set(trackId, orbSig);
      const stateB64 = encodeSpatialOrbitStateBase64(spatial, true);
      if (stateB64) {
        void this.loadExternalState(trackId, devId, stateB64).catch((err) => {
          console.warn('[dsp-host] failed to update spatial orbit keyframes:', err);
        });
      }
    }
  }

  /**
   * Drives 3D spatialization via the real `space.rawchunks.space` (`.wclap`) + OPFS-cached
   * BLAKE3-verified `hrir.bin` plugin slot (zero retired stock spatial device).
   */
  public setTrackSpatial(trackId: string, spatial: Spatial): void {
    this.desiredSpatial.set(trackId, spatial);
    const devId = DspHost.spatialDevId(trackId);
    const key = `${trackId}:${devId}`;
    const hasUserOrbit = this.orbitWclapTracks.has(trackId);

    if (this.mountedBuiltinSlots.has(key)) {
      this.applyMountedSpatialParams(trackId, spatial);
      return;
    }

    if (!spatial.enabled || hasUserOrbit) {
      this.slotUserBypassed.set(key, true);
      return;
    }

    // Synchronously reserve the spatial slot so getMasterSlotOrder() and setAbCompare()
    // observe deterministic ordering & bypass state while space.wasm + hrir.bin hydrate.
    this.getDeviceSlotId(trackId, devId);
    this.addedDeviceSlots.set(key, 'wclap');
    this.slotUserBypassed.set(key, false);
    void this.ensureTrackSpatial(trackId, spatial).catch((err) => {
      console.warn('[dsp-host] failed to mount Orbit spatial plugin:', err);
    });
  }

  public async ensureTrackSpatial(trackId: string, spatial: Spatial): Promise<void> {
    this.desiredSpatial.set(trackId, spatial);
    const devId = DspHost.spatialDevId(trackId);
    const key = `${trackId}:${devId}`;
    if (this.orbitWclapTracks.has(trackId) || !spatial.enabled) {
      if (this.mountedBuiltinSlots.has(key)) {
        this.applyMountedSpatialParams(trackId, spatial);
      }
      return;
    }
    if (!this.mountedBuiltinSlots.has(key)) {
      const initialParams = spatialToOrbitParams(spatial);
      const stateBase64 = encodeSpatialOrbitStateBase64(spatial);
      await this.mountBuiltinPlugin(ORBIT_PLUGIN_ID, trackId, devId, {
        initialParams,
        ...(stateBase64 ? { stateBase64 } : {}),
      });
    }
    const latest = this.desiredSpatial.get(trackId) ?? spatial;
    if (this.mountedBuiltinSlots.has(key)) {
      this.applyMountedSpatialParams(trackId, latest);
    }
  }

  /**
   * True full-chain A/B bypass: bypasses EVERY track & master insert FX, spatializer,
   * master EQ, master limiter, modulation route, and strip FX (width, HPF, trim, mono,
   * polarity, aux sends) while keeping instruments active, and restores exact stored
   * user values when switched back to processed monitoring.
   */
  public setAbCompare(bypassAllFx: boolean): void {
    this.abCompareActive = Boolean(bypassAllFx);
    const ops: Record<string, unknown>[] = [];

    for (const [key, kind] of this.addedDeviceSlots.entries()) {
      if (
        DspHost.isInstrumentKey(key) ||
        this.instrumentWclapKeys.has(key) ||
        kind === 'drums' ||
        kind === 'sampler'
      ) {
        continue;
      }
      const sep = key.indexOf(':');
      if (sep <= 0) continue;
      const trackId = key.slice(0, sep);
      const numId = trackId === 'master' ? 0 : this.trackIdToNum.get(trackId);
      const slotId = this.deviceSlotIds.get(key);
      if (numId === undefined || slotId === undefined) continue;
      const userBypassed = this.slotUserBypassed.get(key) ?? false;
      ops.push({
        type: 'device.bypass',
        trackId: numId,
        slotId,
        bypassed: this.abCompareActive || userBypassed,
      });
    }

    for (const [trackId, fx] of this.trackUserStripFx.entries()) {
      const numId = trackId === 'master' ? 0 : this.trackIdToNum.get(trackId);
      if (numId === undefined) continue;
      ops.push({
        type: 'track.mixer',
        trackId: numId,
        ...(fx.trimDb !== undefined ? { trimDb: this.abCompareActive ? 0 : fx.trimDb } : {}),
        ...(fx.hpfHz !== undefined ? { hpfHz: this.abCompareActive ? 0 : fx.hpfHz } : {}),
        ...(fx.width !== undefined
          ? { width: this.abCompareActive ? 1.0 : fx.width }
          : {}),
        ...(fx.polarity !== undefined ? { polarity: this.abCompareActive ? false : fx.polarity } : {}),
        ...(fx.mono !== undefined ? { mono: this.abCompareActive ? false : fx.mono } : {}),
        ...(fx.sendA !== undefined ? { sendA: this.abCompareActive ? 0 : fx.sendA } : {}),
        ...(fx.sendB !== undefined ? { sendB: this.abCompareActive ? 0 : fx.sendB } : {}),
      });
    }

    for (const [trackId, sendsMap] of this.trackUserSends.entries()) {
      const numId = trackId === 'master' ? 0 : this.trackIdToNum.get(trackId);
      if (numId === undefined) continue;
      for (const send of sendsMap.values()) {
        const tap =
          send.tap !== undefined
            ? (SEND_TAP_MAP[send.tap as keyof typeof SEND_TAP_MAP] ?? 2)
            : 2;
        ops.push({
          type: 'track.send',
          trackId: numId,
          auxIdx: Math.max(0, Math.min(15, Math.round(send.auxIdx))),
          gain: this.abCompareActive ? 0 : Math.max(0, Math.min(2, Number(send.gain) || 0)),
          pan: Math.max(-1, Math.min(1, Number(send.pan) || 0)),
          tap,
          followPan: send.followPan !== false,
          muted: Boolean(send.muted),
        });
      }
    }

    if (ops.length > 0) {
      this.post({ type: 'batch', ops });
    }
  }

  public isAbCompareActive(): boolean {
    return this.abCompareActive;
  }

  /**
   * Synchronizes UI modulation routes (`ModRoute[]`) directly to WASM `Device::Modulator` slots.
   * When `sourceId` matches a modulator device on the target track, binds that slot's `targetSlot`,
   * `targetParam`, and `modAmount`; otherwise allocates a dedicated transparent `mode=6` (`param`)
   * modulator slot on the target track so dry audio is untouched while target params modulate cleanly.
   */
  public syncModRoutes(routes: readonly ModRoute[], tracks: readonly DAWTrack[]): void {
    const trackMap = new Map<string, DAWTrack>();
    for (const t of tracks) trackMap.set(t.id, t);

    const ops: Record<string, unknown>[] = [];
    const nextDedicated = new Map<string, { trackId: string; slotId: number }>();
    const nextSourceBound = new Map<string, { trackId: string; slotId: number }>();

    for (const route of routes) {
      const targetTrack = trackMap.get(route.targetTrackId);
      if (!targetTrack) continue;
      const targetDevice = (targetTrack.devices ?? []).find((d) => d.id === route.targetDeviceId);
      if (!targetDevice) continue;
      const targetParamId = resolveDeviceParamId(targetDevice.kind, route.targetParam);
      if (targetParamId === null) continue;

      const targetNumId = this.getNumericTrackId(route.targetTrackId);
      const targetSlotId = this.getDeviceSlotId(route.targetTrackId, targetDevice.id);

      const existingSourceMod =
        route.sourceTrackId === route.targetTrackId
          ? (targetTrack.devices ?? []).find(
              (d) => d.id === route.sourceId && d.kind === 'modulator',
            )
          : undefined;

      if (existingSourceMod) {
        const srcKey = `${route.targetTrackId}:${existingSourceMod.id}`;
        const srcSlotId = this.getDeviceSlotId(route.targetTrackId, existingSourceMod.id);
        nextSourceBound.set(srcKey, { trackId: route.targetTrackId, slotId: srcSlotId });
        ops.push({
          type: 'device.params',
          trackId: targetNumId,
          slotId: srcSlotId,
          params: {
            8: targetSlotId,
            9: targetParamId,
            10: route.depth,
          },
        });
      } else {
        const devKeyName = `__mod_route_${route.id}__`;
        const fullKey = `${route.targetTrackId}:${devKeyName}`;
        const modSlotId = this.getDeviceSlotId(route.targetTrackId, devKeyName);
        if (this.addedDeviceSlots.get(fullKey) !== 'modulator') {
          ops.push({
            type: 'device.add',
            trackId: targetNumId,
            slotId: modSlotId,
            kind: 'modulator',
            index: -1,
          });
          this.addedDeviceSlots.set(fullKey, 'modulator');
        }
        this.slotUserBypassed.set(fullKey, false);
        const shape = route.sourceId.toLowerCase().includes('env') ? 5 : 0;
        ops.push(
          {
            type: 'device.bypass',
            trackId: targetNumId,
            slotId: modSlotId,
            bypassed: this.abCompareActive,
          },
          {
            type: 'device.params',
            trackId: targetNumId,
            slotId: modSlotId,
            params: {
              0: 1.5, // rateHz
              1: 1.0, // depth
              2: 1.0, // mix
              3: shape,
              4: MOD_MODE_MAP.param,
              8: targetSlotId,
              9: targetParamId,
              10: route.depth,
            },
          },
        );
        nextDedicated.set(route.id, { trackId: route.targetTrackId, slotId: modSlotId });
      }
    }

    for (const [routeId, prev] of this.activeModRouteSlots.entries()) {
      const next = nextDedicated.get(routeId);
      if (!next || next.trackId !== prev.trackId || next.slotId !== prev.slotId) {
        const numId = prev.trackId === 'master' ? 0 : this.trackIdToNum.get(prev.trackId);
        const fullKey = `${prev.trackId}:__mod_route_${routeId}__`;
        if (numId !== undefined) {
          ops.push({ type: 'device.remove', trackId: numId, slotId: prev.slotId });
        }
        this.deviceSlotIds.delete(fullKey);
        this.addedDeviceSlots.delete(fullKey);
        this.slotUserBypassed.delete(fullKey);
      }
    }

    for (const [srcKey, prev] of this.activeModSourceSlots.entries()) {
      if (!nextSourceBound.has(srcKey)) {
        const numId = prev.trackId === 'master' ? 0 : this.trackIdToNum.get(prev.trackId);
        if (numId !== undefined && this.addedDeviceSlots.has(srcKey)) {
          ops.push({
            type: 'device.params',
            trackId: numId,
            slotId: prev.slotId,
            params: { 8: -1, 9: 0, 10: 0 },
          });
        }
      }
    }

    this.activeModRouteSlots = nextDedicated;
    this.activeModSourceSlots = nextSourceBound;

    const touchesMaster =
      [...nextDedicated.values()].some((m) => m.trackId === 'master') ||
      ops.some((op) => op.trackId === 0);
    if (touchesMaster) {
      ops.push(...this.buildMasterOrderOps());
    }

    for (const [trackId, sendsMap] of this.trackUserSends.entries()) {
      const numId = trackId === 'master' ? 0 : this.trackIdToNum.get(trackId);
      if (numId === undefined) continue;
      for (const send of sendsMap.values()) {
        const tap =
          send.tap !== undefined
            ? (SEND_TAP_MAP[send.tap as keyof typeof SEND_TAP_MAP] ?? 2)
            : 2;
        ops.push({
          type: 'track.send',
          trackId: numId,
          auxIdx: Math.max(0, Math.min(15, Math.round(send.auxIdx))),
          gain: this.abCompareActive ? 0 : Math.max(0, Math.min(2, Number(send.gain) || 0)),
          pan: Math.max(-1, Math.min(1, Number(send.pan) || 0)),
          tap,
          followPan: send.followPan !== false,
          muted: Boolean(send.muted),
        });
      }
    }

    if (ops.length > 0) {
      this.post({ type: 'batch', ops });
    }
  }

  public setAutomationLane(
    lane: AutomationLane,
    deviceKind?: DeviceKind,
    pluginId?: string,
  ): void {
    const numId = this.getNumericTrackId(lane.trackId);
    if (lane.param.startsWith('spatial:')) {
      const pKey = lane.param.slice('spatial:'.length);
      const paramId = SPATIAL_PARAM_TO_ORBIT_ID[pKey] ?? 0;
      const devId = DspHost.spatialDevId(lane.trackId);
      const slotId = this.getDeviceSlotId(lane.trackId, devId);
      const trim = lane.trimOffset || 0;
      this.post({
        type: 'automation.set',
        trackId: numId,
        target: 'externalParam',
        slotId,
        paramId,
        enabled: lane.mode !== 'read' || lane.points.length > 0,
        points: lane.points.map((p) => ({
          timeSec: p.time,
          value: scaleDeviceAutomationPoint('spatial', pKey, p.value, trim),
          curve: p.curve ?? 0,
          ...(p.curveMode ? { curveMode: p.curveMode } : {}),
        })),
      });
      return;
    }

    const isDeviceTarget = Boolean(lane.deviceId && lane.paramKey) || lane.param.startsWith('device:');
    if (isDeviceTarget) {
      let devId = lane.deviceId ?? '';
      let pKey = lane.paramKey ?? '';
      if (!devId || !pKey) {
        const parts = lane.param.split(':');
        if (parts.length >= 3 && parts[0] === 'device') {
          devId = parts[1];
          pKey = parts.slice(2).join(':');
        }
      }
      const slotId = devId ? this.getDeviceSlotId(lane.trackId, devId) : 0;
      const inferredKind =
        deviceKind ??
        (this.addedDeviceSlots.get(`${lane.trackId}:${devId}`) as DeviceKind | undefined);
      const resolvedPluginId =
        pluginId ??
        this.devicePluginIds.get(`${lane.trackId}:${devId}`) ??
        wclapDevicePluginIds.get(`${lane.trackId}:${devId}`) ??
        wclapDevicePluginIds.get(devId);
      const paramId =
        inferredKind && pKey
          ? (resolveDeviceParamId(inferredKind, pKey) ?? (Number(pKey) || 0))
          : (Number(pKey) || 0);
      const trim = lane.trimOffset || 0;
      this.post({
        type: 'automation.set',
        trackId: numId,
        target: inferredKind === 'wclap' ? 'externalParam' : 'deviceParam',
        slotId,
        paramId,
        enabled: lane.mode !== 'read' || lane.points.length > 0,
        points: lane.points.map((p) => ({
          timeSec: p.time,
          value: scaleDeviceAutomationPoint(inferredKind, pKey, p.value, trim, resolvedPluginId),
          curve: p.curve ?? 0,
          ...(p.curveMode ? { curveMode: p.curveMode } : {}),
        })),
      });
      return;
    }

    const targetParam = lane.param === 'volumeDb' ? 'volume' : lane.param;
    this.post({
      type: 'automation.set',
      trackId: numId,
      target: targetParam,
      enabled: lane.mode !== 'read' || lane.points.length > 0,
      points: lane.points.map((p) => ({
        timeSec: p.time,
        value: scaleAutomationPoint(targetParam, p.value, lane.trimOffset || 0),
        curve: p.curve ?? 0,
        ...(p.curveMode ? { curveMode: p.curveMode } : {}),
      })),
    });
  }

  public clearAutomation(trackId: string, target?: string): void {
    const numId = this.getNumericTrackId(trackId);
    this.post({
      type: 'automation.clear',
      trackId: numId,
      ...(target ? { target } : {}),
    });
  }

  /**
   * Sample-accurate real-time note & MPE expression event queue (`0` quantum jitter).
   * Dispatches over lock-free SharedArrayBuffer ring when isolated, or MessagePort otherwise.
   */
  public pushNote(trackId: string, note: PushNotePayload): void {
    const numId = this.getNumericTrackId(trackId);
    const isOnCode =
      typeof note.isOn === 'boolean'
        ? (note.isOn ? 1 : 0)
        : note.isOn !== undefined
          ? Math.max(0, Math.min(2, Math.round(note.isOn)))
          : 1;
    if (isOnCode !== 0) {
      this.wakeForLiveTrigger(15000);
    } else if (!this.authPlaying) {
      this.scheduleIdleSuspend(3500);
    }
    const defaultVel = isOnCode === 0 ? 0 : 0.85;
    const cmd = {
      trackId: numId,
      pitch: Math.max(0, Math.min(127, Math.round(note.pitch))),
      velocity: Math.max(0, Math.min(1, Number.isFinite(note.velocity) ? note.velocity! : defaultVel)),
      isOn: isOnCode,
      sampleOffset: Math.max(0, Math.round(note.sampleOffset ?? 0)),
      channel: Math.max(0, Math.min(15, Math.round(note.channel ?? 0))),
      pitchBend: Math.max(-48, Math.min(48, Number.isFinite(note.pitchBend) ? note.pitchBend! : 0)),
      slide: Math.max(0, Math.min(1, Number.isFinite(note.slide) ? note.slide! : 0.5)),
      pressure: Math.max(0, Math.min(1, Number.isFinite(note.pressure) ? note.pressure! : 0)),
    };
    if (note.kind === 'drums' || note.kind === 'sampler') {
      this.ensureInstrumentDevice(trackId, note.kind);
      this.dispatchRealtimeNoteCmd(cmd);
      return;
    }
    if ((note.kind === 'synth' || this.hasPendingSynthMount(trackId)) && !this.isTrackInstrumentReady(trackId)) {
      this.enqueuePendingSynthNote(trackId, { kind: 'event.note', cmd });
      void this.ensureSynthPlugin(trackId)
        .then(() => {
          this.flushPendingSynthNotes(trackId);
        })
        .catch((err) => {
          console.warn('[dsp-host] failed to auto-mount Synth plugin for note:', err);
          this.pendingSynthNotes.delete(trackId);
        });
      return;
    }
    this.dispatchRealtimeNoteCmd(cmd);
  }

  public clearSamplerZones(trackId: string, deviceId?: string): void {
    const numId = this.getNumericTrackId(trackId);
    const slotId = deviceId ? this.getDeviceSlotId(trackId, deviceId) : 0;
    this.post({
      type: 'sampler.zones.clear',
      trackId: numId,
      slotId,
    });
  }

  public setSamplerZone(
    trackId: string,
    zoneIndex: number,
    zone: SamplerZone,
    deviceId?: string,
  ): void {
    const numId = this.getNumericTrackId(trackId);
    const slotId = deviceId
      ? this.getDeviceSlotId(trackId, deviceId)
      : this.ensureInstrumentDevice(trackId, 'sampler');
    const loopNum =
      zone.loopMode === 'pingpong'
        ? 2
        : zone.loopMode === 'forward' || zone.loopMode === true
          ? 1
          : 0;
    const lowVel = Math.max(0, Math.min(1, Number.isFinite(zone.lowVel) ? zone.lowVel! : 0));
    const highVel = Math.max(lowVel, Math.min(1, Number.isFinite(zone.highVel) ? zone.highVel! : 1));
    this.post({
      type: 'sampler.zone.set',
      trackId: numId,
      slotId,
      zoneIdx: Math.max(0, Math.min(63, Math.round(zoneIndex))),
      startSample: Math.max(0, Math.round(zone.startSample || 0)),
      endSample: Math.max(0, Math.round(zone.endSample || 0)),
      rootNote: Math.max(0, Math.min(127, Math.round(zone.rootNote ?? 60))),
      lowKey: Math.max(0, Math.min(127, Math.round(zone.lowKey ?? 0))),
      highKey: Math.max(0, Math.min(127, Math.round(zone.highKey ?? 127))),
      lowVel,
      highVel,
      gainDb: Math.max(-60, Math.min(24, Number.isFinite(zone.gainDb) ? zone.gainDb : 0)),
      pan: Math.max(-1, Math.min(1, Number.isFinite(zone.pan) ? zone.pan : 0)),
      loopMode: loopNum,
      reversed: Boolean(zone.reversed),
      ...(zone.clipId !== undefined ? { clipId: zone.clipId } : {}),
      ...(zone.rrGroup !== undefined || zone.rrIndex !== undefined
        ? {
            rrGroup: Math.max(0, Math.min(16, Math.round(zone.rrGroup ?? 0))),
            rrIndex: Math.max(0, Math.min(255, Math.round(zone.rrIndex ?? 0))),
          }
        : {}),
    });
    if (zone.chokeGroup !== undefined || zone.sliceOp !== undefined) {
      this.setSamplerZoneOps(
        trackId,
        deviceId,
        zoneIndex,
        zone.chokeGroup ?? 0,
        zone.sliceOp ?? 0,
      );
    }
  }

  public setSamplerZoneOps(
    trackId: string,
    deviceId: string | undefined,
    zoneIdx: number,
    chokeGroup: number,
    sliceOp: number,
  ): void {
    const numId = this.getNumericTrackId(trackId);
    const slotId = deviceId
      ? this.getDeviceSlotId(trackId, deviceId)
      : this.ensureInstrumentDevice(trackId, 'sampler');
    this.post({
      type: 'sampler.zone.ops',
      trackId: numId,
      slotId,
      zoneIdx: Math.max(0, Math.min(63, Math.round(zoneIdx))),
      chokeGroup: Math.max(0, Math.min(7, Math.round(chokeGroup || 0))),
      sliceOp: Math.max(0, Math.min(255, Math.round(sliceOp || 0))),
    });
  }

  public triggerSynthNote(trackId: string, note: SynthNoteTrigger): void {
    const numId = this.getNumericTrackId(trackId);
    const tailMs =
      typeof note.durationSec === 'number' && Number.isFinite(note.durationSec)
        ? Math.max(4000, Math.round((note.durationSec + 3) * 1000))
        : 15000;
    this.wakeForLiveTrigger(tailMs);
    const slideLpf =
      note.lpfHz !== undefined
        ? note.lpfHz
        : typeof note.slide === 'number' && Number.isFinite(note.slide) && Math.abs(note.slide - 0.5) > 0.005
          ? Math.round(250 * Math.pow(18000 / 250, Math.max(0, Math.min(1, note.slide))))
          : undefined;
    const waveCode = encodeSynthWave(note.wave);
    const noteOnPayload: Record<string, unknown> = {
      type: 'synth.noteOn',
      trackId: numId,
      midi: note.midi,
      velocity: note.velocity,
      ...(note.durationSec !== undefined ? { durationSec: note.durationSec } : {}),
      ...(waveCode >= 0 ? { wave: waveCode } : {}),
      ...(slideLpf !== undefined ? { lpfHz: slideLpf } : {}),
      ...(note.hpfHz !== undefined ? { hpfHz: note.hpfHz } : {}),
      ...(note.pan !== undefined ? { pan: note.pan } : {}),
      ...(note.gain !== undefined ? { gain: note.gain } : {}),
      ...(note.reversed ? { reversed: true } : {}),
    };
    const readyNow = this.isTrackInstrumentReady(trackId);
    if (!readyNow) {
      this.enqueuePendingSynthNote(trackId, { kind: 'synth.noteOn', payload: noteOnPayload });
      void this.ensureSynthPlugin(trackId, note.wave)
        .then(() => {
          this.flushPendingSynthNotes(trackId);
        })
        .catch((err) => {
          console.warn('[dsp-host] failed to ensure Synth plugin for triggerSynthNote:', err);
          this.pendingSynthNotes.delete(trackId);
        });
    } else {
      void this.ensureSynthPlugin(trackId, note.wave).catch((err) => {
        console.warn('[dsp-host] failed to ensure Synth plugin for triggerSynthNote:', err);
      });
      this.post(noteOnPayload);
    }
    const hasMpe =
      (typeof note.pitchBend === 'number' && Number.isFinite(note.pitchBend) && Math.abs(note.pitchBend) > 1e-4) ||
      (typeof note.slide === 'number' && Number.isFinite(note.slide) && Math.abs(note.slide - 0.5) > 0.005) ||
      (typeof note.pressure === 'number' && Number.isFinite(note.pressure) && note.pressure > 1e-4);
    if (hasMpe) {
      this.pushNote(trackId, {
        pitch: note.midi,
        velocity: note.velocity,
        isOn: 2,
        pitchBend: note.pitchBend ?? 0,
        slide: note.slide ?? 0.5,
        pressure: note.pressure ?? 0,
        kind: 'synth',
      });
    }
  }

  public releaseSynthNote(trackId: string, midi: number): void {
    const numId = this.getNumericTrackId(trackId);
    const payload: Record<string, unknown> = { type: 'synth.noteOff', trackId: numId, midi };
    if (this.hasPendingSynthMount(trackId) && !this.isTrackInstrumentReady(trackId)) {
      this.enqueuePendingSynthNote(trackId, { kind: 'synth.noteOff', payload });
    } else {
      this.post(payload);
    }
    if (!this.authPlaying) {
      this.scheduleIdleSuspend(3500);
    }
  }

  public scheduleSynthNotes(trackId: string, notes: SynthNoteTrigger[], clear = true): void {
    const numId = this.getNumericTrackId(trackId);
    const existingInst = this.findExistingInstrumentSlot(trackId);
    if (notes.length > 0 && (!existingInst || existingInst.devId.startsWith('__inst_synth_'))) {
      void this.ensureSynthPlugin(trackId, notes[0]?.wave).catch((err) => {
        console.warn('[dsp-host] failed to ensure Synth plugin for scheduleSynthNotes:', err);
      });
    }
    const encoded = notes.map((n) => {
      const bend =
        typeof n.pitchBend === 'number' && Number.isFinite(n.pitchBend)
          ? Math.max(-48, Math.min(48, n.pitchBend))
          : 0;
      const intShift = Math.trunc(bend);
      const effectiveMidi =
        intShift !== 0 ? Math.max(0, Math.min(127, Math.round(n.midi + intShift))) : n.midi;
      const slideLpf =
        n.lpfHz !== undefined
          ? n.lpfHz
          : typeof n.slide === 'number' && Number.isFinite(n.slide) && Math.abs(n.slide - 0.5) > 0.005
            ? Math.round(250 * Math.pow(18000 / 250, Math.max(0, Math.min(1, n.slide))))
            : undefined;
      return {
        ...n,
        midi: effectiveMidi,
        ...(slideLpf !== undefined ? { lpfHz: slideLpf } : {}),
        ...(n.reversed ? { reversed: true } : {}),
        wave: encodeSynthWave(n.wave),
      };
    });
    this.post({ type: 'synth.schedule', trackId: numId, clear, notes: encoded });
  }

  public triggerDrum(trackId: string, hit: DrumHitTrigger): void {
    const numId = this.getNumericTrackId(trackId);
    this.ensureInstrumentDevice(trackId, 'drums');
    this.wakeForLiveTrigger(4000);
    this.post({
      type: 'drum.trigger',
      trackId: numId,
      voice: encodeDrumVoice(hit.voice),
      velocity: hit.velocity,
      ...(hit.pan !== undefined ? { pan: hit.pan } : {}),
      ...(hit.tuneSemi !== undefined ? { tuneSemi: hit.tuneSemi } : {}),
      ...(hit.decayScale !== undefined ? { decayScale: hit.decayScale } : {}),
      ...(hit.durationSec !== undefined && Number.isFinite(hit.durationSec)
        ? { durationSec: Math.max(0, hit.durationSec) }
        : {}),
      ...(hit.reversed ? { reversed: true } : {}),
    });
  }

  public scheduleDrumHits(trackId: string, hits: DrumHitTrigger[], clear = true): void {
    const numId = this.getNumericTrackId(trackId);
    if (hits.length > 0) {
      this.ensureInstrumentDevice(trackId, 'drums');
    }
    const encoded = hits.map((h) => ({
      ...h,
      voice: encodeDrumVoice(h.voice),
      ...(h.durationSec !== undefined && Number.isFinite(h.durationSec)
        ? { durationSec: Math.max(0, h.durationSec) }
        : {}),
      ...(h.reversed ? { reversed: true } : {}),
    }));
    this.post({ type: 'drum.schedule', trackId: numId, clear, hits: encoded });
  }

  public setSamplerZones(
    trackId: string,
    zones: SamplerZoneConfig[],
    deviceId?: string,
  ): void {
    const numId = this.getNumericTrackId(trackId);
    const slotId = deviceId
      ? this.getDeviceSlotId(trackId, deviceId)
      : this.ensureInstrumentDevice(trackId, 'sampler');
    const normalized = zones.slice(0, 64).map((z) => ({
      ...z,
      loopMode:
        typeof z.loopMode === 'number'
          ? Math.max(0, Math.min(2, Math.round(z.loopMode)))
          : z.loopMode === 'pingpong'
            ? 2
            : z.loopMode === 'forward' || z.loopMode === true
              ? 1
              : 0,
    }));
    this.post({ type: 'sampler.zones', trackId: numId, slotId, zones: normalized });
  }

  public triggerSamplerNote(trackId: string, midi: number, velocity = 0.9, pan = 0): void {
    const numId = this.getNumericTrackId(trackId);
    this.ensureInstrumentDevice(trackId, 'sampler');
    this.wakeForLiveTrigger(15000);
    this.post({
      type: 'sampler.noteOn',
      trackId: numId,
      midi: Math.max(0, Math.min(127, Math.round(midi))),
      velocity: Math.max(0.01, Math.min(1, Number.isFinite(velocity) ? velocity : 0.9)),
      pan: Math.max(-1, Math.min(1, Number.isFinite(pan) ? pan : 0)),
    });
  }

  public releaseSamplerNote(trackId: string, midi: number): void {
    const numId = this.getNumericTrackId(trackId);
    this.post({
      type: 'sampler.noteOff',
      trackId: numId,
      midi: Math.max(0, Math.min(127, Math.round(midi))),
    });
    if (!this.authPlaying) {
      this.scheduleIdleSuspend(4000);
    }
  }

  public matchLufs(targetLufs: number): Promise<{ targetLufs: number; gainDb: number }> {
    this.post({ type: 'lufs.match', targetLufs });
    if (!this.workletNode) {
      const current = this.telemetry.lufsIntegrated > -65 ? this.telemetry.lufsIntegrated : -14;
      return Promise.resolve({ targetLufs, gainDb: Number((targetLufs - current).toFixed(2)) });
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const current = this.telemetry.lufsIntegrated > -65 ? this.telemetry.lufsIntegrated : targetLufs;
        resolve({ targetLufs, gainDb: Number((targetLufs - current).toFixed(2)) });
      }, 600);
      this.pendingLufsResolvers.push((res) => {
        clearTimeout(timer);
        resolve(res);
      });
    });
  }

  public requestEqCurve(
    trackId: string,
    deviceId: string,
    points = 128,
  ): Promise<{ freqs: Float32Array; db: Float32Array }> {
    const numId = this.getNumericTrackId(trackId);
    const slotId = this.getDeviceSlotId(trackId, deviceId);
    const reqId = `eq-${++this.reqCounter}`;
    this.post({ type: 'eq.curve.req', trackId: numId, slotId, points, reqId });
    if (!this.workletNode) {
      return Promise.resolve({ freqs: new Float32Array(points), db: new Float32Array(points) });
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingEqCurveResolvers.delete(reqId);
        resolve({ freqs: new Float32Array(points), db: new Float32Array(points) });
      }, 400);
      this.pendingEqCurveResolvers.set(reqId, (res) => {
        clearTimeout(timer);
        resolve(res);
      });
    });
  }

  public setDimSolo(enabled: boolean): void {
    this.dimSoloEnabled = Boolean(enabled);
    this.post({ type: 'engine.dimSolo', enabled: this.dimSoloEnabled });
  }

  public getDimSolo(): boolean {
    return this.dimSoloEnabled;
  }

  public getAudioContextErrorCount(): number {
    return this.audioContextErrorCount;
  }

  // --- Phase 1 Engine Bridges: Render Quality, Chokes, Tempo/Meter, Clip Gain/FX, 16-Aux, VCA, Control Room, Mod Matrix, Pitch Blobs & Aligner ---

  public setRenderQuality(offline: boolean): void {
    this.post({ type: 'engine.renderQuality', offline: Boolean(offline) });
  }

  public setEngineSampleRate(sampleRate: number): void {
    if (!Number.isFinite(sampleRate) || sampleRate < 8000) return;
    this.post({ type: 'engine.sampleRate', sampleRate: Math.round(sampleRate) });
  }

  public setDrumChokeGroup(trackId: string, voice: number, group: number): void {
    const numId = this.getNumericTrackId(trackId);
    const safeVoice = Math.max(0, Math.min(15, Math.round(voice)));
    const safeGroup = Math.max(0, Math.min(7, Math.round(group)));
    this.post({ type: 'drum.chokeGroup', trackId: numId, voice: safeVoice, group: safeGroup });
  }

  public setDrumChokeGroups(trackId: string, groups: readonly number[]): void {
    const numId = this.getNumericTrackId(trackId);
    const ops: Record<string, unknown>[] = [];
    for (let i = 0; i < Math.min(16, groups.length); i++) {
      ops.push({
        type: 'drum.chokeGroup',
        trackId: numId,
        voice: i,
        group: Math.max(0, Math.min(7, Math.round(groups[i] || 0))),
      });
    }
    if (ops.length > 0) this.post({ type: 'batch', ops });
  }

  public setSamplerZoneRoundRobin(
    trackId: string,
    deviceId: string,
    zoneIdx: number,
    rrGroup: number,
    rrIndex: number,
  ): void {
    const numId = this.getNumericTrackId(trackId);
    const slotId = this.getDeviceSlotId(trackId, deviceId);
    this.post({
      type: 'sampler.zone.rr',
      trackId: numId,
      slotId,
      zoneIdx: Math.max(0, Math.min(63, Math.round(zoneIdx))),
      rrGroup: Math.max(0, Math.min(16, Math.round(rrGroup))),
      rrIndex: Math.max(0, Math.min(255, Math.round(rrIndex))),
    });
  }

  public setTempoMap(nodes: readonly TempoNode[]): void {
    this.post({
      type: 'tempo.set',
      nodes: nodes.map((n) => ({
        beat: Math.max(0, Number(n.beat) || 0),
        bpm: Math.max(20, Math.min(360, Number(n.bpm) || 120)),
        curve: Number(n.curve) || 0,
      })),
    });
  }

  public setMeterMap(nodes: readonly MeterNode[]): void {
    this.post({
      type: 'meter.set',
      nodes: nodes.map((m) => ({
        bar: Math.max(0, Math.round(m.bar || 0)),
        num: Math.max(1, Math.round(m.num || 4)),
        den: Math.max(1, Math.round(m.den || 4)),
      })),
    });
  }

  private resolvePlacementIndices(trackId: string, clipId: string): number[] {
    const ids = this.trackPlacementClipIds.get(trackId);
    if (!ids || ids.length === 0) return [0];
    const indices: number[] = [];
    for (let i = 0; i < ids.length; i++) {
      if (ids[i] === clipId) indices.push(i);
    }
    return indices.length > 0 ? indices : [0];
  }

  public setPlacementGainEnvelope(
    trackId: string,
    clipId: string,
    points: readonly ClipGainPoint[],
  ): void {
    const numId = this.getNumericTrackId(trackId);
    const indices = this.resolvePlacementIndices(trackId, clipId);
    const shifts = this.trackPlacementEnvShifts.get(trackId);
    for (const placementIdx of indices) {
      const shiftSec = shifts?.[placementIdx] ?? 0;
      const segPoints = points.length > 0 ? shiftGainEnvelopeForSegment(points, shiftSec) : [];
      this.post({
        type: 'placement.gain.set',
        trackId: numId,
        placementIdx,
        points: segPoints.map((pt) => ({
          relSec: Math.max(0, Number(pt.relSec) || 0),
          gainDb: Math.max(-60, Math.min(24, Number(pt.gainDb) || 0)),
          curve: Number(pt.curve) || 0,
        })),
      });
    }
  }

  public addPlacementFx(trackId: string, clipId: string, slotId: number, kind: DeviceKind): void {
    const numId = this.getNumericTrackId(trackId);
    const kindCode = DEVICE_KIND_MAP[kind as keyof typeof DEVICE_KIND_MAP] ?? 0;
    if (!kindCode) return;
    for (const placementIdx of this.resolvePlacementIndices(trackId, clipId)) {
      this.post({
        type: 'placement.fx.add',
        trackId: numId,
        placementIdx,
        slotId: slotId >>> 0,
        kind: kindCode,
      });
    }
  }

  public removePlacementFx(trackId: string, clipId: string, slotId: number): void {
    const numId = this.getNumericTrackId(trackId);
    for (const placementIdx of this.resolvePlacementIndices(trackId, clipId)) {
      this.post({
        type: 'placement.fx.remove',
        trackId: numId,
        placementIdx,
        slotId: slotId >>> 0,
      });
    }
  }

  public setPlacementFxParam(
    trackId: string,
    clipId: string,
    slotId: number,
    paramId: number,
    value: number,
  ): void {
    const numId = this.getNumericTrackId(trackId);
    for (const placementIdx of this.resolvePlacementIndices(trackId, clipId)) {
      this.post({
        type: 'placement.fx.param',
        trackId: numId,
        placementIdx,
        slotId: slotId >>> 0,
        paramId: paramId >>> 0,
        value: Number.isFinite(value) ? value : 0,
      });
    }
  }

  public setAuxBus(auxIdx: number, trackId: string | null): void {
    this.post({
      type: 'aux.setBus',
      auxIdx: Math.max(0, Math.min(15, Math.round(auxIdx))),
      trackId: trackId ? this.getNumericTrackId(trackId) : -1,
    });
  }

  public setTrackSend(trackId: string, send: SendSlot): void {
    const numId = this.getNumericTrackId(trackId);
    const auxIdx = Math.max(0, Math.min(15, Math.round(send.auxIdx)));
    const clampedGain = Math.max(0, Math.min(2, Number(send.gain) || 0));
    const tap =
      send.tap !== undefined
        ? (SEND_TAP_MAP[send.tap as keyof typeof SEND_TAP_MAP] ?? 2)
        : 2;
    let sends = this.trackUserSends.get(trackId);
    if (!sends) {
      sends = new Map<number, SendSlot>();
      this.trackUserSends.set(trackId, sends);
    }
    sends.set(auxIdx, { ...send, auxIdx, gain: clampedGain });
    this.post({
      type: 'track.send',
      trackId: numId,
      auxIdx,
      gain: this.abCompareActive ? 0 : clampedGain,
      pan: Math.max(-1, Math.min(1, Number(send.pan) || 0)),
      tap,
      followPan: send.followPan !== false,
      muted: Boolean(send.muted),
    });
  }

  public setTrackVca(trackId: string, vcaIdx: number | null): void {
    const numId = this.getNumericTrackId(trackId);
    this.post({
      type: 'track.vca',
      trackId: numId,
      vcaIdx: vcaIdx === null || vcaIdx < 0 ? -1 : Math.min(15, Math.round(vcaIdx)),
    });
  }

  public setVcaGain(vcaIdx: number, gain: number): void {
    this.post({
      type: 'vca.gain',
      vcaIdx: Math.max(0, Math.min(15, Math.round(vcaIdx))),
      gain: Math.max(0, Math.min(2.5, Number.isFinite(gain) ? gain : 1.0)),
    });
  }

  public setVcaMute(vcaIdx: number, muted: boolean): void {
    this.post({
      type: 'vca.mute',
      vcaIdx: Math.max(0, Math.min(15, Math.round(vcaIdx))),
      muted: Boolean(muted),
    });
  }

  public setVcaSolo(vcaIdx: number, solo: boolean): void {
    this.post({
      type: 'vca.solo',
      vcaIdx: Math.max(0, Math.min(15, Math.round(vcaIdx))),
      solo: Boolean(solo),
    });
  }

  public setTrackSoloSafe(trackId: string, enabled: boolean): void {
    const numId = this.getNumericTrackId(trackId);
    this.post({
      type: 'track.soloSafe',
      trackId: numId,
      enabled: Boolean(enabled),
    });
  }

  public setTrackAbMatch(trackId: string, enabled: boolean): void {
    const numId = this.getNumericTrackId(trackId);
    this.post({
      type: 'track.abMatch',
      trackId: numId,
      mode: enabled ? 1 : 0,
    });
  }

  public setMonitorState(state: Partial<ControlRoomState>): void {
    const checkMode =
      state.checkMode !== undefined
        ? (MONITOR_CHECK_MAP[state.checkMode] ?? 0)
        : 0;
    const dimDb = Math.max(
      -30,
      Math.min(-3, Number.isFinite(state.dimDb) ? state.dimDb! : -12),
    );
    const monitorLevelDb = Math.max(
      -60,
      Math.min(6, Number.isFinite(state.monitorLevelDb) ? state.monitorLevelDb! : 0),
    );
    this.post({
      type: 'monitor.state',
      refClipId: state.refClipId !== undefined ? state.refClipId : -1,
      refActive: Boolean(state.refActive),
      refGainDb: Number.isFinite(state.refGainDb) ? state.refGainDb : 0,
      checkMode,
      crossfeed: Math.max(0, Math.min(1, Number(state.crossfeed) || 0)),
      dim: Boolean(state.dim),
      dimDb,
      monitorLevelDb,
      refDelta: Boolean(state.refDelta),
    });
    if (state.talkbackDim !== undefined) {
      this.setMonitorTalkbackDim(Boolean(state.talkbackDim));
    }
    if (state.muted !== undefined) {
      this.setMonitorMute(Boolean(state.muted));
    }
    if (Array.isArray(state.calBands)) {
      for (const band of expandCalBandsForMonitor(state.calBands)) {
        this.setMonitorCalBand(band.band, band.freq, band.gainDb, band.q);
      }
    }
  }

  public setMonitorCalBand(band: number, freq: number, gainDb: number, q: number): void {
    this.post({
      type: 'monitor.calBand',
      band: Math.max(0, Math.min(MONITOR_CAL_BAND_COUNT - 1, Math.round(band))),
      freq: Math.max(20, Math.min(20000, Number(freq) || 1000)),
      gainDb: Math.max(-24, Math.min(24, Number(gainDb) || 0)),
      q: Math.max(0.1, Math.min(18, Number(q) || 1.0)),
    });
  }

  public setMonitorTalkbackDim(enabled: boolean): void {
    this.post({ type: 'monitor.talkbackDim', enabled: Boolean(enabled) });
  }

  public setMonitorMute(muted: boolean): void {
    this.post({ type: 'monitor.mute', muted: Boolean(muted) });
  }

  public clearGlobalMods(): void {
    this.post({ type: 'mod.clear' });
  }

  public setGlobalModSource(src: GlobalModSource): void {
    const kind = MOD_SOURCE_KIND_MAP[src.kind as keyof typeof MOD_SOURCE_KIND_MAP] ?? 0;
    this.post({
      type: 'mod.source',
      id: Math.max(0, Math.min(31, Math.round(src.id))),
      kind,
      p0: Number(src.p0) || 0,
      p1: Number(src.p1) || 0,
      p2: Number(src.p2) || 0,
      p3: Number(src.p3) || 0,
    });
  }

  public addGlobalModRoute(route: GlobalModRoute, deviceKind?: DeviceKind): void {
    const targetTrack = this.getNumericTrackId(route.targetTrackId);
    const targetSlot = this.getDeviceSlotId(route.targetTrackId, route.targetDeviceId);
    const targetParam =
      typeof route.targetParam === 'number'
        ? route.targetParam
        : (resolveDeviceParamId(
            deviceKind ??
              ((this.addedDeviceSlots.get(`${route.targetTrackId}:${route.targetDeviceId}`) as DeviceKind) ||
                'eq'),
            route.targetParam,
          ) ?? 0);
    this.post({
      type: 'mod.route',
      srcId: Math.max(0, Math.min(31, Math.round(route.srcId))),
      targetTrack,
      targetSlot,
      targetParam,
      depth: Number(route.depth) || 0,
      bipolar: Boolean(route.bipolar),
      ...(route.curve !== undefined && Number.isFinite(route.curve) ? { curve: Number(route.curve) } : {}),
    });
  }

  public feedModGesture(id: number, value: number): void {
    this.post({
      type: 'mod.gesture',
      id: Math.max(0, Math.min(31, Math.round(id))),
      value: Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0)),
    });
  }

  public setModMacro(id: number, value: number): void {
    this.post({
      type: 'mod.macro',
      id: Math.max(0, Math.min(7, Math.round(id))),
      value: Math.max(0, Math.min(1, Number(value) || 0)),
    });
  }

  public setBounceDither(
    bitDepth: 0 | 16 | 24,
    shape: 'tpdf' | 'shaped' | 'none' = 'tpdf',
    maxTailSec = 0,
  ): void {
    this.post({
      type: 'bounce.dither',
      bitDepth,
      shape: DITHER_SHAPE_MAP[shape] ?? 1,
      maxTailSec: Math.max(0, Number(maxTailSec) || 0),
    });
  }

  public analyzePitchBlobs(clipKey: string): Promise<PitchBlob[]> {
    const meta = this.uploadedClipMeta.get(clipKey);
    if (!meta || !this.workletNode) return Promise.resolve([]);
    const reqId = `blobs-an-${++this.reqCounter}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingBlobsAnalyzeResolvers.delete(reqId);
        resolve([]);
      }, 4000);
      this.pendingBlobsAnalyzeResolvers.set(reqId, (blobs) => {
        clearTimeout(timer);
        resolve(blobs);
      });
      this.post({ type: 'blobs.analyze', reqId, clipId: meta.clipId });
    });
  }

  public setPitchBlobs(
    trackId: string,
    deviceId: string,
    blobs: readonly PitchBlob[],
  ): Promise<boolean> {
    const numId = this.getNumericTrackId(trackId);
    const slotId = this.getDeviceSlotId(trackId, deviceId);
    if (!this.workletNode) {
      this.post({ type: 'blobs.setList', trackId: numId, slotId, blobs });
      return Promise.resolve(true);
    }
    const reqId = `blobs-set-${++this.reqCounter}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingBlobsDoneResolvers.delete(reqId);
        resolve(false);
      }, 2000);
      this.pendingBlobsDoneResolvers.set(reqId, (ok) => {
        clearTimeout(timer);
        resolve(ok);
      });
      this.post({ type: 'blobs.setList', reqId, trackId: numId, slotId, blobs });
    });
  }

  public resynthPitchBlobs(
    srcClipKey: string,
    dstClipKey: string,
    blobs: readonly PitchBlob[],
  ): Promise<boolean> {
    const srcMeta = this.uploadedClipMeta.get(srcClipKey);
    const dstMeta = this.uploadedClipMeta.get(dstClipKey);
    if (!srcMeta || !dstMeta || !this.workletNode) return Promise.resolve(false);
    const reqId = `blobs-res-${++this.reqCounter}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingBlobsDoneResolvers.delete(reqId);
        resolve(false);
      }, 6000);
      this.pendingBlobsDoneResolvers.set(reqId, (ok) => {
        clearTimeout(timer);
        resolve(ok);
      });
      this.post({
        type: 'blobs.resynth',
        reqId,
        srcClipId: srcMeta.clipId,
        dstClipId: dstMeta.clipId,
        blobs,
      });
    });
  }

  public alignPhase(
    refClipKey: string,
    tgtClipKey: string,
    maxLagSec = 0.05,
  ): Promise<{ delaySamples: number; correlation: number; invertPolarity: boolean }> {
    const refMeta = this.uploadedClipMeta.get(refClipKey);
    const tgtMeta = this.uploadedClipMeta.get(tgtClipKey);
    if (!refMeta || !tgtMeta || !this.workletNode) {
      return Promise.resolve({ delaySamples: 0, correlation: 1, invertPolarity: false });
    }
    const reqId = `align-ph-${++this.reqCounter}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingAlignPhaseResolvers.delete(reqId);
        resolve({ delaySamples: 0, correlation: 0, invertPolarity: false });
      }, 4000);
      this.pendingAlignPhaseResolvers.set(reqId, (res) => {
        clearTimeout(timer);
        resolve(res);
      });
      this.post({
        type: 'align.phase',
        reqId,
        refClipId: refMeta.clipId,
        tgtClipId: tgtMeta.clipId,
        maxLagSec,
      });
    });
  }

  public alignVocalDtw(
    refClipKey: string,
    tgtClipKey: string,
    opts?: { tightness?: number; applyTrackId?: string; applyClipId?: string },
  ): Promise<Array<{ sourceSec: number; targetSec: number }>> {
    const refMeta = this.uploadedClipMeta.get(refClipKey);
    const tgtMeta = this.uploadedClipMeta.get(tgtClipKey);
    if (!refMeta || !tgtMeta || !this.workletNode) return Promise.resolve([]);
    const reqId = `align-dtw-${++this.reqCounter}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingAlignDtwResolvers.delete(reqId);
        resolve([]);
      }, 6000);
      this.pendingAlignDtwResolvers.set(reqId, (pins) => {
        clearTimeout(timer);
        resolve(pins);
      });
      this.post({
        type: 'align.dtw',
        reqId,
        refClipId: refMeta.clipId,
        tgtClipId: tgtMeta.clipId,
        tightness: opts?.tightness ?? 0.85,
        ...(opts?.applyTrackId
          ? {
              applyTrackId: this.getNumericTrackId(opts.applyTrackId),
              applyPlacementIdx: opts.applyClipId
                ? this.resolvePlacementIndices(opts.applyTrackId, opts.applyClipId)[0]
                : 0,
            }
          : {}),
      });
    });
  }

  public applyVocalAlign(trackId: string, clipId: string): void {
    const numId = this.getNumericTrackId(trackId);
    for (const placementIdx of this.resolvePlacementIndices(trackId, clipId)) {
      this.post({ type: 'align.apply', trackId: numId, placementIdx });
    }
  }

  public reset(): void {
    const seq = ++this.transportSeq;
    this.clipGeneration += 1;
    this.pendingChunkUploads.clear();
    this.cancelIdleSuspend();
    this.cancelUiFlush();
    this.authPlaying = false;
    this.authPlayheadSec = 0;
    this.authAnchorMs = nowMs();
    this.loopEnabled = false;
    this.uploadedClipMeta.clear();
    this.deviceSlotIds.clear();
    this.slotIdToIdentity.clear();
    this.addedDeviceSlots.clear();
    this.lastTrackDeviceOrder.clear();
    this.masterUserDeviceIds = [];
    this.slotUserBypassed.clear();
    this.trackUserStripFx.clear();
    this.trackUserSends.clear();
    this.activeModRouteSlots.clear();
    this.activeModSourceSlots.clear();
    this.loadedReverbIrSig.clear();
    this.instrumentWclapKeys.clear();
    this.devicePluginIds.clear();
    this.orbitWclapTracks.clear();
    this.desiredSpatial.clear();
    this.desiredSpatialOrbSig.clear();
    this.mountedBuiltinSlots.clear();
    this.pendingBuiltinMounts.clear();
    this.readyExternalSlots.clear();
    const hadLatencies = this.externalSlotLatencySamples.size > 0;
    this.externalSlotLatencySamples.clear();
    this.externalSlotTailSamples.clear();
    this.retrospectiveCaptureArmed = false;
    if (hadLatencies) {
      this.notifySlotLatencyListeners();
    }
    this.pendingSynthNotes.clear();
    this.pendingHrirResolvers.clear();
    this.pendingWeightsResolvers.clear();
    this.pendingWebviewReceiveResolvers.clear();
    this.pendingWebviewResourceResolvers.clear();
    this.auxATrackId = null;
    this.auxBTrackId = null;
    this.abCompareActive = false;
    this.dimSoloEnabled = false;
    this.trackIdToNum.clear();
    this.trackIdToNum.set('master', 0);
    this.numToTrackId.clear();
    this.numToTrackId.set(0, 'master');
    this.nextTrackNum = 1;
    this.nextClipId = 1;
    this.nextSlotId = 1;
    this.trackPlacementClipIds.clear();
    this.trackPlacementEnvShifts.clear();
    this.trackErbMasking.clear();
    this.armedTrackIds.clear();
    this.activeRecording = false;
    this.pendingOps = [];
    this.telemetry = createInitialTelemetry();
    if (this.workletNode) {
      this.post({ type: 'engine.reset', seq });
    }
    this.dirtyTelemetry = true;
    this.dirtyTime = true;
    this.scheduleUiFlush();
  }
}

export interface DrumResynthModel {
  pitchHz: Float32Array;
  partials: Array<{ freqHz: number; amp: number; decaySec: number }>;
  noiseEnv: Float32Array;
}

/**
 * Deterministic off-RT Rust/WASM drum resynthesis analyzer (`resynth_analyze_clip`):
 * extracts 16 pitch knots, 32 modal partials `[freqHz, amp, decaySec]`, and 8 HF noise knots.
 */
export async function analyzeDrumResynthBuffer(
  samples: Float32Array,
  sampleRate = 48000,
  wasmSource?: BufferSource | URL | string,
): Promise<DrumResynthModel> {
  const empty: DrumResynthModel = {
    pitchHz: new Float32Array(16),
    partials: [],
    noiseEnv: new Float32Array(8),
  };
  if (!samples || samples.length < 64) return empty;
  const wasm = await instantiateEngine(wasmSource ?? WASM_URL);
  const sr = Math.max(8000, Number.isFinite(sampleRate) ? sampleRate : 48000);
  wasm.engine_init(sr);
  const frames = Math.min(samples.length, Math.round(sr * 4));
  const clipId = 1;
  wasm.clip_begin(clipId, 1, frames, sr);
  const transferLen = wasm.get_transfer_len();
  let offset = 0;
  while (offset < frames) {
    const count = Math.min(transferLen, frames - offset);
    const ptr = wasm.get_transfer_ptr();
    new Float32Array(wasm.memory.buffer, ptr, count).set(samples.subarray(offset, offset + count));
    wasm.clip_write_chunk(clipId, 0, offset, count);
    offset += count;
  }
  const ok = typeof wasm.resynth_analyze_clip === 'function' ? wasm.resynth_analyze_clip(clipId) : 0;
  if (!ok || typeof wasm.resynth_get_ptr !== 'function' || typeof wasm.resynth_get_len !== 'function') {
    return empty;
  }
  const len = wasm.resynth_get_len() >>> 0;
  const ptr = wasm.resynth_get_ptr() >>> 0;
  if (len < 120 || ptr === 0) return empty;
  const raw = new Float32Array(wasm.memory.buffer, ptr, len);
  const pitchHz = new Float32Array(16);
  pitchHz.set(raw.subarray(0, 16));
  const partials: Array<{ freqHz: number; amp: number; decaySec: number }> = [];
  for (let i = 0; i < 32; i++) {
    const base = 16 + i * 3;
    const freqHz = raw[base];
    const amp = raw[base + 1];
    const decaySec = raw[base + 2];
    if (freqHz > 0 && amp > 0) {
      partials.push({ freqHz, amp, decaySec });
    }
  }
  const noiseEnv = new Float32Array(8);
  noiseEnv.set(raw.subarray(112, 120));
  return { pitchHz, partials, noiseEnv };
}

export interface EqInstanceSummary {
  trackId: string;
  trackName: string;
  color: string;
  deviceId: string;
  deviceName: string;
  enabled: boolean;
  bandsActive: number;
  peakDb: number;
  grDb: number;
}

/**
 * Collects live cross-instance EQ/dynamics strips across all tracks in deterministic order
 * paired with real-time track meter telemetry (`dspHost.getTelemetry()`).
 */
export function collectEqInstanceList(tracks: readonly DAWTrack[]): EqInstanceSummary[] {
  const telemetry = dspHost.getTelemetry();
  const out: EqInstanceSummary[] = [];
  for (const track of tracks) {
    const meter = telemetry.trackMeters[track.id];
    for (const dev of track.devices ?? []) {
      if (dev.kind !== 'eq' && dev.kind !== 'comp' && dev.kind !== 'limiter' && dev.kind !== 'clipper') {
        continue;
      }
      let bandsActive = 0;
      if (dev.kind === 'eq') {
        for (let b = 1; b <= 24; b++) {
          const g = Number(dev.params?.[`b${b}Gain`] ?? 0);
          const en = dev.params?.[`b${b}Enabled`];
          if ((en !== false && en !== 0) && Math.abs(g) > 0.05) {
            bandsActive += 1;
          }
        }
      }
      out.push({
        trackId: track.id,
        trackName: track.name,
        color: track.color,
        deviceId: dev.id,
        deviceName: dev.name,
        enabled: Boolean(dev.enabled && !dev.bypassed),
        bandsActive,
        peakDb: meter?.peakDb ?? -96,
        grDb: meter?.grDb ?? 0,
      });
    }
  }
  return out;
}

export const dspHost = new DspHost();
audioLogger.bindHostLifecycle((active) => dspHost.setLoggerActive(active));
