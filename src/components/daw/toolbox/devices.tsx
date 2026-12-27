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
import { updateScopedDeviceParams } from '@/lib/daw/store/scope';
import { readScopedDevice } from '@/lib/daw/window';
import { dawEngine } from '@/lib/daw/engine';
import {
  DELAY_DIV_MAP,
  collectEqInstanceList,
  dspHost,
  getDeviceParamRange,
  normalizeDeviceParam,
} from '@/lib/daw/host';
import { applyIrToDevice, decodeIrFile } from '@/lib/daw/ir';
import { bindWheel } from '@/lib/dom/wheel';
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
import { isAllowedWebviewUrl, mountPluginWebview, type PluginWebviewBridge } from '@/lib/daw/plugins';
import { analyzeReferenceMetrics, LTAS_31_CENTERS_HZ } from '@/lib/daw/match';
import { formatTrackBadgeCode } from '@/lib/daw/palette';
import { useMobile } from '@/hooks/use-viewport';
import { colorAlpha, readPluginPalette } from '@/components/daw/theme';
import { Tooltip } from '@/components/ui/tooltip';
import { ensureMasterChainDevices, getMasterEqDevice } from './chain';
import { SculptScope, SpectrumEqCanvas } from './master';
import { requestInstrumentModal } from './shared';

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

const EQ24_EXTRA_FREQS: readonly number[] = [
  35, 85, 120, 220, 480, 680, 1250, 1650,
  2900, 3600, 6000, 7200, 9800, 11000, 14000, 16500,
];

const EQ24_DEFAULTS: ReadonlyArray<{ idx: number; id: string; label: string; freq: number; type: EqBand['type']; q: number; defaultEnabled: boolean }> = [
  ...EQ8_DEFAULTS.map((d) => ({ ...d, defaultEnabled: true })),
  ...EQ24_EXTRA_FREQS.map((freq, i) => ({
    idx: 9 + i,
    id: `b${9 + i}`,
    label: `B${9 + i}`,
    freq,
    type: 'peaking' as EqBand['type'],
    q: 1.4,
    defaultEnabled: false,
  })),
];

const EQ_PHASE_MODES: ReadonlyArray<{ id: 'minimum' | 'linear' | 'natural'; label: string; desc: string }> = [
  { id: 'minimum', label: 'MIN', desc: 'Zero-latency minimum-phase EQ' },
  { id: 'linear', label: 'LIN', desc: 'Linear-phase EQ with zero phase shift' },
  { id: 'natural', label: 'NAT', desc: 'Natural analog-matched phase response' },
];

const EQ_SLOPE_OPTIONS: ReadonlyArray<{ id: string; label: string }> = [
  { id: '6db', label: '6 dB' },
  { id: '12db', label: '12 dB' },
  { id: '18db', label: '18 dB' },
  { id: '24db', label: '24 dB' },
  { id: '36db', label: '36 dB' },
  { id: '48db', label: '48 dB' },
  { id: '72db', label: '72 dB' },
  { id: '96db', label: '96 dB' },
  { id: 'brickwall', label: 'Brick' },
];

const SIDECHAIN_WCLAP_IDS = new Set<string>([
  'space.rawchunks.deess',
  'space.rawchunks.sculptor',
  'space.rawchunks.align',
  'space.rawchunks.phase',
  'space.rawchunks.vocoder',
  'space.rawchunks.gate',
  'space.rawchunks.glitch',
  'space.rawchunks.modal',
]);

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
  return Number.isFinite(n) && n >= 1 && n <= 24 ? n : fallback;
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
  flat: { label: 'FLAT', hpfHz: 0, gains: [0, 0, 0, 0, 0, 0, 0, 0] },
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

function extractEq24Bands(params: Device['params']): EqBand[] {
  return EQ24_DEFAULTS.map((d) => ({
    id: `b${d.idx}`,
    label: String(d.idx),
    type: parseEqBandType(params[`b${d.idx}Type`], d.type),
    freq: numParam(params, `b${d.idx}Freq`, d.freq),
    gainDb: numParam(params, `b${d.idx}Gain`, 0),
    q: numParam(params, `b${d.idx}Q`, d.q),
    enabled: boolParam(params, `b${d.idx}Enabled`, d.defaultEnabled),
  }));
}

function resolveEqPhaseMode(params: Device['params']): 'minimum' | 'linear' | 'natural' {
  const raw = params.phaseMode;
  if (typeof raw === 'string') {
    const k = raw.trim().toLowerCase();
    if (k === 'linear') return 'linear';
    if (k === 'natural') return 'natural';
    if (k === 'minimum' || k === 'min') return 'minimum';
  }
  if (typeof raw === 'number') {
    if (Math.round(raw) === 1) return 'linear';
    if (Math.round(raw) === 2) return 'natural';
    return 'minimum';
  }
  return boolParam(params, 'linearPhase', false) ? 'linear' : 'minimum';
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
  const trackDevice = useDawStore((s) =>
    trackId && deviceId
      ? s.tracks.find((t) => t.id === trackId)?.devices?.find((d) => d.id === deviceId)
      : undefined,
  );
  const trackDeviceKind = trackDevice?.kind;
  const trackDevicePluginId = trackDevice?.pluginId;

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
      if (trackDeviceKind && paramKey && getDeviceParamRange(trackDeviceKind, paramKey, trackDevicePluginId)) {
        return normalizeDeviceParam(trackDeviceKind, paramKey, rawVal, trackDevicePluginId);
      }
      return Math.max(0, Math.min(1, (rawVal - min) / span));
    },
    [trackDeviceKind, trackDevicePluginId, paramKey, min, span],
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
      } else if (mode === 'bitcrush') {
        const steps = Math.max(2, Math.round(Math.pow(2, 4.2 - drive * 3.0)));
        y = Math.round(biased * steps) / steps;
      } else if (mode === 'hard') {
        y = Math.max(-0.85, Math.min(0.85, biased * (1 + drive * 3))) / 0.85;
      } else if (mode === 'diode') {
        y = biased >= 0 ? Math.tanh(biased * k * 1.45) : Math.tanh(biased * k * 0.55);
      } else if (mode === 'tube') {
        y = biased >= 0 ? Math.tanh(biased * k * 1.2) : Math.tanh(biased * k * 0.85);
      } else if (mode === 'soft') {
        y = (2 / Math.PI) * Math.atan(biased * k * 0.85);
      } else if (mode === 'ringfold') {
        y = Math.sin(biased * k * 1.8) * Math.cos(biased * (1 + drive * 4));
      } else if (mode === 'vintage') {
        const steps = Math.max(4, Math.round(24 - drive * 18));
        y = Math.tanh((Math.round(biased * steps) / steps) * (1.2 + drive * 2.5));
      } else if (mode === 'comb') {
        y = Math.tanh(biased * k * 0.9 + Math.sin(biased * 8) * 0.25 * drive);
      } else if (mode === 'codec') {
        const steps = Math.max(3, Math.round(16 - drive * 12));
        y = Math.round(Math.tanh(biased * (1 + drive * 2)) * steps) / steps;
      } else if (mode === 'pll') {
        y = Math.tanh(biased * (2 + drive * 12)) * 0.75 + (biased >= 0 ? 0.25 : -0.25) * drive;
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
            : param.unit === 'st'
              ? `${raw >= 0 ? '+' : ''}${raw.toFixed(1)} st`
              : param.unit === 'deg'
                ? `${Math.round(raw)}°`
                : param.unit === 'ms'
                  ? `${param.min < 0 && raw > 0 ? '+' : ''}${raw.toFixed(2)} ms`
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

const ClipperCurveCanvas: React.FC<{
  ceiling: number;
  drive: number;
  knee: number;
  mode: string;
  bias: number;
}> = ({ ceiling, drive, knee, mode, bias }) => {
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

    const ceilLin = Math.max(0.12, Math.min(1, Math.pow(10, ceiling / 20)));
    const drvLin = Math.pow(10, drive / 20);
    const ceilTopY = h * 0.5 - ceilLin * (h * 0.42);
    const ceilBotY = h * 0.5 + ceilLin * (h * 0.42);

    ctx.strokeStyle = colorAlpha(pal.ink, 0.1);
    ctx.beginPath();
    ctx.moveTo(0, h / 2);
    ctx.lineTo(w, h / 2);
    ctx.moveTo(w / 2, 0);
    ctx.lineTo(w / 2, h);
    ctx.stroke();

    ctx.strokeStyle = colorAlpha(pal.amber, 0.55);
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(0, ceilTopY);
    ctx.lineTo(w, ceilTopY);
    ctx.moveTo(0, ceilBotY);
    ctx.lineTo(w, ceilBotY);
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.beginPath();
    for (let px = 0; px <= w; px += 2) {
      const x = ((px / w) * 2 - 1) * drvLin + bias * 0.35;
      const u = x / ceilLin;
      let y = u;
      if (mode === 'quintic') {
        const s = 0.8 * u;
        y = Math.abs(s) >= 1 ? Math.sign(s) : s * (1.25 - 0.25 * s * s * s * s);
      } else if (mode === 'tanh') {
        y = Math.tanh(u);
      } else if (mode === 'cubic') {
        const c = u * (2 / 3);
        y = Math.abs(c) >= 1 ? Math.sign(c) : 1.5 * c - 0.5 * c * c * c;
      } else if (mode === 'fold') {
        y = Math.sin(u * Math.PI * 0.5);
      } else if (knee <= 1e-3) {
        y = Math.max(-1, Math.min(1, u));
      } else {
        const ax = Math.abs(u);
        const kw = Math.max(1e-4, 0.5 * knee);
        const start = Math.max(0, 1 - kw);
        const out = ax <= start ? u : Math.sign(u) * (start + kw * Math.tanh((ax - start) / kw));
        y = Math.max(-1, Math.min(1, out));
      }
      const py = h * 0.5 - y * ceilLin * (h * 0.42);
      if (px === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.strokeStyle = pal.amber;
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.restore();
  }, [ceiling, drive, knee, mode, bias]);

  return <canvas ref={canvasRef} className="wb-device-scope-canvas" aria-label="Clipper transfer curve" />;
};

export const PLUGIN_USER_SUMMARIES: Record<string, string> = {
  'space.rawchunks.amp': 'Guitar & bass amp with tone stack, dual cabinets & tube sag',
  'space.rawchunks.denoise': 'Adaptive vocal noise cleanup, voice focus, breath & room de-reverb',
  'space.rawchunks.sculptor': 'Dynamic multi-band tone balancer with tilt, imprint & sidechain carve',
  'space.rawchunks.deess': 'Lookahead split or wideband vocal de-esser with sidechain & listen',
  'space.rawchunks.align': 'Vocal timing alignment & multi-track double tightening',
  'space.rawchunks.phase': 'Sub-sample phase alignment, wideband rotation & auto-lock correlation',
  'space.rawchunks.tuner': 'Real-time pitch tuner with mute toggle & smooth strobe readout',
  'space.rawchunks.space': '3D spatial dome & orbit panner with room reflections & Doppler',
  'space.rawchunks.synth': '64-voice expressive synth with dual analog, wavetable, acid, delta & fold engines',
  'space.rawchunks.mtrans': 'Multi-band & broadband transient shaper for attack, sustain & delta listen',
  'space.rawchunks.vocoder': '24-band live vocoder with formant shift, band scatter, chords & sidechain',
  'space.rawchunks.split': '3-band crossover, Mid-Side, parallel & harmonic splitter with Haas width & drive',
  'space.rawchunks.formant': 'Vocal-tract formant sculptor with scale-locked harmony & character modes',
  'space.rawchunks.repair': 'Audio restoration suite for de-click, de-clip, harmonic de-hum & de-plosive',
  'space.rawchunks.plate': 'Steel plate, spring & shimmering dispersive tail reverb with studio presets',
  'space.rawchunks.conv': 'True-stereo acoustic & creative space convolver with 10 procedural generators & custom impulses',
  'space.rawchunks.gate': 'Precision dynamics gate & ducker, 16-step trance pulse shaper & spectral gate',
  'space.rawchunks.granule': '64-grain stereo cloud with 4 playheads, scale snap, vintage textures & morph',
  'space.rawchunks.midifx': 'Live note generator with arp, chords, acid basslines, Euclidean rhythm & elastic mutate',
  'space.rawchunks.shift': '3-band stereo frequency shifter with sub-safe crossover, fuzz & note tracking',
  'space.rawchunks.glitch': 'Dual polymetric 16-step beat stutter with 8 effects, 4-corner XY morph & randomizer',
  'space.rawchunks.modal': 'Polyphonic cross-feedback delay resonator, 48-band coil filterbank & harmonic modes',
  'space.rawchunks.swarm': '16-voice expressive flocking wavetable, stochastic walk, harmonic fold & terrain synth',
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
  out = replaceCaseInsensitive(out, 'Warm Rhodes FM', 'Warm Tine FM');
  out = replaceCaseInsensitive(out, 'Rhodes FM', 'Tine FM');
  out = replaceCaseInsensitive(out, 'Rhodes', 'Tine EP');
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

function formatPluginLatencyMs(samples?: number, sampleRate = 48000): string {
  if (typeof samples !== 'number' || samples <= 0) return '0ms';
  const sr = sampleRate > 8000 ? sampleRate : 48000;
  const ms = samples / (sr / 1000);
  return `${Number.isInteger(ms) ? ms : ms.toFixed(1)}ms`;
}

function toPinkRelativeErbOffsets(rawDb: ArrayLike<number>): Float32Array {
  const len = ERB_CENTER_HZ.length;
  const rel = new Float32Array(len);
  let activeSum = 0;
  let activeCount = 0;
  for (let i = 0; i < len; i++) {
    const v = Number(rawDb[i]);
    if (!Number.isFinite(v) || v <= -84) {
      rel[i] = Number.NaN;
      continue;
    }
    const pinkDb = -10 * Math.log10(Math.max(20, ERB_CENTER_HZ[i]) / 1000);
    const offset = v - pinkDb;
    rel[i] = offset;
    activeSum += offset;
    activeCount += 1;
  }
  if (activeCount === 0) {
    return new Float32Array(len);
  }
  const mean = activeSum / activeCount;
  for (let i = 0; i < len; i++) {
    if (!Number.isFinite(rel[i])) {
      rel[i] = 0;
    } else {
      rel[i] = Math.max(-24, Math.min(24, Number((rel[i] - mean).toFixed(2))));
    }
  }
  return rel;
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
            const latencyMs = formatPluginLatencyMs(plugin.latencySamples, dspHost.sampleRate || 48000);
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
  const [, setLatencyTick] = useState(0);
  const [isCompactViewport, setIsCompactViewport] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth <= 640 : false,
  );
  const uiCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const webviewHostRef = useRef<HTMLDivElement | null>(null);
  const webviewBridgeRef = useRef<PluginWebviewBridge | null>(null);
  const prevWebviewParamsRef = useRef<Record<string, number>>({});
  const bypassedRef = useRef<boolean>(Boolean(device.bypassed));
  bypassedRef.current = Boolean(device.bypassed);
  const onUpdateParamsRef = useRef(onUpdateParams);
  onUpdateParamsRef.current = onUpdateParams;
  const ampModelInputRef = useRef<HTMLInputElement | null>(null);
  const cabIrInputRef = useRef<HTMLInputElement | null>(null);
  const refCurveInputRef = useRef<HTMLInputElement | null>(null);
  const orbitPathInputRef = useRef<HTMLInputElement | null>(null);
  const convIrInputRef = useRef<HTMLInputElement | null>(null);
  const allTracks = useDawStore((s) => s.tracks);
  const updateTrackBus = useDawStore((s) => s.updateTrackBus);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(max-width: 640px)');
    const sync = () => setIsCompactViewport(mq.matches);
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);

  useEffect(() => {
    if (typeof dspHost.subscribeSlotLatency !== 'function') return;
    return dspHost.subscribeSlotLatency(() => {
      setLatencyTick((t) => (t + 1) & 0x7fffffff);
    });
  }, []);

  useEffect(() => {
    let cancelled = false;
    if (!device.pluginId) {
      setActiveManifest(null);
    }
    fetchPluginShelf()
      .then((list) => {
        if (cancelled) return;
        setShelfCount(list.length);
        if (device.pluginId) {
          const existingInst = wclapHost.getInstance(device.id);
          const found = existingInst?.manifest ?? list.find((p) => p.id === device.pluginId) ?? null;
          setActiveManifest(found);
        } else {
          setActiveManifest(null);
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

  const liveInstanceManifest = wclapHost.getInstance(device.id)?.manifest;
  const resolvedWebviewHtml =
    (typeof activeManifest?.webviewHtml === 'string' && activeManifest.webviewHtml.trim().length > 0
      ? activeManifest.webviewHtml
      : undefined) ??
    (typeof liveInstanceManifest?.webviewHtml === 'string' &&
    liveInstanceManifest.webviewHtml.trim().length > 0
      ? liveInstanceManifest.webviewHtml
      : undefined);
  const resolvedWebviewUrl =
    (typeof activeManifest?.uiUrl === 'string' && isAllowedWebviewUrl(activeManifest.uiUrl)
      ? activeManifest.uiUrl.trim()
      : undefined) ??
    (typeof liveInstanceManifest?.uiUrl === 'string' &&
    isAllowedWebviewUrl(liveInstanceManifest.uiUrl)
      ? liveInstanceManifest.uiUrl.trim()
      : undefined);

  const hasCustomWebview = Boolean(
    activeManifest && (resolvedWebviewHtml || resolvedWebviewUrl),
  );

  useEffect(() => {
    setUseWebviewUi(Boolean(activeManifest?.uiMode === 'webview' && hasCustomWebview));
  }, [activeManifest?.id, activeManifest?.uiMode, hasCustomWebview]);

  useEffect(() => {
    if (!activeManifest) return;
    if (useWebviewUi && hasCustomWebview && webviewHostRef.current) {
      const initParams: Record<string, number> = {};
      for (const spec of activeManifest.params) {
        if (spec.readonly) continue;
        const k = spec.key ?? String(spec.id);
        initParams[k] = numParam(device.params, k, spec.defaultValue ?? spec.default ?? spec.min);
      }
      prevWebviewParamsRef.current = { ...initParams };
      const bridge = mountPluginWebview({
        container: webviewHostRef.current,
        instanceId: device.id,
        title: activeManifest.name,
        html: resolvedWebviewHtml,
        url: resolvedWebviewUrl,
        initialParams: initParams,
        onParamChange: (paramKey, value) => {
          prevWebviewParamsRef.current[paramKey] = value;
          wclapHost.setParam(device.id, paramKey, value);
          onUpdateParamsRef.current({ [paramKey]: value });
        },
        onBinaryMessage: (data) => {
          if (typeof dspHost.sendWclapWebviewReceive === 'function') {
            void dspHost.sendWclapWebviewReceive(track.id, device.id, data);
          }
        },
        onResourceRequest: (path) =>
          typeof dspHost.requestWclapWebviewResource === 'function'
            ? dspHost.requestWclapWebviewResource(track.id, device.id, path)
            : Promise.resolve({ ok: false, path, mediaType: '', data: null }),
      });
      webviewBridgeRef.current = bridge;
      const unsubTelemetry = wclapHost.subscribeInstanceTelemetry(device.id, (snap) => {
        bridge.postTelemetry({
          inPeak: snap.inPeak,
          outPeak: snap.outPeak,
          grDb: snap.grDb,
          bypassed: bypassedRef.current,
        });
      });
      const unsubWebview =
        typeof dspHost.subscribeWclapWebview === 'function'
          ? dspHost.subscribeWclapWebview((msg) => {
              if (msg.trackId === track.id && msg.deviceId === device.id) {
                bridge.postBinary(msg.data);
              }
            })
          : () => {};
      return () => {
        unsubWebview();
        unsubTelemetry();
        bridge.dispose();
        webviewBridgeRef.current = null;
        prevWebviewParamsRef.current = {};
      };
    }
    const canvas = uiCanvasRef.current;
    if (!canvas) return;
    const dpr = typeof window !== 'undefined' ? Math.min(window.devicePixelRatio || 1, 2) : 1;
    return wclapHost.mountUiCanvas(device.id, canvas, dpr);
  }, [
    activeManifest,
    track.id,
    device.id,
    useWebviewUi,
    hasCustomWebview,
    resolvedWebviewHtml,
    resolvedWebviewUrl,
  ]);

  useEffect(() => {
    const bridge = webviewBridgeRef.current;
    if (!bridge || !activeManifest || !useWebviewUi || !hasCustomWebview) return;
    const prev = prevWebviewParamsRef.current;
    for (const spec of activeManifest.params) {
      if (spec.readonly) continue;
      const k = spec.key ?? String(spec.id);
      const val = numParam(device.params, k, spec.defaultValue ?? spec.default ?? spec.min);
      if (prev[k] !== val) {
        prev[k] = val;
        bridge.postParam(k, val);
      }
    }
  }, [device.params, activeManifest, useWebviewUi, hasCustomWebview]);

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
      wclapHost.setParam(device.id, '2', 3);
      onUpdateParams({ '2': 3 });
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
      wclapHost.setParam(device.id, '6', 4);
      onUpdateParams({ '6': 4 });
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
      const curve =
        liveErb && liveErb.length >= ERB_CENTER_HZ.length
          ? toPinkRelativeErbOffsets(liveErb)
          : new Float32Array(ERB_CENTER_HZ.length);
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
      // Resample 31-band LTAS onto the 32 ERB center frequencies, then convert to zero-mean pink-relative dB offsets
      const rawErb = new Float32Array(ERB_CENTER_HZ.length);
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
        rawErb[i] = metrics.ltas31Db[bestIdx] ?? -24;
      }
      const erbCurve = toPinkRelativeErbOffsets(rawErb);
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

  const handleLoadConvIrFile = async (file: File) => {
    if (!activeManifest || assetBusy) return;
    setAssetBusy(true);
    try {
      await dawEngine.init().catch((err) => console.warn('[devices] conv IR init failed:', err));
      const ir = await decodeIrFile(file);
      const nextState = await applyIrToDevice(track.id, device.id, 'conv', ir);
      if (nextState) {
        writeSavedPluginPreset(activeManifest.id, nextState);
        onUpdateDevice({ stateBase64: nextState, preset: ir.name.slice(0, 18) });
        setHasSavedPreset(true);
      }
      wclapHost.setParam(device.id, '0', 8);
      onUpdateParams({ '0': 8 });
      toast.success(`Loaded Impulse: ${ir.name}`);
    } catch (err) {
      toast.error(sanitizeUiError(err, 'Could not decode impulse file'));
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
        setPhaseLockedMs(Math.max(-5.33, Math.min(5.33, locked)));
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
    const isMtrans = uiKind === 'mtrans' || activeManifest.id === 'space.rawchunks.mtrans';
    const isConv = uiKind === 'conv' || activeManifest.id === 'space.rawchunks.conv';
    const supportsSidechain = Boolean(
      activeManifest.hasSidechain ||
      activeManifest.sidechain ||
      SIDECHAIN_WCLAP_IDS.has(activeManifest.id),
    );
    const scCandidates = supportsSidechain
      ? allTracks.filter((t) => t.id !== track.id && t.id !== 'master')
      : [];
    const currentScSource = track.bus?.sidechainSource ?? '';
    const mtransBroadband = isMtrans && numParam(device.params, '15', 0) >= 0.5;
    const allWritableParams = activeManifest.params.filter((p) => !p.readonly && !p.hidden);
    const splitSectionIds: Record<'xover' | 'low' | 'mid' | 'high', readonly number[]> = {
      xover: [0, 1, 2, 18, 19, 22],
      low: [3, 4, 5, 6, 7],
      mid: [8, 9, 10, 11, 12, 20],
      high: [13, 14, 15, 16, 17, 21],
    };
    const mtransUnusedIn1Band = new Set([0, 1, 2, 3, 6, 7]);
    const writableParams = isSplit
      ? allWritableParams.filter((p) => splitSectionIds[splitSection].includes(p.id))
      : mtransBroadband
        ? allWritableParams.filter((p) => !mtransUnusedIn1Band.has(p.id))
        : allWritableParams;
    const liveLatencySamples =
      dspHost.getSlotLatencySamples(track.id, device.id) ??
      wclapHost.getInstance(device.id)?.latencySamples ??
      activeManifest.latencySamples;
    const liveSampleRate = dspHost.sampleRate || 48000;
    const readonlyParams = activeManifest.params.filter(
      (p) =>
        p.readonly &&
        !p.hidden &&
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
            {typeof liveLatencySamples === 'number' && (
              <span className="wb-chain-latency">
                {formatPluginLatencyMs(liveLatencySamples, liveSampleRate)}
              </span>
            )}
            {paramPageCount > 1 && (
              <div className="wb-pager-inline wb-device-bank-pager wb-param-bank-pager" role="group" aria-label="Plugin parameter banks">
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
            {supportsSidechain && (
              <Tooltip
                title="Sidechain Key Input"
                description="Feed another track into this plugin's sidechain key input"
              >
                <label className="wb-inline-select-lbl">
                  <span>SC KEY</span>
                  <select
                    className="wb-mini-select"
                    aria-label={`${activeManifest.name} sidechain key`}
                    value={currentScSource}
                    onChange={(e) => {
                      const src = e.target.value || null;
                      updateTrackBus(track.id, { sidechainSource: src });
                    }}
                  >
                    <option value="">INT</option>
                    {scCandidates.map((kt) => (
                      <option key={kt.id} value={kt.id}>
                        {formatTrackBadgeCode(kt)} · {kt.name}
                      </option>
                    ))}
                  </select>
                </label>
              </Tooltip>
            )}
            {isConv && (
              <>
                <input
                  ref={convIrInputRef}
                  type="file"
                  accept=".wav,.flac,.ogg,.mp3,audio/*"
                  className="wb-hidden-input"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    e.target.value = '';
                    if (f) void handleLoadConvIrFile(f);
                  }}
                />
                <Tooltip title="Load Impulse Response" description="Import a room, hall, or creative impulse file into Convolve">
                  <button
                    type="button"
                    className="wb-btn-xs is-cyan"
                    disabled={assetBusy}
                    onClick={() => convIrInputRef.current?.click()}
                  >
                    <Upload size={10} />
                    <span>{isCompactViewport ? 'IR' : 'LOAD IR'}</span>
                  </button>
                </Tooltip>
              </>
            )}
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
                    const delaySpec = activeManifest.params.find((p) => p.id === 0 || p.key === '0');
                    const minDelay = typeof delaySpec?.min === 'number' && Number.isFinite(delaySpec.min) ? delaySpec.min : -5.33;
                    const maxDelay = typeof delaySpec?.max === 'number' && Number.isFinite(delaySpec.max) ? delaySpec.max : 5.33;
                    const clamped = Math.max(minDelay, Math.min(maxDelay, Number(phaseLockedMs.toFixed(3))));
                    wclapHost.setParam(device.id, '0', clamped);
                    wclapHost.setParam(device.id, '3', 0);
                    onUpdateParams({ '0': clamped, '3': 0 });
                  }}
                >
                  SYNC {phaseLockedMs >= 0 ? '+' : ''}{phaseLockedMs.toFixed(2)}ms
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
            const paramLabel =
              mtransBroadband && p.id === 4
                ? 'ATTACK'
                : mtransBroadband && p.id === 5
                  ? 'SUSTAIN'
                  : p.name.toUpperCase();
            if (p.stepped && Array.isArray(p.labels) && p.labels.length > 0) {
              const base = Number.isFinite(p.min) ? p.min : 0;
              const step = typeof p.step === 'number' && p.step > 0 ? p.step : 1;
              const activeIdx = Math.max(
                0,
                Math.min(p.labels.length - 1, Math.round((cur - base) / step)),
              );
              const mappedLabels = p.labels.map((lbl) => formatSteppedLabel(lbl, p.labels));
              const pillChars = mappedLabels.reduce((sum, item) => sum + item.short.length, 0);
              const maxShortLen = mappedLabels.reduce((mx, item) => Math.max(mx, item.short.length), 0);
              const needsSelect =
                p.labels.length >= 5 ||
                (p.labels.length >= 3 && (pillChars > 19 || maxShortLen > 8));
              if (needsSelect) {
                return (
                  <div key={key} className="wb-param-stepped">
                    <span className="wb-param-slider-lbl">{paramLabel}</span>
                    <select
                      className="wb-mini-select wb-stepped-select"
                      aria-label={p.name}
                      value={activeIdx}
                      onChange={(e) => {
                        const nextIdx = Number(e.target.value);
                        const nextVal = base + nextIdx * step;
                        wclapHost.setParam(device.id, key, nextVal);
                        onUpdateParams({ [key]: nextVal });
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
                  <span className="wb-param-slider-lbl">{paramLabel}</span>
                  <div className="wb-stepped-pills">
                    {mappedLabels.map((mapped, idx) => {
                      const lbl = p.labels?.[idx] ?? String(idx);
                      const nextVal = base + idx * step;
                      return (
                        <Tooltip key={lbl} title={`${p.name}: ${mapped.full}`}>
                          <button
                            type="button"
                            className={`wb-preset-pill ${activeIdx === idx ? 'active' : ''}`}
                            onClick={() => {
                              wclapHost.setParam(device.id, key, nextVal);
                              onUpdateParams({ [key]: nextVal });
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
                label={paramLabel}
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

export const DeviceEditor: React.FC<DeviceEditorProps> = (props) => {
  const { track, device, midiLearnMode = false, onUpdateParams } = props;
  const tracks = useDawStore((s) => s.tracks);
  const songDuration = useDawStore((s) => s.duration);
  const updateTrackBus = useDawStore((s) => s.updateTrackBus);
  const setSelectedTrackId = useDawStore((s) => s.setSelectedTrackId);
  const setActiveWorkbenchTab = useDawStore((s) => s.setActiveWorkbenchTab);
  const openSynthModal = useDawStore((s) => s.openSynthModal);
  const pushHistory = useDawStore((s) => s.pushHistory);
  const [selectedEqBandId, setSelectedEqBandId] = useState<string>('b3');
  const [eqBandBank, setEqBandBank] = useState<0 | 1 | 2>(0);
  const [eqParamBank, setEqParamBank] = useState<0 | 1>(0);
  const [eqInstancesOpen, setEqInstancesOpen] = useState<boolean>(false);
  const [eqInstPage, setEqInstPage] = useState<number>(0);
  const [eqMobilePage, setEqMobilePage] = useState<0 | 1 | 2 | 3>(0);
  const [stockBankPage, setStockBankPage] = useState<number>(0);
  const [irEditOpen, setIrEditOpen] = useState<boolean>(false);
  const [loadingIr, setLoadingIr] = useState<boolean>(false);
  const isMobileViewport = useMobile();
  const stretchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stretchSeqRef = useRef<number>(0);
  const lastLufsRef = useRef<number>(-14);
  const irInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setStockBankPage(0);
    setIrEditOpen(false);
  }, [device.id, device.kind]);

  useEffect(() => {
    return () => {
      stretchSeqRef.current += 1;
      if (stretchTimerRef.current) {
        clearTimeout(stretchTimerRef.current);
        stretchTimerRef.current = null;
      }
    };
  }, [track.id]);

  const p = device.params;
  const midiProps = { trackId: track.id, deviceId: device.id, midiLearnMode };

  const renderStockBankPager = (page: number, total: number) =>
    total > 1 ? (
      <div className="wb-pager-inline wb-device-bank-pager wb-param-bank-pager" role="group" aria-label="Device parameter banks">
        <Tooltip title="Previous Parameter Bank">
          <button
            type="button"
            className="wb-chain-page-btn"
            disabled={page <= 0}
            aria-label="Previous parameter bank"
            onClick={() => setStockBankPage((cur) => Math.max(0, cur - 1))}
          >
            <ChevronLeft size={10} />
          </button>
        </Tooltip>
        <span className="wb-pager-txt">
          {page + 1}/{total}
        </span>
        <Tooltip title="Next Parameter Bank">
          <button
            type="button"
            className="wb-chain-page-btn"
            disabled={page >= total - 1}
            aria-label="Next parameter bank"
            onClick={() => setStockBankPage((cur) => Math.min(total - 1, cur + 1))}
          >
            <ChevronRight size={10} />
          </button>
        </Tooltip>
      </div>
    ) : null;

  const sliceBank = <T,>(items: readonly T[], desktopPerPage = 8, mobilePerPage = 4) => {
    const perPage = isMobileViewport ? mobilePerPage : desktopPerPage;
    const total = Math.max(1, Math.ceil(items.length / perPage));
    const safePage = Math.max(0, Math.min(stockBankPage, total - 1));
    return {
      visible: items.slice(safePage * perPage, (safePage + 1) * perPage),
      safePage,
      total,
    };
  };

  if (device.kind === 'sculpt') {
    const maxClipEnd = track.clips.reduce(
      (mx, c) => Math.max(mx, (Number(c.startTime) || 0) + (Number(c.duration) || 0)),
      0,
    );
    const trackDurationSec = Math.max(
      1,
      maxClipEnd > 0 ? maxClipEnd : songDuration > 0 ? songDuration : 60,
    );
    const maxFadeSec = Math.max(
      0.5,
      Math.min(60, Number((trackDurationSec * 0.45).toFixed(1))),
    );
    const fadeInSec = Math.max(0, Math.min(maxFadeSec, numParam(p, 'fadeIn', 0)));
    const fadeOutSec = Math.max(0, Math.min(maxFadeSec, numParam(p, 'fadeOut', 0)));
    const sculpt: WaveSculptState = {
      ...DEFAULT_WAVE_SCULPT,
      crest: numParam(p, 'crest', 0),
      texture: numParam(p, 'texture', 0),
      drive: numParam(p, 'drive', 0),
      fadeIn: Math.min(0.45, fadeInSec / trackDurationSec),
      fadeOut: Math.min(0.45, fadeOutSec / trackDurationSec),
    };
    const isActive = !isIdentityWaveSculpt(sculpt) || fadeInSec > 0 || fadeOutSec > 0;
    const applyPatch = (patch: Partial<Pick<WaveSculptState, 'crest' | 'texture' | 'drive' | 'fadeIn' | 'fadeOut'>>) => {
      onUpdateParams({
        ...(patch as Record<string, number>),
        durationHint: trackDurationSec,
      });
    };

    return (
      <div data-guide="fx.module.sculpt" className="wb-dev-body wb-dev-sculpt active-module">
        <div className="wb-dev-subbar">
          <div className="wb-pill-strip">
            {SCULPT_PRESETS.map((pr) => (
              <Tooltip
                key={pr.id}
                title={`Sculpt Preset: ${pr.label}`}
                description={pr.id === 'flat' ? 'Reset wave sculpt to neutral' : `Apply ${pr.label.toLowerCase()} transient and drive shaping`}
              >
                <button
                  type="button"
                  className="wb-preset-pill"
                  onClick={() => {
                    if (pr.id === 'flat') {
                      onUpdateParams({
                        crest: 0,
                        texture: 0,
                        drive: 0,
                        fadeIn: 0,
                        fadeOut: 0,
                        durationHint: trackDurationSec,
                      });
                    } else {
                      applyPatch({ crest: pr.crest, texture: pr.texture, drive: pr.drive });
                    }
                  }}
                >
                  {pr.label}
                </button>
              </Tooltip>
            ))}
          </div>
          <Tooltip title="Reset Wave Sculpt" description="Restore crest, texture, drive, and fades to zero">
            <button
              type="button"
              data-guide="fx.wave-reset"
              className="wb-btn-xs"
              disabled={!isActive}
              onClick={() => {
                onUpdateParams({
                  crest: 0,
                  texture: 0,
                  drive: 0,
                  fadeIn: 0,
                  fadeOut: 0,
                  durationHint: trackDurationSec,
                });
              }}
            >
              <RotateCcw size={10} /> RESET
            </button>
          </Tooltip>
        </div>

        <div className="wb-dev-split-scope">
          <div className="wb-sculpt-scope-lg">
            <SculptScope sculpt={sculpt} />
          </div>
          <div className="wb-param-grid-3">
            <ParamSlider {...midiProps} paramKey="crest" label="CREST" value={sculpt.crest} min={-1} max={1} step={0.02} defaultValue={0} color="var(--primary)" format={(v) => `${v > 0 ? '+' : ''}${Math.round(v * 100)}%`} onChange={(v) => applyPatch({ crest: v })} />
            <ParamSlider {...midiProps} paramKey="texture" label="TEXTURE" value={sculpt.texture} min={-1} max={1} step={0.02} defaultValue={0} color="var(--accent)" format={(v) => `${v > 0 ? '+' : ''}${Math.round(v * 100)}%`} onChange={(v) => applyPatch({ texture: v })} />
            <ParamSlider {...midiProps} paramKey="drive" label="DRIVE" value={sculpt.drive} min={0} max={1} step={0.02} defaultValue={0} color="var(--amber)" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => applyPatch({ drive: v })} />
            <ParamSlider {...midiProps} paramKey="fadeIn" label="FADE IN" value={fadeInSec} min={0} max={maxFadeSec} step={maxFadeSec <= 5 ? 0.05 : 0.1} defaultValue={0} color="var(--accent)" format={(v) => (v <= 0.01 ? 'OFF' : `${v.toFixed(1)}s`)} onChange={(v) => applyPatch({ fadeIn: v })} />
            <ParamSlider {...midiProps} paramKey="fadeOut" label="FADE OUT" value={fadeOutSec} min={0} max={maxFadeSec} step={maxFadeSec <= 5 ? 0.05 : 0.1} defaultValue={0} color="var(--secondary)" format={(v) => (v <= 0.01 ? 'OFF' : `${v.toFixed(1)}s`)} onChange={(v) => applyPatch({ fadeOut: v })} />
          </div>
        </div>
      </div>
    );
  }

  if (device.kind === 'eq') {
    const allBands = extractEq24Bands(p);
    const activeBand = allBands.find((b) => b.id === selectedEqBandId) ?? allBands[2];
    const bandNum = Number(activeBand.label) || 3;
    const bandDefaultFreq = EQ24_DEFAULTS[bandNum - 1]?.freq ?? 1000;
    const bankBands = allBands.slice(eqBandBank * 8, eqBandBank * 8 + 8);
    const canvasBands = allBands.filter(
      (b, idx) => idx < 8 || b.enabled || b.id === activeBand.id || Math.abs(b.gainDb) > 0.05,
    );
    const hpfHz = numParam(p, 'hpfHz', 0);
    const phaseMode = resolveEqPhaseMode(p);
    const bandMode = strParam(p, `b${bandNum}Mode`, 'stereo').toLowerCase();
    const bandSlope = strParam(p, `b${bandNum}Slope`, '12db').toLowerCase();
    const dynThreshold = numParam(p, `b${bandNum}DynThreshold`, -18);
    const dynRange = numParam(p, `b${bandNum}DynRange`, 0);
    const dynAttackMs = numParam(p, `b${bandNum}DynAttackMs`, 12);
    const dynReleaseMs = numParam(p, `b${bandNum}DynReleaseMs`, 120);
    const dynKneeDb = numParam(p, `b${bandNum}DynKneeDb`, 6);
    const spectralDyn = numParam(p, `b${bandNum}SpectralDyn`, 0);
    const dynSidechain = boolParam(p, `b${bandNum}DynSidechain`, false);

    const eqInstances = eqInstancesOpen ? collectEqInstanceList(tracks) : [];
    const instPerPage = isMobileViewport ? 2 : 4;
    const instPageCount = Math.max(1, Math.ceil(eqInstances.length / instPerPage));
    const safeEqInstPage = Math.max(0, Math.min(eqInstPage, instPageCount - 1));
    const visibleEqInstances = eqInstances.slice(
      safeEqInstPage * instPerPage,
      (safeEqInstPage + 1) * instPerPage,
    );

    const updateEqParams = (patch: Record<string, number | string | boolean>) => {
      onUpdateParams({ ...buildEqTypePatch(p), ...patch });
    };

    const setPhaseMode = (nextMode: 'minimum' | 'linear' | 'natural') => {
      updateEqParams({ phaseMode: nextMode, linearPhase: nextMode === 'linear' });
    };

    const cyclePhaseMode = () => {
      const idx = EQ_PHASE_MODES.findIndex((m) => m.id === phaseMode);
      setPhaseMode(EQ_PHASE_MODES[(idx + 1) % EQ_PHASE_MODES.length].id);
    };

    const renderInstanceStrip = () =>
      eqInstancesOpen ? (
        <div className="wb-dev-subbar" role="region" aria-label="Cross-instance EQ and dynamics strip">
          <div className="wb-pill-strip">
            {visibleEqInstances.length === 0 ? (
              <span className="wb-muted-tag">NO INSTANCES</span>
            ) : (
              visibleEqInstances.map((inst) => (
                <button
                  key={`${inst.trackId}:${inst.deviceId}`}
                  type="button"
                  className={`wb-preset-pill ${inst.trackId === track.id && inst.deviceId === device.id ? 'active' : ''}`}
                  onClick={() => setSelectedTrackId(inst.trackId)}
                >
                  {inst.trackName.slice(0, 6).toUpperCase()} · {inst.deviceName.slice(0, 6).toUpperCase()}
                  {inst.bandsActive > 0 ? ` ${inst.bandsActive}B` : ''}
                  {Math.abs(inst.grDb) > 0.1 ? ` -${Math.abs(inst.grDb).toFixed(1)}dB` : ''}
                </button>
              ))
            )}
          </div>
          {instPageCount > 1 && (
            <div className="wb-pager-inline">
              <button
                type="button"
                className="wb-chain-page-btn"
                disabled={safeEqInstPage <= 0}
                aria-label="Previous EQ instances"
                onClick={() => setEqInstPage((pg) => Math.max(0, pg - 1))}
              >
                <ChevronLeft size={10} />
              </button>
              <span className="wb-pager-txt">
                {safeEqInstPage + 1}/{instPageCount}
              </span>
              <button
                type="button"
                className="wb-chain-page-btn"
                disabled={safeEqInstPage >= instPageCount - 1}
                aria-label="Next EQ instances"
                onClick={() => setEqInstPage((pg) => Math.min(instPageCount - 1, pg + 1))}
              >
                <ChevronRight size={10} />
              </button>
            </div>
          )}
        </div>
      ) : null;

    if (isMobileViewport) {
      return (
        <div data-guide="fx.module.eq" className="wb-dev-body wb-dev-eq8 active-module">
          <div className="wb-mask-eq-hdr is-mobile">
            <select
              className="wb-mini-select wb-mask-eq-m-select"
              aria-label="EQ band"
              value={activeBand.id}
              onChange={(e) => setSelectedEqBandId(e.target.value)}
            >
              {allBands.map((b) => (
                <option key={b.id} value={b.id}>
                  B{b.label} · {formatFreqHz(b.freq)}
                </option>
              ))}
            </select>
            <select
              className="wb-mini-select wb-mask-eq-m-select"
              aria-label="EQ preset"
              defaultValue=""
              onChange={(e) => {
                const pr = EQ8_PRESETS[e.target.value];
                if (!pr) return;
                pushHistory();
                const patch: Record<string, number | string> = {
                  ...buildEqTypePatch(p),
                  hpfHz: pr.hpfHz,
                };
                pr.gains.forEach((g, idx) => {
                  patch[`b${idx + 1}Gain`] = g;
                });
                onUpdateParams(patch);
              }}
            >
              <option value="">Preset...</option>
              {Object.entries(EQ8_PRESETS).map(([key, pr]) => (
                <option key={key} value={key}>
                  {pr.label}
                </option>
              ))}
            </select>
            <button
              type="button"
              className={`wb-btn-xs ${activeBand.enabled ? 'is-green' : ''}`}
              aria-pressed={activeBand.enabled}
              onClick={() => updateEqParams({ [`b${bandNum}Enabled`]: !activeBand.enabled })}
            >
              {activeBand.enabled ? 'ON' : 'OFF'}
            </button>
            <button
              type="button"
              className={`wb-btn-xs ${eqInstancesOpen ? 'is-cyan' : ''}`}
              aria-pressed={eqInstancesOpen}
              onClick={() => setEqInstancesOpen((v) => !v)}
            >
              INST
            </button>
            <button
              type="button"
              className="wb-btn-xs"
              aria-label="Switch EQ parameter page"
              onClick={() => setEqMobilePage((pg) => ((pg + 1) % 4) as 0 | 1 | 2 | 3)}
            >
              {eqMobilePage + 1}/4
            </button>
          </div>
          {renderInstanceStrip()}
          <div className="wb-eq8-main">
            <div className="wb-spec-box">
              <SpectrumEqCanvas
                bands={canvasBands}
                bypassed={!device.enabled || Boolean(device.bypassed)}
                compact
                activeBandId={activeBand.id}
                onSelectBand={(id) => id && setSelectedEqBandId(id)}
                onDragStart={pushHistory}
                onChangeBand={(id, patch) => {
                  const idx = parseBandIndex(id, bandNum);
                  const update: Record<string, number | string | boolean> = {
                    ...buildEqTypePatch(p),
                  };
                  if (patch.freq !== undefined) update[`b${idx}Freq`] = patch.freq;
                  if (patch.gainDb !== undefined) update[`b${idx}Gain`] = patch.gainDb;
                  if (patch.q !== undefined) update[`b${idx}Q`] = patch.q;
                  if (patch.type !== undefined) update[`b${idx}Type`] = patch.type;
                  if (patch.enabled !== undefined) update[`b${idx}Enabled`] = patch.enabled;
                  onUpdateParams(update);
                }}
              />
            </div>
            <div className="wb-eq8-side">
              {(eqMobilePage === 2 || eqMobilePage === 3) && (
                <div className="wb-eq8-m-p3-row" role="group" aria-label={`Band ${bandNum} mode and phase`}>
                  <select
                    className="wb-mini-select"
                    aria-label={`Band ${bandNum} filter type`}
                    value={activeBand.type}
                    onChange={(e) => updateEqParams({ [`b${bandNum}Type`]: e.target.value })}
                  >
                    {EQ_BAND_TYPES.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.label}
                      </option>
                    ))}
                  </select>
                  <select
                    className="wb-mini-select"
                    aria-label={`Band ${bandNum} slope`}
                    value={bandSlope}
                    onChange={(e) => updateEqParams({ [`b${bandNum}Slope`]: e.target.value })}
                  >
                    {EQ_SLOPE_OPTIONS.map((sl) => (
                      <option key={sl.id} value={sl.id}>
                        {sl.label}
                      </option>
                    ))}
                  </select>
                  <select
                    className="wb-mini-select"
                    aria-label={`Band ${bandNum} stereo routing`}
                    value={bandMode}
                    onChange={(e) => updateEqParams({ [`b${bandNum}Mode`]: e.target.value })}
                  >
                    {EQ_BAND_MODES.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.label}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className={`wb-btn-xs ${phaseMode !== 'minimum' ? 'is-green' : ''}`}
                    onClick={cyclePhaseMode}
                  >
                    {EQ_PHASE_MODES.find((m) => m.id === phaseMode)?.label ?? 'MIN'} Ø
                  </button>
                  <button
                    type="button"
                    className={`wb-btn-xs ${dynSidechain ? 'is-cyan' : ''}`}
                    aria-pressed={dynSidechain}
                    onClick={() => updateEqParams({ [`b${bandNum}DynSidechain`]: !dynSidechain })}
                  >
                    SC
                  </button>
                </div>
              )}
              <div className="wb-eq8-ctrl-grid">
                {eqMobilePage === 0 ? (
                  <>
                    <ParamSlider {...midiProps} paramKey={`b${bandNum}Freq`} label={`B${bandNum} FREQ`} value={activeBand.freq} min={20} max={18000} logScale defaultValue={bandDefaultFreq} color="var(--primary)" format={formatFreqHz} onChange={(v) => updateEqParams({ [`b${bandNum}Freq`]: v, [`b${bandNum}Enabled`]: true })} />
                    <ParamSlider {...midiProps} paramKey={`b${bandNum}Gain`} label={`B${bandNum} GAIN`} value={activeBand.gainDb} min={-12} max={12} step={0.1} defaultValue={0} color="var(--mint)" format={(v) => `${v > 0 ? '+' : ''}${v.toFixed(1)}dB`} onChange={(v) => updateEqParams({ [`b${bandNum}Gain`]: v, [`b${bandNum}Enabled`]: true })} />
                  </>
                ) : eqMobilePage === 1 ? (
                  <>
                    <ParamSlider {...midiProps} paramKey={`b${bandNum}Q`} label={`B${bandNum} Q`} value={activeBand.q} min={0.3} max={12} step={0.1} defaultValue={1.0} color="var(--amber)" format={(v) => v.toFixed(1)} onChange={(v) => updateEqParams({ [`b${bandNum}Q`]: v })} />
                    <ParamSlider {...midiProps} paramKey="hpfHz" label="HPF" value={hpfHz} min={0} max={400} step={1} defaultValue={0} color="var(--accent)" format={(v) => (v < 18 ? 'OFF' : `${Math.round(v)}Hz`)} onChange={(v) => updateEqParams({ hpfHz: v < 18 ? 0 : v })} />
                  </>
                ) : eqMobilePage === 2 ? (
                  <>
                    <ParamSlider {...midiProps} paramKey={`b${bandNum}DynThreshold`} label="DYN THR" value={dynThreshold} min={-60} max={0} step={0.5} defaultValue={-18} color="var(--primary)" format={(v) => `${v.toFixed(0)}dB`} onChange={(v) => updateEqParams({ [`b${bandNum}DynThreshold`]: v })} />
                    <ParamSlider {...midiProps} paramKey={`b${bandNum}DynRange`} label="DYN RNG" value={dynRange} min={-18} max={18} step={0.5} defaultValue={0} color="var(--amber)" format={(v) => `${v > 0 ? '+' : ''}${v.toFixed(1)}dB`} onChange={(v) => updateEqParams({ [`b${bandNum}DynRange`]: v })} />
                  </>
                ) : (
                  <>
                    <ParamSlider {...midiProps} paramKey={`b${bandNum}SpectralDyn`} label="SPECTRAL" value={spectralDyn} min={0} max={1} step={0.02} defaultValue={0} color="var(--violet)" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => updateEqParams({ [`b${bandNum}SpectralDyn`]: v })} />
                    <ParamSlider {...midiProps} paramKey={`b${bandNum}DynKneeDb`} label="DYN KNEE" value={dynKneeDb} min={0} max={24} step={0.5} defaultValue={6} color="var(--accent)" format={(v) => `${v.toFixed(1)}dB`} onChange={(v) => updateEqParams({ [`b${bandNum}DynKneeDb`]: v })} />
                  </>
                )}
              </div>
            </div>
          </div>
        </div>
      );
    }

    return (
      <div data-guide="fx.module.eq" className="wb-dev-body wb-dev-eq8 active-module">
        <div className="wb-dev-subbar">
          <div className="wb-pill-strip">
            {Object.entries(EQ8_PRESETS).map(([key, pr]) => (
              <Tooltip
                key={key}
                title={`EQ Preset: ${pr.label}`}
                description={key === 'flat' ? 'Reset primary EQ bands to 0.0 dB' : `Apply ${pr.label.toLowerCase()} EQ curve and ${pr.hpfHz} Hz HPF`}
              >
                <button
                  type="button"
                  className="wb-preset-pill"
                  onClick={() => {
                    pushHistory();
                    const patch: Record<string, number | string> = {
                      ...buildEqTypePatch(p),
                      hpfHz: pr.hpfHz,
                    };
                    pr.gains.forEach((g, idx) => {
                      patch[`b${idx + 1}Gain`] = g;
                    });
                    onUpdateParams(patch);
                  }}
                >
                  {pr.label}
                </button>
              </Tooltip>
            ))}
            {([0, 1, 2] as const).map((bk) => (
              <button
                key={bk}
                type="button"
                className={`wb-preset-pill ${eqBandBank === bk ? 'active' : ''}`}
                aria-pressed={eqBandBank === bk}
                onClick={() => {
                  setEqBandBank(bk);
                  setSelectedEqBandId(`b${bk * 8 + 1}`);
                }}
              >
                {bk === 0 ? 'B1–8' : bk === 1 ? 'B9–16' : 'B17–24'}
              </button>
            ))}
          </div>
          <div className="wb-pill-strip">
            {EQ_PHASE_MODES.map((pm) => (
              <Tooltip key={pm.id} title={`${pm.label} Phase`} description={pm.desc}>
                <button
                  type="button"
                  className={`wb-btn-xs ${phaseMode === pm.id ? 'is-green' : ''}`}
                  aria-pressed={phaseMode === pm.id}
                  onClick={() => setPhaseMode(pm.id)}
                >
                  {pm.label}
                </button>
              </Tooltip>
            ))}
            <Tooltip title="Cross-Instance Strip" description="Inspect and jump across EQ and dynamics instances on all tracks">
              <button
                type="button"
                className={`wb-btn-xs ${eqInstancesOpen ? 'is-cyan' : ''}`}
                aria-pressed={eqInstancesOpen}
                onClick={() => setEqInstancesOpen((v) => !v)}
              >
                INSTANCES
              </button>
            </Tooltip>
            <button
              type="button"
              className="wb-btn-xs"
              aria-label="Toggle EQ parameter bank"
              onClick={() => setEqParamBank((cur) => (cur === 0 ? 1 : 0))}
            >
              {eqParamBank === 0 ? 'MAIN 1/2' : 'DYN 2/2'}
            </button>
          </div>
        </div>

        {renderInstanceStrip()}

        <div className="wb-eq8-main">
          <div className="wb-spec-box">
            <SpectrumEqCanvas
              bands={canvasBands}
              bypassed={!device.enabled || Boolean(device.bypassed)}
              activeBandId={activeBand.id}
              onSelectBand={(id) => id && setSelectedEqBandId(id)}
              onDragStart={pushHistory}
              onChangeBand={(id, patch) => {
                const idx = parseBandIndex(id, bandNum);
                const update: Record<string, number | string | boolean> = {
                  ...buildEqTypePatch(p),
                };
                if (patch.freq !== undefined) update[`b${idx}Freq`] = patch.freq;
                if (patch.gainDb !== undefined) update[`b${idx}Gain`] = patch.gainDb;
                if (patch.q !== undefined) update[`b${idx}Q`] = patch.q;
                if (patch.type !== undefined) update[`b${idx}Type`] = patch.type;
                if (patch.enabled !== undefined) update[`b${idx}Enabled`] = patch.enabled;
                onUpdateParams(update);
              }}
            />
          </div>

          <div className="wb-eq8-side">
            <div className="wb-eq8-band-tabs">
              {bankBands.map((b) => (
                <Tooltip
                  key={b.id}
                  title={`Band ${b.label}${b.enabled ? '' : ' (Off)'}`}
                  description={`${formatFreqHz(b.freq)} · ${b.gainDb >= 0 ? '+' : ''}${b.gainDb.toFixed(1)} dB`}
                >
                  <button
                    type="button"
                    className={`wb-eq8-band-tab ${b.id === activeBand.id ? 'active' : ''} ${b.enabled ? '' : 'is-off'}`}
                    onClick={() => setSelectedEqBandId(b.id)}
                  >
                    {b.label}
                  </button>
                </Tooltip>
              ))}
            </div>

            <div className="wb-eq8-mode-row" role="group" aria-label={`Band ${bandNum} filter and routing`}>
              <Tooltip title={activeBand.enabled ? `Disable Band ${bandNum}` : `Enable Band ${bandNum}`}>
                <button
                  type="button"
                  className={`wb-preset-pill ${activeBand.enabled ? 'active' : ''}`}
                  aria-pressed={activeBand.enabled}
                  onClick={() => updateEqParams({ [`b${bandNum}Enabled`]: !activeBand.enabled })}
                >
                  {activeBand.enabled ? 'ON' : 'OFF'}
                </button>
              </Tooltip>
              <select
                className="wb-mini-select"
                aria-label={`Band ${bandNum} filter type`}
                value={activeBand.type}
                onChange={(e) => updateEqParams({ [`b${bandNum}Type`]: e.target.value })}
              >
                {EQ_BAND_TYPES.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.label}
                  </option>
                ))}
              </select>
              <select
                className="wb-mini-select"
                aria-label={`Band ${bandNum} slope`}
                value={bandSlope}
                onChange={(e) => updateEqParams({ [`b${bandNum}Slope`]: e.target.value })}
              >
                {EQ_SLOPE_OPTIONS.map((sl) => (
                  <option key={sl.id} value={sl.id}>
                    {sl.label}
                  </option>
                ))}
              </select>
              {EQ_BAND_MODES.map((m) => (
                <Tooltip key={m.id} title={`B${bandNum} ${m.label}`} description={m.desc}>
                  <button
                    type="button"
                    className={`wb-preset-pill ${bandMode === m.id ? 'active' : ''}`}
                    aria-pressed={bandMode === m.id}
                    onClick={() => updateEqParams({ [`b${bandNum}Mode`]: m.id })}
                  >
                    {m.label}
                  </button>
                </Tooltip>
              ))}
              <Tooltip
                title="Dynamic Sidechain Key"
                description="Trigger this band's dynamic cut/boost from the track's external sidechain key"
              >
                <button
                  type="button"
                  className={`wb-preset-pill ${dynSidechain ? 'active' : ''}`}
                  aria-pressed={dynSidechain}
                  onClick={() => updateEqParams({ [`b${bandNum}DynSidechain`]: !dynSidechain })}
                >
                  SC
                </button>
              </Tooltip>
            </div>

            <div className="wb-eq8-ctrl-grid">
              {eqParamBank === 0 ? (
                <>
                  <ParamSlider {...midiProps} paramKey={`b${bandNum}Freq`} label={`B${bandNum} FREQ`} value={activeBand.freq} min={20} max={18000} logScale defaultValue={bandDefaultFreq} color="var(--primary)" format={formatFreqHz} onChange={(v) => updateEqParams({ [`b${bandNum}Freq`]: v, [`b${bandNum}Enabled`]: true })} />
                  <ParamSlider {...midiProps} paramKey={`b${bandNum}Gain`} label={`B${bandNum} GAIN`} value={activeBand.gainDb} min={-12} max={12} step={0.1} defaultValue={0} color="var(--mint)" format={(v) => `${v > 0 ? '+' : ''}${v.toFixed(1)}dB`} onChange={(v) => updateEqParams({ [`b${bandNum}Gain`]: v, [`b${bandNum}Enabled`]: true })} />
                  <ParamSlider {...midiProps} paramKey={`b${bandNum}Q`} label={`B${bandNum} Q`} value={activeBand.q} min={0.3} max={12} step={0.1} defaultValue={1.0} color="var(--amber)" format={(v) => v.toFixed(1)} onChange={(v) => updateEqParams({ [`b${bandNum}Q`]: v })} />
                  <ParamSlider {...midiProps} paramKey="hpfHz" label="HPF" value={hpfHz} min={0} max={400} step={1} defaultValue={0} color="var(--accent)" format={(v) => (v < 18 ? 'OFF' : `${Math.round(v)}Hz`)} onChange={(v) => updateEqParams({ hpfHz: v < 18 ? 0 : v })} />
                  <ParamSlider {...midiProps} paramKey={`b${bandNum}DynThreshold`} label="DYN THR" value={dynThreshold} min={-60} max={0} step={0.5} defaultValue={-18} color="var(--primary)" format={(v) => `${v.toFixed(0)}dB`} onChange={(v) => updateEqParams({ [`b${bandNum}DynThreshold`]: v })} />
                  <ParamSlider {...midiProps} paramKey={`b${bandNum}DynRange`} label="DYN RNG" value={dynRange} min={-18} max={18} step={0.5} defaultValue={0} color="var(--amber)" format={(v) => `${v > 0 ? '+' : ''}${v.toFixed(1)}dB`} onChange={(v) => updateEqParams({ [`b${bandNum}DynRange`]: v })} />
                </>
              ) : (
                <>
                  <ParamSlider {...midiProps} paramKey={`b${bandNum}SpectralDyn`} label="SPECTRAL" value={spectralDyn} min={0} max={1} step={0.02} defaultValue={0} color="var(--violet)" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => updateEqParams({ [`b${bandNum}SpectralDyn`]: v })} />
                  <ParamSlider {...midiProps} paramKey={`b${bandNum}DynAttackMs`} label="DYN ATK" value={dynAttackMs} min={1} max={100} step={1} defaultValue={12} color="var(--amber)" format={(v) => `${Math.round(v)}ms`} onChange={(v) => updateEqParams({ [`b${bandNum}DynAttackMs`]: v })} />
                  <ParamSlider {...midiProps} paramKey={`b${bandNum}DynReleaseMs`} label="DYN REL" value={dynReleaseMs} min={10} max={1000} step={10} defaultValue={120} color="var(--amber)" format={(v) => `${Math.round(v)}ms`} onChange={(v) => updateEqParams({ [`b${bandNum}DynReleaseMs`]: v })} />
                  <ParamSlider {...midiProps} paramKey={`b${bandNum}DynKneeDb`} label="DYN KNEE" value={dynKneeDb} min={0} max={24} step={0.5} defaultValue={6} color="var(--accent)" format={(v) => `${v.toFixed(1)}dB`} onChange={(v) => updateEqParams({ [`b${bandNum}DynKneeDb`]: v })} />
                </>
              )}
            </div>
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
    const scHpfHz = numParam(p, 'scHpfHz', 80);
    const lookaheadMs = numParam(p, 'lookaheadMs', 0);
    const mix = numParam(p, 'mix', 1);
    const xoLowHz = numParam(p, 'xoLowHz', 250);
    const xoHighHz = numParam(p, 'xoHighHz', 3500);
    const upRatio = numParam(p, 'upRatio', 4);
    const upThreshDb = numParam(p, 'upThreshDb', -36);
    const hyperDepth = numParam(p, 'hyperDepth', 0.5);
    const stereoLink = numParam(p, 'stereoLink', 1);
    const msMode = boolParam(p, 'msMode', false);
    const mbBands = Math.max(3, Math.min(6, Math.round(numParam(p, 'mbBands', 3))));
    const bus = track.bus ?? DEFAULT_BUS;
    const keyCandidates = tracks.filter((t) => t.id !== track.id && t.id !== 'master');

    const compControls: React.ReactNode[] = [
      <ParamSlider key="threshold" {...midiProps} paramKey="threshold" label="THRESH" value={threshold} min={-48} max={0} step={0.5} defaultValue={-18} color="var(--primary)" format={(v) => `${v.toFixed(1)}dB`} onChange={(v) => onUpdateParams({ threshold: v })} />,
      <ParamSlider key="ratio" {...midiProps} paramKey="ratio" label="RATIO" value={ratio} min={1} max={20} step={0.5} defaultValue={3.5} color="var(--mint)" format={(v) => `${v.toFixed(1)}:1`} onChange={(v) => onUpdateParams({ ratio: v })} />,
      <ParamSlider key="knee" {...midiProps} paramKey="knee" label="KNEE" value={knee} min={0} max={24} step={0.5} defaultValue={6} color="var(--violet)" format={(v) => `${v.toFixed(1)}dB`} onChange={(v) => onUpdateParams({ knee: v })} />,
      <ParamSlider key="attackMs" {...midiProps} paramKey="attackMs" label="ATTACK" value={attackMs} min={0.5} max={100} step={0.5} defaultValue={10} color="var(--amber)" format={(v) => `${v.toFixed(1)}ms`} onChange={(v) => onUpdateParams({ attackMs: v })} />,
      <ParamSlider key="releaseMs" {...midiProps} paramKey="releaseMs" label="RELEASE" value={releaseMs} min={10} max={1000} step={10} defaultValue={120} color="var(--amber)" format={(v) => `${Math.round(v)}ms`} onChange={(v) => onUpdateParams({ releaseMs: v })} />,
      <ParamSlider key="makeupDb" {...midiProps} paramKey="makeupDb" label="MAKEUP" value={makeupDb} min={-6} max={18} step={0.5} defaultValue={0} color="var(--accent)" format={(v) => `${v > 0 ? '+' : ''}${v.toFixed(1)}dB`} onChange={(v) => onUpdateParams({ makeupDb: v })} />,
      ...(mode === 'hyper'
        ? [
            <ParamSlider key="hyperDepth" {...midiProps} paramKey="hyperDepth" label="HYPER AMT" value={hyperDepth} min={0} max={1} step={0.02} defaultValue={0.5} color="var(--secondary)" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ hyperDepth: v })} />,
            <ParamSlider key="upRatio" {...midiProps} paramKey="upRatio" label="UP RATIO" value={upRatio} min={1} max={20} step={0.5} defaultValue={4} color="var(--primary)" format={(v) => `${v.toFixed(1)}:1`} onChange={(v) => onUpdateParams({ upRatio: v })} />,
            <ParamSlider key="upThreshDb" {...midiProps} paramKey="upThreshDb" label="UP THRESH" value={upThreshDb} min={-60} max={0} step={0.5} defaultValue={-36} color="var(--mint)" format={(v) => `${v.toFixed(1)}dB`} onChange={(v) => onUpdateParams({ upThreshDb: v })} />,
          ]
        : []),
      <ParamSlider key="mix" {...midiProps} paramKey="mix" label="MIX" value={mix} min={0} max={1} step={0.02} defaultValue={1} color="var(--mint)" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ mix: v })} />,
      <ParamSlider key="stereoLink" {...midiProps} paramKey="stereoLink" label="ST LINK" value={stereoLink} min={0} max={1} step={0.02} defaultValue={1} color="var(--accent)" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ stereoLink: v })} />,
      <ParamSlider key="scHpfHz" {...midiProps} paramKey="scHpfHz" label="SC HPF" value={scHpfHz} min={20} max={500} logScale defaultValue={80} color="var(--primary)" format={(v) => `${Math.round(v)}Hz`} onChange={(v) => onUpdateParams({ scHpfHz: v })} />,
      <ParamSlider key="lookaheadMs" {...midiProps} paramKey="lookaheadMs" label="LOOKAHEAD" value={lookaheadMs} min={0} max={20} step={0.5} defaultValue={0} color="var(--amber)" format={(v) => `${v.toFixed(1)}ms`} onChange={(v) => onUpdateParams({ lookaheadMs: v })} />,
      ...(mode === 'multiband' || mode === 'hyper'
        ? [
            <ParamSlider key="xoLowHz" {...midiProps} paramKey="xoLowHz" label="XO LOW" value={xoLowHz} min={60} max={800} logScale defaultValue={250} color="var(--accent)" format={formatFreqHz} onChange={(v) => onUpdateParams({ xoLowHz: v })} />,
            <ParamSlider key="xoHighHz" {...midiProps} paramKey="xoHighHz" label="XO HIGH" value={xoHighHz} min={1200} max={10000} logScale defaultValue={3500} color="var(--secondary)" format={formatFreqHz} onChange={(v) => onUpdateParams({ xoHighHz: v })} />,
          ]
        : []),
    ];
    const compBank = sliceBank(compControls, 6, 4);

    return (
      <div data-guide="fx.module.compressor" className="wb-dev-body wb-dev-comp active-module">
        <div className="wb-dev-subbar">
          <div className="wb-pill-strip">
            {([
              { id: 'vca', label: 'VCA', desc: 'Clean, punchy precision dynamics control' },
              { id: 'fet', label: 'FET', desc: 'Fast feedback transient grab and character' },
              { id: 'opto', label: 'OPTO', desc: 'Smooth nonlinear optical leveling' },
              { id: 'bus', label: 'BUS', desc: 'Glue compression for mix cohesion' },
              { id: 'multiband', label: 'M-BAND', desc: 'Phase-aligned 3 to 6-band crossover dynamics' },
              { id: 'serial', label: 'SERIAL', desc: 'Two-stage Opto leveling into fast FET peak catch' },
              { id: 'hyper', label: 'HYPER', desc: 'Upward and downward multi-band compression for rave punch' },
            ] as const).map((m) => (
              <Tooltip key={m.id} title={`${m.label} Mode`} description={m.desc}>
                <button
                  type="button"
                  className={`wb-preset-pill ${mode === m.id ? 'active' : ''}`}
                  onClick={() => onUpdateParams({ mode: m.id })}
                >
                  {m.label}
                </button>
              </Tooltip>
            ))}
            {(mode === 'multiband' || mode === 'hyper') && (
              <select
                className="wb-mini-select"
                aria-label="Multiband count"
                value={mbBands}
                onChange={(e) => onUpdateParams({ mbBands: Number(e.target.value) })}
              >
                {[3, 4, 5, 6].map((cnt) => (
                  <option key={cnt} value={cnt}>
                    {cnt} BANDS
                  </option>
                ))}
              </select>
            )}
          </div>
          <div className="wb-pill-strip">
            <button
              type="button"
              className={`wb-btn-xs ${msMode ? 'is-cyan' : ''}`}
              aria-pressed={msMode}
              onClick={() => onUpdateParams({ msMode: !msMode })}
            >
              {msMode ? 'M/S' : 'L/R'}
            </button>
            <Tooltip
              title="Sidechain Key Input"
              description="Duck this track using another track's signal or internal detection"
            >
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
            </Tooltip>
            {renderStockBankPager(compBank.safePage, compBank.total)}
          </div>
        </div>

        <div className="wb-dev-split-scope">
          <div className="wb-comp-curve-box">
            <CompTransferCanvas threshold={threshold} ratio={ratio} knee={knee} trackId={track.id} />
          </div>
          <div className="wb-param-grid-3">{compBank.visible}</div>
        </div>
      </div>
    );
  }

  if (device.kind === 'clipper') {
    const ceiling = numParam(p, 'ceiling', -0.3);
    const drive = numParam(p, 'drive', 0);
    const knee = numParam(p, 'knee', 0.15);
    const mode = strParam(p, 'mode', 'knee').toLowerCase();
    const bias = numParam(p, 'bias', 0);
    const wet = numParam(p, 'wet', 1);
    const output = numParam(p, 'output', 0);
    const delta = boolParam(p, 'delta', false);
    const osMode = strParam(p, 'osMode', 'auto').toLowerCase();

    const clipControls: React.ReactNode[] = [
      <ParamSlider key="ceiling" {...midiProps} paramKey="ceiling" label="CEILING" value={ceiling} min={-18} max={0} step={0.1} defaultValue={-0.3} color="var(--amber)" format={(v) => `${v.toFixed(1)}dB`} onChange={(v) => onUpdateParams({ ceiling: v })} />,
      <ParamSlider key="drive" {...midiProps} paramKey="drive" label="DRIVE" value={drive} min={-12} max={24} step={0.2} defaultValue={0} color="var(--secondary)" format={(v) => `${v > 0 ? '+' : ''}${v.toFixed(1)}dB`} onChange={(v) => onUpdateParams({ drive: v })} />,
      <ParamSlider key="knee" {...midiProps} paramKey="knee" label="KNEE" value={knee} min={0} max={1} step={0.02} defaultValue={0.15} color="var(--orange)" format={(v) => (v <= 0.01 ? 'HARD' : `${Math.round(v * 100)}%`)} onChange={(v) => onUpdateParams({ knee: v })} />,
      <ParamSlider key="bias" {...midiProps} paramKey="bias" label="BIAS" value={bias} min={-1} max={1} step={0.02} defaultValue={0} color="var(--violet)" format={(v) => v.toFixed(2)} onChange={(v) => onUpdateParams({ bias: v })} />,
      <ParamSlider key="output" {...midiProps} paramKey="output" label="OUTPUT" value={output} min={-18} max={12} step={0.2} defaultValue={0} color="var(--primary)" format={(v) => `${v > 0 ? '+' : ''}${v.toFixed(1)}dB`} onChange={(v) => onUpdateParams({ output: v })} />,
      <ParamSlider key="wet" {...midiProps} paramKey="wet" label="MIX" value={wet} min={0} max={1} step={0.02} defaultValue={1} color="var(--mint)" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ wet: v })} />,
    ];
    const clipBank = sliceBank(clipControls, 6, 4);

    return (
      <div data-guide="fx.module.distortion" className="wb-dev-body active-module">
        <div className="wb-dev-subbar">
          <div className="wb-pill-strip">
            {([
              { id: 'knee', label: 'KNEE', desc: 'Variable hard to soft knee peak clipping' },
              { id: 'quintic', label: 'QUINTIC', desc: 'Smooth 5th-order polynomial soft clipping' },
              { id: 'tanh', label: 'TANH', desc: 'Warm analog saturation clipping' },
              { id: 'cubic', label: 'CUBIC', desc: 'Punchy 3rd-order harmonic clipping' },
              { id: 'fold', label: 'FOLD', desc: 'Harmonic peak wavefolding' },
            ] as const).map((m) => (
              <Tooltip key={m.id} title={`${m.label} Curve`} description={m.desc}>
                <button
                  type="button"
                  className={`wb-preset-pill ${mode === m.id ? 'active' : ''}`}
                  aria-pressed={mode === m.id}
                  onClick={() => onUpdateParams({ mode: m.id })}
                >
                  {m.label}
                </button>
              </Tooltip>
            ))}
          </div>
          <div className="wb-pill-strip">
            <select
              className="wb-mini-select"
              aria-label="Clipper oversampling"
              value={osMode}
              onChange={(e) => onUpdateParams({ osMode: e.target.value })}
            >
              <option value="auto">OS: AUTO</option>
              <option value="1x">OS: 1×</option>
              <option value="4x">OS: 4×</option>
              <option value="8x">OS: 8×</option>
            </select>
            <Tooltip title="Delta Audition (Δ)" description="Listen only to the clipped peak residual">
              <button
                type="button"
                className={`wb-btn-xs ${delta ? 'is-amber' : ''}`}
                aria-pressed={delta}
                onClick={() => onUpdateParams({ delta: !delta })}
              >
                Δ {delta ? 'ON' : 'OFF'}
              </button>
            </Tooltip>
            {renderStockBankPager(clipBank.safePage, clipBank.total)}
          </div>
        </div>
        <div className="wb-dev-split-scope">
          <div className="wb-comp-curve-box">
            <ClipperCurveCanvas ceiling={ceiling} drive={drive} knee={knee} mode={mode} bias={bias} />
          </div>
          <div className="wb-param-grid-3">{clipBank.visible}</div>
        </div>
      </div>
    );
  }

  if (device.kind === 'limiter') {
    const ceilingDb = numParam(p, 'ceilingDb', -1);
    const driveDb = numParam(p, 'driveDb', 0);
    const releaseMs = numParam(p, 'releaseMs', 80);
    const lookaheadMs = numParam(p, 'lookaheadMs', 2);
    const targetLufs = numParam(p, 'targetLufs', numParam(p, 'lufsTarget', 0));
    const lufsActive = targetLufs < -0.5;
    if (lufsActive) {
      lastLufsRef.current = Math.max(-24, Math.min(-6, targetLufs));
    }
    const clipEnable = boolParam(p, 'clipEnable', false);
    const clipKnee = numParam(p, 'clipKnee', 0);
    const liftDb = numParam(p, 'liftDb', 0);
    const deltaListen = boolParam(p, 'deltaListen', false);
    const style = strParam(p, 'style', 'transparent').toLowerCase();
    const transientLink = numParam(p, 'transientLink', 1);
    const releaseLink = numParam(p, 'releaseLink', 1);
    const unityBypass = boolParam(p, 'unityBypass', false);
    const ditherBits = Math.round(numParam(p, 'ditherBits', 0));
    const rawShape = strParam(p, 'ditherShape', 'tpdf').toLowerCase();
    const ditherShape: 'none' | 'tpdf' | 'shaped' =
      rawShape === 'none' || rawShape === 'shaped' ? rawShape : 'tpdf';

    const limControls: React.ReactNode[] = [
      <ParamSlider key="ceilingDb" {...midiProps} paramKey="ceilingDb" label="CEILING" value={ceilingDb} min={-6} max={0} step={0.1} defaultValue={-1} color="var(--amber)" format={(v) => `${v.toFixed(1)}dBTP`} onChange={(v) => onUpdateParams({ ceilingDb: v })} />,
      <ParamSlider key="driveDb" {...midiProps} paramKey="driveDb" label="DRIVE" value={driveDb} min={-6} max={18} step={0.2} defaultValue={0} color="var(--accent)" format={(v) => `${v > 0 ? '+' : ''}${v.toFixed(1)}dB`} onChange={(v) => onUpdateParams({ driveDb: v })} />,
      <ParamSlider key="clipKnee" {...midiProps} paramKey="clipKnee" label="SOFTNESS" value={clipKnee} min={0} max={1} step={0.02} defaultValue={0} color="var(--orange)" format={(v) => (v <= 0.01 ? (clipEnable ? 'HARD' : 'OFF') : `${Math.round(v * 100)}%`)} onChange={(v) => onUpdateParams({ clipKnee: v })} />,
      <ParamSlider key="liftDb" {...midiProps} paramKey="liftDb" label="UPWARD LIFT" value={liftDb} min={0} max={12} step={0.2} defaultValue={0} color="var(--mint)" format={(v) => `+${v.toFixed(1)}dB`} onChange={(v) => onUpdateParams({ liftDb: v })} />,
      <ParamSlider key="releaseMs" {...midiProps} paramKey="releaseMs" label="RELEASE" value={releaseMs} min={10} max={500} step={5} defaultValue={80} color="var(--primary)" format={(v) => `${Math.round(v)}ms`} onChange={(v) => onUpdateParams({ releaseMs: v })} />,
      <ParamSlider key="lookaheadMs" {...midiProps} paramKey="lookaheadMs" label="LOOKAHEAD" value={lookaheadMs} min={0.2} max={10} step={0.2} defaultValue={2} color="var(--primary)" format={(v) => `${v.toFixed(1)}ms`} onChange={(v) => onUpdateParams({ lookaheadMs: v })} />,
      <ParamSlider
        key="targetLufs"
        {...midiProps}
        paramKey="targetLufs"
        label="TARGET"
        value={lufsActive ? targetLufs : lastLufsRef.current}
        min={-24}
        max={-6}
        step={0.5}
        defaultValue={-14}
        color="var(--mint)"
        format={(v) => (lufsActive ? `${v.toFixed(1)} LUFS` : 'OFF')}
        onChange={(v) => {
          lastLufsRef.current = v;
          onUpdateParams({ targetLufs: v });
        }}
      />,
      <ParamSlider key="transientLink" {...midiProps} paramKey="transientLink" label="TRNS LINK" value={transientLink} min={0} max={1} step={0.02} defaultValue={1} color="var(--accent)" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ transientLink: v })} />,
      <ParamSlider key="releaseLink" {...midiProps} paramKey="releaseLink" label="REL LINK" value={releaseLink} min={0} max={1} step={0.02} defaultValue={1} color="var(--violet)" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ releaseLink: v })} />,
    ];
    const limBank = sliceBank(limControls, 8, 4);

    return (
      <div className="wb-dev-body active-module">
        <div className="wb-dev-subbar">
          <div className="wb-pill-strip">
            <select
              className="wb-mini-select"
              aria-label="Limiter style"
              value={style}
              onChange={(e) => onUpdateParams({ style: e.target.value })}
            >
              <option value="transparent">TRANSPARENT</option>
              <option value="modern">MODERN</option>
              <option value="punchy">PUNCHY</option>
              <option value="bus">BUS</option>
            </select>
            {([0, 16, 24] as const).map((bits) => (
              <Tooltip
                key={bits}
                title={bits === 0 ? 'Dither Off' : `${bits}-Bit Output Dither`}
                description={bits === 0 ? 'Full floating-point output without dither' : `Apply clean ${bits}-bit output quantization dither`}
              >
                <button
                  type="button"
                  className={`wb-preset-pill ${ditherBits === bits ? 'active' : ''}`}
                  aria-pressed={ditherBits === bits}
                  onClick={() => onUpdateParams({ ditherBits: bits })}
                >
                  {bits === 0 ? 'NO DITHER' : `${bits}-BIT`}
                </button>
              </Tooltip>
            ))}
            <Tooltip title="Dither Shape" description="Select quantization noise shaping curve">
              <select
                className="wb-mini-select"
                aria-label="Dither shape"
                value={ditherShape}
                onChange={(e) => onUpdateParams({ ditherShape: e.target.value })}
              >
                <option value="none">SHAPE: OFF</option>
                <option value="tpdf">TPDF</option>
                <option value="shaped">SHAPED</option>
              </select>
            </Tooltip>
          </div>
          <div className="wb-pill-strip">
            <Tooltip
              title="1:1 Unity Gain Audition"
              description="Match output level to pre-limiter loudness to hear pure limiting character"
            >
              <button
                type="button"
                className={`wb-btn-xs ${unityBypass ? 'is-cyan' : ''}`}
                aria-pressed={unityBypass}
                onClick={() => onUpdateParams({ unityBypass: !unityBypass })}
              >
                1:1
              </button>
            </Tooltip>
            <Tooltip
              title={lufsActive ? 'Disable LUFS Auto-Level Target' : 'Enable LUFS Auto-Level Target'}
              description="Toggle loudness auto-gain servo targeting -24 to -6 LUFS"
            >
              <button
                type="button"
                className={`wb-btn-xs ${lufsActive ? 'is-green' : ''}`}
                aria-pressed={lufsActive}
                onClick={() => onUpdateParams({ targetLufs: lufsActive ? 0 : lastLufsRef.current })}
              >
                LUFS {lufsActive ? 'ON' : 'OFF'}
              </button>
            </Tooltip>
            <Tooltip
              title="4× Oversampled Clipper"
              description="Engage the 4× oversampled hard/soft mastering clipper ahead of the limiter"
            >
              <button
                type="button"
                className={`wb-btn-xs ${clipEnable ? 'is-amber' : ''}`}
                aria-pressed={clipEnable}
                onClick={() => onUpdateParams({ clipEnable: !clipEnable })}
              >
                4× CLIP {clipEnable ? 'ON' : 'OFF'}
              </button>
            </Tooltip>
            <Tooltip
              title="Delta Listen (Δ)"
              description="Audition only the peaks and transients removed by the clipper and limiter"
            >
              <button
                type="button"
                className={`wb-btn-xs ${deltaListen ? 'is-amber' : ''}`}
                aria-pressed={deltaListen}
                onClick={() => onUpdateParams({ deltaListen: !deltaListen })}
              >
                Δ {deltaListen ? 'ON' : 'OFF'}
              </button>
            </Tooltip>
            {renderStockBankPager(limBank.safePage, limBank.total)}
          </div>
        </div>
        <div className="wb-param-grid-4">{limBank.visible}</div>
      </div>
    );
  }

  if (device.kind === 'reverb') {
    const freeze = boolParam(p, 'freeze', false);
    const rawMode = p.mode;
    const spaceMode: 'algorithmic' | 'impulse' | 'vintage' | 'bloom' | 'gated' =
      typeof rawMode === 'string'
        ? (rawMode === 'impulse' || rawMode === 'vintage' || rawMode === 'bloom' || rawMode === 'gated'
            ? rawMode
            : 'algorithmic')
        : rawMode === 1
          ? 'impulse'
          : rawMode === 2
            ? 'vintage'
            : rawMode === 3
              ? 'bloom'
              : rawMode === 4
                ? 'gated'
                : 'algorithmic';
    const irName = strParam(p, 'irName', '');
    const irTrimStart = numParam(p, 'irTrimStart', 0);
    const irTrimEnd = numParam(p, 'irTrimEnd', 1);
    const irFadeInMs = numParam(p, 'irFadeInMs', 0);
    const irFadeOutMs = numParam(p, 'irFadeOutMs', 20);
    const irReverse = boolParam(p, 'irReverse', false);
    const irHpfHz = numParam(p, 'irHpfHz', 0);
    const irLpfHz = numParam(p, 'irLpfHz', 18000);

    const applyIrEdit = (patch: Record<string, number | boolean>) => {
      const next = {
        trimStart: typeof patch.irTrimStart === 'number' ? patch.irTrimStart : irTrimStart,
        trimEnd: typeof patch.irTrimEnd === 'number' ? patch.irTrimEnd : irTrimEnd,
        fadeInMs: typeof patch.irFadeInMs === 'number' ? patch.irFadeInMs : irFadeInMs,
        fadeOutMs: typeof patch.irFadeOutMs === 'number' ? patch.irFadeOutMs : irFadeOutMs,
        reverse: typeof patch.irReverse === 'boolean' ? patch.irReverse : irReverse,
        hpfHz: typeof patch.irHpfHz === 'number' ? patch.irHpfHz : irHpfHz,
        lpfHz: typeof patch.irLpfHz === 'number' ? patch.irLpfHz : irLpfHz,
      };
      onUpdateParams(patch);
      dawEngine.editReverbIr(track.id, device.id, next);
    };

    const handleLoadIrFile = async (file: File) => {
      setLoadingIr(true);
      try {
        await dawEngine.init().catch((err) => console.warn('[devices] reverb IR init failed:', err));
        const ir = await decodeIrFile(file);
        await applyIrToDevice(track.id, device.id, 'reverb', ir);
        onUpdateParams({
          mode: 'impulse',
          irName: ir.name,
          irBase64: ir.base64,
          irChannels: ir.channels,
          irSampleRate: ir.sampleRate,
          irTrimStart: 0,
          irTrimEnd: 1,
          irReverse: false,
        });
        toast.success(`Loaded impulse response: ${ir.name}`);
      } catch (err) {
        toast.error(sanitizeUiError(err, 'Could not decode impulse response file'));
      } finally {
        setLoadingIr(false);
      }
    };

    const handleClearIr = () => {
      dspHost.clearReverbIr(track.id, device.id);
      setIrEditOpen(false);
      onUpdateParams({ mode: 'algorithmic', irName: '', irBase64: '', irChannels: 0, irSampleRate: 0 });
      toast.info('Switched back to Algorithmic Reverb');
    };

    const reverbControls: React.ReactNode[] = irEditOpen && spaceMode === 'impulse'
      ? [
          <ParamSlider key="irTrimStart" {...midiProps} paramKey="irTrimStart" label="IR START" value={irTrimStart} min={0} max={0.9} step={0.01} defaultValue={0} color="var(--accent)" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => applyIrEdit({ irTrimStart: Math.min(v, irTrimEnd - 0.05) })} />,
          <ParamSlider key="irTrimEnd" {...midiProps} paramKey="irTrimEnd" label="IR END" value={irTrimEnd} min={0.1} max={1} step={0.01} defaultValue={1} color="var(--accent)" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => applyIrEdit({ irTrimEnd: Math.max(v, irTrimStart + 0.05) })} />,
          <ParamSlider key="irFadeInMs" {...midiProps} paramKey="irFadeInMs" label="IR FADE IN" value={irFadeInMs} min={0} max={500} step={5} defaultValue={0} color="var(--primary)" format={(v) => `${Math.round(v)}ms`} onChange={(v) => applyIrEdit({ irFadeInMs: v })} />,
          <ParamSlider key="irFadeOutMs" {...midiProps} paramKey="irFadeOutMs" label="IR FADE OUT" value={irFadeOutMs} min={0} max={1000} step={10} defaultValue={20} color="var(--primary)" format={(v) => `${Math.round(v)}ms`} onChange={(v) => applyIrEdit({ irFadeOutMs: v })} />,
          <ParamSlider key="irHpfHz" {...midiProps} paramKey="irHpfHz" label="IR HPF" value={irHpfHz} min={0} max={2000} step={10} defaultValue={0} color="var(--amber)" format={(v) => (v < 20 ? 'OFF' : formatFreqHz(v))} onChange={(v) => applyIrEdit({ irHpfHz: v < 20 ? 0 : v })} />,
          <ParamSlider key="irLpfHz" {...midiProps} paramKey="irLpfHz" label="IR LPF" value={irLpfHz} min={500} max={20000} logScale defaultValue={18000} color="var(--secondary)" format={formatFreqHz} onChange={(v) => applyIrEdit({ irLpfHz: v })} />,
        ]
      : [
          <ParamSlider key="decay" {...midiProps} paramKey="decay" label="DECAY" value={numParam(p, 'decay', 2.2)} min={0.2} max={20} step={0.1} defaultValue={2.2} color="var(--accent)" format={(v) => `${v.toFixed(1)}s`} onChange={(v) => onUpdateParams({ decay: v })} />,
          <ParamSlider key="predelayMs" {...midiProps} paramKey="predelayMs" label="PRE-DELAY" value={numParam(p, 'predelayMs', 18)} min={0} max={150} step={1} defaultValue={18} color="var(--primary)" format={(v) => `${Math.round(v)}ms`} onChange={(v) => onUpdateParams({ predelayMs: v })} />,
          <ParamSlider key="size" {...midiProps} paramKey="size" label="SIZE" value={numParam(p, 'size', 0.65)} min={0.3} max={2} step={0.02} defaultValue={0.65} color="var(--amber)" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ size: v })} />,
          <ParamSlider key="damping" {...midiProps} paramKey="damping" label="DAMPING" value={numParam(p, 'damping', 0.35)} min={0} max={1} step={0.02} defaultValue={0.35} color="var(--secondary)" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ damping: v })} />,
          <ParamSlider key="modDepth" {...midiProps} paramKey="modDepth" label="MOD" value={numParam(p, 'modDepth', 0.5)} min={0} max={1} step={0.02} defaultValue={0.5} color="var(--mint)" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ modDepth: v })} />,
          <ParamSlider key="width" {...midiProps} paramKey="width" label="WIDTH" value={numParam(p, 'width', 1)} min={0} max={1} step={0.02} defaultValue={1} color="var(--accent)" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ width: v })} />,
          <ParamSlider key="shimmer" {...midiProps} paramKey="shimmer" label="SHIMMER" value={numParam(p, 'shimmer', 0)} min={0} max={1} step={0.02} defaultValue={0} color="var(--violet)" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ shimmer: v })} />,
          <ParamSlider key="wet" {...midiProps} paramKey="wet" label="WET" value={numParam(p, 'wet', 0.28)} min={0} max={1} step={0.02} defaultValue={0.28} color="var(--primary)" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ wet: v })} />,
          <ParamSlider key="shimmerB" {...midiProps} paramKey="shimmerB" label="SHIMMER B" value={numParam(p, 'shimmerB', 0)} min={-12} max={12} step={1} defaultValue={0} color="var(--violet)" format={(v) => `${v > 0 ? '+' : ''}${Math.round(v)}st`} onChange={(v) => onUpdateParams({ shimmerB: v })} />,
          <ParamSlider key="quantBits" {...midiProps} paramKey="quantBits" label="QUANT BITS" value={numParam(p, 'quantBits', 12)} min={4} max={24} step={1} defaultValue={12} color="var(--orange)" format={(v) => `${Math.round(v)}b`} onChange={(v) => onUpdateParams({ quantBits: v })} />,
          <ParamSlider key="bloom" {...midiProps} paramKey="bloom" label="BLOOM" value={numParam(p, 'bloom', 0.5)} min={0} max={1} step={0.02} defaultValue={0.5} color="var(--mint)" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ bloom: v })} />,
          <ParamSlider key="freezeHpf" {...midiProps} paramKey="freezeHpf" label="FREEZE HPF" value={numParam(p, 'freezeHpf', 120)} min={20} max={2000} logScale defaultValue={120} color="var(--accent)" format={formatFreqHz} onChange={(v) => onUpdateParams({ freezeHpf: v })} />,
          <ParamSlider key="duck" {...midiProps} paramKey="duck" label="DUCK" value={numParam(p, 'duck', 0)} min={0} max={1} step={0.02} defaultValue={0} color="var(--amber)" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ duck: v })} />,
        ];
    const revBank = sliceBank(reverbControls, 8, 4);

    return (
      <div data-guide="fx.module.reverb" className="wb-dev-body active-module">
        <div className="wb-dev-subbar">
          <div className="wb-pill-strip">
            {([
              { id: 'algorithmic', label: 'ALGO', desc: 'Lush algorithmic hall reverb' },
              { id: 'impulse', label: 'IMPULSE', desc: 'True-stereo acoustic impulse reverb' },
              { id: 'vintage', label: 'VINTAGE', desc: '12-bit quantized vintage tank reverb' },
              { id: 'bloom', label: 'BLOOM', desc: 'Late-blooming modulated space tail' },
              { id: 'gated', label: 'GATED', desc: 'Punchy classic gated room reverb' },
            ] as const).map((m) => (
              <Tooltip key={m.id} title={`${m.label} Reverb`} description={m.desc}>
                <button
                  type="button"
                  className={`wb-preset-pill ${spaceMode === m.id ? 'active' : ''}`}
                  onClick={() => {
                    if (m.id === 'impulse' && !irName) {
                      irInputRef.current?.click();
                    } else {
                      if (m.id !== 'impulse') setIrEditOpen(false);
                      onUpdateParams({ mode: m.id });
                    }
                  }}
                >
                  {m.label}
                </button>
              </Tooltip>
            ))}

            <input
              ref={irInputRef}
              type="file"
              accept=".wav,.flac,.ogg,.mp3,audio/*"
              className="wb-hidden-input"
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = '';
                if (f) void handleLoadIrFile(f);
              }}
            />
            <Tooltip title="Load Impulse Response" description="Import a real room, hall, or plate impulse file">
              <button
                type="button"
                className="wb-btn-xs is-cyan"
                disabled={loadingIr}
                onClick={() => irInputRef.current?.click()}
              >
                <Upload size={10} />
                <span>{loadingIr ? 'LOADING...' : irName ? irName.slice(0, 12) : 'LOAD IR'}</span>
              </button>
            </Tooltip>
            {spaceMode === 'impulse' && irName && (
              <>
                <button
                  type="button"
                  className={`wb-btn-xs ${irEditOpen ? 'is-amber' : ''}`}
                  aria-pressed={irEditOpen}
                  onClick={() => setIrEditOpen((v) => !v)}
                >
                  IR EDIT
                </button>
                {irEditOpen && (
                  <button
                    type="button"
                    className={`wb-btn-xs ${irReverse ? 'is-cyan' : ''}`}
                    aria-pressed={irReverse}
                    onClick={() => applyIrEdit({ irReverse: !irReverse })}
                  >
                    REV
                  </button>
                )}
              </>
            )}
            {(irName || spaceMode === 'impulse') && (
              <Tooltip title="Clear Impulse Response" description="Remove loaded impulse and return to algorithmic space">
                <button
                  type="button"
                  className="wb-btn-xs"
                  aria-label="Clear impulse response"
                  onClick={handleClearIr}
                >
                  <X size={10} />
                </button>
              </Tooltip>
            )}
          </div>

          <div className="wb-pill-strip">
            <Tooltip title="Freeze Reverb Tail" description="Hold the current reverb space indefinitely as a pad">
              <button
                type="button"
                className={`wb-btn-xs ${freeze ? 'is-cyan' : ''}`}
                aria-pressed={freeze}
                onClick={() => onUpdateParams({ freeze: !freeze })}
              >
                FREEZE {freeze ? 'ON' : 'OFF'}
              </button>
            </Tooltip>
            {renderStockBankPager(revBank.safePage, revBank.total)}
          </div>
        </div>
        <div className="wb-param-grid-4">{revBank.visible}</div>
      </div>
    );
  }

  if (device.kind === 'delay') {
    const sync = boolParam(p, 'sync', true);
    const pingPong = boolParam(p, 'pingPong', true);
    const delayMode = strParam(p, 'mode', pingPong ? 'pingpong' : 'stereo').toLowerCase();
    const division = strParam(p, 'division', '1/8');
    const delayControls: React.ReactNode[] = [
      <ParamSlider key="timeMs" {...midiProps} paramKey="timeMs" label="TIME" value={numParam(p, 'timeMs', 350)} min={5} max={1500} step={5} defaultValue={350} color="var(--accent)" format={(v) => `${Math.round(v)}ms`} onChange={(v) => onUpdateParams({ timeMs: v, sync: false })} />,
      <ParamSlider key="feedback" {...midiProps} paramKey="feedback" label="FEEDBACK" value={numParam(p, 'feedback', 0.38)} min={0} max={0.95} step={0.02} defaultValue={0.38} color="var(--amber)" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ feedback: v })} />,
      <ParamSlider key="filterHz" {...midiProps} paramKey="filterHz" label="COLOR LPF" value={numParam(p, 'filterHz', 6500)} min={600} max={16000} logScale defaultValue={6500} color="var(--accent)" format={formatFreqHz} onChange={(v) => onUpdateParams({ filterHz: v })} />,
      <ParamSlider key="unmask" {...midiProps} paramKey="unmask" label="UNMASK" value={numParam(p, 'unmask', 0)} min={0} max={1} step={0.02} defaultValue={0} color="var(--mint)" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ unmask: v })} />,
      <ParamSlider key="hpfHz" {...midiProps} paramKey="hpfHz" label="HPF" value={numParam(p, 'hpfHz', 80)} min={20} max={2500} logScale defaultValue={80} color="var(--primary)" format={formatFreqHz} onChange={(v) => onUpdateParams({ hpfHz: v })} />,
      <ParamSlider key="spread" {...midiProps} paramKey="spread" label="SPREAD" value={numParam(p, 'spread', 0.5)} min={0} max={1} step={0.02} defaultValue={0.5} color="var(--violet)" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ spread: v })} />,
      <ParamSlider key="duck" {...midiProps} paramKey="duck" label="DUCK" value={numParam(p, 'duck', 0)} min={0} max={1} step={0.02} defaultValue={0} color="var(--amber)" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ duck: v })} />,
      <ParamSlider key="wet" {...midiProps} paramKey="wet" label="WET" value={numParam(p, 'wet', 0.24)} min={0} max={1} step={0.02} defaultValue={0.24} color="var(--primary)" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ wet: v })} />,
    ];
    const delayBank = sliceBank(delayControls, 8, 4);

    return (
      <div data-guide="fx.module.delay" className="wb-dev-body active-module">
        <div className="wb-dev-subbar">
          <div className="wb-pill-strip">
            {([
              { id: 'stereo', label: 'ST' },
              { id: 'pingpong', label: 'PING-PONG' },
              { id: 'tape', label: 'TAPE' },
              { id: 'bbd', label: 'BBD' },
              { id: 'cmos', label: 'CMOS' },
            ] as const).map((m) => (
              <button
                key={m.id}
                type="button"
                className={`wb-preset-pill ${delayMode === m.id ? 'active' : ''}`}
                onClick={() => onUpdateParams({ mode: m.id, pingPong: m.id === 'pingpong' })}
              >
                {m.label}
              </button>
            ))}
            {(['1/4', '1/8', '1/8d', '1/16'] as const).map((div) => (
              <Tooltip key={div} title={`Delay Division ${div}`} description="Sync echo timing to this rhythmic note value">
                <button
                  type="button"
                  className={`wb-preset-pill ${division === div ? 'active' : ''}`}
                  onClick={() => onUpdateParams({ division: div, sync: true })}
                >
                  {div}
                </button>
              </Tooltip>
            ))}
          </div>
          <div className="wb-pill-strip">
            <Tooltip title="Tempo Sync" description="Lock delay timing to project BPM divisions">
              <button type="button" className={`wb-btn-xs ${sync ? 'is-green' : ''}`} onClick={() => onUpdateParams({ sync: !sync })}>SYNC</button>
            </Tooltip>
            {renderStockBankPager(delayBank.safePage, delayBank.total)}
          </div>
        </div>
        <div className="wb-param-grid-4">{delayBank.visible}</div>
      </div>
    );
  }

  if (device.kind === 'saturator') {
    const mode = strParam(p, 'mode', 'tape').toLowerCase();
    const drive = numParam(p, 'drive', 0.25);
    const bias = numParam(p, 'bias', 0);
    const bands = Math.max(1, Math.min(4, Math.round(numParam(p, 'bands', 1))));

    const satModes = [
      { id: 'tape', label: 'TAPE' },
      { id: 'tube', label: 'TUBE' },
      { id: 'diode', label: 'DIODE' },
      { id: 'soft', label: 'SOFT' },
      { id: 'hard', label: 'HARD' },
      { id: 'fold', label: 'FOLD' },
      { id: 'bitcrush', label: 'CRUSH' },
      { id: 'ringfold', label: 'RINGFOLD' },
      { id: 'vintage', label: 'VINTAGE' },
      { id: 'comb', label: 'COMB' },
      { id: 'codec', label: 'CODEC' },
      { id: 'pll', label: 'PLL' },
    ] as const;

    const satControls: React.ReactNode[] = [
      <ParamSlider key="drive" {...midiProps} paramKey="drive" label="DRIVE" value={drive} min={0} max={1} step={0.02} defaultValue={0.25} color="var(--secondary)" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ drive: v })} />,
      <ParamSlider key="bias" {...midiProps} paramKey="bias" label="BIAS" value={bias} min={-1} max={1} step={0.02} defaultValue={0} color="var(--amber)" format={(v) => v.toFixed(2)} onChange={(v) => onUpdateParams({ bias: v })} />,
      <ParamSlider key="tone" {...midiProps} paramKey="tone" label="TONE" value={numParam(p, 'tone', 0.5)} min={0} max={1} step={0.02} defaultValue={0.5} color="var(--accent)" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ tone: v })} />,
      ...(mode === 'tape'
        ? [
            <ParamSlider key="bump" {...midiProps} paramKey="bump" label="BUMP" value={numParam(p, 'bump', 0.5)} min={0} max={1} step={0.02} defaultValue={0.5} color="var(--orange)" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ bump: v })} />,
            <ParamSlider key="flutter" {...midiProps} paramKey="flutter" label="FLUTTER" value={numParam(p, 'flutter', 0.25)} min={0} max={1} step={0.02} defaultValue={0.25} color="var(--violet)" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ flutter: v })} />,
          ]
        : []),
      ...(mode === 'fold'
        ? [
            <ParamSlider key="folds" {...midiProps} paramKey="folds" label="FOLDS" value={numParam(p, 'folds', 1)} min={1} max={6} step={0.1} defaultValue={1} color="var(--orange)" format={(v) => `${v.toFixed(1)}×`} onChange={(v) => onUpdateParams({ folds: v })} />,
            <ParamSlider key="subBlend" {...midiProps} paramKey="subBlend" label="SUB" value={numParam(p, 'subBlend', 0)} min={0} max={1} step={0.02} defaultValue={0} color="var(--mint)" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ subBlend: v })} />,
            <ParamSlider key="tiltDb" {...midiProps} paramKey="tiltDb" label="TILT" value={numParam(p, 'tiltDb', 0)} min={-9} max={9} step={0.2} defaultValue={0} color="var(--violet)" format={(v) => `${v > 0 ? '+' : ''}${v.toFixed(1)}dB`} onChange={(v) => onUpdateParams({ tiltDb: v })} />,
          ]
        : []),
      ...(mode === 'ringfold'
        ? [
            <ParamSlider key="rmBias" {...midiProps} paramKey="rmBias" label="RM BIAS" value={numParam(p, 'rmBias', 0)} min={-1} max={1} step={0.02} defaultValue={0} color="var(--orange)" format={(v) => v.toFixed(2)} onChange={(v) => onUpdateParams({ rmBias: v })} />,
            <ParamSlider key="rmFb" {...midiProps} paramKey="rmFb" label="RM FB" value={numParam(p, 'rmFb', 0.25)} min={0} max={0.95} step={0.02} defaultValue={0.25} color="var(--violet)" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ rmFb: v })} />,
          ]
        : []),
      ...(mode === 'vintage'
        ? [
            <ParamSlider key="clockHz" {...midiProps} paramKey="clockHz" label="CLOCK" value={numParam(p, 'clockHz', 24000)} min={7500} max={48000} logScale defaultValue={24000} color="var(--orange)" format={formatFreqHz} onChange={(v) => onUpdateParams({ clockHz: v })} />,
          ]
        : []),
      ...(mode === 'comb'
        ? [
            <ParamSlider key="combHz" {...midiProps} paramKey="combHz" label="COMB HZ" value={numParam(p, 'combHz', 110)} min={30} max={2000} logScale defaultValue={110} color="var(--mint)" format={formatFreqHz} onChange={(v) => onUpdateParams({ combHz: v })} />,
          ]
        : []),
      ...(mode === 'codec'
        ? [
            <ParamSlider key="bitRate" {...midiProps} paramKey="bitRate" label="BITRATE" value={numParam(p, 'bitRate', 64)} min={8} max={320} step={4} defaultValue={64} color="var(--orange)" format={(v) => `${Math.round(v)}k`} onChange={(v) => onUpdateParams({ bitRate: v })} />,
          ]
        : []),
      <ParamSlider key="outputDb" {...midiProps} paramKey="outputDb" label="OUTPUT" value={numParam(p, 'outputDb', 0)} min={-12} max={12} step={0.5} defaultValue={0} color="var(--primary)" format={(v) => `${v > 0 ? '+' : ''}${v.toFixed(1)}dB`} onChange={(v) => onUpdateParams({ outputDb: v })} />,
      <ParamSlider key="wet" {...midiProps} paramKey="wet" label="MIX" value={numParam(p, 'wet', 1)} min={0} max={1} step={0.02} defaultValue={1} color="var(--accent)" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ wet: v })} />,
    ];
    const satBank = sliceBank(satControls, 6, 4);

    return (
      <div data-guide="fx.module.distortion" className="wb-dev-body active-module">
        <div className="wb-dev-subbar">
          <div className="wb-pill-strip">
            {(['tape', 'tube', 'fold', 'ringfold', 'vintage', 'comb', 'codec', 'pll'] as const).map((m) => (
              <Tooltip key={m} title={`${m.toUpperCase()} Saturation`} description={`Switch waveshaper curve to ${m} harmonics`}>
                <button
                  type="button"
                  className={`wb-preset-pill ${mode === m ? 'active' : ''}`}
                  onClick={() => onUpdateParams({ mode: m })}
                >
                  {m === 'ringfold' ? 'RFOLD' : m === 'vintage' ? 'VINT' : m.toUpperCase()}
                </button>
              </Tooltip>
            ))}
            <select
              className="wb-mini-select"
              aria-label="Saturator mode"
              value={mode}
              onChange={(e) => onUpdateParams({ mode: e.target.value })}
            >
              {satModes.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
            </select>
          </div>
          <div className="wb-pill-strip">
            <select
              className="wb-mini-select"
              aria-label="Saturator multiband count"
              value={bands}
              onChange={(e) => onUpdateParams({ bands: Number(e.target.value) })}
            >
              {[1, 2, 3, 4].map((b) => (
                <option key={b} value={b}>
                  {b === 1 ? '1 BAND' : `${b} BANDS`}
                </option>
              ))}
            </select>
            {renderStockBankPager(satBank.safePage, satBank.total)}
          </div>
        </div>
        <div className="wb-dev-split-scope">
          <div className="wb-comp-curve-box">
            <SaturatorCurveCanvas drive={drive} mode={mode} bias={bias} />
          </div>
          <div className="wb-param-grid-3">{satBank.visible}</div>
        </div>
      </div>
    );
  }

  if (device.kind === 'exciter') {
    const cutoffHz = numParam(p, 'cutoffHz', 7500);
    const drive = numParam(p, 'drive', 0.45);
    const airMix = numParam(p, 'airMix', 0.35);
    const sibilanceGuard = numParam(p, 'sibilanceGuard', 0.7);
    const shelfDb = numParam(p, 'shelfDb', 1.5);
    const bias = numParam(p, 'bias', 0.12);
    const wet = numParam(p, 'wet', 1.0);
    return (
      <div className="wb-dev-body active-module">
        <div className="wb-dev-subbar">
          <div className="wb-pill-strip">
            {([
              { id: 'vocalAir', label: 'VOCAL AIR', params: { cutoffHz: 7500, drive: 0.45, airMix: 0.38, sibilanceGuard: 0.75, shelfDb: 2.0, bias: 0.12, wet: 1 } },
              { id: 'silk', label: 'SILK', params: { cutoffHz: 9500, drive: 0.3, airMix: 0.28, sibilanceGuard: 0.85, shelfDb: 1.5, bias: 0.08, wet: 1 } },
              { id: 'sparkle', label: 'SPARKLE', params: { cutoffHz: 6000, drive: 0.65, airMix: 0.55, sibilanceGuard: 0.55, shelfDb: 3.0, bias: 0.2, wet: 1 } },
              { id: 'flat', label: 'FLAT', params: { cutoffHz: 7500, drive: 0, airMix: 0, sibilanceGuard: 0.7, shelfDb: 0, bias: 0, wet: 1 } },
            ] as const).map((preset) => (
              <Tooltip key={preset.id} title={`${preset.label} Preset`} description="Load harmonic air exciter preset">
                <button
                  type="button"
                  className="wb-preset-pill"
                  onClick={() => onUpdateParams({ ...preset.params })}
                >
                  {preset.label}
                </button>
              </Tooltip>
            ))}
          </div>
          <span className="wb-muted-tag">HARMONIC AIR</span>
        </div>
        <div className="wb-param-grid-4">
          <ParamSlider {...midiProps} paramKey="cutoffHz" label="CUTOFF" value={cutoffHz} min={2500} max={14000} logScale defaultValue={7500} color="var(--accent)" format={formatFreqHz} onChange={(v) => onUpdateParams({ cutoffHz: v })} />
          <ParamSlider {...midiProps} paramKey="drive" label="DRIVE" value={drive} min={0} max={1} step={0.02} defaultValue={0.45} color="var(--secondary)" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ drive: v })} />
          <ParamSlider {...midiProps} paramKey="airMix" label="AIR MIX" value={airMix} min={0} max={1} step={0.02} defaultValue={0.35} color="var(--primary)" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ airMix: v })} />
          <ParamSlider {...midiProps} paramKey="sibilanceGuard" label="SIB GUARD" value={sibilanceGuard} min={0} max={1} step={0.02} defaultValue={0.7} color="var(--amber)" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ sibilanceGuard: v })} />
          <ParamSlider {...midiProps} paramKey="shelfDb" label="AIR SHELF" value={shelfDb} min={-3} max={6} step={0.1} defaultValue={1.5} color="var(--mint)" format={(v) => `${v > 0 ? '+' : ''}${v.toFixed(1)}dB`} onChange={(v) => onUpdateParams({ shelfDb: v })} />
          <ParamSlider {...midiProps} paramKey="bias" label="ASYM BIAS" value={bias} min={0} max={0.35} step={0.01} defaultValue={0.12} color="var(--violet)" format={(v) => `${Math.round((v / 0.35) * 100)}%`} onChange={(v) => onUpdateParams({ bias: v })} />
          <ParamSlider {...midiProps} paramKey="wet" label="MIX" value={wet} min={0} max={1} step={0.02} defaultValue={1} color="var(--primary)" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ wet: v })} />
        </div>
      </div>
    );
  }

  if (device.kind === 'filter') {
    const mode = strParam(p, 'mode', 'lowpass').toLowerCase();
    const scEnv = boolParam(p, 'scEnv', false);
    const stereoInv = boolParam(p, 'stereoInv', false);
    const filterModes = [
      { id: 'lowpass', label: 'LOWPASS' },
      { id: 'highpass', label: 'HIGHPASS' },
      { id: 'bandpass', label: 'BANDPASS' },
      { id: 'notch', label: 'NOTCH' },
      { id: 'acid', label: 'ACID' },
      { id: 'multi15', label: 'MULTI 15' },
      { id: 'steep42', label: 'STEEP 42' },
      { id: 'slew', label: 'SLEW' },
      { id: 'duallfo', label: 'DUAL LFO' },
      { id: 'dispersion', label: 'DISPERSION' },
      { id: 'vowel', label: 'VOWEL' },
      { id: 'dynamic', label: 'DYNAMIC' },
    ] as const;

    const filterControls: React.ReactNode[] = [
      <ParamSlider key="cutoff" {...midiProps} paramKey="cutoff" label="CUTOFF" value={numParam(p, 'cutoff', 4200)} min={20} max={20000} logScale defaultValue={4200} color="var(--primary)" format={formatFreqHz} onChange={(v) => onUpdateParams({ cutoff: v })} />,
      <ParamSlider key="resonance" {...midiProps} paramKey="resonance" label="RESONANCE" value={numParam(p, 'resonance', 1)} min={0.5} max={16} step={0.1} defaultValue={1} color="var(--secondary)" format={(v) => `${v.toFixed(1)}Q`} onChange={(v) => onUpdateParams({ resonance: v })} />,
      <ParamSlider key="drive" {...midiProps} paramKey="drive" label="DRIVE" value={numParam(p, 'drive', 0)} min={0} max={1} step={0.02} defaultValue={0} color="var(--amber)" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ drive: v })} />,
      <ParamSlider key="wet" {...midiProps} paramKey="wet" label="MIX" value={numParam(p, 'wet', 1)} min={0} max={1} step={0.02} defaultValue={1} color="var(--primary)" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ wet: v })} />,
      <ParamSlider key="accent" {...midiProps} paramKey="accent" label="ACCENT" value={numParam(p, 'accent', 0)} min={0} max={1} step={0.02} defaultValue={0} color="var(--orange)" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ accent: v })} />,
      <ParamSlider key="envDepth" {...midiProps} paramKey="envDepth" label="ENV DEPTH" value={numParam(p, 'envDepth', 0)} min={-1} max={1} step={0.02} defaultValue={0} color="var(--mint)" format={(v) => `${v > 0 ? '+' : ''}${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ envDepth: v })} />,
      <ParamSlider key="fmDepth" {...midiProps} paramKey="fmDepth" label="FM DEPTH" value={numParam(p, 'fmDepth', 0)} min={0} max={1} step={0.02} defaultValue={0} color="var(--violet)" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ fmDepth: v })} />,
      <ParamSlider key="tamer" {...midiProps} paramKey="tamer" label="TAMER" value={numParam(p, 'tamer', 0)} min={0} max={1} step={0.02} defaultValue={0} color="var(--accent)" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ tamer: v })} />,
      ...(mode === 'multi15'
        ? [
            <ParamSlider key="subMode" {...midiProps} paramKey="subMode" label="VOICING" value={numParam(p, 'subMode', 0)} min={0} max={14} step={1} defaultValue={0} color="var(--accent)" format={(v) => `M${Math.round(v) + 1}`} onChange={(v) => onUpdateParams({ subMode: v })} />,
          ]
        : []),
    ];
    const filterBank = sliceBank(filterControls, 8, 4);

    return (
      <div data-guide="fx.module.filter" className="wb-dev-body active-module">
        <div className="wb-dev-subbar">
          <div className="dsp-filter-selector wb-pill-strip">
            {(['lowpass', 'highpass', 'bandpass', 'notch', 'acid'] as const).map((m) => (
              <Tooltip key={m} title={`${m.toUpperCase()} Filter`} description={`Set filter response to ${m}`}>
                <button
                  type="button"
                  className={`wb-preset-pill ${mode === m ? 'active transport-btn-active' : ''}`}
                  onClick={() => onUpdateParams({ mode: m })}
                >
                  {m === 'lowpass' ? 'LPF' : m === 'highpass' ? 'HPF' : m === 'bandpass' ? 'BPF' : m.toUpperCase()}
                </button>
              </Tooltip>
            ))}
            <select
              className="wb-mini-select"
              aria-label="Filter mode"
              value={mode}
              onChange={(e) => onUpdateParams({ mode: e.target.value })}
            >
              {filterModes.map((fm) => (
                <option key={fm.id} value={fm.id}>
                  {fm.label}
                </option>
              ))}
            </select>
          </div>
          <div className="wb-pill-strip">
            <button
              type="button"
              className={`wb-btn-xs ${scEnv ? 'is-cyan' : ''}`}
              aria-pressed={scEnv}
              onClick={() => onUpdateParams({ scEnv: !scEnv })}
            >
              SC ENV
            </button>
            <button
              type="button"
              className={`wb-btn-xs ${stereoInv ? 'is-amber' : ''}`}
              aria-pressed={stereoInv}
              onClick={() => onUpdateParams({ stereoInv: !stereoInv })}
            >
              ST INV
            </button>
            {renderStockBankPager(filterBank.safePage, filterBank.total)}
          </div>
        </div>
        <div className="wb-param-grid-4">{filterBank.visible}</div>
      </div>
    );
  }

  if (device.kind === 'pitch') {
    const scaleLock = boolParam(p, 'scaleLock', false);
    const rootNote = Math.max(0, Math.min(11, Math.round(numParam(p, 'rootNote', 0))));
    const scaleMask = Math.round(numParam(p, 'scaleMask', 0x0fff));
    const retuneSpeed = numParam(p, 'retuneSpeed', 0.5);
    const formantPreserve = numParam(p, 'formantPreserve', 0.85);
    const humanize = numParam(p, 'humanize', 0.15);
    const qualityMode: 'live' | 'quality' =
      strParam(p, 'qualityMode', 'live').toLowerCase() === 'quality' ? 'quality' : 'live';

    return (
      <div className="wb-dev-body active-module">
        <div className="wb-dev-subbar">
          <div className="wb-pill-strip">
            <Tooltip title="Vocal Tune Scale Lock" description="Automatically lock vocal pitch to the selected musical key and scale">
              <button
                type="button"
                className={`wb-btn-xs ${scaleLock ? 'is-green' : ''}`}
                aria-pressed={scaleLock}
                onClick={() => onUpdateParams({ scaleLock: !scaleLock })}
              >
                <Radio size={10} />
                <span>VOCAL TUNE {scaleLock ? 'ON' : 'OFF'}</span>
              </button>
            </Tooltip>
            <Tooltip title="Vocal Tune Root Key" description="Select the musical root note for pitch correction">
              <select
                className="wb-mini-select"
                aria-label="Vocal Tune root note"
                value={rootNote}
                onChange={(e) => onUpdateParams({ rootNote: Number(e.target.value), scaleLock: true })}
              >
                {ROOT_NOTE_NAMES.map((n, idx) => (
                  <option key={n} value={idx}>{n}</option>
                ))}
              </select>
            </Tooltip>
            <div className="wb-pill-strip">
              {VOCAL_TUNE_SCALES.map((sc) => (
                <Tooltip key={sc.id} title={`${sc.label} Scale`} description={`Constrain pitch correction to ${sc.label}`}>
                  <button
                    type="button"
                    className={`wb-preset-pill ${scaleMask === sc.mask ? 'active' : ''}`}
                    onClick={() => onUpdateParams({ scaleMask: sc.mask, scaleLock: true })}
                  >
                    {sc.label.toUpperCase().slice(0, 5)}
                  </button>
                </Tooltip>
              ))}
            </div>
          </div>
          <div className="wb-pill-strip" role="group" aria-label="Pitch quality mode">
            <Tooltip title="Live Monitoring Mode" description="Ultra-low-latency vocal tuning for live tracking">
              <button
                type="button"
                className={`wb-btn-xs ${qualityMode === 'live' ? 'is-green' : ''}`}
                aria-pressed={qualityMode === 'live'}
                onClick={() => onUpdateParams({ qualityMode: 'live' })}
              >
                LIVE
              </button>
            </Tooltip>
            <Tooltip title="Studio Quality Mode" description="Formant-locked high-fidelity polyphonic vocal tuning">
              <button
                type="button"
                className={`wb-btn-xs ${qualityMode === 'quality' ? 'is-cyan' : ''}`}
                aria-pressed={qualityMode === 'quality'}
                onClick={() => onUpdateParams({ qualityMode: 'quality' })}
              >
                QUALITY
              </button>
            </Tooltip>
          </div>
        </div>

        <div className="wb-param-grid-4">
          <ParamSlider {...midiProps} paramKey="semitones" label="SEMITONES" value={numParam(p, 'semitones', 0)} min={-12} max={12} step={1} defaultValue={0} color="var(--primary)" format={(v) => `${v > 0 ? '+' : ''}${Math.round(v)} st`} onChange={(v) => onUpdateParams({ semitones: v })} />
          <ParamSlider {...midiProps} paramKey="cents" label="FINE CENTS" value={numParam(p, 'cents', 0)} min={-100} max={100} step={1} defaultValue={0} color="var(--accent)" format={(v) => `${v > 0 ? '+' : ''}${Math.round(v)} ct`} onChange={(v) => onUpdateParams({ cents: v })} />
          <ParamSlider {...midiProps} paramKey="formant" label="FORMANT" value={numParam(p, 'formant', 0)} min={-12} max={12} step={0.5} defaultValue={0} color="var(--secondary)" format={(v) => `${v > 0 ? '+' : ''}${v.toFixed(1)} st`} onChange={(v) => onUpdateParams({ formant: v })} />
          <ParamSlider
            {...midiProps}
            paramKey="stretch"
            label="TIME STRETCH"
            value={numParam(p, 'stretch', 1)}
            min={0.5}
            max={2}
            step={0.05}
            defaultValue={1}
            color="var(--amber)"
            format={(v) => `${v.toFixed(2)}×`}
            onChange={(v) => {
              onUpdateParams({ stretch: v });
              if (stretchTimerRef.current) clearTimeout(stretchTimerRef.current);
              const seq = ++stretchSeqRef.current;
              const targetTrackId = track.id;
              stretchTimerRef.current = setTimeout(() => {
                stretchTimerRef.current = null;
                if (seq !== stretchSeqRef.current) return;
                void dawEngine.applyTrackTimeStretch(targetTrackId, v).catch((err) => {
                  if (seq !== stretchSeqRef.current) return;
                  toast.error(sanitizeUiError(err, 'Clip stretch failed'));
                });
              }, 180);
            }}
          />
          <ParamSlider {...midiProps} paramKey="retuneSpeed" label="RETUNE SPD" value={retuneSpeed} min={0} max={1} step={0.02} defaultValue={0.5} color="var(--primary)" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ retuneSpeed: v, scaleLock: true })} />
          <ParamSlider {...midiProps} paramKey="formantPreserve" label="FORMANT LCK" value={formantPreserve} min={0} max={1} step={0.02} defaultValue={0.85} color="var(--accent)" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ formantPreserve: v })} />
          <ParamSlider {...midiProps} paramKey="humanize" label="HUMANIZE" value={humanize} min={0} max={1} step={0.02} defaultValue={0.15} color="var(--amber)" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ humanize: v })} />
        </div>
      </div>
    );
  }

  if (device.kind === 'modulator') {
    const mode = strParam(p, 'mode', 'chorus').toLowerCase();
    const shape = strParam(p, 'shape', 'sine');
    const sync = boolParam(p, 'sync', false);
    const division = strParam(p, 'division', '1/4');
    const audioRate = boolParam(p, 'audioRate', false);
    const morph = numParam(p, 'morph', 0);
    const phaserStages = numParam(p, 'phaserStages', 6) <= 4 ? 4 : 6;
    const modModes = [
      { id: 'chorus', label: 'CHORUS' },
      { id: 'flanger', label: 'FLANGER' },
      { id: 'phaser', label: 'PHASER' },
      { id: 'tremolo', label: 'TREMOLO' },
      { id: 'autopan', label: 'AUTOPAN' },
      { id: 'lfo', label: 'LFO' },
      { id: 'flangeinv', label: 'FLANGE INV' },
      { id: 'ensemble', label: 'ENSEMBLE' },
      { id: 'vibe', label: 'VIBE' },
    ] as const;
    const modShapes = [
      { id: 'sine', label: 'SIN', desc: 'sine waveform' },
      { id: 'triangle', label: 'TRI', desc: 'triangle waveform' },
      { id: 'saw', label: 'SAW', desc: 'sawtooth waveform' },
      { id: 'square', label: 'SQU', desc: 'square waveform' },
      { id: 'snh', label: 'S&H', desc: 'stepped sample-and-hold modulation' },
      { id: 'env', label: 'ENV', desc: 'envelope follower dynamics' },
    ] as const;

    const modControls: React.ReactNode[] = [
      <ParamSlider key="rateHz" {...midiProps} paramKey="rateHz" label="RATE" value={numParam(p, 'rateHz', 1.5)} min={0.05} max={audioRate ? 2000 : 14} step={audioRate ? 1 : 0.05} logScale={audioRate} defaultValue={1.5} color="var(--accent)" format={(v) => (sync ? division : audioRate && v >= 100 ? formatFreqHz(v) : `${v.toFixed(2)}Hz`)} onChange={(v) => onUpdateParams({ rateHz: v, sync: false })} />,
      <ParamSlider key="depth" {...midiProps} paramKey="depth" label="DEPTH" value={numParam(p, 'depth', 0.5)} min={0} max={1} step={0.02} defaultValue={0.5} color="var(--primary)" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ depth: v })} />,
      <ParamSlider key="morph" {...midiProps} paramKey="morph" label="MORPH" value={morph} min={0} max={1} step={0.02} defaultValue={0} color="var(--violet)" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ morph: v })} />,
      <ParamSlider key="phase" {...midiProps} paramKey="phase" label="PHASE" value={numParam(p, 'phase', 0)} min={0} max={360} step={5} defaultValue={0} color="var(--amber)" format={(v) => `${Math.round(v)}°`} onChange={(v) => onUpdateParams({ phase: v })} />,
      <ParamSlider key="wet" {...midiProps} paramKey="wet" label="MIX" value={numParam(p, 'wet', 0.5)} min={0} max={1} step={0.02} defaultValue={0.5} color="var(--secondary)" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onUpdateParams({ wet: v })} />,
    ];
    const modBank = sliceBank(modControls, 8, 4);

    return (
      <div data-guide="fx.module.chorus" className="wb-dev-body active-module">
        <div className="wb-dev-subbar">
          <div className="wb-pill-strip">
            {(['chorus', 'flanger', 'phaser', 'flangeinv', 'ensemble', 'vibe'] as const).map((m) => (
              <Tooltip key={m} title={`${m.toUpperCase()} Mode`} description={`Switch modulation processor to ${m}`}>
                <button type="button" className={`wb-preset-pill ${mode === m ? 'active' : ''}`} onClick={() => onUpdateParams({ mode: m })}>
                  {m === 'flangeinv' ? 'FLG-INV' : m === 'ensemble' ? 'ENS' : m.toUpperCase()}
                </button>
              </Tooltip>
            ))}
            <select
              className="wb-mini-select"
              aria-label="Modulator mode"
              value={mode}
              onChange={(e) => onUpdateParams({ mode: e.target.value })}
            >
              {modModes.map((mm) => (
                <option key={mm.id} value={mm.id}>
                  {mm.label}
                </option>
              ))}
            </select>
          </div>
          <div className="wb-pill-strip">
            <Tooltip title="Audio-Rate Modulation" description="Unlock modulation speed up to 2 kHz for FM-like metallic textures">
              <button
                type="button"
                className={`wb-btn-xs ${audioRate ? 'is-amber' : ''}`}
                aria-pressed={audioRate}
                onClick={() => onUpdateParams({ audioRate: !audioRate, ...(audioRate ? {} : { sync: false }) })}
              >
                AUDIO RT
              </button>
            </Tooltip>
            <Tooltip title="Tempo Sync" description="Lock modulation speed to project BPM rhythmic divisions">
              <button
                type="button"
                className={`wb-btn-xs ${sync ? 'is-green' : ''}`}
                aria-pressed={sync}
                onClick={() => onUpdateParams({ sync: !sync })}
              >
                SYNC
              </button>
            </Tooltip>
            <Tooltip title="Sync Division" description="Choose the rhythmic division for tempo-synced modulation">
              <select
                className="wb-mini-select"
                aria-label="Modulator sync division"
                value={division}
                onChange={(e) => onUpdateParams({ division: e.target.value, sync: true })}
              >
                {Object.keys(DELAY_DIV_MAP).map((div) => (
                  <option key={div} value={div}>
                    {div}
                  </option>
                ))}
              </select>
            </Tooltip>
            {mode === 'phaser' && (
              <>
                <Tooltip title="4-Stage Phaser" description="Warm vintage 4-stage all-pass phaser sweep">
                  <button
                    type="button"
                    className={`wb-btn-xs ${phaserStages === 4 ? 'is-green' : ''}`}
                    onClick={() => onUpdateParams({ phaserStages: 4 })}
                  >
                    4-STG
                  </button>
                </Tooltip>
                <Tooltip title="6-Stage Phaser" description="Deep resonant 6-stage phaser sweep">
                  <button
                    type="button"
                    className={`wb-btn-xs ${phaserStages === 6 ? 'is-green' : ''}`}
                    onClick={() => onUpdateParams({ phaserStages: 6 })}
                  >
                    6-STG
                  </button>
                </Tooltip>
              </>
            )}
            {modShapes.map((s) => (
              <Tooltip key={s.id} title={`LFO Shape: ${s.label}`} description={`Modulate using ${s.desc}`}>
                <button type="button" className={`wb-btn-xs ${shape === s.id ? 'is-cyan' : ''}`} onClick={() => onUpdateParams({ shape: s.id })}>
                  {s.label}
                </button>
              </Tooltip>
            ))}
            {renderStockBankPager(modBank.safePage, modBank.total)}
          </div>
        </div>
        <div className="wb-param-grid-4">{modBank.visible}</div>
      </div>
    );
  }

  if (device.kind === 'wclap') {
    return <WclapHubEditor {...props} />;
  }

  const isDrumsSlot = device.kind === 'drums';
  const slotTitle = isDrumsSlot ? 'Drums Sequencer' : 'Multi-Zone Sampler';
  return (
    <div className="wb-dev-body wb-dev-jump active-module">
      <div className="wb-dev-empty">
        <span>{slotTitle} controls live in the Instruments workspace.</span>
        <button
          type="button"
          className="wb-btn-xs is-cyan"
          onClick={() => {
            setSelectedTrackId(track.id);
            setActiveWorkbenchTab('instruments');
            if (isDrumsSlot) {
              openSynthModal('sequencer');
            } else {
              requestAnimationFrame(() => requestInstrumentModal('sampler'));
            }
          }}
        >
          {isDrumsSlot ? 'OPEN DRUMS' : 'OPEN SAMPLER'}
        </button>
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
    { kind: 'sculpt', short: 'WAV', name: 'Wave Sculpt', desc: 'Crest, drive & fades' },
    { kind: 'eq', short: 'EQ24', name: '24-Band EQ', desc: 'M/S, dynamic & linear' },
    { kind: 'comp', short: 'CMP', name: 'Compressor', desc: 'VCA, FET, Hyper & M-Band' },
    { kind: 'limiter', short: 'LIM', name: 'Limiter', desc: 'True-peak, Lift & styles' },
    { kind: 'clipper', short: 'CLP', name: 'Clipper', desc: 'Peak clipper & fold' },
    { kind: 'reverb', short: 'REV', name: 'Reverb', desc: 'Hall, Impulse & Vintage' },
    { kind: 'delay', short: 'DLY', name: 'Delay', desc: 'Synced stereo & CMOS' },
    { kind: 'saturator', short: 'SAT', name: 'Saturator', desc: 'Tape, tube, comb & fold' },
    { kind: 'exciter', short: 'EXC', name: 'Exciter', desc: 'Harmonic air & guard' },
    { kind: 'filter', short: 'FLT', name: 'Filter', desc: 'Acid, Multi-15 & vowel' },
    { kind: 'pitch', short: 'PIT', name: 'Pitch', desc: 'Vocal Tune & time' },
    { kind: 'modulator', short: 'MOD', name: 'Modulator', desc: 'Chorus, ensemble & vibe' },
  ];

// ============================================================================
// PHASE 3: CROSS-TRACK ERB MASKING EQ & MULTI-TRACK INSTANCE LIST
// ============================================================================

export interface MaskingEqViewProps {
  trackId?: string;
  mobile?: boolean;
  onCarveApplied?: () => void;
}

function evalBandGainDb(band: EqBand, freqHz: number): number {
  if (!band.enabled) return 0;
  const f0 = Math.max(20, Math.min(20000, band.freq));
  const q = Math.max(0.25, Math.min(18, band.q));
  const oct = Math.log2(Math.max(10, freqHz) / f0);
  if (band.type === 'lowshelf') {
    const slope = 1 / (1 + Math.exp(oct * (1.8 + q * 0.7)));
    return band.gainDb * slope;
  }
  if (band.type === 'highshelf') {
    const slope = 1 / (1 + Math.exp(-oct * (1.8 + q * 0.7)));
    return band.gainDb * slope;
  }
  if (band.type === 'highpass') {
    return oct < 0 ? Math.max(-24, oct * 12) : 0;
  }
  if (band.type === 'lowpass') {
    return oct > 0 ? Math.max(-24, -oct * 12) : 0;
  }
  if (band.type === 'notch') {
    const bw = Math.max(0.15, 0.65 / q);
    return -18 * Math.exp(-0.5 * (oct / bw) * (oct / bw));
  }
  if (band.type === 'bandpass') {
    const bw = Math.max(0.25, 1.1 / q);
    return Math.max(-18, -12 * (1 - Math.exp(-0.5 * (oct / bw) * (oct / bw))));
  }
  if (band.type === 'tilt') {
    const g = Math.max(-24, Math.min(24, band.gainDb));
    if (Math.abs(g) < 1e-4) return 0;
    const a = Math.pow(10, g * 0.025);
    const r = Math.max(10, freqHz) / f0;
    const magSq = (a * a * r * r + 1) / (r * r + a * a);
    return 10 * Math.log10(Math.max(1e-12, magSq));
  }
  const bw = Math.max(0.18, 1.1 / q);
  return band.gainDb * Math.exp(-0.5 * (oct / bw) * (oct / bw));
}

function computeMaskingCollisions(
  targetTrackId: string,
  maskerTrackId: string | null,
  maskerTrackName: string | undefined,
  erbMap: Record<string, Float32Array>,
): MaskingCollision[] {
  if (!maskerTrackId || maskerTrackId === targetTrackId) return [];
  const targetErb = erbMap[targetTrackId];
  const maskerErb = erbMap[maskerTrackId];
  if (!targetErb || !maskerErb) return [];

  const len = Math.min(ERB_CENTER_HZ.length, targetErb.length, maskerErb.length);
  const out: MaskingCollision[] = [];
  for (let i = 0; i < len; i++) {
    const tDb = targetErb[i];
    const mDb = maskerErb[i];
    if (!Number.isFinite(tDb) || !Number.isFinite(mDb)) continue;
    if (tDb <= -48 || mDb <= -48) continue;
    const diff = Math.abs(tDb - mDb);
    if (diff >= 12) continue;
    const overlapDb = Math.min(tDb, mDb) + 48;
    const severity = Math.max(0, Math.min(1, (overlapDb / 36) * (1 - diff / 14)));
    if (severity < 0.14) continue;
    const suggestedCutDb = -Number(Math.max(1.5, Math.min(5.0, 1.5 + severity * 3.5)).toFixed(1));
    const suggestedQ = Number(Math.max(1.4, Math.min(3.2, 1.4 + severity * 1.8)).toFixed(1));
    out.push({
      bandIndex: i,
      centerHz: ERB_CENTER_HZ[i],
      targetTrackId,
      maskerTrackId,
      maskerTrackName,
      targetDb: tDb,
      maskerDb: mDb,
      overlapDb,
      severity,
      suggestedCutDb,
      suggestedQ,
    });
  }
  out.sort((a, b) => b.severity - a.severity);
  return out;
}

interface MaskingEqCanvasProps {
  activeTrackId: string;
  refTrackId: string | null;
  refCode: string;
  bands: readonly EqBand[];
  bypassed: boolean;
  activeBandId: string;
  collisions: readonly MaskingCollision[];
  onSelectBand: (bandId: string) => void;
  onDragStart: () => void;
  onChangeBand: (bandId: string, patch: Partial<EqBand>) => void;
}

const MaskingEqCanvas: React.FC<MaskingEqCanvasProps> = ({
  activeTrackId,
  refTrackId,
  refCode,
  bands,
  bypassed,
  activeBandId,
  collisions,
  onSelectBand,
  onDragStart,
  onChangeBand,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const dragBandRef = useRef<string | null>(null);
  const bandsRef = useRef(bands);
  bandsRef.current = bands;
  const collisionsRef = useRef(collisions);
  collisionsRef.current = collisions;
  const activeBandIdRef = useRef(activeBandId);
  activeBandIdRef.current = activeBandId;
  const onChangeBandRef = useRef(onChangeBand);
  onChangeBandRef.current = onChangeBand;

  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = typeof window !== 'undefined' ? Math.max(1, Math.min(2, window.devicePixelRatio || 1)) : 1;
    const w = Math.max(160, canvas.clientWidth || 320);
    const h = Math.max(36, canvas.clientHeight || 132);
    const bw = Math.round(w * dpr);
    const bh = Math.round(h * dpr);
    if (canvas.width !== bw || canvas.height !== bh) {
      canvas.width = bw;
      canvas.height = bh;
    }

    const compactH = h < 66;
    const padL = 24;
    const padR = 8;
    const padT = compactH ? 5 : 8;
    const padB = compactH ? 12 : 16;
    const plotW = Math.max(40, w - padL - padR);
    const plotH = Math.max(18, h - padT - padB);
    const freqToX = (hz: number) => padL + hzToLogNorm(hz, 20, 20000) * plotW;
    const dbToY = (db: number) => padT + ((12 - Math.max(-12, Math.min(12, db))) / 24) * plotH;
    const erbDbToY = (db: number) => {
      const clamped = Math.max(-84, Math.min(0, db));
      return padT + ((0 - clamped) / 84) * plotH;
    };

    const pal = readPluginPalette();
    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.fillStyle = pal.surface0;
    ctx.fillRect(0, 0, w, h);

    // Frequency & dB grid
    ctx.strokeStyle = colorAlpha(pal.ink, 0.07);
    ctx.lineWidth = 1;
    ctx.font = '600 9px monospace';
    ctx.fillStyle = colorAlpha(pal.inkSec, 0.65);
    for (const hz of [50, 100, 250, 500, 1000, 2000, 4000, 8000, 16000]) {
      const x = freqToX(hz);
      ctx.beginPath();
      ctx.moveTo(x, padT);
      ctx.lineTo(x, padT + plotH);
      ctx.stroke();
      const lbl = hz >= 1000 ? `${hz / 1000}k` : String(hz);
      ctx.fillText(lbl, x - 8, h - 4);
    }
    for (const db of [-12, -6, 0, 6, 12]) {
      const y = dbToY(db);
      ctx.strokeStyle = db === 0 ? colorAlpha(pal.ink, 0.18) : colorAlpha(pal.ink, 0.06);
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(padL + plotW, y);
      ctx.stroke();
      if (db === 12 || db === 0 || db === -12) {
        ctx.fillText(`${db > 0 ? '+' : ''}${db}`, 2, y + 3);
      }
    }

    // Live 32-band ERB spectrum curves (Active + Reference Masker)
    const erbMap = dspHost.getAllTrackErbMasking();
    const activeErb = erbMap[activeTrackId];
    const refErb = refTrackId ? erbMap[refTrackId] : undefined;

    if (activeErb && activeErb.length >= ERB_CENTER_HZ.length) {
      ctx.beginPath();
      ctx.moveTo(freqToX(ERB_CENTER_HZ[0]), padT + plotH);
      for (let i = 0; i < ERB_CENTER_HZ.length; i++) {
        ctx.lineTo(freqToX(ERB_CENTER_HZ[i]), erbDbToY(activeErb[i]));
      }
      ctx.lineTo(freqToX(ERB_CENTER_HZ[ERB_CENTER_HZ.length - 1]), padT + plotH);
      ctx.closePath();
      ctx.fillStyle = colorAlpha(pal.accent, 0.14);
      ctx.fill();
      ctx.strokeStyle = colorAlpha(pal.accent, 0.55);
      ctx.lineWidth = 1.2;
      ctx.stroke();
    }

    if (refErb && refErb.length >= ERB_CENTER_HZ.length) {
      ctx.save();
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      for (let i = 0; i < ERB_CENTER_HZ.length; i++) {
        const x = freqToX(ERB_CENTER_HZ[i]);
        const y = erbDbToY(refErb[i]);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = colorAlpha(pal.secondary, 0.78);
      ctx.lineWidth = 1.4;
      ctx.stroke();
      ctx.restore();
    }

    // Amber collision zones from ERB masking overlap
    const curCollisions = collisionsRef.current;
    for (const c of curCollisions.slice(0, 4)) {
      const cx = freqToX(c.centerHz);
      const bandW = Math.max(14, (plotW / 32) * 1.9);
      const grad = ctx.createLinearGradient(cx - bandW, 0, cx + bandW, 0);
      const alpha = Math.max(0.12, Math.min(0.42, c.severity * 0.45));
      grad.addColorStop(0, colorAlpha(pal.amber, 0));
      grad.addColorStop(0.5, colorAlpha(pal.amber, alpha));
      grad.addColorStop(1, colorAlpha(pal.amber, 0));
      ctx.fillStyle = grad;
      ctx.fillRect(cx - bandW, padT, bandW * 2, plotH);
    }

    // Top collision peak callout badge
    if (curCollisions.length > 0) {
      const top = curCollisions[0];
      const cx = Math.max(padL + 46, Math.min(padL + plotW - 64, freqToX(top.centerHz)));
      const label = `MASK ${refCode} · ${formatFreqHz(top.centerHz)} (${top.suggestedCutDb.toFixed(1)}dB)`;
      ctx.font = '700 9px monospace';
      const tw = ctx.measureText(label).width + 10;
      const bx = Math.max(padL + 2, Math.min(padL + plotW - tw - 2, cx - tw / 2));
      ctx.fillStyle = colorAlpha(pal.amber, 0.18);
      ctx.strokeStyle = colorAlpha(pal.amber, 0.85);
      ctx.lineWidth = 1;
      ctx.fillRect(bx, padT + 2, tw, 15);
      ctx.strokeRect(bx, padT + 2, tw, 15);
      ctx.fillStyle = pal.amber;
      ctx.fillText(label, bx + 5, padT + 12);
    }

    // Composite 8-band EQ transfer curve
    const curBands = bandsRef.current;
    ctx.beginPath();
    for (let px = 0; px <= plotW; px += 2) {
      const hz = logNormToHz(px / plotW, 20, 20000);
      let sumDb = 0;
      if (!bypassed) {
        for (const b of curBands) sumDb += evalBandGainDb(b, hz);
      }
      const x = padL + px;
      const y = dbToY(sumDb);
      if (px === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = bypassed ? colorAlpha(pal.inkSec, 0.35) : pal.mint;
    ctx.lineWidth = 2;
    ctx.stroke();

    // Draggable 8 band nodes (crisp single digit 1..8 inside circle, matching Screen 02)
    curBands.forEach((b, idx) => {
      const nx = freqToX(b.freq);
      const ny = dbToY(b.enabled ? b.gainDb : 0);
      const isActive = b.id === activeBandId;
      if (b.enabled && b.dynamic && Math.abs(b.dynamic) > 0.1) {
        const dynY = dbToY(b.gainDb + b.dynamic);
        ctx.strokeStyle = colorAlpha(pal.amber, 0.85);
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(nx, ny);
        ctx.lineTo(nx, dynY);
        ctx.stroke();
      }
      const nodeR = compactH ? (isActive ? 6.5 : 5.5) : isActive ? 8 : 6.5;
      ctx.beginPath();
      ctx.arc(nx, ny, nodeR, 0, Math.PI * 2);
      ctx.fillStyle = !b.enabled
        ? colorAlpha(pal.inkMuted, 0.45)
        : isActive
          ? pal.mint
          : pal.accent;
      ctx.fill();
      if (isActive) {
        ctx.strokeStyle = pal.ink;
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }
      ctx.fillStyle = pal.surface0;
      ctx.font = compactH ? '800 8px monospace' : '800 9px monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(idx + 1), nx, ny + 0.5);
    });
    ctx.restore();
  }, [activeTrackId, refTrackId, refCode, bypassed, activeBandId]);

  useEffect(() => {
    draw();
    let lastTs = 0;
    const unsub = dspHost.subscribeTelemetry(() => {
      const now = performance.now();
      if (now - lastTs < 66) return;
      lastTs = now;
      draw();
    });
    let ro: ResizeObserver | null = null;
    if (canvasRef.current && typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => draw());
      ro.observe(canvasRef.current);
    }
    return () => {
      unsub();
      ro?.disconnect();
    };
  }, [draw]);

  useEffect(() => {
    draw();
  }, [bands, collisions, draw]);

  useEffect(() => {
    return bindWheel(canvasRef.current, (e) => {
      const b = bandsRef.current.find((item) => item.id === activeBandIdRef.current);
      if (!b) return;
      e.preventDefault();
      const nextQ = Number(
        Math.max(0.3, Math.min(12, b.q + (e.deltaY < 0 ? 0.25 : -0.25))).toFixed(2),
      );
      onChangeBandRef.current(b.id, { q: nextQ });
    });
  }, []);

  const mapPointerToBand = (clientX: number, clientY: number) => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    const compactH = rect.height < 66;
    const padL = 24;
    const padR = 8;
    const padT = compactH ? 5 : 8;
    const padB = compactH ? 12 : 16;
    const plotW = Math.max(40, rect.width - padL - padR);
    const plotH = Math.max(18, rect.height - padT - padB);
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    const normX = Math.max(0, Math.min(1, (x - padL) / plotW));
    const normY = Math.max(0, Math.min(1, (y - padT) / plotH));
    const freq = Math.max(20, Math.min(18000, logNormToHz(normX, 20, 20000)));
    const gainDb = Number((12 - normY * 24).toFixed(1));
    return { x, y, freq, gainDb, padL, plotW, padT, plotH };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const pt = mapPointerToBand(e.clientX, e.clientY);
    if (!pt) return;
    let bestId = activeBandId;
    let bestDist = Infinity;
    for (const b of bands) {
      const bx = pt.padL + hzToLogNorm(b.freq, 20, 20000) * pt.plotW;
      const by = pt.padT + ((12 - (b.enabled ? b.gainDb : 0)) / 24) * pt.plotH;
      const d = Math.hypot(pt.x - bx, pt.y - by);
      if (d < bestDist) {
        bestDist = d;
        bestId = b.id;
      }
    }
    onSelectBand(bestId);
    if (bestDist > 26) {
      return;
    }
    dragBandRef.current = bestId;
    onDragStart();
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const id = dragBandRef.current;
    if (!id) return;
    const pt = mapPointerToBand(e.clientX, e.clientY);
    if (!pt) return;
    onChangeBand(id, { freq: pt.freq, gainDb: pt.gainDb, enabled: true });
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (dragBandRef.current) {
      dragBandRef.current = null;
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    }
  };

  return (
    <canvas
      ref={canvasRef}
      className="wb-device-scope-canvas"
      aria-label="Interactive cross-track masking analyzer and 8-band EQ curve"
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
    />
  );
};

export const MaskingEqView: React.FC<MaskingEqViewProps> = ({
  trackId,
  mobile = false,
  onCarveApplied,
}) => {
  const tracks = useDawStore((s) => s.tracks);
  const selection = useDawStore((s) => s.selection);
  const duration = useDawStore((s) => s.duration);
  const automationLanes = useDawStore((s) => s.automationLanes);
  const storeSelectedId = useDawStore((s) => s.selectedTrackId);
  const setSelectedTrackId = useDawStore((s) => s.setSelectedTrackId);
  const addTrackDevice = useDawStore((s) => s.addTrackDevice);
  const updateTrackDevice = useDawStore((s) => s.updateTrackDevice);
  const updateTrackBus = useDawStore((s) => s.updateTrackBus);
  const pushHistory = useDawStore((s) => s.pushHistory);

  const activeTrackId = trackId || storeSelectedId || tracks[0]?.id || 'master';
  const activeTrack = useMemo(
    () => tracks.find((t) => t.id === activeTrackId) ?? tracks[0] ?? null,
    [tracks, activeTrackId],
  );
  const isMasterTarget = !activeTrack || activeTrack.id === 'master';

  const [refTrackId, setRefTrackId] = useState<string | 'off' | null>(null);
  const [selectedBandId, setSelectedBandId] = useState<string>('pres');
  const [instPage, setInstPage] = useState(0);
  const [collisions, setCollisions] = useState<MaskingCollision[]>([]);

  // Tri-state reference masker: 'off' stays off, explicit ID stays pinned, null auto-picks first non-master track
  const effectiveRefTrackId = useMemo(() => {
    if (refTrackId === 'off') return null;
    if (refTrackId && refTrackId !== activeTrackId && tracks.some((t) => t.id === refTrackId)) {
      return refTrackId;
    }
    const candidate = tracks.find((t) => t.id !== activeTrackId && t.id !== 'master');
    return candidate?.id ?? null;
  }, [refTrackId, activeTrackId, tracks]);

  const refTrack = useMemo(
    () => (effectiveRefTrackId ? tracks.find((t) => t.id === effectiveRefTrackId) ?? null : null),
    [effectiveRefTrackId, tracks],
  );

  // Sample 32-band ERB masking collisions at ~15 Hz
  useEffect(() => {
    let lastTs = 0;
    const sync = () => {
      const erbMap = dspHost.getAllTrackErbMasking();
      const next = computeMaskingCollisions(
        activeTrackId,
        effectiveRefTrackId,
        refTrack?.name,
        erbMap,
      );
      setCollisions((prev) => {
        if (
          prev.length === next.length &&
          (next.length === 0 ||
            (prev[0]?.bandIndex === next[0]?.bandIndex &&
              Math.abs((prev[0]?.severity ?? 0) - (next[0]?.severity ?? 0)) < 0.04))
        ) {
          return prev;
        }
        return next;
      });
    };
    sync();
    return dspHost.subscribeTelemetry(() => {
      const now = performance.now();
      if (now - lastTs < 66) return;
      lastTs = now;
      sync();
    });
  }, [activeTrackId, effectiveRefTrackId, refTrack?.name]);

  const eqDevice = useMemo(() => {
    if (!activeTrack) return null;
    const base = isMasterTarget
      ? getMasterEqDevice(activeTrack) ?? null
      : activeTrack.devices?.find((d) => d.kind === 'eq') ?? null;
    if (!base) return null;
    return readScopedDevice(activeTrack.id, base, automationLanes, selection, duration);
  }, [isMasterTarget, activeTrack, automationLanes, selection, duration]);

  const bands: EqBand[] = useMemo(() => {
    if (eqDevice) {
      const p = eqDevice.params;
      return extractEq8Bands(p).map((b, idx) => ({
        ...b,
        id: isMasterTarget ? EQ8_DEFAULTS[idx].id : b.id,
        label: isMasterTarget ? EQ8_DEFAULTS[idx].label : b.label,
        mode: strParam(p, `b${idx + 1}Mode`, 'stereo').toLowerCase() as EqBand['mode'],
        dynamic: numParam(p, `b${idx + 1}DynRange`, 0),
        dynThreshold: numParam(p, `b${idx + 1}DynThreshold`, -18),
        dynSidechain: boolParam(p, `b${idx + 1}DynSidechain`, false),
      }));
    }
    return EQ8_DEFAULTS.map((d) => ({
      id: isMasterTarget ? d.id : `b${d.idx}`,
      label: isMasterTarget ? d.label : String(d.idx),
      type: d.type,
      freq: d.freq,
      gainDb: 0,
      q: d.q,
      enabled: true,
      mode: 'stereo',
      dynamic: 0,
      dynThreshold: -18,
      dynSidechain: false,
    }));
  }, [isMasterTarget, eqDevice]);

  const activeBand = bands.find((b) => b.id === selectedBandId) ?? bands[4] ?? bands[0];
  const bandIndex = Math.max(0, bands.findIndex((b) => b.id === activeBand.id));
  const bandNum = bandIndex + 1;
  const linearPhase = eqDevice ? boolParam(eqDevice.params, 'linearPhase', false) : false;
  const bypassed = eqDevice ? !eqDevice.enabled || Boolean(eqDevice.bypassed) : false;

  const ensureEqDevice = useCallback((): Device | null => {
    if (!activeTrack) return null;
    if (isMasterTarget) {
      const ensured = ensureMasterChainDevices(useDawStore.getState().tracks);
      if (ensured.changed) {
        useDawStore.setState((s) => ({
          tracks: s.tracks.map((t) => (t.id === 'master' ? { ...t, devices: ensured.devices } : t)),
        }));
        dawEngine.updateTrackDevices('master', ensured.devices);
      }
      return ensured.eq;
    }
    if (eqDevice) return eqDevice;
    return addTrackDevice(activeTrack.id, 'eq');
  }, [isMasterTarget, activeTrack, eqDevice, addTrackDevice]);

  const applyBandPatch = useCallback(
    (targetBandId: string, patch: Partial<EqBand>) => {
      if (!activeTrack) return;
      const dev = ensureEqDevice();
      if (!dev) return;
      const idx = parseBandIndex(targetBandId, bandNum);
      const update: Record<string, number | string | boolean> = {
        ...buildEqTypePatch(dev.params),
      };
      if (patch.freq !== undefined) update[`b${idx}Freq`] = patch.freq;
      if (patch.gainDb !== undefined) update[`b${idx}Gain`] = patch.gainDb;
      if (patch.q !== undefined) update[`b${idx}Q`] = patch.q;
      if (patch.type !== undefined) update[`b${idx}Type`] = patch.type;
      if (patch.enabled !== undefined) update[`b${idx}Enabled`] = patch.enabled;
      if (patch.mode !== undefined) update[`b${idx}Mode`] = patch.mode;
      if (patch.dynamic !== undefined) {
        update[`b${idx}DynRange`] = patch.dynamic;
      }
      if (patch.dynThreshold !== undefined) {
        update[`b${idx}DynThreshold`] = patch.dynThreshold;
      }
      if (patch.dynSidechain !== undefined) update[`b${idx}DynSidechain`] = patch.dynSidechain;
      updateScopedDeviceParams(activeTrack.id, dev.id, update, {
        enabled: true,
        bypassed: false,
      });
    },
    [activeTrack, ensureEqDevice, bandNum],
  );

  const topCollision = collisions[0] ?? null;

  const handleDynamicCarve = () => {
    if (!refTrack && !topCollision) return;
    pushHistory();
    const targetHz = topCollision ? topCollision.centerHz : activeBand.freq;
    const cutDb = topCollision ? topCollision.suggestedCutDb : -3.0;
    const q = topCollision ? topCollision.suggestedQ : 2.2;

    // Pick closest inner peaking band (2..7) so shelf bands stay intact
    let bestIdx = 4;
    let bestDiff = Infinity;
    for (let i = 1; i < Math.min(7, bands.length); i++) {
      const diff = Math.abs(Math.log2(Math.max(20, bands[i].freq) / Math.max(20, targetHz)));
      if (diff < bestDiff) {
        bestDiff = diff;
        bestIdx = i;
      }
    }
    const targetBand = bands[bestIdx] ?? activeBand;
    const targetBandId = targetBand.id;

    applyBandPatch(targetBandId, {
      enabled: true,
      type: 'peaking',
      freq: Math.round(targetHz),
      gainDb: cutDb,
      q,
      dynamic: cutDb,
      dynThreshold: -22,
      dynSidechain: Boolean(refTrack && !isMasterTarget),
    });

    if (!isMasterTarget && activeTrack && refTrack && refTrack.id !== 'master') {
      updateTrackBus(activeTrack.id, { sidechainSource: refTrack.id });
    }
    setSelectedBandId(targetBandId);
    const refLabel = refTrack ? formatTrackBadgeCode(refTrack) : 'REF';
    toast.success(
      `Dynamic carve ${cutDb.toFixed(1)} dB @ ${formatFreqHz(targetHz)} (SC: ${refLabel})`,
    );
    onCarveApplied?.();
  };

  // Multi-track EQ instance sidebar pagination (max 4 rows per page -> 0px internal scroll)
  const instPerPage = 4;
  const instPageCount = Math.max(1, Math.ceil(tracks.length / instPerPage));
  const safeInstPage = Math.max(0, Math.min(instPage, instPageCount - 1));
  const visibleTracks = tracks.slice(safeInstPage * instPerPage, (safeInstPage + 1) * instPerPage);

  const activeTrackLabel = isMasterTarget ? 'MASTER' : activeTrack?.name.toUpperCase() ?? 'TRACK';
  const refCode = refTrack ? formatTrackBadgeCode(refTrack) : 'NONE';
  const activeBadge = activeTrack
    ? formatTrackBadgeCode(activeTrack)
    : tracks[0]
      ? formatTrackBadgeCode(tracks[0])
      : 'TRK';
  const carveLabel = topCollision
    ? `+ Carve ${activeBadge} ${topCollision.suggestedCutDb.toFixed(1)}dB`
    : refTrack
      ? `+ Carve vs ${refCode}`
      : 'Select REF Track';

  const bandMode = activeBand.mode ?? 'stereo';
  const dynRange = activeBand.dynamic ?? 0;
  const dynSc = Boolean(activeBand.dynSidechain);

  return (
    <div
      data-guide="fx.masking-eq"
      className={`wb-mask-eq-shell ${mobile ? 'is-mobile' : ''}`}
    >
      {!mobile && (
        <aside className="wb-mask-eq-sidebar" aria-label="EQ tracks">
          <div className="wb-mask-eq-hdr">
            <span className="wb-muted-tag">TRACKS</span>
            {instPageCount > 1 && (
              <div className="wb-chain-pager">
                <button
                  type="button"
                  className="wb-chain-page-btn"
                  disabled={safeInstPage <= 0}
                  aria-label="Previous tracks"
                  onClick={() => setInstPage((p) => Math.max(0, p - 1))}
                >
                  <ChevronLeft size={10} />
                </button>
                <span className="wb-pager-txt">
                  {safeInstPage + 1}/{instPageCount}
                </span>
                <button
                  type="button"
                  className="wb-chain-page-btn"
                  disabled={safeInstPage >= instPageCount - 1}
                  aria-label="Next tracks"
                  onClick={() => setInstPage((p) => Math.min(instPageCount - 1, p + 1))}
                >
                  <ChevronRight size={10} />
                </button>
              </div>
            )}
          </div>

          <div className="wb-mask-eq-inst-list">
            {visibleTracks.map((t) => {
              const isAct = t.id === activeTrackId;
              const isRef = t.id === effectiveRefTrackId;
              const tEq = t.id === 'master' ? getMasterEqDevice(t) : t.devices?.find((d) => d.kind === 'eq');
              const activeCount = tEq
                ? extractEq8Bands(tEq.params).filter((b) => Math.abs(b.gainDb) > 0.05).length
                : 0;
              return (
                <div
                  key={t.id}
                  className={`wb-mask-eq-inst-row ${isAct ? 'is-active' : ''} ${isRef ? 'is-ref' : ''}`}
                >
                  <button
                    type="button"
                    className="wb-mask-eq-inst-btn"
                    onClick={() => setSelectedTrackId(t.id)}
                  >
                    <span className="wb-mask-eq-inst-code">{formatTrackBadgeCode(t)}</span>
                    <span className="wb-mask-eq-inst-name">{t.id === 'master' ? 'Master' : t.name}</span>
                  </button>
                  <span className="wb-mask-eq-inst-badge">
                    {activeCount > 0 ? `${activeCount}B` : '8B'}
                  </span>
                  {!isAct && t.id !== 'master' && (
                    <Tooltip
                      title={isRef ? 'Reference Masker Active' : `Compare ${t.name} Masking`}
                      description="Overlay this track's 32-band ERB spectrum to inspect collisions"
                    >
                      <button
                        type="button"
                        className={`wb-preset-pill ${isRef ? 'active' : ''}`}
                        aria-pressed={isRef}
                        onClick={() => setRefTrackId(isRef ? 'off' : t.id)}
                      >
                        REF
                      </button>
                    </Tooltip>
                  )}
                </div>
              );
            })}
          </div>

          <Tooltip
            title="1-Click Dynamic Carve"
            description="Apply a dynamic sidechained EQ cut at the strongest spectral collision"
          >
            <button
              type="button"
              className="wb-mask-eq-carve-btn"
              disabled={!refTrack && !topCollision}
              onClick={handleDynamicCarve}
            >
              {carveLabel}
            </button>
          </Tooltip>
        </aside>
      )}

      <div className="wb-mask-eq-main">
        {mobile ? (
          <div className="wb-mask-eq-hdr is-mobile">
            {tracks.length > 1 && (
              <select
                className="wb-mini-select wb-mask-eq-m-select"
                aria-label="Target EQ track"
                value={activeTrackId}
                onChange={(e) => setSelectedTrackId(e.target.value)}
              >
                {tracks.map((t) => (
                  <option key={t.id} value={t.id}>
                    {formatTrackBadgeCode(t)}
                  </option>
                ))}
              </select>
            )}
            <select
              className="wb-mini-select wb-mask-eq-m-select"
              aria-label="Active EQ band"
              value={activeBand.id}
              onChange={(e) => setSelectedBandId(e.target.value)}
            >
              {bands.map((b, idx) => {
                const trimmed = (b.label || '').trim();
                const name = isAllDigits(trimmed)
                  ? `B${trimmed}`
                  : trimmed || `B${idx + 1}`;
                return (
                  <option key={b.id} value={b.id}>
                    {idx + 1} · {name}
                  </option>
                );
              })}
            </select>
            {tracks.length > 1 && (
              <select
                className="wb-mini-select wb-mask-eq-m-select"
                aria-label="Reference masker track"
                value={effectiveRefTrackId ?? ''}
                onChange={(e) => setRefTrackId(e.target.value ? e.target.value : 'off')}
              >
                <option value="">REF: OFF</option>
                {tracks
                  .filter((t) => t.id !== activeTrackId && t.id !== 'master')
                  .map((t) => (
                    <option key={t.id} value={t.id}>
                      REF: {formatTrackBadgeCode(t)}
                    </option>
                  ))}
              </select>
            )}
            <button
              type="button"
              className={`wb-btn-xs ${linearPhase ? 'is-green' : ''}`}
              aria-label="Linear phase EQ"
              aria-pressed={linearPhase}
              onClick={() => {
                const dev = ensureEqDevice();
                if (!dev || !activeTrack) return;
                updateTrackDevice(activeTrack.id, dev.id, {
                  enabled: true,
                  bypassed: false,
                  params: { ...dev.params, linearPhase: !linearPhase },
                });
              }}
            >
              LIN Ø
            </button>
            <button
              type="button"
              className={`wb-btn-xs ${activeBand.enabled ? 'is-green' : ''}`}
              aria-pressed={activeBand.enabled}
              onClick={() => applyBandPatch(activeBand.id, { enabled: !activeBand.enabled })}
            >
              {activeBand.enabled ? 'ON' : 'OFF'}
            </button>
            <button
              type="button"
              className="wb-mask-eq-carve-btn wb-mask-eq-carve-inline"
              disabled={!refTrack && !topCollision}
              onClick={handleDynamicCarve}
            >
              {topCollision ? `CARVE ${topCollision.suggestedCutDb.toFixed(0)}dB` : 'CARVE'}
            </button>
          </div>
        ) : (
          <div className="wb-mask-eq-hdr">
            <div className="wb-pill-strip">
              <span className="wb-muted-tag">
                {activeTrackLabel} · 8-BAND DYN M/S
              </span>
              {topCollision ? (
                <span className="wb-mask-eq-collision-chip">
                  MASK: {refCode} · {formatFreqHz(topCollision.centerHz)} ({topCollision.suggestedCutDb.toFixed(1)}dB)
                </span>
              ) : refTrack ? (
                <span className="wb-muted-tag">REF: {refCode} · CLEAR</span>
              ) : null}
            </div>

            <div className="wb-pill-strip">
              <button
                type="button"
                className={`wb-btn-xs ${linearPhase ? 'is-green' : ''}`}
                aria-pressed={linearPhase}
                onClick={() => {
                  const dev = ensureEqDevice();
                  if (!dev || !activeTrack) return;
                  updateTrackDevice(activeTrack.id, dev.id, {
                    enabled: true,
                    bypassed: false,
                    params: { ...dev.params, linearPhase: !linearPhase },
                  });
                }}
              >
                LIN-PH
              </button>
            </div>
          </div>
        )}

        <div className="wb-mask-eq-graph-wrap">
          <MaskingEqCanvas
            activeTrackId={activeTrackId}
            refTrackId={effectiveRefTrackId}
            refCode={refCode}
            bands={bands}
            bypassed={bypassed}
            activeBandId={activeBand.id}
            collisions={collisions}
            onSelectBand={(id) => setSelectedBandId(id)}
            onDragStart={pushHistory}
            onChangeBand={applyBandPatch}
          />
        </div>

        {mobile ? (
          <div className="wb-mask-eq-band-bar is-mobile">
            <div className="wb-mobile-eq-card" style={{ '--band-color': 'var(--accent)' } as React.CSSProperties}>
              <div className="wb-mobile-eq-head">
                <span className="wb-mobile-eq-lbl">FREQ</span>
                <span className="wb-mobile-eq-val">{formatFreqHz(activeBand.freq)}</span>
              </div>
              <div className="wb-color-slider is-slim">
                <div
                  className="wb-color-slider-fill"
                  style={{ width: `${Math.round(hzToLogNorm(activeBand.freq, 20, 18000) * 100)}%` }}
                />
                <input
                  type="range"
                  aria-label={`Band ${bandNum} frequency`}
                  min={0}
                  max={1000}
                  step={1}
                  value={Math.round(hzToLogNorm(activeBand.freq, 20, 18000) * 1000)}
                  onChange={(e) =>
                    applyBandPatch(activeBand.id, {
                      freq: logNormToHz(Number(e.target.value) / 1000, 20, 18000),
                    })
                  }
                />
              </div>
            </div>
            <div className="wb-mobile-eq-card" style={{ '--band-color': 'var(--primary)' } as React.CSSProperties}>
              <div className="wb-mobile-eq-head">
                <span className="wb-mobile-eq-lbl">GAIN</span>
                <span className="wb-mobile-eq-val">
                  {activeBand.gainDb >= 0 ? '+' : ''}
                  {activeBand.gainDb.toFixed(1)}
                </span>
              </div>
              <div className="wb-color-slider is-slim">
                <div
                  className="wb-color-slider-fill"
                  style={{ width: `${Math.max(0, Math.min(100, ((activeBand.gainDb + 12) / 24) * 100))}%` }}
                />
                <input
                  type="range"
                  aria-label={`Band ${bandNum} gain`}
                  min={-12}
                  max={12}
                  step={0.1}
                  value={activeBand.gainDb}
                  onChange={(e) =>
                    applyBandPatch(activeBand.id, { gainDb: Number(e.target.value) })
                  }
                />
              </div>
            </div>
            <div className="wb-mobile-eq-card" style={{ '--band-color': 'var(--amber)' } as React.CSSProperties}>
              <div className="wb-mobile-eq-head">
                <span className="wb-mobile-eq-lbl">Q</span>
                <span className="wb-mobile-eq-val">{activeBand.q.toFixed(1)}</span>
              </div>
              <div className="wb-color-slider is-slim">
                <div
                  className="wb-color-slider-fill"
                  style={{ width: `${Math.max(0, Math.min(100, ((activeBand.q - 0.3) / 11.7) * 100))}%` }}
                />
                <input
                  type="range"
                  aria-label={`Band ${bandNum} Q`}
                  min={0.3}
                  max={12}
                  step={0.1}
                  value={activeBand.q}
                  onChange={(e) => applyBandPatch(activeBand.id, { q: Number(e.target.value) })}
                />
              </div>
            </div>
          </div>
        ) : (
          <div className="wb-mask-eq-band-bar">
            <div className="wb-pill-strip" role="group" aria-label="EQ bands">
              {bands.map((b, idx) => {
                const trimmed = (b.label || '').trim();
                const pillLabel = isAllDigits(trimmed)
                  ? `B${trimmed}`
                  : trimmed || `B${idx + 1}`;
                return (
                  <button
                    key={b.id}
                    type="button"
                    className={`wb-preset-pill ${b.id === activeBand.id ? 'active' : ''}`}
                    onClick={() => setSelectedBandId(b.id)}
                  >
                    {pillLabel}
                  </button>
                );
              })}
              <button
                type="button"
                className={`wb-preset-pill ${activeBand.enabled ? 'active' : ''}`}
                aria-pressed={activeBand.enabled}
                onClick={() => applyBandPatch(activeBand.id, { enabled: !activeBand.enabled })}
              >
                {activeBand.enabled ? 'ON' : 'OFF'}
              </button>
              <select
                className="wb-mini-select"
                aria-label={`Band ${bandNum} filter type`}
                value={activeBand.type}
                onChange={(e) =>
                  applyBandPatch(activeBand.id, { type: e.target.value as EqBand['type'] })
                }
              >
                {EQ_BAND_TYPES.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="wb-pill-strip">
              <label className="wb-inline-select-lbl">
                <span>FREQ {formatFreqHz(activeBand.freq)}</span>
                <input
                  type="range"
                  aria-label={`Band ${bandNum} frequency`}
                  min={0}
                  max={1000}
                  step={1}
                  value={Math.round(hzToLogNorm(activeBand.freq, 20, 18000) * 1000)}
                  onChange={(e) =>
                    applyBandPatch(activeBand.id, {
                      freq: logNormToHz(Number(e.target.value) / 1000, 20, 18000),
                    })
                  }
                />
              </label>
              <label className="wb-inline-select-lbl">
                <span>
                  GAIN {activeBand.gainDb >= 0 ? '+' : ''}
                  {activeBand.gainDb.toFixed(1)}dB
                </span>
                <input
                  type="range"
                  aria-label={`Band ${bandNum} gain`}
                  min={-12}
                  max={12}
                  step={0.1}
                  value={activeBand.gainDb}
                  onChange={(e) =>
                    applyBandPatch(activeBand.id, { gainDb: Number(e.target.value) })
                  }
                />
              </label>
              <label className="wb-inline-select-lbl">
                <span>Q {activeBand.q.toFixed(1)}</span>
                <input
                  type="range"
                  aria-label={`Band ${bandNum} Q`}
                  min={0.3}
                  max={12}
                  step={0.1}
                  value={activeBand.q}
                  onChange={(e) => applyBandPatch(activeBand.id, { q: Number(e.target.value) })}
                />
              </label>
              <label className="wb-inline-select-lbl">
                <span>
                  DYN {dynRange >= 0 ? '+' : ''}
                  {dynRange.toFixed(1)}dB
                </span>
                <input
                  type="range"
                  aria-label={`Band ${bandNum} dynamic range`}
                  min={-18}
                  max={18}
                  step={0.5}
                  value={dynRange}
                  onChange={(e) =>
                    applyBandPatch(activeBand.id, { dynamic: Number(e.target.value) })
                  }
                />
              </label>
              {(['stereo', 'mid', 'side'] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  className={`wb-preset-pill ${bandMode === m ? 'active' : ''}`}
                  aria-pressed={bandMode === m}
                  onClick={() => applyBandPatch(activeBand.id, { mode: m })}
                >
                  {m === 'stereo' ? 'ST' : m.toUpperCase()}
                </button>
              ))}
              {!isMasterTarget && (
                <button
                  type="button"
                  className={`wb-preset-pill ${dynSc ? 'active' : ''}`}
                  aria-pressed={dynSc}
                  onClick={() => applyBandPatch(activeBand.id, { dynSidechain: !dynSc })}
                >
                  SC:{refCode}
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
