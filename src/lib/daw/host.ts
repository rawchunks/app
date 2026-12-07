/**
 * Single-Path 64-Bit Rust/WASM Engine Host (`host.ts`)
 * Loads `/dsp/worklet.js` (processor `'dsp'`) + `/dsp/engine.wasm` with ZERO COOP/COEP headers,
 * ZERO `clipPcmMirror` JS full-song clones, strict clip upload deduplication (`uploadedClipMeta`),
 * an authoritative 600ms transport window after `setTransport()`, and 120Hz zero-re-render telemetry pub/sub.
 */

import type {
  AutomationLane,
  Bus,
  Device,
  DeviceKind,
  MasterEq,
  Spatial,
  Telemetry,
  TrackTelemetry,
} from './types';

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

export interface ClipPlacement {
  clipKey: string;
  startSec: number;
  offsetSec: number;
  durationSec: number;
  fadeInSec?: number;
  fadeOutSec?: number;
  gain?: number;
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
    pdcSamples: 0,
    pdcMs: 0,
    cpuLoad: 0,
    fftBins,
    trackMeters: {},
    timestamp: 0,
  };
}

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function mapDeviceKindForWorklet(kind: DeviceKind): string {
  if (kind === 'custom') return 'script';
  if (kind === 'wclap') return 'wclap';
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
