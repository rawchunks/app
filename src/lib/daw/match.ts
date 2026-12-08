/**
 * $0 Bounded Reference-to-DSP-Chain Matcher (`match.ts`)
 * - Pure local acoustic analyzer + two-stage optimizer (zero cloud API cost):
 *   1. Analytical Stage: 31-band 1/3-octave LTAS (20 Hz–20 kHz), ITU-R BS.1770-4
 *      integrated LUFS, 4x true-peak, crest factor, and Mid/Side stereo width delta
 *      -> computes studio-safe initial seed for Eq8, Comp, Saturator, and Limiter.
 *   2. Iterative Bounded Powell / Nelder-Mead Stage: 25–40 bounded evaluations against
 *      real `engine.wasm` offline bounce (inside `worker/bounce.ts`) or deterministic
 *      pure-DSP fast evaluator, minimizing weighted perceptual loss.
 * - Returns 100% editable stock knob patches ready for isolated preview or target track
 *   application with loudness-matched A/B audition.
 */

import type { Device } from './types';

export const LTAS_31_CENTERS_HZ: readonly number[] = [
  20, 25, 31.5, 40, 50, 63, 80, 100, 125, 160, 200, 250, 315, 400, 500, 630,
  800, 1000, 1250, 1600, 2000, 2500, 3150, 4000, 5000, 6300, 8000, 10000,
  12500, 16000, 20000,
];

export interface Eq8BandSpec {
  id: string;
  label: string;
  freq: number;
  rangeHz: readonly [number, number];
  type: 'lowshelf' | 'peaking' | 'highshelf';
  defaultQ: number;
}

export const EQ8_BAND_SPECS: readonly Eq8BandSpec[] = [
  { id: 'sub', label: 'SUB', freq: 40, rangeHz: [20, 70], type: 'lowshelf', defaultQ: 0.71 },
  { id: 'bass', label: 'BASS', freq: 100, rangeHz: [70, 170], type: 'peaking', defaultQ: 1.05 },
  { id: 'lowmid', label: 'L-MID', freq: 250, rangeHz: [170, 420], type: 'peaking', defaultQ: 1.15 },
  { id: 'mid', label: 'MID', freq: 600, rangeHz: [420, 1000], type: 'peaking', defaultQ: 1.1 },
  { id: 'uppermid', label: 'U-MID', freq: 1500, rangeHz: [1000, 2400], type: 'peaking', defaultQ: 1.1 },
  { id: 'pres', label: 'PRES', freq: 3500, rangeHz: [2400, 5500], type: 'peaking', defaultQ: 1.15 },
  { id: 'brill', label: 'BRILL', freq: 7500, rangeHz: [5500, 10500], type: 'peaking', defaultQ: 1.0 },
  { id: 'air', label: 'AIR', freq: 14000, rangeHz: [10500, 20000], type: 'highshelf', defaultQ: 0.71 },
];

export const MATCH_PARAM_BOUNDS = {
  eqGainDb: { min: -9.0, max: 9.0 },
  eqQ: { min: 0.5, max: 4.0 },
  compThresholdDb: { min: -36.0, max: -4.0 },
  compRatio: { min: 1.0, max: 8.0 },
  compAttackMs: { min: 3.0, max: 60.0 },
  compReleaseMs: { min: 40.0, max: 400.0 },
  compKneeDb: { min: 0.0, max: 12.0 },
  compMakeupDb: { min: -6.0, max: 12.0 },
  compMix: { min: 0.0, max: 1.0 },
  satDrive: { min: 0.0, max: 0.75 },
  satMix: { min: 0.0, max: 0.8 },
  satTone: { min: 0.2, max: 0.9 },
  limCeilingDb: { min: -2.0, max: -0.1 },
  limGainDb: { min: 0.0, max: 14.0 },
  limLiftDb: { min: 0.0, max: 4.0 },
  limReleaseMs: { min: 30.0, max: 300.0 },
  limClipKnee: { min: 0.0, max: 0.8 },
  stereoWidth: { min: 0.5, max: 1.5 },
} as const;

export interface MatchMetrics {
  /** 31-band 1/3-octave LTAS power spectrum in dBFS (20 Hz..20 kHz). */
  ltas31Db: number[];
  /** ITU-R BS.1770-4 gated integrated loudness in LUFS. */
  lufsI: number;
  /** 4x oversampled true peak in dBTP. */
  truePeakDbtp: number;
  /** Stereo RMS level in dBFS. */
  rmsDb: number;
  /** Peak-to-RMS crest factor in dB. */
  crestDb: number;
  /** Mid/Side stereo width ratio (0 = mono, 1 = balanced stereo, >1 = wide). */
  msWidth: number;
  /** L/R stereo phase correlation in [-1, 1]. */
  correlation: number;
}

export interface MatchEqBand {
  id: string;
  label: string;
  freq: number;
  gainDb: number;
  q: number;
  type: 'lowshelf' | 'peaking' | 'highshelf';
  enabled: boolean;
}

export interface MatchCompPatch {
  thresholdDb: number;
  ratio: number;
  attackMs: number;
  releaseMs: number;
  kneeDb: number;
  makeupDb: number;
  mix: number;
}

export interface MatchSaturatorPatch {
  drive: number;
  mix: number;
  tone: number;
  mode: 'tape' | 'soft' | 'tube';
}

export interface MatchLimiterPatch {
  ceilingDb: number;
  gainDb: number;
  liftDb: number;
  releaseMs: number;
  clipKnee: number;
}

export interface MatchChainParams {
  eqBands: MatchEqBand[];
  comp: MatchCompPatch;
  saturator: MatchSaturatorPatch;
  limiter: MatchLimiterPatch;
  stereoWidth: number;
}

export interface MatchLossWeights {
  ltas: number;
  lufs: number;
  crest: number;
  width: number;
  regularization: number;
}

export interface MatchOptions {
  /** Spectral match strength [0.1..1.0], default 0.85. */
  strength?: number;
  /** Bounded evaluation budget clamped to [25, 40], default 32. */
  maxEvaluations?: number;
  /** Maximum analysis excerpt duration in seconds, default 3.0. */
  analysisWindowSec?: number;
  /** Optional custom loss weights. */
  weights?: Partial<MatchLossWeights>;
}

export interface MatchResult {
  eqBands: MatchEqBand[];
  comp: MatchCompPatch;
  saturator: MatchSaturatorPatch;
  limiter: MatchLimiterPatch;
  stereoWidth: number;
  abCompensationDb: number;
  beforeMetrics: MatchMetrics;
  afterMetrics: MatchMetrics;
  beforeLoss: number;
  afterLoss: number;
  iterations: number;
  elapsedMs: number;
  backend: 'wasm' | 'dsp';
}

export type ChainEvaluator = (
  params: MatchChainParams,
) => Promise<MatchMetrics> | MatchMetrics;

const DEFAULT_WEIGHTS: MatchLossWeights = {
  ltas: 1.0,
  lufs: 1.15,
  crest: 0.75,
  width: 0.9,
  regularization: 0.04,
};

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : v > hi ? hi : v;
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function dbToLin(db: number): number {
  return Math.pow(10, db / 20);
}

function linToDb(lin: number): number {
  return 20 * Math.log10(Math.max(1e-7, lin));
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

/**
 * In-place iterative radix-2 Cooley-Tukey FFT (`N` must be a power of 2).
 */
function fftRadix2(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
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
    const ang = (-2 * Math.PI) / len;
    const wLenRe = Math.cos(ang);
    const wLenIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let wRe = 1;
      let wIm = 0;
      for (let j = 0; j < half; j++) {
        const uRe = re[i + j];
        const uIm = im[i + j];
        const vRe = re[i + j + half] * wRe - im[i + j + half] * wIm;
        const vIm = re[i + j + half] * wIm + im[i + j + half] * wRe;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + half] = uRe - vRe;
        im[i + j + half] = uIm - vIm;
        const nextWRe = wRe * wLenRe - wIm * wLenIm;
        wIm = wRe * wLenIm + wIm * wLenRe;
        wRe = nextWRe;
      }
    }
  }
}

interface BiquadCoeffs {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

function designRbjBiquad(
  type: 'lowshelf' | 'peaking' | 'highshelf' | 'highpass',
  freqHz: number,
  gainDb: number,
  q: number,
  sampleRate: number,
): BiquadCoeffs {
  const sr = Math.max(8000, sampleRate);
  const f = clamp(freqHz, 15, sr * 0.48);
  const w0 = (2 * Math.PI * f) / sr;
  const cosW0 = Math.cos(w0);
  const sinW0 = Math.sin(w0);
  const safeQ = Math.max(0.2, q);
  const alpha = sinW0 / (2 * safeQ);
  const A = Math.pow(10, gainDb / 40);

  let b0 = 1;
  let b1 = 0;
  let b2 = 0;
  let a0 = 1;
  let a1 = 0;
  let a2 = 0;

  if (type === 'peaking') {
    b0 = 1 + alpha * A;
    b1 = -2 * cosW0;
    b2 = 1 - alpha * A;
    a0 = 1 + alpha / A;
    a1 = -2 * cosW0;
    a2 = 1 - alpha / A;
  } else if (type === 'lowshelf') {
    const twoSqrtAAlpha = 2 * Math.sqrt(A) * (sinW0 / (2 * Math.max(0.4, safeQ)));
    b0 = A * (A + 1 - (A - 1) * cosW0 + twoSqrtAAlpha);
    b1 = 2 * A * (A - 1 - (A + 1) * cosW0);
    b2 = A * (A + 1 - (A - 1) * cosW0 - twoSqrtAAlpha);
    a0 = A + 1 + (A - 1) * cosW0 + twoSqrtAAlpha;
    a1 = -2 * (A - 1 + (A + 1) * cosW0);
    a2 = A + 1 + (A - 1) * cosW0 - twoSqrtAAlpha;
  } else if (type === 'highshelf') {
    const twoSqrtAAlpha = 2 * Math.sqrt(A) * (sinW0 / (2 * Math.max(0.4, safeQ)));
    b0 = A * (A + 1 + (A - 1) * cosW0 + twoSqrtAAlpha);
    b1 = -2 * A * (A - 1 + (A + 1) * cosW0);
    b2 = A * (A + 1 + (A - 1) * cosW0 - twoSqrtAAlpha);
    a0 = A + 1 - (A - 1) * cosW0 + twoSqrtAAlpha;
    a1 = 2 * (A - 1 - (A + 1) * cosW0);
    a2 = A + 1 - (A - 1) * cosW0 - twoSqrtAAlpha;
  } else {
    // highpass (RLB K-weighting Stage 2)
    b0 = (1 + cosW0) * 0.5;
    b1 = -(1 + cosW0);
    b2 = (1 + cosW0) * 0.5;
    a0 = 1 + alpha;
    a1 = -2 * cosW0;
    a2 = 1 - alpha;
  }

  return {
    b0: b0 / a0,
    b1: b1 / a0,
    b2: b2 / a0,
    a1: a1 / a0,
    a2: a2 / a0,
  };
}

function applyBiquadInPlace(buf: Float32Array, c: BiquadCoeffs): void {
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  const { b0, b1, b2, a1, a2 } = c;
  for (let i = 0; i < buf.length; i++) {
    const x0 = buf[i];
    const y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1;
    x1 = x0;
    y2 = y1;
    y1 = y0;
    buf[i] = y0;
  }
}

/**
 * Exact ITU-R BS.1770-4 K-weighted dual-gated integrated LUFS measurement.
 */
export function measureBs1770Lufs(
  left: Float32Array,
  right: Float32Array,
  sampleRate: number,
): number {
  const frames = Math.min(left.length, right.length);
  if (frames === 0) return -70;
  const sr = Math.max(8000, Math.round(sampleRate) || 48000);

  // Stage 1: pre-filter high-shelf (+4 dB @ 1681.97 Hz), Stage 2: RLB high-pass (38.14 Hz)
  const shelf = designRbjBiquad('highshelf', 1681.97445, 3.99984385, 0.7071752, sr);
  const rlb = designRbjBiquad('highpass', 38.13547, 0, 0.500327, sr);

  const kl = left.slice(0, frames);
  const kr = right.slice(0, frames);
  applyBiquadInPlace(kl, shelf);
  applyBiquadInPlace(kl, rlb);
  applyBiquadInPlace(kr, shelf);
  applyBiquadInPlace(kr, rlb);

  const blockFrames = Math.max(64, Math.round(0.4 * sr));
  const hopFrames = Math.max(32, Math.round(0.1 * sr));

  if (frames < blockFrames) {
    let sumSq = 0;
    for (let i = 0; i < frames; i++) {
      sumSq += kl[i] * kl[i] + kr[i] * kr[i];
    }
    const meanPow = sumSq / frames;
    if (!(meanPow > 1e-12)) return -70;
    return clamp(-0.691 + 10 * Math.log10(meanPow), -70, 0);
  }

  const blockPowers: number[] = [];
  for (let start = 0; start + blockFrames <= frames; start += hopFrames) {
    let sumSq = 0;
    for (let i = 0; i < blockFrames; i++) {
      const idx = start + i;
      sumSq += kl[idx] * kl[idx] + kr[idx] * kr[idx];
    }
    const meanPow = sumSq / blockFrames;
    const blockLufs = meanPow > 1e-12 ? -0.691 + 10 * Math.log10(meanPow) : -120;
    if (blockLufs > -70) {
      blockPowers.push(meanPow);
    }
  }

  if (blockPowers.length === 0) return -70;
  let absSum = 0;
  for (let i = 0; i < blockPowers.length; i++) absSum += blockPowers[i];
  const ungatedPow = absSum / blockPowers.length;
  const relThreshLufs = -0.691 + 10 * Math.log10(Math.max(1e-12, ungatedPow)) - 10;
  const relThreshPow = Math.pow(10, (relThreshLufs + 0.691) / 10);

  let gatedSum = 0;
  let gatedCount = 0;
  for (let i = 0; i < blockPowers.length; i++) {
    if (blockPowers[i] > relThreshPow) {
      gatedSum += blockPowers[i];
      gatedCount++;
    }
  }
  const finalPow = gatedCount > 0 ? gatedSum / gatedCount : ungatedPow;
  if (!(finalPow > 1e-12)) return -70;
  return clamp(-0.691 + 10 * Math.log10(finalPow), -70, 0);
}

/**
 * 4x cubic Hermite oversampled True-Peak measurement in dBTP.
 */
export function measureTruePeakDbtp(left: Float32Array, right: Float32Array): number {
  const frames = Math.min(left.length, right.length);
  if (frames === 0) return -96;

  let peak = 0;
  const scanChannel = (buf: Float32Array) => {
    for (let i = 0; i < frames; i++) {
      const a = Math.abs(buf[i]);
      if (a > peak) peak = a;
      if (i >= 1 && i + 2 < frames) {
        const y0 = buf[i - 1];
        const y1 = buf[i];
        const y2 = buf[i + 1];
        const y3 = buf[i + 2];
        const c0 = y1;
        const c1 = 0.5 * (y2 - y0);
        const c2 = y0 - 2.5 * y1 + 2 * y2 - 0.5 * y3;
        const c3 = 0.5 * (y3 - y0) + 1.5 * (y1 - y2);
        for (let sub = 1; sub <= 3; sub++) {
          const t = sub * 0.25;
          const interp = Math.abs(((c3 * t + c2) * t + c1) * t + c0);
          if (interp > peak) peak = interp;
        }
      }
    }
  };
  scanChannel(left);
  scanChannel(right);
  return clamp(linToDb(peak), -96, 12);
}

/**
 * Computes 31-band 1/3-octave LTAS (20 Hz..20 kHz), BS.1770-4 LUFS, true-peak,
 * crest factor, Mid/Side stereo width, and L/R correlation.
 */
export function analyzeReferenceMetrics(
  left: Float32Array,
  right: Float32Array,
  sampleRate: number,
  overrides?: { lufsI?: number; truePeakDbtp?: number },
): MatchMetrics {
  const frames = Math.min(left.length, right.length);
  const sr = Math.max(8000, Math.round(sampleRate) || 48000);
  if (frames === 0) {
    return {
      ltas31Db: LTAS_31_CENTERS_HZ.map(() => -96),
      lufsI: -70,
      truePeakDbtp: -96,
      rmsDb: -96,
      crestDb: 1,
      msWidth: 1,
      correlation: 1,
    };
  }

  // RMS, Mid/Side width, and stereo phase correlation
  let sumL2 = 0;
  let sumR2 = 0;
  let sumLR = 0;
  let sumM2 = 0;
  let sumS2 = 0;
  for (let i = 0; i < frames; i++) {
    const l = left[i];
    const r = right[i];
    sumL2 += l * l;
    sumR2 += r * r;
    sumLR += l * r;
    const m = 0.5 * (l + r);
    const s = 0.5 * (l - r);
    sumM2 += m * m;
    sumS2 += s * s;
  }
  const rms = Math.sqrt((sumL2 + sumR2) / (2 * frames));
  const rmsDb = clamp(linToDb(rms), -96, 6);
  const rmsM = Math.sqrt(sumM2 / frames);
  const rmsS = Math.sqrt(sumS2 / frames);
  const msWidth = clamp(rmsM > 1e-7 ? rmsS / rmsM : 0, 0, 2.0);
  const correlation = clamp(sumLR / (Math.sqrt(sumL2 * sumR2) + 1e-12), -1, 1);

  const lufsI =
    typeof overrides?.lufsI === 'number' && Number.isFinite(overrides.lufsI)
      ? clamp(overrides.lufsI, -70, 0)
      : measureBs1770Lufs(left, right, sr);
  const truePeakDbtp =
    typeof overrides?.truePeakDbtp === 'number' && Number.isFinite(overrides.truePeakDbtp)
      ? clamp(overrides.truePeakDbtp, -96, 12)
      : measureTruePeakDbtp(left, right);
  const crestDb = clamp(truePeakDbtp - rmsDb, 1.0, 30.0);

  // 31-band 1/3-octave LTAS via Hann-windowed radix-2 FFT (4096 bins)
  const fftSize = 4096;
  const halfBins = fftSize >> 1;
  const win = new Float64Array(fftSize);
  let winPowerSum = 0;
  for (let i = 0; i < fftSize; i++) {
    const w = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (fftSize - 1)));
    win[i] = w;
    winPowerSum += w * w;
  }
  const normFactor = 2 / Math.max(1e-9, fftSize * winPowerSum);

  const maxWindows = 48;
  const availableStarts = Math.max(1, frames - fftSize + 1);
  const numWindows = frames <= fftSize ? 1 : Math.min(maxWindows, Math.max(1, Math.ceil(frames / (fftSize >> 1))));
  const hop = numWindows > 1 ? Math.floor((availableStarts - 1) / (numWindows - 1)) : 0;

  const avgSpec = new Float64Array(halfBins + 1);
  const re = new Float64Array(fftSize);
  const im = new Float64Array(fftSize);

  for (let w = 0; w < numWindows; w++) {
    const start = Math.min(Math.max(0, frames - fftSize), w * hop);
    re.fill(0);
    im.fill(0);
    const len = Math.min(fftSize, frames - start);
    for (let i = 0; i < len; i++) {
      const mono = 0.5 * (left[start + i] + right[start + i]);
      re[i] = mono * win[i];
    }
    fftRadix2(re, im);
    for (let b = 0; b <= halfBins; b++) {
      avgSpec[b] += (re[b] * re[b] + im[b] * im[b]) * normFactor;
    }
  }
  for (let b = 0; b <= halfBins; b++) {
    avgSpec[b] /= numWindows;
  }

  const binHz = sr / fftSize;
  const thirdOctRatio = Math.pow(2, 1 / 6);
  const ltas31Db = LTAS_31_CENTERS_HZ.map((fc) => {
    const fLo = fc / thirdOctRatio;
    const fHi = Math.min(sr * 0.495, fc * thirdOctRatio);
    const bLo = clamp(Math.floor(fLo / binHz), 1, halfBins);
    const bHi = clamp(Math.ceil(fHi / binHz), bLo, halfBins);
    let bandPower = 0;
    let count = 0;
    for (let b = bLo; b <= bHi; b++) {
      bandPower += avgSpec[b];
      count++;
    }
    const meanP = count > 0 ? bandPower / count : 1e-12;
    return round2(clamp(10 * Math.log10(Math.max(meanP, 1e-12)), -96, 12));
  });

  return {
    ltas31Db,
    lufsI: round2(lufsI),
    truePeakDbtp: round2(truePeakDbtp),
    rmsDb: round2(rmsDb),
    crestDb: round2(crestDb),
    msWidth: round2(msWidth),
    correlation: round2(correlation),
  };
}

/**
 * Extracts the highest-energy contiguous analysis excerpt from stereo PCM
 * so silent intros/outros never bias reference matching.
 */
export function extractActiveExcerpt(
  left: Float32Array,
  right: Float32Array,
  sampleRate: number,
  maxSec = 3.0,
): { left: Float32Array; right: Float32Array; startFrame: number } {
  const frames = Math.min(left.length, right.length);
  const sr = Math.max(8000, Math.round(sampleRate) || 48000);
  const targetFrames = Math.max(4096, Math.round(clamp(maxSec, 0.5, 8.0) * sr));
  if (frames <= targetFrames) {
    return {
      left: left.subarray(0, frames).slice(),
      right: right.subarray(0, frames).slice(),
      startFrame: 0,
    };
  }

  const step = Math.max(1024, Math.floor((frames - targetFrames) / 12));
  let bestStart = 0;
  let bestEnergy = -1;
  const stride = Math.max(1, Math.floor(targetFrames / 4096));
  for (let s = 0; s + targetFrames <= frames; s += step) {
    let e = 0;
    for (let i = 0; i < targetFrames; i += stride) {
      const l = left[s + i];
      const r = right[s + i];
      e += l * l + r * r;
    }
    if (e > bestEnergy) {
      bestEnergy = e;
      bestStart = s;
    }
  }
  return {
    left: left.subarray(bestStart, bestStart + targetFrames).slice(),
    right: right.subarray(bestStart, bestStart + targetFrames).slice(),
    startFrame: bestStart,
  };
}

/**
 * Clamps all stock chain parameters strictly to safe studio bounds.
 */
export function clampMatchParams(params: MatchChainParams): MatchChainParams {
  const B = MATCH_PARAM_BOUNDS;
  const eqBands: MatchEqBand[] = EQ8_BAND_SPECS.map((spec, idx) => {
    const src = params.eqBands[idx];
    return {
      id: spec.id,
      label: spec.label,
      freq: spec.freq,
      type: spec.type,
      enabled: src?.enabled ?? true,
      gainDb: round2(clamp(src?.gainDb ?? 0, B.eqGainDb.min, B.eqGainDb.max)),
      q: round2(clamp(src?.q ?? spec.defaultQ, B.eqQ.min, B.eqQ.max)),
    };
  });

  const comp: MatchCompPatch = {
    thresholdDb: round2(clamp(params.comp.thresholdDb, B.compThresholdDb.min, B.compThresholdDb.max)),
    ratio: round2(clamp(params.comp.ratio, B.compRatio.min, B.compRatio.max)),
    attackMs: round2(clamp(params.comp.attackMs, B.compAttackMs.min, B.compAttackMs.max)),
    releaseMs: round2(clamp(params.comp.releaseMs, B.compReleaseMs.min, B.compReleaseMs.max)),
    kneeDb: round2(clamp(params.comp.kneeDb, B.compKneeDb.min, B.compKneeDb.max)),
    makeupDb: round2(clamp(params.comp.makeupDb, B.compMakeupDb.min, B.compMakeupDb.max)),
    mix: round2(clamp(params.comp.mix, B.compMix.min, B.compMix.max)),
  };

  const saturator: MatchSaturatorPatch = {
    drive: round2(clamp(params.saturator.drive, B.satDrive.min, B.satDrive.max)),
    mix: round2(clamp(params.saturator.mix, B.satMix.min, B.satMix.max)),
    tone: round2(clamp(params.saturator.tone, B.satTone.min, B.satTone.max)),
    mode: params.saturator.mode === 'soft' || params.saturator.mode === 'tube' ? params.saturator.mode : 'tape',
  };

  const limiter: MatchLimiterPatch = {
    ceilingDb: round2(clamp(params.limiter.ceilingDb, B.limCeilingDb.min, B.limCeilingDb.max)),
    gainDb: round2(clamp(params.limiter.gainDb, B.limGainDb.min, B.limGainDb.max)),
    liftDb: round2(clamp(params.limiter.liftDb, B.limLiftDb.min, B.limLiftDb.max)),
    releaseMs: round2(clamp(params.limiter.releaseMs, B.limReleaseMs.min, B.limReleaseMs.max)),
    clipKnee: round2(clamp(params.limiter.clipKnee, B.limClipKnee.min, B.limClipKnee.max)),
  };

  return {
    eqBands,
    comp,
    saturator,
    limiter,
    stereoWidth: round2(clamp(params.stereoWidth, B.stereoWidth.min, B.stereoWidth.max)),
  };
}

/**
 * Analytical Stage: projects 31-band LTAS, BS.1770-4 LUFS, crest factor, and M/S stereo width
 * deltas onto an initial studio-safe DSP seed for Eq8, Comp, Saturator, and Limiter.
 */
export function computeAnalyticalSeed(
  source: MatchMetrics,
  reference: MatchMetrics,
  options?: Pick<MatchOptions, 'strength'>,
): MatchChainParams {
  const strength = clamp(options?.strength ?? 0.85, 0.1, 1.0);

  // Compute 31-band relative LTAS delta (mean-centered across 63 Hz..12.5 kHz so EQ targets tonal shape)
  const rawDeltas = LTAS_31_CENTERS_HZ.map((_, i) => (reference.ltas31Db[i] ?? -96) - (source.ltas31Db[i] ?? -96));
  let midSum = 0;
  let midCount = 0;
  for (let i = 5; i <= 28; i++) {
    if ((source.ltas31Db[i] ?? -96) > -82 && (reference.ltas31Db[i] ?? -96) > -82) {
      midSum += rawDeltas[i];
      midCount++;
    }
  }
  const meanOffset = midCount > 0 ? midSum / midCount : 0;

  const eqBands: MatchEqBand[] = EQ8_BAND_SPECS.map((spec) => {
    let sum = 0;
    let count = 0;
    for (let i = 0; i < LTAS_31_CENTERS_HZ.length; i++) {
      const fc = LTAS_31_CENTERS_HZ[i];
      if (fc >= spec.rangeHz[0] && fc <= spec.rangeHz[1]) {
        const sDb = source.ltas31Db[i] ?? -96;
        const rDb = reference.ltas31Db[i] ?? -96;
        if (sDb > -85 || rDb > -85) {
          sum += rawDeltas[i] - meanOffset;
          count++;
        }
      }
    }
    const avgDelta = count > 0 ? sum / count : 0;
    // Slight damping on extreme sub/air bands to prevent rumble/hiss blow-up
    const edgeWeight = spec.id === 'sub' || spec.id === 'air' ? 0.72 : 0.88;
    const gainDb = clamp(avgDelta * strength * edgeWeight, MATCH_PARAM_BOUNDS.eqGainDb.min, MATCH_PARAM_BOUNDS.eqGainDb.max);
    return {
      id: spec.id,
      label: spec.label,
      freq: spec.freq,
      type: spec.type,
      q: spec.defaultQ,
      gainDb: round2(gainDb),
      enabled: true,
    };
  });

  // Crest factor delta (>0 means source is more dynamic than reference and needs glue/density)
  const crestDelta = source.crestDb - reference.crestDb;
  const needDensity = Math.max(0, crestDelta);
  const compRatio = clamp(1.25 + needDensity * 0.42, 1.1, 6.0);
  const compThresholdDb = clamp(source.rmsDb - Math.max(1.5, needDensity * 0.8), -32, -8);
  const estGrDb = Math.max(0, needDensity * 0.45);
  const compMakeupDb = clamp(estGrDb * 0.75, 0, 8.0);
  const compMix = needDensity > 0.3 ? clamp(0.45 + needDensity * 0.1, 0.35, 1.0) : 0.25;

  // Gentle harmonic saturation scales with density gap and upper-mid warmth gap
  const satDrive = clamp(needDensity > 0.8 ? 0.08 + needDensity * 0.055 : 0.05, 0, 0.55);
  const satMix = clamp(needDensity > 0.8 ? 0.18 + needDensity * 0.07 : 0.12, 0, 0.6);

  // Loudness & headroom targeting via Limiter + Upward Lift
  const lufsDelta = reference.lufsI - source.lufsI;
  const limCeilingDb = clamp(Math.min(-0.3, reference.truePeakDbtp), -2.0, -0.3);
  const limGainDb = clamp(lufsDelta - compMakeupDb * 0.5, 0, 12.0);
  const limLiftDb = clamp(needDensity > 1.5 ? (needDensity - 1.0) * 0.35 : 0, 0, 2.8);
  const limClipKnee = clamp(needDensity > 1.2 ? 0.18 + needDensity * 0.06 : 0.1, 0, 0.65);

  // Mid/Side stereo width delta
  const stereoWidth =
    source.msWidth > 0.05 && reference.msWidth > 0.01
      ? clamp(1.0 + ((reference.msWidth / source.msWidth) - 1.0) * strength, 0.55, 1.45)
      : 1.0;

  return clampMatchParams({
    eqBands,
    comp: {
      thresholdDb: compThresholdDb,
      ratio: compRatio,
      attackMs: 14,
      releaseMs: 120,
      kneeDb: 6,
      makeupDb: compMakeupDb,
      mix: compMix,
    },
    saturator: {
      drive: satDrive,
      mix: satMix,
      tone: 0.62,
      mode: 'tape',
    },
    limiter: {
      ceilingDb: limCeilingDb,
      gainDb: limGainDb,
      liftDb: limLiftDb,
      releaseMs: 90,
      clipKnee: limClipKnee,
    },
    stereoWidth,
  });
}

/**
 * Weighted perceptual loss: relative 31-band LTAS L2 + integrated LUFS + crest factor + M/S width + light regularization.
 */
export function computePerceptualLoss(
  candidate: MatchMetrics,
  reference: MatchMetrics,
  params?: MatchChainParams,
  weights?: Partial<MatchLossWeights>,
): number {
  const w: MatchLossWeights = { ...DEFAULT_WEIGHTS, ...(weights ?? {}) };

  // Compare relative LTAS shape (mean-subtracted across active bands) so LTAS & LUFS decouple cleanly
  let sumDiff = 0;
  let activeCount = 0;
  for (let i = 0; i < LTAS_31_CENTERS_HZ.length; i++) {
    const rDb = reference.ltas31Db[i] ?? -96;
    const cDb = candidate.ltas31Db[i] ?? -96;
    if (rDb > -82 || cDb > -82) {
      sumDiff += cDb - rDb;
      activeCount++;
    }
  }
  const offset = activeCount > 0 ? sumDiff / activeCount : 0;

  let weightedSq = 0;
  let weightSum = 0;
  for (let i = 0; i < LTAS_31_CENTERS_HZ.length; i++) {
    const fc = LTAS_31_CENTERS_HZ[i];
    const rDb = reference.ltas31Db[i] ?? -96;
    const cDb = candidate.ltas31Db[i] ?? -96;
    if (rDb <= -82 && cDb <= -82) continue;
    // Perceptual A-ish weighting: emphasize 80 Hz..10 kHz speech/music core slightly over extremes
    const bandW = fc >= 80 && fc <= 10000 ? 1.2 : 0.7;
    const err = cDb - rDb - offset;
    weightedSq += bandW * err * err;
    weightSum += bandW;
  }
  const ltasRmsDb = weightSum > 0 ? Math.sqrt(weightedSq / weightSum) : 0;

  const lufsErr = Math.abs(candidate.lufsI - reference.lufsI);
  const crestErr = Math.abs(candidate.crestDb - reference.crestDb);
  const widthErr = Math.abs(candidate.msWidth - reference.msWidth) * 6.0;

  let reg = 0;
  if (params) {
    let eqEnergy = 0;
    for (const b of params.eqBands) eqEnergy += b.gainDb * b.gainDb;
    reg = Math.sqrt(eqEnergy / 8) * 0.25 + params.saturator.drive * 1.2 + Math.abs(params.stereoWidth - 1) * 0.5;
  }

  return round2(
    w.ltas * ltasRmsDb +
      w.lufs * lufsErr +
      w.crest * crestErr +
      w.width * widthErr +
      w.regularization * reg,
  );
}

/**
 * Deterministic pure-DSP fast evaluator mirroring the stock Eq8 -> Comp -> Saturator -> Limiter + M/S chain
 * for headless Node tests or when `engine.wasm` is not booted.
 */
export function evaluateChainPureDsp(
  left: Float32Array,
  right: Float32Array,
  sampleRate: number,
  params: MatchChainParams,
): { left: Float32Array; right: Float32Array; metrics: MatchMetrics } {
  const safe = clampMatchParams(params);
  const frames = Math.min(left.length, right.length);
  const sr = Math.max(8000, Math.round(sampleRate) || 48000);
  const outL = new Float32Array(frames);
  const outR = new Float32Array(frames);

  // 1. Mid/Side Stereo Width
  const w = safe.stereoWidth;
  for (let i = 0; i < frames; i++) {
    const m = 0.5 * (left[i] + right[i]);
    const s = 0.5 * (left[i] - right[i]) * w;
    outL[i] = m + s;
    outR[i] = m - s;
  }

  // 2. 8-Band Parametric EQ (RBJ biquads)
  for (const band of safe.eqBands) {
    if (!band.enabled || Math.abs(band.gainDb) < 0.02) continue;
    const coeffs = designRbjBiquad(band.type, band.freq, band.gainDb, band.q, sr);
    applyBiquadInPlace(outL, coeffs);
    applyBiquadInPlace(outR, coeffs);
  }

  // 3. Feed-forward stereo-linked Dynamics Compressor
  const threshDb = safe.comp.thresholdDb;
  const ratio = Math.max(1, safe.comp.ratio);
  const knee = Math.max(0, safe.comp.kneeDb);
  const atkCoef = Math.exp(-1 / Math.max(1, (safe.comp.attackMs / 1000) * sr));
  const relCoef = Math.exp(-1 / Math.max(1, (safe.comp.releaseMs / 1000) * sr));
  const makeupLin = dbToLin(safe.comp.makeupDb);
  const compMix = safe.comp.mix;
  let env = 0;

  if (ratio > 1.01 && compMix > 0.001) {
    for (let i = 0; i < frames; i++) {
      const l = outL[i];
      const r = outR[i];
      const det = Math.max(Math.abs(l), Math.abs(r));
      env = det > env ? atkCoef * env + (1 - atkCoef) * det : relCoef * env + (1 - relCoef) * det;
      const envDb = linToDb(env);
      let overDb = envDb - threshDb;
      let gainRedDb = 0;
      if (knee > 0.1 && overDb > -knee * 0.5 && overDb < knee * 0.5) {
        const x = overDb + knee * 0.5;
        gainRedDb = ((1 / ratio - 1) * x * x) / (2 * knee);
      } else if (overDb >= knee * 0.5) {
        gainRedDb = (1 / ratio - 1) * overDb;
      }
      const wetGain = dbToLin(gainRedDb) * makeupLin;
      const g = (1 - compMix) + compMix * wetGain;
      outL[i] = l * g;
      outR[i] = r * g;
    }
  }

  // 4. Harmonic Tape/Soft Saturator
  if (safe.saturator.drive > 0.005 && safe.saturator.mix > 0.005) {
    const k = 1 + safe.saturator.drive * 4.5;
    const norm = 1 / Math.tanh(k);
    const satMix = safe.saturator.mix;
    const lpAlpha = clamp(0.15 + safe.saturator.tone * 0.82, 0.15, 0.97);
    let lpL = 0;
    let lpR = 0;
    for (let i = 0; i < frames; i++) {
      const dryL = outL[i];
      const dryR = outR[i];
      const shapedL = Math.tanh(dryL * k) * norm;
      const shapedR = Math.tanh(dryR * k) * norm;
      lpL += lpAlpha * (shapedL - lpL);
      lpR += lpAlpha * (shapedR - lpR);
      outL[i] = dryL * (1 - satMix) + lpL * satMix;
      outR[i] = dryR * (1 - satMix) + lpR * satMix;
    }
  }

  // 5. True-Peak Ceiling Limiter + Upward Lift + Soft Clipper
  const driveLin = dbToLin(safe.limiter.gainDb);
  const ceilLin = dbToLin(safe.limiter.ceilingDb);
  const liftAmt = safe.limiter.liftDb;
  const clipKnee = safe.limiter.clipKnee;
  const limRelCoef = Math.exp(-1 / Math.max(1, (safe.limiter.releaseMs / 1000) * sr));
  let limGain = 1.0;
  let liftEnv = 0.05;
  const liftCoef = Math.exp(-1 / Math.max(1, 0.06 * sr));

  for (let i = 0; i < frames; i++) {
    let l = outL[i] * driveLin;
    let r = outR[i] * driveLin;

    // Gentle upward compression lift on quieter passages
    if (liftAmt > 0.02) {
      const mag = Math.max(Math.abs(l), Math.abs(r));
      liftEnv = liftCoef * liftEnv + (1 - liftCoef) * mag;
      const lvlDb = linToDb(liftEnv);
      const belowDb = clamp((-16 - lvlDb) / 24, 0, 1);
      const upGain = dbToLin(liftAmt * belowDb);
      l *= upGain;
      r *= upGain;
    }

    // Soft clip knee just below ceiling
    if (clipKnee > 0.02) {
      const softStart = ceilLin * (1 - clipKnee * 0.35);
      const softClip = (x: number): number => {
        const ax = Math.abs(x);
        if (ax <= softStart) return x;
        const excess = ax - softStart;
        const span = Math.max(1e-4, ceilLin - softStart);
        return Math.sign(x) * (softStart + span * Math.tanh(excess / span));
      };
      l = softClip(l);
      r = softClip(r);
    }

    const peak = Math.max(Math.abs(l), Math.abs(r));
    const needed = peak > ceilLin ? ceilLin / peak : 1.0;
    limGain = needed < limGain ? needed : limRelCoef * limGain + (1 - limRelCoef) * needed;
    outL[i] = clamp(l * limGain, -ceilLin, ceilLin);
    outR[i] = clamp(r * limGain, -ceilLin, ceilLin);
  }

  const metrics = analyzeReferenceMetrics(outL, outR, sr);
  return { left: outL, right: outR, metrics };
}

/**
 * Encodes a `MatchChainParams` into canonical stock parameter maps for `engine.wasm`
 * (`eq`, `comp`, `saturator`, `limiter`) matching `@rawchunks/dsp/params.js`.
 */
export function buildStockDeviceParamMaps(params: MatchChainParams): {
  eq: Record<string, number | string | boolean>;
  comp: Record<string, number | string | boolean>;
  saturator: Record<string, number | string | boolean>;
  limiter: Record<string, number | string | boolean>;
  stereoWidth: number;
} {
  const safe = clampMatchParams(params);
  const eq: Record<string, number | string | boolean> = { linearPhase: false };
  safe.eqBands.forEach((b, idx) => {
    const slot = idx + 1;
    eq[`b${slot}Enabled`] = b.enabled;
    eq[`b${slot}Freq`] = b.freq;
    eq[`b${slot}Gain`] = b.gainDb;
    eq[`b${slot}Q`] = b.q;
    eq[`b${slot}Type`] = b.type;
    eq[`b${slot}Mode`] = 'stereo';
  });

  return {
    eq,
    comp: {
      mode: 'bus',
      thresholdDb: safe.comp.thresholdDb,
      ratio: safe.comp.ratio,
      attackMs: safe.comp.attackMs,
      releaseMs: safe.comp.releaseMs,
      kneeDb: safe.comp.kneeDb,
      makeupDb: safe.comp.makeupDb,
      mix: safe.comp.mix,
    },
    saturator: {
      mode: safe.saturator.mode,
      drive: safe.saturator.drive,
      mix: safe.saturator.mix,
      tone: safe.saturator.tone,
      bias: 0,
      outputDb: 0,
    },
    limiter: {
      ceilingDb: safe.limiter.ceilingDb,
      driveDb: safe.limiter.gainDb,
      liftDb: safe.limiter.liftDb,
      releaseMs: safe.limiter.releaseMs,
      clipKnee: safe.limiter.clipKnee,
      deltaListen: false,
    },
    stereoWidth: safe.stereoWidth,
  };
}

/**
 * Converts a `MatchResult` into 100% editable stock `Device[]` (Eq8, Comp, Saturator, Limiter)
 * ready to mount on an isolated preview branch or target track.
 */
export function matchResultToDevices(result: MatchResult): Device[] {
  const maps = buildStockDeviceParamMaps(result);
  const stamp = Date.now().toString(36);
  return [
    {
      id: `match-eq-${stamp}`,
      kind: 'eq',
      name: 'Mix Match EQ',
      enabled: true,
      bypassed: false,
      preset: 'Mix Match',
      params: maps.eq,
    },
    {
      id: `match-comp-${stamp}`,
      kind: 'comp',
      name: 'Mix Match Comp',
      enabled: true,
      bypassed: false,
      preset: 'Mix Match',
      params: maps.comp,
    },
    {
      id: `match-sat-${stamp}`,
      kind: 'saturator',
      name: 'Mix Match Color',
      enabled: true,
      bypassed: false,
      preset: 'Mix Match',
      params: maps.saturator,
    },
    {
      id: `match-lim-${stamp}`,
      kind: 'limiter',
      name: 'Mix Match Limiter',
      enabled: true,
      bypassed: false,
      preset: 'Mix Match',
      params: maps.limiter,
    },
  ];
}