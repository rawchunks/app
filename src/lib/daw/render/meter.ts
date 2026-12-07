import type { EqBand } from '../types';

export const SPECTRUM_MIN_HZ = 20;
export const SPECTRUM_MAX_HZ = 20000;
export const SPECTRUM_MIN_DB = -12;
export const SPECTRUM_MAX_DB = 12;
export const MASTERING_TILT_DB_PER_OCT = 3.5;

const GAUSSIAN_5 = [0.06, 0.24, 0.4, 0.24, 0.06] as const;

export interface SpectrumState {
  peakHold: Float32Array;
  smoothed: Float32Array;
}

export function createSpectrumState(bins = 128): SpectrumState {
  const peakHold = new Float32Array(bins);
  const smoothed = new Float32Array(bins);
  peakHold.fill(-96);
  smoothed.fill(-96);
  return { peakHold, smoothed };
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

  const tilted = new Float32Array(n);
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

const BAND_COLORS = ['#00ff41', '#00ccff', '#ffaa00', '#ff00a0', '#38bdf8', '#c084fc', '#facc15', '#fb7185'] as const;
const FREQ_GRID = [30, 60, 120, 200, 500, 1000, 2500, 5000, 10000, 16000] as const;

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
  const cssW = Math.max(1, canvas.clientWidth || canvas.width / dpr);
  const cssH = Math.max(1, canvas.clientHeight || canvas.height / dpr);
  if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
  }

  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.fillStyle = '#070a0b';
  ctx.fillRect(0, 0, cssW, cssH);

  // dB grid lines (+12, +6, 0, -6, -12)
  ctx.font = '10px "Courier New", monospace';
  for (const db of [12, 6, 0, -6, -12]) {
    const y = dbToY(db, cssH);
    ctx.strokeStyle = db === 0 ? 'rgba(255,255,255,0.16)' : 'rgba(255,255,255,0.06)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(cssW, y);
    ctx.stroke();
    if (!opts.compact) {
      ctx.fillStyle = 'rgba(212,212,212,0.55)';
      ctx.fillText(db > 0 ? `+${db}` : String(db), 4, Math.max(10, Math.min(cssH - 3, y - 2)));
    }
  }

  // Frequency grid lines
  for (const hz of FREQ_GRID) {
    const x = freqToX(hz, cssW);
    ctx.strokeStyle = 'rgba(255,255,255,0.06)';
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, cssH);
    ctx.stroke();
    if (!opts.compact || hz === 60 || hz === 200 || hz === 1000 || hz === 2500 || hz === 10000) {
      const label = hz >= 1000 ? `${hz / 1000}k` : String(hz);
      ctx.fillStyle = 'rgba(180,180,180,0.6)';
      ctx.fillText(label, Math.max(2, Math.min(cssW - 22, x - 8)), cssH - 4);
    }
  }

  // FFT Spectrum + Peak Hold
  const { smoothed, peakHold } = shapeSpectrumBins(opts.fftBins, opts.sampleRate ?? 48000, opts.state);
  const n = smoothed.length;
  if (n > 1) {
    const mapSpecY = (db: number) => dbToY(db, cssH, -84, 6);

    const grad = ctx.createLinearGradient(0, 0, 0, cssH);
    grad.addColorStop(0, 'rgba(0, 204, 255, 0.42)');
    grad.addColorStop(1, 'rgba(0, 204, 255, 0.04)');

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
    ctx.strokeStyle = 'rgba(0, 204, 255, 0.85)';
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
    ctx.strokeStyle = 'rgba(255, 170, 0, 0.55)';
    ctx.lineWidth = 1;
    ctx.stroke();
  }

  // Interactive EQ Response Curve
  if (!opts.bypassed && opts.bands.length > 0) {
    const steps = Math.max(64, Math.min(256, Math.round(cssW / 2)));
    ctx.beginPath();
    for (let s = 0; s <= steps; s++) {
      const x = (s / steps) * cssW;
      const freq = xToFreq(x, cssW);
      const db = evaluateEqResponseDb(opts.bands, freq, opts.sampleRate ?? 48000);
      const y = dbToY(db, cssH);
      if (s === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = '#00ff41';
    ctx.lineWidth = 2;
    ctx.stroke();

    // Draggable Band Handles
    for (let i = 0; i < opts.bands.length; i++) {
      const band = opts.bands[i];
      const bx = freqToX(band.freq, cssW);
      const by = dbToY(band.gainDb, cssH);
      const color = BAND_COLORS[i % BAND_COLORS.length];
      const isSelected = opts.activeBandId === band.id;

      ctx.beginPath();
      ctx.arc(bx, by, isSelected ? 7 : 5.5, 0, Math.PI * 2);
      ctx.fillStyle = '#070a0b';
      ctx.fill();
      ctx.lineWidth = isSelected ? 2.5 : 2;
      ctx.strokeStyle = band.enabled ? color : '#555555';
      ctx.stroke();

      ctx.fillStyle = band.enabled ? color : '#777777';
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
  const cssW = Math.max(1, canvas.clientWidth || canvas.width / dpr);
  const cssH = Math.max(1, canvas.clientHeight || canvas.height / dpr);
  if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
  }

  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.fillStyle = '#070a0b';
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
        ? 'rgba(255,255,255,0.06)'
        : ratio > 0.88
          ? '#ff2a6d'
          : ratio > 0.7
            ? '#ffaa00'
            : '#00ff41';
      ctx.fillRect(bx, y, barW, segH);
    }
  }

  // GR bar (top-down amber)
  const grX = pad + 2 * (barW + gap);
  const grNorm = Math.max(0, Math.min(1, Math.abs(opts.gainReductionDb) / 18));
  const grActive = Math.round(grNorm * segs);
  for (let s = 0; s < segs; s++) {
    const y = pad + s * (segH + 2);
    ctx.fillStyle = s < grActive ? '#ffaa00' : 'rgba(255,255,255,0.06)';
    ctx.fillRect(grX, y, barW, segH);
  }

  ctx.font = '10px "Courier New", monospace';
  ctx.fillStyle = '#949494';
  for (let i = 0; i < 3; i++) {
    ctx.fillText(labels[i], pad + i * (barW + gap) + 1, cssH - 3);
  }

  ctx.restore();
}

export function renderPhaseStrip(canvas: HTMLCanvasElement, phase: number): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const dpr = typeof window !== 'undefined' ? Math.max(1, window.devicePixelRatio || 1) : 1;
  const cssW = Math.max(1, canvas.clientWidth || canvas.width / dpr);
  const cssH = Math.max(1, canvas.clientHeight || canvas.height / dpr);
  if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
  }

  const clamped = Math.max(-1, Math.min(1, Number.isFinite(phase) ? phase : 0));
  const midX = cssW * 0.5;
  const targetX = ((clamped + 1) * 0.5) * cssW;

  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.fillStyle = '#0d0d0d';
  ctx.fillRect(0, 0, cssW, cssH);

  // Center tick
  ctx.fillStyle = 'rgba(255,255,255,0.25)';
  ctx.fillRect(midX - 0.5, 0, 1, cssH);

  // Active correlation fill from center
  ctx.fillStyle = clamped >= 0.25 ? '#00ff41' : clamped >= 0 ? '#ffaa00' : '#ff2a6d';
  const left = Math.min(midX, targetX);
  const w = Math.max(2, Math.abs(targetX - midX));
  ctx.fillRect(left, 2, w, Math.max(2, cssH - 4));

  ctx.restore();
}
