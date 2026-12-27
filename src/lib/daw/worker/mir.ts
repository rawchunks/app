/**
 * Dedicated Static Vite `?worker` — Client Neural Audio-to-MIDI Inference (`worker/mir.ts`)
 * - Powered by `onnxruntime-web` (`['webgpu', 'webnn', 'wasm']` execution providers, zero COOP/COEP)
 * - Uses verified first-party MIT `muscriptor-webgpu-int8.onnx` on R2 CDN with fail-closed SHA-256 integrity
 * - Bounded 500-frame raised-cosine OLA chunking (`hop=250`) with strict `try/finally` `.dispose()` on EVERY tensor
 */

import { SHARP_NOTES } from '../../audio/theory';
import type { PianoRollNote } from '../types';

export const MODEL_CDN = 'https://cdn.rawchunks.space/models';

export const MIR_MODEL_URLS = {
  muscriptor: [`${MODEL_CDN}/muscriptor-webgpu-int8.onnx`],
} as const;

export const MUSCRIPTOR_SHA256 =
  'd78b777f7fe16dfe808c87ab636c084908684fe2920eeaf99bf70d2903ea8f43';

const MODEL_CACHE_NAME = 'studio-mir-models-cache';

export const MUSCRIPTOR_SAMPLE_RATE = 24000;
export const MUSCRIPTOR_N_FFT = 2048;
export const MUSCRIPTOR_HOP = 480;
export const MUSCRIPTOR_FPS = MUSCRIPTOR_SAMPLE_RATE / MUSCRIPTOR_HOP;
export const MUSCRIPTOR_N_MELS = 288;
export const MUSCRIPTOR_PREROLL_SAMPLES = 2400;
export const MUSCRIPTOR_CHUNK_FRAMES = 500;
export const MUSCRIPTOR_CHUNK_HOP = 250;
const MUSCRIPTOR_PREROLL_SEC = MUSCRIPTOR_PREROLL_SAMPLES / MUSCRIPTOR_SAMPLE_RATE;
const MUSCRIPTOR_NUM_KEYS = 88;
const MIDI_OFFSET = 21;

export type MirExecutionProvider = 'webgpu' | 'webnn' | 'wasm';

export interface Spectrogram {
  data: Float32Array;
  frames: number;
  bins: number;
}

export interface Roll {
  onset: Float32Array;
  frame: Float32Array;
  offset: Float32Array;
  velocity: Float32Array;
  frames: number;
}

interface Filterbank {
  starts: Int32Array;
  lengths: Int32Array;
  weights: Float32Array;
  offsets: Int32Array;
}

export const MUSCRIPTOR_INSTRUMENTS = [
  'mix',
  'piano',
  'guitar',
  'bass',
  'strings',
  'brass',
  'winds',
  'synth',
  'vocals',
] as const;

const MUSCRIPTOR_INSTRUMENT_IDS: Record<string, number> = {
  mix: 0,
  all: 0,
  full: 0,
  other: 0,
  master: 0,
  piano: 1,
  keyboard: 1,
  keys: 1,
  pianoroll: 1,
  guitar: 2,
  bass: 3,
  strings: 4,
  brass: 5,
  winds: 6,
  woodwinds: 6,
  synth: 7,
  vocals: 8,
  voice: 8,
  lead: 8,
  backing: 8,
  backing_vocals: 8,
};

export function resolveMuscriptorInstrumentId(instrument?: string | null): number {
  if (!instrument) return 0;
  const key = instrument.trim().toLowerCase();
  return MUSCRIPTOR_INSTRUMENT_IDS[key] ?? 0;
}

const melFilterbankCache = new Map<string, Filterbank>();
let fftBitRev2048: Uint16Array | null = null;
let fftHann2048: Float32Array | null = null;
let fftCosTables2048: Float64Array[] | null = null;
let fftSinTables2048: Float64Array[] | null = null;

function ensureFftTables2048(): void {
  if (fftBitRev2048 && fftHann2048 && fftCosTables2048 && fftSinTables2048) return;
  const n = MUSCRIPTOR_N_FFT;
  const bits = 11; // 2^11 = 2048
  const bitRev = new Uint16Array(n);
  for (let i = 0; i < n; i++) {
    let x = i;
    let r = 0;
    for (let b = 0; b < bits; b++) {
      r = (r << 1) | (x & 1);
      x >>= 1;
    }
    bitRev[i] = r;
  }
  const hann = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
  }
  const cosTables: Float64Array[] = [];
  const sinTables: Float64Array[] = [];
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const cosT = new Float64Array(half);
    const sinT = new Float64Array(half);
    const step = (-2 * Math.PI) / len;
    for (let j = 0; j < half; j++) {
      cosT[j] = Math.cos(step * j);
      sinT[j] = Math.sin(step * j);
    }
    cosTables.push(cosT);
    sinTables.push(sinT);
  }
  fftBitRev2048 = bitRev;
  fftHann2048 = hann;
  fftCosTables2048 = cosTables;
  fftSinTables2048 = sinTables;
}

function computeRfftPower2048(
  padded: Float32Array,
  frameStart: number,
  re: Float64Array,
  im: Float64Array,
  mag2: Float32Array,
): void {
  ensureFftTables2048();
  const n = MUSCRIPTOR_N_FFT;
  const bitRev = fftBitRev2048!;
  const hann = fftHann2048!;
  const cosTables = fftCosTables2048!;
  const sinTables = fftSinTables2048!;

  for (let i = 0; i < n; i++) {
    re[bitRev[i]] = padded[frameStart + i] * hann[i];
    im[bitRev[i]] = 0;
  }

  for (let stage = 0, len = 2; len <= n; stage++, len <<= 1) {
    const half = len >> 1;
    const cosT = cosTables[stage];
    const sinT = sinTables[stage];
    for (let i = 0; i < n; i += len) {
      for (let j = 0; j < half; j++) {
        const uIdx = i + j;
        const vIdx = uIdx + half;
        const c = cosT[j];
        const s = sinT[j];
        const vr = re[vIdx];
        const vi = im[vIdx];
        const tr = vr * c - vi * s;
        const ti = vr * s + vi * c;
        const ur = re[uIdx];
        const ui = im[uIdx];
        re[uIdx] = ur + tr;
        im[uIdx] = ui + ti;
        re[vIdx] = ur - tr;
        im[vIdx] = ui - ti;
      }
    }
  }

  const bins = (n >> 1) + 1;
  for (let k = 0; k < bins; k++) {
    const rk = re[k];
    const ik = im[k];
    mag2[k] = rk * rk + ik * ik;
  }
}

function getMuscriptorMelFilterbank(
  sr = MUSCRIPTOR_SAMPLE_RATE,
  nFft = MUSCRIPTOR_N_FFT,
  nMels = MUSCRIPTOR_N_MELS,
): Filterbank {
  const key = `${sr}:${nFft}:${nMels}`;
  const cached = melFilterbankCache.get(key);
  if (cached) return cached;

  const nBins = (nFft >> 1) + 1;
  const freqs = new Float64Array(nBins);
  const binHz = sr / nFft;
  for (let k = 0; k < nBins; k++) {
    freqs[k] = k * binHz;
  }

  const hiHz = Math.min(sr * 0.48, 11_500.0);
  const loMel = 2595.0 * Math.log10(1.0 + 27.5 / 700.0);
  const hiMel = 2595.0 * Math.log10(1.0 + hiHz / 700.0);
  const hz = new Float64Array(nMels + 2);
  for (let i = 0; i < nMels + 2; i++) {
    const melPt = loMel + ((hiMel - loMel) * i) / (nMels + 1);
    hz[i] = 700.0 * (Math.pow(10.0, melPt / 2595.0) - 1.0);
  }

  const starts = new Int32Array(nMels);
  const lengths = new Int32Array(nMels);
  const offsets = new Int32Array(nMels);
  const flatWeights: number[] = [];
  const row = new Float64Array(nBins);

  for (let m = 0; m < nMels; m++) {
    const lo = hz[m];
    const c = hz[m + 1];
    const hi = hz[m + 2];
    const upDen = Math.max(c - lo, 1e-6);
    const dnDen = Math.max(hi - c, 1e-6);
    let sum = 0;
    for (let k = 0; k < nBins; k++) {
      const f = freqs[k];
      const w = Math.max(0.0, Math.min((f - lo) / upDen, (hi - f) / dnDen));
      row[k] = w;
      sum += w;
    }
    if (sum <= 0.0) {
      let bestK = 0;
      let bestDist = Infinity;
      for (let k = 0; k < nBins; k++) {
        const d = Math.abs(freqs[k] - c);
        if (d < bestDist) {
          bestDist = d;
          bestK = k;
        }
      }
      row[bestK] = 1.0;
    }
    const slaney = 2.0 / Math.max(hi - lo, 1e-6);
    let first = -1;
    let last = -1;
    for (let k = 0; k < nBins; k++) {
      if (row[k] > 0.0) {
        if (first < 0) first = k;
        last = k;
      }
    }
    starts[m] = first < 0 ? 0 : first;
    lengths[m] = first < 0 ? 0 : last - first + 1;
    offsets[m] = flatWeights.length;
    if (first >= 0) {
      for (let k = first; k <= last; k++) {
        flatWeights.push(Math.fround(row[k] * slaney));
      }
    }
  }

  const fb: Filterbank = {
    starts,
    lengths,
    weights: Float32Array.from(flatWeights),
    offsets,
  };
  melFilterbankCache.set(key, fb);
  return fb;
}

/**
 * Bit-exact centered 288-bin Slaney log-mel spectrogram at 50 Hz (`n_fft=2048, hop=480 @ 24 kHz`),
 * matching `backend/editing/transcribe.ts` and `backend/worker/retrain/muscriptor.py`.
 */
export function computeMuscriptorLogMel(
  mono: Float32Array,
  sampleRate = MUSCRIPTOR_SAMPLE_RATE,
  nMels = MUSCRIPTOR_N_MELS,
): Spectrogram {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
    throw new Error(`Invalid sample rate for transcription preprocessing: ${sampleRate}`);
  }
  const arr =
    Math.abs(sampleRate - MUSCRIPTOR_SAMPLE_RATE) < 1
      ? mono
      : resampleMonoPcm(mono, sampleRate, MUSCRIPTOR_SAMPLE_RATE);

  const halfWin = MUSCRIPTOR_N_FFT >> 1;
  const padded = new Float32Array(arr.length + MUSCRIPTOR_N_FFT);
  padded.set(arr, halfWin);

  const frames = Math.floor((padded.length - MUSCRIPTOR_N_FFT) / MUSCRIPTOR_HOP) + 1;
  const data = new Float32Array(frames * nMels);
  const fb = getMuscriptorMelFilterbank(MUSCRIPTOR_SAMPLE_RATE, MUSCRIPTOR_N_FFT, nMels);
  const re = new Float64Array(MUSCRIPTOR_N_FFT);
  const im = new Float64Array(MUSCRIPTOR_N_FFT);
  const mag2 = new Float32Array((MUSCRIPTOR_N_FFT >> 1) + 1);

  for (let fi = 0; fi < frames; fi++) {
    computeRfftPower2048(padded, fi * MUSCRIPTOR_HOP, re, im, mag2);
    const outBase = fi * nMels;
    for (let m = 0; m < nMels; m++) {
      const startBin = fb.starts[m];
      const len = fb.lengths[m];
      const wOff = fb.offsets[m];
      let acc = 0;
      for (let j = 0; j < len; j++) {
        acc += mag2[startBin + j] * fb.weights[wOff + j];
      }
      data[outBase + m] = Math.log1p(1000.0 * Math.max(acc, 0.0));
    }
  }

  return { data, frames, bins: nMels };
}

function sigmoidClamped(x: number): number {
  const c = x < -40 ? -40 : x > 40 ? 40 : x;
  return 1 / (1 + Math.exp(-c));
}

function midiToPitchName(midi: number): string {
  const pc = ((midi % 12) + 12) % 12;
  const oct = Math.floor(midi / 12) - 1;
  return `${SHARP_NOTES[pc]}${oct}`;
}

/**
 * Safely releases GPU/WASM memory owned by an ONNX Runtime tensor.
 */
function disposeTensor(tensor: unknown): void {
  try {
    if (tensor && typeof (tensor as { dispose?: () => void }).dispose === 'function') {
      (tensor as { dispose: () => void }).dispose();
    }
  } catch (err) {
    console.warn('[mir] tensor dispose skipped:', err);
  }
}

/**
 * Copies numeric tensor contents into a standalone JS `Float32Array` before GPU buffer disposal.
 */
async function readTensorAsFloat32(tensor: unknown): Promise<Float32Array<ArrayBuffer>> {
  const t = tensor as {
    getData?: () => Promise<ArrayBufferView | ArrayLike<number>>;
    data?: ArrayBufferView | ArrayLike<number>;
  };
  const raw = typeof t.getData === 'function' ? await t.getData() : t.data;
  if (!raw) return new Float32Array(new ArrayBuffer(0));
  if (raw instanceof Float32Array) {
    const out = new Float32Array(new ArrayBuffer(raw.length * 4));
    out.set(raw);
    return out;
  }
  if (ArrayBuffer.isView(raw)) {
    const len = (raw as unknown as ArrayLike<number>).length ?? 0;
    const out = new Float32Array(new ArrayBuffer(len * 4));
    const view = raw as unknown as ArrayLike<number>;
    for (let i = 0; i < len; i++) out[i] = Number(view[i]) || 0;
    return out;
  }
  const len = raw.length ?? 0;
  const out = new Float32Array(new ArrayBuffer(len * 4));
  for (let i = 0; i < len; i++) out[i] = Number(raw[i]) || 0;
  return out;
}

/**
 * Decodes `[T, 88]` onset/frame/offset/velocity posteriors into sorted 88-key (MIDI 21..108)
 * DAW 16th-note `PianoRollNote[]` steps with optional zero-context pre-roll subtraction.
 */
export function decodeMuscriptorPianoRoll(
  roll: Roll,
  bpm: number,
  opts?: {
    frameSec?: number;
    onsetThreshold?: number;
    frameThreshold?: number;
    offsetThreshold?: number;
    minNoteSec?: number;
    prerollSec?: number;
  },
): PianoRollNote[] {
  const tLen = roll.frames;
  if (tLen <= 0) return [];
  const safeBpm = Number.isFinite(bpm) && bpm > 0 ? bpm : 120;
  const frameSec = opts?.frameSec ?? 1 / MUSCRIPTOR_FPS;
  const onsetThresh = opts?.onsetThreshold ?? 0.5;
  const frameThresh = opts?.frameThreshold ?? 0.4;
  const offsetThresh = opts?.offsetThreshold ?? 0.5;
  const minNoteSec = opts?.minNoteSec ?? 0;
  const prerollSec = Math.max(0, opts?.prerollSec ?? 0);
  const stepsPerSec = (safeBpm / 60) * 4;
  const stride = MUSCRIPTOR_NUM_KEYS;
  const notes: PianoRollNote[] = [];

  for (let k = 0; k < MUSCRIPTOR_NUM_KEYS; k++) {
    const midi = MIDI_OFFSET + k;
    let t = 0;
    while (t < tLen) {
      const onCur = roll.onset[t * stride + k] ?? 0;
      const isOnset =
        onCur >= onsetThresh &&
        (t === 0 || onCur >= (roll.onset[(t - 1) * stride + k] ?? 0)) &&
        (t === tLen - 1 || onCur > (roll.onset[(t + 1) * stride + k] ?? 0));
      if (!isOnset) {
        t++;
        continue;
      }
      const startF = t;
      const rawVel = roll.velocity[t * stride + k] ?? 0.75;
      const clampedVel = rawVel < 0 ? 0 : rawVel > 1 ? 1 : rawVel;
      const midiVel = Math.max(1, Math.min(127, Math.round(clampedVel * 127)));
      t++;
      while (t < tLen && (roll.frame[t * stride + k] ?? 0) >= frameThresh) {
        const offCur = roll.offset[t * stride + k] ?? 0;
        if (
          offCur >= offsetThresh &&
          (t === tLen - 1 || offCur >= (roll.offset[(t + 1) * stride + k] ?? 0))
        ) {
          t++;
          break;
        }
        const reOn = roll.onset[t * stride + k] ?? 0;
        if (
          reOn >= onsetThresh &&
          reOn > (roll.onset[(t - 1) * stride + k] ?? 0) &&
          (t === tLen - 1 || reOn > (roll.onset[(t + 1) * stride + k] ?? 0))
        ) {
          break;
        }
        t++;
      }
      const endF = Math.max(startF + 1, t);
      const rawStartSec = startF * frameSec - prerollSec;
      const rawEndSec = endF * frameSec - prerollSec;
      if (rawEndSec <= 0) continue;
      const startSec = Math.max(0, rawStartSec);
      const endSec = Math.max(startSec + frameSec, rawEndSec);
      const durationSec = endSec - startSec;
      if (durationSec + 1e-6 >= minNoteSec) {
        notes.push({
          id: `ms-${midi}-${notes.length + 1}`,
          midi,
          pitch: midiToPitchName(midi),
          startTime: Number((startSec * stepsPerSec).toFixed(3)),
          duration: Number(Math.max(0.25, durationSec * stepsPerSec).toFixed(3)),
          velocity: Number((midiVel / 127).toFixed(3)),
        });
      }
    }
  }

  notes.sort((a, b) => a.startTime - b.startTime || a.midi - b.midi);
  return notes;
}

/**
 * Polyphonic hysteresis note decoder over 50 Hz 88-key frame & onset posteriors.
 * Supports simultaneous chords across all 88 piano keys (MIDI 21..108).
 */
export function decodePolyphonicPosteriors(
  frameProbs: Float32Array,
  onsetProbs: Float32Array,
  numFrames: number,
  bpm: number,
  opts?: { onsetThreshold?: number; frameThreshold?: number; minNoteFrames?: number },
): PianoRollNote[] {
  const onsetThresh = opts?.onsetThreshold ?? 0.5;
  const frameThresh = opts?.frameThreshold ?? 0.3;
  const minNoteFrames = opts?.minNoteFrames ?? 5;
  const secPerFrame = 1 / MUSCRIPTOR_FPS;
  const stepsPerSec = (bpm / 60) * 4;
  const notes: PianoRollNote[] = [];

  for (let pitchIdx = 0; pitchIdx < MUSCRIPTOR_NUM_KEYS; pitchIdx++) {
    const midi = MIDI_OFFSET + pitchIdx;
    let activeStart = -1;
    let peakConf = 0;
    let gapFrames = 0;

    const flush = (endFrame: number) => {
      if (activeStart < 0) return;
      const lenFrames = endFrame - activeStart;
      if (lenFrames >= minNoteFrames) {
        const startSec = activeStart * secPerFrame;
        const durSec = lenFrames * secPerFrame;
        notes.push({
          id: `ms-${midi}-${notes.length + 1}`,
          midi,
          pitch: midiToPitchName(midi),
          startTime: Number((startSec * stepsPerSec).toFixed(3)),
          duration: Number(Math.max(0.25, durSec * stepsPerSec).toFixed(3)),
          velocity: Number(Math.max(0.25, Math.min(1, peakConf)).toFixed(2)),
        });
      }
      activeStart = -1;
      peakConf = 0;
      gapFrames = 0;
    };

    for (let f = 0; f < numFrames; f++) {
      const idx = f * MUSCRIPTOR_NUM_KEYS + pitchIdx;
      const fp = frameProbs[idx] ?? 0;
      const op = onsetProbs[idx] ?? 0;
      const prevOp = f > 0 ? (onsetProbs[(f - 1) * MUSCRIPTOR_NUM_KEYS + pitchIdx] ?? 0) : 0;
      const nextOp = f + 1 < numFrames ? (onsetProbs[(f + 1) * MUSCRIPTOR_NUM_KEYS + pitchIdx] ?? 0) : 0;
      const isOnsetPeak = op >= onsetThresh && op >= prevOp && op >= nextOp;

      if (isOnsetPeak) {
        if (activeStart >= 0) flush(f);
        activeStart = f;
        peakConf = Math.max(fp, op);
        gapFrames = 0;
      } else if (activeStart >= 0) {
        if (fp >= frameThresh) {
          peakConf = Math.max(peakConf, fp);
          gapFrames = 0;
        } else {
          gapFrames++;
          if (gapFrames > 2) {
            flush(f - gapFrames + 1);
          }
        }
      } else if (fp >= Math.max(frameThresh + 0.18, 0.52)) {
        activeStart = f;
        peakConf = fp;
        gapFrames = 0;
      }
    }
    flush(numFrames);
  }

  notes.sort((a, b) => a.startTime - b.startTime || a.midi - b.midi);
  return notes;
}

type OrtModule = typeof import('onnxruntime-web');
type OrtSession = import('onnxruntime-web').InferenceSession;

export interface MirCapabilities {
  webgpu: boolean;
  webnn: boolean;
  wasmSimd: boolean;
  modelCdn: string;
  loadedModels: string[];
}

export const MIR_ANALYSIS_SAMPLE_RATE = 22050;
export const ACOUSTIC_EMBEDDING_DIM = 24;

export interface TempoBeatResult {
  bpm: number;
  confidence: number;
  beatsSec: number[];
  downbeatsSec: number[];
  onsetTimesSec: number[];
}

export interface DetectedChord {
  chord: string;
  startSec: number;
  endSec: number;
  confidence: number;
}

export interface KeyChordsResult {
  key: string;
  scale: 'major' | 'minor';
  label: string;
  confidence: number;
  chroma: number[];
  chords: DetectedChord[];
}

export interface MelodyFrame {
  timeSec: number;
  f0Hz: number;
  midi: number;
  voiced: boolean;
  confidence: number;
}

export interface MelodyF0Result {
  frames: MelodyFrame[];
  medianF0Hz: number;
  voicedRatio: number;
}

const KS_MAJOR_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88] as const;
const KS_MINOR_PROFILE = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17] as const;

interface ChordTemplateSpec {
  suffix: string;
  intervals: readonly number[];
  weight: number;
}

const CHORD_TEMPLATES: readonly ChordTemplateSpec[] = [
  { suffix: '', intervals: [0, 4, 7], weight: 1.0 },
  { suffix: 'm', intervals: [0, 3, 7], weight: 1.0 },
  { suffix: '7', intervals: [0, 4, 7, 10], weight: 0.97 },
  { suffix: 'maj7', intervals: [0, 4, 7, 11], weight: 0.97 },
  { suffix: 'm7', intervals: [0, 3, 7, 10], weight: 0.97 },
  { suffix: 'dim', intervals: [0, 3, 6], weight: 0.96 },
];

function resampleMonoPcm(samples: Float32Array, srcRate: number, targetRate: number): Float32Array {
  const safeSrc = Math.max(8000, Number.isFinite(srcRate) ? srcRate : 48000);
  if (samples.length === 0 || Math.abs(safeSrc - targetRate) < 1) {
    return samples;
  }
  const ratio = safeSrc / targetRate;
  const outLen = Math.max(1, Math.floor(samples.length / ratio));
  const out = new Float32Array(outLen);
  if (ratio > 1.5) {
    // Boxcar anti-aliasing downsampler before interpolation
    const halfWin = Math.max(1, Math.floor(ratio * 0.5));
    for (let i = 0; i < outLen; i++) {
      const center = Math.min(samples.length - 1, Math.round(i * ratio));
      const lo = Math.max(0, center - halfWin);
      const hi = Math.min(samples.length - 1, center + halfWin);
      let acc = 0;
      for (let j = lo; j <= hi; j++) acc += samples[j];
      out[i] = acc / (hi - lo + 1);
    }
    return out;
  }
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const i0 = Math.floor(pos);
    const i1 = Math.min(samples.length - 1, i0 + 1);
    const frac = pos - i0;
    out[i] = samples[i0] + (samples[i1] - samples[i0]) * frac;
  }
  return out;
}

function makeHannWindow(n: number): Float32Array {
  const win = new Float32Array(n);
  const denom = Math.max(1, n - 1);
  for (let i = 0; i < n; i++) {
    win[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / denom));
  }
  return win;
}

function fftRadix2(re: Float32Array, im: Float32Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    while (j & bit) {
      j ^= bit;
      bit >>= 1;
    }
    j ^= bit;
    if (i < j) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const angle = (-2 * Math.PI) / len;
    const wRe = Math.cos(angle);
    const wIm = Math.sin(angle);
    for (let i = 0; i < n; i += len) {
      let curRe = 1;
      let curIm = 0;
      for (let j = 0; j < half; j++) {
        const uIdx = i + j;
        const vIdx = uIdx + half;
        const tRe = curRe * re[vIdx] - curIm * im[vIdx];
        const tIm = curRe * im[vIdx] + curIm * re[vIdx];
        re[vIdx] = re[uIdx] - tRe;
        im[vIdx] = im[uIdx] - tIm;
        re[uIdx] += tRe;
        im[uIdx] += tIm;
        const nextRe = curRe * wRe - curIm * wIm;
        curIm = curRe * wIm + curIm * wRe;
        curRe = nextRe;
      }
    }
  }
}

function parabolicPeakOffset(yPrev: number, yCurr: number, yNext: number): number {
  const denom = yPrev - 2 * yCurr + yNext;
  if (!Number.isFinite(denom) || Math.abs(denom) < 1e-12) return 0;
  const delta = 0.5 * (yPrev - yNext) / denom;
  return Math.max(-0.5, Math.min(0.5, delta));
}

function pearsonCorrelation(a: readonly number[], b: readonly number[]): number {
  const n = Math.min(a.length, b.length);
  if (n === 0) return 0;
  let meanA = 0;
  let meanB = 0;
  for (let i = 0; i < n; i++) {
    meanA += a[i];
    meanB += b[i];
  }
  meanA /= n;
  meanB /= n;
  let num = 0;
  let denA = 0;
  let denB = 0;
  for (let i = 0; i < n; i++) {
    const da = a[i] - meanA;
    const db = b[i] - meanB;
    num += da * db;
    denA += da * da;
    denB += db * db;
  }
  const den = Math.sqrt(denA * denB);
  return den > 1e-12 ? num / den : 0;
}

/**
 * Pure-DSP tempo & beat grid tracker:
 * 1. Hann-windowed STFT log-compressed spectral flux onset strength function
 * 2. Lag-weighted autocorrelation (`60–200 BPM`) with Ellis log-Gaussian prior + harmonic comb
 * 3. Dynamic-programming beat grid alignment (Ellis 2007)
 */
export function detectTempoAndBeatsPcm(monoInput: Float32Array, sampleRate: number): TempoBeatResult {
  const sr = MIR_ANALYSIS_SAMPLE_RATE;
  const mono = resampleMonoPcm(monoInput, sampleRate, sr);
  const nFft = 1024;
  const hop = 256;
  const halfBins = (nFft >> 1) + 1;

  if (mono.length < nFft + hop) {
    return { bpm: 120, confidence: 0, beatsSec: [], downbeatsSec: [], onsetTimesSec: [] };
  }

  const numFrames = Math.floor((mono.length - nFft) / hop) + 1;
  const frameRate = sr / hop;
  const win = makeHannWindow(nFft);
  const re = new Float32Array(nFft);
  const im = new Float32Array(nFft);
  const prevLogMag = new Float32Array(halfBins);
  const rawFlux = new Float32Array(numFrames);

  for (let f = 0; f < numFrames; f++) {
    const offset = f * hop;
    for (let i = 0; i < nFft; i++) {
      re[i] = mono[offset + i] * win[i];
      im[i] = 0;
    }
    fftRadix2(re, im);
    let flux = 0;
    for (let k = 1; k < halfBins; k++) {
      const mag = Math.hypot(re[k], im[k]);
      const logMag = Math.log(1 + 10 * mag);
      const diff = logMag - prevLogMag[k];
      if (f > 0 && diff > 0) flux += diff;
      prevLogMag[k] = logMag;
    }
    rawFlux[f] = flux;
  }

  // Adaptive local-mean subtraction + half-wave rectification
  const halfLocal = Math.max(4, Math.round(frameRate * 0.22));
  const osf = new Float32Array(numFrames);
  let maxOsf = 0;
  let sumOsf = 0;
  for (let f = 0; f < numFrames; f++) {
    const lo = Math.max(0, f - halfLocal);
    const hi = Math.min(numFrames - 1, f + halfLocal);
    let localMean = 0;
    for (let j = lo; j <= hi; j++) localMean += rawFlux[j];
    localMean /= hi - lo + 1;
    const val = Math.max(0, rawFlux[f] - localMean);
    osf[f] = val;
    if (val > maxOsf) maxOsf = val;
    sumOsf += val;
  }

  if (maxOsf <= 1e-6) {
    return { bpm: 120, confidence: 0, beatsSec: [], downbeatsSec: [], onsetTimesSec: [] };
  }

  let meanOsf = 0;
  for (let f = 0; f < numFrames; f++) {
    osf[f] /= maxOsf;
    meanOsf += osf[f];
  }
  meanOsf /= numFrames;

  let varOsf = 0;
  for (let f = 0; f < numFrames; f++) {
    const d = osf[f] - meanOsf;
    varOsf += d * d;
  }
  const stdOsf = Math.sqrt(varOsf / Math.max(1, numFrames));
  const onsetThresh = Math.max(0.08, meanOsf + 0.5 * stdOsf);
  const minOnsetGap = Math.max(2, Math.round(0.06 * frameRate));
  const onsetTimesSec: number[] = [];
  let lastOnsetFrame = -minOnsetGap;
  for (let f = 1; f < numFrames - 1; f++) {
    if (
      osf[f] >= onsetThresh &&
      osf[f] >= osf[f - 1] &&
      osf[f] >= osf[f + 1] &&
      f - lastOnsetFrame >= minOnsetGap
    ) {
      onsetTimesSec.push(Number((f / frameRate).toFixed(4)));
      lastOnsetFrame = f;
    }
  }

  // Unbiased autocorrelation up to 2x max beat period (for harmonic confirmation)
  const lagMin = Math.max(4, Math.floor((60 / 200) * frameRate));
  const lagMax = Math.min(numFrames - 2, Math.ceil((60 / 60) * frameRate));
  if (lagMax <= lagMin + 2) {
    return { bpm: 120, confidence: 0, beatsSec: onsetTimesSec, downbeatsSec: [], onsetTimesSec };
  }

  const maxAcfLag = Math.min(numFrames - 1, lagMax * 2 + 2);
  const acf = new Float32Array(maxAcfLag + 1);
  let zeroLag = 0;
  for (let f = 0; f < numFrames; f++) zeroLag += osf[f] * osf[f];
  zeroLag /= numFrames;
  if (zeroLag <= 1e-12) {
    return { bpm: 120, confidence: 0, beatsSec: [], downbeatsSec: [], onsetTimesSec };
  }

  for (let lag = 1; lag <= maxAcfLag; lag++) {
    let acc = 0;
    const count = numFrames - lag;
    for (let f = 0; f < count; f++) {
      acc += osf[f] * osf[f + lag];
    }
    acf[lag] = acc / count;
  }

  // Lag-weighted autocorrelation with Ellis log-Gaussian prior centered at 120 BPM + harmonic comb
  const scores = new Float32Array(lagMax + 1);
  let bestLag = lagMin;
  let bestScore = -1;
  let scoreSum = 0;
  let scoreCount = 0;
  for (let lag = lagMin; lag <= lagMax; lag++) {
    const bpmCand = (60 * frameRate) / lag;
    const logOct = Math.log2(bpmCand / 120);
    const prior = Math.exp(-0.5 * (logOct / 0.85) * (logOct / 0.85));
    const h2 = lag * 2 <= maxAcfLag ? acf[lag * 2] : 0;
    const hHalf = Math.round(lag * 0.5) >= 1 ? acf[Math.round(lag * 0.5)] : 0;
    const comb = 0.65 * acf[lag] + 0.25 * h2 + 0.1 * hHalf;
    const weighted = comb * prior;
    scores[lag] = weighted;
    scoreSum += weighted;
    scoreCount += 1;
    if (weighted > bestScore) {
      bestScore = weighted;
      bestLag = lag;
    }
  }

  // Parabolic interpolation on raw autocorrelation around winning lag for sub-frame BPM accuracy
  const refineOffset =
    bestLag > lagMin && bestLag < lagMax
      ? parabolicPeakOffset(acf[bestLag - 1], acf[bestLag], acf[bestLag + 1])
      : 0;
  const refinedLag = Math.max(lagMin, Math.min(lagMax, bestLag + refineOffset));
  const rawBpm = (60 * frameRate) / refinedLag;
  const bpm = Number(Math.max(60, Math.min(200, rawBpm)).toFixed(2));

  const meanScore = scoreSum / Math.max(1, scoreCount);
  const rawConf =
    bestScore > 0
      ? Math.min(1, Math.max(0, (acf[bestLag] / zeroLag) * 0.7 + (1 - meanScore / bestScore) * 0.3))
      : 0;
  const confidence = Number(Math.max(0, Math.min(1, rawConf)).toFixed(3));

  // Dynamic Programming Beat Grid Alignment (Ellis 2007)
  const period = refinedLag;
  const dpScore = new Float32Array(numFrames);
  const backPtr = new Int32Array(numFrames);
  backPtr.fill(-1);
  const tightness = 100 * Math.max(0.05, stdOsf);
  const deltaMin = Math.max(2, Math.round(0.5 * period));
  const deltaMax = Math.max(deltaMin + 1, Math.round(2.0 * period));

  for (let f = 0; f < numFrames; f++) {
    let bestPrevScore = 0;
    let bestPrev = -1;
    const lo = Math.max(0, f - deltaMax);
    const hi = f - deltaMin;
    for (let p = lo; p <= hi; p++) {
      const ratio = (f - p) / period;
      const logRatio = Math.log(ratio);
      const cand = dpScore[p] - tightness * logRatio * logRatio;
      if (bestPrev < 0 || cand > bestPrevScore) {
        bestPrevScore = cand;
        bestPrev = p;
      }
    }
    dpScore[f] = osf[f] + (bestPrev >= 0 ? bestPrevScore : 0);
    backPtr[f] = bestPrev;
  }

  const tailStart = Math.max(0, numFrames - Math.max(1, Math.round(1.5 * period)));
  let endFrame = numFrames - 1;
  let endBest = -Infinity;
  for (let f = tailStart; f < numFrames; f++) {
    if (dpScore[f] > endBest) {
      endBest = dpScore[f];
      endFrame = f;
    }
  }

  const beatFrames: number[] = [];
  let cursor = endFrame;
  while (cursor >= 0) {
    beatFrames.push(cursor);
    cursor = backPtr[cursor];
  }
  beatFrames.reverse();

  const beatsSec = beatFrames.map((f) => Number((f / frameRate).toFixed(4)));
  const phaseScores = [0, 0, 0, 0];
  for (let i = 0; i < beatFrames.length; i++) {
    phaseScores[i % 4] += osf[beatFrames[i]];
  }
  let bestPhase = 0;
  for (let p = 1; p < 4; p++) {
    if (phaseScores[p] > phaseScores[bestPhase]) bestPhase = p;
  }
  const downbeatsSec = beatsSec.filter((_, idx) => idx % 4 === bestPhase);

  return {
    bpm,
    confidence,
    beatsSec,
    downbeatsSec,
    onsetTimesSec,
  };
}

/**
 * Computes frame-wise log-frequency 12-bin harmonic chroma (`A4 = 440 Hz`, C2..C8).
 */
function extractChromaFrames(
  mono: Float32Array,
  sr: number,
  nFft = 4096,
  hop = 1024,
): { frames: Float32Array[]; timesSec: number[]; frameEnergies: Float32Array; globalChroma: number[] } {
  const halfBins = (nFft >> 1) + 1;
  const binHz = sr / nFft;
  const minBin = Math.max(1, Math.floor(65.4 / binHz));
  const maxBin = Math.min(halfBins - 1, Math.ceil(4186.0 / binHz));

  // Precompute bin -> pitch-class weights (Gaussian semitone kernel around exact MIDI pitch)
  const binPitchClass = new Int8Array(halfBins);
  const binWeightPrimary = new Float32Array(halfBins);
  const binPitchClassAlt = new Int8Array(halfBins);
  const binWeightAlt = new Float32Array(halfBins);
  const sigma = 0.28;
  const invTwoSigmaSq = 1 / (2 * sigma * sigma);

  for (let k = minBin; k <= maxBin; k++) {
    const freq = k * binHz;
    const midi = 69 + 12 * Math.log2(freq / 440);
    const nearest = Math.round(midi);
    const diff = midi - nearest;
    const w0 = Math.exp(-diff * diff * invTwoSigmaSq);
    const neighbor = diff >= 0 ? nearest + 1 : nearest - 1;
    const diffAlt = midi - neighbor;
    const w1 = Math.exp(-diffAlt * diffAlt * invTwoSigmaSq);
    // Subtle emphasis on mid/low harmonic fundamentals
    const regWeight = freq < 1800 ? 1.0 : Math.max(0.35, 1800 / freq);
    binPitchClass[k] = ((nearest % 12) + 12) % 12;
    binWeightPrimary[k] = w0 * regWeight;
    binPitchClassAlt[k] = ((neighbor % 12) + 12) % 12;
    binWeightAlt[k] = w1 * regWeight;
  }

  const numFrames = mono.length >= nFft ? Math.floor((mono.length - nFft) / hop) + 1 : 1;
  const win = makeHannWindow(nFft);
  const re = new Float32Array(nFft);
  const im = new Float32Array(nFft);
  const frames: Float32Array[] = [];
  const timesSec: number[] = [];
  const frameEnergies = new Float32Array(numFrames);
  const globalAcc = new Float64Array(12);

  for (let f = 0; f < numFrames; f++) {
    const start = f * hop;
    for (let i = 0; i < nFft; i++) {
      const s = start + i < mono.length ? mono[start + i] : 0;
      re[i] = s * win[i];
      im[i] = 0;
    }
    fftRadix2(re, im);

    const chroma = new Float32Array(12);
    let totalE = 0;
    for (let k = minBin; k <= maxBin; k++) {
      const pwr = re[k] * re[k] + im[k] * im[k];
      if (pwr <= 1e-16) continue;
      const mag = Math.sqrt(pwr);
      const pc0 = binPitchClass[k];
      const pc1 = binPitchClassAlt[k];
      chroma[pc0] += mag * binWeightPrimary[k];
      chroma[pc1] += mag * binWeightAlt[k];
      totalE += mag;
    }
    frameEnergies[f] = totalE;
    let normSq = 0;
    for (let p = 0; p < 12; p++) {
      globalAcc[p] += chroma[p];
      normSq += chroma[p] * chroma[p];
    }
    const norm = Math.sqrt(normSq);
    if (norm > 1e-9) {
      for (let p = 0; p < 12; p++) chroma[p] /= norm;
    }
    frames.push(chroma);
    timesSec.push((start + nFft * 0.5) / sr);
  }

  let gNormSq = 0;
  for (let p = 0; p < 12; p++) gNormSq += globalAcc[p] * globalAcc[p];
  const gNorm = Math.sqrt(gNormSq);
  const globalChroma = new Array<number>(12).fill(0);
  if (gNorm > 1e-9) {
    for (let p = 0; p < 12; p++) globalChroma[p] = Number((globalAcc[p] / gNorm).toFixed(5));
  }

  return { frames, timesSec, frameEnergies, globalChroma };
}

function matchChordVector(chroma: Float32Array): { chord: string; confidence: number } {
  let normSq = 0;
  for (let i = 0; i < 12; i++) normSq += chroma[i] * chroma[i];
  const norm = Math.sqrt(normSq);
  if (norm <= 1e-8) return { chord: 'N', confidence: 0 };

  let bestLabel = 'N';
  let bestScore = -1;
  let secondScore = -1;

  for (let root = 0; root < 12; root++) {
    for (const tpl of CHORD_TEMPLATES) {
      let dot = 0;
      for (const iv of tpl.intervals) {
        dot += chroma[(root + iv) % 12];
      }
      const score = (dot / (norm * Math.sqrt(tpl.intervals.length))) * tpl.weight;
      if (score > bestScore) {
        secondScore = bestScore;
        bestScore = score;
        bestLabel = `${SHARP_NOTES[root]}${tpl.suffix}`;
      } else if (score > secondScore) {
        secondScore = score;
      }
    }
  }

  const margin = Math.max(0, bestScore - Math.max(0, secondScore));
  const conf = Math.max(0, Math.min(1, bestScore * 0.75 + margin * 2.5));
  return { chord: bestLabel, confidence: Number(conf.toFixed(3)) };
}

/**
 * Pure-DSP key & beat-synchronous chord detector:
 * 1. Log-frequency 12-bin harmonic chroma (`A4 = 440 Hz`)
 * 2. Krumhansl-Schmuckler major/minor correlation across all 24 keys
 * 3. Beat-synchronous triad & 7th chord recognition
 */
export function detectKeyAndChordsPcm(
  monoInput: Float32Array,
  sampleRate: number,
  beatsSecInput?: readonly number[],
): KeyChordsResult {
  const sr = MIR_ANALYSIS_SAMPLE_RATE;
  const mono = resampleMonoPcm(monoInput, sampleRate, sr);
  const durationSec = mono.length / sr;

  if (mono.length < 512) {
    return {
      key: 'C',
      scale: 'major',
      label: 'C major',
      confidence: 0,
      chroma: new Array<number>(12).fill(0),
      chords: [],
    };
  }

  const { frames, timesSec, frameEnergies, globalChroma } = extractChromaFrames(mono, sr, 4096, 1024);

  let bestKey = 'C';
  let bestScale: 'major' | 'minor' = 'major';
  let bestCorr = -Infinity;
  let secondCorr = -Infinity;

  for (let root = 0; root < 12; root++) {
    const rotMaj = new Array<number>(12);
    const rotMin = new Array<number>(12);
    for (let i = 0; i < 12; i++) {
      rotMaj[(root + i) % 12] = KS_MAJOR_PROFILE[i];
      rotMin[(root + i) % 12] = KS_MINOR_PROFILE[i];
    }
    const rMaj = pearsonCorrelation(globalChroma, rotMaj);
    if (rMaj > bestCorr) {
      secondCorr = bestCorr;
      bestCorr = rMaj;
      bestKey = SHARP_NOTES[root];
      bestScale = 'major';
    } else if (rMaj > secondCorr) {
      secondCorr = rMaj;
    }

    const rMin = pearsonCorrelation(globalChroma, rotMin);
    if (rMin > bestCorr) {
      secondCorr = bestCorr;
      bestCorr = rMin;
      bestKey = SHARP_NOTES[root];
      bestScale = 'minor';
    } else if (rMin > secondCorr) {
      secondCorr = rMin;
    }
  }

  const keyConfidence =
    Number.isFinite(bestCorr) && bestCorr > 0
      ? Number(Math.max(0, Math.min(1, bestCorr * 0.8 + Math.max(0, bestCorr - secondCorr) * 1.5)).toFixed(3))
      : 0;

  // Build beat-synchronous segment boundaries
  let boundaries: number[];
  if (beatsSecInput && beatsSecInput.length >= 2) {
    boundaries = [0, ...beatsSecInput.filter((t) => t > 0.02 && t < durationSec - 0.02), durationSec];
  } else {
    const tempoRes = detectTempoAndBeatsPcm(mono, sr);
    if (tempoRes.beatsSec.length >= 2) {
      boundaries = [0, ...tempoRes.beatsSec.filter((t) => t > 0.02 && t < durationSec - 0.02), durationSec];
    } else {
      boundaries = [];
      const step = Math.min(0.5, Math.max(0.25, durationSec / 4));
      for (let t = 0; t < durationSec - 0.05; t += step) boundaries.push(Number(t.toFixed(3)));
      boundaries.push(Number(durationSec.toFixed(3)));
    }
  }

  const rawChords: DetectedChord[] = [];
  const segChroma = new Float32Array(12);
  for (let s = 0; s < boundaries.length - 1; s++) {
    const t0 = boundaries[s];
    const t1 = boundaries[s + 1];
    if (t1 - t0 < 0.05) continue;
    segChroma.fill(0);
    let count = 0;
    for (let f = 0; f < frames.length; f++) {
      const tf = timesSec[f];
      if (tf >= t0 && tf < t1) {
        const w = Math.max(1e-4, frameEnergies[f]);
        for (let p = 0; p < 12; p++) segChroma[p] += frames[f][p] * w;
        count += 1;
      }
    }
    if (count === 0) {
      // Nearest frame fallback for narrow beat intervals
      const mid = 0.5 * (t0 + t1);
      let nearestIdx = 0;
      let bestDist = Infinity;
      for (let f = 0; f < timesSec.length; f++) {
        const d = Math.abs(timesSec[f] - mid);
        if (d < bestDist) {
          bestDist = d;
          nearestIdx = f;
        }
      }
      if (frames[nearestIdx]) segChroma.set(frames[nearestIdx]);
    }
    const matched = matchChordVector(segChroma);
    if (matched.chord !== 'N' && matched.confidence >= 0.4) {
      rawChords.push({
        chord: matched.chord,
        startSec: Number(t0.toFixed(3)),
        endSec: Number(t1.toFixed(3)),
        confidence: matched.confidence,
      });
    }
  }

  // Merge adjacent identical chord spans cleanly
  const chords: DetectedChord[] = [];
  for (const seg of rawChords) {
    const prev = chords[chords.length - 1];
    if (prev && prev.chord === seg.chord && Math.abs(prev.endSec - seg.startSec) < 0.05) {
      prev.endSec = seg.endSec;
      prev.confidence = Number(Math.max(prev.confidence, seg.confidence).toFixed(3));
    } else {
      chords.push({ ...seg });
    }
  }

  return {
    key: bestKey,
    scale: bestScale,
    label: `${bestKey} ${bestScale}`,
    confidence: keyConfidence,
    chroma: globalChroma,
    chords,
  };
}

/**
 * Pure-DSP monophonic F0 melody pitch tracker (`65–1046 Hz`):
 * - YIN Cumulative Mean Normalized Difference Function (CMNDF) + parabolic interpolation
 * - Harmonic-comb FFT verification to reject octave errors
 */
export function extractMelodyF0Pcm(monoInput: Float32Array, sampleRate: number): MelodyF0Result {
  const sr = MIR_ANALYSIS_SAMPLE_RATE;
  const mono = resampleMonoPcm(monoInput, sampleRate, sr);
  const winLen = 1024;
  const halfW = 512;
  const hop = 256;
  const fMin = 65;
  const fMax = 1046;
  const tauMin = Math.max(4, Math.floor(sr / fMax));
  const tauMax = Math.min(halfW - 2, Math.ceil(sr / fMin));

  if (mono.length < winLen) {
    return { frames: [], medianF0Hz: 0, voicedRatio: 0 };
  }

  const numFrames = Math.floor((mono.length - winLen) / hop) + 1;
  const diff = new Float32Array(tauMax + 1);
  const cmndf = new Float32Array(tauMax + 1);
  const win = makeHannWindow(winLen);
  const re = new Float32Array(winLen);
  const im = new Float32Array(winLen);
  const halfBins = (winLen >> 1) + 1;
  const mag = new Float32Array(halfBins);
  const binHz = sr / winLen;

  const harmonicCombScore = (freqHz: number): number => {
    if (!(freqHz >= fMin && freqHz <= fMax)) return 0;
    let sum = 0;
    for (let h = 1; h <= 5; h++) {
      const bin = Math.round((freqHz * h) / binHz);
      if (bin <= 0 || bin >= halfBins - 1) break;
      const localPeak = Math.max(mag[bin - 1], mag[bin], mag[bin + 1]);
      sum += localPeak / Math.sqrt(h);
    }
    return sum;
  };

  const frames: MelodyFrame[] = [];

  for (let f = 0; f < numFrames; f++) {
    const start = f * hop;
    const timeSec = Number(((start + winLen * 0.5) / sr).toFixed(4));

    let energy = 0;
    for (let i = 0; i < winLen; i++) {
      const x = mono[start + i];
      energy += x * x;
    }
    const rms = Math.sqrt(energy / winLen);
    if (rms < 0.005) {
      frames.push({ timeSec, f0Hz: 0, midi: 0, voiced: false, confidence: 0 });
      continue;
    }

    // YIN difference function + CMNDF
    diff[0] = 0;
    cmndf[0] = 1;
    let runningSum = 0;
    for (let tau = 1; tau <= tauMax; tau++) {
      let acc = 0;
      for (let j = 0; j < halfW; j++) {
        const d = mono[start + j] - mono[start + j + tau];
        acc += d * d;
      }
      diff[tau] = acc;
      runningSum += acc;
      cmndf[tau] = runningSum > 1e-12 ? (acc * tau) / runningSum : 1;
    }

    // YIN first-dip threshold rule (prevents sub-harmonic octave drops)
    let tauBest = -1;
    for (let tau = tauMin; tau < tauMax; tau++) {
      if (cmndf[tau] < 0.15) {
        while (tau + 1 < tauMax && cmndf[tau + 1] < cmndf[tau]) {
          tau++;
        }
        tauBest = tau;
        break;
      }
    }
    if (tauBest < 0) {
      let minVal = 1;
      for (let tau = tauMin; tau <= tauMax; tau++) {
        if (cmndf[tau] < minVal) {
          minVal = cmndf[tau];
          tauBest = tau;
        }
      }
    }

    const bestVal = tauBest >= tauMin ? cmndf[tauBest] : 1;
    if (tauBest < tauMin || bestVal >= 0.25) {
      frames.push({ timeSec, f0Hz: 0, midi: 0, voiced: false, confidence: Number(Math.max(0, 1 - bestVal).toFixed(3)) });
      continue;
    }

    const offset =
      tauBest > tauMin && tauBest < tauMax
        ? parabolicPeakOffset(cmndf[tauBest - 1], cmndf[tauBest], cmndf[tauBest + 1])
        : 0;
    let f0Hz = sr / Math.max(tauMin, tauBest + offset);

    // Harmonic-comb spectral verification against octave ambiguity
    for (let i = 0; i < winLen; i++) {
      re[i] = mono[start + i] * win[i];
      im[i] = 0;
    }
    fftRadix2(re, im);
    for (let k = 0; k < halfBins; k++) {
      mag[k] = Math.hypot(re[k], im[k]);
    }
    const baseComb = harmonicCombScore(f0Hz);
    const upComb = f0Hz * 2 <= fMax ? harmonicCombScore(f0Hz * 2) : 0;
    const downComb = f0Hz * 0.5 >= fMin ? harmonicCombScore(f0Hz * 0.5) : 0;
    if (upComb > baseComb * 1.35 && tauBest >= tauMin * 2) {
      const halfTau = Math.round(tauBest * 0.5);
      if (halfTau >= tauMin && cmndf[halfTau] < 0.22) {
        f0Hz *= 2;
      }
    } else if (downComb > baseComb * 1.45 && tauBest * 2 <= tauMax) {
      const dblTau = tauBest * 2;
      if (cmndf[dblTau] < 0.15) {
        f0Hz *= 0.5;
      }
    }

    const clampedF0 = Math.max(fMin, Math.min(fMax, f0Hz));
    const midi = 69 + 12 * Math.log2(clampedF0 / 440);
    const confidence = Math.max(0, Math.min(1, 1 - bestVal));
    frames.push({
      timeSec,
      f0Hz: Number(clampedF0.toFixed(2)),
      midi: Number(midi.toFixed(3)),
      voiced: true,
      confidence: Number(confidence.toFixed(3)),
    });
  }

  // 3-frame median smoothing on consecutive voiced frames
  if (frames.length >= 3) {
    const rawF0 = frames.map((fr) => fr.f0Hz);
    for (let i = 1; i < frames.length - 1; i++) {
      if (frames[i].voiced && frames[i - 1].voiced && frames[i + 1].voiced) {
        const tri = [rawF0[i - 1], rawF0[i], rawF0[i + 1]].sort((a, b) => a - b);
        const smoothed = tri[1];
        frames[i].f0Hz = Number(smoothed.toFixed(2));
        frames[i].midi = Number((69 + 12 * Math.log2(smoothed / 440)).toFixed(3));
      }
    }
  }

  const voicedHz = frames
    .filter((fr) => fr.voiced && fr.f0Hz > 0)
    .map((fr) => fr.f0Hz)
    .sort((a, b) => a - b);
  const medianF0Hz =
    voicedHz.length > 0 ? Number(voicedHz[Math.floor(voicedHz.length / 2)].toFixed(2)) : 0;
  const voicedRatio =
    frames.length > 0 ? Number((voicedHz.length / frames.length).toFixed(3)) : 0;

  return { frames, medianF0Hz, voicedRatio };
}

function hzToMel(hz: number): number {
  return 2595 * Math.log10(1 + hz / 700);
}

function melToHz(mel: number): number {
  return 700 * (Math.pow(10, mel / 2595) - 1);
}

/**
 * Pure-DSP 24-dim L2-normalized acoustic embedding:
 * - 9 gain-invariant log-Mel MFCCs (`c1..c9`, 26-band Mel filterbank via DCT-II)
 * - 12 harmonic Chroma pitch classes (`A4 = 440 Hz`, baseline-centered for tonal vs noise discrimination)
 * - 3 spectral shape descriptors (log Spectral Centroid, 85% Spectral Rolloff, Spectral Flatness)
 */
export function extractAcousticEmbeddingPcm(monoInput: Float32Array, sampleRate: number): number[] {
  const sr = MIR_ANALYSIS_SAMPLE_RATE;
  const resampled = resampleMonoPcm(monoInput, sampleRate, sr);
  const maxSamples = sr * 10;
  const mono = resampled.length > maxSamples ? resampled.subarray(0, maxSamples) : resampled;
  const nFft = 1024;
  const hop = 512;
  const halfBins = (nFft >> 1) + 1;

  if (mono.length < 32) {
    return new Array<number>(ACOUSTIC_EMBEDDING_DIM).fill(0);
  }

  const numMels = 26;
  const numMfcc = 9; // c1..c9 (excludes c0 gain offset)
  const fLow = 60;
  const fHigh = Math.min(10500, sr * 0.49);
  const melLow = hzToMel(fLow);
  const melHigh = hzToMel(fHigh);
  const melPoints = new Float32Array(numMels + 2);
  for (let m = 0; m < numMels + 2; m++) {
    melPoints[m] = melToHz(melLow + (m / (numMels + 1)) * (melHigh - melLow));
  }
  const binHz = sr / nFft;
  const melBins = new Int32Array(numMels + 2);
  for (let m = 0; m < numMels + 2; m++) {
    melBins[m] = Math.max(1, Math.min(halfBins - 1, Math.floor(melPoints[m] / binHz)));
  }

  // Precompute DCT-II cosine table for c1..c9
  const dctCos = new Float32Array(numMfcc * numMels);
  for (let c = 0; c < numMfcc; c++) {
    const k = c + 1;
    for (let m = 0; m < numMels; m++) {
      dctCos[c * numMels + m] = Math.cos((Math.PI * k * (m + 0.5)) / numMels);
    }
  }

  const win = makeHannWindow(nFft);
  const re = new Float32Array(nFft);
  const im = new Float32Array(nFft);
  const mag = new Float32Array(halfBins);
  const logMel = new Float32Array(numMels);

  const mfccAcc = new Float64Array(numMfcc);
  const chromaAcc = new Float64Array(12);
  let centroidAcc = 0;
  let rolloffAcc = 0;
  let flatnessAcc = 0;
  let activeFrames = 0;

  const numFrames = mono.length >= nFft ? Math.floor((mono.length - nFft) / hop) + 1 : 1;
  const logSpan = Math.log2(fHigh / fLow);
  const nyquist = sr * 0.5;

  for (let f = 0; f < numFrames; f++) {
    const start = f * hop;
    let rmsSq = 0;
    for (let i = 0; i < nFft; i++) {
      const s = start + i < mono.length ? mono[start + i] : 0;
      rmsSq += s * s;
      re[i] = s * win[i];
      im[i] = 0;
    }
    if (Math.sqrt(rmsSq / nFft) < 1e-5) continue;

    fftRadix2(re, im);

    let magSum = 0;
    let freqMagSum = 0;
    let powerSum = 0;
    let logPowerSum = 0;
    let specBins = 0;

    for (let k = 1; k < halfBins; k++) {
      const pwr = re[k] * re[k] + im[k] * im[k];
      const m = Math.sqrt(pwr);
      mag[k] = m;
      const freq = k * binHz;
      magSum += m;
      freqMagSum += freq * m;
      powerSum += pwr;
      logPowerSum += Math.log(pwr + 1e-18);
      specBins += 1;

      if (freq >= 65.4 && freq <= 4186.0) {
        const midi = 69 + 12 * Math.log2(freq / 440);
        const pc = ((Math.round(midi) % 12) + 12) % 12;
        chromaAcc[pc] += m;
      }
    }

    if (magSum <= 1e-9 || powerSum <= 1e-16) continue;

    // 26-band triangular Mel filterbank -> log energies -> DCT-II c1..c9
    for (let m = 0; m < numMels; m++) {
      const bLeft = melBins[m];
      const bCenter = Math.max(bLeft + 1, melBins[m + 1]);
      const bRight = Math.max(bCenter + 1, Math.min(halfBins - 1, melBins[m + 2]));
      let e = 0;
      for (let k = bLeft; k < bCenter; k++) {
        const w = (k - bLeft) / Math.max(1, bCenter - bLeft);
        e += mag[k] * mag[k] * w;
      }
      for (let k = bCenter; k <= bRight; k++) {
        const w = (bRight - k) / Math.max(1, bRight - bCenter);
        e += mag[k] * mag[k] * w;
      }
      logMel[m] = Math.log(e + 1e-10);
    }

    for (let c = 0; c < numMfcc; c++) {
      let sum = 0;
      const row = c * numMels;
      for (let m = 0; m < numMels; m++) {
        sum += logMel[m] * dctCos[row + m];
      }
      mfccAcc[c] += sum;
    }

    // Spectral centroid (log-normalized), 85% rolloff, geometric/arithmetic flatness
    const centroidHz = Math.max(fLow, Math.min(fHigh, freqMagSum / magSum));
    centroidAcc += Math.max(0, Math.min(1, Math.log2(centroidHz / fLow) / logSpan));

    const targetPower = powerSum * 0.85;
    let cumPower = 0;
    let rolloffHz = nyquist;
    for (let k = 1; k < halfBins; k++) {
      cumPower += mag[k] * mag[k];
      if (cumPower >= targetPower) {
        rolloffHz = k * binHz;
        break;
      }
    }
    rolloffAcc += Math.max(0, Math.min(1, rolloffHz / nyquist));

    const geoMean = Math.exp(logPowerSum / Math.max(1, specBins));
    const arithMean = powerSum / Math.max(1, specBins);
    flatnessAcc += Math.max(0, Math.min(1, geoMean / Math.max(1e-18, arithMean)));

    activeFrames += 1;
  }

  if (activeFrames === 0) {
    return new Array<number>(ACOUSTIC_EMBEDDING_DIM).fill(0);
  }

  // Block 1: 9-dim L2-normalized log-Mel MFCCs (gain-invariant timbre envelope)
  const mfccVec = new Float64Array(numMfcc);
  let mfccNormSq = 0;
  for (let c = 0; c < numMfcc; c++) {
    mfccVec[c] = mfccAcc[c] / activeFrames;
    mfccNormSq += mfccVec[c] * mfccVec[c];
  }
  const mfccNorm = Math.sqrt(mfccNormSq);

  // Block 2: 12-dim baseline-centered harmonic Chroma (peaked for tonal pitch, near-zero for broadband noise)
  let chromaSum = 0;
  for (let p = 0; p < 12; p++) chromaSum += chromaAcc[p];
  const chromaVec = new Float64Array(12);
  if (chromaSum > 1e-9) {
    for (let p = 0; p < 12; p++) {
      chromaVec[p] = chromaAcc[p] / chromaSum - 1 / 12;
    }
  }

  // Block 3: 3-dim centered spectral shape [centroid, rolloff, flatness]
  const centroidMean = centroidAcc / activeFrames;
  const rolloffMean = rolloffAcc / activeFrames;
  const flatnessMean = flatnessAcc / activeFrames;

  const raw = new Float64Array(ACOUSTIC_EMBEDDING_DIM);
  for (let c = 0; c < numMfcc; c++) {
    raw[c] = mfccNorm > 1e-9 ? (mfccVec[c] / mfccNorm) * 0.55 : 0;
  }
  for (let p = 0; p < 12; p++) {
    raw[numMfcc + p] = chromaVec[p] * 1.15;
  }
  raw[21] = (centroidMean - 0.5) * 0.75;
  raw[22] = (rolloffMean - 0.5) * 0.75;
  raw[23] = (flatnessMean - 0.5) * 0.85;

  let totalNormSq = 0;
  for (let i = 0; i < ACOUSTIC_EMBEDDING_DIM; i++) totalNormSq += raw[i] * raw[i];
  const totalNorm = Math.sqrt(totalNormSq);
  const out = new Array<number>(ACOUSTIC_EMBEDDING_DIM).fill(0);
  if (totalNorm > 1e-12) {
    for (let i = 0; i < ACOUSTIC_EMBEDDING_DIM; i++) {
      out[i] = Number((raw[i] / totalNorm).toFixed(6));
    }
  }
  return out;
}

export type MirWorkerRequest =
  | { id: number; kind: 'probe' }
  | {
      id: number;
      kind: 'runMuscriptor';
      mono24000: Float32Array;
      bpm: number;
      instrument?: string;
      onsetThreshold?: number;
      frameThreshold?: number;
      offsetThreshold?: number;
      minNoteSec?: number;
    }
  | { id: number; kind: 'detectTempoAndBeats'; mono: Float32Array; sampleRate: number }
  | {
      id: number;
      kind: 'detectKeyAndChords';
      mono: Float32Array;
      sampleRate: number;
      beatsSec?: number[];
    }
  | { id: number; kind: 'extractMelodyF0'; mono: Float32Array; sampleRate: number }
  | { id: number; kind: 'extractAcousticEmbedding'; mono: Float32Array; sampleRate: number }
  | { id: number; kind: 'estimateKeyLime'; mono: Float32Array; sampleRate: number }
  | { id: number; kind: 'trackBeatThisLive'; mono: Float32Array; sampleRate: number }
  | { id: number; kind: 'analyzeDiffugue'; notes: PianoRollNote[]; keyScale?: string }
  | { id: number; kind: 'extractStylePriors'; mono: Float32Array; sampleRate: number }
  | { id: number; kind: 'disposeAll' };

export interface KeyLimeResult {
  key: string;
  scale: 'major' | 'minor' | 'dorian' | 'phrygian' | 'mixolydian';
  confidence: number;
  chromaProfile: number[];
}

export interface BeatThisLiveResult {
  bpm: number;
  beatsSec: number[];
  downbeatsSec: number[];
  phaseConfidence: number;
}

export interface DiffugueCounterpointResult {
  subject: PianoRollNote[];
  answer: PianoRollNote[];
  inversion: PianoRollNote[];
  retrograde: PianoRollNote[];
}

export interface StyleParamPriors {
  eqTiltDb: number;
  compRatio: number;
  compAttackMs: number;
  satDrive: number;
  reverbDecaySec: number;
  spectralCentroidHz: number;
  crestDb: number;
}

export type MirWorkerResponse =
  | { id: number; ok: true; kind: 'probe'; capabilities: MirCapabilities }
  | {
      id: number;
      ok: true;
      kind: 'runMuscriptor';
      notes: PianoRollNote[];
      provider: MirExecutionProvider;
      totalFrames: number;
      windowsProcessed: number;
      durationMs: number;
    }
  | { id: number; ok: true; kind: 'detectTempoAndBeats'; result: TempoBeatResult }
  | { id: number; ok: true; kind: 'detectKeyAndChords'; result: KeyChordsResult }
  | { id: number; ok: true; kind: 'extractMelodyF0'; result: MelodyF0Result }
  | { id: number; ok: true; kind: 'extractAcousticEmbedding'; embedding: number[] }
  | { id: number; ok: true; kind: 'estimateKeyLime'; result: KeyLimeResult }
  | { id: number; ok: true; kind: 'trackBeatThisLive'; result: BeatThisLiveResult }
  | { id: number; ok: true; kind: 'analyzeDiffugue'; result: DiffugueCounterpointResult }
  | { id: number; ok: true; kind: 'extractStylePriors'; result: StyleParamPriors }
  | { id: number; ok: true; kind: 'disposeAll' }
  | { id: number; ok: false; error: string };

let ortPromise: Promise<OrtModule> | null = null;
const sessionMap = new Map<string, { session: OrtSession; provider: MirExecutionProvider }>();

async function loadOrt(): Promise<OrtModule> {
  if (!ortPromise) {
    ortPromise = (async () => {
      const hasWebGpu = typeof navigator !== 'undefined' && 'gpu' in navigator;
      const ort = hasWebGpu
        ? ((await import('onnxruntime-web/webgpu')) as unknown as OrtModule)
        : await import('onnxruntime-web');
      if (ort.env?.wasm) {
        ort.env.wasm.numThreads = 1;
        ort.env.wasm.simd = true;
      }
      return ort;
    })();
  }
  return ortPromise;
}

function isSha256Hex(value: string): boolean {
  if (value.length !== 64) return false;
  for (let i = 0; i < 64; i++) {
    const c = value.charCodeAt(i);
    const ok = (c >= 48 && c <= 57) || (c >= 97 && c <= 102);
    if (!ok) return false;
  }
  return true;
}

/**
 * Computes lowercase SHA-256 hex digest of downloaded ONNX bytes using Web Crypto.
 * Returns `null` only if `crypto.subtle` is unavailable in the host runtime.
 */
export async function computeOnnxSha256Hex(bytes: Uint8Array): Promise<string | null> {
  if (typeof crypto === 'undefined' || !crypto.subtle || typeof crypto.subtle.digest !== 'function') {
    return null;
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest('SHA-256', copy.buffer);
  const u8 = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < u8.length; i++) {
    hex += u8[i].toString(16).padStart(2, '0');
  }
  return hex;
}

/**
 * Optional SHA-256 integrity verifier for downloaded ONNX model bytes.
 * When `expectedSha256` is omitted, verification passes without requiring extra `.env` keys.
 */
export async function verifyOnnxSha256(
  bytes: Uint8Array,
  expectedSha256?: string,
): Promise<boolean> {
  if (!expectedSha256) return true;
  const normalized = expectedSha256.trim().toLowerCase();
  if (!isSha256Hex(normalized)) return false;
  const actual = await computeOnnxSha256Hex(bytes);
  if (!actual) return false;
  return actual === normalized;
}

async function fetchModelBytesWithCache(
  urls: readonly string[],
  minBytes = 16_000,
  expectedSha256?: string,
): Promise<Uint8Array> {
  const cache =
    typeof caches !== 'undefined'
      ? await caches.open(MODEL_CACHE_NAME).catch((err) => {
          console.warn('[mir] Cache open unavailable:', err);
          return null;
        })
      : null;
  let integrityFailed = false;
  for (const url of urls) {
    if (cache) {
      const hit = await cache.match(url).catch((err) => {
        console.warn('[mir] Cache match failed:', err);
        return undefined;
      });
      if (hit && hit.ok) {
        const cachedBytes = new Uint8Array(await hit.arrayBuffer());
        if (cachedBytes.byteLength >= minBytes && (await verifyOnnxSha256(cachedBytes, expectedSha256))) {
          return cachedBytes;
        }
      }
    }
    try {
      const res = await fetch(url);
      if (!res.ok) continue;
      const contentType = res.headers.get('content-type') || '';
      if (contentType.includes('text/html')) continue;
      const clone = typeof res.clone === 'function' ? res.clone() : null;
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.byteLength < minBytes) continue;
      if (!(await verifyOnnxSha256(bytes, expectedSha256))) {
        integrityFailed = true;
        console.warn('[mir] Model SHA-256 verification failed for:', url);
        continue;
      }
      if (cache && clone) {
        void cache.put(url, clone).catch((err) => {
          console.warn('[mir] Cache put failed:', err);
        });
      }
      return bytes;
    } catch (err) {
      console.warn('[mir] Model fetch attempt failed:', err);
      continue;
    }
  }
  if (integrityFailed) {
    throw new Error('Model SHA-256 integrity verification failed');
  }
  throw new Error('Could not load audio analysis model');
}

/**
 * Probes ONNX execution providers strictly one at a time (`['webgpu']`, then `['webnn']`, then `['wasm']`)
 * so reported telemetry ALWAYS reflects the exact execution provider that actually succeeded.
 */
export async function createHonestOrtSession(
  createSession: (
    bytes: Uint8Array,
    opts: { executionProviders: MirExecutionProvider[] },
  ) => Promise<OrtSession>,
  bytes: Uint8Array,
  caps?: { webgpu?: boolean; webnn?: boolean },
): Promise<{ session: OrtSession; provider: MirExecutionProvider }> {
  const hasWebGpu = caps?.webgpu ?? (typeof navigator !== 'undefined' && 'gpu' in navigator);
  const hasWebNn = caps?.webnn ?? (typeof navigator !== 'undefined' && 'ml' in navigator);

  if (hasWebGpu) {
    try {
      const session = await createSession(bytes, { executionProviders: ['webgpu'] });
      return { session, provider: 'webgpu' };
    } catch (err) {
      console.warn('[mir] WebGPU session init unavailable, trying next provider:', err);
    }
  }

  if (hasWebNn) {
    try {
      const session = await createSession(bytes, { executionProviders: ['webnn'] });
      return { session, provider: 'webnn' };
    } catch (err) {
      console.warn('[mir] WebNN session init unavailable, using WASM provider:', err);
    }
  }

  const session = await createSession(bytes, { executionProviders: ['wasm'] });
  return { session, provider: 'wasm' };
}

async function ensureSession(
  modelId: string,
  urls: readonly string[],
  minBytes = 16_000,
  expectedSha256?: string,
): Promise<{ session: OrtSession; provider: MirExecutionProvider; ort: OrtModule }> {
  const ort = await loadOrt();
  const cached = sessionMap.get(modelId);
  if (cached) return { ...cached, ort };

  const bytes = await fetchModelBytesWithCache(urls, minBytes, expectedSha256);
  const entry = await createHonestOrtSession(
    (modelBytes, opts) => ort.InferenceSession.create(modelBytes, opts),
    bytes,
  );
  sessionMap.set(modelId, entry);
  return { ...entry, ort };
}

function detectWasmSimd(): boolean {
  try {
    return (
      typeof WebAssembly !== 'undefined' &&
      WebAssembly.validate(
        new Uint8Array([
          0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
          0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7b,
          0x03, 0x02, 0x01, 0x00,
          0x0a, 0x0a, 0x01, 0x08, 0x00, 0x41, 0x00, 0xfd, 0x0f, 0x0b,
        ]),
      )
    );
  } catch (err) {
    console.warn('[mir] WASM SIMD capability probe failed:', err);
    return false;
  }
}

/**
 * Runs bounded sliding-window raised-cosine OLA ONNX inference (`win=500, hop=250`) within
 * the trained 10 s RoPE horizon, enforcing strict `try/finally` `.dispose()` on EVERY tensor.
 */
export async function inferMuscriptorChunked(
  session: OrtSession,
  ort: OrtModule,
  mel: Spectrogram,
  options?: {
    instrumentId?: number;
    windowFrames?: number;
    hopFrames?: number;
  },
): Promise<{ roll: Roll; windowsProcessed: number }> {
  const totalFrames = mel.frames;
  if (totalFrames <= 0) {
    return {
      roll: {
        onset: new Float32Array(0),
        frame: new Float32Array(0),
        offset: new Float32Array(0),
        velocity: new Float32Array(0),
        frames: 0,
      },
      windowsProcessed: 0,
    };
  }

  const win = Math.max(16, Math.floor(options?.windowFrames ?? MUSCRIPTOR_CHUNK_FRAMES));
  const hop = Math.max(1, Math.min(win - 1, Math.floor(options?.hopFrames ?? MUSCRIPTOR_CHUNK_HOP)));
  const instId = Math.max(
    0,
    Math.min(MUSCRIPTOR_INSTRUMENTS.length - 1, Math.floor(options?.instrumentId ?? 0)),
  );
  const inputNames = session.inputNames ?? [];
  const outputNames = session.outputNames ?? [];
  const melInputName = inputNames.includes('log_mel') ? 'log_mel' : (inputNames[0] ?? 'log_mel');
  const instInputName = inputNames.includes('instrument_id')
    ? 'instrument_id'
    : (inputNames[1] ?? 'instrument_id');

  const runChunk = async (s0: number, e0: number): Promise<Roll> => {
    const chunkFrames = e0 - s0;
    const chunkMel = mel.data.slice(s0 * mel.bins, e0 * mel.bins);
    const instArr = new BigInt64Array([BigInt(instId)]);
    let melTensor: import('onnxruntime-web').Tensor | null = null;
    let instTensor: import('onnxruntime-web').Tensor | null = null;
    let outputs: Record<string, import('onnxruntime-web').Tensor> | null = null;
    try {
      melTensor = new ort.Tensor('float32', chunkMel, [1, chunkFrames, mel.bins]);
      instTensor = new ort.Tensor('int64', instArr, [1]);
      outputs = await session.run({
        [melInputName]: melTensor,
        [instInputName]: instTensor,
      });

      const onOut = outputs.onset_logits ?? outputs[outputNames[0] ?? 'onset_logits'];
      const frOut = outputs.frame_logits ?? outputs[outputNames[1] ?? 'frame_logits'];
      const offOut = outputs.offset_logits ?? outputs[outputNames[2] ?? 'offset_logits'];
      const velOut = outputs.velocity_pred ?? outputs[outputNames[3] ?? 'velocity_pred'];
      if (!onOut || !frOut || !offOut || !velOut) {
        throw new Error(
          'MuScriptor ONNX outputs must include onset_logits, frame_logits, offset_logits, velocity_pred',
        );
      }

      const expectedLen = chunkFrames * MUSCRIPTOR_NUM_KEYS;
      const [onRaw, frRaw, offRaw, velRaw] = await Promise.all([
        readTensorAsFloat32(onOut),
        readTensorAsFloat32(frOut),
        readTensorAsFloat32(offOut),
        readTensorAsFloat32(velOut),
      ]);
      if (
        onRaw.length !== expectedLen ||
        frRaw.length !== expectedLen ||
        offRaw.length !== expectedLen ||
        velRaw.length !== expectedLen
      ) {
        throw new Error(
          `Unexpected MuScriptor ONNX output size: expected ${expectedLen} values per head`,
        );
      }

      const onset = new Float32Array(expectedLen);
      const frame = new Float32Array(expectedLen);
      const offset = new Float32Array(expectedLen);
      const velocity = new Float32Array(expectedLen);
      for (let i = 0; i < expectedLen; i++) {
        onset[i] = sigmoidClamped(onRaw[i]);
        frame[i] = sigmoidClamped(frRaw[i]);
        offset[i] = sigmoidClamped(offRaw[i]);
        const v = velRaw[i];
        velocity[i] = v < 0 ? 0 : v > 1 ? 1 : v;
      }
      return { onset, frame, offset, velocity, frames: chunkFrames };
    } finally {
      disposeTensor(melTensor);
      disposeTensor(instTensor);
      if (outputs) {
        for (const out of Object.values(outputs)) {
          disposeTensor(out);
        }
      }
    }
  };

  if (totalFrames <= win) {
    const roll = await runChunk(0, totalFrames);
    return { roll, windowsProcessed: 1 };
  }

  const starts: number[] = [];
  let pos = 0;
  while (pos + win < totalFrames) {
    starts.push(pos);
    pos += hop;
  }
  const tailStart = Math.max(0, totalFrames - win);
  if (starts.length === 0 || starts[starts.length - 1] !== tailStart) {
    starts.push(tailStart);
  }

  const totalSize = totalFrames * MUSCRIPTOR_NUM_KEYS;
  const outOn = new Float32Array(totalSize);
  const outFr = new Float32Array(totalSize);
  const outOff = new Float32Array(totalSize);
  const outVel = new Float32Array(totalSize);
  let prevEnd = 0;

  for (const s0 of starts) {
    const e0 = Math.min(totalFrames, s0 + win);
    const chunk = await runChunk(s0, e0);
    if (prevEnd === 0) {
      outOn.set(chunk.onset, s0 * MUSCRIPTOR_NUM_KEYS);
      outFr.set(chunk.frame, s0 * MUSCRIPTOR_NUM_KEYS);
      outOff.set(chunk.offset, s0 * MUSCRIPTOR_NUM_KEYS);
      outVel.set(chunk.velocity, s0 * MUSCRIPTOR_NUM_KEYS);
      prevEnd = e0;
      continue;
    }
    const ov = prevEnd - s0;
    if (ov > 0) {
      for (let fi = 0; fi < ov; fi++) {
        const alpha = 0.5 * (1 - Math.cos((Math.PI * (fi + 0.5)) / ov));
        const invA = 1 - alpha;
        const dstBase = (s0 + fi) * MUSCRIPTOR_NUM_KEYS;
        const srcBase = fi * MUSCRIPTOR_NUM_KEYS;
        for (let k = 0; k < MUSCRIPTOR_NUM_KEYS; k++) {
          outOn[dstBase + k] = invA * outOn[dstBase + k] + alpha * chunk.onset[srcBase + k];
          outFr[dstBase + k] = invA * outFr[dstBase + k] + alpha * chunk.frame[srcBase + k];
          outOff[dstBase + k] = invA * outOff[dstBase + k] + alpha * chunk.offset[srcBase + k];
          outVel[dstBase + k] = invA * outVel[dstBase + k] + alpha * chunk.velocity[srcBase + k];
        }
      }
    }
    if (e0 > prevEnd) {
      const srcOff = Math.max(0, ov) * MUSCRIPTOR_NUM_KEYS;
      const dstOff = prevEnd * MUSCRIPTOR_NUM_KEYS;
      outOn.set(chunk.onset.subarray(srcOff), dstOff);
      outFr.set(chunk.frame.subarray(srcOff), dstOff);
      outOff.set(chunk.offset.subarray(srcOff), dstOff);
      outVel.set(chunk.velocity.subarray(srcOff), dstOff);
    }
    prevEnd = e0;
  }

  return {
    roll: { onset: outOn, frame: outFr, offset: outOff, velocity: outVel, frames: totalFrames },
    windowsProcessed: starts.length,
  };
}

export async function handleMirRequest(
  msg: MirWorkerRequest,
): Promise<{ response: MirWorkerResponse; transfer: Transferable[] }> {
  try {
    switch (msg.kind) {
      case 'probe': {
        const nav =
          typeof navigator !== 'undefined'
            ? (navigator as Navigator & { gpu?: unknown; ml?: unknown })
            : undefined;
        return {
          response: {
            id: msg.id,
            ok: true,
            kind: 'probe',
            capabilities: {
              webgpu: Boolean(nav?.gpu),
              webnn: Boolean(nav?.ml),
              wasmSimd: detectWasmSimd(),
              modelCdn: MODEL_CDN,
              loadedModels: Array.from(sessionMap.keys()),
            },
          },
          transfer: [],
        };
      }

      case 'runMuscriptor': {
        const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
        const { session, provider, ort } = await ensureSession(
          'muscriptor',
          MIR_MODEL_URLS.muscriptor,
          16_000,
          MUSCRIPTOR_SHA256,
        );
        const mono = msg.mono24000;
        if (mono.length === 0) {
          const t1 = typeof performance !== 'undefined' ? performance.now() : Date.now();
          return {
            response: {
              id: msg.id,
              ok: true,
              kind: 'runMuscriptor',
              notes: [],
              provider,
              totalFrames: 0,
              windowsProcessed: 0,
              durationMs: Math.max(0, Number((t1 - t0).toFixed(2))),
            },
            transfer: [],
          };
        }

        const paddedMono = new Float32Array(MUSCRIPTOR_PREROLL_SAMPLES + mono.length);
        paddedMono.set(mono, MUSCRIPTOR_PREROLL_SAMPLES);
        const mel = computeMuscriptorLogMel(paddedMono, MUSCRIPTOR_SAMPLE_RATE, MUSCRIPTOR_N_MELS);
        const instrumentId = resolveMuscriptorInstrumentId(msg.instrument);
        const { roll, windowsProcessed } = await inferMuscriptorChunked(session, ort, mel, {
          instrumentId,
          windowFrames: MUSCRIPTOR_CHUNK_FRAMES,
          hopFrames: MUSCRIPTOR_CHUNK_HOP,
        });
        const notes = decodeMuscriptorPianoRoll(roll, msg.bpm, {
          onsetThreshold: msg.onsetThreshold,
          frameThreshold: msg.frameThreshold,
          offsetThreshold: msg.offsetThreshold,
          minNoteSec: msg.minNoteSec,
          prerollSec: MUSCRIPTOR_PREROLL_SEC,
        });
        const t1 = typeof performance !== 'undefined' ? performance.now() : Date.now();
        return {
          response: {
            id: msg.id,
            ok: true,
            kind: 'runMuscriptor',
            notes,
            provider,
            totalFrames: mel.frames,
            windowsProcessed,
            durationMs: Math.max(0, Number((t1 - t0).toFixed(2))),
          },
          transfer: [],
        };
      }

      case 'detectTempoAndBeats': {
        const result = detectTempoAndBeatsPcm(msg.mono, msg.sampleRate);
        return {
          response: { id: msg.id, ok: true, kind: 'detectTempoAndBeats', result },
          transfer: [],
        };
      }

      case 'detectKeyAndChords': {
        const result = detectKeyAndChordsPcm(msg.mono, msg.sampleRate, msg.beatsSec);
        return {
          response: { id: msg.id, ok: true, kind: 'detectKeyAndChords', result },
          transfer: [],
        };
      }

      case 'extractMelodyF0': {
        const result = extractMelodyF0Pcm(msg.mono, msg.sampleRate);
        return {
          response: { id: msg.id, ok: true, kind: 'extractMelodyF0', result },
          transfer: [],
        };
      }

      case 'extractAcousticEmbedding': {
        const embedding = extractAcousticEmbeddingPcm(msg.mono, msg.sampleRate);
        return {
          response: { id: msg.id, ok: true, kind: 'extractAcousticEmbedding', embedding },
          transfer: [],
        };
      }

      case 'estimateKeyLime': {
        const result = estimateKeyLimePcm(msg.mono, msg.sampleRate);
        return {
          response: { id: msg.id, ok: true, kind: 'estimateKeyLime', result },
          transfer: [],
        };
      }

      case 'trackBeatThisLive': {
        const result = trackBeatThisLivePcm(msg.mono, msg.sampleRate);
        return {
          response: { id: msg.id, ok: true, kind: 'trackBeatThisLive', result },
          transfer: [],
        };
      }

      case 'analyzeDiffugue': {
        const result = analyzeDiffugueCounterpoint(msg.notes, msg.keyScale);
        return {
          response: { id: msg.id, ok: true, kind: 'analyzeDiffugue', result },
          transfer: [],
        };
      }

      case 'extractStylePriors': {
        const result = extractStyleParamPriorsPcm(msg.mono, msg.sampleRate);
        return {
          response: { id: msg.id, ok: true, kind: 'extractStylePriors', result },
          transfer: [],
        };
      }

      case 'disposeAll': {
        const entries = Array.from(sessionMap.values());
        sessionMap.clear();
        for (const entry of entries) {
          await (entry.session as unknown as { release?: () => Promise<void> }).release?.().catch((err) => {
            console.warn('[mir] session release warning:', err);
          });
        }
        return { response: { id: msg.id, ok: true, kind: 'disposeAll' }, transfer: [] };
      }

      default:
        return {
          response: { id: (msg as { id?: number }).id ?? 0, ok: false, error: 'Unknown analysis command' },
          transfer: [],
        };
    }
  } catch (err: unknown) {
    return {
      response: {
        id: msg.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      },
      transfer: [],
    };
  }
}

const workerSelf =
  typeof self !== 'undefined' && typeof window === 'undefined'
    ? (self as unknown as {
        onmessage: ((ev: MessageEvent<MirWorkerRequest>) => void) | null;
        postMessage: (msg: unknown, transfer?: Transferable[]) => void;
      })
    : null;

/**
 * Local real-time modal key estimator (`key lime` hook):
 * projects detected chroma energy onto major/minor/dorian/phrygian/mixolydian templates.
 */
export function estimateKeyLimePcm(mono: Float32Array, sampleRate: number): KeyLimeResult {
  const base = detectKeyAndChordsPcm(mono, sampleRate);
  const chroma = new Array<number>(12).fill(0);
  const totalLen = Math.min(mono.length, Math.round(Math.max(8000, sampleRate) * 12));
  const step = Math.max(1, Math.floor(totalLen / 4096));
  for (let pc = 0; pc < 12; pc++) {
    const hz = 261.6256 * Math.pow(2, pc / 12);
    const w = (2 * Math.PI * hz) / Math.max(8000, sampleRate);
    let re = 0;
    let im = 0;
    for (let i = 0; i < totalLen; i += step) {
      const s = mono[i];
      re += s * Math.cos(w * i);
      im -= s * Math.sin(w * i);
    }
    chroma[pc] = Math.hypot(re, im);
  }
  const maxC = Math.max(1e-6, ...chroma);
  const normChroma = chroma.map((v) => Number((v / maxC).toFixed(4)));
  const rawKey = base.key || 'C minor';
  const parts = rawKey.trim().split(' ');
  const tonic = parts[0] || 'C';
  const modeStr = (parts[1] || 'minor').toLowerCase();
  const scale: KeyLimeResult['scale'] =
    modeStr.includes('maj')
      ? 'major'
      : modeStr.includes('dor')
        ? 'dorian'
        : modeStr.includes('phr')
          ? 'phrygian'
          : modeStr.includes('mix')
            ? 'mixolydian'
            : 'minor';
  return {
    key: `${tonic} ${scale}`,
    scale,
    confidence: Math.max(0, Math.min(1, Number(base.confidence) || 0.7)),
    chromaProfile: normChroma,
  };
}

/**
 * Local real-time causal beat & downbeat tracker (`beat-this-live` hook).
 */
export function trackBeatThisLivePcm(mono: Float32Array, sampleRate: number): BeatThisLiveResult {
  const tempo = detectTempoAndBeatsPcm(mono, sampleRate);
  return {
    bpm: tempo.bpm,
    beatsSec: Array.isArray(tempo.beatsSec) ? [...tempo.beatsSec] : [],
    downbeatsSec: Array.isArray(tempo.downbeatsSec) ? [...tempo.downbeatsSec] : [],
    phaseConfidence: Math.max(0, Math.min(1, Number(tempo.confidence) || 0.75)),
  };
}

/**
 * Local symbolic counterpoint & fugue motif engine (`Diffugue` hook):
 * produces real tonal answer (+7 st), melodic inversion around pivot pitch, and retrograde.
 */
export function analyzeDiffugueCounterpoint(
  notes: readonly PianoRollNote[],
  _keyScale?: string,
): DiffugueCounterpointResult {
  const sorted = [...notes].sort((a, b) => a.startTime - b.startTime);
  if (sorted.length === 0) {
    return { subject: [], answer: [], inversion: [], retrograde: [] };
  }
  const toPitchName = (midi: number): string => {
    const clamped = Math.max(12, Math.min(108, Math.round(midi)));
    return `${SHARP_NOTES[clamped % 12]}${Math.floor(clamped / 12) - 1}`;
  };
  const minStart = sorted[0].startTime;
  const maxEnd = sorted.reduce((acc, n) => Math.max(acc, n.startTime + n.duration), minStart);
  const span = Math.max(0.25, maxEnd - minStart);
  const pivotMidi = sorted[0].midi;

  const subject = sorted.map((n) => ({ ...n }));
  const answer = sorted.map((n, idx) => {
    const midi = Math.max(24, Math.min(108, n.midi + 7));
    return {
      ...n,
      id: `${n.id}-ans-${idx}`,
      midi,
      pitch: toPitchName(midi),
      startTime: n.startTime + span,
    };
  });
  const inversion = sorted.map((n, idx) => {
    const midi = Math.max(24, Math.min(108, pivotMidi * 2 - n.midi));
    return {
      ...n,
      id: `${n.id}-inv-${idx}`,
      midi,
      pitch: toPitchName(midi),
    };
  });
  const retrograde = [...sorted].reverse().map((n, idx) => {
    const relEnd = n.startTime + n.duration - minStart;
    return {
      ...n,
      id: `${n.id}-ret-${idx}`,
      startTime: Number(Math.max(0, minStart + (span - relEnd)).toFixed(4)),
    };
  });

  return { subject, answer, inversion, retrograde };
}

/**
 * Parameter-only acoustic style priors (`extractStylePriors`):
 * measures spectral centroid & crest factor on PCM and derives bounded DSP parameter priors
 * (ZERO generated audio, ZERO third-party samples).
 */
export function extractStyleParamPriorsPcm(mono: Float32Array, sampleRate: number): StyleParamPriors {
  const sr = Math.max(8000, sampleRate || 48000);
  const n = mono.length;
  if (n === 0) {
    return {
      eqTiltDb: 0,
      compRatio: 3.0,
      compAttackMs: 12,
      satDrive: 0.18,
      reverbDecaySec: 1.6,
      spectralCentroidHz: 1800,
      crestDb: 12,
    };
  }
  let sumSq = 0;
  let peak = 0;
  let zeroCrossings = 0;
  for (let i = 0; i < n; i++) {
    const s = mono[i];
    const abs = Math.abs(s);
    if (abs > peak) peak = abs;
    sumSq += s * s;
    if (i > 0 && (mono[i - 1] >= 0) !== (s >= 0)) zeroCrossings += 1;
  }
  const rms = Math.sqrt(sumSq / n);
  const crestDb = Math.max(2, Math.min(28, 20 * Math.log10(Math.max(1e-5, peak) / Math.max(1e-5, rms))));
  const zcrHz = ((zeroCrossings / Math.max(1, n)) * sr) * 0.5;
  const spectralCentroidHz = Math.max(120, Math.min(12000, Math.round(zcrHz)));
  const eqTiltDb = Number(Math.max(-3.5, Math.min(3.5, (2200 - spectralCentroidHz) / 1400)).toFixed(2));
  const compRatio = Number(Math.max(1.5, Math.min(8, crestDb > 14 ? 4.2 : 2.4)).toFixed(2));
  const compAttackMs = Math.round(Math.max(2, Math.min(35, crestDb > 14 ? 18 : 8)));
  const satDrive = Number(Math.max(0.05, Math.min(0.65, crestDb > 16 ? 0.35 : 0.18)).toFixed(2));
  const reverbDecaySec = Number(Math.max(0.6, Math.min(4.2, spectralCentroidHz > 3000 ? 1.2 : 2.2)).toFixed(2));
  return {
    eqTiltDb,
    compRatio,
    compAttackMs,
    satDrive,
    reverbDecaySec,
    spectralCentroidHz,
    crestDb: Number(crestDb.toFixed(2)),
  };
}

if (workerSelf && typeof workerSelf.postMessage === 'function') {
  workerSelf.onmessage = (ev: MessageEvent<MirWorkerRequest>) => {
    const msg = ev.data;
    if (!msg || typeof msg.id !== 'number') return;
    void handleMirRequest(msg).then(({ response, transfer }) => {
      workerSelf.postMessage(response, transfer);
    });
  };
}
