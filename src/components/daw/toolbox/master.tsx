import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Maximize2, RotateCcw, Zap } from 'lucide-react';
import { toast } from 'sonner';
import { sanitizeUiError } from '@/lib/api/errors';
import { useDawStore } from '@/lib/daw/store';
import {
  applyScopedSculpt,
  applyScopedTrackParam,
  updateScopedDeviceParams,
} from '@/lib/daw/store/scope';
import {
  getActiveSectionSelection,
  readScopedDevice,
  readScopedTrackBus,
} from '@/lib/daw/window';
import { dawEngine } from '@/lib/daw/engine';
import { dspHost } from '@/lib/daw/host';
import {
  DEFAULT_BUS,
  DEFAULT_DEVICE_PARAMS,
  DEFAULT_WAVE_SCULPT,
  createDefaultDevice,
  createDefaultWaveSculpt,
  findSectionEditForRegion,
  type EqBand,
  type WaveSculptState,
} from '@/lib/daw/types';
import { colorAlpha, readPluginPalette, tokenAlpha, tokenColor } from '@/components/daw/theme';
import {
  ensureMasterChainDevices,
  getMasterEqDevice,
  getMasterLimiterDevice,
  insertBeforeMasterLimiter,
} from './chain';
import {
  createGoniometerState,
  createSpectrumState,
  dbToY,
  freqToX,
  hitTestEqBand,
  pointerToEqBand,
  renderGoniometer,
  renderPhaseStrip,
  renderSpectrumEq,
  renderStereoBars,
  type GoniometerState,
  type SpectrumState,
} from '@/lib/daw/render/meter';
import { bindWheel } from '@/lib/dom/wheel';
import { Modal } from '@/components/ui/modal';
import { Tooltip } from '@/components/ui/tooltip';
import { SpatialStage } from './spatial';

export interface MasterProps {
  onOpenFullMaster?: () => void;
  onSelectTrack?: (trackId: string) => void;
  mobile?: boolean;
  lufsRef?: React.RefObject<HTMLSpanElement | null>;
  matchTargetLufs?: number;
  onMatchLufs?: () => void | Promise<void>;
}

export interface FullMasterSheetProps {
  isOpen: boolean;
  onClose: () => void;
}

const LOUDNESS_TARGETS = [
  {
    id: 'STR',
    label: '-14 STR',
    short: '-14',
    lufs: -14,
    ceilDb: -1.0,
    title: 'Streaming Target (-14 LUFS)',
    desc: 'Balanced loudness with -1.0 dBTP ceiling for streaming platforms',
  },
  {
    id: 'CLB',
    label: '-9 CLB',
    short: '-9',
    lufs: -9,
    ceilDb: -0.3,
    title: 'Club Target (-9 LUFS)',
    desc: 'Loud, high-impact level with -0.3 dBTP ceiling for club playback',
  },
  {
    id: 'BRC',
    label: '-23 BRC',
    short: '-23',
    lufs: -23,
    ceilDb: -2.0,
    title: 'Broadcast Target (-23 LUFS)',
    desc: 'Wide dynamic range with -2.0 dBTP ceiling for broadcast standards',
  },
] as const;

const DITHER_OPTIONS = [
  { bits: 0 as const, label: 'OFF', desc: 'Bypass output dithering (32-bit float)' },
  { bits: 16 as const, label: '16B', desc: '16-bit output dither for CD and streaming export' },
  { bits: 24 as const, label: '24B', desc: '24-bit output dither for studio mastering export' },
] as const;

const BAND_TOKENS = [
  '--primary',
  '--accent',
  '--amber',
  '--secondary',
  '--mint',
  '--violet',
  '--orange',
  '--danger',
] as const;

const BAND_CSS_VARS = [
  'var(--primary)',
  'var(--accent)',
  'var(--amber)',
  'var(--secondary)',
  'var(--mint)',
  'var(--violet)',
  'var(--orange)',
  'var(--danger)',
] as const;

const DEFAULT_EQ8_BANDS: readonly EqBand[] = [
  { id: 'sub', label: 'SUB', type: 'lowshelf', freq: 60, gainDb: 0, q: 0.7, enabled: true, mode: 'stereo' },
  { id: 'low', label: 'LOW', type: 'peaking', freq: 160, gainDb: 0, q: 1.0, enabled: true, mode: 'stereo' },
  { id: 'lowmid', label: 'L-MID', type: 'peaking', freq: 350, gainDb: 0, q: 1.1, enabled: true, mode: 'stereo' },
  { id: 'mid', label: 'MID', type: 'peaking', freq: 900, gainDb: 0, q: 1.0, enabled: true, mode: 'stereo' },
  { id: 'pres', label: 'PRES', type: 'peaking', freq: 2200, gainDb: 0, q: 1.1, enabled: true, mode: 'stereo' },
  { id: 'hi', label: 'HI', type: 'peaking', freq: 4800, gainDb: 0, q: 1.2, enabled: true, mode: 'stereo' },
  { id: 'brill', label: 'BRILL', type: 'peaking', freq: 8500, gainDb: 0, q: 0.9, enabled: true, mode: 'stereo' },
  { id: 'air', label: 'AIR', type: 'highshelf', freq: 12000, gainDb: 0, q: 0.7, enabled: true, mode: 'stereo' },
];

export function readBandsFromEqParams(params?: Record<string, number | string | boolean>): EqBand[] {
  return DEFAULT_EQ8_BANDS.map((def, idx) => {
    const n = idx + 1;
    const rawFreq = Number(params?.[`b${n}Freq`]);
    const rawGain = Number(params?.[`b${n}Gain`]);
    const rawQ = Number(params?.[`b${n}Q`]);
    const rawType = params?.[`b${n}Type`];
    const rawMode = params?.[`b${n}Mode`];
    const rawEnabled = params?.[`b${n}Enabled`];
    const rawDyn = Number(params?.[`b${n}DynRange`]);
    const rawDynThr = Number(params?.[`b${n}DynThreshold`]);
    return {
      ...def,
      freq: Number.isFinite(rawFreq) && rawFreq >= 20 ? rawFreq : def.freq,
      gainDb: Number.isFinite(rawGain) ? rawGain : def.gainDb,
      q: Number.isFinite(rawQ) && rawQ > 0 ? rawQ : def.q,
      type: typeof rawType === 'string' ? (rawType as EqBand['type']) : def.type,
      mode: typeof rawMode === 'string' ? (rawMode as EqBand['mode']) : def.mode,
      enabled: typeof rawEnabled === 'boolean' ? rawEnabled : def.enabled,
      ...(Number.isFinite(rawDyn) ? { dynamic: rawDyn } : {}),
      ...(Number.isFinite(rawDynThr) ? { dynThreshold: rawDynThr } : {}),
    };
  });
}

const FULL_EQ_MODES = [
  { id: 'stereo', label: 'ST', desc: 'Process stereo L/R equally' },
  { id: 'mid', label: 'MID', desc: 'Process center (Mid) image only' },
  { id: 'side', label: 'SIDE', desc: 'Process stereo width (Side) image only' },
  { id: 'left', label: 'L', desc: 'Process left channel only' },
  { id: 'right', label: 'R', desc: 'Process right channel only' },
] as const;

const FULL_EQ_TYPES: ReadonlyArray<{ id: EqBand['type']; label: string }> = [
  { id: 'peaking', label: 'BELL' },
  { id: 'lowshelf', label: 'L-SHLF' },
  { id: 'highshelf', label: 'H-SHLF' },
  { id: 'highpass', label: 'HPF' },
  { id: 'lowpass', label: 'LPF' },
  { id: 'notch', label: 'NOTCH' },
  { id: 'bandpass', label: 'BP' },
  { id: 'tilt', label: 'TILT' },
];

const SCULPT_PRESETS: ReadonlyArray<{
  id: string;
  label: string;
  desc: string;
  crest: number;
  texture: number;
  drive: number;
  fadeIn: number;
  fadeOut: number;
}> = [
  { id: 'punch', label: 'PUNCH', desc: 'Boost transient punch and subtle harmonic weight', crest: 0.35, texture: 0.1, drive: 0.15, fadeIn: 0, fadeOut: 0 },
  { id: 'warm', label: 'WARM', desc: 'Smooth body warmth with a gentle fade envelope', crest: 0.18, texture: 0.12, drive: 0.08, fadeIn: 0.04, fadeOut: 0 },
  { id: 'crisp', label: 'CRISP', desc: 'Highlight upper presence and crisp attack detail', crest: 0.22, texture: 0.28, drive: 0.1, fadeIn: 0, fadeOut: 0 },
  { id: 'grit', label: 'GRIT', desc: 'Drive harmonic saturation with tighter punch', crest: 0.3, texture: -0.15, drive: 0.45, fadeIn: 0, fadeOut: 0 },
  { id: 'flat', label: 'FLAT', desc: 'Reset all wave sculpt shaping back to neutral', crest: 0, texture: 0, drive: 0, fadeIn: 0, fadeOut: 0 },
];

function hzToLogNorm(hz: number, minHz: number, maxHz: number): number {
  const safeMin = Math.max(1, minHz);
  const safeMax = Math.max(safeMin + 1, maxHz);
  const clamped = Math.max(safeMin, Math.min(safeMax, hz));
  return Math.log(clamped / safeMin) / Math.log(safeMax / safeMin);
}

function logNormToHz(norm: number, minHz: number, maxHz: number): number {
  const clamped = Math.max(0, Math.min(1, norm));
  const hz = minHz * Math.pow(maxHz / minHz, clamped);
  return hz >= 1000 ? Math.round(hz / 10) * 10 : Math.round(hz);
}

function formatHz(freq: number): string {
  if (freq >= 1000) {
    const k = freq / 1000;
    return `${Number.isInteger(k) ? k : k.toFixed(1)}kHz`;
  }
  return `${Math.round(freq)}Hz`;
}

function formatSignedDb(db: number): string {
  const rounded = Math.abs(db) < 0.05 ? 0 : db;
  return `${rounded > 0 ? '+' : ''}${rounded.toFixed(1)} dB`;
}

function formatLufs(val: number): string {
  if (!Number.isFinite(val) || val <= -69.5) return '-∞';
  return val.toFixed(1);
}

function formatPeakDb(val: number): string {
  if (!Number.isFinite(val) || val <= -89) return '-∞';
  return val.toFixed(1);
}

function formatSignedPct(val: number): string {
  const pct = Math.round(val * 100);
  return `${pct > 0 ? '+' : ''}${pct}%`;
}

export interface SpectrumEqCanvasProps {
  bands: readonly EqBand[];
  bypassed?: boolean;
  compact?: boolean;
  activeBandId?: string | null;
  onSelectBand?: (bandId: string | null) => void;
  onChangeBand: (bandId: string, patch: Partial<EqBand>) => void;
  onDragStart?: () => void;
  ariaLabel?: string;
}

const COMPACT_EQ_LABELS: Record<string, string> = {
  SUB: 'SUB',
  LOW: 'LO',
  'L-MID': 'LM',
  LOWMID: 'LM',
  MID: 'MID',
  PRES: 'PRE',
  HI: 'HI',
  BRILL: 'BR',
  AIR: 'AIR',
};

function shortCompactBandLabel(label: string | undefined, idx: number, narrow = false): string {
  const key = (label || '').trim().toUpperCase();
  if (narrow && key === 'AIR') return 'AR';
  if (key in COMPACT_EQ_LABELS) return COMPACT_EQ_LABELS[key];
  return key ? key.slice(0, 3) : String(idx + 1);
}

export const SpectrumEqCanvas: React.FC<SpectrumEqCanvasProps> = ({
  bands,
  bypassed = false,
  compact = false,
  activeBandId = null,
  onSelectBand,
  onChangeBand,
  onDragStart,
  ariaLabel = 'Interactive spectrum analyzer and EQ curve',
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const specStateRef = useRef<SpectrumState | null>(null);
  const draggingBandRef = useRef<string | null>(null);
  const bandsRef = useRef(bands);
  bandsRef.current = bands;
  const bypassedRef = useRef(bypassed);
  bypassedRef.current = bypassed;
  const compactRef = useRef(compact);
  compactRef.current = compact;
  const activeBandRef = useRef(activeBandId);
  activeBandRef.current = activeBandId;

  const drawFrame = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const frame = dspHost.getTelemetry();
    if (!specStateRef.current || specStateRef.current.smoothed.length !== frame.fftBins.length) {
      specStateRef.current = createSpectrumState(frame.fftBins.length || 128);
    }
    const cssW = Math.max(120, canvas.clientWidth || 280);
    const cssH = Math.max(60, canvas.clientHeight || 90);
    const useStaggeredLabels = bandsRef.current.length >= 6;
    const renderBands = useStaggeredLabels
      ? bandsRef.current.map((b) => ({ ...b, label: ' ' }))
      : bandsRef.current;
    // Always use clean 5-tick compact frequency axis (60/200/1k/2.5k/10k) when 8-band or <560px to prevent -12/30 and 10k/16k collisions
    renderSpectrumEq(canvas, {
      fftBins: frame.fftBins,
      bands: renderBands,
      sampleRate: frame.sampleRate || 48000,
      state: specStateRef.current,
      bypassed: bypassedRef.current,
      activeBandId: activeBandRef.current ?? draggingBandRef.current,
      compact: compactRef.current || useStaggeredLabels || cssW < 560,
    });
    if (useStaggeredLabels) {
      const ctx = canvas.getContext('2d');
      if (ctx) {
        const dpr = typeof window !== 'undefined' ? Math.max(1, window.devicePixelRatio || 1) : 1;
        const drawW = Math.max(1, canvas.width / dpr || cssW);
        const drawH = Math.max(1, canvas.height / dpr || cssH);
        const scaleX = canvas.width / drawW;
        const scaleY = canvas.height / drawH;
        ctx.save();
        ctx.setTransform(scaleX, 0, 0, scaleY, 0, 0);
        // Draw clean non-colliding +12 / 0 / -12 dB markers on desktop well above the bottom frequency tick bar
        if (!compactRef.current && drawH >= 72) {
          ctx.font = '600 9px monospace';
          ctx.textAlign = 'left';
          ctx.fillStyle = tokenAlpha('--ink-dim', 0.55);
          ctx.fillText('+12', 4, 10);
          ctx.fillText('0', 4, Math.round(drawH * 0.5) - 2);
          ctx.fillText('-12', 4, drawH - 17);
        }
        const narrowLabels = drawW < 150;
        ctx.font = narrowLabels ? '700 8px monospace' : '700 9px monospace';
        ctx.textAlign = 'center';
        const minGap = narrowLabels ? 4 : 5;
        interface Placed {
          text: string;
          lx: number;
          ly: number;
          left: number;
          right: number;
          color: string;
        }
        const placedAbove: Placed[] = [];
        const placedBelow: Placed[] = [];
        const activeId = activeBandRef.current ?? draggingBandRef.current;
        const lastRight = (row: readonly Placed[]) => (row.length > 0 ? row[row.length - 1].right : -999);
        bandsRef.current.forEach((b, idx) => {
          const bx = freqToX(b.freq, drawW);
          const by = dbToY(b.gainDb, drawH);
          const text = shortCompactBandLabel(b.label, idx, narrowLabels);
          const halfW = ctx.measureText(text).width * 0.5;
          let lx = Math.max(halfW + 2, Math.min(drawW - halfW - 2, bx));
          const isActive = b.id === activeId;
          const aboveRight = lastRight(placedAbove);
          const belowRight = lastRight(placedBelow);
          const aboveFits = lx - halfW >= aboveRight + minGap && by >= 20;
          const belowFits = lx - halfW >= belowRight + minGap;
          let placeBelow = false;
          if (aboveFits) {
            placeBelow = false;
          } else if (belowFits) {
            placeBelow = true;
          } else {
            placeBelow = belowRight <= aboveRight;
            const targetRight = placeBelow ? belowRight : aboveRight;
            const minCenter = targetRight + halfW + minGap;
            if (minCenter <= drawW - halfW - 2) {
              lx = Math.max(lx, minCenter);
            } else if (isActive) {
              const targetRow = placeBelow ? placedBelow : placedAbove;
              while (targetRow.length > 0 && targetRow[targetRow.length - 1].right + minGap > lx - halfW) {
                targetRow.pop();
              }
            } else {
              return;
            }
          }
          const ly = placeBelow ? Math.min(drawH - 16, by + 17) : Math.max(11, by - 9);
          const box: Placed = {
            text,
            lx,
            ly,
            left: lx - halfW,
            right: lx + halfW,
            color: b.enabled
              ? tokenColor(BAND_TOKENS[idx % BAND_TOKENS.length])
              : tokenColor('--ink-muted'),
          };
          if (placeBelow) placedBelow.push(box);
          else placedAbove.push(box);
        });
        for (const box of [...placedAbove, ...placedBelow]) {
          ctx.fillStyle = box.color;
          ctx.fillText(box.text, box.lx, box.ly);
        }
        ctx.restore();
      }
    }
  }, []);

  useEffect(() => {
    drawFrame();
  }, [bands, bypassed, activeBandId, compact, drawFrame]);

  useEffect(() => {
    const unsub = dspHost.subscribeTelemetry(() => {
      drawFrame();
    });
    const canvas = canvasRef.current;
    let observer: ResizeObserver | null = null;
    if (canvas && typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => drawFrame());
      observer.observe(canvas);
    }
    return () => {
      unsub();
      observer?.disconnect();
    };
  }, [drawFrame]);

  const getLocalCoords = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(rect.width, e.clientX - rect.left)),
      y: Math.max(0, Math.min(rect.height, e.clientY - rect.top)),
      width: Math.max(1, rect.width),
      height: Math.max(1, rect.height),
    };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const { x, y, width, height } = getLocalCoords(e);
    const hit = hitTestEqBand(x, y, width, height, bands, 18);
    if (!hit) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    draggingBandRef.current = hit.id;
    onSelectBand?.(hit.id);
    onDragStart?.();
    const { freq, gainDb } = pointerToEqBand(x, y, width, height);
    onChangeBand(hit.id, { freq, gainDb, enabled: true });
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const bandId = draggingBandRef.current;
    if (!bandId) return;
    const { x, y, width, height } = getLocalCoords(e);
    const { freq, gainDb } = pointerToEqBand(x, y, width, height);
    onChangeBand(bandId, { freq, gainDb, enabled: true });
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!draggingBandRef.current) return;
    draggingBandRef.current = null;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch (err) {
      console.warn('[Master] SpectrumEqCanvas pointer release warning:', err);
    }
    drawFrame();
  };

  const handleDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const hit = hitTestEqBand(x, y, Math.max(1, rect.width), Math.max(1, rect.height), bands, 18);
    if (!hit) return;
    onDragStart?.();
    onChangeBand(hit.id, { gainDb: 0 });
  };

  return (
    <canvas
      ref={canvasRef}
      className="wb-spec-canvas"
      role="img"
      aria-label={ariaLabel}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
      onDoubleClick={handleDoubleClick}
    />
  );
};

export type ScopeViewMode = 'xy' | 'wave';

export interface GoniometerCanvasProps {
  compact?: boolean;
  initialMode?: ScopeViewMode;
  showModeToggle?: boolean;
}

function renderOscilloscopeWave(
  canvas: HTMLCanvasElement,
  left: Float32Array,
  right: Float32Array,
  offset: number,
  compact: boolean,
): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const dpr = typeof window !== 'undefined' ? Math.max(1, Math.min(2, window.devicePixelRatio || 1)) : 1;
  const cssW = Math.max(48, Math.round(canvas.clientWidth || (compact ? 96 : 120)));
  const cssH = Math.max(44, Math.round(canvas.clientHeight || (compact ? 72 : 112)));
  const bw = Math.round(cssW * dpr);
  const bh = Math.round(cssH * dpr);
  if (canvas.width !== bw || canvas.height !== bh) {
    canvas.width = bw;
    canvas.height = bh;
  }

  const pal = readPluginPalette();
  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = pal.surface0;
  ctx.fillRect(0, 0, cssW, cssH);

  const padX = 4;
  const padT = compact ? 16 : 18;
  const padB = compact ? 10 : 12;
  const plotW = Math.max(24, cssW - padX * 2);
  const plotH = Math.max(18, cssH - padT - padB);
  const midY = padT + plotH * 0.5;

  // Graticule (0, ±0.5, vertical quarter divisions)
  ctx.strokeStyle = colorAlpha(pal.ink, 0.08);
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(padX, midY - plotH * 0.25);
  ctx.lineTo(padX + plotW, midY - plotH * 0.25);
  ctx.moveTo(padX, midY + plotH * 0.25);
  ctx.lineTo(padX + plotW, midY + plotH * 0.25);
  for (let i = 1; i < 4; i++) {
    const gx = padX + (plotW * i) / 4;
    ctx.moveTo(gx, padT);
    ctx.lineTo(gx, padT + plotH);
  }
  ctx.stroke();

  ctx.strokeStyle = colorAlpha(pal.ink, 0.18);
  ctx.beginPath();
  ctx.moveTo(padX, midY);
  ctx.lineTo(padX + plotW, midY);
  ctx.stroke();

  const len = Math.min(left.length, right.length);
  if (len >= 2) {
    const safeOff = ((Math.round(offset) % len) + len) % len;
    const orderedL = new Float32Array(len);
    const orderedR = new Float32Array(len);
    let peak = 0;
    for (let i = 0; i < len; i++) {
      const idx = (safeOff + i) % len;
      const lv = Number.isFinite(left[idx]) ? left[idx] : 0;
      const rv = Number.isFinite(right[idx]) ? right[idx] : 0;
      orderedL[i] = lv;
      orderedR[i] = rv;
      const a = Math.max(Math.abs(lv), Math.abs(rv));
      if (a > peak) peak = a;
    }

    // Rising zero-crossing trigger in first half for steady pitch-tracked cycles
    let trig = 0;
    const searchEnd = Math.max(1, Math.floor(len * 0.5));
    for (let i = 1; i < searchEnd; i++) {
      const prevM = (orderedL[i - 1] + orderedR[i - 1]) * 0.5;
      const curM = (orderedL[i] + orderedR[i]) * 0.5;
      if (prevM <= 0 && curM > 0) {
        trig = i;
        break;
      }
    }

    const drawCount = Math.max(2, len - trig);
    const scale = peak > 1e-4 ? Math.min(1.6, 0.92 / Math.max(0.25, peak)) : 1;

    const plotChannel = (samples: Float32Array, stroke: string, width: number) => {
      ctx.beginPath();
      for (let i = 0; i < drawCount; i++) {
        const x = padX + (i / (drawCount - 1)) * plotW;
        const v = Math.max(-1, Math.min(1, samples[trig + i] * scale));
        const y = midY - v * (plotH * 0.46);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = stroke;
      ctx.lineWidth = width;
      ctx.stroke();
    };

    plotChannel(orderedR, colorAlpha(pal.accent, 0.72), 1.25);
    plotChannel(orderedL, pal.primary, 1.5);

    const pkDb = peak > 1e-5 ? `${(20 * Math.log10(peak)).toFixed(1)}dB` : '-∞';
    ctx.font = compact ? '600 8px "Courier New", monospace' : '600 9px "Courier New", monospace';
    ctx.fillStyle = pal.inkSec;
    ctx.textAlign = 'left';
    ctx.fillText('L/R', padX, cssH - 2);
    ctx.textAlign = 'right';
    ctx.fillStyle = peak > 0.98 ? pal.danger : pal.primary;
    ctx.fillText(pkDb, cssW - padX, cssH - 2);
  }

  ctx.restore();
}

export const GoniometerCanvas: React.FC<GoniometerCanvasProps> = ({
  compact = false,
  initialMode = 'xy',
  showModeToggle = true,
}) => {
  const [scopeMode, setScopeMode] = useState<ScopeViewMode>(initialMode);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const gonioStateRef = useRef<GoniometerState | null>(null);

  useEffect(() => {
    if (!gonioStateRef.current) {
      gonioStateRef.current = createGoniometerState(192);
    }

    const draw = () => {
      const canvas = canvasRef.current;
      if (!canvas || !gonioStateRef.current) return;
      const frame = dspHost.getTelemetry();
      if (scopeMode === 'wave') {
        const samples = dspHost.getScopeSamples();
        const left = samples.left.length >= 2 ? samples.left : (frame.scopeLeft ?? samples.left);
        const right = samples.right.length >= 2 ? samples.right : (frame.scopeRight ?? left);
        renderOscilloscopeWave(
          canvas,
          left,
          right,
          frame.scopeOffset ?? samples.offset ?? 0,
          compact,
        );
        return;
      }
      renderGoniometer(canvas, {
        xyPairs: frame.xyPairs,
        correlation: frame.correlation ?? frame.phase,
        lra: frame.lra,
        state: gonioStateRef.current,
        compact,
      });
    };

    draw();
    const unsub = dspHost.subscribeTelemetry(draw);
    const canvas = canvasRef.current;
    let observer: ResizeObserver | null = null;
    if (canvas && typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(draw);
      observer.observe(canvas);
    }
    return () => {
      unsub();
      observer?.disconnect();
    };
  }, [compact, scopeMode]);

  return (
    <div
      style={{
        position: 'relative',
        width: '100%',
        height: '100%',
        display: 'flex',
        minWidth: 0,
        minHeight: 0,
      }}
    >
      <canvas
        ref={canvasRef}
        className="wb-gonio-canvas"
        role="img"
        aria-label={
          scopeMode === 'wave'
            ? 'Stereo waveform oscilloscope trace'
            : 'Stereo Goniometer vectorscope, phase correlation, and loudness range'
        }
      />
      {showModeToggle && (
        <div
          role="group"
          aria-label="Scope mode"
          style={{
            position: 'absolute',
            top: '3px',
            right: '3px',
            display: 'inline-flex',
            gap: '2px',
          }}
        >
          <button
            type="button"
            className={`wb-preset-pill ${scopeMode === 'xy' ? 'active' : ''}`}
            aria-pressed={scopeMode === 'xy'}
            onClick={(e) => {
              e.stopPropagation();
              setScopeMode('xy');
            }}
          >
            XY
          </button>
          <button
            type="button"
            className={`wb-preset-pill ${scopeMode === 'wave' ? 'active' : ''}`}
            aria-pressed={scopeMode === 'wave'}
            onClick={(e) => {
              e.stopPropagation();
              setScopeMode('wave');
            }}
          >
            {compact ? 'WV' : 'WAVE'}
          </button>
        </div>
      )}
    </div>
  );
};

export interface StereoMeterCanvasProps {
  segments?: number;
  showPeaks?: boolean;
}

export const StereoMeterCanvas: React.FC<StereoMeterCanvasProps> = ({
  segments = 24,
  showPeaks = false,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const peakTextRef = useRef<HTMLButtonElement | null>(null);
  const grTextRef = useRef<HTMLSpanElement | null>(null);
  const peakHoldDbRef = useRef<number>(-96);

  const resetPeakHold = useCallback(() => {
    peakHoldDbRef.current = -96;
    if (peakTextRef.current) {
      peakTextRef.current.textContent = '-∞';
      peakTextRef.current.dataset.clip = 'false';
    }
  }, []);

  useEffect(() => {
    const draw = () => {
      const canvas = canvasRef.current;
      const frame = dspHost.getTelemetry();
      if (canvas) {
        renderStereoBars(canvas, {
          leftPeak: frame.leftPeak,
          rightPeak: frame.rightPeak,
          gainReductionDb: frame.gainReductionDb,
          segments,
        });
      }
      if (showPeaks) {
        const peakLin = Math.max(frame.leftPeak, frame.rightPeak);
        const instantDb = peakLin > 1e-5 ? 20 * Math.log10(peakLin) : -96;
        const tpDb = Number.isFinite(frame.truePeakMax) && frame.truePeakMax > -89 ? frame.truePeakMax : instantDb;
        if (tpDb > peakHoldDbRef.current) {
          peakHoldDbRef.current = tpDb;
        }
        if (peakTextRef.current) {
          const hold = peakHoldDbRef.current;
          peakTextRef.current.textContent = formatPeakDb(hold);
          peakTextRef.current.dataset.clip = hold > -0.1 ? 'true' : 'false';
        }
        if (grTextRef.current) {
          const gr = Number.isFinite(frame.gainReductionDb) ? frame.gainReductionDb : 0;
          grTextRef.current.textContent = gr < -0.05 ? gr.toFixed(1) : '0.0';
        }
      }
    };

    draw();
    const unsub = dspHost.subscribeTelemetry(draw);
    const canvas = canvasRef.current;
    let observer: ResizeObserver | null = null;
    if (canvas && typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(draw);
      observer.observe(canvas);
    }
    return () => {
      unsub();
      observer?.disconnect();
    };
  }, [segments, showPeaks]);

  return (
    <div className="wb-lrgr-inner">
      <canvas ref={canvasRef} className="wb-lrgr-canvas" aria-label="Stereo L R and Gain Reduction meter" />
      {showPeaks && (
        <div className="wb-lrgr-peaks">
          <Tooltip title="Peak Hold" description="Click to reset held maximum true peak">
            <button
              ref={peakTextRef}
              type="button"
              className="wb-peak-hold-btn"
              data-clip="false"
              onClick={resetPeakHold}
            >
              -∞
            </button>
          </Tooltip>
          <span ref={grTextRef} className="is-amber">0.0</span>
        </div>
      )}
    </div>
  );
};

export const PhaseStripBar: React.FC<{ compact?: boolean }> = ({ compact = false }) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const valueRef = useRef<HTMLSpanElement | null>(null);
  const masterTrack = useDawStore((s) => s.tracks.find((t) => t.id === 'master'));
  const masterBus = masterTrack?.bus ?? DEFAULT_BUS;
  const monoMaster = useDawStore((s) => s.monoMaster);
  const controlRoom = useDawStore((s) => s.controlRoom);
  const setMonoMaster = useDawStore((s) => s.setMonoMaster);
  const updateTrackBus = useDawStore((s) => s.updateTrackBus);
  const updateTrackMixer = useDawStore((s) => s.updateTrackMixer);

  useEffect(() => {
    const draw = () => {
      const frame = dspHost.getTelemetry();
      const corr = frame.correlation ?? frame.phase;
      if (canvasRef.current) {
        renderPhaseStrip(canvasRef.current, corr);
      }
      if (valueRef.current) {
        const p = Number.isFinite(corr) ? corr : 0;
        valueRef.current.textContent = `${p >= 0 ? '+' : ''}${p.toFixed(2)}`;
        valueRef.current.dataset.state = p >= 0.25 ? 'ok' : p >= 0 ? 'warn' : 'bad';
      }
    };
    draw();
    const unsub = dspHost.subscribeTelemetry(draw);
    const canvas = canvasRef.current;
    let observer: ResizeObserver | null = null;
    if (canvas && typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(draw);
      observer.observe(canvas);
    }
    return () => {
      unsub();
      observer?.disconnect();
    };
  }, []);

  const isMono = Boolean(monoMaster || controlRoom.checkMode === 'mono');
  const isMuted = Boolean(masterTrack?.muted);

  return (
    <div className={`wb-phase-strip ${compact ? 'is-compact' : ''}`}>
      <span className="wb-phase-lbl">CORR</span>
      {!compact && <span className="wb-phase-bound">-1</span>}
      <div className="wb-phase-canvas-wrap">
        <canvas ref={canvasRef} className="wb-phase-canvas" aria-label="Stereo phase correlation" />
      </div>
      {!compact && <span className="wb-phase-bound">+1</span>}
      <span ref={valueRef} className="wb-phase-val" data-state="ok">+0.00</span>
      {!compact && (
        <>
          <Tooltip
            title={isMuted ? 'Unmute Master' : 'Mute Master'}
            description="Mute master audio output while keeping loudness meters live"
          >
            <button
              type="button"
              className={`wb-btn-xs wb-mst-mute-btn ${isMuted ? 'is-danger' : ''}`}
              aria-pressed={isMuted}
              onClick={() => updateTrackMixer('master', { muted: !isMuted })}
            >
              {isMuted ? 'MUTE ON' : 'M'}
            </button>
          </Tooltip>
          <Tooltip title="Invert Master Polarity (Ø)">
            <button
              type="button"
              className={`wb-btn-xs ${masterBus.polarity ? 'is-amber' : ''}`}
              aria-pressed={masterBus.polarity}
              onClick={() => updateTrackBus('master', { polarity: !masterBus.polarity })}
            >
              Ø
            </button>
          </Tooltip>
          <Tooltip title="Sum Master Bus to Mono (Σ)">
            <button
              type="button"
              className={`wb-btn-xs ${isMono ? 'is-cyan' : ''}`}
              aria-pressed={isMono}
              onClick={() => setMonoMaster(!isMono)}
            >
              Σ
            </button>
          </Tooltip>
        </>
      )}
    </div>
  );
};

export const SculptScope: React.FC<{ sculpt: WaveSculptState; color?: string }> = ({
  sculpt,
  color,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const draw = () => {
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      const strokeColor = color || tokenColor('--primary');
      const dpr = typeof window !== 'undefined' ? Math.max(1, window.devicePixelRatio || 1) : 1;
      const w = Math.max(40, canvas.clientWidth || 84);
      const h = Math.max(36, canvas.clientHeight || 62);
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
      }
      ctx.save();
      ctx.setTransform(canvas.width / w, 0, 0, canvas.height / h, 0, 0);
      ctx.fillStyle = tokenColor('--surface-studio');
      ctx.fillRect(0, 0, w, h);

      ctx.strokeStyle = tokenAlpha('--ink-studio', 0.08);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, h / 2);
      ctx.lineTo(w, h / 2);
      ctx.stroke();

      const crest = 1 + sculpt.crest * 0.55;
      const drive = 1 + sculpt.drive * 2.4;
      const texture = sculpt.texture;
      const fadeIn = sculpt.fadeIn;
      const fadeOut = sculpt.fadeOut;

      ctx.beginPath();
      for (let x = 0; x <= w; x++) {
        const t = x / w;
        const envIn = fadeIn > 0.005 ? Math.min(1, t / Math.max(0.05, fadeIn * 1.4)) : 1;
        const envOut = fadeOut > 0.005 ? Math.min(1, (1 - t) / Math.max(0.05, fadeOut * 1.4)) : 1;
        const base =
          Math.sin(t * Math.PI * 5.5) * 0.58 +
          Math.sin(t * Math.PI * 13) * (0.22 + texture * 0.16) +
          Math.cos(t * Math.PI * 2.5) * 0.18;
        const shaped = Math.tanh(base * crest * drive) / Math.tanh(drive);
        const y = h / 2 - shaped * envIn * envOut * (h * 0.4);
        if (x === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = strokeColor;
      ctx.lineWidth = 1.8;
      ctx.shadowColor = strokeColor;
      ctx.shadowBlur = 6;
      ctx.stroke();
      ctx.restore();
    };

    draw();
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(draw);
      observer.observe(canvas);
    }
    return () => observer?.disconnect();
  }, [sculpt.crest, sculpt.texture, sculpt.drive, sculpt.fadeIn, sculpt.fadeOut, color]);

  return <canvas ref={canvasRef} className="wb-sculpt-canvas" aria-label="Wave sculpt contour" />;
};

function ensureStoreMasterChain() {
  const st = useDawStore.getState();
  const ensured = ensureMasterChainDevices(st.tracks);
  if (ensured.changed) {
    useDawStore.setState((s) => ({
      tracks: s.tracks.map((t) => (t.id === 'master' ? { ...t, devices: ensured.devices } : t)),
    }));
    dawEngine.updateTrackDevices('master', ensured.devices);
  }
  return ensured;
}

/**
 * Single-source Master Bus stage hook:
 * - Reads and writes exclusively against canonical `master.devices` (`eq` + terminal `limiter`)
 *   and `master.bus.width` via `chain.ts`.
 * - Inserts Serial Bus Comp strictly before the terminal Master Limiter via `insertBeforeMasterLimiter`.
 */
function useMasterBusChain() {
  const masterTrack = useDawStore((s) => s.tracks.find((t) => t.id === 'master'));
  const selection = useDawStore((s) => s.selection);
  const duration = useDawStore((s) => s.duration);
  const automationLanes = useDawStore((s) => s.automationLanes);
  const updateTrackDevice = useDawStore((s) => s.updateTrackDevice);
  const updateTrackBus = useDawStore((s) => s.updateTrackBus);
  const pushHistory = useDawStore((s) => s.pushHistory);
  const matchTargetLufs = useDawStore((s) => s.matchTargetLufs);
  const setMatchTargetLufs = useDawStore((s) => s.setMatchTargetLufs);
  const [matching, setMatching] = useState(false);

  const rawEqDev = useMemo(() => getMasterEqDevice(masterTrack), [masterTrack]);
  const rawLimDev = useMemo(() => getMasterLimiterDevice(masterTrack), [masterTrack]);
  const eqDev = useMemo(
    () => (rawEqDev ? readScopedDevice('master', rawEqDev, automationLanes, selection, duration) : null),
    [rawEqDev, automationLanes, selection, duration],
  );
  const limDev = useMemo(
    () => (rawLimDev ? readScopedDevice('master', rawLimDev, automationLanes, selection, duration) : null),
    [rawLimDev, automationLanes, selection, duration],
  );
  const scopedMasterBus = useMemo(
    () => readScopedTrackBus(masterTrack, automationLanes, selection, duration),
    [masterTrack, automationLanes, selection, duration],
  );
  const compDev = useMemo(
    () => (masterTrack?.devices ?? []).find((d) => d.kind === 'comp') ?? null,
    [masterTrack?.devices],
  );

  const eqBands = useMemo(() => readBandsFromEqParams(eqDev?.params), [eqDev?.params]);
  const hpfHz = Number(eqDev?.params?.hpfHz ?? 0);
  const linearPhase = Boolean(eqDev?.params?.linearPhase);
  const eqEnabled = eqDev ? Boolean(eqDev.enabled && !eqDev.bypassed) : true;
  const chainBypassed = Boolean(eqDev?.bypassed && limDev?.bypassed);

  const ceilDb = Number.isFinite(Number(limDev?.params?.ceilingDb))
    ? Number(limDev?.params?.ceilingDb)
    : -1.0;
  const driveDb = Number.isFinite(Number(limDev?.params?.driveDb))
    ? Number(limDev?.params?.driveDb)
    : 0;
  const releaseMs = Number.isFinite(Number(limDev?.params?.releaseMs))
    ? Number(limDev?.params?.releaseMs)
    : 120;
  const clipEnable = Boolean(limDev?.params?.clipEnable);
  const clipKnee = Number.isFinite(Number(limDev?.params?.clipKnee))
    ? Number(limDev?.params?.clipKnee)
    : 0;
  const liftDb = Number.isFinite(Number(limDev?.params?.liftDb))
    ? Number(limDev?.params?.liftDb)
    : 0;
  const deltaListen = Boolean(limDev?.params?.deltaListen);
  const ditherBits: 0 | 16 | 24 = useMemo(() => {
    const raw = Number(limDev?.params?.ditherBits ?? 0);
    return raw >= 20 ? 24 : raw >= 12 ? 16 : 0;
  }, [limDev?.params?.ditherBits]);
  const ditherShape: 'none' | 'tpdf' | 'shaped' = useMemo(() => {
    const raw = String(limDev?.params?.ditherShape ?? 'tpdf').toLowerCase();
    return raw === 'none' || raw === 'shaped' ? raw : 'tpdf';
  }, [limDev?.params?.ditherShape]);

  const widthPct = Math.round(((scopedMasterBus.width ?? DEFAULT_BUS.width) * 100));
  const busCompActive = Boolean(compDev && compDev.enabled && !compDev.bypassed);

  const updateLimiterParams = useCallback(
    (patch: Record<string, number | string | boolean>) => {
      const { limiter } = ensureStoreMasterChain();
      updateScopedDeviceParams('master', limiter.id, patch, {
        enabled: true,
        bypassed: false,
      });
    },
    [],
  );

  const updateEqGlobal = useCallback(
    (patch: Record<string, number | string | boolean>) => {
      const { eq } = ensureStoreMasterChain();
      updateScopedDeviceParams('master', eq.id, patch, {
        enabled: true,
        bypassed: false,
      });
    },
    [],
  );

  const updateEqBand = useCallback(
    (bandId: string, patch: Partial<EqBand>) => {
      const idx = DEFAULT_EQ8_BANDS.findIndex((b) => b.id === bandId);
      if (idx < 0) return;
      const n = idx + 1;
      const { eq } = ensureStoreMasterChain();
      const paramPatch: Record<string, number | string | boolean> = {};
      if (patch.freq !== undefined) paramPatch[`b${n}Freq`] = patch.freq;
      if (patch.gainDb !== undefined) paramPatch[`b${n}Gain`] = patch.gainDb;
      if (patch.q !== undefined) paramPatch[`b${n}Q`] = patch.q;
      if (patch.type !== undefined) paramPatch[`b${n}Type`] = patch.type;
      if (patch.mode !== undefined) paramPatch[`b${n}Mode`] = patch.mode;
      if (patch.enabled !== undefined) paramPatch[`b${n}Enabled`] = patch.enabled;
      if (patch.dynamic !== undefined) paramPatch[`b${n}DynRange`] = patch.dynamic;
      if (patch.dynThreshold !== undefined) paramPatch[`b${n}DynThreshold`] = patch.dynThreshold;
      updateScopedDeviceParams('master', eq.id, paramPatch, {
        enabled: true,
        bypassed: false,
      });
    },
    [],
  );

  const flattenEqBands = useCallback(() => {
    const { eq } = ensureStoreMasterChain();
    const flatPatch: Record<string, number> = {};
    for (let i = 1; i <= 8; i++) {
      flatPatch[`b${i}Gain`] = 0;
    }
    updateScopedDeviceParams('master', eq.id, flatPatch);
  }, []);

  const setWidthPct = useCallback(
    (pct: number) => {
      const clamped = Math.max(0, Math.min(200, pct));
      applyScopedTrackParam('master', 'width', clamped / 100);
    },
    [],
  );

  const resetMasterChain = useCallback(() => {
    const { eq, limiter } = ensureStoreMasterChain();
    updateTrackDevice('master', eq.id, {
      enabled: true,
      bypassed: false,
      params: { ...DEFAULT_DEVICE_PARAMS.eq },
    });
    updateTrackDevice('master', limiter.id, {
      enabled: true,
      bypassed: false,
      params: { ...DEFAULT_DEVICE_PARAMS.limiter },
    });
    updateTrackBus('master', { width: 1 });
  }, [updateTrackDevice, updateTrackBus]);

  const toggleBusComp = useCallback(() => {
    const { devices } = ensureStoreMasterChain();
    const existing = devices.find((d) => d.kind === 'comp');
    if (!existing) {
      const created = createDefaultDevice('comp');
      created.name = 'Bus Comp';
      created.params = {
        ...created.params,
        mode: 'serial',
        threshold: -14,
        ratio: 2.5,
        attackMs: 12,
        releaseMs: 140,
        knee: 4,
        mix: 0.75,
      };
      const nextDevices = insertBeforeMasterLimiter(devices, created);
      useDawStore.setState((s) => ({
        tracks: s.tracks.map((t) => (t.id === 'master' ? { ...t, devices: nextDevices } : t)),
      }));
      dawEngine.updateTrackDevices('master', nextDevices);
      return;
    }
    const nextOn = !(existing.enabled && !existing.bypassed);
    updateTrackDevice('master', existing.id, {
      enabled: true,
      bypassed: !nextOn,
      params: { ...existing.params, mode: 'serial' },
    });
  }, [updateTrackDevice]);

  const selectTarget = useCallback(
    (lufs: number, targetCeilDb?: number) => {
      setMatchTargetLufs(lufs);
      if (targetCeilDb !== undefined) {
        updateLimiterParams({ ceilingDb: targetCeilDb });
      }
    },
    [setMatchTargetLufs, updateLimiterParams],
  );

  const triggerMatch = useCallback(async () => {
    if (matching) return;
    setMatching(true);
    try {
      await dawEngine.init().catch((err) => console.warn('[Master] LUFS match init failed:', err));
      const targetSpec = LOUDNESS_TARGETS.find((t) => t.lufs === matchTargetLufs) ?? LOUDNESS_TARGETS[0];
      const res = await dspHost.matchLufs(matchTargetLufs);
      const nextDrive = Math.max(-6, Math.min(12, Number((driveDb + res.gainDb).toFixed(1))));
      pushHistory();
      updateLimiterParams({
        driveDb: nextDrive,
        ceilingDb: targetSpec.ceilDb,
      });
      toast.success(`Matched ${res.targetLufs} LUFS (${res.gainDb >= 0 ? '+' : ''}${res.gainDb.toFixed(1)} dB)`);
    } catch (err) {
      console.warn('[Master] auto-level match failed:', err);
      toast.error(sanitizeUiError(err, 'Auto-level match failed'));
    } finally {
      setMatching(false);
    }
  }, [matching, matchTargetLufs, driveDb, pushHistory, updateLimiterParams]);

  return {
    compDev,
    eqBands,
    eqEnabled,
    chainBypassed,
    hpfHz,
    linearPhase,
    ceilDb,
    driveDb,
    widthPct,
    busCompActive,
    toggleBusComp,
    ditherBits,
    ditherShape,
    releaseMs,
    clipEnable,
    clipKnee,
    liftDb,
    deltaListen,
    matchTargetLufs,
    matching,
    selectTarget,
    triggerMatch,
    updateEqBand,
    updateEqGlobal,
    flattenEqBands,
    resetMasterChain,
    setWidthPct,
    setCeilDb: (val: number) => updateLimiterParams({ ceilingDb: val }),
    setDriveDb: (val: number) => updateLimiterParams({ driveDb: val }),
    setDitherBits: (bits: 0 | 16 | 24) => updateLimiterParams({ ditherBits: bits }),
    setDitherShape: (shape: 'none' | 'tpdf' | 'shaped') => updateLimiterParams({ ditherShape: shape }),
    setReleaseMs: (ms: number) => updateLimiterParams({ releaseMs: ms }),
    toggleClipEnable: () => updateLimiterParams({ clipEnable: !clipEnable }),
    setClipKnee: (knee: number) => updateLimiterParams({ clipKnee: knee }),
    setLiftDb: (db: number) => updateLimiterParams({ liftDb: db }),
    toggleDeltaListen: () => updateLimiterParams({ deltaListen: !deltaListen }),
  };
}

function matchSculptPreset(sculpt: WaveSculptState): string | null {
  for (const p of SCULPT_PRESETS) {
    if (
      Math.abs(sculpt.crest - p.crest) < 0.03 &&
      Math.abs(sculpt.texture - p.texture) < 0.03 &&
      Math.abs(sculpt.drive - p.drive) < 0.03
    ) {
      return p.id;
    }
  }
  return null;
}

export const Master: React.FC<MasterProps> = ({
  onOpenFullMaster,
  onSelectTrack,
  mobile = false,
  lufsRef,
  matchTargetLufs: propMatchTargetLufs,
  onMatchLufs,
}) => {
  const abCompareOriginal = useDawStore((s) => s.abCompareOriginal);
  const pushHistory = useDawStore((s) => s.pushHistory);
  const masterTrack = useDawStore((s) => s.tracks.find((t) => t.id === 'master'));
  const selection = useDawStore((s) => s.selection);
  const duration = useDawStore((s) => s.duration);
  const sectionEdits = useDawStore((s) => s.sectionEdits);
  const resetTrackSculpt = useDawStore((s) => s.resetTrackSculpt);
  const resetSectionEdit = useDawStore((s) => s.resetSectionEdit);

  const {
    eqBands,
    chainBypassed,
    ceilDb,
    driveDb,
    widthPct: masterWidthPct,
    busCompActive,
    toggleBusComp,
    ditherBits,
    setDitherBits,
    clipEnable,
    toggleClipEnable,
    clipKnee,
    setClipKnee,
    liftDb,
    setLiftDb,
    deltaListen,
    toggleDeltaListen,
    matchTargetLufs,
    selectTarget,
    triggerMatch,
    matching,
    updateEqBand,
    flattenEqBands,
    resetMasterChain,
    setCeilDb,
    setDriveDb,
    setWidthPct,
  } = useMasterBusChain();

  const [selectedBandId, setSelectedBandId] = useState<string | null>(null);
  const [eqBank, setEqBank] = useState<0 | 1>(0);
  const [rightSubView, setRightSubView] = useState<'chain' | 'sculpt'>('chain');
  const [mobileTab, setMobileTab] = useState<'eq' | 'bus' | 'scope' | '3d'>('eq');

  const momRef = useRef<HTMLSpanElement | null>(null);
  const shortRef = useRef<HTMLSpanElement | null>(null);
  const intRef = useRef<HTMLSpanElement | null>(null);
  const tpRef = useRef<HTMLSpanElement | null>(null);
  const grBadgeRef = useRef<HTMLSpanElement | null>(null);
  const busCompActiveRef = useRef<boolean>(busCompActive);
  busCompActiveRef.current = busCompActive;

  useEffect(() => {
    const updateDom = () => {
      const f = dspHost.getTelemetry();
      if (momRef.current) momRef.current.textContent = formatLufs(f.lufsMomentary);
      if (shortRef.current) shortRef.current.textContent = formatLufs(f.lufsShortTerm);
      if (intRef.current) intRef.current.textContent = formatLufs(f.lufsIntegrated);
      if (tpRef.current) tpRef.current.textContent = formatPeakDb(f.truePeakMax);
      if (grBadgeRef.current) {
        const gr = Number.isFinite(f.gainReductionDb) ? f.gainReductionDb : 0;
        grBadgeRef.current.textContent = busCompActiveRef.current ? `${gr.toFixed(1)}dB` : 'OFF';
      }
    };
    updateDom();
    return dspHost.subscribeTelemetry(updateDom);
  }, []);

  useEffect(() => {
    if (grBadgeRef.current) {
      const f = dspHost.getTelemetry();
      const gr = Number.isFinite(f.gainReductionDb) ? f.gainReductionDb : 0;
      grBadgeRef.current.textContent = busCompActive ? `${gr.toFixed(1)}dB` : 'OFF';
    }
  }, [busCompActive]);

  const activeSectionWin = getActiveSectionSelection(selection, duration);
  const activeSectionSculpt = activeSectionWin
    ? findSectionEditForRegion(sectionEdits, activeSectionWin)?.sculpt
    : undefined;
  const sculpt = activeSectionWin
    ? (activeSectionSculpt ?? DEFAULT_WAVE_SCULPT)
    : (masterTrack?.sculpt ?? DEFAULT_WAVE_SCULPT);
  const activeSculptPreset = matchSculptPreset(sculpt);
  const visibleBands = eqBank === 0 ? eqBands.slice(0, 4) : eqBands.slice(4, 8);

  const handleFlatBands = () => {
    pushHistory();
    flattenEqBands();
  };

  const handleResetAllMaster = () => {
    pushHistory();
    resetMasterChain();
  };

  const ceilPct = Math.max(0, Math.min(100, ((ceilDb + 6) / 6) * 100));
  const drivePct = Math.max(0, Math.min(100, ((driveDb + 6) / 18) * 100));
  const widthPct = Math.max(0, Math.min(100, (masterWidthPct / 200) * 100));
  const liftPct = Math.max(0, Math.min(100, (liftDb / 12) * 100));

  if (mobile) {
    const mobileTarget = propMatchTargetLufs ?? matchTargetLufs;
    return (
      <div className="wb-mobile-master">
        <div className="wb-mobile-master-bar">
          <div className="wb-pill-strip">
            <button
              type="button"
              className={`wb-preset-pill ${mobileTab === 'eq' ? 'active' : ''}`}
              onClick={() => setMobileTab('eq')}
            >
              EQ 8
            </button>
            <button
              type="button"
              className={`wb-preset-pill ${mobileTab === 'bus' ? 'active' : ''}`}
              onClick={() => setMobileTab('bus')}
            >
              BUS
            </button>
            <button
              type="button"
              className={`wb-preset-pill ${mobileTab === 'scope' ? 'active' : ''}`}
              onClick={() => setMobileTab('scope')}
            >
              SCOPE
            </button>
            <button
              type="button"
              className={`wb-preset-pill ${mobileTab === '3d' ? 'active' : ''}`}
              onClick={() => setMobileTab('3d')}
            >
              3D
            </button>
          </div>

          <div className="wb-pill-strip wb-mobile-mst-right">
            <span ref={lufsRef} className="wb-m-lufs">
              -∞ LUFS
            </span>
            {mobileTab === 'eq' ? (
              <button
                type="button"
                className="wb-preset-pill wb-eq-bank-btn"
                aria-label="Toggle master EQ bands 1-4 or 5-8"
                onClick={() => setEqBank((b) => (b === 0 ? 1 : 0))}
              >
                {eqBank === 0 ? '1–4' : '5–8'}
              </button>
            ) : (
              <Tooltip
                title={`Match ${mobileTarget} LUFS`}
                description={`Auto-level master drive to hit ${mobileTarget} LUFS`}
              >
                <button
                  type="button"
                  className="wb-btn-xs is-cyan"
                  disabled={matching}
                  aria-label={`Match ${mobileTarget} LUFS`}
                  onClick={() => void (onMatchLufs ? onMatchLufs() : triggerMatch())}
                >
                  <Zap size={11} />
                  <span>{mobileTarget}</span>
                </button>
              </Tooltip>
            )}
            {onOpenFullMaster && (
              <Tooltip title="Full Master Console" description="Open expanded 8-band Master EQ and metering">
                <button
                  type="button"
                  className="wb-btn-xs wb-icon-only-btn"
                  aria-label="Open full Master console"
                  onClick={onOpenFullMaster}
                >
                  <Maximize2 size={12} />
                </button>
              </Tooltip>
            )}
          </div>
        </div>

        {mobileTab === '3d' && (
          <div className="wb-mobile-spatial-pane">
            <SpatialStage compact onSelectTrack={onSelectTrack} />
          </div>
        )}

        {mobileTab === 'eq' && (
          <>
            <div className="wb-mobile-spec-row">
              <div className="wb-spec-box">
                <SpectrumEqCanvas
                  bands={eqBands}
                  bypassed={chainBypassed || abCompareOriginal}
                  compact
                  activeBandId={selectedBandId}
                  onSelectBand={setSelectedBandId}
                  onDragStart={pushHistory}
                  onChangeBand={updateEqBand}
                />
              </div>
              <div className="wb-mobile-lrgr">
                <StereoMeterCanvas segments={16} showPeaks />
              </div>
            </div>

            <div className="wb-mobile-eq4-row">
              {visibleBands.map((band, idx) => {
                const color = BAND_CSS_VARS[(eqBank * 4 + idx) % BAND_CSS_VARS.length];
                const pct = Math.max(0, Math.min(100, ((band.gainDb + 12) / 24) * 100));
                return (
                  <div
                    key={band.id}
                    className="wb-mobile-eq-card"
                    style={{ '--band-color': color } as React.CSSProperties}
                  >
                    <div className="wb-mobile-eq-head">
                      <span className="wb-mobile-eq-lbl">{band.label}</span>
                      <span className="wb-mobile-eq-val">
                        {band.gainDb > 0 ? `+${band.gainDb.toFixed(1)}` : band.gainDb.toFixed(1)}
                      </span>
                    </div>
                    <div className="wb-color-slider is-slim">
                      <div className="wb-color-slider-fill" style={{ width: `${pct}%` }} />
                      <input
                        type="range"
                        aria-label={`${band.label} gain`}
                        min={-12}
                        max={12}
                        step={0.5}
                        value={band.gainDb}
                        onChange={(e) => updateEqBand(band.id, { gainDb: parseFloat(e.target.value) })}
                        onDoubleClick={() => updateEqBand(band.id, { gainDb: 0 })}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </>
        )}

        {mobileTab === 'bus' && (
          <div className="wb-mobile-bus-pane">
            <div className="wb-mst-chain-row">
              <button
                type="button"
                className={`wb-mst-stage-card ${busCompActive ? 'is-active' : ''}`}
                onClick={toggleBusComp}
              >
                <span>1 · COMP</span>
                <strong>{busCompActive ? 'SERIAL' : 'OFF'}</strong>
              </button>
              <button
                type="button"
                className={`wb-mst-stage-card ${deltaListen ? 'is-active' : ''}`}
                onClick={toggleDeltaListen}
              >
                <span>2 · CLIP Δ</span>
                <strong>{deltaListen ? 'Δ ON' : `+${liftDb.toFixed(1)}dB`}</strong>
              </button>
              <button
                type="button"
                className="wb-mst-stage-card is-active"
                onClick={() => void triggerMatch()}
              >
                <span>3 · MATCH</span>
                <strong>{matchTargetLufs} LUFS</strong>
              </button>
            </div>

            <div className="wb-bus-sliders wb-mobile-bus-grid">
              <div className="wb-mobile-eq-card" style={{ '--band-color': 'var(--amber)' } as React.CSSProperties}>
                <div className="wb-mobile-eq-head">
                  <span className="wb-mobile-eq-lbl">CEIL</span>
                  <span className="wb-mobile-eq-val">{ceilDb.toFixed(1)}dB</span>
                </div>
                <div className="wb-color-slider">
                  <div className="wb-color-slider-fill" style={{ width: `${ceilPct}%` }} />
                  <input
                    type="range"
                    aria-label="Limiter Ceiling"
                    min={-6}
                    max={0}
                    step={0.1}
                    value={ceilDb}
                    onChange={(e) => setCeilDb(parseFloat(e.target.value))}
                  />
                </div>
              </div>
              <div className="wb-mobile-eq-card" style={{ '--band-color': 'var(--secondary)' } as React.CSSProperties}>
                <div className="wb-mobile-eq-head">
                  <span className="wb-mobile-eq-lbl">DRIVE</span>
                  <span className="wb-mobile-eq-val">{formatSignedDb(driveDb)}</span>
                </div>
                <div className="wb-color-slider">
                  <div className="wb-color-slider-fill" style={{ width: `${drivePct}%` }} />
                  <input
                    type="range"
                    aria-label="Master Drive"
                    min={-6}
                    max={12}
                    step={0.2}
                    value={driveDb}
                    onChange={(e) => setDriveDb(parseFloat(e.target.value))}
                  />
                </div>
              </div>
              <div className="wb-mobile-eq-card" style={{ '--band-color': 'var(--accent)' } as React.CSSProperties}>
                <div className="wb-mobile-eq-head">
                  <span className="wb-mobile-eq-lbl">LIFT</span>
                  <span className="wb-mobile-eq-val">+{liftDb.toFixed(1)}dB</span>
                </div>
                <div className="wb-color-slider">
                  <div className="wb-color-slider-fill" style={{ width: `${liftPct}%` }} />
                  <input
                    type="range"
                    aria-label="Upward Lift"
                    min={0}
                    max={12}
                    step={0.2}
                    value={liftDb}
                    onChange={(e) => setLiftDb(parseFloat(e.target.value))}
                  />
                </div>
              </div>
            </div>

            <div className="wb-mobile-bus-extra">
              <div className="wb-mobile-eq-card" style={{ '--band-color': 'var(--accent)' } as React.CSSProperties}>
                <div className="wb-mobile-eq-head">
                  <span className="wb-mobile-eq-lbl">WIDTH</span>
                  <span className="wb-mobile-eq-val">{Math.round(masterWidthPct)}%</span>
                </div>
                <div className="wb-color-slider">
                  <div className="wb-color-slider-fill" style={{ width: `${widthPct}%` }} />
                  <input
                    type="range"
                    aria-label="Stereo Width"
                    min={0}
                    max={200}
                    step={2}
                    value={masterWidthPct}
                    onChange={(e) => setWidthPct(parseFloat(e.target.value))}
                    onDoubleClick={() => setWidthPct(100)}
                  />
                </div>
              </div>
              <div className="wb-mobile-eq-card wb-mobile-dither-card">
                <div className="wb-mobile-eq-head">
                  <span className="wb-mobile-eq-lbl">DITHER</span>
                  <span className="wb-mobile-eq-val">{ditherBits === 0 ? 'OFF' : `${ditherBits}B`}</span>
                </div>
                <div className="wb-mobile-dither-pills" role="group" aria-label="Output dither">
                  {DITHER_OPTIONS.map((opt) => (
                    <button
                      key={opt.bits}
                      type="button"
                      className={`wb-preset-pill ${ditherBits === opt.bits ? 'active' : ''}`}
                      aria-pressed={ditherBits === opt.bits}
                      onClick={() => setDitherBits(opt.bits)}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </div>
        )}

        {mobileTab === 'scope' && (
          <div className="wb-mobile-spec-row">
            <div className="wb-spec-box">
              <GoniometerCanvas compact />
            </div>
            <div className="wb-mobile-lrgr">
              <StereoMeterCanvas segments={16} showPeaks />
            </div>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="wb-master-layout">
      {/* TOP ROW: 8-BAND SPECTRUM + EQ | LIVE GONIOMETER XY | L/R/GR + PEAK HOLD | LOUDNESS & BUS */}
      <div className="wb-master-top wb-master-top-gonio">
        <div className="wb-spec-col">
          <div className="wb-spec-box">
            <SpectrumEqCanvas
              bands={eqBands}
              bypassed={chainBypassed || abCompareOriginal}
              activeBandId={selectedBandId}
              onSelectBand={setSelectedBandId}
              onDragStart={pushHistory}
              onChangeBand={updateEqBand}
            />
          </div>
          <PhaseStripBar />
        </div>

        <Tooltip
          title="Stereo Goniometer"
          description="Live M/S XY stereo image, phase correlation bar, and EBU Loudness Range (LRA)"
          className="wb-gonio-box"
        >
          <GoniometerCanvas />
        </Tooltip>

        <div className="wb-lrgr-box">
          <StereoMeterCanvas segments={26} showPeaks />
        </div>

        <div className="wb-lufs-box">
          <div className="wb-lufs-top-bar">
            <div className="wb-target-row-compact" role="group" aria-label="Target loudness">
              {LOUDNESS_TARGETS.map((t) => (
                <Tooltip key={t.id} title={t.title} description={t.desc}>
                  <button
                    type="button"
                    className={`wb-target-pill ${matchTargetLufs === t.lufs ? 'active' : ''}`}
                    aria-pressed={matchTargetLufs === t.lufs}
                    onClick={() => selectTarget(t.lufs, t.ceilDb)}
                  >
                    {t.lufs}
                  </button>
                </Tooltip>
              ))}
            </div>
            <Tooltip
              title="Auto-Level Match"
              description={`Measure mix loudness and set master drive for ${matchTargetLufs} LUFS`}
              className="wb-tip"
            >
              <button
                type="button"
                className="wb-btn-green wb-match-btn"
                disabled={matching}
                onClick={() => void triggerMatch()}
              >
                <Zap size={10} />
                <span>{matching ? '...' : 'MATCH'}</span>
              </button>
            </Tooltip>
            {onOpenFullMaster && (
              <Tooltip
                title="Full Master Sheet"
                description="Open 8-band M/S dynamic EQ, serial bus comp, mastering clipper, and dither"
              >
                <button
                  type="button"
                  className="wb-btn-xs is-cyan"
                  onClick={onOpenFullMaster}
                >
                  8-EQ ↗
                </button>
              </Tooltip>
            )}
            <Tooltip
              title="Reset Master Bus"
              description="Restore flat 8-band EQ, drive, ceiling, clipper, and stereo width"
            >
              <button
                type="button"
                className="wb-btn-xs wb-icon-btn"
                aria-label="Reset master controls"
                onClick={handleResetAllMaster}
              >
                <RotateCcw size={10} />
              </button>
            </Tooltip>
          </div>

          <div className="wb-lufs-grid wb-lufs-grid-inline">
            <div className="wb-lufs-cell">
              <span className="wb-lufs-k">MOM</span>
              <span ref={momRef} className="wb-lufs-v">-∞</span>
            </div>
            <div className="wb-lufs-cell">
              <span className="wb-lufs-k">SHORT</span>
              <span ref={shortRef} className="wb-lufs-v">-∞</span>
            </div>
            <div className="wb-lufs-cell">
              <span className="wb-lufs-k">INT</span>
              <span ref={intRef} className="wb-lufs-v is-green">-∞</span>
            </div>
            <div className="wb-lufs-cell">
              <span className="wb-lufs-k">4× PK</span>
              <span ref={tpRef} className="wb-lufs-v is-amber">-∞</span>
            </div>
          </div>

          <div className="wb-bus-sliders-grid">
            <Tooltip
              title="Limiter Ceiling"
              description="Maximum true-peak output level · Double-click for -1.0 dB"
            >
              <div className="wb-bus-cell" style={{ '--band-color': 'var(--amber)' } as React.CSSProperties}>
                <div className="wb-bus-cell-head">
                  <span className="wb-bus-cell-lbl">CEIL</span>
                  <span className="wb-bus-cell-val">{ceilDb.toFixed(1)}dB</span>
                </div>
                <div className="wb-color-slider is-slim">
                  <div className="wb-color-slider-fill" style={{ width: `${ceilPct}%` }} />
                  <input
                    type="range"
                    aria-label="Limiter Ceiling"
                    min={-6}
                    max={0}
                    step={0.1}
                    value={ceilDb}
                    onChange={(e) => setCeilDb(parseFloat(e.target.value))}
                    onDoubleClick={() => setCeilDb(-1.0)}
                  />
                </div>
              </div>
            </Tooltip>

            <Tooltip
              title="Master Drive"
              description="Input gain into the mastering limiter · Double-click for 0.0 dB"
            >
              <div className="wb-bus-cell" style={{ '--band-color': 'var(--secondary)' } as React.CSSProperties}>
                <div className="wb-bus-cell-head">
                  <span className="wb-bus-cell-lbl">DRIVE</span>
                  <span className="wb-bus-cell-val">
                    {driveDb > 0 ? `+${driveDb.toFixed(1)}` : driveDb.toFixed(1)}dB
                  </span>
                </div>
                <div className="wb-color-slider is-slim">
                  <div className="wb-color-slider-fill" style={{ width: `${drivePct}%` }} />
                  <input
                    type="range"
                    aria-label="Master Drive"
                    min={-6}
                    max={12}
                    step={0.2}
                    value={driveDb}
                    onChange={(e) => setDriveDb(parseFloat(e.target.value))}
                    onDoubleClick={() => setDriveDb(0)}
                  />
                </div>
              </div>
            </Tooltip>

            <Tooltip
              title="Stereo Width"
              description="0% mono, 100% original, up to 200% wide · Double-click for 100%"
            >
              <div className="wb-bus-cell" style={{ '--band-color': 'var(--accent)' } as React.CSSProperties}>
                <div className="wb-bus-cell-head">
                  <span className="wb-bus-cell-lbl">WIDTH</span>
                  <span className="wb-bus-cell-val">{Math.round(masterWidthPct)}%</span>
                </div>
                <div className="wb-color-slider is-slim">
                  <div className="wb-color-slider-fill" style={{ width: `${widthPct}%` }} />
                  <input
                    type="range"
                    aria-label="Stereo Width"
                    min={0}
                    max={200}
                    step={2}
                    value={masterWidthPct}
                    onChange={(e) => setWidthPct(parseFloat(e.target.value))}
                    onDoubleClick={() => setWidthPct(100)}
                  />
                </div>
              </div>
            </Tooltip>

            <div className="wb-bus-cell wb-bus-cell-dither">
              <div className="wb-bus-cell-head">
                <span className="wb-bus-cell-lbl">DITHER</span>
              </div>
              <div className="wb-dither-pills" role="group" aria-label="Output dither">
                {DITHER_OPTIONS.map((opt) => (
                  <Tooltip key={opt.bits} title={`Dither: ${opt.label}`} description={opt.desc}>
                    <button
                      type="button"
                      className={`wb-preset-pill ${ditherBits === opt.bits ? 'active' : ''}`}
                      aria-pressed={ditherBits === opt.bits}
                      onClick={() => setDitherBits(opt.bits)}
                    >
                      {opt.label}
                    </button>
                  </Tooltip>
                ))}
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* MIDDLE ROW: SINGLE-SOURCE 8-BAND MASTER EQ + MASTER CHAIN (COMP -> CLIPPER Δ -> LIMITER) / SCULPT */}
      <div className="wb-master-mid">
        <div className="wb-micro-box">
          <div className="wb-micro-title">
            <span>8-BAND MASTER EQ</span>
            <div className="wb-micro-actions">
              <button
                type="button"
                className={`wb-preset-pill ${eqBank === 0 ? 'active' : ''}`}
                onClick={() => setEqBank(0)}
              >
                B1–4
              </button>
              <button
                type="button"
                className={`wb-preset-pill ${eqBank === 1 ? 'active' : ''}`}
                onClick={() => setEqBank(1)}
              >
                B5–8
              </button>
              <Tooltip
                title="Flatten 8-Band EQ"
                description="Reset all 8 master EQ bands back to 0.0 dB"
              >
                <button type="button" className="wb-preset-pill" onClick={handleFlatBands}>
                  FLAT
                </button>
              </Tooltip>
            </div>
          </div>

          <div className="wb-eq4-grid">
            {visibleBands.map((band, idx) => {
              const color = BAND_CSS_VARS[(eqBank * 4 + idx) % BAND_CSS_VARS.length];
              const pct = Math.max(0, Math.min(100, ((band.gainDb + 12) / 24) * 100));
              return (
                <Tooltip
                  key={band.id}
                  title={`${band.label} (${formatHz(band.freq)})`}
                  description="Adjust master EQ band gain · Double-click for 0.0 dB"
                >
                  <div
                    className="wb-eq4-item"
                    style={{ '--band-color': color } as React.CSSProperties}
                  >
                    <div className="wb-eq4-head">
                      <span className="wb-eq4-name">
                        {band.label} {formatHz(band.freq)}
                      </span>
                      <span className="wb-eq4-db">{formatSignedDb(band.gainDb)}</span>
                    </div>
                    <div className="wb-color-slider">
                      <div className="wb-color-slider-fill" style={{ width: `${pct}%` }} />
                      <input
                        type="range"
                        aria-label={`${band.label} EQ gain`}
                        min={-12}
                        max={12}
                        step={0.2}
                        value={band.gainDb}
                        onFocus={() => setSelectedBandId(band.id)}
                        onChange={(e) => updateEqBand(band.id, { gainDb: parseFloat(e.target.value) })}
                        onDoubleClick={() => updateEqBand(band.id, { gainDb: 0 })}
                      />
                    </div>
                  </div>
                </Tooltip>
              );
            })}
          </div>
        </div>

        <div className="wb-micro-box">
          <div className="wb-micro-title">
            <span>{rightSubView === 'chain' ? 'MASTER CHAIN · COMP → CLIP → LIM' : 'WAVE SCULPT'}</span>
            <div className="wb-micro-actions">
              <button
                type="button"
                className={`wb-preset-pill ${rightSubView === 'chain' ? 'active' : ''}`}
                onClick={() => setRightSubView('chain')}
              >
                CHAIN
              </button>
              <button
                type="button"
                className={`wb-preset-pill ${rightSubView === 'sculpt' ? 'active' : ''}`}
                onClick={() => setRightSubView('sculpt')}
              >
                SCULPT
              </button>
            </div>
          </div>

          {rightSubView === 'sculpt' && (
            <div className="wb-pill-strip" role="group" aria-label="Wave Sculpt presets">
              {SCULPT_PRESETS.map((preset) => (
                <Tooltip key={preset.id} title={`Wave Sculpt: ${preset.label}`} description={preset.desc}>
                  <button
                    type="button"
                    className={`wb-preset-pill ${activeSculptPreset === preset.id ? 'active' : ''}`}
                    onClick={() => {
                      if (preset.id === 'flat') {
                        if (activeSectionWin) {
                          resetSectionEdit(activeSectionWin);
                        } else {
                          resetTrackSculpt('master');
                        }
                      } else {
                        applyScopedSculpt('master', {
                          ...createDefaultWaveSculpt(),
                          crest: preset.crest,
                          texture: preset.texture,
                          drive: preset.drive,
                          fadeIn: preset.fadeIn,
                          fadeOut: preset.fadeOut,
                        });
                      }
                    }}
                  >
                    {preset.label}
                  </button>
                </Tooltip>
              ))}
            </div>
          )}

          {rightSubView === 'chain' ? (
            <div className="wb-mst-stage-grid">
              <div className="wb-mst-chain-row">
                <Tooltip
                  title="Serial Bus Compressor"
                  description="Toggle Opto-to-FET serial bus glue compression on Master"
                >
                  <button
                    type="button"
                    className={`wb-mst-stage-card ${busCompActive ? 'is-active' : 'is-bypassed'}`}
                    aria-pressed={busCompActive}
                    onClick={toggleBusComp}
                  >
                    <span className="wb-mst-stage-k">1 COMP</span>
                    <strong ref={grBadgeRef} className="wb-mst-stage-v">
                      {busCompActive ? '0.0dB' : 'OFF'}
                    </strong>
                  </button>
                </Tooltip>

                <Tooltip
                  title="Clipper Δ Audition"
                  description="Listen exclusively to clipped peaks and upward lift delta"
                >
                  <button
                    type="button"
                    className={`wb-mst-stage-card ${deltaListen || clipEnable || liftDb > 0.05 || clipKnee > 0.01 ? 'is-active' : 'is-bypassed'}`}
                    aria-pressed={deltaListen}
                    onClick={toggleDeltaListen}
                  >
                    <span className="wb-mst-stage-k">2 CLIP Δ</span>
                    <strong className="wb-mst-stage-v">
                      {deltaListen ? 'Δ ON' : clipEnable ? '4× ON' : `+${liftDb.toFixed(1)}dB`}
                    </strong>
                  </button>
                </Tooltip>

                <div className="wb-mst-stage-card is-active">
                  <span className="wb-mst-stage-k">3 LIM</span>
                  <strong className="wb-mst-stage-v">{ceilDb.toFixed(1)}dB</strong>
                </div>
              </div>

              <div className="wb-eq4-grid">
                <Tooltip
                  title="Upward Lift"
                  description="Bring up quiet mix detail without touching peak ceiling · Double-click to reset"
                >
                  <div className="wb-eq4-item" style={{ '--band-color': 'var(--accent)' } as React.CSSProperties}>
                    <div className="wb-eq4-head">
                      <span className="wb-eq4-name">UPWARD LIFT</span>
                      <span className="wb-eq4-db">+{liftDb.toFixed(1)} dB</span>
                    </div>
                    <div className="wb-color-slider">
                      <div className="wb-color-slider-fill" style={{ width: `${liftPct}%` }} />
                      <input
                        type="range"
                        aria-label="Master Upward Lift"
                        min={0}
                        max={12}
                        step={0.2}
                        value={liftDb}
                        onChange={(e) => setLiftDb(parseFloat(e.target.value))}
                        onDoubleClick={() => setLiftDb(0)}
                      />
                    </div>
                  </div>
                </Tooltip>

                <Tooltip
                  title="Mastering Clip Softness"
                  description="4× oversampled clipper knee before the true-peak limiter · Double-click to reset"
                >
                  <div className="wb-eq4-item" style={{ '--band-color': 'var(--amber)' } as React.CSSProperties}>
                    <div className="wb-eq4-head">
                      <span className="wb-eq4-name">CLIP KNEE</span>
                      <div className="wb-pill-strip">
                        <button
                          type="button"
                          className={`wb-preset-pill ${clipEnable ? 'active' : ''}`}
                          aria-pressed={clipEnable}
                          onClick={toggleClipEnable}
                        >
                          4×
                        </button>
                        <span className="wb-eq4-db">
                          {clipKnee <= 0.01 ? (clipEnable ? 'HARD' : 'OFF') : `${Math.round(clipKnee * 100)}%`}
                        </span>
                      </div>
                    </div>
                    <div className="wb-color-slider">
                      <div className="wb-color-slider-fill" style={{ width: `${clipKnee * 100}%` }} />
                      <input
                        type="range"
                        aria-label="Mastering Clip Knee"
                        min={0}
                        max={1}
                        step={0.02}
                        value={clipKnee}
                        onChange={(e) => setClipKnee(parseFloat(e.target.value))}
                        onDoubleClick={() => setClipKnee(0)}
                      />
                    </div>
                  </div>
                </Tooltip>
              </div>
            </div>
          ) : (
            <div className="wb-sculpt-body">
              <div className="wb-sculpt-scope">
                <SculptScope sculpt={sculpt} />
              </div>
              <div className="wb-sculpt-sliders">
                <Tooltip title="Transient Crest" description="Shape punch and transient snap · Double-click to reset">
                  <div className="wb-eq4-item" style={{ '--band-color': 'var(--primary)' } as React.CSSProperties}>
                    <div className="wb-eq4-head">
                      <span className="wb-sculpt-k">CREST</span>
                      <span className="wb-eq4-db">{formatSignedPct(sculpt.crest)}</span>
                    </div>
                    <div className="wb-color-slider is-sq">
                      <div
                        className="wb-color-slider-fill"
                        style={{ width: `${((sculpt.crest + 1) / 2) * 100}%` }}
                      />
                      <input
                        type="range"
                        aria-label="Wave Sculpt Crest"
                        min={-1}
                        max={1}
                        step={0.02}
                        value={sculpt.crest}
                        onChange={(e) => applyScopedSculpt('master', { crest: parseFloat(e.target.value) })}
                        onDoubleClick={() => applyScopedSculpt('master', { crest: 0 })}
                      />
                    </div>
                  </div>
                </Tooltip>

                <Tooltip title="Harmonic Texture" description="Tilt upper-mid air and tonal density · Double-click to reset">
                  <div className="wb-eq4-item" style={{ '--band-color': 'var(--primary)' } as React.CSSProperties}>
                    <div className="wb-eq4-head">
                      <span className="wb-sculpt-k">TEXTURE</span>
                      <span className="wb-eq4-db">{formatSignedPct(sculpt.texture)}</span>
                    </div>
                    <div className="wb-color-slider is-sq">
                      <div
                        className="wb-color-slider-fill"
                        style={{ width: `${((sculpt.texture + 1) / 2) * 100}%` }}
                      />
                      <input
                        type="range"
                        aria-label="Wave Sculpt Texture"
                        min={-1}
                        max={1}
                        step={0.02}
                        value={sculpt.texture}
                        onChange={(e) => applyScopedSculpt('master', { texture: parseFloat(e.target.value) })}
                        onDoubleClick={() => applyScopedSculpt('master', { texture: 0 })}
                      />
                    </div>
                  </div>
                </Tooltip>

                <Tooltip title="Sculpt Drive" description="Add warm soft-clip harmonic saturation · Double-click to reset">
                  <div className="wb-eq4-item" style={{ '--band-color': 'var(--amber)' } as React.CSSProperties}>
                    <div className="wb-eq4-head">
                      <span className="wb-sculpt-k">DRIVE</span>
                      <span className="wb-eq4-db">{formatSignedPct(sculpt.drive)}</span>
                    </div>
                    <div className="wb-color-slider is-sq">
                      <div className="wb-color-slider-fill" style={{ width: `${sculpt.drive * 100}%` }} />
                      <input
                        type="range"
                        aria-label="Wave Sculpt Drive"
                        min={0}
                        max={1}
                        step={0.02}
                        value={sculpt.drive}
                        onChange={(e) => applyScopedSculpt('master', { drive: parseFloat(e.target.value) })}
                        onDoubleClick={() => applyScopedSculpt('master', { drive: 0 })}
                      />
                    </div>
                  </div>
                </Tooltip>

                <Tooltip title="Fade-In Envelope" description="Smooth intro fade-in ramp · Double-click to reset">
                  <div className="wb-eq4-item" style={{ '--band-color': 'var(--accent)' } as React.CSSProperties}>
                    <div className="wb-eq4-head">
                      <span className="wb-sculpt-k">FADE IN</span>
                      <span className="wb-eq4-db">{Math.round(sculpt.fadeIn * 100)}%</span>
                    </div>
                    <div className="wb-color-slider is-sq">
                      <div
                        className="wb-color-slider-fill"
                        style={{ width: `${(sculpt.fadeIn / 0.45) * 100}%` }}
                      />
                      <input
                        type="range"
                        aria-label="Wave Sculpt Fade In"
                        min={0}
                        max={0.45}
                        step={0.01}
                        value={sculpt.fadeIn}
                        onChange={(e) => applyScopedSculpt('master', { fadeIn: parseFloat(e.target.value) })}
                        onDoubleClick={() => applyScopedSculpt('master', { fadeIn: 0 })}
                      />
                    </div>
                  </div>
                </Tooltip>

                <Tooltip title="Fade-Out Envelope" description="Smooth outro fade-out ramp · Double-click to reset">
                  <div className="wb-eq4-item" style={{ '--band-color': 'var(--secondary)' } as React.CSSProperties}>
                    <div className="wb-eq4-head">
                      <span className="wb-sculpt-k">FADE OUT</span>
                      <span className="wb-eq4-db">{Math.round(sculpt.fadeOut * 100)}%</span>
                    </div>
                    <div className="wb-color-slider is-sq">
                      <div
                        className="wb-color-slider-fill"
                        style={{ width: `${(sculpt.fadeOut / 0.45) * 100}%` }}
                      />
                      <input
                        type="range"
                        aria-label="Wave Sculpt Fade Out"
                        min={0}
                        max={0.45}
                        step={0.01}
                        value={sculpt.fadeOut}
                        onChange={(e) => applyScopedSculpt('master', { fadeOut: parseFloat(e.target.value) })}
                        onDoubleClick={() => applyScopedSculpt('master', { fadeOut: 0 })}
                      />
                    </div>
                  </div>
                </Tooltip>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

interface CompactEqBandPillProps {
  band: EqBand;
  color: string;
  onUpdateBand: (bandId: string, patch: Partial<EqBand>) => void;
}

const CompactEqBandPill: React.FC<CompactEqBandPillProps> = ({ band, color, onUpdateBand }) => {
  const pillRef = useRef<HTMLButtonElement | null>(null);
  const updateRef = useRef(onUpdateBand);
  updateRef.current = onUpdateBand;

  useEffect(() => {
    return bindWheel(pillRef.current, (e) => {
      e.preventDefault();
      const st = useDawStore.getState();
      const rawEq = getMasterEqDevice(st.tracks);
      const eqDev = rawEq ? readScopedDevice('master', rawEq, st.automationLanes, st.selection, st.duration) : null;
      const liveBand = readBandsFromEqParams(eqDev?.params).find((b) => b.id === band.id);
      const curGain = liveBand ? liveBand.gainDb : band.gainDb;
      const delta = e.deltaY < 0 ? 0.5 : -0.5;
      const next = Math.max(-12, Math.min(12, Number((curGain + delta).toFixed(1))));
      updateRef.current(band.id, { gainDb: next });
    });
  }, [band.id, band.gainDb]);

  return (
    <Tooltip
      title={`${band.label} (${formatHz(band.freq)})`}
      description="Click +0.5 dB · Shift-click −0.5 dB · Scroll to adjust · Double-click flat"
    >
      <button
        ref={pillRef}
        type="button"
        className="wb-cm-eq-pill"
        onClick={(e) => {
          const delta = e.shiftKey ? -0.5 : 0.5;
          const next = Math.max(-12, Math.min(12, Number((band.gainDb + delta).toFixed(1))));
          onUpdateBand(band.id, { gainDb: next });
        }}
        onDoubleClick={() => onUpdateBand(band.id, { gainDb: 0 })}
      >
        <span className="wb-cm-eq-k" style={{ color }}>
          {band.label}
        </span>
        <span className="wb-cm-eq-v">
          {band.gainDb > 0 ? `+${band.gainDb.toFixed(1)}` : band.gainDb.toFixed(1)}
        </span>
      </button>
    </Tooltip>
  );
};

export const CompactMaster: React.FC = () => {
  const abCompareOriginal = useDawStore((s) => s.abCompareOriginal);
  const masterTrack = useDawStore((s) => s.tracks.find((t) => t.id === 'master'));
  const monoMaster = useDawStore((s) => s.monoMaster);
  const controlRoom = useDawStore((s) => s.controlRoom);
  const setMonoMaster = useDawStore((s) => s.setMonoMaster);
  const updateTrackMixer = useDawStore((s) => s.updateTrackMixer);
  const pushHistory = useDawStore((s) => s.pushHistory);
  const {
    eqBands,
    chainBypassed,
    updateEqBand,
    matchTargetLufs,
    selectTarget,
    triggerMatch,
    matching,
    ditherBits,
    setDitherBits,
  } = useMasterBusChain();
  const [compactBank, setCompactBank] = useState<0 | 1>(0);

  const intRef = useRef<HTMLElement | null>(null);
  const lraRef = useRef<HTMLElement | null>(null);
  const tpRef = useRef<HTMLElement | null>(null);
  const peakHoldRef = useRef<number>(-96);

  useEffect(() => {
    const sync = () => {
      const f = dspHost.getTelemetry();
      if (intRef.current) intRef.current.textContent = formatLufs(f.lufsIntegrated);
      if (lraRef.current) lraRef.current.textContent = `${Math.max(0, f.lra || 0).toFixed(1)}`;
      const tp = Number.isFinite(f.truePeakMax) ? f.truePeakMax : -96;
      if (tp > peakHoldRef.current) peakHoldRef.current = tp;
      if (tpRef.current) tpRef.current.textContent = formatPeakDb(peakHoldRef.current);
    };
    sync();
    return dspHost.subscribeTelemetry(sync);
  }, []);

  const resetHold = () => {
    peakHoldRef.current = -96;
    if (tpRef.current) tpRef.current.textContent = '-∞';
  };

  const shownBands = compactBank === 0 ? eqBands.slice(0, 4) : eqBands.slice(4, 8);
  const isMuted = Boolean(masterTrack?.muted);
  const isMono = Boolean(monoMaster || controlRoom.checkMode === 'mono');

  return (
    <div className="wb-compact-master">
      <div className="wb-cm-head">
        <div className="wb-cm-targets">
          {LOUDNESS_TARGETS.map((t) => (
            <Tooltip key={t.id} title={t.title} description={t.desc}>
              <button
                type="button"
                className={`wb-btn-xs ${matchTargetLufs === t.lufs ? 'is-green' : ''}`}
                aria-pressed={matchTargetLufs === t.lufs}
                onClick={() => selectTarget(t.lufs, t.ceilDb)}
              >
                {t.short}
              </button>
            </Tooltip>
          ))}
        </div>
        <div className="wb-cm-head-actions">
          <Tooltip title={isMuted ? 'Unmute Master' : 'Mute Master'} description="Toggle Master audio output">
            <button
              type="button"
              className={`wb-btn-xs wb-mst-mute-btn ${isMuted ? 'is-danger' : ''}`}
              aria-pressed={isMuted}
              onClick={() => updateTrackMixer('master', { muted: !isMuted })}
            >
              M
            </button>
          </Tooltip>
          <Tooltip title={isMono ? 'Mono Active' : 'Mono Sum (Σ)'} description="Sum Master output to mono">
            <button
              type="button"
              className={`wb-btn-xs ${isMono ? 'is-cyan' : ''}`}
              aria-pressed={isMono}
              onClick={() => setMonoMaster(!isMono)}
            >
              Σ
            </button>
          </Tooltip>
          <Tooltip
            title={`Match ${matchTargetLufs} LUFS`}
            description="Auto-level master drive to hit target integrated loudness"
            className="wb-tip"
          >
            <button
              type="button"
              className="wb-btn-xs is-cyan"
              disabled={matching}
              onClick={() => void triggerMatch()}
            >
              <Zap size={10} />
              <span>MATCH</span>
            </button>
          </Tooltip>
        </div>
      </div>

      {/* Live Spectrum + Live XY Goniometer + L/R/GR Meter */}
      <div className="wb-cm-spec-gonio-row">
        <div className="wb-spec-box">
          <SpectrumEqCanvas
            bands={eqBands}
            bypassed={chainBypassed || abCompareOriginal}
            compact
            onDragStart={pushHistory}
            onChangeBand={updateEqBand}
          />
        </div>
        <Tooltip
          title="Live Goniometer"
          description="Stereo XY vectorscope, phase correlation, and loudness range"
          className="wb-cm-gonio-box"
        >
          <GoniometerCanvas compact />
        </Tooltip>
        <div className="wb-cm-meter-box">
          <StereoMeterCanvas segments={20} />
        </div>
      </div>

      <div className="wb-cm-eq-pills">
        <button
          type="button"
          className="wb-cm-eq-pill"
          title="Switch between EQ bands 1-4 and 5-8"
          onClick={() => setCompactBank((b) => (b === 0 ? 1 : 0))}
        >
          <span className="wb-cm-eq-k">{compactBank === 0 ? '1-4' : '5-8'}</span>
        </button>
        {shownBands.map((band, idx) => (
          <CompactEqBandPill
            key={band.id}
            band={band}
            color={BAND_CSS_VARS[(compactBank * 4 + idx) % BAND_CSS_VARS.length]}
            onUpdateBand={updateEqBand}
          />
        ))}
      </div>

      <div className="wb-cm-lufs-bar">
        <span>
          INT <strong ref={intRef} className="is-green">-∞</strong>
        </span>
        <span>
          LRA <strong ref={lraRef} className="is-cyan">0.0</strong>
        </span>
        <Tooltip title="Peak Hold (True Peak)" description="Click to reset held maximum peak">
          <button type="button" className="wb-cm-hold-btn" onClick={resetHold}>
            PK <strong ref={tpRef} className="is-amber">-∞</strong>
          </button>
        </Tooltip>
        <Tooltip title="Output Dither" description="Cycle output dither bit depth (Off, 16-bit, 24-bit)">
          <button
            type="button"
            className={`wb-cm-dither-btn ${ditherBits > 0 ? 'is-cyan' : ''}`}
            onClick={() => setDitherBits(ditherBits === 0 ? 16 : ditherBits === 16 ? 24 : 0)}
          >
            D:{ditherBits === 0 ? 'OFF' : `${ditherBits}B`}
          </button>
        </Tooltip>
      </div>
    </div>
  );
};

export const FullMasterSheet: React.FC<FullMasterSheetProps> = ({ isOpen, onClose }) => {
  const abCompareOriginal = useDawStore((s) => s.abCompareOriginal);
  const masterTrack = useDawStore((s) => s.tracks.find((t) => t.id === 'master'));
  const updateTrackMixer = useDawStore((s) => s.updateTrackMixer);
  const pushHistory = useDawStore((s) => s.pushHistory);

  const {
    eqBands: eq8Bands,
    chainBypassed,
    hpfHz,
    linearPhase,
    ceilDb,
    driveDb,
    widthPct: masterWidthPct,
    busCompActive,
    toggleBusComp,
    ditherBits,
    setDitherBits,
    ditherShape,
    setDitherShape,
    releaseMs,
    setReleaseMs,
    clipEnable,
    toggleClipEnable,
    clipKnee,
    setClipKnee,
    liftDb,
    setLiftDb,
    deltaListen,
    toggleDeltaListen,
    matchTargetLufs,
    selectTarget,
    triggerMatch,
    matching,
    updateEqBand,
    updateEqGlobal,
    resetMasterChain,
    setCeilDb,
    setDriveDb,
    setWidthPct,
  } = useMasterBusChain();

  const [selectedBandId, setSelectedBandId] = useState<string>(eq8Bands[4]?.id ?? eq8Bands[0].id);

  const activeBand = eq8Bands.find((b) => b.id === selectedBandId) ?? eq8Bands[0];
  const activeIdx = Math.max(0, eq8Bands.findIndex((b) => b.id === activeBand.id));
  const bandNum = activeIdx + 1;
  const bandMode = (activeBand.mode ?? 'stereo').toLowerCase();
  const dynThreshold = activeBand.dynThreshold ?? -18;
  const dynRange = activeBand.dynamic ?? 0;
  const isMuted = Boolean(masterTrack?.muted);

  const freqLogNorm = hzToLogNorm(activeBand.freq, 20, 18000);
  const hpfLogNorm = hpfHz > 20 ? hzToLogNorm(hpfHz, 20, 400) : 0;

  const handleResetEq8 = () => {
    pushHistory();
    resetMasterChain();
  };

  if (!isOpen) return null;

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="MASTER BUS · 8-BAND M/S EQ, CLIPPER & LIMITER"
      size="lg"
      headerMeta={
        <div className="wb-pill-strip">
          <Tooltip title={isMuted ? 'Unmute Master' : 'Mute Master'} description="Mute Master output while keeping meters live">
            <button
              type="button"
              className={`wb-btn-xs wb-mst-mute-btn ${isMuted ? 'is-danger' : ''}`}
              aria-pressed={isMuted}
              onClick={() => updateTrackMixer('master', { muted: !isMuted })}
            >
              {isMuted ? 'MUTE ON' : 'MUTE'}
            </button>
          </Tooltip>
          <Tooltip title="Serial Bus Comp" description="Toggle Opto-to-FET serial compression on Master">
            <button
              type="button"
              className={`wb-btn-xs ${busCompActive ? 'is-cyan' : ''}`}
              aria-pressed={busCompActive}
              onClick={toggleBusComp}
            >
              COMP {busCompActive ? 'ON' : 'OFF'}
            </button>
          </Tooltip>
          <Tooltip title="Linear-Phase Master EQ" description="Zero phase shift across all 8 mastering bands">
            <button
              type="button"
              className={`wb-btn-xs ${linearPhase ? 'is-green' : ''}`}
              aria-pressed={linearPhase}
              onClick={() => updateEqGlobal({ linearPhase: !linearPhase })}
            >
              {linearPhase ? '● LINEAR' : '○ MIN PHASE'}
            </button>
          </Tooltip>
          <Tooltip title="Reset Master Bus" description="Reset all 8 EQ bands, clipper, and limiter settings">
            <button type="button" className="wb-btn-xs" onClick={handleResetEq8}>
              RESET
            </button>
          </Tooltip>
        </div>
      }
    >
      <div className="daw-instrument-modal-body wb-full-master-body">
        {/* TOP: SINGLE-SOURCE 8-BAND M/S DYNAMIC EQ SPECTRUM + BAND INSPECTOR */}
        <div className="wb-fm-eq-split">
          <div className="wb-spec-col">
            <div className="wb-spec-box">
              <SpectrumEqCanvas
                bands={eq8Bands}
                bypassed={chainBypassed || abCompareOriginal}
                activeBandId={activeBand.id}
                onSelectBand={(id) => id && setSelectedBandId(id)}
                onDragStart={pushHistory}
                onChangeBand={updateEqBand}
              />
            </div>
            <PhaseStripBar />
          </div>

          <div className="wb-eq8-side wb-fm-eq-side">
            <div className="wb-eq8-band-tabs">
              {eq8Bands.map((b, idx) => (
                <Tooltip
                  key={b.id}
                  title={`B${idx + 1} ${b.label}`}
                  description={`${formatHz(b.freq)} · ${formatSignedDb(b.gainDb)} · ${(b.mode || 'ST').toUpperCase()}`}
                >
                  <button
                    type="button"
                    className={`wb-eq8-band-tab ${b.id === activeBand.id ? 'active' : ''} ${!b.enabled ? 'is-bypassed' : ''}`}
                    onClick={() => setSelectedBandId(b.id)}
                  >
                    {idx + 1}
                  </button>
                </Tooltip>
              ))}
            </div>

            <div className="wb-eq8-mode-row" role="group" aria-label={`Band ${bandNum} M/S routing and enable`}>
              <button
                type="button"
                className={`wb-preset-pill ${activeBand.enabled ? 'active' : ''}`}
                aria-pressed={activeBand.enabled}
                onClick={() => updateEqBand(activeBand.id, { enabled: !activeBand.enabled })}
              >
                {activeBand.enabled ? 'ON' : 'OFF'}
              </button>
              {FULL_EQ_MODES.map((m) => (
                <Tooltip key={m.id} title={`Band ${bandNum} ${m.label}`} description={m.desc}>
                  <button
                    type="button"
                    className={`wb-preset-pill ${bandMode === m.id ? 'active' : ''}`}
                    aria-pressed={bandMode === m.id}
                    onClick={() => updateEqBand(activeBand.id, { mode: m.id })}
                  >
                    {m.label}
                  </button>
                </Tooltip>
              ))}
              <select
                aria-label={`Band ${bandNum} filter type`}
                className="wb-route-select"
                value={activeBand.type}
                onChange={(e) => updateEqBand(activeBand.id, { type: e.target.value as EqBand['type'] })}
              >
                {FULL_EQ_TYPES.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="wb-eq8-ctrl-grid">
              <div className="wb-param-slider" style={{ '--band-color': 'var(--accent)' } as React.CSSProperties}>
                <div className="wb-param-slider-head">
                  <span className="wb-param-slider-lbl">B{bandNum} FREQ</span>
                  <span className="wb-param-slider-val">{formatHz(activeBand.freq)}</span>
                </div>
                <div className="wb-color-slider is-sq">
                  <div
                    className="wb-color-slider-fill"
                    style={{ width: `${Math.min(100, freqLogNorm * 100)}%` }}
                  />
                  <input
                    type="range"
                    aria-label={`Band ${bandNum} frequency`}
                    min={0}
                    max={1}
                    step={0.002}
                    value={freqLogNorm}
                    onChange={(e) =>
                      updateEqBand(activeBand.id, {
                        freq: logNormToHz(parseFloat(e.target.value), 20, 18000),
                        enabled: true,
                      })
                    }
                  />
                </div>
              </div>

              <div className="wb-param-slider" style={{ '--band-color': 'var(--primary)' } as React.CSSProperties}>
                <div className="wb-param-slider-head">
                  <span className="wb-param-slider-lbl">B{bandNum} GAIN</span>
                  <span className="wb-param-slider-val">{formatSignedDb(activeBand.gainDb)}</span>
                </div>
                <div className="wb-color-slider is-sq">
                  <div
                    className="wb-color-slider-fill"
                    style={{ width: `${((activeBand.gainDb + 12) / 24) * 100}%` }}
                  />
                  <input
                    type="range"
                    aria-label={`Band ${bandNum} gain`}
                    min={-12}
                    max={12}
                    step={0.1}
                    value={activeBand.gainDb}
                    onChange={(e) =>
                      updateEqBand(activeBand.id, { gainDb: parseFloat(e.target.value), enabled: true })
                    }
                    onDoubleClick={() => updateEqBand(activeBand.id, { gainDb: 0 })}
                  />
                </div>
              </div>

              <div className="wb-param-slider" style={{ '--band-color': 'var(--amber)' } as React.CSSProperties}>
                <div className="wb-param-slider-head">
                  <span className="wb-param-slider-lbl">B{bandNum} Q</span>
                  <span className="wb-param-slider-val">{activeBand.q.toFixed(1)}</span>
                </div>
                <div className="wb-color-slider is-sq">
                  <div
                    className="wb-color-slider-fill"
                    style={{ width: `${((activeBand.q - 0.3) / 11.7) * 100}%` }}
                  />
                  <input
                    type="range"
                    aria-label={`Band ${bandNum} Q`}
                    min={0.3}
                    max={12}
                    step={0.1}
                    value={activeBand.q}
                    onChange={(e) => updateEqBand(activeBand.id, { q: parseFloat(e.target.value) })}
                  />
                </div>
              </div>

              <div className="wb-param-slider" style={{ '--band-color': 'var(--secondary)' } as React.CSSProperties}>
                <div className="wb-param-slider-head">
                  <span className="wb-param-slider-lbl">HPF CUT</span>
                  <span className="wb-param-slider-val">{hpfHz <= 20 ? 'OFF' : `${Math.round(hpfHz)}Hz`}</span>
                </div>
                <div className="wb-color-slider is-sq">
                  <div
                    className="wb-color-slider-fill"
                    style={{ width: `${hpfLogNorm * 100}%` }}
                  />
                  <input
                    type="range"
                    aria-label="Master high-pass cutoff"
                    min={0}
                    max={1}
                    step={0.01}
                    value={hpfLogNorm}
                    onChange={(e) => {
                      const norm = parseFloat(e.target.value);
                      updateEqGlobal({ hpfHz: norm <= 0.01 ? 0 : logNormToHz(norm, 20, 400) });
                    }}
                    onDoubleClick={() => updateEqGlobal({ hpfHz: 0 })}
                  />
                </div>
              </div>

              <div className="wb-param-slider" style={{ '--band-color': 'var(--accent)' } as React.CSSProperties}>
                <div className="wb-param-slider-head">
                  <span className="wb-param-slider-lbl">DYN THR</span>
                  <span className="wb-param-slider-val">{dynThreshold.toFixed(0)}dB</span>
                </div>
                <div className="wb-color-slider is-sq">
                  <div
                    className="wb-color-slider-fill"
                    style={{ width: `${((dynThreshold + 60) / 60) * 100}%` }}
                  />
                  <input
                    type="range"
                    aria-label={`Band ${bandNum} dynamic threshold`}
                    min={-60}
                    max={0}
                    step={0.5}
                    value={dynThreshold}
                    onChange={(e) => updateEqBand(activeBand.id, { dynThreshold: parseFloat(e.target.value) })}
                  />
                </div>
              </div>

              <div className="wb-param-slider" style={{ '--band-color': 'var(--amber)' } as React.CSSProperties}>
                <div className="wb-param-slider-head">
                  <span className="wb-param-slider-lbl">DYN RNG</span>
                  <span className="wb-param-slider-val">{formatSignedDb(dynRange)}</span>
                </div>
                <div className="wb-color-slider is-sq">
                  <div
                    className="wb-color-slider-fill"
                    style={{ width: `${((dynRange + 18) / 36) * 100}%` }}
                  />
                  <input
                    type="range"
                    aria-label={`Band ${bandNum} dynamic range`}
                    min={-18}
                    max={18}
                    step={0.5}
                    value={dynRange}
                    onChange={(e) => updateEqBand(activeBand.id, { dynamic: parseFloat(e.target.value) })}
                    onDoubleClick={() => updateEqBand(activeBand.id, { dynamic: 0 })}
                  />
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* BOTTOM: TRUE-PEAK LIMITER, MASTERING CLIPPER & DITHER + LIVE METERS */}
        <div className="wb-fm-bottom-split">
          <div className="wb-micro-box wb-fm-limiter-box">
            <div className="wb-micro-title">
              <span>CLIPPER, TRUE-PEAK LIMITER &amp; DITHER</span>
              <div className="wb-micro-actions">
                <Tooltip title="4× Oversampled Clipper" description="Engage the 4× oversampled mastering clipper stage">
                  <button
                    type="button"
                    className={`wb-preset-pill ${clipEnable ? 'active' : ''}`}
                    aria-pressed={clipEnable}
                    onClick={toggleClipEnable}
                  >
                    4× CLIP
                  </button>
                </Tooltip>
                <Tooltip title="Clipper Delta Listen" description="Audition the difference signal clipped or lifted">
                  <button
                    type="button"
                    className={`wb-preset-pill ${deltaListen ? 'active' : ''}`}
                    aria-pressed={deltaListen}
                    onClick={toggleDeltaListen}
                  >
                    Δ LISTEN
                  </button>
                </Tooltip>
                {LOUDNESS_TARGETS.map((t) => (
                  <Tooltip key={t.id} title={t.title} description={t.desc}>
                    <button
                      type="button"
                      className={`wb-preset-pill ${matchTargetLufs === t.lufs ? 'active' : ''}`}
                      onClick={() => selectTarget(t.lufs, t.ceilDb)}
                    >
                      {t.short}
                    </button>
                  </Tooltip>
                ))}
                <Tooltip title="Auto-Level Match" description={`Set master drive for ${matchTargetLufs} LUFS`}>
                  <button
                    type="button"
                    className="wb-btn-xs is-green"
                    disabled={matching}
                    onClick={() => void triggerMatch()}
                  >
                    <Zap size={10} /> {matching ? '...' : 'MATCH'}
                  </button>
                </Tooltip>
              </div>
            </div>

            <div className="wb-fm-lim-grid">
              <div className="wb-param-slider" style={{ '--band-color': 'var(--amber)' } as React.CSSProperties}>
                <div className="wb-param-slider-head">
                  <span className="wb-param-slider-lbl">CEILING</span>
                  <span className="wb-param-slider-val">{ceilDb.toFixed(1)} dBTP</span>
                </div>
                <div className="wb-color-slider is-sq">
                  <div
                    className="wb-color-slider-fill"
                    style={{ width: `${((ceilDb + 6) / 6) * 100}%` }}
                  />
                  <input
                    type="range"
                    aria-label="True-peak ceiling"
                    min={-6}
                    max={0}
                    step={0.1}
                    value={ceilDb}
                    onChange={(e) => setCeilDb(parseFloat(e.target.value))}
                    onDoubleClick={() => setCeilDb(-1.0)}
                  />
                </div>
              </div>

              <div className="wb-param-slider" style={{ '--band-color': 'var(--secondary)' } as React.CSSProperties}>
                <div className="wb-param-slider-head">
                  <span className="wb-param-slider-lbl">DRIVE</span>
                  <span className="wb-param-slider-val">{formatSignedDb(driveDb)}</span>
                </div>
                <div className="wb-color-slider is-sq">
                  <div
                    className="wb-color-slider-fill"
                    style={{ width: `${((driveDb + 6) / 18) * 100}%` }}
                  />
                  <input
                    type="range"
                    aria-label="Limiter drive"
                    min={-6}
                    max={12}
                    step={0.2}
                    value={driveDb}
                    onChange={(e) => setDriveDb(parseFloat(e.target.value))}
                    onDoubleClick={() => setDriveDb(0)}
                  />
                </div>
              </div>

              <div className="wb-param-slider" style={{ '--band-color': 'var(--accent)' } as React.CSSProperties}>
                <div className="wb-param-slider-head">
                  <span className="wb-param-slider-lbl">UPWARD LIFT</span>
                  <span className="wb-param-slider-val">+{liftDb.toFixed(1)} dB</span>
                </div>
                <div className="wb-color-slider is-sq">
                  <div
                    className="wb-color-slider-fill"
                    style={{ width: `${(liftDb / 12) * 100}%` }}
                  />
                  <input
                    type="range"
                    aria-label="Upward lift"
                    min={0}
                    max={12}
                    step={0.2}
                    value={liftDb}
                    onChange={(e) => setLiftDb(parseFloat(e.target.value))}
                    onDoubleClick={() => setLiftDb(0)}
                  />
                </div>
              </div>

              <div className="wb-param-slider" style={{ '--band-color': 'var(--mint)' } as React.CSSProperties}>
                <div className="wb-param-slider-head">
                  <span className="wb-param-slider-lbl">CLIP SOFTNESS</span>
                  <span className="wb-param-slider-val">
                    {clipKnee <= 0.01 ? (clipEnable ? 'HARD' : 'OFF') : `${Math.round(clipKnee * 100)}%`}
                  </span>
                </div>
                <div className="wb-color-slider is-sq">
                  <div
                    className="wb-color-slider-fill"
                    style={{ width: `${clipKnee * 100}%` }}
                  />
                  <input
                    type="range"
                    aria-label="Clipper knee"
                    min={0}
                    max={1}
                    step={0.02}
                    value={clipKnee}
                    onChange={(e) => setClipKnee(parseFloat(e.target.value))}
                    onDoubleClick={() => setClipKnee(0)}
                  />
                </div>
              </div>

              <div className="wb-param-slider" style={{ '--band-color': 'var(--accent)' } as React.CSSProperties}>
                <div className="wb-param-slider-head">
                  <span className="wb-param-slider-lbl">RELEASE</span>
                  <span className="wb-param-slider-val">{Math.round(releaseMs)} ms</span>
                </div>
                <div className="wb-color-slider is-sq">
                  <div
                    className="wb-color-slider-fill"
                    style={{ width: `${((releaseMs - 10) / 490) * 100}%` }}
                  />
                  <input
                    type="range"
                    aria-label="Limiter release"
                    min={10}
                    max={500}
                    step={5}
                    value={releaseMs}
                    onChange={(e) => setReleaseMs(parseFloat(e.target.value))}
                    onDoubleClick={() => setReleaseMs(120)}
                  />
                </div>
              </div>

              <div className="wb-param-slider" style={{ '--band-color': 'var(--primary)' } as React.CSSProperties}>
                <div className="wb-param-slider-head">
                  <span className="wb-param-slider-lbl">WIDTH</span>
                  <span className="wb-param-slider-val">{Math.round(masterWidthPct)}%</span>
                </div>
                <div className="wb-color-slider is-sq">
                  <div
                    className="wb-color-slider-fill"
                    style={{ width: `${(masterWidthPct / 200) * 100}%` }}
                  />
                  <input
                    type="range"
                    aria-label="Master stereo width"
                    min={0}
                    max={200}
                    step={2}
                    value={masterWidthPct}
                    onChange={(e) => setWidthPct(parseFloat(e.target.value))}
                    onDoubleClick={() => setWidthPct(100)}
                  />
                </div>
              </div>
            </div>

            <div className="wb-dither-row">
              <span className="wb-bus-lbl">DITHER</span>
              <div className="wb-dither-pills" role="group" aria-label="Mastering output dither">
                {DITHER_OPTIONS.map((opt) => (
                  <Tooltip key={opt.bits} title={`Dither: ${opt.label}`} description={opt.desc}>
                    <button
                      type="button"
                      className={`wb-preset-pill ${ditherBits === opt.bits ? 'active' : ''}`}
                      aria-pressed={ditherBits === opt.bits}
                      onClick={() => setDitherBits(opt.bits)}
                    >
                      {opt.label === 'OFF' ? 'OFF' : `${opt.bits}-BIT`}
                    </button>
                  </Tooltip>
                ))}
              </div>
              <span className="wb-bus-lbl">SHAPE</span>
              <div className="wb-dither-pills" role="group" aria-label="Mastering dither shape">
                {(['none', 'tpdf', 'shaped'] as const).map((shape) => (
                  <Tooltip
                    key={shape}
                    title={`Dither Shape: ${shape.toUpperCase()}`}
                    description={
                      shape === 'none'
                        ? 'Disable dither noise shaping'
                        : shape === 'tpdf'
                          ? 'Flat triangular PDF dither'
                          : 'Psychoacoustic noise-shaped dither'
                    }
                  >
                    <button
                      type="button"
                      className={`wb-preset-pill ${ditherShape === shape ? 'active' : ''}`}
                      aria-pressed={ditherShape === shape}
                      onClick={() => setDitherShape(shape)}
                    >
                      {shape === 'none' ? 'OFF' : shape.toUpperCase()}
                    </button>
                  </Tooltip>
                ))}
              </div>
            </div>
          </div>

          <div className="wb-fm-meters-box">
            <div className="wb-gonio-box">
              <GoniometerCanvas />
            </div>
            <div className="wb-lrgr-box">
              <StereoMeterCanvas segments={24} showPeaks />
            </div>
          </div>
        </div>
      </div>
    </Modal>
  );
};
