import type { EqBand } from '../types';
import { colorAlpha, readThemePalette, tokenColor } from '../theme';

export const SPECTRUM_MIN_HZ = 20;
export const SPECTRUM_MAX_HZ = 20000;
export const SPECTRUM_MIN_DB = -12;
export const SPECTRUM_MAX_DB = 12;
export const MASTERING_TILT_DB_PER_OCT = 3.5;

const GAUSSIAN_5 = [0.06, 0.24, 0.4, 0.24, 0.06] as const;

export interface SpectrumState {
  peakHold: Float32Array;
  smoothed: Float32Array;
  tilted?: Float32Array;
  eqCurve?: Float32Array;
  eqCurveKey?: string;
}

export function createSpectrumState(bins = 128): SpectrumState {
  const peakHold = new Float32Array(bins);
  const smoothed = new Float32Array(bins);
  const tilted = new Float32Array(bins);
  peakHold.fill(-96);
  smoothed.fill(-96);
  tilted.fill(-96);
  return { peakHold, smoothed, tilted };
}

// ResizeObserver-cached CSS dimensions for meter canvases (0 forced synchronous layouts/sec)
const canvasSizeCache = new WeakMap<HTMLCanvasElement, { w: number; h: number }>();
let sharedCanvasResizeObserver: ResizeObserver | null = null;

function ensureCanvasResizeObserver(): ResizeObserver | null {
  if (sharedCanvasResizeObserver) return sharedCanvasResizeObserver;
  if (typeof ResizeObserver === 'undefined') return null;
  sharedCanvasResizeObserver = new ResizeObserver((entries) => {
    for (const entry of entries) {
      const el = entry.target as HTMLCanvasElement;
      const box = Array.isArray(entry.contentBoxSize) ? entry.contentBoxSize[0] : entry.contentBoxSize;
      const w = box ? box.inlineSize : entry.contentRect.width;
      const h = box ? box.blockSize : entry.contentRect.height;
      if (w > 0 && h > 0) {
        canvasSizeCache.set(el, { w, h });
      }
    }
  });
  return sharedCanvasResizeObserver;
}

function getCachedCanvasCssSize(canvas: HTMLCanvasElement, dpr: number): { cssW: number; cssH: number } {
  let cached = canvasSizeCache.get(canvas);
  if (!cached) {
    const observer = ensureCanvasResizeObserver();
    if (observer) {
      try {
        observer.observe(canvas);
      } catch {}
    }
    const w = canvas.clientWidth || canvas.width / dpr;
    const h = canvas.clientHeight || canvas.height / dpr;
    if (w > 0 && h > 0) {
      cached = { w, h };
      canvasSizeCache.set(canvas, cached);
    }
  }
  return {
    cssW: Math.max(1, cached?.w || canvas.width / dpr || 1),
    cssH: Math.max(1, cached?.h || canvas.height / dpr || 1),
  };
}

function getEqCurveKey(bands: readonly EqBand[], sampleRate: number, steps: number): string {
  let key = `${sampleRate}|${steps}`;
  for (let i = 0; i < bands.length; i++) {
    const b = bands[i];
    key += `|${b.enabled ? 1 : 0},${b.type},${b.freq},${b.gainDb},${b.q}`;
  }
  return key;
}

export function freqToX(freqHz: number, width: number): number {
  const clamped = Math.max(SPECTRUM_MIN_HZ, Math.min(SPECTRUM_MAX_HZ, freqHz));
  const norm = Math.log(clamped / SPECTRUM_MIN_HZ) / Math.log(SPECTRUM_MAX_HZ / SPECTRUM_MIN_HZ);
  return norm * width;
}

export function xToFreq(x: number, width: number): number {
  const norm = Math.max(0, Math.min(1, x / Math.max(1, width)));
  return SPECTRUM_MIN_HZ * Math.pow(SPECTRUM_MAX_HZ / SPECTRUM_MIN_HZ, norm);
}

export function dbToY(db: number, height: number, minDb = SPECTRUM_MIN_DB, maxDb = SPECTRUM_MAX_DB): number {
  const clamped = Math.max(minDb, Math.min(maxDb, db));
  const norm = (clamped - minDb) / Math.max(0.001, maxDb - minDb);
  return height - norm * height;
}

export function yToDb(y: number, height: number, minDb = SPECTRUM_MIN_DB, maxDb = SPECTRUM_MAX_DB): number {
  const norm = 1 - Math.max(0, Math.min(1, y / Math.max(1, height)));
  return minDb + norm * (maxDb - minDb);
}

/**
 * Applies +3.5 dB/oct mastering tilt, 5-tap Gaussian smoothing, and active-span cliff protection
 * so high-frequency rolloff never shows an abrupt vertical drop.
 */
export function shapeSpectrumBins(
  rawBins: Float32Array,
  sampleRate = 48000,
  state?: SpectrumState,
): { smoothed: Float32Array; peakHold: Float32Array } {
  const n = rawBins.length;
  const out = state && state.smoothed.length === n ? state.smoothed : new Float32Array(n);
  const hold = state && state.peakHold.length === n ? state.peakHold : new Float32Array(n);
  if (n === 0) return { smoothed: out, peakHold: hold };

  const nyquist = Math.max(8000, sampleRate * 0.5);
  const maxActiveFreq = Math.min(SPECTRUM_MAX_HZ, nyquist * 0.94);

  // Detect last active bin to protect against FFT cliff drops
  let lastActiveIdx = n - 1;
  for (let i = n - 1; i >= 0; i--) {
    const f = SPECTRUM_MIN_HZ * Math.pow(SPECTRUM_MAX_HZ / SPECTRUM_MIN_HZ, i / Math.max(1, n - 1));
    if (f <= maxActiveFreq && Number.isFinite(rawBins[i]) && rawBins[i] > -89) {
      lastActiveIdx = i;
      break;
    }
  }

  let tilted: Float32Array;
  if (state) {
    if (!state.tilted || state.tilted.length !== n) {
      state.tilted = new Float32Array(n);
    }
    tilted = state.tilted;
  } else {
    tilted = new Float32Array(n);
  }
  const tailFloor = lastActiveIdx > 0 ? rawBins[lastActiveIdx] : -90;

  for (let i = 0; i < n; i++) {
    const freq = SPECTRUM_MIN_HZ * Math.pow(SPECTRUM_MAX_HZ / SPECTRUM_MIN_HZ, i / Math.max(1, n - 1));
    const octFrom1k = Math.log2(Math.max(SPECTRUM_MIN_HZ, freq) / 1000);
    let db = Number.isFinite(rawBins[i]) ? rawBins[i] : -96;

    // Active-span cliff protection: gently roll off beyond active FFT span instead of vertical cliff
    if (i > lastActiveIdx) {
      const dist = (i - lastActiveIdx) / Math.max(1, n - 1 - lastActiveIdx);
      db = Math.max(-96, tailFloor - dist * 18);
    }

    tilted[i] = Math.max(-96, Math.min(18, db + octFrom1k * MASTERING_TILT_DB_PER_OCT));
  }

  // 5-tap Gaussian smoothing
  for (let i = 0; i < n; i++) {
    let acc = 0;
    for (let k = -2; k <= 2; k++) {
      const idx = Math.max(0, Math.min(n - 1, i + k));
      acc += tilted[idx] * GAUSSIAN_5[k + 2];
    }
    const prev = state ? out[i] : acc;
    out[i] = state ? prev * 0.55 + acc * 0.45 : acc;

    if (out[i] >= hold[i]) {
      hold[i] = out[i];
    } else {
      hold[i] = Math.max(out[i], hold[i] - 0.32);
    }
  }

  return { smoothed: out, peakHold: hold };
}

/**
 * Exact 2nd-order digital biquad magnitude evaluation (dB) for RBJ peaking/shelf/HPF/LPF filters.
 */
export function evaluateBandResponseDb(band: EqBand, freqHz: number, sampleRate = 48000): number {
  if (!band.enabled) return 0;
  const fs = Math.max(8000, sampleRate);
  const f0 = Math.max(10, Math.min(fs * 0.48, band.freq));
  const q = Math.max(0.1, Math.min(20, band.q || 0.707));
  const w0 = (2 * Math.PI * f0) / fs;
  const cosW0 = Math.cos(w0);
  const sinW0 = Math.sin(w0);
  const alpha = sinW0 / (2 * q);
  const A = Math.pow(10, band.gainDb / 40);

  let b0 = 1;
  let b1 = 0;
  let b2 = 0;
  let a0 = 1;
  let a1 = 0;
  let a2 = 0;

  if (band.type === 'peaking') {
    if (Math.abs(band.gainDb) < 1e-4) return 0;
    b0 = 1 + alpha * A;
    b1 = -2 * cosW0;
    b2 = 1 - alpha * A;
    a0 = 1 + alpha / A;
    a1 = -2 * cosW0;
    a2 = 1 - alpha / A;
  } else if (band.type === 'lowshelf') {
    if (Math.abs(band.gainDb) < 1e-4) return 0;
    const twoSqrtAAlpha = 2 * Math.sqrt(A) * alpha;
    b0 = A * (A + 1 - (A - 1) * cosW0 + twoSqrtAAlpha);
    b1 = 2 * A * (A - 1 - (A + 1) * cosW0);
    b2 = A * (A + 1 - (A - 1) * cosW0 - twoSqrtAAlpha);
    a0 = A + 1 + (A - 1) * cosW0 + twoSqrtAAlpha;
    a1 = -2 * (A - 1 + (A + 1) * cosW0);
    a2 = A + 1 + (A - 1) * cosW0 - twoSqrtAAlpha;
  } else if (band.type === 'highshelf') {
    if (Math.abs(band.gainDb) < 1e-4) return 0;
    const twoSqrtAAlpha = 2 * Math.sqrt(A) * alpha;
    b0 = A * (A + 1 + (A - 1) * cosW0 + twoSqrtAAlpha);
    b1 = -2 * A * (A - 1 + (A + 1) * cosW0);
    b2 = A * (A + 1 + (A - 1) * cosW0 - twoSqrtAAlpha);
    a0 = A + 1 - (A - 1) * cosW0 + twoSqrtAAlpha;
    a1 = 2 * (A - 1 - (A + 1) * cosW0);
    a2 = A + 1 - (A - 1) * cosW0 - twoSqrtAAlpha;
  } else if (band.type === 'highpass') {
    b0 = (1 + cosW0) * 0.5;
    b1 = -(1 + cosW0);
    b2 = (1 + cosW0) * 0.5;
    a0 = 1 + alpha;
    a1 = -2 * cosW0;
    a2 = 1 - alpha;
  } else if (band.type === 'lowpass') {
    b0 = (1 - cosW0) * 0.5;
    b1 = 1 - cosW0;
    b2 = (1 - cosW0) * 0.5;
    a0 = 1 + alpha;
    a1 = -2 * cosW0;
    a2 = 1 - alpha;
  } else if (band.type === 'notch') {
    b0 = 1;
    b1 = -2 * cosW0;
    b2 = 1;
    a0 = 1 + alpha;
    a1 = -2 * cosW0;
    a2 = 1 - alpha;
  } else if (band.type === 'bandpass') {
    // Constant 0 dB peak gain RBJ bandpass
    b0 = alpha;
    b1 = 0;
    b2 = -alpha;
    a0 = 1 + alpha;
    a1 = -2 * cosW0;
    a2 = 1 - alpha;
  } else if (band.type === 'tilt') {
    if (Math.abs(band.gainDb) < 1e-4) return 0;
    // Complementary RBJ lowshelf(-gain/2) + highshelf(+gain/2) pivoting cleanly at f0 (0 dB @ f0)
    const halfGain = band.gainDb * 0.5;
    const tiltQ = Math.max(0.35, Math.min(2.0, band.q || 0.5));
    const lowDb = evaluateBandResponseDb(
      { ...band, type: 'lowshelf', gainDb: -halfGain, q: tiltQ },
      freqHz,
      fs,
    );
    const highDb = evaluateBandResponseDb(
      { ...band, type: 'highshelf', gainDb: halfGain, q: tiltQ },
      freqHz,
      fs,
    );
    return lowDb + highDb;
  }

  const w = (2 * Math.PI * Math.max(10, Math.min(fs * 0.49, freqHz))) / fs;
  const cw = Math.cos(w);
  const sw = Math.sin(w);
  const cw2 = Math.cos(2 * w);
  const sw2 = Math.sin(2 * w);

  const numRe = (b0 + b1 * cw + b2 * cw2) / a0;
  const numIm = (-b1 * sw - b2 * sw2) / a0;
  const denRe = (a0 + a1 * cw + a2 * cw2) / a0;
  const denIm = (-a1 * sw - a2 * sw2) / a0;

  const magSq = (numRe * numRe + numIm * numIm) / Math.max(1e-18, denRe * denRe + denIm * denIm);
  return 10 * Math.log10(Math.max(1e-12, magSq));
}

export function evaluateEqResponseDb(bands: readonly EqBand[], freqHz: number, sampleRate = 48000): number {
  let total = 0;
  for (const band of bands) {
    total += evaluateBandResponseDb(band, freqHz, sampleRate);
  }
  return Math.max(-24, Math.min(24, total));
}

export function hitTestEqBand(
  x: number,
  y: number,
  width: number,
  height: number,
  bands: readonly EqBand[],
  hitRadiusPx = 14,
): EqBand | null {
  let best: EqBand | null = null;
  let bestDist = hitRadiusPx;
  for (const band of bands) {
    const bx = freqToX(band.freq, width);
    const by = dbToY(band.gainDb, height);
    const dist = Math.hypot(x - bx, y - by);
    if (dist <= bestDist) {
      bestDist = dist;
      best = band;
    }
  }
  return best;
}

export function pointerToEqBand(
  x: number,
  y: number,
  width: number,
  height: number,
): { freq: number; gainDb: number } {
  return {
    freq: Math.round(xToFreq(x, width)),
    gainDb: Number(yToDb(y, height).toFixed(2)),
  };
}

const BAND_TOKENS = [
  '--primary',
  '--accent',
  '--amber',
  '--secondary',
  '--stem-backing-vocals',
  '--violet',
  '--stem-brass',
  '--stem-strings',
] as const;
const FREQ_GRID = [30, 60, 120, 200, 500, 1000, 2500, 5000, 10000, 16000] as const;

function resolveBandColors(palette: ReturnType<typeof readThemePalette>): readonly string[] {
  const fallbackList = [
    palette.primary,
    palette.accent,
    palette.amber,
    palette.secondary,
    palette.accent,
    palette.violet,
    palette.amber,
    palette.danger,
  ];
  return BAND_TOKENS.map((tok, idx) => {
    const resolved = tokenColor(tok);
    return resolved.startsWith('var(') ? fallbackList[idx] : resolved;
  });
}

export interface SpectrumEqRenderOptions {
  fftBins: Float32Array;
  bands: readonly EqBand[];
  sampleRate?: number;
  state?: SpectrumState;
  bypassed?: boolean;
  activeBandId?: string | null;
  compact?: boolean;
}

export function renderSpectrumEq(canvas: HTMLCanvasElement, opts: SpectrumEqRenderOptions): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const dpr = typeof window !== 'undefined' ? Math.max(1, window.devicePixelRatio || 1) : 1;
  const { cssW, cssH } = getCachedCanvasCssSize(canvas, dpr);
  if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
  }

  const palette = readThemePalette();
  const bandColors = resolveBandColors(palette);

  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.fillStyle = palette.surface0;
  ctx.fillRect(0, 0, cssW, cssH);

  // dB grid lines (+12, +6, 0, -6, -12)
  ctx.font = '10px "Courier New", monospace';
  for (const db of [12, 6, 0, -6, -12]) {
    const y = dbToY(db, cssH);
    ctx.strokeStyle = db === 0 ? colorAlpha(palette.ink, 0.16) : colorAlpha(palette.ink, 0.06);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(cssW, y);
    ctx.stroke();
    if (!opts.compact) {
      ctx.fillStyle = colorAlpha(palette.inkDim, 0.55);
      ctx.fillText(db > 0 ? `+${db}` : String(db), 4, Math.max(10, Math.min(cssH - 3, y - 2)));
    }
  }

  // Frequency grid lines
  const narrowTicks = Boolean(opts.compact) && cssW < 150;
  const showMidHighTick = !opts.compact || cssW >= 180;
  ctx.font = narrowTicks ? '9px "Courier New", monospace' : '10px "Courier New", monospace';
  let lastTickRight = -999;
  for (const hz of FREQ_GRID) {
    const x = freqToX(hz, cssW);
    ctx.strokeStyle = colorAlpha(palette.ink, 0.06);
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, cssH);
    ctx.stroke();
    const isTickTarget =
      !opts.compact ||
      hz === 60 ||
      hz === 200 ||
      hz === 1000 ||
      (showMidHighTick && hz === 2500) ||
      hz === 10000;
    if (isTickTarget) {
      const label = hz >= 1000 ? `${hz / 1000}k` : String(hz);
      const textW = ctx.measureText(label).width;
      const tx = Math.max(2, Math.min(cssW - textW - 2, x - textW * 0.5));
      if (tx >= lastTickRight + 3) {
        ctx.fillStyle = colorAlpha(palette.inkSec, 0.65);
        ctx.fillText(label, tx, cssH - 4);
        lastTickRight = tx + textW;
      }
    }
  }

  // FFT Spectrum + Peak Hold
  const { smoothed, peakHold } = shapeSpectrumBins(opts.fftBins, opts.sampleRate ?? 48000, opts.state);
  const n = smoothed.length;
  if (n > 1) {
    const mapSpecY = (db: number) => dbToY(db, cssH, -84, 6);

    const grad = ctx.createLinearGradient(0, 0, 0, cssH);
    grad.addColorStop(0, colorAlpha(palette.accent, 0.42));
    grad.addColorStop(1, colorAlpha(palette.accent, 0.04));

    ctx.beginPath();
    ctx.moveTo(0, cssH);
    for (let i = 0; i < n; i++) {
      const x = (i / (n - 1)) * cssW;
      const y = mapSpecY(smoothed[i]);
      ctx.lineTo(x, y);
    }
    ctx.lineTo(cssW, cssH);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();

    // Live FFT outline
    ctx.beginPath();
    for (let i = 0; i < n; i++) {
      const x = (i / (n - 1)) * cssW;
      const y = mapSpecY(smoothed[i]);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = colorAlpha(palette.accent, 0.85);
    ctx.lineWidth = 1.25;
    ctx.stroke();

    // Peak-hold trace
    ctx.beginPath();
    for (let i = 0; i < n; i++) {
      const x = (i / (n - 1)) * cssW;
      const y = mapSpecY(peakHold[i]);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = colorAlpha(palette.amber, 0.55);
    ctx.lineWidth = 1;
    ctx.stroke();
  }

  // Interactive EQ Response Curve (cached across frames until EQ bands, sampleRate, or width change)
  if (!opts.bypassed && opts.bands.length > 0) {
    const steps = Math.max(64, Math.min(256, Math.round(cssW / 2)));
    const sr = opts.sampleRate ?? 48000;
    const curveKey = getEqCurveKey(opts.bands, sr, steps);
    let curve: Float32Array;
    if (opts.state && opts.state.eqCurve && opts.state.eqCurveKey === curveKey && opts.state.eqCurve.length === steps + 1) {
      curve = opts.state.eqCurve;
    } else {
      curve =
        opts.state?.eqCurve && opts.state.eqCurve.length === steps + 1
          ? opts.state.eqCurve
          : new Float32Array(steps + 1);
      for (let s = 0; s <= steps; s++) {
        const freq = SPECTRUM_MIN_HZ * Math.pow(SPECTRUM_MAX_HZ / SPECTRUM_MIN_HZ, s / steps);
        curve[s] = evaluateEqResponseDb(opts.bands, freq, sr);
      }
      if (opts.state) {
        opts.state.eqCurve = curve;
        opts.state.eqCurveKey = curveKey;
      }
    }
    ctx.beginPath();
    for (let s = 0; s <= steps; s++) {
      const x = (s / steps) * cssW;
      const y = dbToY(curve[s], cssH);
      if (s === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = palette.primary;
    ctx.lineWidth = 2;
    ctx.stroke();

    // Draggable Band Handles
    for (let i = 0; i < opts.bands.length; i++) {
      const band = opts.bands[i];
      const bx = freqToX(band.freq, cssW);
      const by = dbToY(band.gainDb, cssH);
      const color = bandColors[i % bandColors.length];
      const isSelected = opts.activeBandId === band.id;

      ctx.beginPath();
      ctx.arc(bx, by, isSelected ? 7 : 5.5, 0, Math.PI * 2);
      ctx.fillStyle = palette.surface0;
      ctx.fill();
      ctx.lineWidth = isSelected ? 2.5 : 2;
      ctx.strokeStyle = band.enabled ? color : palette.inkMuted;
      ctx.stroke();

      ctx.fillStyle = band.enabled ? color : palette.inkSec;
      ctx.fillText(band.label || String(i + 1), Math.max(4, Math.min(cssW - 28, bx - 10)), Math.max(12, by - 9));
    }
  }

  ctx.restore();
}

export interface StereoBarsOptions {
  leftPeak: number;
  rightPeak: number;
  gainReductionDb: number;
  segments?: number;
}

export function renderStereoBars(canvas: HTMLCanvasElement, opts: StereoBarsOptions): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const dpr = typeof window !== 'undefined' ? Math.max(1, window.devicePixelRatio || 1) : 1;
  const { cssW, cssH } = getCachedCanvasCssSize(canvas, dpr);
  if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
  }

  const palette = readThemePalette();
  const inactiveSeg = colorAlpha(palette.ink, 0.06);

  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.fillStyle = palette.surface0;
  ctx.fillRect(0, 0, cssW, cssH);

  const segs = Math.max(10, opts.segments ?? 24);
  const pad = 4;
  const gap = 4;
  const labelH = 14;
  const barH = Math.max(10, cssH - labelH - pad * 2);
  const barW = Math.max(4, (cssW - pad * 2 - gap * 2) / 3);
  const segH = Math.max(2, (barH - (segs - 1) * 2) / segs);

  const linearToNorm = (v: number) => {
    const db = 20 * Math.log10(Math.max(1e-5, v));
    return Math.max(0, Math.min(1, (db + 60) / 60));
  };

  const levels = [linearToNorm(opts.leftPeak), linearToNorm(opts.rightPeak)];
  const labels = ['L', 'R', 'GR'];

  for (let ch = 0; ch < 2; ch++) {
    const bx = pad + ch * (barW + gap);
    const activeSegs = Math.round(levels[ch] * segs);
    for (let s = 0; s < segs; s++) {
      const y = pad + barH - (s + 1) * segH - s * 2;
      const ratio = s / segs;
      const active = s < activeSegs;
      ctx.fillStyle = !active
        ? inactiveSeg
        : ratio > 0.88
          ? palette.danger
          : ratio > 0.7
            ? palette.amber
            : palette.primary;
      ctx.fillRect(bx, y, barW, segH);
    }
  }

  // GR bar (top-down amber)
  const grX = pad + 2 * (barW + gap);
  const grNorm = Math.max(0, Math.min(1, Math.abs(opts.gainReductionDb) / 18));
  const grActive = Math.round(grNorm * segs);
  for (let s = 0; s < segs; s++) {
    const y = pad + s * (segH + 2);
    ctx.fillStyle = s < grActive ? palette.amber : inactiveSeg;
    ctx.fillRect(grX, y, barW, segH);
  }

  ctx.font = '10px "Courier New", monospace';
  ctx.fillStyle = palette.inkMuted;
  for (let i = 0; i < 3; i++) {
    ctx.fillText(labels[i], pad + i * (barW + gap) + 1, cssH - 3);
  }

  ctx.restore();
}

export function renderPhaseStrip(canvas: HTMLCanvasElement, phase: number): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const dpr = typeof window !== 'undefined' ? Math.max(1, window.devicePixelRatio || 1) : 1;
  const { cssW, cssH } = getCachedCanvasCssSize(canvas, dpr);
  if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
  }

  const clamped = Math.max(-1, Math.min(1, Number.isFinite(phase) ? phase : 0));
  const midX = cssW * 0.5;
  const targetX = ((clamped + 1) * 0.5) * cssW;

  const palette = readThemePalette();

  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.fillStyle = palette.surface1;
  ctx.fillRect(0, 0, cssW, cssH);

  // Center tick
  ctx.fillStyle = colorAlpha(palette.ink, 0.25);
  ctx.fillRect(midX - 0.5, 0, 1, cssH);

  // Active correlation fill from center
  ctx.fillStyle = clamped >= 0.25 ? palette.primary : clamped >= 0 ? palette.amber : palette.danger;
  const left = Math.min(midX, targetX);
  const w = Math.max(2, Math.abs(targetX - midX));
  ctx.fillRect(left, 2, w, Math.max(2, cssH - 4));

  ctx.restore();
}

export interface GoniometerState {
  /** Ring buffer of recent stereo XY pairs (length = maxPoints * 2, interleaved [L, R]). */
  trail: Float32Array;
  head: number;
  count: number;
  smoothedCorrelation: number;
}

export function createGoniometerState(maxPoints = 192): GoniometerState {
  const safeMax = Math.max(32, Math.min(1024, Math.round(maxPoints)));
  return {
    trail: new Float32Array(safeMax * 2),
    head: 0,
    count: 0,
    smoothedCorrelation: 1,
  };
}

export interface GoniometerRenderOptions {
  /** Interleaved stereo sample pairs [L0, R0, L1, R1, ...] in -1..+1 (e.g. 32 XY pairs from DSP telemetry). */
  xyPairs?: Float32Array | readonly number[];
  /** Stereo phase correlation in [-1, +1]. */
  correlation: number;
  /** Loudness Range (EBU R128 LRA) in LU (0..20+). */
  lra: number;
  /** Optional persistent phosphor trail state across frames. */
  state?: GoniometerState;
  /** Optional compact layout flag (auto-detected when canvas width < 140px). */
  compact?: boolean;
}

/**
 * Renders a studio Goniometer XY Lissajous stereo field vectorscope + Stereo Correlation bar (-1..+1)
 * + EBU R128 Loudness Range (LRA) readout bar with zero forced layout reads.
 */
export function renderGoniometer(canvas: HTMLCanvasElement, opts: GoniometerRenderOptions): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const dpr = typeof window !== 'undefined' ? Math.max(1, window.devicePixelRatio || 1) : 1;
  const { cssW, cssH } = getCachedCanvasCssSize(canvas, dpr);
  if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
  }

  const corr = Math.max(-1, Math.min(1, Number.isFinite(opts.correlation) ? opts.correlation : 0));
  const lra = Math.max(0, Math.min(30, Number.isFinite(opts.lra) ? opts.lra : 0));
  const compact = Boolean(opts.compact || cssW < 140 || cssH < 96);

  // Update persistent phosphor trail state when provided
  const pairs = opts.xyPairs;
  if (opts.state) {
    opts.state.smoothedCorrelation =
      opts.state.count === 0 ? corr : opts.state.smoothedCorrelation * 0.72 + corr * 0.28;
    if (pairs && pairs.length >= 2) {
      const cap = opts.state.trail.length >> 1;
      const incoming = pairs.length >> 1;
      for (let i = 0; i < incoming; i++) {
        const l = Number(pairs[i * 2]) || 0;
        const r = Number(pairs[i * 2 + 1]) || 0;
        const idx = opts.state.head * 2;
        opts.state.trail[idx] = Math.max(-1.2, Math.min(1.2, l));
        opts.state.trail[idx + 1] = Math.max(-1.2, Math.min(1.2, r));
        opts.state.head = (opts.state.head + 1) % cap;
        if (opts.state.count < cap) opts.state.count += 1;
      }
    }
  }

  const effCorr = opts.state ? opts.state.smoothedCorrelation : corr;
  const footerH = compact ? 24 : 30;
  const pad = 6;
  const scopeW = Math.max(24, cssW - pad * 2);
  const scopeH = Math.max(24, cssH - footerH - pad * 2);
  const cx = pad + scopeW * 0.5;
  const cy = pad + scopeH * 0.5;
  const radius = Math.max(10, Math.min(scopeW, scopeH) * 0.46);

  const palette = readThemePalette();

  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.fillStyle = palette.surface0;
  ctx.fillRect(0, 0, cssW, cssH);

  // Polar graticule (outer circle + inner 50% ring + M/S & L/R ±45° guides)
  ctx.strokeStyle = colorAlpha(palette.ink, 0.1);
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.stroke();

  ctx.strokeStyle = colorAlpha(palette.ink, 0.05);
  ctx.beginPath();
  ctx.arc(cx, cy, radius * 0.5, 0, Math.PI * 2);
  ctx.moveTo(cx, cy - radius);
  ctx.lineTo(cx, cy + radius);
  ctx.moveTo(cx - radius, cy);
  ctx.lineTo(cx + radius, cy);
  const diag = radius * Math.SQRT1_2;
  ctx.moveTo(cx - diag, cy - diag);
  ctx.lineTo(cx + diag, cy + diag);
  ctx.moveTo(cx + diag, cy - diag);
  ctx.lineTo(cx - diag, cy + diag);
  ctx.stroke();

  // Axis labels (L, R, M, S) with guaranteed non-clipping bounds
  ctx.font = compact ? '600 8px "Courier New", monospace' : '600 9px "Courier New", monospace';
  ctx.fillStyle = colorAlpha(palette.inkDim, 0.65);
  ctx.textAlign = 'center';
  ctx.fillText('M', cx, Math.max(9, cy - radius - 2));
  ctx.fillText('L', Math.max(8, cx - diag - 5), Math.max(10, cy - diag + 2));
  ctx.fillText('R', Math.min(cssW - 8, cx + diag + 5), Math.max(10, cy - diag + 2));
  if (!compact) {
    ctx.fillText('S', Math.min(cssW - 8, cx + radius + 7), cy + 3);
  }

  // Plot rotated 45° Mid/Side Lissajous cloud (X = Side = (R-L)/√2 so Left maps to -X and Right to +X, Y = -Mid = -(L+R)/√2)
  const plotPointCount = opts.state ? opts.state.count : pairs ? pairs.length >> 1 : 0;
  if (plotPointCount > 0) {
    const cap = opts.state ? opts.state.trail.length >> 1 : plotPointCount;
    const startIdx = opts.state ? (opts.state.head - opts.state.count + cap) % cap : 0;

    // Connected vector trace for crisp shape continuity
    ctx.beginPath();
    for (let i = 0; i < plotPointCount; i++) {
      let l = 0;
      let r = 0;
      if (opts.state) {
        const idx = ((startIdx + i) % cap) * 2;
        l = opts.state.trail[idx];
        r = opts.state.trail[idx + 1];
      } else if (pairs) {
        l = Number(pairs[i * 2]) || 0;
        r = Number(pairs[i * 2 + 1]) || 0;
      }
      const side = (r - l) * Math.SQRT1_2;
      const mid = (l + r) * Math.SQRT1_2;
      const px = cx + Math.max(-1, Math.min(1, side)) * radius;
      const py = cy - Math.max(-1, Math.min(1, mid)) * radius;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.strokeStyle = effCorr < 0 ? colorAlpha(palette.danger, 0.55) : colorAlpha(palette.accent, 0.42);
    ctx.lineWidth = 1;
    ctx.stroke();

    // Phosphor intensity dots (newer points brighter)
    for (let i = 0; i < plotPointCount; i++) {
      let l = 0;
      let r = 0;
      if (opts.state) {
        const idx = ((startIdx + i) % cap) * 2;
        l = opts.state.trail[idx];
        r = opts.state.trail[idx + 1];
      } else if (pairs) {
        l = Number(pairs[i * 2]) || 0;
        r = Number(pairs[i * 2 + 1]) || 0;
      }
      const age = (i + 1) / plotPointCount;
      const side = (r - l) * Math.SQRT1_2;
      const mid = (l + r) * Math.SQRT1_2;
      const px = cx + Math.max(-1, Math.min(1, side)) * radius;
      const py = cy - Math.max(-1, Math.min(1, mid)) * radius;
      ctx.fillStyle =
        effCorr < 0
          ? colorAlpha(palette.danger, 0.25 + age * 0.7)
          : colorAlpha(palette.primary, 0.2 + age * 0.78);
      ctx.fillRect(px - 1, py - 1, 2, 2);
    }
  }

  // Footer Row 1: Stereo Correlation Bar (-1 .. 0 .. +1)
  const corrBarY = cssH - footerH + 2;
  const corrBarH = compact ? 6 : 8;
  const corrBarX = pad;
  const corrBarW = Math.max(20, cssW - pad * 2);

  ctx.fillStyle = palette.surface2;
  ctx.fillRect(corrBarX, corrBarY, corrBarW, corrBarH);
  const corrMidX = corrBarX + corrBarW * 0.5;
  const corrValX = corrBarX + ((effCorr + 1) * 0.5) * corrBarW;
  ctx.fillStyle = colorAlpha(palette.ink, 0.28);
  ctx.fillRect(corrMidX - 0.5, corrBarY, 1, corrBarH);

  const corrColor = effCorr >= 0.25 ? palette.primary : effCorr >= 0 ? palette.amber : palette.danger;
  ctx.fillStyle = corrColor;
  ctx.fillRect(
    Math.min(corrMidX, corrValX),
    corrBarY + 1,
    Math.max(2, Math.abs(corrValX - corrMidX)),
    Math.max(2, corrBarH - 2),
  );

  // Footer Row 2: Correlation numeric (+ LRA badge when canvas is wide enough to avoid text collision)
  const textY = cssH - 4;
  ctx.font = compact ? '600 9px "Courier New", monospace' : '600 10px "Courier New", monospace';
  ctx.fillStyle = corrColor;
  const corrLabel = `${effCorr >= 0 ? '+' : ''}${effCorr.toFixed(2)}`;
  if (cssW < 110) {
    ctx.textAlign = 'center';
    ctx.fillText(corrLabel, cssW * 0.5, textY);
  } else {
    ctx.textAlign = 'left';
    ctx.fillText(compact ? corrLabel : `CORR ${corrLabel}`, pad, textY);

    const lraText = compact ? `${lra.toFixed(1)}LU` : `LRA ${lra.toFixed(1)}LU`;
    ctx.textAlign = 'right';
    ctx.fillStyle = lra > 14 ? palette.amber : palette.accent;
    ctx.fillText(lraText, cssW - pad, textY);
  }

  ctx.restore();
}
