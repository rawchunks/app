/**
 * Single-Path 64-Bit Rust/WASM Engine Host (`host.ts`)
 * Loads `@rawchunks/dsp` worklet (`processor 'dsp'`) + `engine.wasm` with ZERO COOP/COEP headers,
 * ZERO `clipPcmMirror` JS full-song clones, strict clip upload deduplication (`uploadedClipMeta`),
 * chunked 512KB clip streaming, monotonic `transportSeq` acks, and demand-driven <=60Hz/0Hz telemetry.
 */

import {
  ORBIT_PLUGIN_ID,
  SYNTH_PLUGIN_ID,
  encodeSynthWave,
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
  type SamplerZone,
  type SendSlot,
  type Spatial,
  type Telemetry,
  type TempoNode,
  type TrackMonitorMode,
  type TrackTelemetry,
} from './types';
import type {
  ClapCapabilities,
  ClapNoteEventPayload,
  ClapNotePortsMeta,
} from './wclap';
import {
  AUTOMATION_VOLUME_MAX,
  CLIP_CHUNK_SAMPLES,
  COMP_MODE_MAP,
  DELAY_DIV_MAP,
  DEVICE_KIND_MAP,
  DITHER_SHAPE_MAP,
  DRUM_OUT_BUS_MAP,
  DRUM_VOICE_MAP,
  EQ_CHANNEL_MODE_MAP,
  ERB_BANDS,
  ERB_BUFFER_LEN,
  ERB_TRACK_STRIDE,
  EXCITER_DEFAULTS,
  FADE_CURVE_MAP,
  FILTER_KIND_MAP,
  FILTER_MODE_MAP,
  KIT_MODE_MAP,
  MOD_MODE_MAP,
  MOD_SHAPE_MAP,
  MOD_SOURCE_KIND_MAP,
  MONITOR_CHECK_MAP,
  MONITOR_MODE_MAP,
  OS_MODE_MAP,
  PROCESSOR_NAME,
  REVERB_MODE_MAP,
  SAMPLER_MODE_MAP,
  SAT_MODE_MAP,
  SCALE_MASK_MAP,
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
  resolveDeviceParamId,
  scaleAutomationPoint,
  volumeToAutomationNorm,
} from '@rawchunks/dsp';
import { audioLogger } from './logger';
import { WorkletTransport, type TransportMode } from './port';

export {
  AUTOMATION_VOLUME_MAX,
  CLIP_CHUNK_SAMPLES,
  COMP_MODE_MAP,
  DELAY_DIV_MAP,
  DEVICE_KIND_MAP,
  DITHER_SHAPE_MAP,
  DRUM_OUT_BUS_MAP,
  DRUM_VOICE_MAP,
  EQ_CHANNEL_MODE_MAP,
  ERB_BANDS,
  ERB_BUFFER_LEN,
  ERB_TRACK_STRIDE,
  EXCITER_DEFAULTS,
  FADE_CURVE_MAP,
  FILTER_KIND_MAP,
  FILTER_MODE_MAP,
  KIT_MODE_MAP,
  MOD_MODE_MAP,
  MOD_SHAPE_MAP,
  MOD_SOURCE_KIND_MAP,
  MONITOR_CHECK_MAP,
  MONITOR_MODE_MAP,
  OS_MODE_MAP,
  PROCESSOR_NAME,
  REVERB_MODE_MAP,
  SAMPLER_MODE_MAP,
  SAT_MODE_MAP,
  SCALE_MASK_MAP,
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
    hpfHz: { min: 20, max: 1000 },
    hpf: { min: 20, max: 1000 },
    outputDb: { min: -24, max: 24 },
    outputGainDb: { min: -24, max: 24 },
    low: { min: -24, max: 24 },
    mid: { min: -24, max: 24 },
    high: { min: -24, max: 24 },
  },
  comp: {
    threshold: { min: -60, max: 0 },
    thresholdDb: { min: -60, max: 0 },
    ratio: { min: 1, max: 20 },
    attack: { min: 0.0001, max: 0.2 },
    attackSec: { min: 0.0001, max: 0.2 },
    attackMs: { min: 0.1, max: 200 },
    release: { min: 0.01, max: 2.0 },
    releaseSec: { min: 0.01, max: 2.0 },
    releaseMs: { min: 10, max: 2000 },
    knee: { min: 0, max: 24 },
    kneeDb: { min: 0, max: 24 },
    makeup: { min: -12, max: 24 },
    makeupDb: { min: -12, max: 24 },
    scHpfHz: { min: 20, max: 500 },
    sidechainHpf: { min: 20, max: 500 },
    mix: { min: 0, max: 1 },
    wet: { min: 0, max: 1 },
    lookaheadMs: { min: 0, max: 10 },
    lookahead: { min: 0, max: 10 },
  },
  limiter: {
    ceiling: { min: -12, max: 0 },
    ceilingDb: { min: -12, max: 0 },
    ceilDb: { min: -12, max: 0 },
    drive: { min: 0, max: 24 },
    driveDb: { min: 0, max: 24 },
    release: { min: 0.01, max: 1.0 },
    releaseSec: { min: 0.01, max: 1.0 },
    releaseMs: { min: 10, max: 1000 },
    lookaheadMs: { min: 0, max: 10 },
    lookahead: { min: 0, max: 10 },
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
  },
  reverb: {
    decay: { min: 0.1, max: 20 },
    decaySec: { min: 0.1, max: 20 },
    wet: { min: 0, max: 1 },
    mix: { min: 0, max: 1 },
    damping: { min: 0, max: 1 },
    dampHz: { min: 600, max: 18000 },
    preDelayMs: { min: 0, max: 200 },
    predelayMs: { min: 0, max: 200 },
    preDelay: { min: 0, max: 200 },
    size: { min: 0.2, max: 2.0 },
    width: { min: 0, max: 2 },
    shimmer: { min: 0, max: 1 },
    duck: { min: 0, max: 1 },
    density: { min: 0, max: 1 },
    modDepth: { min: 0, max: 1 },
    mod: { min: 0, max: 1 },
    modulation: { min: 0, max: 1 },
  },
  delay: {
    time: { min: 0.001, max: 2.0 },
    timeSec: { min: 0.001, max: 2.0 },
    timeMs: { min: 1, max: 2000 },
    feedback: { min: 0, max: 0.95 },
    wet: { min: 0, max: 1 },
    mix: { min: 0, max: 1 },
    hpfHz: { min: 20, max: 2000 },
    hpf: { min: 20, max: 2000 },
    lpfHz: { min: 500, max: 20000 },
    lpf: { min: 500, max: 20000 },
    filterHz: { min: 500, max: 20000 },
    spread: { min: 0, max: 1 },
    duck: { min: 0, max: 1 },
  },
  saturator: {
    drive: { min: 0, max: 1 },
    wet: { min: 0, max: 1 },
    mix: { min: 0, max: 1 },
    bias: { min: -1, max: 1 },
    tone: { min: 0, max: 1 },
    toneHz: { min: 1200, max: 18000 },
    output: { min: -24, max: 12 },
    outputDb: { min: -24, max: 12 },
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
  },
  filter: {
    cutoff: { min: 20, max: 20000 },
    freq: { min: 20, max: 20000 },
    resonance: { min: 0.1, max: 18 },
    q: { min: 0.1, max: 18 },
    drive: { min: 0, max: 1 },
    wet: { min: 0, max: 1 },
    mix: { min: 0, max: 1 },
  },
  pitch: {
    semitones: { min: -24, max: 24 },
    pitch: { min: -24, max: 24 },
    cents: { min: -100, max: 100 },
    fine: { min: -100, max: 100 },
    formant: { min: -12, max: 12 },
    wet: { min: 0, max: 1 },
    mix: { min: 0, max: 1 },
    retuneSpeed: { min: 0, max: 1 },
    retune: { min: 0, max: 1 },
    humanize: { min: 0, max: 1 },
  },
  modulator: {
    rate: { min: 0.05, max: 20 },
    rateHz: { min: 0.05, max: 20 },
    depth: { min: 0, max: 1 },
    wet: { min: 0, max: 1 },
    mix: { min: 0, max: 1 },
    phase: { min: 0, max: 360 },
    phaseDeg: { min: 0, max: 360 },
    modAmount: { min: -1, max: 1 },
  },
  sculpt: {
    crest: { min: -1, max: 1 },
    texture: { min: 0, max: 1 },
    drive: { min: 0, max: 1 },
    mix: { min: 0, max: 1 },
    wet: { min: 0, max: 1 },
  },
  drums: {
    tune: { min: -24, max: 24 },
    tuneSemi: { min: -24, max: 24 },
    decay: { min: 0.1, max: 3 },
    decayScale: { min: 0.1, max: 3 },
    drive: { min: 0, max: 1 },
    gain: { min: 0, max: 2 },
    punch: { min: 0, max: 1 },
    tone: { min: 0, max: 1 },
    swing: { min: 0, max: 0.5 },
  },
  sampler: {
    attack: { min: 0.001, max: 4 },
    decay: { min: 0.001, max: 4 },
    sustain: { min: 0, max: 1 },
    release: { min: 0.001, max: 6 },
    cutoff: { min: 20, max: 20000 },
    resonance: { min: 0.1, max: 18 },
    gain: { min: 0, max: 2 },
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

export function getDeviceParamRange(
  kind: DeviceKind | 'spatial' | undefined,
  paramKey: string,
): ParamRange | null {
  if (!kind || !paramKey) return null;
  if (kind === 'spatial') {
    return SPATIAL_PARAM_RANGES[paramKey] ?? null;
  }
  if (kind === 'eq' && paramKey.length >= 3) {
    const c0 = paramKey.charCodeAt(0);
    const c1 = paramKey.charCodeAt(1);
    if ((c0 === 98 || c0 === 66) && c1 >= 49 && c1 <= 56) {
      const field = paramKey.slice(2).toLowerCase();
      if (field === 'freq') return { min: 20, max: 20000 };
      if (field === 'gain' || field === 'dynrange') return { min: -24, max: 24 };
      if (field === 'q') return { min: 0.1, max: 18 };
      if (field === 'dynthreshold') return { min: -60, max: 0 };
    }
  }
  if (kind === 'drums') {
    if (paramKey.startsWith('voicePitch')) return { min: -12, max: 12 };
    if (paramKey.startsWith('voiceDecay')) return { min: 0.1, max: 2 };
    if (paramKey.startsWith('voicePan')) return { min: -1, max: 1 };
    if (paramKey.startsWith('voiceOut')) return { min: -1, max: 15 };
    if (paramKey.startsWith('choke')) return { min: 0, max: 7 };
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
): number {
  if (!Number.isFinite(rawValue)) return 0.5;
  const range = getDeviceParamRange(kind, paramKey);
  if (!range || range.max <= range.min) {
    return Math.max(0, Math.min(1, rawValue));
  }
  return Math.max(0, Math.min(1, (rawValue - range.min) / (range.max - range.min)));
}

export function scaleDeviceAutomationPoint(
  kind: DeviceKind | 'spatial' | undefined,
  paramKey: string,
  normValue: number,
  trimOffset = 0,
): number {
  const safeNorm = Number.isFinite(normValue) ? normValue : 0;
  const range = getDeviceParamRange(kind, paramKey);
  if (!range || range.max <= range.min) {
    return safeNorm + trimOffset;
  }
  const clamped = Math.max(0, Math.min(1, safeNorm + trimOffset));
  return range.min + clamped * (range.max - range.min);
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
  bypassed: boolean;
  params?: Record<string, number>;
  detectedHz?: number;
  cents?: number;
  confidence?: number;
  strobe?: number;
  erbDelta?: Float32Array | number[];
  vocoderBands?: Float32Array | number[];
}

export const PROCESSOR_NAME = 'dsp';
export const WORKLET_URL = '/dsp/worklet.js';
export const WASM_URL = '/dsp/engine.wasm';
export const TELEMETRY_FLOATS = 664;
export const SPECTRUM_BINS = 128;
export const AUTHORITATIVE_TRANSPORT_WINDOW_MS = 600;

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
}

export interface DrumHitTrigger {
  voice: string;
  velocity: number;
  pan?: number;
  tuneSemi?: number;
  decayScale?: number;
  startSec?: number;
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
  loopMode?: boolean;
  gainDb?: number;
  pan?: number;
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

const SYNTH_WAVE_MAP: Record<string, number> = {
  sawtooth: 0,
  saw: 0,
  bass: 0,
  square: 1,
  pulse: 1,
  triangle: 2,
  tri: 2,
  sine: 3,
  sub: 3,
  supersaw: 4,
  pad: 4,
  lead: 4,
  rhodes: 5,
  fm: 5,
  ep: 5,
  piano: 5,
  keys: 5,
  pluck: 5,
};

export function encodeSynthWave(wave?: string | number): number {
  if (typeof wave === 'number' && Number.isFinite(wave)) return Math.round(wave);
  if (typeof wave !== 'string' || !wave.trim()) return -1;
  return SYNTH_WAVE_MAP[wave.trim().toLowerCase()] ?? 0;
}

const DRUM_VOICE_MAP: Record<string, number> = {
  bd: 0,
  kick: 0,
  sd: 1,
  snare: 1,
  hh: 2,
  ch: 2,
  hat: 2,
  hihat: 2,
  oh: 3,
  openhat: 3,
  cp: 4,
  clap: 4,
  rim: 5,
  rimshot: 5,
  lt: 6,
  lowtom: 6,
  tom: 6,
  mt: 7,
  midtom: 7,
  ht: 8,
  hightom: 8,
  rd: 9,
  ride: 9,
  cr: 10,
  crash: 10,
  cy: 10,
  cb: 11,
  cowbell: 11,
  cl: 12,
  clave: 12,
  sh: 13,
  shaker: 13,
  perc: 14,
  pc: 14,
  sub: 15,
  '808': 15,
  boom: 15,
};

export function encodeDrumVoice(voice: string | number): number {
  if (typeof voice === 'number' && Number.isFinite(voice)) return Math.max(0, Math.min(15, Math.round(voice)));
  if (typeof voice !== 'string') return 0;
  return DRUM_VOICE_MAP[voice.trim().toLowerCase()] ?? 0;
}

const FILTER_KIND_MAP: Record<string, number> = {
  peaking: 0,
  bell: 0,
  lowshelf: 1,
  highshelf: 2,
  highpass: 3,
  hp: 3,
  lowpass: 4,
  lp: 4,
  notch: 5,
  bandpass: 6,
  bp: 6,
};

const COMP_MODE_MAP: Record<string, number> = { vca: 0, fet: 1, opto: 2, bus: 3 };
const SAT_MODE_MAP: Record<string, number> = { soft: 0, tape: 1, tube: 2, fold: 3, bitcrush: 4, diode: 5 };
const MOD_MODE_MAP: Record<string, number> = { chorus: 0, flanger: 1, phaser: 2, tremolo: 3, autopan: 4, lfo: 5 };
const MOD_SHAPE_MAP: Record<string, number> = { sine: 0, triangle: 1, saw: 2, sawtooth: 2, square: 3, random: 4, snh: 5 };
const FILTER_MODE_MAP: Record<string, number> = { lowpass: 0, lp: 0, highpass: 1, hp: 1, bandpass: 2, bp: 2, notch: 3 };
const KIT_MODE_MAP: Record<string, number> = { '808': 0, '909': 1, acoustic: 2 };
const DELAY_DIV_MAP: Record<string, number> = {
  '1/1': 0, '1/2d': 1, '1/2': 2, '1/2t': 3, '1/4d': 4, '1/4': 5, '1/4t': 6, '1/8d': 7,
  '1/8': 8, '1/8t': 9, '1/16d': 10, '1/16': 11, '1/16t': 12, '1/32': 13,
};

function toNum(v: number | string | boolean, map?: Record<string, number>): number {
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  const k = v.trim().toLowerCase();
  if (map && k in map) return map[k];
  const parsed = Number(v);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Translates high-level Device params into the exact numeric `param_id -> f64` table
 * expected by `app/dsp/src/devices/*.rs` via `worklet.js` (`device.params`).
 * Already-numeric keys (e.g. from `/dsp/shelf.json` `defaults`) pass through verbatim.
 */
export function encodeDeviceParams(
  kind: DeviceKind,
  params: Record<string, number | string | boolean>,
): Record<number, number> {
  const out: Record<number, number> = {};
  for (const [key, raw] of Object.entries(params)) {
    if (/^\d+$/.test(key)) {
      out[Number(key)] = toNum(raw);
      continue;
    }

    switch (kind) {
      case 'eq': {
        if (key === 'linearPhase') out[0] = toNum(raw);
        else if (key === 'masterMode') out[1] = toNum(raw);
        else if (key === 'firTaps') out[2] = toNum(raw);
        else if (key === 'outputDb' || key === 'outputGainDb') out[3] = toNum(raw);
        else if (key === 'low') { out[10] = 1; out[11] = 120; out[12] = toNum(raw); out[14] = 1; }
        else if (key === 'mid') { out[20] = 1; out[21] = 1000; out[22] = toNum(raw); out[24] = 0; }
        else if (key === 'high') { out[30] = 1; out[31] = 8000; out[32] = toNum(raw); out[34] = 2; }
        else {
          const m = /^b([1-8])(Enabled|Freq|Gain|Q|Type|Kind|Mode)$/i.exec(key);
          if (m) {
            const base = 10 + (Number(m[1]) - 1) * 10;
            const field = m[2].toLowerCase();
            if (field === 'enabled') out[base] = toNum(raw);
            else if (field === 'freq') out[base + 1] = toNum(raw);
            else if (field === 'gain') { out[base] = 1; out[base + 2] = toNum(raw); }
            else if (field === 'q') out[base + 3] = toNum(raw);
            else if (field === 'type' || field === 'kind') out[base + 4] = toNum(raw, FILTER_KIND_MAP);
          }
        }
        break;
      }
      case 'comp': {
        if (key === 'threshold' || key === 'thresholdDb') out[0] = toNum(raw);
        else if (key === 'ratio') out[1] = toNum(raw);
        else if (key === 'attack' || key === 'attackSec') out[2] = toNum(raw);
        else if (key === 'attackMs') out[2] = toNum(raw) / 1000;
        else if (key === 'release' || key === 'releaseSec') out[3] = toNum(raw);
        else if (key === 'releaseMs') out[3] = toNum(raw) / 1000;
        else if (key === 'knee' || key === 'kneeDb') out[4] = toNum(raw);
        else if (key === 'makeup' || key === 'makeupDb') out[5] = toNum(raw);
        else if (key === 'scHpfHz' || key === 'sidechainHpf') out[6] = toNum(raw);
        else if (key === 'mix' || key === 'wet') out[7] = toNum(raw);
        else if (key === 'mode') out[8] = toNum(raw, COMP_MODE_MAP);
        else if (key === 'lookaheadMs' || key === 'lookahead') out[9] = toNum(raw);
        else if (key === 'useSidechain' || key === 'sidechain') out[10] = toNum(raw);
        break;
      }
      case 'limiter': {
        if (key === 'ceiling' || key === 'ceilingDb' || key === 'ceilDb') out[0] = toNum(raw);
        else if (key === 'drive' || key === 'driveDb') out[1] = toNum(raw);
        else if (key === 'release' || key === 'releaseSec') out[2] = toNum(raw);
        else if (key === 'releaseMs') out[2] = toNum(raw) / 1000;
        else if (key === 'lookaheadMs' || key === 'lookahead') out[3] = toNum(raw);
        else if (key === 'targetLufs' || key === 'lufsTarget') out[4] = toNum(raw);
        else if (key === 'ditherBits') out[5] = toNum(raw);
        break;
      }
      case 'reverb': {
        if (key === 'decay' || key === 'decaySec') out[0] = toNum(raw);
        else if (key === 'wet' || key === 'mix') out[1] = toNum(raw);
        else if (key === 'damping' || key === 'dampHz') {
          const val = toNum(raw);
          out[2] = val <= 1 ? 600 + (1 - val) * 14000 : val;
        } else if (key === 'preDelayMs' || key === 'predelayMs' || key === 'preDelay') out[3] = toNum(raw);
        else if (key === 'size') out[4] = toNum(raw);
        else if (key === 'width') out[5] = toNum(raw);
        else if (key === 'shimmer') out[6] = toNum(raw);
        else if (key === 'freeze') out[7] = toNum(raw);
        else if (key === 'duck') out[8] = toNum(raw);
        break;
      }
      case 'delay': {
        if (key === 'time' || key === 'timeSec') out[0] = toNum(raw);
        else if (key === 'timeMs') out[0] = toNum(raw) / 1000;
        else if (key === 'feedback') out[1] = toNum(raw);
        else if (key === 'wet' || key === 'mix') out[2] = toNum(raw);
        else if (key === 'sync') out[3] = toNum(raw);
        else if (key === 'division') out[4] = toNum(raw, DELAY_DIV_MAP);
        else if (key === 'mode') out[5] = toNum(raw);
        else if (key === 'pingPong') out[5] = toNum(raw) ? 1 : 0;
        else if (key === 'hpfHz' || key === 'hpf') out[6] = toNum(raw);
        else if (key === 'lpfHz' || key === 'lpf' || key === 'filterHz') out[7] = toNum(raw);
        else if (key === 'spread') out[8] = toNum(raw);
        else if (key === 'duck') out[9] = toNum(raw);
        break;
      }
      case 'saturator': {
        if (key === 'drive') out[0] = toNum(raw);
        else if (key === 'wet' || key === 'mix') out[1] = toNum(raw);
        else if (key === 'mode') out[2] = toNum(raw, SAT_MODE_MAP);
        else if (key === 'bias') out[3] = toNum(raw);
        else if (key === 'tone' || key === 'toneHz') {
          const val = toNum(raw);
          out[4] = val <= 1 ? 1200 + val * 16800 : val;
        } else if (key === 'output' || key === 'outputDb') out[5] = toNum(raw);
        break;
      }
      case 'filter': {
        if (key === 'cutoff' || key === 'freq') out[0] = toNum(raw);
        else if (key === 'resonance' || key === 'q') out[1] = toNum(raw);
        else if (key === 'mode' || key === 'type') out[2] = toNum(raw, FILTER_MODE_MAP);
        else if (key === 'drive') out[3] = toNum(raw);
        else if (key === 'wet' || key === 'mix') out[4] = toNum(raw);
        break;
      }
      case 'pitch': {
        if (key === 'semitones' || key === 'pitch') out[0] = toNum(raw);
        else if (key === 'cents' || key === 'fine') out[1] = toNum(raw);
        else if (key === 'formant') out[2] = toNum(raw);
        else if (key === 'timeRatio' || key === 'stretch') out[3] = toNum(raw);
        else if (key === 'grainMs') out[4] = toNum(raw);
        else if (key === 'wet' || key === 'mix') out[5] = toNum(raw);
        break;
      }
      case 'modulator': {
        if (key === 'rate' || key === 'rateHz') out[0] = toNum(raw);
        else if (key === 'depth') out[1] = toNum(raw);
        else if (key === 'wet' || key === 'mix') out[2] = toNum(raw);
        else if (key === 'shape') out[3] = toNum(raw, MOD_SHAPE_MAP);
        else if (key === 'mode') out[4] = toNum(raw, MOD_MODE_MAP);
        else if (key === 'sync') out[5] = toNum(raw);
        else if (key === 'division') out[6] = toNum(raw, DELAY_DIV_MAP);
        else if (key === 'phase' || key === 'phaseDeg') out[7] = toNum(raw);
        else if (key === 'targetSlot') out[8] = toNum(raw);
        else if (key === 'targetParam') out[9] = toNum(raw);
        else if (key === 'modAmount') out[10] = toNum(raw);
        break;
      }
      case 'spatial': {
        if (key === 'azimuth') out[0] = toNum(raw);
        else if (key === 'elevation') out[1] = toNum(raw);
        else if (key === 'distance') out[2] = toNum(raw);
        else if (key === 'roomSize') out[3] = toNum(raw);
        else if (key === 'spread') out[4] = toNum(raw);
        else if (key === 'hoaOrder') out[5] = toNum(raw);
        break;
      }
      case 'sculpt': {
        if (key === 'crest') out[0] = toNum(raw);
        else if (key === 'texture') out[1] = toNum(raw);
        else if (key === 'drive') out[2] = toNum(raw);
        else if (key === 'fadeIn') out[3] = toNum(raw);
        else if (key === 'fadeOut') out[4] = toNum(raw);
        else if (key === 'mix' || key === 'wet') out[5] = toNum(raw);
        else if (key === 'durationHint') out[6] = toNum(raw);
        break;
      }
      case 'synth': {
        if (key === 'waveform' || key === 'wave') out[0] = encodeSynthWave(raw as string | number);
        else if (key === 'attack') out[1] = toNum(raw);
        else if (key === 'decay') out[2] = toNum(raw);
        else if (key === 'sustain') out[3] = toNum(raw);
        else if (key === 'release') out[4] = toNum(raw);
        else if (key === 'cutoff') out[5] = toNum(raw);
        else if (key === 'resonance') out[6] = toNum(raw);
        else if (key === 'filterEnvAmt') out[7] = toNum(raw);
        else if (key === 'detune' || key === 'detuneCents') out[8] = toNum(raw);
        else if (key === 'subLevel') out[9] = toNum(raw);
        else if (key === 'gain') out[10] = toNum(raw);
        break;
      }
      case 'drums': {
        if (key === 'kit') out[0] = toNum(raw, KIT_MODE_MAP);
        else if (key === 'tune' || key === 'tuneSemi') out[1] = toNum(raw);
        else if (key === 'decay' || key === 'decayScale') out[2] = toNum(raw);
        else if (key === 'drive') out[3] = toNum(raw);
        else if (key === 'gain') out[4] = toNum(raw);
        break;
      }
      case 'sampler': {
        if (key === 'attack') out[0] = toNum(raw);
        else if (key === 'decay') out[1] = toNum(raw);
        else if (key === 'sustain') out[2] = toNum(raw);
        else if (key === 'release') out[3] = toNum(raw);
        else if (key === 'cutoff') out[4] = toNum(raw);
        else if (key === 'resonance') out[5] = toNum(raw);
        else if (key === 'gain') out[6] = toNum(raw);
        break;
      }
      case 'wclap':
      case 'custom': {
        if (key === 'drive' || key === 'p0') out[0] = toNum(raw);
        else if (key === 'freq' || key === 'freqHz' || key === 'p1') out[1] = toNum(raw);
        else if (key === 'q' || key === 'p2') out[2] = toNum(raw);
        else if (key === 'delayMs' || key === 'p3') out[3] = toNum(raw);
        else if (key === 'feedback') out[4] = toNum(raw);
        else if (key === 'mix' || key === 'wet') out[5] = toNum(raw);
        else if (key === 'outputDb') out[6] = toNum(raw);
        else if (key === 'latency') out[7] = toNum(raw);
        else if (key === 'filterKind') out[8] = toNum(raw, FILTER_KIND_MAP);
        else if (key === 'filterGainDb') out[9] = toNum(raw);
        break;
      }
    }
  }
  return out;
}

function linearToDb(v: number): number {
  if (!(v > 1e-6)) return -96;
  return Math.max(-96, 20 * Math.log10(v));
}

export class DspHost {
  private audioCtx: AudioContext | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private initPromise: Promise<void> | null = null;
  private ready = false;
  private workletReadyResolve: (() => void) | null = null;
  private pendingOps: Array<{ msg: Record<string, unknown>; transfer?: Transferable[] }> = [];

  // Upload deduplication (ZERO full-song PCM clones kept in JS!)
  public readonly uploadedClipMeta = new Map<string, UploadedClipMeta>();
  private nextClipId = 1;

  // Track ID mapping ('master' -> 0, dynamic tracks -> 1..63)
  private trackIdToNum = new Map<string, number>([['master', 0]]);
  private numToTrackId = new Map<number, string>([[0, 'master']]);
  private nextTrackNum = 1;

  // Device slot mapping per track
  private deviceSlotIds = new Map<string, number>();
  private addedDeviceSlots = new Map<string, string>();
  private lastTrackDeviceOrder = new Map<string, string>();
  private nextSlotId = 1;

  private static isReservedDeviceKey(key: string): boolean {
    const sep = key.indexOf(':');
    const devId = sep >= 0 ? key.slice(sep + 1) : key;
    return (
      devId === '__master_eq__' ||
      devId === '__master_limiter__' ||
      devId === '__spatial__' ||
      devId === '__inst_synth__' ||
      devId === '__inst_drums__' ||
      devId === '__inst_sampler__'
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

  // Authoritative transport window (600ms) preventing stale telemetry snap-back
  private authPlaying = false;
  private authPlayheadSec = 0;
  private authAnchorMs = 0;
  private authUntilMs = 0;
  private bpm = 120;
  private loopEnabled = false;
  private loopStartSec = 0;
  private loopEndSec = 30;
  private timeSig: [number, number] = [4, 4];

  // Zero-re-render 120Hz telemetry pub/sub
  private telemetry: Telemetry = createInitialTelemetry();
  private telemetryListeners = new Set<(frame: Telemetry) => void>();
  private timeListeners = new Set<(seconds: number) => void>();
  private rafId: number | null = null;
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
        pdcSamples?: number;
        params?: Array<{ id: number; key: string; name: string; min: number; max: number; default: number }>;
        mode: string;
      }) => void;
      reject: (err: Error) => void;
    }
  >();
  private pendingPerfResolvers = new Map<string, (stats: Record<string, number>) => void>();
  private pluginTelemetryListeners = new Set<
    (meters: Record<string, { inPeak: number; outPeak: number; grDb: number; bypassed: boolean }>) => void
  >();
  private reqCounter = 0;

  // Diagnostic command log for headless verification & tests (stores small metadata only, never PCM)
  private lastPostedCommand: string | null = null;

  public get isReady(): boolean {
    return this.ready;
  }

  public get hasWorklet(): boolean {
    return this.workletNode !== null || this.isBrowserWorkletEnv();
  }

  public isClipUploaded(clipKey: string): boolean {
    return this.uploadedClipMeta.has(clipKey);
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
    this.lastTrackDeviceOrder.delete(trackId);
    delete this.telemetry.trackMeters[trackId];
  }

  public getDeviceSlotId(trackId: string, deviceId: string): number {
    const key = `${trackId}:${deviceId}`;
    const existing = this.deviceSlotIds.get(key);
    if (existing !== undefined) return existing;
    const slot = this.nextSlotId++;
    this.deviceSlotIds.set(key, slot);
    return slot;
  }

  /**
   * Ensures a track has a live Rust/WASM instrument device slot (`synth`, `drums`, or `sampler`)
   * at the front of its chain (index 0) so insert FX process the instrument output and triggers
   * (`synth.noteOn`, `drum.trigger`, `sampler.noteOn`, scheduled notes/drums) are always audible.
   */
  public ensureInstrumentDevice(trackId: string, kind: 'synth' | 'drums' | 'sampler'): number {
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
    this.post({ type: 'device.add', trackId: numId, slotId, kind, index: 0 });
    return slotId;
  }

  public async init(): Promise<void> {
    if (this.ready) {
      await this.resumeAudio();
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

    const ctx = this.audioCtx ?? new AudioCtx({ latencyHint: 'interactive' });
    this.audioCtx = ctx;
    this.telemetry.sampleRate = ctx.sampleRate || 48000;
    // Kick off AudioContext unlock synchronously inside the user-gesture turn before async module/WASM loads
    if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
      void ctx.resume().catch(() => {});
    }

    if (!ctx.audioWorklet || typeof ctx.audioWorklet.addModule !== 'function') {
      this.ready = true;
      this.pendingOps = [];
      return;
    }

    await ctx.audioWorklet.addModule(WORKLET_URL);
    const wasmRes = await fetch(WASM_URL);
    if (!wasmRes.ok) {
      throw new Error(`Failed to load DSP WASM (${wasmRes.status})`);
    }
    const wasmBytes = await wasmRes.arrayBuffer();

    const node = new AudioWorkletNode(ctx, PROCESSOR_NAME, {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [2],
    });
    node.connect(ctx.destination);
    this.workletNode = node;

    const readyWait = new Promise<void>((resolve) => {
      this.workletReadyResolve = resolve;
    });

    node.port.onmessage = (event: MessageEvent) => {
      this.handleWorkletMessage(event.data);
    };

    node.port.postMessage(
      { type: 'init', wasmBytes, sampleRate: ctx.sampleRate },
      [wasmBytes],
    );

    await Promise.race([
      readyWait,
      new Promise<void>((resolve) => setTimeout(resolve, 2500)),
    ]);

    this.ready = true;
    this.flushPendingOps();
    this.startTelemetryPump();
    await this.resumeAudio();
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
      if (typeof msg.pdcSamples === 'number') {
        this.telemetry.pdcSamples = msg.pdcSamples;
        this.telemetry.pdcMs = (msg.pdcSamples / Math.max(8000, this.telemetry.sampleRate)) * 1000;
      }
      this.workletReadyResolve?.();
      this.workletReadyResolve = null;
      return;
    }

    if (msg.type === 'telemetry' && msg.buffer instanceof ArrayBuffer) {
      this.ingestTelemetryBuffer(msg.buffer);
      // Recycle buffer back to worklet for zero-allocation pooling
      try {
        this.workletNode?.port.postMessage({ type: 'telemetry.recycle', buffer: msg.buffer }, [msg.buffer]);
      } catch {}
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
          pdcSamples: typeof msg.pdcSamples === 'number' ? msg.pdcSamples : undefined,
          params: Array.isArray(msg.params) ? msg.params : undefined,
          mode: String(msg.mode || 'clap-c-abi'),
        });
      }
      return;
    }

    if (msg.type === 'plugin.error') {
      const key = `${msg.trackId}:${msg.slotId}`;
      const pending = this.pendingPluginResolvers.get(key);
      if (pending) {
        this.pendingPluginResolvers.delete(key);
        pending.reject(new Error(String(msg.message || 'WCLAP instantiation failed')));
      }
      return;
    }

    if (msg.type === 'plugin.telemetry' && msg.meters && typeof msg.meters === 'object') {
      for (const listener of this.pluginTelemetryListeners) {
        try {
          listener(msg.meters);
        } catch {}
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

  public ingestTelemetryBuffer(buffer: ArrayBuffer): void {
    const view = new Float32Array(buffer);
    if (view.length < 152) return;

    const now = nowMs();
    const inAuthoritativeWindow = now < this.authUntilMs;

    const rawPlayhead = Number.isFinite(view[0]) ? view[0] : 0;
    const rawPlaying = view[1] >= 0.5;
    const pdcSamples = Math.max(0, Math.round(view[3] || 0));
    const sr = view[4] > 0 ? view[4] : this.telemetry.sampleRate;

    if (!inAuthoritativeWindow) {
      this.authPlayheadSec = rawPlayhead;
      this.authPlaying = rawPlaying;
      this.authAnchorMs = now;
    }

    this.telemetry.playheadSec = this.getPlayhead();
    this.telemetry.playing = this.authPlaying;
    this.telemetry.sampleRate = sr;
    this.telemetry.pdcSamples = pdcSamples;
    this.telemetry.pdcMs = (pdcSamples / Math.max(8000, sr)) * 1000;
    this.telemetry.leftPeak = view[5] || 0;
    this.telemetry.rightPeak = view[6] || 0;
    this.telemetry.leftRms = view[7] || 0;
    this.telemetry.rightRms = view[8] || 0;
    this.telemetry.gainReductionDb = view[9] || 0;
    this.telemetry.lufsMomentary = Number.isFinite(view[10]) ? view[10] : -70;
    this.telemetry.lufsShortTerm = Number.isFinite(view[11]) ? view[11] : -70;
    this.telemetry.lufsIntegrated = Number.isFinite(view[12]) ? view[12] : -70;
    this.telemetry.lra = Number.isFinite(view[13]) ? view[13] : 0;
    this.telemetry.truePeakLeft = Number.isFinite(view[14]) ? view[14] : -96;
    this.telemetry.truePeakRight = Number.isFinite(view[15]) ? view[15] : -96;
    this.telemetry.truePeakMax = Math.max(this.telemetry.truePeakLeft, this.telemetry.truePeakRight);
    this.telemetry.phase = Number.isFinite(view[16]) ? Math.max(-1, Math.min(1, view[16])) : 0;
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

    this.notifyTelemetry();
  }

  private startTelemetryPump(): void {
    if (this.rafId !== null || typeof requestAnimationFrame !== 'function') return;
    const tick = () => {
      if (this.authPlaying) {
        const sec = this.getPlayhead();
        this.telemetry.playheadSec = sec;
        for (const listener of this.timeListeners) {
          try {
            listener(sec);
          } catch {}
        }
      }
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  private stopTelemetryPump(): void {
    if (this.rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  private notifyTelemetry(): void {
    for (const listener of this.telemetryListeners) {
      try {
        listener(this.telemetry);
      } catch {}
    }
    const sec = this.telemetry.playheadSec;
    for (const listener of this.timeListeners) {
      try {
        listener(sec);
      } catch {}
    }
  }

  public subscribeTelemetry(listener: (frame: Telemetry) => void): () => void {
    this.telemetryListeners.add(listener);
    return () => {
      this.telemetryListeners.delete(listener);
    };
  }

  public subscribeTime(listener: (seconds: number) => void): () => void {
    this.timeListeners.add(listener);
    return () => {
      this.timeListeners.delete(listener);
    };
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
      } catch {
        return false;
      }
    }
    if (!this.ready && msg.type !== 'clip.load') {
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

  public async resumeAudio(): Promise<void> {
    if (!this.audioCtx) return;
    if (this.audioCtx.state !== 'running') {
      try {
        await this.audioCtx.resume();
      } catch {}
    }
  }

  public async suspendAudio(): Promise<void> {
    this.stopTelemetryPump();
    if (!this.audioCtx) return;
    if (this.audioCtx.state === 'running') {
      try {
        await this.audioCtx.suspend();
      } catch {}
    }
  }

  /**
   * Authoritative transport command with 600ms protection window against stale worklet telemetry.
   */
  public setTransport(action: 'play' | 'pause' | 'stop' | 'seek', sec?: number): void {
    const now = nowMs();
    if (action === 'play') {
      if (sec !== undefined && Number.isFinite(sec)) {
        this.authPlayheadSec = Math.max(0, sec);
        this.post({ type: 'transport.seek', sec: this.authPlayheadSec });
      } else {
        this.authPlayheadSec = this.getPlayhead();
      }
      this.authPlaying = true;
      this.authAnchorMs = now;
      this.authUntilMs = now + AUTHORITATIVE_TRANSPORT_WINDOW_MS;
      this.telemetry.playing = true;
      this.telemetry.playheadSec = this.authPlayheadSec;
      this.post({ type: 'transport.play' });
      this.startTelemetryPump();
      return;
    }

    if (action === 'pause') {
      this.authPlayheadSec = sec !== undefined && Number.isFinite(sec) ? Math.max(0, sec) : this.getPlayhead();
      this.authPlaying = false;
      this.authAnchorMs = now;
      this.authUntilMs = now + AUTHORITATIVE_TRANSPORT_WINDOW_MS;
      this.telemetry.playing = false;
      this.telemetry.playheadSec = this.authPlayheadSec;
      this.post({ type: 'transport.pause' });
      return;
    }

    if (action === 'stop') {
      this.authPlayheadSec = 0;
      this.authPlaying = false;
      this.authAnchorMs = now;
      this.authUntilMs = now + AUTHORITATIVE_TRANSPORT_WINDOW_MS;
      this.telemetry.playing = false;
      this.telemetry.playheadSec = 0;
      this.post({ type: 'transport.stop' });
      return;
    }

    if (action === 'seek') {
      const target = Math.max(0, Number.isFinite(sec) ? sec! : 0);
      this.authPlayheadSec = target;
      this.authAnchorMs = now;
      this.authUntilMs = now + AUTHORITATIVE_TRANSPORT_WINDOW_MS;
      this.telemetry.playheadSec = target;
      this.post({ type: 'transport.seek', sec: target });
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
   * Uploads clip PCM directly to WASM linear memory with strict upload deduplication.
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
      // Copy out compact Float32Array slice exclusively for zero-copy Transferable transfer to worklet
      const leftCopy = new Float32Array(frames);
      leftCopy.set(buffer.getChannelData(0));
      let rightCopy: Float32Array | undefined;
      const transfer: Transferable[] = [leftCopy.buffer];
      if (channels > 1) {
        rightCopy = new Float32Array(frames);
        rightCopy.set(buffer.getChannelData(1));
        transfer.push(rightCopy.buffer);
      }

      const sent = this.post(
        {
          type: 'clip.load',
          clipId,
          channels,
          sampleRate: sr,
          left: leftCopy,
          ...(rightCopy ? { right: rightCopy } : {}),
        },
        transfer,
      );
      if (!sent) {
        return meta;
      }
    }

    this.uploadedClipMeta.set(clipKey, meta);
    return meta;
  }

  public removeClip(clipKey: string): void {
    const meta = this.uploadedClipMeta.get(clipKey);
    if (!meta) return;
    this.post({ type: 'clip.remove', clipId: meta.clipId });
    this.uploadedClipMeta.delete(clipKey);
  }

  public setTrackPlacements(trackId: string, placements: ClipPlacement[]): void {
    const numId = this.getNumericTrackId(trackId);
    const ops: Record<string, unknown>[] = [{ type: 'track.placements.clear', trackId: numId }];
    for (const p of placements) {
      const meta = this.uploadedClipMeta.get(p.clipKey);
      if (!meta) continue;
      ops.push({
        type: 'track.placement.add',
        trackId: numId,
        clipId: meta.clipId,
        startSec: p.startSec,
        offsetSec: p.offsetSec,
        durationSec: p.durationSec,
        ...(p.fadeInSec !== undefined ? { fadeInSec: p.fadeInSec } : {}),
        ...(p.fadeOutSec !== undefined ? { fadeOutSec: p.fadeOutSec } : {}),
        ...(p.gain !== undefined ? { gain: p.gain } : {}),
      });
    }
    // Avoid queuing empty clears when placements reference clips waiting for post-init upload
    if (placements.length > 0 && ops.length === 1 && !this.ready) {
      return;
    }
    this.post({ type: 'batch', ops });
  }

  public setTrackMixer(trackId: string, mixer: TrackMixerPayload): void {
    const numId = this.getNumericTrackId(trackId);
    const hasSidechain = 'sidechainSource' in mixer;
    const sidechainNum =
      mixer.sidechainSource && mixer.sidechainSource !== 'none'
        ? this.getNumericTrackId(mixer.sidechainSource)
        : -1;
    const outBusNum = mixer.outBus && mixer.outBus !== 'master' ? this.getNumericTrackId(mixer.outBus) : 0;
    this.post({
      type: 'track.mixer',
      trackId: numId,
      ...(mixer.volume !== undefined ? { volume: mixer.volume } : {}),
      ...(mixer.pan !== undefined ? { pan: mixer.pan } : {}),
      ...(mixer.trimDb !== undefined ? { trimDb: mixer.trimDb } : {}),
      ...(mixer.hpfHz !== undefined ? { hpfHz: mixer.hpfHz } : {}),
      ...(mixer.width !== undefined ? { width: mixer.width } : {}),
      ...(mixer.polarity !== undefined ? { polarity: mixer.polarity } : {}),
      ...(mixer.mono !== undefined ? { mono: mixer.mono } : {}),
      ...(mixer.mute !== undefined ? { mute: mixer.mute } : {}),
      ...(mixer.solo !== undefined ? { solo: mixer.solo } : {}),
      ...(mixer.dim !== undefined ? { dim: mixer.dim } : {}),
      ...(mixer.sendA !== undefined ? { sendA: mixer.sendA } : {}),
      ...(mixer.sendB !== undefined ? { sendB: mixer.sendB } : {}),
      ...(mixer.outBus !== undefined ? { outBus: outBusNum } : {}),
      ...(hasSidechain ? { sidechainSource: sidechainNum } : {}),
    });
  }

  public setAuxTracks(auxATrackId: string | null, auxBTrackId: string | null): void {
    this.post({
      type: 'aux.assign',
      auxA: auxATrackId ? this.getNumericTrackId(auxATrackId) : -1,
      auxB: auxBTrackId ? this.getNumericTrackId(auxBTrackId) : -1,
    });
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
  }

  /**
   * Unconditionally synchronizes a track's device rack (including clearing all slots when `devices === []`).
   */
  public syncTrackDevices(trackId: string, devices: Device[]): void {
    const numId = this.getNumericTrackId(trackId);
    const prefix = `${trackId}:`;
    const activeKeys = new Set(devices.map((d) => `${prefix}${d.id}`));
    const ops: Record<string, unknown>[] = [];

    // Remove stale user/FX device slots unconditionally while preserving host-managed slots
    // (__master_eq__, __master_limiter__, __spatial__, __inst_synth__, __inst_drums__, __inst_sampler__)
    for (const [key, slotId] of [...this.deviceSlotIds.entries()]) {
      if (key.startsWith(prefix) && !DspHost.isReservedDeviceKey(key) && !activeKeys.has(key)) {
        ops.push({ type: 'device.remove', trackId: numId, slotId });
        this.deviceSlotIds.delete(key);
        this.addedDeviceSlots.delete(key);
      }
    }

    let instPrefixCount = 0;
    for (const key of this.addedDeviceSlots.keys()) {
      if (
        key.startsWith(prefix) &&
        (key.endsWith(':__inst_synth__') || key.endsWith(':__inst_drums__') || key.endsWith(':__inst_sampler__'))
      ) {
        instPrefixCount += 1;
      }
    }

    const nextOrderSig = devices.map((d) => d.id).join(',');
    const orderChanged = this.lastTrackDeviceOrder.get(trackId) !== nextOrderSig;

    devices.forEach((dev, index) => {
      const key = `${prefix}${dev.id}`;
      const slotId = this.getDeviceSlotId(trackId, dev.id);
      const workletKind = mapDeviceKindForWorklet(dev.kind);
      const isInstrument = dev.kind === 'synth' || dev.kind === 'drums' || dev.kind === 'sampler';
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
      } else if (orderChanged) {
        ops.push({
          type: 'device.move',
          trackId: numId,
          slotId,
          toIndex: isInstrument ? 0 : instPrefixCount + index,
        });
      }

      ops.push({
        type: 'device.bypass',
        trackId: numId,
        slotId,
        bypassed: !dev.enabled || Boolean(dev.bypassed),
      });
      ops.push({
        type: 'device.params',
        trackId: numId,
        slotId,
        params: encodeDeviceParams(dev.kind, dev.params),
      });
    });

    this.lastTrackDeviceOrder.set(trackId, nextOrderSig);

    if (ops.length > 0) {
      this.post({ type: 'batch', ops });
    }
  }

  public getExternalSlotKey(trackId: string, deviceId: string): string | null {
    const numId = trackId === 'master' ? 0 : this.trackIdToNum.get(trackId);
    const slotId = this.deviceSlotIds.get(`${trackId}:${deviceId}`);
    if (numId === undefined || slotId === undefined) return null;
    return `${numId}:${slotId}`;
  }

  public subscribePluginTelemetry(
    listener: (meters: Record<string, { inPeak: number; outPeak: number; grDb: number; bypassed: boolean }>) => void,
  ): () => void {
    this.pluginTelemetryListeners.add(listener);
    return () => {
      this.pluginTelemetryListeners.delete(listener);
    };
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

  public attachExternalPlugin(
    trackId: string,
    deviceId: string,
    opts: {
      pluginId?: string;
      format?: 'wclap' | 'faust' | 'cmajor' | 'script';
      wasmBytes?: ArrayBuffer;
      wasmModule?: WebAssembly.Module;
      params?: Record<string, number>;
    },
  ): Promise<{
    pluginId: string;
    name?: string;
    vendor?: string;
    latencySamples?: number;
    pdcSamples?: number;
    params?: Array<{ id: number; key: string; name: string; min: number; max: number; default: number }>;
    mode: string;
  }> {
    const numId = this.getNumericTrackId(trackId);
    const slotId = this.getDeviceSlotId(trackId, deviceId);
    const slotKey = `${numId}:${slotId}`;
    this.addedDeviceSlots.set(`${trackId}:${deviceId}`, opts.format === 'wclap' ? 'wclap' : 'script');
    const transfer: Transferable[] = !opts.wasmModule && opts.wasmBytes ? [opts.wasmBytes] : [];
    const payload = {
      type: opts.format === 'wclap' ? 'wclap.load' : 'script.load',
      trackId: numId,
      slotId,
      pluginId: opts.pluginId,
      format: opts.format ?? 'wclap',
      ...(opts.wasmModule ? { wasmModule: opts.wasmModule } : {}),
      ...(!opts.wasmModule && opts.wasmBytes ? { wasmBytes: opts.wasmBytes } : {}),
      ...(opts.params ? { params: opts.params } : {}),
    };

    if (!this.workletNode) {
      this.post(payload, transfer);
      return Promise.resolve({
        pluginId: opts.pluginId || 'wclap',
        latencySamples: 0,
        mode: 'headless',
      });
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingPluginResolvers.delete(slotKey);
        reject(new Error(`Timed out loading plugin ${opts.pluginId || deviceId}`));
      }, 4000);
      this.pendingPluginResolvers.set(slotKey, {
        resolve: (ack) => {
          clearTimeout(timer);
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
    } catch {}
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

  public setMasterEq(eq: MasterEq): void {
    const eqKey = 'master:__master_eq__';
    const limKey = 'master:__master_limiter__';
    const slotId = this.getDeviceSlotId('master', '__master_eq__');
    const limSlotId = this.getDeviceSlotId('master', '__master_limiter__');
    const eqParams: Record<number, number> = {
      0: eq.linearPhase ? 1 : 0,
      1: 1, // master_mode = true
    };
    eq.bands.slice(0, 8).forEach((b, idx) => {
      const base = 10 + idx * 10;
      eqParams[base] = b.enabled ? 1 : 0;
      eqParams[base + 1] = b.freq;
      eqParams[base + 2] = b.enabled ? b.gainDb : 0;
      eqParams[base + 3] = b.q;
      eqParams[base + 4] = FILTER_KIND_MAP[b.type] ?? 0;
    });

    const ops: Record<string, unknown>[] = [];
    if (this.addedDeviceSlots.get(eqKey) !== 'eq') {
      ops.push({ type: 'device.add', trackId: 0, slotId, kind: 'eq', index: -1 });
      this.addedDeviceSlots.set(eqKey, 'eq');
    }
    ops.push(
      { type: 'device.bypass', trackId: 0, slotId, bypassed: !eq.enabled || eq.bypassed },
      { type: 'device.params', trackId: 0, slotId, params: eqParams },
    );
    if (this.addedDeviceSlots.get(limKey) !== 'limiter') {
      ops.push({ type: 'device.add', trackId: 0, slotId: limSlotId, kind: 'limiter', index: -1 });
      this.addedDeviceSlots.set(limKey, 'limiter');
    }
    ops.push(
      {
        type: 'device.params',
        trackId: 0,
        slotId: limSlotId,
        params: { 0: eq.ceilDb, 1: eq.driveDb },
      },
      { type: 'track.mixer', trackId: 0, width: Math.max(0, Math.min(2, eq.widthPct / 100)) },
    );

    this.post({ type: 'batch', ops });
  }

  public setTrackSpatial(trackId: string, spatial: Spatial): void {
    const numId = this.getNumericTrackId(trackId);
    const key = `${trackId}:__spatial__`;
    const slotId = this.getDeviceSlotId(trackId, '__spatial__');
    const ops: Record<string, unknown>[] = [];
    if (this.addedDeviceSlots.get(key) !== 'spatial') {
      ops.push({ type: 'device.add', trackId: numId, slotId, kind: 'spatial', index: -1 });
      this.addedDeviceSlots.set(key, 'spatial');
    }
    ops.push(
      { type: 'device.bypass', trackId: numId, slotId, bypassed: !spatial.enabled },
      {
        type: 'device.params',
        trackId: numId,
        slotId,
        params: {
          0: spatial.azimuth,
          1: spatial.elevation,
          2: spatial.distance,
          3: spatial.roomSize,
          4: spatial.spread,
          5: spatial.mode === 'hoa' ? 3 : 1,
        },
      },
    );
    this.post({ type: 'batch', ops });
  }

  public setAutomationLane(lane: AutomationLane): void {
    const numId = this.getNumericTrackId(lane.trackId);
    const scalePoint = (raw: number): number => {
      const norm = Math.max(0, Math.min(1, raw + (lane.trimOffset || 0)));
      switch (lane.param) {
        case 'volume':
          return norm * 2.0; // UI 0..1 midpoint 0.5 => unity 1.0 linear gain in WASM
        case 'pan':
          return (norm - 0.5) * 2.0; // -1..+1
        case 'width':
          return norm * 2.0; // midpoint 0.5 => 1.0 normal stereo width
        case 'trimDb':
        case 'trim':
          return (norm - 0.5) * 48.0; // -24..+24 dB
        case 'hpfHz':
        case 'hpf':
          return norm * 2000.0;
        case 'sendA':
        case 'sendB':
          return norm * 1.5;
        default:
          return norm;
      }
    };
    this.post({
      type: 'automation.set',
      trackId: numId,
      target: lane.param,
      enabled: lane.mode !== 'read' || lane.points.length > 0,
      points: lane.points.map((p) => ({
        timeSec: p.time,
        value: scalePoint(p.value),
        ...(p.curve !== undefined ? { curve: p.curve } : {}),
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

  public triggerSynthNote(trackId: string, note: SynthNoteTrigger): void {
    const numId = this.getNumericTrackId(trackId);
    this.ensureInstrumentDevice(trackId, 'synth');
    this.post({
      type: 'synth.noteOn',
      trackId: numId,
      midi: note.midi,
      velocity: note.velocity,
      ...(note.durationSec !== undefined ? { durationSec: note.durationSec } : {}),
      ...(note.wave !== undefined ? { wave: encodeSynthWave(note.wave) } : {}),
      ...(note.lpfHz !== undefined ? { lpfHz: note.lpfHz } : {}),
      ...(note.hpfHz !== undefined ? { hpfHz: note.hpfHz } : {}),
      ...(note.pan !== undefined ? { pan: note.pan } : {}),
      ...(note.gain !== undefined ? { gain: note.gain } : {}),
    });
  }

  public releaseSynthNote(trackId: string, midi: number): void {
    const numId = this.getNumericTrackId(trackId);
    this.post({ type: 'synth.noteOff', trackId: numId, midi });
  }

  public scheduleSynthNotes(trackId: string, notes: SynthNoteTrigger[], clear = true): void {
    const numId = this.getNumericTrackId(trackId);
    if (notes.length > 0) {
      this.ensureInstrumentDevice(trackId, 'synth');
    }
    const encoded = notes.map((n) => ({
      ...n,
      ...(n.wave !== undefined ? { wave: encodeSynthWave(n.wave) } : {}),
    }));
    this.post({ type: 'synth.schedule', trackId: numId, clear, notes: encoded });
  }

  public triggerDrum(trackId: string, hit: DrumHitTrigger): void {
    const numId = this.getNumericTrackId(trackId);
    this.ensureInstrumentDevice(trackId, 'drums');
    this.post({
      type: 'drum.trigger',
      trackId: numId,
      voice: encodeDrumVoice(hit.voice),
      velocity: hit.velocity,
      ...(hit.pan !== undefined ? { pan: hit.pan } : {}),
      ...(hit.tuneSemi !== undefined ? { tuneSemi: hit.tuneSemi } : {}),
      ...(hit.decayScale !== undefined ? { decayScale: hit.decayScale } : {}),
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
    }));
    this.post({ type: 'drum.schedule', trackId: numId, clear, hits: encoded });
  }

  public setSamplerZones(trackId: string, zones: SamplerZoneConfig[]): void {
    const numId = this.getNumericTrackId(trackId);
    this.ensureInstrumentDevice(trackId, 'sampler');
    this.post({ type: 'sampler.zones', trackId: numId, zones });
  }

  public triggerSamplerNote(trackId: string, midi: number, velocity = 0.9, pan = 0): void {
    const numId = this.getNumericTrackId(trackId);
    this.ensureInstrumentDevice(trackId, 'sampler');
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

  public reset(): void {
    this.authPlaying = false;
    this.authPlayheadSec = 0;
    this.authAnchorMs = nowMs();
    this.authUntilMs = this.authAnchorMs + AUTHORITATIVE_TRANSPORT_WINDOW_MS;
    this.loopEnabled = false;
    this.uploadedClipMeta.clear();
    this.deviceSlotIds.clear();
    this.addedDeviceSlots.clear();
    this.lastTrackDeviceOrder.clear();
    this.trackIdToNum.clear();
    this.trackIdToNum.set('master', 0);
    this.numToTrackId.clear();
    this.numToTrackId.set(0, 'master');
    this.nextTrackNum = 1;
    this.nextClipId = 1;
    this.nextSlotId = 1;
    this.pendingOps = [];
    this.telemetry = createInitialTelemetry();
    if (this.workletNode) {
      this.post({ type: 'engine.reset' });
    }
    this.notifyTelemetry();
  }
}

export const dspHost = new DspHost();
