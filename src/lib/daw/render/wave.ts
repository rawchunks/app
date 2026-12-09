import type {
  AutomationLane,
  ClipGainPoint,
  FadeCurve,
  SpectralMode,
  WarpMarker,
} from '../types';
import { evaluateFadeGain } from '../clips';
import { automationNormToDb } from '../host';
import { colorAlpha, readThemePalette } from '../theme';
import {
  clearSpectrograms,
  getSpectrogram,
  renderSpectrogramCanvas2D,
  requestSpectrogram,
  type SpectrogramData,
} from './gl';

export const PYRAMID_LOD_BINS = [64, 256, 1024, 4096] as const;
export const MAX_PYRAMID_CACHE_ENTRIES = 16;

export interface WaveLod {
  bins: number;
  minsL: Float32Array;
  maxsL: Float32Array;
  rmsL: Float32Array;
  minsR?: Float32Array;
  maxsR?: Float32Array;
  rmsR?: Float32Array;
}

export interface WavePyramid {
  id: string;
  duration: number;
  stereo: boolean;
  sampleRate?: number;
  spectrogram?: SpectrogramData;
  lods: Map<number, WaveLod>;
}

const pyramidCache = new Map<string, WavePyramid>();
let activeWebGpuSpectrogramRenderers = 0;

/**
 * Ref-counted tracker indicating whether at least one live WebGPU compute-STFT
 * renderer is active, so CPU worker STFT does not eagerly run or clobber GPU storage textures.
 */
export function registerWebGpuSpectrogram(active: boolean): void {
  activeWebGpuSpectrogramRenderers = Math.max(0, activeWebGpuSpectrogramRenderers + (active ? 1 : -1));
}

export function isWebGpuSpectrogramActive(): boolean {
  return activeWebGpuSpectrogramRenderers > 0;
}

export function resetWebGpuSpectrogramState(): void {
  activeWebGpuSpectrogramRenderers = 0;
}

function downsampleChannel(samples: Float32Array, bins: number): { mins: Float32Array; maxs: Float32Array; rms: Float32Array } {
  const count = Math.max(1, bins);
  const mins = new Float32Array(count);
  const maxs = new Float32Array(count);
  const rms = new Float32Array(count);
  const len = samples.length;
  if (len === 0) return { mins, maxs, rms };

  for (let b = 0; b < count; b++) {
    const start = Math.floor((b * len) / count);
    const end = Math.max(start + 1, Math.floor(((b + 1) * len) / count));
    const span = end - start;
    const step = Math.max(1, Math.floor(span / 128));
    let mn = 0;
    let mx = 0;
    let sumSq = 0;
    let n = 0;
    for (let i = start; i < end; i += step) {
      const s = samples[i] || 0;
      if (s < mn) mn = s;
      if (s > mx) mx = s;
      sumSq += s * s;
      n++;
    }
    mins[b] = mn;
    maxs[b] = mx;
    rms[b] = n > 0 ? Math.sqrt(sumSq / n) : 0;
  }
  return { mins, maxs, rms };
}

function downsampleFromPeaks(
  srcMin: Float32Array,
  srcMax: Float32Array,
  srcRms: Float32Array,
  bins: number,
): { mins: Float32Array; maxs: Float32Array; rms: Float32Array } {
  const count = Math.max(1, bins);
  const mins = new Float32Array(count);
  const maxs = new Float32Array(count);
  const rms = new Float32Array(count);
  const srcLen = srcMin.length;
  if (srcLen === 0) return { mins, maxs, rms };

  for (let b = 0; b < count; b++) {
    if (count <= srcLen) {
      const start = Math.floor((b * srcLen) / count);
      const end = Math.max(start + 1, Math.floor(((b + 1) * srcLen) / count));
      let mn = Infinity;
      let mx = -Infinity;
      let e = 0;
      for (let i = start; i < end; i++) {
        if (srcMin[i] < mn) mn = srcMin[i];
        if (srcMax[i] > mx) mx = srcMax[i];
        e += srcRms[i] * srcRms[i];
      }
      mins[b] = Number.isFinite(mn) ? mn : 0;
      maxs[b] = Number.isFinite(mx) ? mx : 0;
      rms[b] = Math.sqrt(e / Math.max(1, end - start));
    } else {
      const pos = (b / Math.max(1, count - 1)) * (srcLen - 1);
      const i0 = Math.floor(pos);
      const i1 = Math.min(srcLen - 1, i0 + 1);
      const t = pos - i0;
      mins[b] = srcMin[i0] * (1 - t) + srcMin[i1] * t;
      maxs[b] = srcMax[i0] * (1 - t) + srcMax[i1] * t;
      rms[b] = srcRms[i0] * (1 - t) + srcRms[i1] * t;
    }
  }
  return { mins, maxs, rms };
}

export interface BuildWavePyramidOptions {
  skipCpuStft?: boolean;
}

export function buildWavePyramid(
  id: string,
  left: Float32Array,
  right?: Float32Array,
  duration = 0,
  sampleRate = 48000,
  opts?: BuildWavePyramidOptions,
): WavePyramid {
  const lods = new Map<number, WaveLod>();
  const topBins = PYRAMID_LOD_BINS[PYRAMID_LOD_BINS.length - 1];
  const topL = downsampleChannel(left, topBins);
  const topR = right && right.length > 0 ? downsampleChannel(right, topBins) : undefined;
  lods.set(topBins, {
    bins: topBins,
    minsL: topL.mins,
    maxsL: topL.maxs,
    rmsL: topL.rms,
    ...(topR ? { minsR: topR.mins, maxsR: topR.maxs, rmsR: topR.rms } : {}),
  });

  for (let i = PYRAMID_LOD_BINS.length - 2; i >= 0; i--) {
    const bins = PYRAMID_LOD_BINS[i];
    const l = downsampleFromPeaks(topL.mins, topL.maxs, topL.rms, bins);
    const r = topR ? downsampleFromPeaks(topR.mins, topR.maxs, topR.rms, bins) : undefined;
    lods.set(bins, {
      bins,
      minsL: l.mins,
      maxsL: l.maxs,
      rmsL: l.rms,
      ...(r ? { minsR: r.mins, maxsR: r.maxs, rmsR: r.rms } : {}),
    });
  }

  const existingSpec = getSpectrogram(id);
  const pyramid: WavePyramid = {
    id,
    duration,
    stereo: Boolean(topR),
    sampleRate,
    ...(existingSpec ? { spectrogram: existingSpec } : {}),
    lods,
  };

  // Compute log-frequency STFT spectrogram off the main thread only when WebGPU compute STFT is not active
  const skipCpuStft = opts?.skipCpuStft ?? isWebGpuSpectrogramActive();
  if (!existingSpec && !skipCpuStft && left.length >= 64) {
    void requestSpectrogram(id, left, sampleRate, { frames: 256, bins: 128, fftSize: 512, duration })
      .then((spec) => {
        if (!isWebGpuSpectrogramActive()) {
          pyramid.spectrogram = spec;
        }
      })
      .catch((err) => {
        console.warn('[wave] Spectrogram worker computation failed:', err);
      });
  }

  pyramidCache.delete(id);
  while (pyramidCache.size >= MAX_PYRAMID_CACHE_ENTRIES) {
    const oldest = pyramidCache.keys().next().value;
    if (oldest !== undefined) pyramidCache.delete(oldest);
    else break;
  }
  pyramidCache.set(id, pyramid);
  return pyramid;
}

export function buildWavePyramidFromPeaks(
  id: string,
  mins: Float32Array,
  maxs: Float32Array,
  rms: Float32Array,
  duration = 0,
): WavePyramid {
  const lods = new Map<number, WaveLod>();
  for (const bins of PYRAMID_LOD_BINS) {
    const d = downsampleFromPeaks(mins, maxs, rms, bins);
    lods.set(bins, {
      bins,
      minsL: d.mins,
      maxsL: d.maxs,
      rmsL: d.rms,
    });
  }
  const pyramid: WavePyramid = { id, duration, stereo: false, lods };
  pyramidCache.delete(id);
  while (pyramidCache.size >= MAX_PYRAMID_CACHE_ENTRIES) {
    const oldest = pyramidCache.keys().next().value;
    if (oldest !== undefined) pyramidCache.delete(oldest);
    else break;
  }
  pyramidCache.set(id, pyramid);
  return pyramid;
}

export function getWavePyramid(id: string): WavePyramid | null {
  const hit = pyramidCache.get(id);
  if (!hit) return null;
  pyramidCache.delete(id);
  pyramidCache.set(id, hit);
  return hit;
}

export function getWavePyramidCacheSize(): number {
  return pyramidCache.size;
}

export function clearWavePyramids(): void {
  pyramidCache.clear();
  clearSpectrograms();
}

export function selectWaveLod(pyramid: WavePyramid, pixelWidth: number, visibleFraction = 1): WaveLod {
  const needed = Math.max(64, Math.ceil(pixelWidth / Math.max(0.01, visibleFraction)));
  for (const bins of PYRAMID_LOD_BINS) {
    if (bins >= needed) {
      const lod = pyramid.lods.get(bins);
      if (lod) return lod;
    }
  }
  return pyramid.lods.get(PYRAMID_LOD_BINS[PYRAMID_LOD_BINS.length - 1])!;
}

export interface CompositeStemLayer {
  pyramid: WavePyramid;
  color: string;
  opacity?: number;
  muted?: boolean;
}

export interface WaveRenderOptions {
  pyramid?: WavePyramid | null;
  spectrogram?: SpectrogramData | null;
  compositeStems?: CompositeStemLayer[];
  duration: number;
  viewStart?: number;
  viewEnd?: number;
  color?: string;
  rmsColor?: string;
  background?: string;
  stereoSplit?: boolean;
  spectralMode?: SpectralMode;
  playhead?: number;
  selection?: { start: number; end: number } | null;
  automationLane?: AutomationLane | null;
  showAutomationLabels?: boolean;
  fadeIn?: number;
  fadeOut?: number;
  fadeCurve?: FadeCurve;
  fadeInShape?: number;
  fadeInBend?: number;
  fadeOutShape?: number;
  fadeOutBend?: number;
  gainEnvelope?: readonly ClipGainPoint[];
  warpMarkers?: readonly WarpMarker[];
}

export function supportsWebGpu(): boolean {
  return typeof navigator !== 'undefined' && 'gpu' in navigator && Boolean((navigator as unknown as { gpu?: unknown }).gpu);
}

function drawChannelWave(
  ctx: CanvasRenderingContext2D,
  mins: Float32Array,
  maxs: Float32Array,
  rms: Float32Array,
  width: number,
  topY: number,
  height: number,
  startFrac: number,
  endFrac: number,
  color: string,
  rmsColor: string,
  alpha = 1,
): void {
  const totalBins = mins.length;
  if (totalBins === 0 || width <= 0 || height <= 0) return;

  const midY = topY + height * 0.5;
  const halfH = height * 0.44;
  const startBin = Math.max(0, Math.floor(startFrac * totalBins));
  const endBin = Math.min(totalBins, Math.ceil(endFrac * totalBins));
  const visibleBins = Math.max(1, endBin - startBin);
  const cols = Math.min(Math.ceil(width), visibleBins);

  ctx.save();
  ctx.globalAlpha = alpha;

  // Center baseline
  ctx.strokeStyle = colorAlpha(readThemePalette().ink, 0.08);
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, midY);
  ctx.lineTo(width, midY);
  ctx.stroke();

  // Outer peak envelope
  ctx.fillStyle = color;
  ctx.beginPath();
  for (let c = 0; c < cols; c++) {
    const x = (c / Math.max(1, cols - 1)) * width;
    const b0 = startBin + Math.floor((c * visibleBins) / cols);
    const b1 = Math.max(b0 + 1, startBin + Math.floor(((c + 1) * visibleBins) / cols));
    let mx = 0;
    for (let b = b0; b < b1 && b < totalBins; b++) {
      if (maxs[b] > mx) mx = maxs[b];
    }
    const y = midY - Math.min(1, mx) * halfH;
    if (c === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  for (let c = cols - 1; c >= 0; c--) {
    const x = (c / Math.max(1, cols - 1)) * width;
    const b0 = startBin + Math.floor((c * visibleBins) / cols);
    const b1 = Math.max(b0 + 1, startBin + Math.floor(((c + 1) * visibleBins) / cols));
    let mn = 0;
    for (let b = b0; b < b1 && b < totalBins; b++) {
      if (mins[b] < mn) mn = mins[b];
    }
    const y = midY - Math.max(-1, mn) * halfH;
    ctx.lineTo(x, y);
  }
  ctx.closePath();
  ctx.fill();

  // Inner RMS core
  ctx.fillStyle = rmsColor;
  ctx.beginPath();
  for (let c = 0; c < cols; c++) {
    const x = (c / Math.max(1, cols - 1)) * width;
    const b0 = startBin + Math.floor((c * visibleBins) / cols);
    const r = rms[Math.min(totalBins - 1, b0)] || 0;
    const y = midY - Math.min(1, r) * halfH * 0.85;
    if (c === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  for (let c = cols - 1; c >= 0; c--) {
    const x = (c / Math.max(1, cols - 1)) * width;
    const b0 = startBin + Math.floor((c * visibleBins) / cols);
    const r = rms[Math.min(totalBins - 1, b0)] || 0;
    const y = midY + Math.min(1, r) * halfH * 0.85;
    ctx.lineTo(x, y);
  }
  ctx.closePath();
  ctx.fill();

  ctx.restore();
}

export function drawAutomationOverlay(
  ctx: CanvasRenderingContext2D,
  lane: AutomationLane,
  width: number,
  height: number,
  viewStart: number,
  viewEnd: number,
  showLabels = true,
): void {
  const span = Math.max(0.001, viewEnd - viewStart);
  const pts = [...lane.points].sort((a, b) => a.time - b.time);
  if (pts.length === 0) return;

  const valToY = (v: number) => {
    const eff = Math.max(0, Math.min(1, v + (lane.trimOffset || 0)));
    return height - 10 - eff * (height - 20);
  };
  const timeToX = (t: number) => ((t - viewStart) / span) * width;

  const palette = readThemePalette();
  ctx.save();
  ctx.strokeStyle = palette.amber;
  ctx.lineWidth = 2;
  ctx.beginPath();

  const firstX = timeToX(pts[0].time);
  const firstY = valToY(pts[0].value);
  if (firstX > 0) {
    ctx.moveTo(0, firstY);
    ctx.lineTo(firstX, firstY);
  } else {
    ctx.moveTo(firstX, firstY);
  }

  for (let i = 1; i < pts.length; i++) {
    const prev = pts[i - 1];
    const curr = pts[i];
    const x0 = timeToX(prev.time);
    const y0 = valToY(prev.value);
    const x1 = timeToX(curr.time);
    const y1 = valToY(curr.value);
    if (prev.curve && Math.abs(prev.curve) > 0.01) {
      const cx = (x0 + x1) * 0.5;
      const cy = (y0 + y1) * 0.5 - prev.curve * (height * 0.25);
      ctx.quadraticCurveTo(cx, cy, x1, y1);
    } else {
      ctx.lineTo(x1, y1);
    }
  }

  const last = pts[pts.length - 1];
  const lastX = timeToX(last.time);
  const lastY = valToY(last.value);
  if (lastX < width) {
    ctx.lineTo(width, lastY);
  }
  ctx.stroke();

  // Draw points & dB pills
  ctx.font = '10px "Courier New", monospace';
  for (const pt of pts) {
    const x = timeToX(pt.time);
    if (x < -12 || x > width + 12) continue;
    const y = valToY(pt.value);
    ctx.fillStyle = palette.surface0;
    ctx.strokeStyle = palette.amber;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(x, y, 4, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    if (showLabels) {
      const eff = Math.max(0, Math.min(1, pt.value + (lane.trimOffset || 0)));
      const db = automationNormToDb(eff);
      const label = Number.isFinite(db) ? `${db >= 0 ? '+' : ''}${db.toFixed(1)}dB` : '-∞dB';
      const tw = ctx.measureText(label).width + 8;
      const lx = Math.max(2, Math.min(width - tw - 2, x - tw * 0.5));
      const ly = Math.max(14, y - 10);
      ctx.fillStyle = colorAlpha(palette.surface0, 0.85);
      ctx.fillRect(lx, ly - 10, tw, 13);
      ctx.strokeStyle = colorAlpha(palette.amber, 0.6);
      ctx.lineWidth = 1;
      ctx.strokeRect(lx, ly - 10, tw, 13);
      ctx.fillStyle = palette.amber;
      ctx.fillText(label, lx + 4, ly);
    }
  }

  ctx.restore();
}

export function renderWave(canvas: HTMLCanvasElement, opts: WaveRenderOptions): void {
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

  if (opts.background) {
    ctx.fillStyle = opts.background;
    ctx.fillRect(0, 0, cssW, cssH);
  } else {
    ctx.clearRect(0, 0, cssW, cssH);
  }

  const dur = Math.max(0.01, opts.duration || opts.pyramid?.duration || 1);
  const viewStart = Math.max(0, opts.viewStart ?? 0);
  const viewEnd = Math.min(dur, opts.viewEnd ?? dur);
  const startFrac = Math.max(0, Math.min(1, viewStart / dur));
  const endFrac = Math.max(startFrac + 0.0001, Math.min(1, viewEnd / dur));
  const visibleFrac = endFrac - startFrac;

  const palette = readThemePalette();
  const primaryColor = opts.color || palette.primary;
  const rmsColor = opts.rmsColor || colorAlpha(palette.mint, 0.72);

  if (opts.compositeStems && opts.compositeStems.length > 0) {
    for (const stem of opts.compositeStems) {
      if (stem.muted) continue;
      const lod = selectWaveLod(stem.pyramid, cssW, visibleFrac);
      drawChannelWave(
        ctx,
        lod.minsL,
        lod.maxsL,
        lod.rmsL,
        cssW,
        0,
        cssH,
        startFrac,
        endFrac,
        stem.color,
        stem.color,
        stem.opacity ?? 0.55,
      );
    }
  } else if (opts.pyramid) {
    const lod = selectWaveLod(opts.pyramid, cssW, visibleFrac);
    const splitStereo = opts.stereoSplit !== false && Boolean(lod.minsR && lod.maxsR && lod.rmsR);

    if (opts.spectralMode === 'spec' || opts.spectralMode === 'blend') {
      const spec = opts.spectrogram ?? opts.pyramid.spectrogram ?? getSpectrogram(opts.pyramid.id);
      if (spec) {
        opts.pyramid.spectrogram = spec;
        renderSpectrogramCanvas2D(
          ctx,
          spec,
          cssW,
          cssH,
          startFrac,
          endFrac,
          opts.spectralMode === 'spec' ? 0.96 : 0.72,
        );
      }
    }

    const waveAlpha = opts.spectralMode === 'spec' ? 0.24 : opts.spectralMode === 'blend' ? 0.78 : 0.92;
    if (splitStereo && opts.spectralMode !== 'spec') {
      const half = cssH * 0.5;
      drawChannelWave(ctx, lod.minsL, lod.maxsL, lod.rmsL, cssW, 0, half, startFrac, endFrac, primaryColor, rmsColor, waveAlpha);
      drawChannelWave(ctx, lod.minsR!, lod.maxsR!, lod.rmsR!, cssW, half, half, startFrac, endFrac, primaryColor, rmsColor, waveAlpha);
      ctx.fillStyle = colorAlpha(palette.ink, 0.45);
      ctx.font = '10px "Courier New", monospace';
      ctx.fillText('L', 6, 12);
      ctx.fillText('R', 6, half + 12);
    } else {
      drawChannelWave(ctx, lod.minsL, lod.maxsL, lod.rmsL, cssW, 0, cssH, startFrac, endFrac, primaryColor, rmsColor, waveAlpha);
    }
  }

  // Clip Fade-In / Fade-Out curve overlays (with full S-curve shape + bend parity)
  const spanSec = Math.max(0.001, viewEnd - viewStart);
  if ((opts.fadeIn && opts.fadeIn > 0.005) || (opts.fadeOut && opts.fadeOut > 0.005)) {
    const curve = opts.fadeCurve ?? 'equalPower';
    const fiShape = opts.fadeInShape ?? 0;
    const fiBend = opts.fadeInBend ?? 0;
    const foShape = opts.fadeOutShape ?? 0;
    const foBend = opts.fadeOutBend ?? 0;
    ctx.save();
    if (opts.fadeIn && opts.fadeIn > 0.005) {
      const fiEnd = Math.min(dur, opts.fadeIn);
      if (fiEnd > viewStart && 0 < viewEnd) {
        const x0 = ((0 - viewStart) / spanSec) * cssW;
        const x1 = ((fiEnd - viewStart) / spanSec) * cssW;
        const steps = Math.max(12, Math.min(48, Math.round(Math.abs(x1 - x0) / 3)));
        ctx.fillStyle = colorAlpha(palette.surface0, 0.55);
        ctx.beginPath();
        ctx.moveTo(x0, 0);
        for (let i = 0; i <= steps; i++) {
          const frac = i / steps;
          const x = x0 + frac * (x1 - x0);
          const gain = evaluateFadeGain(frac, curve, false, fiShape, fiBend);
          ctx.lineTo(x, (1 - gain) * cssH);
        }
        ctx.lineTo(x1, 0);
        ctx.closePath();
        ctx.fill();
        ctx.strokeStyle = colorAlpha(palette.primary, 0.85);
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        for (let i = 0; i <= steps; i++) {
          const frac = i / steps;
          const x = x0 + frac * (x1 - x0);
          const gain = evaluateFadeGain(frac, curve, false, fiShape, fiBend);
          const y = (1 - gain) * cssH;
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.stroke();
      }
    }
    if (opts.fadeOut && opts.fadeOut > 0.005) {
      const foStart = Math.max(0, dur - opts.fadeOut);
      if (dur > viewStart && foStart < viewEnd) {
        const x0 = ((foStart - viewStart) / spanSec) * cssW;
        const x1 = ((dur - viewStart) / spanSec) * cssW;
        const steps = Math.max(12, Math.min(48, Math.round(Math.abs(x1 - x0) / 3)));
        ctx.fillStyle = colorAlpha(palette.surface0, 0.55);
        ctx.beginPath();
        ctx.moveTo(x0, 0);
        for (let i = 0; i <= steps; i++) {
          const frac = i / steps;
          const x = x0 + frac * (x1 - x0);
          const gain = evaluateFadeGain(frac, curve, true, foShape, foBend);
          ctx.lineTo(x, (1 - gain) * cssH);
        }
        ctx.lineTo(x1, 0);
        ctx.closePath();
        ctx.fill();
        ctx.strokeStyle = colorAlpha(palette.primary, 0.85);
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        for (let i = 0; i <= steps; i++) {
          const frac = i / steps;
          const x = x0 + frac * (x1 - x0);
          const gain = evaluateFadeGain(frac, curve, true, foShape, foBend);
          const y = (1 - gain) * cssH;
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  // Per-clip Gain Envelope overlay (-24 dB .. +12 dB mapped cleanly over clip height)
  if (opts.gainEnvelope && opts.gainEnvelope.length > 0) {
    const pts = [...opts.gainEnvelope].sort((a, b) => a.relSec - b.relSec);
    ctx.save();
    ctx.strokeStyle = colorAlpha(palette.accent, 0.9);
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    pts.forEach((pt, idx) => {
      const x = ((pt.relSec - viewStart) / spanSec) * cssW;
      const normDb = Math.max(0, Math.min(1, (pt.gainDb + 24) / 36));
      const y = (1 - normDb) * (cssH - 8) + 4;
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
    ctx.fillStyle = palette.accent;
    for (const pt of pts) {
      const x = ((pt.relSec - viewStart) / spanSec) * cssW;
      if (x < -6 || x > cssW + 6) continue;
      const normDb = Math.max(0, Math.min(1, (pt.gainDb + 24) / 36));
      const y = (1 - normDb) * (cssH - 8) + 4;
      ctx.beginPath();
      ctx.arc(x, y, 3, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  // Warp marker pins
  if (opts.warpMarkers && opts.warpMarkers.length > 0) {
    ctx.save();
    for (const marker of opts.warpMarkers) {
      const mx = ((marker.timelineSec - viewStart) / spanSec) * cssW;
      if (mx < -6 || mx > cssW + 6) continue;
      ctx.strokeStyle = colorAlpha(palette.amber, 0.75);
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 2]);
      ctx.beginPath();
      ctx.moveTo(mx, 8);
      ctx.lineTo(mx, cssH);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = palette.amber;
      ctx.beginPath();
      ctx.moveTo(mx - 4, 0);
      ctx.lineTo(mx + 4, 0);
      ctx.lineTo(mx, 7);
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();
  }

  // Selection overlay
  if (opts.selection && opts.selection.end > opts.selection.start) {
    const span = Math.max(0.001, viewEnd - viewStart);
    const sx = ((opts.selection.start - viewStart) / span) * cssW;
    const ex = ((opts.selection.end - viewStart) / span) * cssW;
    ctx.fillStyle = colorAlpha(palette.accent, 0.14);
    ctx.fillRect(sx, 0, Math.max(1, ex - sx), cssH);
    ctx.strokeStyle = colorAlpha(palette.accent, 0.8);
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(sx, 0);
    ctx.lineTo(sx, cssH);
    ctx.moveTo(ex, 0);
    ctx.lineTo(ex, cssH);
    ctx.stroke();
  }

  // Automation overlay
  if (opts.automationLane && opts.automationLane.visible) {
    drawAutomationOverlay(
      ctx,
      opts.automationLane,
      cssW,
      cssH,
      viewStart,
      viewEnd,
      opts.showAutomationLabels !== false,
    );
  }

  // Playhead
  if (opts.playhead !== undefined && Number.isFinite(opts.playhead)) {
    const span = Math.max(0.001, viewEnd - viewStart);
    const px = ((opts.playhead - viewStart) / span) * cssW;
    if (px >= 0 && px <= cssW) {
      ctx.strokeStyle = palette.primary;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(px, 0);
      ctx.lineTo(px, cssH);
      ctx.stroke();
    }
  }

  ctx.restore();
}
