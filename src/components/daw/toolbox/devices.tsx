import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Bookmark,
  ChevronLeft,
  ChevronRight,
  Cpu,
  Radio,
  RotateCcw,
  Sparkles,
  Upload,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { sanitizeUiError } from '@/lib/api/errors';
import { useDawStore } from '@/lib/daw/store';
import { dawEngine } from '@/lib/daw/engine';
import {
  dspHost,
  encodeIrFloat32Base64,
  getDeviceParamRange,
  normalizeDeviceParam,
} from '@/lib/daw/host';
import { midiHost } from '@/lib/daw/midi';
import { decodeAudioFile } from '@/lib/audio/peaks';
import {
  DEFAULT_BUS,
  DEFAULT_WAVE_SCULPT,
  ERB_CENTER_HZ,
  isIdentityWaveSculpt,
  type DAWTrack,
  type Device,
  type DeviceKind,
  type EqBand,
  type MaskingCollision,
  type MidiMapping,
  type WaveSculptState,
} from '@/lib/daw/types';
import {
  fetchPluginShelf,
  inspectLocalWclapFile,
  wclapHost,
  type OrbitTrajectoryKeyframe,
  type PluginManifest,
  type PluginParamSpec,
} from '@/lib/daw/wclap';
import { mountPluginWebview, type PluginWebviewBridge } from '@/lib/daw/plugins';
import { analyzeReferenceMetrics, LTAS_31_CENTERS_HZ } from '@/lib/daw/match';
import { formatTrackBadgeCode } from '@/lib/daw/palette';
import { useMobile } from '@/hooks/use-viewport';
import { colorAlpha, readPluginPalette } from '@/components/daw/theme';
import { Tooltip } from '@/components/ui/tooltip';
import { ensureMasterChainDevices, getMasterEqDevice } from './chain';
import { SculptScope, SpectrumEqCanvas } from './master';

export interface DeviceEditorProps {
  track: DAWTrack;
  device: Device;
  midiLearnMode?: boolean;
  onUpdateParams: (patch: Record<string, number | string | boolean>) => void;
  onUpdateDevice: (
    partial: Partial<Device> & {
      params?: Record<string, number | string | boolean>;
      stateBase64?: string;
    },
  ) => void;
  onOpenStage?: () => void;
}

const EQ8_DEFAULTS: ReadonlyArray<{ idx: number; id: string; label: string; freq: number; type: EqBand['type']; q: number }> = [
  { idx: 1, id: 'sub', label: 'SUB', freq: 60, type: 'lowshelf', q: 0.7 },
  { idx: 2, id: 'low', label: 'LOW', freq: 160, type: 'peaking', q: 1.0 },
  { idx: 3, id: 'lowmid', label: 'L-MID', freq: 350, type: 'peaking', q: 1.1 },
  { idx: 4, id: 'mid', label: 'MID', freq: 900, type: 'peaking', q: 1.0 },
  { idx: 5, id: 'pres', label: 'PRES', freq: 2200, type: 'peaking', q: 1.1 },
  { idx: 6, id: 'hi', label: 'HI', freq: 4800, type: 'peaking', q: 1.2 },
  { idx: 7, id: 'brill', label: 'BRILL', freq: 8500, type: 'peaking', q: 0.9 },
  { idx: 8, id: 'air', label: 'AIR', freq: 12000, type: 'highshelf', q: 0.7 },
];

function isAllDigits(raw: string): boolean {
  if (!raw) return false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    if (c < 48 || c > 57) return false;
  }
  return true;
}

function parseBandIndex(bandId: string, fallback: number): number {
  const match = EQ8_DEFAULTS.find((d) => d.id === bandId);
  if (match) return match.idx;
  let digits = '';
  for (let i = 0; i < bandId.length; i++) {
    const c = bandId.charCodeAt(i);
    if (c >= 48 && c <= 57) digits += bandId[i];
  }
  const n = Number(digits);
  return Number.isFinite(n) && n >= 1 && n <= 8 ? n : fallback;
}

function replaceCaseInsensitive(source: string, search: string, replacement: string): string {
  const lowerSrc = source.toLowerCase();
  const lowerSearch = search.toLowerCase();
  if (!lowerSearch) return source;
  let out = '';
  let cursor = 0;
  while (cursor < source.length) {
    const idx = lowerSrc.indexOf(lowerSearch, cursor);
    if (idx < 0) {
      out += source.slice(cursor);
      break;
    }
    out += source.slice(cursor, idx) + replacement;
    cursor = idx + search.length;
  }
  return out;
}

const EQ8_PRESETS: Record<string, { label: string; hpfHz: number; gains: number[] }> = {
  airyLead: { label: 'AIRY LEAD', hpfHz: 95, gains: [-2.0, -0.8, -2.4, -0.4, 0.8, 2.2, -0.6, 2.8] },
  warmBass: { label: 'WARM BASS', hpfHz: 30, gains: [2.6, 1.4, -1.8, -0.6, 1.2, 0.5, -1.2, -1.5] },
  punchDrums: { label: 'PUNCH DRM', hpfHz: 28, gains: [2.2, 0.6, -2.2, -0.8, 1.6, 2.0, 1.0, 1.4] },
  flat: { label: 'FLAT', hpfHz: 30, gains: [0, 0, 0, 0, 0, 0, 0, 0] },
};

const SCULPT_PRESETS = [
  { id: 'punch', label: 'PUNCH', crest: 0.35, texture: 0.1, drive: 0.15 },
  { id: 'crisp', label: 'CRISP', crest: 0.22, texture: 0.28, drive: 0.1 },
  { id: 'warm', label: 'WARM', crest: 0.18, texture: 0.12, drive: 0.08 },
  { id: 'grit', label: 'GRIT', crest: 0.3, texture: -0.15, drive: 0.45 },
  { id: 'flat', label: 'FLAT', crest: 0, texture: 0, drive: 0 },
] as const;

const ROOT_NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const;

const VOCAL_TUNE_SCALES = [
  { id: 'chromatic', label: 'Chromatic', mask: 0x0fff },
  { id: 'major', label: 'Major', mask: 0x0ab5 },
  { id: 'minor', label: 'Minor', mask: 0x05ad },
  { id: 'pentatonic', label: 'Pentatonic', mask: 0x04a9 },
] as const;

function numParam(params: Device['params'], key: string, fallback: number): number {
  const v = params[key];
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return fallback;
}

function strParam(params: Device['params'], key: string, fallback: string): string {
  const v = params[key];
  return typeof v === 'string' && v.trim() ? v : fallback;
}

function boolParam(params: Device['params'], key: string, fallback: boolean): boolean {
  const v = params[key];
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v >= 0.5;
  return fallback;
}

const EQ_BAND_MODES = [
  { id: 'stereo', label: 'ST', desc: 'Process stereo L/R equally' },
  { id: 'mid', label: 'MID', desc: 'Process center (Mid) signal only' },
  { id: 'side', label: 'SIDE', desc: 'Process stereo width (Side) signal only' },
  { id: 'left', label: 'L', desc: 'Process left channel only' },
  { id: 'right', label: 'R', desc: 'Process right channel only' },
] as const;

export const EQ_BAND_TYPES: ReadonlyArray<{ id: EqBand['type']; label: string }> = [
  { id: 'peaking', label: 'Bell' },
  { id: 'lowshelf', label: 'Low Shelf' },
  { id: 'highshelf', label: 'High Shelf' },
  { id: 'highpass', label: 'High-Pass' },
  { id: 'lowpass', label: 'Low-Pass' },
  { id: 'notch', label: 'Notch' },
  { id: 'bandpass', label: 'Band-Pass' },
  { id: 'tilt', label: 'Tilt' },
];

function hzToLogNorm(hz: number, minHz: number, maxHz: number): number {
  const lo = Math.max(1, minHz);
  const hi = Math.max(lo + 1, maxHz);
  const clamped = Math.max(lo, Math.min(hi, hz));
  return Math.log(clamped / lo) / Math.log(hi / lo);
}

function logNormToHz(norm: number, minHz: number, maxHz: number): number {
  const lo = Math.max(1, minHz);
  const hi = Math.max(lo + 1, maxHz);
  const t = Math.max(0, Math.min(1, norm));
  const raw = lo * Math.pow(hi / lo, t);
  if (raw >= 1000) return Math.round(raw / 10) * 10;
  if (raw >= 200) return Math.round(raw / 5) * 5;
  return Math.round(raw);
}

function formatFreqHz(hz: number): string {
  return hz >= 1000 ? `${(hz / 1000).toFixed(hz >= 10000 ? 1 : 2)}kHz` : `${Math.round(hz)}Hz`;
}

function parseEqBandType(raw: unknown, fallback: EqBand['type']): EqBand['type'] {
  if (typeof raw === 'string') {
    const v = raw.trim().toLowerCase();
    if (
      v === 'lowshelf' ||
      v === 'peaking' ||
      v === 'highshelf' ||
      v === 'highpass' ||
      v === 'lowpass' ||
      v === 'notch' ||
      v === 'bandpass' ||
      v === 'tilt'
    ) {
      return v;
    }
    if (v === 'bell') return 'peaking';
    if (v === 'hp' || v === 'hpf') return 'highpass';
    if (v === 'lp' || v === 'lpf') return 'lowpass';
    if (v === 'bp') return 'bandpass';
  }
  return fallback;
}

export function buildEqTypePatch(params: Device['params']): Record<string, string> {
  const patch: Record<string, string> = {};
  for (const d of EQ8_DEFAULTS) {
    patch[`b${d.idx}Type`] = parseEqBandType(params[`b${d.idx}Type`], d.type);
  }
  return patch;
}

function extractEq8Bands(params: Device['params']): EqBand[] {
  return EQ8_DEFAULTS.map((d) => ({
    id: `b${d.idx}`,
    label: String(d.idx),
    type: parseEqBandType(params[`b${d.idx}Type`], d.type),
    freq: numParam(params, `b${d.idx}Freq`, d.freq),
    gainDb: numParam(params, `b${d.idx}Gain`, 0),
    q: numParam(params, `b${d.idx}Q`, d.q),
    enabled: boolParam(params, `b${d.idx}Enabled`, true),
  }));
}

function readSavedPluginPreset(pluginId: string): string | null {
  if (typeof localStorage === 'undefined') return null;
  try {
    return localStorage.getItem(`studio:plugin-preset:${pluginId}`);
  } catch (err) {
    console.warn('[devices] failed to read saved plugin preset:', err);
    return null;
  }
}

function writeSavedPluginPreset(pluginId: string, stateBase64: string): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(`studio:plugin-preset:${pluginId}`, stateBase64);
  } catch (err) {
    console.warn('[devices] failed to save plugin preset:', err);
  }
}

interface ParamSliderProps {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  defaultValue?: number;
  color?: string;
  logScale?: boolean;
  format?: (val: number) => string;
  onChange: (val: number) => void;
  trackId?: string;
  deviceId?: string;
  paramKey?: string;
  midiLearnMode?: boolean;
}

const ParamSlider: React.FC<ParamSliderProps> = ({
  label,
  value,
  min,
  max,
  step = 0.01,
  defaultValue,
  color = 'var(--mint)',
  logScale = false,
  format,
  onChange,
  trackId,
  deviceId,
  paramKey,
  midiLearnMode = false,
}) => {
  const midiLearnTarget = useDawStore((s) => s.midiLearnTarget);
  const setMidiLearnTarget = useDawStore((s) => s.setMidiLearnTarget);
  const midiMappings = useDawStore((s) => s.midiMappings);
  const upsertMidiMapping = useDawStore((s) => s.upsertMidiMapping);
  const removeMidiMapping = useDawStore((s) => s.removeMidiMapping);
  const isPlaying = useDawStore((s) => s.isPlaying);
  const setAutomationPoint = useDawStore((s) => s.setAutomationPoint);
  const trackAutoMode = useDawStore((s) =>
    trackId ? (s.tracks.find((t) => t.id === trackId)?.autoMode ?? 'read') : 'read',
  );
  const trackDeviceKind = useDawStore((s) =>
    trackId && deviceId
      ? s.tracks.find((t) => t.id === trackId)?.devices?.find((d) => d.id === deviceId)?.kind
      : undefined,
  );

  const useLog = logScale && min > 0 && max > min;
  const span = Math.max(1e-6, max - min);
  const pct = useLog
    ? Math.max(0, Math.min(100, hzToLogNorm(value, min, max) * 100))
    : Math.max(0, Math.min(100, ((value - min) / span) * 100));
  const text = format ? format(value) : String(Number(value.toFixed(2)));

  const canLearn = Boolean(trackId && deviceId && paramKey);
  const autoParamKey = trackId && deviceId && paramKey ? `device:${deviceId}:${paramKey}` : null;
  const autoTouchRef = useRef<{ baselineRaw: number; baselineNorm: number; lastNorm: number } | null>(null);
  const autoLatchRef = useRef<number | null>(null);

  const toAutoNorm = useCallback(
    (rawVal: number): number => {
      if (trackDeviceKind && paramKey && getDeviceParamRange(trackDeviceKind, paramKey)) {
        return normalizeDeviceParam(trackDeviceKind, paramKey, rawVal);
      }
      return Math.max(0, Math.min(1, (rawVal - min) / span));
    },
    [trackDeviceKind, paramKey, min, span],
  );

  const writeDeviceAutoPoint = useCallback(
    (norm: number) => {
      if (!trackId || !autoParamKey) return;
      const tSec = Number((dspHost.getPlayhead() || useDawStore.getState().playhead || 0).toFixed(3));
      setAutomationPoint(trackId, autoParamKey, {
        time: tSec,
        value: Number(Math.max(0, Math.min(1, norm)).toFixed(3)),
      });
    },
    [trackId, autoParamKey, setAutomationPoint],
  );

  useEffect(() => {
    if (!isPlaying || !trackId || !autoParamKey || (trackAutoMode !== 'latch' && trackAutoMode !== 'write')) {
      autoLatchRef.current = null;
      return;
    }
    const interval = window.setInterval(() => {
      const state = useDawStore.getState();
      if (!state.isPlaying) return;
      if (trackAutoMode === 'latch') {
        if (autoLatchRef.current !== null) writeDeviceAutoPoint(autoLatchRef.current);
        return;
      }
      const curDev = state.tracks.find((t) => t.id === trackId)?.devices?.find((d) => d.id === deviceId);
      const rawCur = curDev && paramKey ? curDev.params?.[paramKey] : undefined;
      if (typeof rawCur === 'number' && Number.isFinite(rawCur)) {
        writeDeviceAutoPoint(toAutoNorm(rawCur));
      }
    }, 90);
    return () => window.clearInterval(interval);
  }, [isPlaying, trackId, deviceId, paramKey, autoParamKey, trackAutoMode, writeDeviceAutoPoint, toAutoNorm]);

  const handleAutoPointerDown = () => {
    if (!trackId || !autoParamKey || trackAutoMode === 'read') return;
    const baseNorm = toAutoNorm(value);
    autoTouchRef.current = { baselineRaw: value, baselineNorm: baseNorm, lastNorm: baseNorm };
    writeDeviceAutoPoint(baseNorm);
  };

  const handleAutoPointerEnd = () => {
    const touch = autoTouchRef.current;
    autoTouchRef.current = null;
    if (!touch || !trackId || !autoParamKey || trackAutoMode === 'read') return;
    if (trackAutoMode === 'touch') {
      const tSec = Number(((dspHost.getPlayhead() || useDawStore.getState().playhead || 0) + 0.08).toFixed(3));
      setAutomationPoint(trackId, autoParamKey, {
        time: tSec,
        value: Number(touch.baselineNorm.toFixed(3)),
      });
      onChange(touch.baselineRaw);
    } else if (trackAutoMode === 'latch') {
      autoLatchRef.current = touch.lastNorm;
    }
  };

  const emitChange = (nextVal: number) => {
    onChange(nextVal);
    if (!trackId || !autoParamKey || trackAutoMode === 'read') return;
    const norm = toAutoNorm(nextVal);
    if (autoTouchRef.current) autoTouchRef.current.lastNorm = norm;
    writeDeviceAutoPoint(norm);
    if (trackAutoMode === 'latch') autoLatchRef.current = norm;
  };
  const isLearningThis = Boolean(
    canLearn &&
    midiLearnTarget &&
    midiLearnTarget.trackId === trackId &&
    midiLearnTarget.deviceId === deviceId &&
    midiLearnTarget.paramKey === paramKey,
  );
  const existingMap: MidiMapping | undefined = useMemo(() => {
    if (!canLearn) return undefined;
    return midiMappings.find(
      (m) => m.trackId === trackId && m.deviceId === deviceId && m.paramKey === paramKey,
    );
  }, [canLearn, midiMappings, trackId, deviceId, paramKey]);

  const handleToggleLearn = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!trackId || !deviceId || !paramKey) return;
    if (isLearningThis) {
      const cancelFn = (midiHost as unknown as { cancelLearn?: () => void }).cancelLearn;
      cancelFn?.call(midiHost);
      setMidiLearnTarget(null);
      return;
    }
    void midiHost.init().catch((err) => console.warn('[devices] MIDI learn init failed:', err));
    const target = { trackId, deviceId, paramKey };
    setMidiLearnTarget(target);
    const startFn = (
      midiHost as unknown as {
        startLearn?: (
          t: { trackId: string; deviceId: string; paramKey: string },
          opts?: { min?: number; max?: number; onMapped?: (m: MidiMapping) => void },
        ) => void;
      }
    ).startLearn;
    startFn?.call(midiHost, target, {
      min,
      max,
      onMapped: (mapping) => {
        upsertMidiMapping(mapping);
        toast.success(`Mapped CC ${mapping.cc} to ${label}`);
      },
    });
    toast.info(`Move a MIDI knob or fader to map ${label}`);
  };

  return (
    <Tooltip
      title={label}
      description={defaultValue !== undefined ? 'Drag to adjust · Double-click to reset' : 'Drag to adjust'}
    >
      <div
        className={`wb-param-slider ${isLearningThis ? 'is-midi-learning' : ''}`}
        style={{ '--band-color': color } as React.CSSProperties}
      >
        <div className="wb-param-slider-head">
          <span className="wb-param-slider-lbl">{label}</span>
          <div className="wb-param-head-right">
            {canLearn && existingMap && (
              <Tooltip
                title={`MIDI CC ${existingMap.cc} (Ch ${existingMap.channel + 1})`}
                description="Click to unmap this hardware MIDI control"
              >
                <button
                  type="button"
                  className="wb-midi-cc-badge"
                  onClick={(e) => {
                    e.stopPropagation();
                    removeMidiMapping(existingMap.cc, existingMap.channel);
                  }}
                >
                  CC{existingMap.cc}
                </button>
              </Tooltip>
            )}
            {canLearn && (midiLearnMode || isLearningThis) && (
              <Tooltip
                title={isLearningThis ? 'Cancel MIDI Learn' : `MIDI Learn ${label}`}
                description={isLearningThis ? 'Click to stop listening for MIDI CC' : 'Click then turn a hardware MIDI control'}
              >
                <button
                  type="button"
                  className={`wb-midi-learn-pill ${isLearningThis ? 'is-armed' : ''}`}
                  onClick={handleToggleLearn}
                >
                  {isLearningThis ? 'WAIT' : 'MIDI'}
                </button>
              </Tooltip>
            )}
            <span className="wb-param-slider-val">{text}</span>
          </div>
        </div>
        <div className="wb-color-slider is-sq">
          <div className="wb-color-slider-fill" style={{ width: `${pct}%` }} />
          <input
            type="range"
            aria-label={label}
            min={useLog ? 0 : min}
            max={useLog ? 1000 : max}
            step={useLog ? 1 : step}
            value={useLog ? Math.round(hzToLogNorm(value, min, max) * 1000) : value}
            onPointerDown={handleAutoPointerDown}
            onPointerUp={handleAutoPointerEnd}
            onPointerCancel={handleAutoPointerEnd}
            onChange={(e) => {
              const raw = parseFloat(e.target.value);
              emitChange(useLog ? logNormToHz(raw / 1000, min, max) : raw);
            }}
            onDoubleClick={defaultValue !== undefined ? () => emitChange(defaultValue) : undefined}
          />
        </div>
      </div>
    </Tooltip>
  );
};

const CompTransferCanvas: React.FC<{ threshold: number; ratio: number; knee: number; trackId: string }> = ({
  threshold,
  ratio,
  knee,
  trackId,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    let cachedDpr =
      typeof window !== 'undefined' ? Math.max(1, Math.min(2, window.devicePixelRatio || 1)) : 1;
    let cachedW = Math.max(80, canvas.clientWidth || 140);
    let cachedH = Math.max(70, canvas.clientHeight || 110);

    const syncBacking = () => {
      const targetW = Math.round(cachedW * cachedDpr);
      const targetH = Math.round(cachedH * cachedDpr);
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }
    };

    const updateMetrics = (entry?: ResizeObserverEntry) => {
      cachedDpr =
        typeof window !== 'undefined' ? Math.max(1, Math.min(2, window.devicePixelRatio || 1)) : 1;
      const nextW = entry ? entry.contentRect.width : canvas.clientWidth;
      const nextH = entry ? entry.contentRect.height : canvas.clientHeight;
      cachedW = Math.max(80, nextW || 140);
      cachedH = Math.max(70, nextH || 110);
      syncBacking();
    };

    syncBacking();

    const draw = () => {
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      const dpr = cachedDpr;
      const w = cachedW;
      const h = cachedH;

      const frame = dspHost.getTelemetry();
      const grDb = Math.abs(frame.trackMeters[trackId]?.grDb ?? frame.gainReductionDb ?? 0);

      const pal = readPluginPalette();
      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.fillStyle = pal.surface0;
      ctx.fillRect(0, 0, w, h);

      const graphW = w - 22;
      ctx.strokeStyle = colorAlpha(pal.ink, 0.08);
      ctx.lineWidth = 1;
      for (const frac of [0.25, 0.5, 0.75]) {
        ctx.beginPath();
        ctx.moveTo(frac * graphW, 0);
        ctx.lineTo(frac * graphW, h);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(0, frac * h);
        ctx.lineTo(graphW, frac * h);
        ctx.stroke();
      }

      ctx.strokeStyle = colorAlpha(pal.ink, 0.16);
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(0, h);
      ctx.lineTo(graphW, 0);
      ctx.stroke();
      ctx.setLineDash([]);

      ctx.beginPath();
      for (let px = 0; px <= graphW; px += 2) {
        const inDb = -60 + (px / graphW) * 60;
        let outDb = inDb;
        const halfKnee = Math.max(0.1, knee * 0.5);
        if (inDb > threshold + halfKnee) {
          outDb = threshold + (inDb - threshold) / Math.max(1, ratio);
        } else if (inDb > threshold - halfKnee) {
          const delta = inDb - threshold + halfKnee;
          outDb = inDb + ((1 / Math.max(1, ratio) - 1) * delta * delta) / (4 * halfKnee);
        }
        const py = h - ((outDb + 60) / 60) * h;
        if (px === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.strokeStyle = pal.accent;
      ctx.lineWidth = 2;
      ctx.stroke();

      const tx = ((threshold + 60) / 60) * graphW;
      const ty = h - ((threshold + 60) / 60) * h;
      ctx.beginPath();
      ctx.arc(tx, ty, 4, 0, Math.PI * 2);
      ctx.fillStyle = pal.primary;
      ctx.fill();

      const barX = graphW + 6;
      const barW = 10;
      ctx.fillStyle = pal.surface2;
      ctx.fillRect(barX, 4, barW, h - 8);
      const grH = Math.min(h - 8, (grDb / 18) * (h - 8));
      ctx.fillStyle = pal.amber;
      ctx.fillRect(barX, 4, barW, grH);
      ctx.restore();
    };

    draw();
    const unsub = dspHost.subscribeTelemetry(draw);
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver((entries) => {
        updateMetrics(entries[0]);
        draw();
      });
      observer.observe(canvas);
    }
    return () => {
      unsub();
      observer?.disconnect();
    };
  }, [threshold, ratio, knee, trackId]);

  return <canvas ref={canvasRef} className="wb-device-scope-canvas" aria-label="Compressor transfer curve and gain reduction" />;
};

const SaturatorCurveCanvas: React.FC<{ drive: number; mode: string; bias: number }> = ({
  drive,
  mode,
  bias,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const dpr = typeof window !== 'undefined' ? Math.max(1, Math.min(2, window.devicePixelRatio || 1)) : 1;
    const w = Math.max(80, canvas.clientWidth || 120);
    const h = Math.max(70, canvas.clientHeight || 96);
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);

    const pal = readPluginPalette();
    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.fillStyle = pal.surface0;
    ctx.fillRect(0, 0, w, h);

    ctx.strokeStyle = colorAlpha(pal.ink, 0.12);
    ctx.beginPath();
    ctx.moveTo(0, h / 2);
    ctx.lineTo(w, h / 2);
    ctx.moveTo(w / 2, 0);
    ctx.lineTo(w / 2, h);
    ctx.stroke();

    const k = 1 + drive * 9;
    ctx.beginPath();
    for (let px = 0; px <= w; px += 2) {
      const x = (px / w) * 2 - 1;
      const biased = x + bias * 0.4;
      let y = biased;
      if (mode === 'fold') {
        y = Math.sin(biased * k * 1.4);
      } else if (mode === 'hard') {
        y = Math.max(-0.85, Math.min(0.85, biased * (1 + drive * 3))) / 0.85;
      } else if (mode === 'diode') {
        y = biased >= 0 ? Math.tanh(biased * k * 1.45) : Math.tanh(biased * k * 0.55);
      } else if (mode === 'tube') {
        y = biased >= 0 ? Math.tanh(biased * k * 1.2) : Math.tanh(biased * k * 0.85);
      } else if (mode === 'soft') {
        y = (2 / Math.PI) * Math.atan(biased * k * 0.85);
      } else {
        y = Math.tanh(biased * k) / Math.tanh(Math.max(0.5, k));
      }
      const py = h / 2 - Math.max(-1, Math.min(1, y)) * (h * 0.42);
      if (px === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.strokeStyle = pal.secondary;
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.restore();
  }, [drive, mode, bias]);

  return <canvas ref={canvasRef} className="wb-device-scope-canvas" aria-label="Saturator waveshaper curve" />;
};

const PluginReadoutChip: React.FC<{ instanceId: string; param: PluginParamSpec }> = ({
  instanceId,
  param,
}) => {
  const valRef = useRef<HTMLSpanElement | null>(null);
  const key = param.key ?? String(param.id);

  useEffect(() => {
    const sync = () => {
      if (!valRef.current) return;
      const inst = wclapHost.getInstance(instanceId);
      const raw = inst?.params.get(key) ?? param.defaultValue ?? param.default ?? 0;
      const formatted =
        param.unit === 'Hz'
          ? raw > 1 ? `${raw.toFixed(1)} Hz` : '—'
          : param.unit === 'ct'
            ? `${raw >= 0 ? '+' : ''}${raw.toFixed(1)} ct`
            : param.unit === 'ms'
              ? `${raw.toFixed(2)} ms`
              : param.unit === 'dB'
                ? `${raw > 0 ? '+' : ''}${raw.toFixed(1)} dB`
                : param.min < 0 && param.max <= 1
                  ? `${raw >= 0 ? '+' : ''}${raw.toFixed(2)}`
                  : `${Math.round(raw * 100)}%`;
      valRef.current.textContent = formatted;
    };
    sync();
    const unsubInst = wclapHost.subscribeInstanceTelemetry(instanceId, sync);
    const unsubHost = dspHost.subscribeTelemetry(sync);
    return () => {
      unsubInst();
      unsubHost();
    };
  }, [instanceId, key, param.default, param.defaultValue, param.max, param.min, param.unit]);

  return (
    <div className="wb-plugin-readout">
      <span className="wb-plugin-readout-k">{param.name.toUpperCase()}</span>
      <span ref={valRef} className="wb-plugin-readout-v is-cyan">—</span>
    </div>
  );
};

const PLUGIN_USER_SUMMARIES: Record<string, string> = {
  'space.rawchunks.amp': 'Guitar & bass amp with tone stack & speaker cabinet voicings',
  'space.rawchunks.denoise': 'Adaptive vocal noise reduction, voice focus & room de-reverb',
  'space.rawchunks.sculptor': 'Dynamic multi-band tone balancer with tilt & sidechain carve',
  'space.rawchunks.deess': 'Lookahead split/wide vocal de-esser with sidechain & listen',
  'space.rawchunks.align': 'Dynamic vocal timing alignment & multi-track pocket tightening',
  'space.rawchunks.phase': 'Sub-sample phase alignment, all-pass rotation & auto-lock correlation',
  'space.rawchunks.tuner': 'Real-time pitch tuner with mute toggle & smooth strobe readout',
  'space.rawchunks.space': '3D spatial dome & orbit panner with spatial room reflections',
  'space.rawchunks.synth': '64-voice polyphonic MPE synth with VA, TZFM, wavetable, SuperSaw & Warm Rhodes FM',
  'space.rawchunks.mtrans': '3-band transient shaper with low/mid/high punch, sustain, speed & delta listen',
  'space.rawchunks.vocoder': '24-band live vocoder with formant shift, carrier ADSR & sidechain',
  'space.rawchunks.split': '3-band crossover, Mid-Side & parallel splitter with per-band gain, width & drive',
  'space.rawchunks.formant': 'Vocal-tract formant sculptor for throat shift, gender, breath, presence & delta',
};

const SHELF_BASE_CATEGORIES = ['all', 'effect', 'instrument'] as const;

function sanitizePluginCopy(raw: string): string {
  let out = raw;
  out = replaceCaseInsensitive(out, 'DeepFilterNet3_ll', 'Hybrid Studio');
  out = replaceCaseInsensitive(out, 'DeepFilterNet3', 'Hybrid Studio');
  out = replaceCaseInsensitive(out, 'DeepFilterNet', 'Hybrid Studio');
  out = replaceCaseInsensitive(out, 'HOA 3rd-order', '3D dome');
  out = replaceCaseInsensitive(out, 'HOA 3rd', '3D Dome');
  out = replaceCaseInsensitive(out, 'HOA3', '3D Dome');
  out = replaceCaseInsensitive(out, '3D binaural', '3D spatial');
  out = replaceCaseInsensitive(out, 'binaural', '3D spatial');
  out = replaceCaseInsensitive(out, 'Load Cab IR', 'Load Cab');
  out = replaceCaseInsensitive(out, 'Cab IR', 'Cab Tone');
  out = replaceCaseInsensitive(out, 'User IR', 'Custom Cab');
  if (out.includes('HOA')) {
    out = out.split('HOA').join('3D Dome');
  }
  return out;
}

export interface PluginShelfBrowserProps {
  compact?: boolean;
  loadingPluginId?: string | null;
  onSelectPlugin: (manifest: PluginManifest) => void | Promise<void>;
}

function formatPluginLatencyMs(samples?: number): string {
  if (typeof samples !== 'number' || samples <= 0) return '0ms';
  const ms = samples / 48;
  return `${Number.isInteger(ms) ? ms : ms.toFixed(1)}ms`;
}

function formatShelfCategoryLabel(cat: string, totalCount: number): string {
  const key = cat.toLowerCase();
  if (key === 'all') return `ALL (${totalCount})`;
  if (key === 'effect') return 'FX';
  if (key === 'instrument') return 'INST';
  if (key === 'dynamics') return 'DYN';
  if (key === 'modulation') return 'MOD';
  if (key === 'restoration') return 'RESTORE';
  if (key === 'utility') return 'UTIL';
  return cat.toUpperCase();
}

export const PluginShelfBrowser: React.FC<PluginShelfBrowserProps> = ({
  compact = false,
  loadingPluginId = null,
  onSelectPlugin,
}) => {
  const [shelf, setShelf] = useState<PluginManifest[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [category, setCategory] = useState<string>('all');
  const [page, setPage] = useState(0);
  const [isDragOver, setIsDragOver] = useState(false);
  const [isCompactViewport, setIsCompactViewport] = useState<boolean>(() =>
    compact || (typeof window !== 'undefined' ? window.innerWidth <= 640 : false),
  );
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (compact) {
      setIsCompactViewport(true);
      return;
    }
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(max-width: 640px)');
    const sync = () => setIsCompactViewport(mq.matches);
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, [compact]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    fetchPluginShelf()
      .then((list) => {
        if (cancelled) return;
        setShelf(list);
        setError(null);
      })
      .catch((err) => {
        if (!cancelled) setError(sanitizeUiError(err, 'Could not load plugin catalog'));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const categories = useMemo(() => {
    const present = new Set<string>();
    for (const p of shelf) {
      if (p.category) present.add(p.category);
    }
    const ordered: string[] = ['all'];
    for (const base of SHELF_BASE_CATEGORIES) {
      if (base !== 'all' && present.has(base)) ordered.push(base);
    }
    for (const cat of present) {
      if (!ordered.includes(cat)) ordered.push(cat);
    }
    return ordered;
  }, [shelf]);

  const filtered = useMemo(
    () => (category === 'all' ? shelf : shelf.filter((p) => p.category === category)),
    [shelf, category],
  );

  const perPage = 4;
  const pageCount = Math.max(1, Math.ceil(filtered.length / perPage));
  const safePage = Math.max(0, Math.min(page, pageCount - 1));
  const pageStart = safePage * perPage;
  const visiblePlugins = filtered.slice(pageStart, pageStart + perPage);
  const rangeLabel =
    filtered.length > 0
      ? `${pageStart + 1}–${Math.min(filtered.length, pageStart + perPage)} / ${filtered.length}`
      : '0 / 0';

  const handleImportFile = async (file: File) => {
    try {
      const localManifest = await inspectLocalWclapFile(file);
      await onSelectPlugin(localManifest);
    } catch (err) {
      toast.error(sanitizeUiError(err, 'Invalid plugin file'));
    }
  };

  return (
    <div
      className={`wb-dev-body wb-wclap-hub ${isDragOver ? 'is-drop-active' : ''}`}
      onDragOver={(e) => {
        e.preventDefault();
        setIsDragOver(true);
      }}
      onDragLeave={() => setIsDragOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setIsDragOver(false);
        const file = e.dataTransfer.files?.[0];
        if (file) void handleImportFile(file);
      }}
    >
      <div className={`wb-dev-subbar ${isCompactViewport ? 'wb-dev-subbar-nowrap' : ''}`}>
        {isCompactViewport ? (
          <select
            className="wb-mini-select wb-shelf-m-select"
            aria-label="Filter plugin category"
            value={category}
            onChange={(e) => {
              setCategory(e.target.value);
              setPage(0);
            }}
          >
            {categories.map((cat) => (
              <option key={cat} value={cat}>
                {formatShelfCategoryLabel(cat, shelf.length)}
              </option>
            ))}
          </select>
        ) : (
          <div className="wb-shelf-cat-bar" role="tablist" aria-label="Plugin categories">
            {categories.map((cat) => (
              <Tooltip
                key={cat}
                title={`Filter: ${cat === 'all' ? 'All Plugins' : cat.toUpperCase()}`}
                description={cat === 'all' ? `Show all ${shelf.length} studio plugins` : `Show ${cat} plugins`}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={category === cat}
                  className={`wb-preset-pill ${category === cat ? 'active' : ''}`}
                  onClick={() => {
                    setCategory(cat);
                    setPage(0);
                  }}
                >
                  {formatShelfCategoryLabel(cat, shelf.length)}
                </button>
              </Tooltip>
            ))}
          </div>
        )}
        <div className="wb-shelf-pager">
          <input
            ref={fileInputRef}
            type="file"
            accept=".wasm,.wclap"
            className="wb-hidden-input"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (file) void handleImportFile(file);
            }}
          />
          {pageCount > 1 && (
            <div className="wb-pager-inline">
              <Tooltip title="Previous Plugins Page">
                <button
                  type="button"
                  className="wb-chain-page-btn"
                  disabled={safePage <= 0}
                  onClick={() => setPage((p) => Math.max(0, p - 1))}
                  aria-label="Previous plugins page"
                >
                  <ChevronLeft size={10} />
                </button>
              </Tooltip>
              <span className="wb-pager-txt">{rangeLabel}</span>
              <Tooltip title="Next Plugins Page">
                <button
                  type="button"
                  className="wb-chain-page-btn"
                  disabled={safePage >= pageCount - 1}
                  onClick={() => setPage((p) => Math.min(pageCount - 1, p + 1))}
                  aria-label="Next plugins page"
                >
                  <ChevronRight size={10} />
                </button>
              </Tooltip>
            </div>
          )}
          {isCompactViewport && (
            <button
              type="button"
              className="wb-btn-xs is-cyan"
              aria-label="Import local plugin"
              onClick={() => fileInputRef.current?.click()}
            >
              <Upload size={11} />
              <span>DROP</span>
            </button>
          )}
        </div>
      </div>

      {loading ? (
        <div className="wb-dev-empty">Loading studio plugins...</div>
      ) : error ? (
        <div className="wb-dev-empty is-err">{error}</div>
      ) : (
        <div className="wb-wclap-grid">
          {visiblePlugins.map((plugin) => {
            const latencyMs = formatPluginLatencyMs(plugin.latencySamples);
            const cleanSummary = sanitizePluginCopy(PLUGIN_USER_SUMMARIES[plugin.id] ?? plugin.summary);
            return (
              <Tooltip key={plugin.id} title={`Load ${plugin.name}`} description={cleanSummary} className="wb-tip">
                <button
                  type="button"
                  className="wb-wclap-card"
                  disabled={loadingPluginId !== null}
                  onClick={() => void onSelectPlugin(plugin)}
                >
                  <div className="wb-wclap-card-head">
                    <span className="wb-wclap-name">
                      {loadingPluginId === plugin.id ? 'LOADING...' : plugin.name}
                    </span>
                    <span className="wb-wclap-cat">
                      {formatShelfCategoryLabel(plugin.category, shelf.length)}
                      <span className="wb-wclap-cat-lat"> · {latencyMs}</span>
                    </span>
                  </div>
                  <span className="wb-wclap-desc">{cleanSummary}</span>
                </button>
              </Tooltip>
            );
          })}
        </div>
      )}

      {!isCompactViewport && (
        <div className="wb-shelf-footer">
          <span>
            {filtered.length} {filtered.length === 1 ? 'plugin' : 'plugins'} · Drop local plugin file to load
          </span>
          <Tooltip
            title="Drop or Import Plugin"
            description="Drop a local studio plugin file anywhere here or click to browse"
          >
            <button
              type="button"
              className="wb-btn-xs is-cyan"
              onClick={() => fileInputRef.current?.click()}
            >
              <Upload size={11} />
              <span>+ DROP PLUGIN</span>
            </button>
          </Tooltip>
        </div>
      )}
    </div>
  );
};

const WclapHubEditor: React.FC<DeviceEditorProps> = ({
  track,
  device,
  midiLearnMode = false,
  onUpdateDevice,
  onUpdateParams,
  onOpenStage,
}) => {
  const [shelfCount, setShelfCount] = useState<number>(0);
  const [activeManifest, setActiveManifest] = useState<PluginManifest | null>(null);
  const [loadingPluginId, setLoadingPluginId] = useState<string | null>(null);
  const [paramPage, setParamPage] = useState(0);
  const [splitSection, setSplitSection] = useState<'xover' | 'low' | 'mid' | 'high'>('xover');
  const [phaseLockedMs, setPhaseLockedMs] = useState<number | null>(null);
  const [presetBusy, setPresetBusy] = useState(false);
  const [assetBusy, setAssetBusy] = useState(false);
  const [hasSavedPreset, setHasSavedPreset] = useState(false);
  const [useWebviewUi, setUseWebviewUi] = useState(false);
  const [isCompactViewport, setIsCompactViewport] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth <= 640 : false,
  );
  const uiCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const webviewHostRef = useRef<HTMLDivElement | null>(null);
  const webviewBridgeRef = useRef<PluginWebviewBridge | null>(null);
  const ampModelInputRef = useRef<HTMLInputElement | null>(null);
  const cabIrInputRef = useRef<HTMLInputElement | null>(null);
  const refCurveInputRef = useRef<HTMLInputElement | null>(null);
  const orbitPathInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(max-width: 640px)');
    const sync = () => setIsCompactViewport(mq.matches);
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);

  useEffect(() => {
    let cancelled = false;
    fetchPluginShelf()
      .then((list) => {
        if (cancelled) return;
        setShelfCount(list.length);
        if (device.pluginId) {
          const existingInst = wclapHost.getInstance(device.id);
          const found = existingInst?.manifest ?? list.find((p) => p.id === device.pluginId) ?? null;
          setActiveManifest(found);
        }
      })
      .catch((err) => {
        console.warn('[devices] plugin shelf prefetch failed:', err);
      });
    return () => {
      cancelled = true;
    };
  }, [device.id, device.pluginId]);

  useEffect(() => {
    setParamPage(0);
  }, [activeManifest?.id, device.id]);

  useEffect(() => {
    if (!activeManifest) {
      setHasSavedPreset(false);
      return;
    }
    setHasSavedPreset(Boolean(device.stateBase64 || readSavedPluginPreset(activeManifest.id)));
  }, [activeManifest, device]);

  const hasCustomWebview = Boolean(
    activeManifest &&
    (activeManifest.uiMode === 'webview' || activeManifest.webviewHtml || activeManifest.uiUrl),
  );

  useEffect(() => {
    setUseWebviewUi(Boolean(activeManifest?.uiMode === 'webview' && (activeManifest.webviewHtml || activeManifest.uiUrl)));
  }, [activeManifest?.id, activeManifest?.uiMode, activeManifest?.webviewHtml, activeManifest?.uiUrl]);

  useEffect(() => {
    if (!activeManifest) return;
    if (useWebviewUi && hasCustomWebview && webviewHostRef.current) {
      const initParams: Record<string, number> = {};
      for (const spec of activeManifest.params) {
        if (spec.readonly) continue;
        const k = spec.key ?? String(spec.id);
        initParams[k] = numParam(device.params, k, spec.defaultValue ?? spec.default ?? spec.min);
      }
      const bridge = mountPluginWebview({
        container: webviewHostRef.current,
        instanceId: device.id,
        title: activeManifest.name,
        html: activeManifest.webviewHtml,
        url: activeManifest.uiUrl,
        initialParams: initParams,
        width: 380,
        height: 86,
        onParamChange: (paramKey, value) => {
          wclapHost.setParam(device.id, paramKey, value);
          onUpdateParams({ [paramKey]: value });
        },
      });
      webviewBridgeRef.current = bridge;
      const unsub = wclapHost.subscribeInstanceTelemetry(device.id, (snap) => {
        bridge.postTelemetry({
          inPeak: snap.inPeak,
          outPeak: snap.outPeak,
          grDb: snap.grDb,
          bypassed: Boolean(device.bypassed),
        });
      });
      return () => {
        unsub();
        bridge.dispose();
        webviewBridgeRef.current = null;
      };
    }
    const canvas = uiCanvasRef.current;
    if (!canvas) return;
    const dpr = typeof window !== 'undefined' ? Math.min(window.devicePixelRatio || 1, 2) : 1;
    return wclapHost.mountUiCanvas(device.id, canvas, dpr);
  }, [activeManifest, device.id, useWebviewUi, hasCustomWebview]);

  const formatSteppedLabel = (rawLabel: string, allLabels?: string[]): { short: string; full: string } => {
    const clean = sanitizePluginCopy(rawLabel);
    if (clean === '3D Dome' || rawLabel.toUpperCase().startsWith('HOA')) {
      return { short: '3D Dome', full: '3D Dome' };
    }
    const parts = clean.split(' ').filter(Boolean);
    if (parts.length <= 1) return { short: clean, full: clean };
    const first = parts[0];
    const hasCollision =
      Array.isArray(allLabels) &&
      allLabels.filter((l) => sanitizePluginCopy(l).split(' ')[0] === first).length > 1;
    if (hasCollision) {
      const rest = parts.slice(1).join(' ');
      return { short: rest || clean, full: clean };
    }
    if ((allLabels?.length ?? 0) <= 2 && clean.length <= 10) {
      return { short: clean, full: clean };
    }
    return { short: first, full: clean };
  };

  const formatPluginParamValue = (p: PluginParamSpec, v: number): string => {
    if (p.unit === 'Hz' && v >= 1000) {
      return `${(v / 1000).toFixed(v >= 10000 ? 1 : 2)} kHz`;
    }
    const isIntStep = typeof p.step === 'number' && p.step >= 1 && Number.isInteger(p.step);
    const numStr = isIntStep ? String(Math.round(v)) : v.toFixed(2);
    return `${numStr}${p.unit ? ` ${p.unit}` : ''}`;
  };

  const handleLoadPlugin = async (manifest: PluginManifest) => {
    setLoadingPluginId(manifest.id);
    try {
      await dawEngine.init().catch((err) => console.warn('[devices] plugin load engine init failed:', err));
      const inst = await wclapHost.instantiate(manifest, track.id, device.id);
      const nextParams: Record<string, number> = {};
      for (const p of inst.manifest.params) {
        if (p.readonly) continue;
        const key = p.key ?? String(p.id);
        nextParams[key] = inst.params.get(key) ?? p.defaultValue ?? p.default ?? p.min;
      }
      setActiveManifest(inst.manifest);
      setParamPage(0);
      onUpdateDevice({
        pluginId: inst.manifest.id,
        name: inst.manifest.name,
        enabled: true,
        bypassed: false,
        params: nextParams,
      });
      toast.success(`Loaded ${inst.manifest.name}`);
    } catch (err) {
      toast.error(sanitizeUiError(err, 'Failed to load plugin'));
    } finally {
      setLoadingPluginId(null);
    }
  };

  const handleSavePreset = async () => {
    if (!activeManifest || presetBusy) return;
    setPresetBusy(true);
    try {
      const stateBase64 = await wclapHost.saveStateBase64(device.id);
      if (!stateBase64) {
        toast.info('Start playback once to capture a plugin preset');
        return;
      }
      writeSavedPluginPreset(activeManifest.id, stateBase64);
      onUpdateDevice({ stateBase64, preset: `${activeManifest.name} User` });
      setHasSavedPreset(true);
      toast.success(`Saved ${activeManifest.name} preset`);
    } catch (err) {
      toast.error(sanitizeUiError(err, 'Could not save plugin preset'));
    } finally {
      setPresetBusy(false);
    }
  };

  const handleRestorePreset = async () => {
    if (!activeManifest || presetBusy) return;
    const saved = readSavedPluginPreset(activeManifest.id) || device.stateBase64;
    if (!saved) {
      toast.info('Save a preset first before restoring');
      return;
    }
    setPresetBusy(true);
    try {
      const restored = await wclapHost.loadStateBase64(device.id, saved);
      if (!restored) {
        toast.error('Could not restore saved preset');
        return;
      }
      onUpdateDevice({ stateBase64: saved });
      onUpdateParams(restored);
      toast.success(`Restored ${activeManifest.name} preset`);
    } catch (err) {
      toast.error(sanitizeUiError(err, 'Could not restore preset'));
    } finally {
      setPresetBusy(false);
    }
  };

  const handleLoadAmpModel = async (file: File) => {
    if (!activeManifest || assetBusy) return;
    setAssetBusy(true);
    try {
      const content = file.name.toLowerCase().endsWith('.json') || file.name.toLowerCase().endsWith('.nam')
        ? await file.text()
        : new Uint8Array(await file.arrayBuffer());
      const nextState = await wclapHost.loadNamCapture(device.id, content);
      if (nextState) {
        writeSavedPluginPreset(activeManifest.id, nextState);
        onUpdateDevice({ stateBase64: nextState, preset: file.name.slice(0, 18) });
        setHasSavedPreset(true);
      }
      wclapHost.setParam(device.id, 'model', 3);
      onUpdateParams({ model: 3 });
      toast.success(`Loaded Amp Model: ${file.name}`);
    } catch (err) {
      toast.error(sanitizeUiError(err, 'Could not load amp model file'));
    } finally {
      setAssetBusy(false);
    }
  };

  const handleLoadCabIrFile = async (file: File) => {
    if (!activeManifest || assetBusy) return;
    setAssetBusy(true);
    try {
      const decoded = await decodeAudioFile(file);
      const ch0 = decoded.getChannelData(0);
      const maxTaps = Math.min(ch0.length, 4096);
      const taps = new Float32Array(maxTaps);
      taps.set(ch0.subarray(0, maxTaps));
      const nextState = await wclapHost.loadCabIr(device.id, taps);
      if (nextState) {
        writeSavedPluginPreset(activeManifest.id, nextState);
        onUpdateDevice({ stateBase64: nextState });
        setHasSavedPreset(true);
      }
      toast.success(`Loaded Cab Tone: ${file.name}`);
    } catch (err) {
      toast.error(sanitizeUiError(err, 'Could not decode cabinet impulse file'));
    } finally {
      setAssetBusy(false);
    }
  };

  const handleCaptureLiveReferenceCurve = async () => {
    if (!activeManifest || assetBusy) return;
    setAssetBusy(true);
    try {
      const liveErb = dspHost.getTrackErbMasking(track.id);
      const curve = new Float32Array(ERB_CENTER_HZ.length);
      if (liveErb && liveErb.length >= ERB_CENTER_HZ.length) {
        curve.set(liveErb.subarray(0, ERB_CENTER_HZ.length));
      } else {
        // Pink-tilted neutral studio reference target if playback is stopped
        for (let i = 0; i < ERB_CENTER_HZ.length; i++) {
          curve[i] = Number((-14 - (i / Math.max(1, ERB_CENTER_HZ.length - 1)) * 12).toFixed(2));
        }
      }
      const nextState = await wclapHost.setBalanceReferenceCurve(device.id, curve);
      if (nextState) {
        writeSavedPluginPreset(activeManifest.id, nextState);
        onUpdateDevice({ stateBase64: nextState });
        setHasSavedPreset(true);
      }
      toast.success('Captured Reference Curve into Balance');
    } catch (err) {
      toast.error(sanitizeUiError(err, 'Could not capture reference curve'));
    } finally {
      setAssetBusy(false);
    }
  };

  const handleLoadReferenceCurveFile = async (file: File) => {
    if (!activeManifest || assetBusy) return;
    setAssetBusy(true);
    try {
      const decoded = await decodeAudioFile(file);
      const left = decoded.getChannelData(0);
      const right = decoded.numberOfChannels > 1 ? decoded.getChannelData(1) : left;
      const metrics = analyzeReferenceMetrics(left, right, decoded.sampleRate || 48000);
      // Resample 31-band LTAS onto the 32 ERB center frequencies
      const erbCurve = new Float32Array(ERB_CENTER_HZ.length);
      for (let i = 0; i < ERB_CENTER_HZ.length; i++) {
        const hz = ERB_CENTER_HZ[i];
        let bestIdx = 0;
        let bestDiff = Infinity;
        for (let j = 0; j < LTAS_31_CENTERS_HZ.length; j++) {
          const d = Math.abs(Math.log2(hz / LTAS_31_CENTERS_HZ[j]));
          if (d < bestDiff) {
            bestDiff = d;
            bestIdx = j;
          }
        }
        erbCurve[i] = metrics.ltas31Db[bestIdx] ?? -24;
      }
      const nextState = await wclapHost.setBalanceReferenceCurve(device.id, erbCurve);
      if (nextState) {
        writeSavedPluginPreset(activeManifest.id, nextState);
        onUpdateDevice({ stateBase64: nextState, preset: `REF ${file.name.slice(0, 14)}` });
        setHasSavedPreset(true);
      }
      toast.success(`Loaded Reference Curve from ${file.name}`);
    } catch (err) {
      toast.error(sanitizeUiError(err, 'Could not analyze reference audio'));
    } finally {
      setAssetBusy(false);
    }
  };

  const applyOrbitPreset = async (preset: 'orbit' | 'figure8' | 'arc') => {
    if (!activeManifest || assetBusy) return;
    setAssetBusy(true);
    try {
      const keyframes: OrbitTrajectoryKeyframe[] =
        preset === 'orbit'
          ? [
            { timeSec: 0, azimuthDeg: 0, elevationDeg: 10, distance: 1.0 },
            { timeSec: 2, azimuthDeg: 90, elevationDeg: 22, distance: 1.15 },
            { timeSec: 4, azimuthDeg: 180, elevationDeg: 14, distance: 1.35 },
            { timeSec: 6, azimuthDeg: -90, elevationDeg: 22, distance: 1.15 },
            { timeSec: 8, azimuthDeg: 0, elevationDeg: 10, distance: 1.0 },
          ]
          : preset === 'figure8'
            ? [
              { timeSec: 0, azimuthDeg: -55, elevationDeg: 15, distance: 1.0 },
              { timeSec: 2, azimuthDeg: 55, elevationDeg: 30, distance: 1.4 },
              { timeSec: 4, azimuthDeg: 55, elevationDeg: -5, distance: 1.0 },
              { timeSec: 6, azimuthDeg: -55, elevationDeg: 25, distance: 1.35 },
              { timeSec: 8, azimuthDeg: -55, elevationDeg: 15, distance: 1.0 },
            ]
            : [
              { timeSec: 0, azimuthDeg: -65, elevationDeg: 8, distance: 0.9 },
              { timeSec: 4, azimuthDeg: 65, elevationDeg: 18, distance: 0.9 },
              { timeSec: 8, azimuthDeg: -65, elevationDeg: 8, distance: 0.9 },
            ];
      const nextState = await wclapHost.setOrbitKeyframes(device.id, keyframes);
      if (nextState) {
        writeSavedPluginPreset(activeManifest.id, nextState);
        onUpdateDevice({ stateBase64: nextState });
        setHasSavedPreset(true);
      }
      toast.success(`Loaded ${preset === 'figure8' ? 'Figure-8' : preset === 'arc' ? 'Front Arc' : '3D Orbit'} path`);
    } catch (err) {
      toast.error(sanitizeUiError(err, 'Could not load orbit path'));
    } finally {
      setAssetBusy(false);
    }
  };

  const handleLoadOrbitPathFile = async (file: File) => {
    if (!activeManifest || assetBusy) return;
    setAssetBusy(true);
    try {
      const parsed = JSON.parse(await file.text()) as OrbitTrajectoryKeyframe[] | { keyframes?: OrbitTrajectoryKeyframe[] };
      const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.keyframes) ? parsed.keyframes : [];
      if (list.length === 0) {
        toast.info('Orbit path JSON contains no keyframes');
        return;
      }
      const nextState = await wclapHost.setOrbitKeyframes(device.id, list);
      if (nextState) {
        writeSavedPluginPreset(activeManifest.id, nextState);
        onUpdateDevice({ stateBase64: nextState });
        setHasSavedPreset(true);
      }
      toast.success(`Loaded ${list.length} orbit keyframes from ${file.name}`);
    } catch (err) {
      toast.error(sanitizeUiError(err, 'Invalid orbit path JSON'));
    } finally {
      setAssetBusy(false);
    }
  };

  useEffect(() => {
    const isPhase =
      activeManifest?.uiKind === 'phase' || activeManifest?.id === 'space.rawchunks.phase';
    if (!isPhase) {
      setPhaseLockedMs(null);
      return;
    }
    const syncPhase = () => {
      const inst = wclapHost.getInstance(device.id);
      const locked = inst?.params.get('7');
      if (typeof locked === 'number' && Number.isFinite(locked)) {
        setPhaseLockedMs(Math.max(0, Math.min(5.33, locked)));
      }
    };
    syncPhase();
    return wclapHost.subscribeInstanceTelemetry(device.id, syncPhase);
  }, [activeManifest?.id, activeManifest?.uiKind, device.id]);

  useEffect(() => {
    setSplitSection('xover');
  }, [activeManifest?.id, device.id]);

  if (activeManifest) {
    const uiKind = activeManifest.uiKind ?? '';
    const isAmp = uiKind === 'amp' || activeManifest.id === 'space.rawchunks.amp';
    const isBalance = uiKind === 'sculptor' || activeManifest.id === 'space.rawchunks.sculptor';
    const isVocoder = uiKind === 'vocoder' || activeManifest.id === 'space.rawchunks.vocoder';
    const isPhase = uiKind === 'phase' || activeManifest.id === 'space.rawchunks.phase';
    const isSplit = uiKind === 'split' || activeManifest.id === 'space.rawchunks.split';
    const isOrbit = uiKind === 'space' || activeManifest.id === 'space.rawchunks.space';
    const allWritableParams = activeManifest.params.filter((p) => !p.readonly);
    const splitSectionIds: Record<'xover' | 'low' | 'mid' | 'high', readonly number[]> = {
      xover: [0, 1, 2, 18, 19],
      low: [3, 4, 5, 6, 7],
      mid: [8, 9, 10, 11, 12],
      high: [13, 14, 15, 16, 17],
    };
    const writableParams = isSplit
      ? allWritableParams.filter((p) => splitSectionIds[splitSection].includes(p.id))
      : allWritableParams;
    const readonlyParams = activeManifest.params.filter(
      (p) =>
        p.readonly &&
        !(isBalance && p.id >= 100 && p.id <= 131) &&
        !(isVocoder && p.id >= 100 && p.id <= 123),
    );
    const phaseAutoLockOn = isPhase && numParam(device.params, '3', 0) >= 0.5;
    const paramsPerPage = isCompactViewport ? 4 : 8;
    const paramPageCount = Math.max(1, Math.ceil(writableParams.length / paramsPerPage));
    const safeParamPage = Math.max(0, Math.min(paramPage, paramPageCount - 1));
    const visibleWritableParams = writableParams.slice(
      safeParamPage * paramsPerPage,
      (safeParamPage + 1) * paramsPerPage,
    );

    return (
      <div className="wb-dev-body wb-wclap-active">
        <div className="wb-dev-subbar wb-dev-subbar-nowrap">
          <div className="wb-dev-subbar-left">
            <Cpu size={12} className="is-cyan" />
            <strong>{activeManifest.name}</strong>
            {typeof activeManifest.latencySamples === 'number' && (
              <span className="wb-chain-latency">
                {formatPluginLatencyMs(activeManifest.latencySamples)}
              </span>
            )}
            {paramPageCount > 1 && (
              <div className="wb-pager-inline wb-param-bank-pager" role="group" aria-label="Plugin parameter banks">
                <Tooltip title="Previous Parameter Bank">
                  <button
                    type="button"
                    className="wb-chain-page-btn"
                    disabled={safeParamPage <= 0}
                    aria-label="Previous parameter bank"
                    onClick={() => setParamPage((p) => Math.max(0, p - 1))}
                  >
                    <ChevronLeft size={10} />
                  </button>
                </Tooltip>
                <span className="wb-pager-txt">
                  {safeParamPage + 1}/{paramPageCount}
                </span>
                <Tooltip title="Next Parameter Bank">
                  <button
                    type="button"
                    className="wb-chain-page-btn"
                    disabled={safeParamPage >= paramPageCount - 1}
                    aria-label="Next parameter bank"
                    onClick={() => setParamPage((p) => Math.min(paramPageCount - 1, p + 1))}
                  >
                    <ChevronRight size={10} />
                  </button>
                </Tooltip>
              </div>
            )}
          </div>
          <div className="wb-pill-strip">
            {isSplit && (
              <div className="wb-pill-strip" role="tablist" aria-label="Split bands">
                {(['xover', 'low', 'mid', 'high'] as const).map((sec) => (
                  <button
                    key={sec}
                    type="button"
                    role="tab"
                    aria-selected={splitSection === sec}
                    className={`wb-preset-pill ${splitSection === sec ? 'active' : ''}`}
                    onClick={() => {
                      setSplitSection(sec);
                      setParamPage(0);
                    }}
                  >
                    {sec.toUpperCase()}
                  </button>
                ))}
              </div>
            )}
            {isPhase && phaseAutoLockOn && phaseLockedMs !== null && (
              <Tooltip
                title="Apply Auto-Lock Delay"
                description="Copy the live auto-locked alignment delay into the manual Delay control and release Auto-Lock"
              >
                <button
                  type="button"
                  className="wb-btn-xs is-cyan"
                  onClick={() => {
                    const clamped = Math.max(0, Math.min(5.33, Number(phaseLockedMs.toFixed(3))));
                    wclapHost.setParam(device.id, '0', clamped);
                    wclapHost.setParam(device.id, '3', 0);
                    onUpdateParams({ '0': clamped, '3': 0 });
                  }}
                >
                  SYNC {phaseLockedMs.toFixed(2)}ms
                </button>
              </Tooltip>
            )}
            {isAmp && (
              <>
                <input
                  ref={ampModelInputRef}
                  type="file"
                  accept=".nam,.json"
                  className="wb-hidden-input"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    e.target.value = '';
                    if (f) void handleLoadAmpModel(f);
                  }}
                />
                <input
                  ref={cabIrInputRef}
                  type="file"
                  accept=".wav,audio/wav,audio/*"
                  className="wb-hidden-input"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    e.target.value = '';
                    if (f) void handleLoadCabIrFile(f);
                  }}
                />
                <Tooltip title="Load Amp Model" description="Import a custom amp capture profile">
                  <button
                    type="button"
                    className="wb-btn-xs is-amber"
                    disabled={assetBusy}
                    onClick={() => ampModelInputRef.current?.click()}
                  >
                    <Upload size={10} />
                    <span>{isCompactViewport ? 'AMP' : 'AMP MODEL'}</span>
                  </button>
                </Tooltip>
                <Tooltip title="Load Cab" description="Import a custom speaker cabinet tone (.wav)">
                  <button
                    type="button"
                    className="wb-btn-xs is-cyan"
                    disabled={assetBusy}
                    onClick={() => cabIrInputRef.current?.click()}
                  >
                    <Upload size={10} />
                    <span>{isCompactViewport ? 'CAB' : 'CAB TONE'}</span>
                  </button>
                </Tooltip>
              </>
            )}
            {isBalance && (
              <>
                <input
                  ref={refCurveInputRef}
                  type="file"
                  accept="audio/*"
                  className="wb-hidden-input"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    e.target.value = '';
                    if (f) void handleLoadReferenceCurveFile(f);
                  }}
                />
                <Tooltip title="Capture Reference Curve" description="Snapshot the current 32-band tonal balance curve">
                  <button
                    type="button"
                    className="wb-btn-xs is-amber"
                    disabled={assetBusy}
                    onClick={() => void handleCaptureLiveReferenceCurve()}
                  >
                    <Sparkles size={10} />
                    <span>{isCompactViewport ? 'CAPTURE' : 'CAPTURE REF'}</span>
                  </button>
                </Tooltip>
                <Tooltip title="Load Reference Curve" description="Import an audio track as a tonal reference curve">
                  <button
                    type="button"
                    className="wb-btn-xs is-cyan"
                    disabled={assetBusy}
                    onClick={() => refCurveInputRef.current?.click()}
                  >
                    <Upload size={10} />
                    <span>{isCompactViewport ? 'CURVE' : 'REF CURVE'}</span>
                  </button>
                </Tooltip>
              </>
            )}
            {isOrbit && (
              <>
                <input
                  ref={orbitPathInputRef}
                  type="file"
                  accept=".json,application/json"
                  className="wb-hidden-input"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    e.target.value = '';
                    if (f) void handleLoadOrbitPathFile(f);
                  }}
                />
                <Tooltip title="Apply 3D Orbit Trajectory" description="Load a smooth 3D orbital motion path">
                  <button
                    type="button"
                    className="wb-btn-xs is-amber"
                    disabled={assetBusy}
                    onClick={() => void applyOrbitPreset('orbit')}
                  >
                    <span>{isCompactViewport ? 'ORBIT' : '3D ORBIT'}</span>
                  </button>
                </Tooltip>
                <Tooltip title="Apply Figure-8 Path" description="Load a figure-8 3D motion path">
                  <button
                    type="button"
                    className="wb-btn-xs"
                    disabled={assetBusy}
                    onClick={() => void applyOrbitPreset('figure8')}
                  >
                    <span>FIG-8</span>
                  </button>
                </Tooltip>
                <Tooltip title="Load Orbit Path" description="Import a custom JSON 3D trajectory keyframe file">
                  <button
                    type="button"
                    className="wb-btn-xs is-cyan"
                    disabled={assetBusy}
                    onClick={() => orbitPathInputRef.current?.click()}
                  >
                    <Upload size={10} />
                    <span>{isCompactViewport ? 'PATH' : 'ORBIT PATH'}</span>
                  </button>
                </Tooltip>
                {onOpenStage && (
                  <Tooltip title="Open 3D Stage" description="Switch to the interactive 3D hemisphere stage view">
                    <button type="button" className="wb-btn-xs is-cyan" onClick={onOpenStage}>
                      <Sparkles size={10} />
                      <span>{isCompactViewport ? '3D' : '3D STAGE'}</span>
                    </button>
                  </Tooltip>
                )}
              </>
            )}
            {hasCustomWebview && (
              <Tooltip title="Toggle Custom Plugin View" description="Switch between built-in live visualizer and sandboxed plugin view">
                <button
                  type="button"
                  className={`wb-btn-xs ${useWebviewUi ? 'is-green' : ''}`}
                  aria-pressed={useWebviewUi}
                  onClick={() => setUseWebviewUi((v) => !v)}
                >
                  {useWebviewUi ? 'SCOPE' : 'VIEW'}
                </button>
              </Tooltip>
            )}
            <Tooltip title="Save Plugin Preset" description="Snapshot current plugin settings for instant recall">
              <button
                type="button"
                className="wb-btn-xs is-green"
                disabled={presetBusy}
                onClick={() => void handleSavePreset()}
              >
                <Bookmark size={10} />
                <span>SAVE</span>
              </button>
            </Tooltip>
            <Tooltip title="Restore Plugin Preset" description="Reload the last saved preset for this plugin">
              <button
                type="button"
                className="wb-btn-xs is-cyan"
                disabled={presetBusy || !hasSavedPreset}
                onClick={() => void handleRestorePreset()}
              >
                <RotateCcw size={10} />
                <span>RESTORE</span>
              </button>
            </Tooltip>
            <Tooltip title="Browse Plugin Shelf" description="Switch to another audio plugin from the studio plugin shelf">
              <button
                type="button"
                className="wb-btn-xs"
                onClick={() => setActiveManifest(null)}
              >
                {shelfCount > 0 ? `SHELF (${shelfCount})` : 'SHELF'}
              </button>
            </Tooltip>
          </div>
        </div>

        {useWebviewUi && hasCustomWebview ? (
          <div ref={webviewHostRef} className="wb-wclap-webview-host" />
        ) : (
          <canvas
            key={`${device.id}-${activeManifest.id}`}
            ref={uiCanvasRef}
            className="wb-wclap-ui-canvas"
            width={380}
            height={86}
          />
        )}

        {readonlyParams.length > 0 && (
          <div className="wb-plugin-readout-row">
            {readonlyParams.map((rp) => (
              <PluginReadoutChip key={rp.key ?? rp.id} instanceId={device.id} param={rp} />
            ))}
          </div>
        )}

        <div className="wb-param-grid-4">
          {visibleWritableParams.map((p) => {
            const key = p.key ?? String(p.id);
            const cur = numParam(device.params, key, p.defaultValue ?? p.default ?? p.min);
            if (p.stepped && Array.isArray(p.labels) && p.labels.length > 0) {
              const activeIdx = Math.max(0, Math.min(p.labels.length - 1, Math.round(cur)));
              const mappedLabels = p.labels.map((lbl) => formatSteppedLabel(lbl, p.labels));
              const pillChars = mappedLabels.reduce((sum, item) => sum + item.short.length, 0);
              const maxShortLen = mappedLabels.reduce((mx, item) => Math.max(mx, item.short.length), 0);
              const needsSelect =
                p.labels.length >= 5 ||
                (p.labels.length >= 3 && (pillChars > 19 || maxShortLen > 8));
              if (needsSelect) {
                return (
                  <div key={key} className="wb-param-stepped">
                    <span className="wb-param-slider-lbl">{p.name.toUpperCase()}</span>
                    <select
                      className="wb-mini-select wb-stepped-select"
                      aria-label={p.name}
                      value={activeIdx}
                      onChange={(e) => {
                        const nextIdx = Number(e.target.value);
                        wclapHost.setParam(device.id, key, nextIdx);
                        onUpdateParams({ [key]: nextIdx });
                      }}
                    >
                      {mappedLabels.map((mapped, idx) => (
                        <option key={p.labels?.[idx] ?? idx} value={idx}>
                          {mapped.full}
                        </option>
                      ))}
                    </select>
                  </div>
                );
              }
              return (
                <div key={key} className="wb-param-stepped">
                  <span className="wb-param-slider-lbl">{p.name.toUpperCase()}</span>
                  <div className="wb-stepped-pills">
                    {mappedLabels.map((mapped, idx) => {
                      const lbl = p.labels?.[idx] ?? String(idx);
                      return (
                        <Tooltip key={lbl} title={`${p.name}: ${mapped.full}`}>
                          <button
                            type="button"
                            className={`wb-preset-pill ${activeIdx === idx ? 'active' : ''}`}
                            onClick={() => {
                              wclapHost.setParam(device.id, key, idx);
                              onUpdateParams({ [key]: idx });
                            }}
                          >
                            {mapped.short}
                          </button>
                        </Tooltip>
                      );
                    })}
                  </div>
                </div>
              );
            }
            return (
              <ParamSlider
                key={key}
                label={p.name.toUpperCase()}
                value={cur}
                min={p.min}
                max={p.max}
                step={p.step ?? (p.max - p.min) / 100}
                defaultValue={p.defaultValue ?? p.default ?? p.min}
                color="var(--accent)"
                trackId={track.id}
                deviceId={device.id}
                paramKey={key}
                midiLearnMode={midiLearnMode}
                format={(v) => formatPluginParamValue(p, v)}
                onChange={(val) => {
                  wclapHost.setParam(device.id, key, val);
                  onUpdateParams({ [key]: val });
                }}
              />
            );
          })}
        </div>
      </div>
    );
  }

  return (
    <PluginShelfBrowser
      compact={isCompactViewport}
      loadingPluginId={loadingPluginId}
      onSelectPlugin={handleLoadPlugin}
    />
  );
};

const CustomDspEditor: React.FC<DeviceEditorProps> = ({
  track,
  device,
  onUpdateDevice,
  onUpdateParams,
}) => {
  const [language, setLanguage] = useState<DslLanguage>(
    (strParam(device.params, 'language', 'script') as DslLanguage) || 'script',
  );
  const [source, setSource] = useState<string>(
    device.source || DSL_TEMPLATES.warmTape.source,
  );
  const [status, setStatus] = useState<{ ok: boolean; text: string }>({
    ok: true,
    text: 'Ready to compile',
  });

  const parsedParams = useMemo(() => parseDslParams(source), [source]);

  const handleCompile = () => {
    try {
      const compiled = compileCustomDsp(source, language);
      const nextParams: Record<string, number | string | boolean> = {
        ...device.params,
        language,
      };
      const numericMap: Record<string, number> = {};
      for (const spec of compiled.params) {
        const cur = numParam(device.params, spec.name, spec.defaultValue);
        nextParams[spec.name] = cur;
        numericMap[spec.name] = cur;
      }
      onUpdateDevice({ source, params: nextParams, enabled: true, bypassed: false });
      dspHost.attachExternalPlugin(track.id, device.id, {
        format: language,
        params: numericMap,
      });
      setStatus({
        ok: true,
        text: `Compiled ${language.toUpperCase()} (${compiled.params.length} params) · Watchdog OK`,
      });
      toast.success(`Custom ${language.toUpperCase()} DSP active`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Compile error';
      setStatus({ ok: false, text: msg });
      toast.error(msg);
    }
  };

  return (
    <div className="wb-dev-body wb-custom-dsp">
      <div className="wb-dev-subbar">
        <div className="wb-pill-strip">
          {(['script', 'faust', 'cmajor'] as const).map((lang) => (
            <button
              key={lang}
              type="button"
              className={`wb-preset-pill ${language === lang ? 'active' : ''}`}
              onClick={() => setLanguage(lang)}
            >
              {lang.toUpperCase()}
            </button>
          ))}
          {Object.entries(DSL_TEMPLATES).map(([key, tpl]) => (
            <button
              key={key}
              type="button"
              className="wb-btn-xs"
              onClick={() => {
                setLanguage(tpl.language);
                setSource(tpl.source);
              }}
            >
              {tpl.name}
            </button>
          ))}
        </div>
        <button type="button" className="wb-btn-xs is-green" onClick={handleCompile}>
          <Play size={10} /> COMPILE &amp; RUN
        </button>
      </div>

      <div className="wb-dsl-split">
        <textarea
          className="wb-dsl-editor"
          value={source}
          onChange={(e) => setSource(e.target.value)}
          spellCheck={false}
          aria-label="Custom DSP code editor"
        />
        <div className="wb-dsl-params">
          <div className="wb-dsl-param-head">
            <Code2 size={11} />
            <span>LIVE PARAMS</span>
          </div>
          {parsedParams.length > 0 ? (
            parsedParams.slice(0, 4).map((p) => (
              <ParamSlider
                key={p.name}
                label={p.name.toUpperCase()}
                value={numParam(device.params, p.name, p.defaultValue)}
                min={p.min}
                max={p.max}
                step={(p.max - p.min) / 100}
                defaultValue={p.defaultValue}
                color="#00ccff"
                onChange={(val) => onUpdateParams({ [p.name]: val })}
              />
            ))
          ) : (
            <ParamSlider
              label="MIX"
              value={numParam(device.params, 'mix', 1)}
              min={0}
              max={1}
              step={0.02}
              defaultValue={1}
              color="#00ccff"
              format={(v) => `${Math.round(v * 100)}%`}
              onChange={(val) => onUpdateParams({ mix: val })}
            />
          )}
          <div className={`wb-dsl-status ${status.ok ? 'is-ok' : 'is-err'}`}>{status.text}</div>
        </div>
      </div>
    </div>
  );
};

export const DeviceEditor: React.FC<DeviceEditorProps> = (props) => {
  const { track, device, onUpdateParams, onOpenStage } = props;
  const tracks = useDawStore((s) => s.tracks);
  const updateTrackBus = useDawStore((s) => s.updateTrackBus);
  const updateTrackSculpt = useDawStore((s) => s.updateTrackSculpt);
  const resetTrackSculpt = useDawStore((s) => s.resetTrackSculpt);
  const updateTrackSpatial = useDawStore((s) => s.updateTrackSpatial);
  const pushHistory = useDawStore((s) => s.pushHistory);
  const [selectedEqBandId, setSelectedEqBandId] = useState<string>('b3');

  const p = device.params;

  if (device.kind === 'sculpt') {
    const sculpt = track.sculpt ?? DEFAULT_WAVE_SCULPT;
    const isActive = !isIdentityWaveSculpt(sculpt);
    const applyPatch = (patch: Partial<typeof DEFAULT_WAVE_SCULPT>) => {
      updateTrackSculpt(track.id, patch);
      onUpdateParams(patch as Record<string, number>);
    };

    return (
      <div data-guide="fx.module.sculpt" className="wb-dev-body wb-dev-sculpt active-module">
        <div className="wb-dev-subbar">
          <div className="wb-pill-strip">
            {SCULPT_PRESETS.map((pr) => (
              <button
                key={pr.id}
                type="button"
                className="wb-preset-pill"
                onClick={() => {
                  if (pr.id === 'flat') {
                    resetTrackSculpt(track.id);
                    onUpdateParams({ crest: 0, texture: 0, drive: 0, fadeIn: 0, fadeOut: 0 });
                  } else {
                    applyPatch({ crest: pr.crest, texture: pr.texture, drive: pr.drive });
                  }
                }}
              >
                {pr.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            data-guide="fx.wave-reset"
            className="wb-btn-xs"
            disabled={!isActive}
            onClick={() => {
              resetTrackSculpt(track.id);
              onUpdateParams({ crest: 0, texture: 0, drive: 0, fadeIn: 0, fadeOut: 0 });
            }}
          >
            <RotateCcw size={10} /> RESET
          </button>
        </div>

        <div className="wb-dev-split-scope">
          <div className="wb-sculpt-scope-lg">
            <SculptScope sculpt={sculpt} />
          </div>
          <div className="wb-param-grid-3">
            <ParamSlider
              label="CREST"
              value={sculpt.crest}
              min={-1}
              max={1}
              step={0.02}
              defaultValue={0}
              color="#00ff41"
              format={(v) => `${v > 0 ? '+' : ''}${Math.round(v * 100)}%`}
              onChange={(v) => applyPatch({ crest: v })}
            />
            <ParamSlider
              label="TEXTURE"
              value={sculpt.texture}
              min={-1}
              max={1}
              step={0.02}
              defaultValue={0}
              color="#00ccff"
              format={(v) => `${v > 0 ? '+' : ''}${Math.round(v * 100)}%`}
              onChange={(v) => applyPatch({ texture: v })}
            />
            <ParamSlider
              label="DRIVE"
              value={sculpt.drive}
              min={0}
              max={1}
              step={0.02}
              defaultValue={0}
              color="#ffb700"
              format={(v) => `${Math.round(v * 100)}%`}
              onChange={(v) => applyPatch({ drive: v })}
            />
            <ParamSlider
              label="FADE IN"
              value={sculpt.fadeIn}
              min={0}
              max={0.45}
              step={0.01}
              defaultValue={0}
              color="#00ccff"
              format={(v) => `${Math.round(v * 100)}%`}
              onChange={(v) => applyPatch({ fadeIn: v })}
            />
            <ParamSlider
              label="FADE OUT"
              value={sculpt.fadeOut}
              min={0}
              max={0.45}
              step={0.01}
              defaultValue={0}
              color="#ff00a0"
              format={(v) => `${Math.round(v * 100)}%`}
              onChange={(v) => applyPatch({ fadeOut: v })}
            />
          </div>
        </div>
      </div>
    );
  }

  if (device.kind === 'eq') {
    const bands = extractEq8Bands(p);
    const activeBand = bands.find((b) => b.id === selectedEqBandId) ?? bands[2];
    const bandNum = Number(activeBand.label) || 3;
    const hpfHz = numParam(p, 'hpfHz', 30);
    const linearPhase = boolParam(p, 'linearPhase', false);

    return (
      <div data-guide="fx.module.eq" className="wb-dev-body wb-dev-eq8 active-module">
        <div className="wb-dev-subbar">
          <div className="wb-pill-strip">
            {Object.entries(EQ8_PRESETS).map(([key, pr]) => (
              <button
                key={key}
                type="button"
                className="wb-preset-pill"
                onClick={() => {
                  pushHistory();
                  const patch: Record<string, number> = { hpfHz: pr.hpfHz };
                  pr.gains.forEach((g, idx) => {
                    patch[`b${idx + 1}Gain`] = g;
                  });
                  onUpdateParams(patch);
                  updateTrackBus(track.id, { hpfHz: pr.hpfHz });
                }}
              >
                {pr.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            className={`wb-btn-xs ${linearPhase ? 'is-green' : ''}`}
            aria-pressed={linearPhase}
            onClick={() => onUpdateParams({ linearPhase: !linearPhase })}
          >
            LINEAR PHASE
          </button>
        </div>

        <div className="wb-eq8-main">
          <div className="wb-spec-box">
            <SpectrumEqCanvas
              bands={bands}
              bypassed={!device.enabled || Boolean(device.bypassed)}
              activeBandId={activeBand.id}
              onSelectBand={(id) => id && setSelectedEqBandId(id)}
              onDragStart={pushHistory}
              onChangeBand={(id, patch) => {
                const idx = Number(id.replace('b', ''));
                if (!idx) return;
                const update: Record<string, number | boolean> = {};
                if (patch.freq !== undefined) update[`b${idx}Freq`] = patch.freq;
                if (patch.gainDb !== undefined) update[`b${idx}Gain`] = patch.gainDb;
                if (patch.q !== undefined) update[`b${idx}Q`] = patch.q;
                onUpdateParams(update);
              }}
            />
          </div>

          <div className="wb-eq8-side">
            <div className="wb-eq8-band-tabs">
              {bands.map((b) => (
                <button
                  key={b.id}
                  type="button"
                  className={`wb-eq8-band-tab ${b.id === activeBand.id ? 'active' : ''}`}
                  onClick={() => setSelectedEqBandId(b.id)}
                >
                  {b.label}
                </button>
              ))}
            </div>
            <ParamSlider
              label={`B${bandNum} FREQ`}
              value={activeBand.freq}
              min={20}
              max={18000}
              step={10}
              defaultValue={EQ8_DEFAULTS[bandNum - 1]?.freq ?? 1000}
              color="#00ccff"
              format={(v) => (v >= 1000 ? `${(v / 1000).toFixed(1)}kHz` : `${Math.round(v)}Hz`)}
              onChange={(v) => onUpdateParams({ [`b${bandNum}Freq`]: v })}
            />
            <ParamSlider
              label={`B${bandNum} GAIN`}
              value={activeBand.gainDb}
              min={-12}
              max={12}
              step={0.1}
              defaultValue={0}
              color="#00ff41"
              format={(v) => `${v > 0 ? '+' : ''}${v.toFixed(1)}dB`}
              onChange={(v) => onUpdateParams({ [`b${bandNum}Gain`]: v })}
            />
            <ParamSlider
              label={`B${bandNum} Q`}
              value={activeBand.q}
              min={0.3}
              max={12}
              step={0.1}
              defaultValue={1.0}
              color="#ffb700"
              format={(v) => v.toFixed(1)}
              onChange={(v) => onUpdateParams({ [`b${bandNum}Q`]: v })}
            />
            <ParamSlider
              label="HPF"
              value={hpfHz}
              min={20}
              max={400}
              step={5}
              defaultValue={30}
              color="#ff00a0"
              format={(v) => `${Math.round(v)}Hz`}
              onChange={(v) => {
                onUpdateParams({ hpfHz: v });
                updateTrackBus(track.id, { hpfHz: v });
              }}
            />
          </div>
        </div>
      </div>
    );
  }

  if (device.kind === 'comp') {
    const mode = strParam(p, 'mode', 'vca');
    const threshold = numParam(p, 'threshold', -18);
    const ratio = numParam(p, 'ratio', 3.5);
    const attackMs = numParam(p, 'attackMs', 10);
    const releaseMs = numParam(p, 'releaseMs', 120);
    const knee = numParam(p, 'knee', 6);
    const makeupDb = numParam(p, 'makeupDb', 0);
    const mix = numParam(p, 'mix', 1);
    const bus = track.bus ?? DEFAULT_BUS;
    const keyCandidates = tracks.filter((t) => t.id !== track.id);

    return (
      <div data-guide="fx.module.compressor" className="wb-dev-body wb-dev-comp active-module">
        <div className="wb-dev-subbar">
          <div className="wb-pill-strip">
            {(['vca', 'fet', 'opto', 'bus'] as const).map((m) => (
              <button
                key={m}
                type="button"
                className={`wb-preset-pill ${mode === m ? 'active' : ''}`}
                onClick={() => onUpdateParams({ mode: m })}
              >
                {m.toUpperCase()}
              </button>
            ))}
          </div>
          <label className="wb-inline-select-lbl">
            <span>SC KEY</span>
            <select
              className="wb-mini-select"
              value={bus.sidechainSource ?? ''}
              onChange={(e) => {
                const src = e.target.value || null;
                updateTrackBus(track.id, { sidechainSource: src });
                onUpdateParams({ useSidechain: Boolean(src) });
              }}
            >
              <option value="">INT</option>
              {keyCandidates.map((kt) => (
                <option key={kt.id} value={kt.id}>
                  {formatTrackBadgeCode(kt)} · {kt.name}
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className="wb-dev-split-scope">
          <div className="wb-comp-curve-box">
            <CompTransferCanvas threshold={threshold} ratio={ratio} knee={knee} trackId={track.id} />
          </div>
          <div className="wb-param-grid-3">
            <ParamSlider label="THRESH" value={threshold} min={-48} max={0} step={0.5} defaultValue={-18} color="#00ccff" format={(v) => `${v.toFixed(1)}dB`} onChange={(v) => onUpdateParams({ threshold: v })} />
            <ParamSlider label="RATIO" value={ratio} min={1} max={20} step={0.5} defaultValue={3.5} color="#00ff41" format={(v) => `${v.toFixed(1)}:1`} onChange={(v) => onUpdateParams({ ratio: v })} />
            <ParamSlider label="ATTACK" value={attackMs} min={0.5} max={100} step={0.5} defaultValue={10} color="#ffb700" format={(v) => `${v.toFixed(1)}ms`} onChange={(v) => onUpdateParams({ attackMs: v })} />
            <ParamSlider label="RELEASE" value={releaseMs} min={10} max={1000} step={10} defaultValue={120} color="#ffb700" format={(v) => `${Math.round(v)}ms`} onChange={(v) => onUpdateParams({ releaseMs: v })} />
            <ParamSlider label="MAKEUP" value={makeupDb} min={-6} max={18} step={0.5} defaultValue={0} color="#ff00a0" format={(v) => `${v > 0 ? '+' : ''}${v.toFixed(1)}dB`} onChange={(v) => onUpdateParams({ makeupDb: v })} />
            <ParamSlider label="MIX" value={mix} min={0} max={1} step={0.02} defaultValue={1} color="#00ccff" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ mix: v })} />
          </div>
        </div>
      </div>
    );
  }

  if (device.kind === 'limiter') {
    return (
      <div className="wb-dev-body active-module">
        <div className="wb-param-grid-4">
          <ParamSlider label="CEILING" value={numParam(p, 'ceilingDb', -1)} min={-6} max={0} step={0.1} defaultValue={-1} color="#ffb700" format={(v) => `${v.toFixed(1)}dBTP`} onChange={(v) => onUpdateParams({ ceilingDb: v })} />
          <ParamSlider label="DRIVE" value={numParam(p, 'driveDb', 0)} min={-6} max={18} step={0.2} defaultValue={0} color="#ff00a0" format={(v) => `${v > 0 ? '+' : ''}${v.toFixed(1)}dB`} onChange={(v) => onUpdateParams({ driveDb: v })} />
          <ParamSlider label="RELEASE" value={numParam(p, 'releaseMs', 80)} min={10} max={500} step={5} defaultValue={80} color="#00ccff" format={(v) => `${Math.round(v)}ms`} onChange={(v) => onUpdateParams({ releaseMs: v })} />
          <ParamSlider label="TARGET" value={numParam(p, 'lufsTarget', -14)} min={-24} max={-6} step={0.5} defaultValue={-14} color="#00ff41" format={(v) => `${v.toFixed(1)} LUFS`} onChange={(v) => onUpdateParams({ lufsTarget: v })} />
        </div>
      </div>
    );
  }

  if (device.kind === 'reverb') {
    const freeze = boolParam(p, 'freeze', false);
    return (
      <div data-guide="fx.module.reverb" className="wb-dev-body active-module">
        <div className="wb-dev-subbar">
          <span className="wb-muted-tag">HALL REVERB</span>
          <button
            type="button"
            className={`wb-btn-xs ${freeze ? 'is-cyan' : ''}`}
            aria-pressed={freeze}
            onClick={() => onUpdateParams({ freeze: !freeze })}
          >
            FREEZE {freeze ? 'ON' : 'OFF'}
          </button>
        </div>
        <div className="wb-param-grid-4">
          <ParamSlider label="DECAY" value={numParam(p, 'decay', 2.2)} min={0.2} max={14} step={0.1} defaultValue={2.2} color="#00ccff" format={(v) => `${v.toFixed(1)}s`} onChange={(v) => onUpdateParams({ decay: v })} />
          <ParamSlider label="PRE-DELAY" value={numParam(p, 'predelayMs', 18)} min={0} max={160} step={1} defaultValue={18} color="#00ff41" format={(v) => `${Math.round(v)}ms`} onChange={(v) => onUpdateParams({ predelayMs: v })} />
          <ParamSlider label="SIZE" value={numParam(p, 'size', 0.65)} min={0.2} max={1.5} step={0.02} defaultValue={0.65} color="#ffb700" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ size: v })} />
          <ParamSlider label="DAMPING" value={numParam(p, 'damping', 0.35)} min={0} max={1} step={0.02} defaultValue={0.35} color="#ff00a0" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ damping: v })} />
          <ParamSlider label="WIDTH" value={numParam(p, 'width', 1)} min={0} max={2} step={0.05} defaultValue={1} color="#00ccff" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ width: v })} />
          <ParamSlider label="SHIMMER" value={numParam(p, 'shimmer', 0)} min={0} max={1} step={0.02} defaultValue={0} color="#a855f7" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ shimmer: v })} />
          <ParamSlider label="DUCK" value={numParam(p, 'duck', 0)} min={0} max={1} step={0.02} defaultValue={0} color="#ffb700" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ duck: v })} />
          <ParamSlider label="WET" value={numParam(p, 'wet', 0.28)} min={0} max={1} step={0.02} defaultValue={0.28} color="#00ff41" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ wet: v })} />
        </div>
      </div>
    );
  }

  if (device.kind === 'delay') {
    const sync = boolParam(p, 'sync', true);
    const pingPong = boolParam(p, 'pingPong', true);
    const division = strParam(p, 'division', '1/8');
    return (
      <div data-guide="fx.module.delay" className="wb-dev-body active-module">
        <div className="wb-dev-subbar">
          <div className="wb-pill-strip">
            {(['1/4', '1/8', '1/8d', '1/16', '1/2'] as const).map((div) => (
              <button
                key={div}
                type="button"
                className={`wb-preset-pill ${division === div ? 'active' : ''}`}
                onClick={() => onUpdateParams({ division: div, sync: true })}
              >
                {div}
              </button>
            ))}
          </div>
          <div className="wb-pill-strip">
            <button type="button" className={`wb-btn-xs ${sync ? 'is-green' : ''}`} onClick={() => onUpdateParams({ sync: !sync })}>SYNC</button>
            <button type="button" className={`wb-btn-xs ${pingPong ? 'is-cyan' : ''}`} onClick={() => onUpdateParams({ pingPong: !pingPong })}>PING-PONG</button>
          </div>
        </div>
        <div className="wb-param-grid-4">
          <ParamSlider label="TIME" value={numParam(p, 'timeMs', 350)} min={20} max={1500} step={5} defaultValue={350} color="#00ccff" format={(v) => `${Math.round(v)}ms`} onChange={(v) => onUpdateParams({ timeMs: v, sync: false })} />
          <ParamSlider label="FEEDBACK" value={numParam(p, 'feedback', 0.38)} min={0} max={0.95} step={0.02} defaultValue={0.38} color="#ffb700" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ feedback: v })} />
          <ParamSlider label="COLOR LPF" value={numParam(p, 'filterHz', 6500)} min={600} max={16000} step={100} defaultValue={6500} color="#ff00a0" format={(v) => `${(v / 1000).toFixed(1)}kHz`} onChange={(v) => onUpdateParams({ filterHz: v })} />
          <ParamSlider label="WET" value={numParam(p, 'wet', 0.24)} min={0} max={1} step={0.02} defaultValue={0.24} color="#00ff41" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ wet: v })} />
        </div>
      </div>
    );
  }

  if (device.kind === 'saturator') {
    const mode = strParam(p, 'mode', 'tape');
    const drive = numParam(p, 'drive', 0.25);
    const bias = numParam(p, 'bias', 0);
    return (
      <div data-guide="fx.module.distortion" className="wb-dev-body active-module">
        <div className="wb-dev-subbar">
          <div className="wb-pill-strip">
            {(['tape', 'tube', 'soft', 'fold', 'diode', 'bitcrush'] as const).map((m) => (
              <button
                key={m}
                type="button"
                className={`wb-preset-pill ${mode === m ? 'active' : ''}`}
                onClick={() => onUpdateParams({ mode: m })}
              >
                {m.toUpperCase()}
              </button>
            ))}
          </div>
        </div>
        <div className="wb-dev-split-scope">
          <div className="wb-comp-curve-box">
            <SaturatorCurveCanvas drive={drive} mode={mode} bias={bias} />
          </div>
          <div className="wb-param-grid-3">
            <ParamSlider label="DRIVE" value={drive} min={0} max={1} step={0.02} defaultValue={0.25} color="#ff00a0" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ drive: v })} />
            <ParamSlider label="BIAS" value={bias} min={-0.5} max={0.5} step={0.02} defaultValue={0} color="#ffb700" format={(v) => v.toFixed(2)} onChange={(v) => onUpdateParams({ bias: v })} />
            <ParamSlider label="TONE" value={numParam(p, 'tone', 0.5)} min={0} max={1} step={0.02} defaultValue={0.5} color="#00ccff" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ tone: v })} />
            <ParamSlider label="OUTPUT" value={numParam(p, 'outputDb', 0)} min={-12} max={12} step={0.5} defaultValue={0} color="#00ff41" format={(v) => `${v > 0 ? '+' : ''}${v.toFixed(1)}dB`} onChange={(v) => onUpdateParams({ outputDb: v })} />
            <ParamSlider label="MIX" value={numParam(p, 'wet', 1)} min={0} max={1} step={0.02} defaultValue={1} color="#00ccff" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ wet: v })} />
          </div>
        </div>
      </div>
    );
  }

  if (device.kind === 'filter') {
    const mode = strParam(p, 'mode', 'lowpass');
    return (
      <div data-guide="fx.module.filter" className="wb-dev-body active-module">
        <div className="wb-dev-subbar">
          <div className="dsp-filter-selector wb-pill-strip">
            {(['lowpass', 'highpass', 'bandpass', 'notch'] as const).map((m) => (
              <button
                key={m}
                type="button"
                className={`wb-preset-pill ${mode === m ? 'active transport-btn-active' : ''}`}
                onClick={() => onUpdateParams({ mode: m })}
              >
                {m.toUpperCase()}
              </button>
            ))}
          </div>
        </div>
        <div className="wb-param-grid-4">
          <ParamSlider label="CUTOFF" value={numParam(p, 'cutoff', 4200)} min={40} max={20000} step={20} defaultValue={4200} color="#00ccff" format={(v) => (v >= 1000 ? `${(v / 1000).toFixed(1)}kHz` : `${Math.round(v)}Hz`)} onChange={(v) => onUpdateParams({ cutoff: v })} />
          <ParamSlider label="RESONANCE" value={numParam(p, 'resonance', 1)} min={0.3} max={16} step={0.1} defaultValue={1} color="#ff00a0" format={(v) => `${v.toFixed(1)}Q`} onChange={(v) => onUpdateParams({ resonance: v })} />
          <ParamSlider label="DRIVE" value={numParam(p, 'drive', 0)} min={0} max={1} step={0.02} defaultValue={0} color="#ffb700" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ drive: v })} />
          <ParamSlider label="MIX" value={numParam(p, 'wet', 1)} min={0} max={1} step={0.02} defaultValue={1} color="#00ff41" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ wet: v })} />
        </div>
      </div>
    );
  }

  if (device.kind === 'pitch') {
    return (
      <div className="wb-dev-body active-module">
        <div className="wb-param-grid-4">
          <ParamSlider label="SEMITONES" value={numParam(p, 'semitones', 0)} min={-12} max={12} step={1} defaultValue={0} color="#00ff41" format={(v) => `${v > 0 ? '+' : ''}${Math.round(v)} st`} onChange={(v) => onUpdateParams({ semitones: v })} />
          <ParamSlider label="FINE CENTS" value={numParam(p, 'cents', 0)} min={-100} max={100} step={1} defaultValue={0} color="#00ccff" format={(v) => `${v > 0 ? '+' : ''}${Math.round(v)} ct`} onChange={(v) => onUpdateParams({ cents: v })} />
          <ParamSlider label="FORMANT" value={numParam(p, 'formant', 0)} min={-12} max={12} step={0.5} defaultValue={0} color="#ff00a0" format={(v) => `${v > 0 ? '+' : ''}${v.toFixed(1)} st`} onChange={(v) => onUpdateParams({ formant: v })} />
          <ParamSlider
            label="TIME STRETCH"
            value={numParam(p, 'stretch', 1)}
            min={0.5}
            max={2}
            step={0.05}
            defaultValue={1}
            color="#ffb700"
            format={(v) => `${v.toFixed(2)}×`}
            onChange={(v) => {
              onUpdateParams({ stretch: v });
              void dawEngine.applyTrackTimeStretch(track.id, v).catch((err) => {
                toast.error(err instanceof Error ? err.message : 'Clip stretch failed');
              });
            }}
          />
        </div>
      </div>
    );
  }

  if (device.kind === 'modulator') {
    const mode = strParam(p, 'mode', 'chorus');
    const shape = strParam(p, 'shape', 'sine');
    return (
      <div data-guide="fx.module.chorus" className="wb-dev-body active-module">
        <div className="wb-dev-subbar">
          <div className="wb-pill-strip">
            {(['chorus', 'flanger', 'phaser', 'tremolo', 'autopan', 'lfo'] as const).map((m) => (
              <button key={m} type="button" className={`wb-preset-pill ${mode === m ? 'active' : ''}`} onClick={() => onUpdateParams({ mode: m })}>
                {m.toUpperCase()}
              </button>
            ))}
          </div>
          <div className="wb-pill-strip">
            {(['sine', 'triangle', 'saw', 'square'] as const).map((s) => (
              <button key={s} type="button" className={`wb-btn-xs ${shape === s ? 'is-cyan' : ''}`} onClick={() => onUpdateParams({ shape: s })}>
                {s.slice(0, 3).toUpperCase()}
              </button>
            ))}
          </div>
        </div>
        <div className="wb-param-grid-4">
          <ParamSlider label="RATE" value={numParam(p, 'rateHz', 1.5)} min={0.05} max={14} step={0.05} defaultValue={1.5} color="#00ccff" format={(v) => `${v.toFixed(2)}Hz`} onChange={(v) => onUpdateParams({ rateHz: v })} />
          <ParamSlider label="DEPTH" value={numParam(p, 'depth', 0.5)} min={0} max={1} step={0.02} defaultValue={0.5} color="#00ff41" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ depth: v })} />
          <ParamSlider label="PHASE" value={numParam(p, 'phase', 0)} min={0} max={360} step={5} defaultValue={0} color="#ffb700" format={(v) => `${Math.round(v)}°`} onChange={(v) => onUpdateParams({ phase: v })} />
          <ParamSlider label="MIX" value={numParam(p, 'wet', 0.5)} min={0} max={1} step={0.02} defaultValue={0.5} color="#ff00a0" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ wet: v })} />
        </div>
      </div>
    );
  }

  if (device.kind === 'spatial') {
    const sp = track.spatial ?? DEFAULT_SPATIAL;
    const syncSpatial = (patch: Partial<typeof DEFAULT_SPATIAL>) => {
      updateTrackSpatial(track.id, { ...patch, enabled: true });
      onUpdateParams(patch as Record<string, number | boolean>);
    };
    return (
      <div data-guide="fx.module.spatial" className="wb-dev-body active-module">
        <div className="wb-dev-subbar">
          <span className="wb-muted-tag">HRTF 3D BINAURAL PANNER</span>
          {onOpenStage && (
            <button type="button" className="wb-btn-xs is-cyan" onClick={onOpenStage}>
              <Sparkles size={10} /> OPEN 3D STAGE
            </button>
          )}
        </div>
        <div className="wb-param-grid-4">
          <ParamSlider label="AZIMUTH" value={sp.azimuth} min={-180} max={180} step={1} defaultValue={0} color="#00ccff" format={(v) => `${Math.round(v)}°`} onChange={(v) => syncSpatial({ azimuth: v })} />
          <ParamSlider label="ELEVATION" value={sp.elevation} min={-90} max={90} step={1} defaultValue={0} color="#00ff41" format={(v) => `${Math.round(v)}°`} onChange={(v) => syncSpatial({ elevation: v })} />
          <ParamSlider label="DISTANCE" value={sp.distance} min={0.2} max={8} step={0.1} defaultValue={1} color="#ffb700" format={(v) => `${v.toFixed(1)}m`} onChange={(v) => syncSpatial({ distance: v })} />
          <ParamSlider label="ROOM SIZE" value={sp.roomSize} min={0} max={1} step={0.02} defaultValue={0.35} color="#ff00a0" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => syncSpatial({ roomSize: v })} />
        </div>
      </div>
    );
  }

  if (device.kind === 'synth') {
    const wave = strParam(p, 'waveform', 'sawtooth');
    return (
      <div className="wb-dev-body active-module">
        <div className="wb-dev-subbar">
          <div className="wb-pill-strip">
            {(['sawtooth', 'square', 'triangle', 'sine', 'supersaw', 'rhodes'] as const).map((w) => (
              <button key={w} type="button" className={`wb-preset-pill ${wave === w ? 'active' : ''}`} onClick={() => onUpdateParams({ waveform: w })}>
                {w.toUpperCase()}
              </button>
            ))}
          </div>
        </div>
        <div className="wb-param-grid-4">
          <ParamSlider label="CUTOFF" value={numParam(p, 'cutoff', 4200)} min={80} max={18000} step={40} defaultValue={4200} color="#00ccff" format={(v) => `${(v / 1000).toFixed(1)}kHz`} onChange={(v) => onUpdateParams({ cutoff: v })} />
          <ParamSlider label="RES" value={numParam(p, 'resonance', 1.2)} min={0.4} max={12} step={0.1} defaultValue={1.2} color="#ff00a0" format={(v) => `${v.toFixed(1)}Q`} onChange={(v) => onUpdateParams({ resonance: v })} />
          <ParamSlider label="ATTACK" value={numParam(p, 'attack', 0.015)} min={0.001} max={1} step={0.005} defaultValue={0.015} color="#00ff41" format={(v) => `${Math.round(v * 1000)}ms`} onChange={(v) => onUpdateParams({ attack: v })} />
          <ParamSlider label="RELEASE" value={numParam(p, 'release', 0.35)} min={0.01} max={3} step={0.02} defaultValue={0.35} color="#ffb700" format={(v) => `${v.toFixed(2)}s`} onChange={(v) => onUpdateParams({ release: v })} />
          <ParamSlider label="DECAY" value={numParam(p, 'decay', 0.2)} min={0.01} max={2} step={0.02} defaultValue={0.2} color="#00ff41" format={(v) => `${v.toFixed(2)}s`} onChange={(v) => onUpdateParams({ decay: v })} />
          <ParamSlider label="SUSTAIN" value={numParam(p, 'sustain', 0.6)} min={0} max={1} step={0.02} defaultValue={0.6} color="#00ccff" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ sustain: v })} />
          <ParamSlider label="DETUNE" value={numParam(p, 'detune', 8)} min={0} max={50} step={1} defaultValue={8} color="#a855f7" format={(v) => `${Math.round(v)}ct`} onChange={(v) => onUpdateParams({ detune: v })} />
          <ParamSlider label="SUB" value={numParam(p, 'subLevel', 0.2)} min={0} max={1} step={0.02} defaultValue={0.2} color="#ffb700" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ subLevel: v })} />
        </div>
      </div>
    );
  }

  if (device.kind === 'wclap') {
    return <WclapHubEditor {...props} />;
  }

  if (device.kind === 'custom') {
    return <CustomDspEditor {...props} />;
  }

  // Fallback for drums/sampler device slots
  return (
    <div className="wb-dev-body active-module">
      <div className="wb-param-grid-4">
        {Object.entries(p)
          .filter(([, v]) => typeof v === 'number')
          .slice(0, 8)
          .map(([k, v]) => (
            <ParamSlider
              key={k}
              label={k.toUpperCase()}
              value={v as number}
              min={0}
              max={Math.max(1, (v as number) * 2)}
              step={0.05}
              color="#00ff41"
              onChange={(val) => onUpdateParams({ [k]: val })}
            />
          ))}
      </div>
    </div>
  );
};

export const SplitFxDeck: React.FC<{ track: DAWTrack }> = ({ track }) => {
  const addTrackDevice = useDawStore((s) => s.addTrackDevice);
  const updateTrackDevice = useDawStore((s) => s.updateTrackDevice);
  const updateTrackSculpt = useDawStore((s) => s.updateTrackSculpt);
  const updateTrackBus = useDawStore((s) => s.updateTrackBus);
  const pushHistory = useDawStore((s) => s.pushHistory);

  const code = formatTrackBadgeCode(track);
  const eqDev = (track.devices ?? []).find((d) => d.kind === 'eq');
  const eqBands = useMemo(
    () => (eqDev ? extractEq8Bands(eqDev.params) : EQ8_DEFAULTS.map((d) => ({
      id: `b${d.idx}`,
      label: String(d.idx),
      type: d.type,
      freq: d.freq,
      gainDb: 0,
      q: d.q,
      enabled: true,
    }))),
    [eqDev],
  );
  const hpfHz = eqDev ? numParam(eqDev.params, 'hpfHz', track.bus?.hpfHz ?? 30) : (track.bus?.hpfHz ?? 30);
  const sculpt = track.sculpt ?? DEFAULT_WAVE_SCULPT;

  const ensureEqDevice = () => eqDev ?? addTrackDevice(track.id, 'eq');

  const handleEqBandChange = (bandId: string, patch: Partial<EqBand>) => {
    const dev = ensureEqDevice();
    const idx = Number(bandId.replace('b', ''));
    if (!idx) return;
    const params: Record<string, number> = {};
    if (patch.freq !== undefined) params[`b${idx}Freq`] = patch.freq;
    if (patch.gainDb !== undefined) params[`b${idx}Gain`] = patch.gainDb;
    if (patch.q !== undefined) params[`b${idx}Q`] = patch.q;
    updateTrackDevice(track.id, dev.id, { enabled: true, bypassed: false, params });
  };

  const handleApplyAiryLead = () => {
    const dev = ensureEqDevice();
    const pr = EQ8_PRESETS.airyLead;
    const params: Record<string, number> = { hpfHz: pr.hpfHz };
    pr.gains.forEach((g, idx) => {
      params[`b${idx + 1}Gain`] = g;
    });
    pushHistory();
    updateTrackDevice(track.id, dev.id, { enabled: true, bypassed: false, preset: 'AIRY LEAD', params });
    updateTrackBus(track.id, { hpfHz: pr.hpfHz });
  };

  const mudGain = eqBands[2]?.gainDb ?? 0;
  const presGain = eqBands[5]?.gainDb ?? 0;
  const airGain = eqBands[7]?.gainDb ?? 0;

  const SPLIT_HPF_STEPS = [30, 65, 95, 130, 180] as const;

  const cycleSplitHpf = () => {
    const dev = ensureEqDevice();
    const curIdx = SPLIT_HPF_STEPS.findIndex((hz) => hz >= hpfHz);
    const nextHz = SPLIT_HPF_STEPS[(curIdx + 1) % SPLIT_HPF_STEPS.length];
    pushHistory();
    updateTrackDevice(track.id, dev.id, { enabled: true, bypassed: false, params: { hpfHz: nextHz } });
    updateTrackBus(track.id, { hpfHz: nextHz });
  };

  const nudgeSplitBand = (bandId: string, curGain: number, delta: number) => {
    const next = Math.max(-12, Math.min(12, Number((curGain + delta).toFixed(1))));
    pushHistory();
    handleEqBandChange(bandId, { gainDb: next });
  };

  return (
    <div className="wb-split-fx-col">
      {/* 8-Band EQ Card */}
      <div className="wb-split-card is-eq">
        <div className="wb-micro-title">
          <span className="is-cyan">● 8-BAND EQ · {code}</span>
          <div className="wb-micro-actions">
            <button type="button" className="wb-btn-xs is-cyan" onClick={handleApplyAiryLead}>
              {eqDev?.preset || 'AIRY LEAD'}
            </button>
            <button
              type="button"
              className={`wb-btn-xs ${eqDev && eqDev.enabled && !eqDev.bypassed ? 'is-green' : ''}`}
              onClick={() => {
                const dev = ensureEqDevice();
                updateTrackDevice(track.id, dev.id, { bypassed: !dev.bypassed });
              }}
            >
              {eqDev && !eqDev.bypassed ? 'ON' : 'BYP'}
            </button>
          </div>
        </div>
        <div className="wb-split-eq-canvas">
          <SpectrumEqCanvas
            bands={eqBands}
            compact
            bypassed={Boolean(eqDev?.bypassed)}
            onDragStart={pushHistory}
            onChangeBand={handleEqBandChange}
          />
        </div>
        <div className="wb-eq8-chips">
          <button
            type="button"
            className="wb-eq8-chip"
            title="Click to cycle HPF cutoff"
            onClick={cycleSplitHpf}
          >
            <span className="k">HPF</span>
            <span className="v is-green">{Math.round(hpfHz)}Hz</span>
          </button>
          <button
            type="button"
            className="wb-eq8-chip"
            title="Click +0.5 dB · Shift-click -0.5 dB · Double-click flat"
            onClick={(e) => nudgeSplitBand('b3', mudGain, e.shiftKey ? -0.5 : 0.5)}
            onDoubleClick={() => handleEqBandChange('b3', { gainDb: 0 })}
          >
            <span className="k">MUD</span>
            <span className="v is-cyan">{mudGain > 0 ? `+${mudGain.toFixed(1)}` : mudGain.toFixed(1)}dB</span>
          </button>
          <button
            type="button"
            className="wb-eq8-chip"
            title="Click +0.5 dB · Shift-click -0.5 dB · Double-click flat"
            onClick={(e) => nudgeSplitBand('b6', presGain, e.shiftKey ? -0.5 : 0.5)}
            onDoubleClick={() => handleEqBandChange('b6', { gainDb: 0 })}
          >
            <span className="k">PRES</span>
            <span className="v is-amber">{presGain > 0 ? `+${presGain.toFixed(1)}` : presGain.toFixed(1)}dB</span>
          </button>
          <button
            type="button"
            className="wb-eq8-chip"
            title="Click +0.5 dB · Shift-click -0.5 dB · Double-click flat"
            onClick={(e) => nudgeSplitBand('b8', airGain, e.shiftKey ? -0.5 : 0.5)}
            onDoubleClick={() => handleEqBandChange('b8', { gainDb: 0 })}
          >
            <span className="k">AIR</span>
            <span className="v is-magenta">{airGain > 0 ? `+${airGain.toFixed(1)}` : airGain.toFixed(1)}dB</span>
          </button>
        </div>
      </div>

      {/* Wave Sculpt Card */}
      <div className="wb-split-card is-sculpt">
        <div className="wb-micro-title">
          <span className="is-green">● SCULPT · {code}</span>
          <div className="wb-micro-actions">
            {(['punch', 'crisp', 'warm'] as const).map((pid) => {
              const pr = SCULPT_PRESETS.find((x) => x.id === pid)!;
              const active =
                Math.abs(sculpt.crest - pr.crest) < 0.03 &&
                Math.abs(sculpt.texture - pr.texture) < 0.03;
              return (
                <button
                  key={pid}
                  type="button"
                  className={`wb-preset-pill ${active ? 'active' : ''}`}
                  onClick={() =>
                    updateTrackSculpt(track.id, {
                      ...createDefaultWaveSculpt(),
                      crest: pr.crest,
                      texture: pr.texture,
                      drive: pr.drive,
                    })
                  }
                >
                  {pr.label}
                </button>
              );
            })}
          </div>
        </div>
        <div className="wb-split-sculpt-row">
          <div className="wb-sculpt-scope">
            <SculptScope sculpt={sculpt} />
          </div>
          <div className="wb-split-sculpt-sliders">
            <ParamSlider
              label="CREST"
              value={sculpt.crest}
              min={-1}
              max={1}
              step={0.02}
              defaultValue={0}
              color="#00ff41"
              format={(v) => `${v > 0 ? '+' : ''}${Math.round(v * 100)}%`}
              onChange={(v) => updateTrackSculpt(track.id, { crest: v })}
            />
            <ParamSlider
              label="TEXTR"
              value={sculpt.texture}
              min={-1}
              max={1}
              step={0.02}
              defaultValue={0}
              color="#00ccff"
              format={(v) => `${v > 0 ? '+' : ''}${Math.round(v * 100)}%`}
              onChange={(v) => updateTrackSculpt(track.id, { texture: v })}
            />
            <ParamSlider
              label="DRIVE"
              value={sculpt.drive}
              min={0}
              max={1}
              step={0.02}
              defaultValue={0}
              color="#ffb700"
              format={(v) => `+${Math.round(v * 100)}%`}
              onChange={(v) => updateTrackSculpt(track.id, { drive: v })}
            />
          </div>
        </div>
      </div>
    </div>
  );
};

export const DEVICE_CATALOG: ReadonlyArray<{
  kind: DeviceKind;
  short: string;
  name: string;
  desc: string;
  accent?: boolean;
}> = [
  { kind: 'sculpt', short: 'WAV', name: 'Wave Sculpt', desc: 'Crest, texture, drive & fades' },
  { kind: 'eq', short: 'EQ8', name: '8-Band EQ', desc: 'Interactive FFT parametric EQ' },
  { kind: 'comp', short: 'CMP', name: 'Compressor', desc: 'VCA/FET/Opto + sidechain key' },
  { kind: 'limiter', short: 'LIM', name: 'Limiter', desc: '4× true-peak mastering limiter' },
  { kind: 'reverb', short: 'REV', name: 'Reverb', desc: 'FDN hall, shimmer & freeze' },
  { kind: 'delay', short: 'DLY', name: 'Delay', desc: 'Tempo-synced stereo ping-pong' },
  { kind: 'saturator', short: 'SAT', name: 'Saturator', desc: 'Tape, tube & fold harmonics' },
  { kind: 'filter', short: 'FLT', name: 'Filter', desc: 'LPF, HPF, BPF & notch' },
  { kind: 'pitch', short: 'PIT', name: 'Pitch', desc: 'Semitone, formant & stretch' },
  { kind: 'modulator', short: 'MOD', name: 'Modulator', desc: 'Chorus, flanger, phaser, LFO' },
  { kind: 'wclap', short: 'HUB', name: 'Plugins Hub', desc: 'Open WebCLAP plugin shelf', accent: true },
  { kind: 'custom', short: 'DSP', name: 'Custom DSP', desc: 'Faust, Cmajor & script FX', accent: true },
];
