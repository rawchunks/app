import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ArrowRight, AudioLines, Check, Loader2, Mic, MicOff, Radar, X } from 'lucide-react';
import { toast } from 'sonner';
import {
  ensureMasterChainDevices,
  getMasterLimiterDevice,
  insertBeforeMasterLimiter,
} from '@/components/daw/toolbox/chain';
import { Tooltip } from '@/components/ui/tooltip';
import { useSession } from '@/hooks/use-session';
import type { QualityTier } from '@/hooks/use-options';
import { useMobile, useSize, useViewport } from '@/hooks/use-viewport';
import { api } from '@/lib/api/client';
import { sanitizeUiError } from '@/lib/api/errors';
import { UnpaidError } from '@/lib/api/stream';
import { decodeAudioBuffer, encodeWav, parseWav, resampleMono } from '@/lib/audio/decode';
import { assistantClient, runCompanionTurn } from '@/lib/daw/client';
import { openGate } from '@/lib/gate';
import { dawEngine } from '@/lib/daw/engine';
import type { SessionState } from '@/lib/daw/engine/context';
import { measureLoudness, runReferenceMatchOffThread } from '@/lib/daw/engine/render';
import type { BranchStateSnapshot } from '@/lib/daw/doc/diff';
import { automationValueToNorm, dspHost, normalizeDeviceParam } from '@/lib/daw/host';
import {
  EQ8_BAND_SPECS,
  LTAS_31_CENTERS_HZ,
  analyzeReferenceMetrics,
  type MatchResult,
} from '@/lib/daw/match';
import { expandCalBandsForMonitor, mapCalibrationProfileToPreset } from '@/lib/daw/monitor';
import { getStemColor, inferTrackRole } from '@/lib/daw/palette';
import { useDawStore } from '@/lib/daw/store';
import {
  DEFAULT_BUS,
  DEFAULT_FX,
  DEFAULT_SPATIAL,
  ERB_CENTER_HZ,
  createDefaultBus,
  createDefaultDevice,
  createDefaultSpatial,
  type AutomationLane,
  type AutomationPoint,
  type AuxReturnId,
  type AuxReturns,
  type Bus,
  type ControlRoomState,
  type DAWTrack,
  type Device,
  type DeviceKind,
  type MeterNode,
  type SendSlot,
  type Spatial,
  type Telemetry,
  type TempoNode,
  type VcaStrip,
} from '@/lib/daw/types';
import { wclapHost } from '@/lib/daw/wclap';
import { duration as formatShortTime } from '@/lib/format';
import { collapseWhitespace } from '@/lib/lyrics/blocks';

export type PreviewSide = 'A' | 'B' | 'delta';

export interface AssistantStatus {
  matched: boolean;
  deltaLufs: number;
  previewSide: PreviewSide | null;
  busy: boolean;
}

export type PreparedSeparatorMode = '6stem' | 'drum_kit' | 'dereverb' | 'debleed';

export interface PreparedEdit {
  task: 'edit' | 'layer' | 'extend' | 'accompany' | 'remix' | 'extract' | 'isolate';
  startSec?: number;
  endSec?: number;
  prompt: string;
  trackName?: string;
  trackId?: string;
  qualityTier: QualityTier;
  separatorMode?: PreparedSeparatorMode;
  estimatedCredits?: number;
  priceUsd?: number;
  requiresConfirmation: true;
}

export interface AssistantProps {
  branchId?: string;
  onStatusChange?: (status: AssistantStatus) => void;
  onPrepareEdit?: (draft: PreparedEdit) => void;
}

export type AssistantDeviceKind =
  | 'eq'
  | 'comp'
  | 'limiter'
  | 'clipper'
  | 'reverb'
  | 'delay'
  | 'saturator'
  | 'exciter'
  | 'pitch'
  | 'modulator'
  | 'sculpt'
  | 'filter';

export type GroupBusId = 'group1' | 'group2' | 'group3' | 'group4';

interface QuickPrompt {
  id: string;
  label: string;
  prompt: string;
}

export interface StagedBand {
  index?: number;
  id?: string;
  freqHz: number;
  gainDb: number;
  q?: number;
  type?: 'bell' | 'peaking' | 'lowshelf' | 'highshelf' | 'hpf' | 'lpf' | 'notch' | 'bandpass' | 'tilt';
  channel?: 'stereo' | 'mid' | 'side';
  dynamicDb?: number;
  sidechainTrackId?: string;
  enabled?: boolean;
}

export interface StagedOp {
  op:
    | 'add_device'
    | 'set_device_param'
    | 'set_mixer'
    | 'set_bus_routing'
    | 'set_wclap_device'
    | 'set_wclap_param'
    | 'set_tempo_map'
    | 'set_vca'
    | 'set_aux_bus'
    | 'set_control_room'
    | 'add_automation'
    | 'set_spatial'
    | 'set_master_eq'
    | 'match_lufs';
  trackId?: string;
  deviceId?: string;
  device?: AssistantDeviceKind;
  pluginId?: string;
  bypass?: boolean;
  slot?: number;
  preset?: string;
  params?: Record<string, number | string | boolean>;
  bands?: StagedBand[];
  linearPhase?: boolean;
  volumeDb?: number;
  trimDb?: number;
  pan?: number;
  width?: number;
  hpfHz?: number;
  mute?: boolean;
  solo?: boolean;
  polarity?: boolean;
  mono?: boolean;
  groupId?: GroupBusId | null;
  sendA?: number;
  sendB?: number;
  sidechainSource?: string | null;
  vcaId?: string;
  name?: string;
  gainDb?: number;
  memberTrackIds?: string[];
  auxId?: string;
  sendLevel?: number;
  preFader?: boolean;
  soloSafe?: boolean;
  returnGainDb?: number;
  monitorLevelDb?: number;
  dimEnabled?: boolean;
  dimDb?: number;
  monoCheck?: boolean;
  refSource?: 'mix' | 'ref' | 'refA' | 'refB' | 'delta';
  calibrationProfile?: 'flat' | 'studio-monitors' | 'headphones-open' | 'headphones-closed' | 'car' | 'phone';
  parameter?: string;
  mode?: 'absolute' | 'trim';
  points?: Array<{
    timeSec: number;
    value?: number;
    bpm?: number;
    meterNumerator?: number;
    meterDenominator?: 2 | 4 | 8 | 16;
    curve?: 'linear' | 'smooth' | 'exp' | 'step';
    rampSec?: number;
  }>;
  azimuthDeg?: number;
  elevationDeg?: number;
  distance?: number;
  spread?: number;
  roomSize?: number;
  binaural?: boolean;
  targetLufs?: number;
  ceilingDbtp?: number;
  makeupGainDb?: number;
  autoLevelPreview?: boolean;
  label: string;
  summary: string;
  staged?: boolean;
}

export interface StagedPlan {
  id: string;
  title: string;
  rationale: string;
  range?: { startSec: number; endSec: number };
  loudnessMatch: {
    targetLufs: number;
    measuredLufs: number | null;
    compensationDb: number;
    deltaLufs: number;
  };
  operations: StagedOp[];
}

export interface PriorTurnRecord {
  prompt: string;
  appliedOps: Array<Record<string, unknown>>;
}

export interface AuditCheckScore {
  detected: boolean;
  probability: number;
  confidence: number;
}

export interface AuditResult {
  turnId?: string;
  passed: boolean;
  mixTranslationScore: number;
  checks: {
    pumping: AuditCheckScore;
    sibilance_harshness: AuditCheckScore;
    phase_comb: AuditCheckScore;
    headroom_clip: AuditCheckScore;
  };
  refinementSuggested: string | null;
  latencyMs: number;
}

export interface TrackSnapshot {
  id: string;
  volume: number;
  pan: number;
  muted: boolean;
  solo: boolean;
  devices: Device[];
  bus: Bus;
  spatial: Spatial;
  automationParams: string[];
  touchedAuxIndices: number[];
}

export interface PreviewSnapshot {
  tracks: Map<string, TrackSnapshot>;
  existingLanes: AutomationLane[];
  bpm: number;
  tempoMap: TempoNode[];
  meterMap: MeterNode[];
  timeSignature: [number, number];
  vcaGroups: VcaStrip[];
  touchedVcaIndices: number[];
  dimSolo: boolean;
  monoMaster: boolean;
  auxReturns: AuxReturns;
  auxBuses: Record<number, string>;
  controlRoom: ControlRoomState;
  hasWclapUpdates?: boolean;
}

export interface AuditIssuePill {
  key: keyof AuditResult['checks'];
  label: string;
  refinePrompt: string;
}

export const AUDIT_CHECK_PILLS: readonly AuditIssuePill[] = [
  {
    key: 'pumping',
    label: 'Pumping',
    refinePrompt: 'Ease bus compression ratio and lengthen release time to stop gain pumping.',
  },
  {
    key: 'sibilance_harshness',
    label: 'Harshness',
    refinePrompt: 'Add a focused dynamic cut between 5.5 and 8 kHz to smooth vocal sibilance and harshness.',
  },
  {
    key: 'phase_comb',
    label: 'Phase',
    refinePrompt: 'Tighten stereo width and check bus polarity to clear comb filtering and phase issues.',
  },
  {
    key: 'headroom_clip',
    label: 'Headroom',
    refinePrompt: 'Lower makeup gain and limiter drive to restore clean true-peak headroom.',
  },
] as const;

const MAX_PRIOR_TURNS = 8;
const MAX_AUDIT_WAV_BYTES = 3_600_000;
const VALID_ROLES = new Set(['vocals', 'drums', 'bass', 'keys', 'guitar', 'synth', 'fx', 'other']);
const VALID_GROUP_BUSES = new Set<string>(['group1', 'group2', 'group3', 'group4']);
const GROUP_BUS_META: Readonly<Record<GroupBusId, { name: string; color: string }>> = {
  group1: { name: 'Group 1', color: 'var(--amber)' },
  group2: { name: 'Group 2', color: 'var(--violet)' },
  group3: { name: 'Group 3', color: 'var(--mint)' },
  group4: { name: 'Group 4', color: 'var(--orange)' },
};

function createMaterializedGroupBusTrack(groupId: GroupBusId): DAWTrack {
  const meta = GROUP_BUS_META[groupId];
  return {
    id: groupId,
    name: meta.name,
    type: 'bus',
    kind: 'bus',
    color: meta.color,
    volume: 1.0,
    pan: 0,
    muted: false,
    solo: false,
    mixer: { volume: 1.0, pan: 0, muted: false, solo: false },
    fx: structuredClone(DEFAULT_FX),
    devices: [],
    bus: { ...createDefaultBus(), outBus: 'master' },
    spatial: createDefaultSpatial(),
    clips: [],
    mounted: true,
  };
}
const LOUDNESS_TARGET_PRESETS = [-14, -11, -9, -23] as const;

const COMPACT_PROMPT_LABELS: Readonly<Record<string, string>> = {
  'deess-vocal': 'De-ess vocals',
  'glue-drums-bass': 'Tighten low end',
  'widen-keys': 'Widen chorus',
  'verify-master': 'Balance loudness',
};

const FALLBACK_QUICK_PROMPTS: readonly QuickPrompt[] = [
  {
    id: 'deess-vocal',
    label: 'De-ess vocals',
    prompt: 'Tame vocal sibilance between 5.5–8 kHz while preserving air above 10 kHz.',
  },
  {
    id: 'glue-drums-bass',
    label: 'Tighten low end',
    prompt: 'Clear low-end overlap between kick and bass and add cohesive bus compression without losing punch.',
  },
  {
    id: 'widen-keys',
    label: 'Widen chorus',
    prompt: 'Widen stereo width on melodic layers while keeping frequencies below 120 Hz mono-safe.',
  },
  {
    id: 'punch-drums',
    label: 'Punch up drums',
    prompt: 'Add crisp drum bus transient punch and gentle glue compression without pumping.',
  },
  {
    id: 'verify-master',
    label: 'Balance loudness',
    prompt: 'Verify true-peak headroom and calibrate a clean, balanced master for the active loudness target.',
  },
];

/**
 * Guarantees a balanced 4-chip 2×2 grid with concise, non-clipping musician labels on mobile & desktop.
 */
export function normalizeQuickPrompts(raw: readonly unknown[]): QuickPrompt[] {
  const out: QuickPrompt[] = [];
  const seen = new Set<string>();

  const compactLabel = (id: string, label: string): string => {
    const mapped = COMPACT_PROMPT_LABELS[id];
    if (mapped) return mapped;
    const clean = collapseWhitespace(label);
    if (clean.length <= 20) return clean;
    const words = clean.split(' ');
    let acc = '';
    for (const w of words) {
      const next = acc ? `${acc} ${w}` : w;
      if (next.length > 20) break;
      acc = next;
    }
    return acc || clean.slice(0, 20);
  };

  for (let idx = 0; idx < raw.length && out.length < 4; idx++) {
    const item = raw[idx];
    let id = `qp-${idx}`;
    let label = '';
    let promptText = '';
    if (typeof item === 'string') {
      label = item.trim();
      promptText = label;
    } else if (item && typeof item === 'object') {
      const obj = item as Record<string, unknown>;
      id = String(obj.id ?? `qp-${idx}`);
      label = String(obj.label ?? obj.prompt ?? '').trim();
      promptText = String(obj.prompt ?? obj.label ?? '').trim();
    }
    if (!label || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, label: compactLabel(id, label), prompt: promptText || label });
  }

  for (const preset of FALLBACK_QUICK_PROMPTS) {
    if (out.length >= 4) break;
    if (seen.has(preset.id)) continue;
    seen.add(preset.id);
    out.push(preset);
  }

  return out.slice(0, 4);
}

export const STOCK_DEVICES = new Set<string>([
  'eq',
  'comp',
  'limiter',
  'clipper',
  'reverb',
  'delay',
  'saturator',
  'exciter',
  'pitch',
  'modulator',
  'sculpt',
  'filter',
]);

export const WCLAP_PLUGIN_NAMES: Readonly<Record<string, string>> = {
  'space.rawchunks.amp': 'Amp',
  'space.rawchunks.denoise': 'Voice Clean',
  'space.rawchunks.sculptor': 'Balance',
  'space.rawchunks.deess': 'De-Ess',
  'space.rawchunks.align': 'Align',
  'space.rawchunks.phase': 'Phase',
  'space.rawchunks.tuner': 'Tuner',
  'space.rawchunks.space': 'Orbit',
  'space.rawchunks.synth': 'Synth',
  'space.rawchunks.mtrans': 'Multiband Transient',
  'space.rawchunks.vocoder': 'Vocoder',
  'space.rawchunks.split': 'Split',
  'space.rawchunks.formant': 'Formant',
  'space.rawchunks.repair': 'Repair',
  'space.rawchunks.plate': 'Plate',
  'space.rawchunks.conv': 'Convolve',
  'space.rawchunks.gate': 'Gate',
  'space.rawchunks.granule': 'Granule',
  'space.rawchunks.midifx': 'MidiFX',
  'space.rawchunks.shift': 'Shift',
  'space.rawchunks.glitch': 'Glitch',
  'space.rawchunks.modal': 'Modal',
  'space.rawchunks.swarm': 'Swarm',
};

export function resolveWclapPluginId(raw: string): string {
  const clean = raw.trim();
  if (!clean) return '';
  if (clean in WCLAP_PLUGIN_NAMES) return clean;
  const lower = clean.toLowerCase();
  const prefixed = lower.startsWith('space.rawchunks.') ? lower : `space.rawchunks.${lower}`;
  if (prefixed in WCLAP_PLUGIN_NAMES) return prefixed;
  for (const [id, name] of Object.entries(WCLAP_PLUGIN_NAMES)) {
    if (name.toLowerCase() === lower) return id;
  }
  return clean;
}

export function resolveWclapDisplayName(pluginId: string): string {
  const canonical = resolveWclapPluginId(pluginId);
  if (canonical in WCLAP_PLUGIN_NAMES) {
    return WCLAP_PLUGIN_NAMES[canonical];
  }
  const shortName = canonical.includes('.')
    ? canonical.slice(canonical.lastIndexOf('.') + 1)
    : canonical;
  return shortName ? shortName.slice(0, 1).toUpperCase() + shortName.slice(1) : 'Plugin';
}

export const TELEMETRY_DEVICES = new Set<string>([
  ...STOCK_DEVICES,
  'wclap',
  'drums',
  'sampler',
]);

const CANONICAL_BAND_RANGES: readonly (readonly [number, number])[] = [
  [20, 70],
  [70, 170],
  [170, 420],
  [420, 1000],
  [1000, 2400],
  [2400, 5500],
  [5500, 10500],
  [10500, 20000],
];

export function filterAssistantDevices(devices: readonly Device[] | undefined): Device[] {
  if (!Array.isArray(devices) || devices.length === 0) return [];
  return devices.filter((d) => TELEMETRY_DEVICES.has(d.kind));
}

function serializeDeviceKind(d: Device): string {
  return d.kind;
}

function toBackendRole(track: DAWTrack): string {
  const role = inferTrackRole(track.stemType || track.name, track.id);
  if (role === 'master') return 'other';
  if (VALID_ROLES.has(role)) return role;
  if (track.type === 'strudel' || track.type === 'pianoroll') return 'synth';
  return 'other';
}

function linearToDb(vol: number): number {
  if (!(vol > 1e-4)) return -60;
  return Math.max(-60, Math.min(12, Math.round(20 * Math.log10(vol) * 10) / 10));
}

function dbToLinear(db: number): number {
  return Math.max(0, Math.min(2.0, Math.pow(10, db / 20)));
}

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * Mirrors Rust `Engine::match_lufs` (`engine.rs:2790-2816`) 1:1:
 * positive delta adds to limiter `driveDb` (`[0, 18]`), negative delta
 * first reduces existing `driveDb` toward 0 and routes any remainder to
 * `master.bus.trimDb` (`[-24, 24]`). Caller also clears `targetLufs: 0`.
 */
function applyStaticLufsGainDelta(
  curDriveDb: number,
  curTrimDb: number,
  rawDeltaDb: number,
): { driveDb: number; trimDb: number } {
  const delta = clamp(rawDeltaDb, -18, 18);
  const safeDrive = clamp(Number.isFinite(curDriveDb) ? curDriveDb : 0, 0, 18);
  if (delta >= 0) {
    return {
      driveDb: clamp(safeDrive + delta, 0, 18),
      trimDb: clamp(curTrimDb, -24, 24),
    };
  }
  const reduceDrive = Math.min(-delta, safeDrive);
  const nextDrive = clamp(safeDrive - reduceDrive, 0, 18);
  const trimDelta = delta + reduceDrive;
  return {
    driveDb: nextDrive,
    trimDb: Math.abs(trimDelta) > 1e-6 ? clamp(curTrimDb + trimDelta, -24, 24) : clamp(curTrimDb, -24, 24),
  };
}

function stripNonAlphanumeric(input: string): string {
  let out = '';
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    if ((c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122)) {
      out += input[i];
    }
  }
  return out;
}

function encodeBandParams(bands: StagedBand[]): Record<string, number | string | boolean> {
  const out: Record<string, number | string | boolean> = {};
  bands.slice(0, 8).forEach((b, idx) => {
    const slot = Math.max(1, Math.min(8, (typeof b.index === 'number' ? b.index : idx) + 1));
    out[`b${slot}Enabled`] = b.enabled !== false;
    out[`b${slot}Freq`] = b.freqHz;
    out[`b${slot}Gain`] = b.gainDb;
    if (typeof b.q === 'number') out[`b${slot}Q`] = b.q;
    if (b.type) out[`b${slot}Type`] = b.type === 'hpf' ? 'highpass' : b.type === 'lpf' ? 'lowpass' : b.type;
    if (b.channel) out[`b${slot}Mode`] = b.channel;
    if (typeof b.dynamicDb === 'number') out[`b${slot}DynRange`] = b.dynamicDb;
    if (b.sidechainTrackId) out[`b${slot}DynSidechain`] = true;
  });
  return out;
}

/**
 * Downsamples a 32-band per-track masking spectrum onto the 8 canonical studio EQ bands.
 */
function downsample32To8Bands(erb32: Float32Array): number[] {
  return CANONICAL_BAND_RANGES.map(([lo, hi]) => {
    let power = 0;
    let count = 0;
    for (let i = 0; i < Math.min(erb32.length, ERB_CENTER_HZ.length); i++) {
      const hz = ERB_CENTER_HZ[i];
      if (hz >= lo && hz <= hi) {
        const db = clamp(erb32[i], -96, 12);
        power += Math.pow(10, db / 10);
        count++;
      }
    }
    const mean = count > 0 ? power / count : 1e-9;
    return Math.round(clamp(10 * Math.log10(Math.max(mean, 1e-10)), -96, 12) * 10) / 10;
  });
}

/**
 * Summarizes the top active cross-track frequency collision from live 32-band track meters.
 */
export function summarizeLiveMasking(
  tracks: readonly DAWTrack[],
  erbMap: Readonly<Record<string, Float32Array>>,
): { label: string; freqHz: number; overlapDb: number } | null {
  const active = tracks.filter(
    (t) => t.id !== 'master' && t.mounted !== false && !(t.muted || t.mixer?.muted) && erbMap[t.id],
  );
  if (active.length < 2) return null;

  let best: { a: string; b: string; freqHz: number; overlapDb: number } | null = null;
  for (let i = 0; i < active.length; i++) {
    const tA = active[i];
    const eA = erbMap[tA.id];
    for (let j = i + 1; j < active.length; j++) {
      const tB = active[j];
      const eB = erbMap[tB.id];
      const len = Math.min(eA.length, eB.length, ERB_CENTER_HZ.length);
      for (let b = 4; b < len - 2; b++) {
        const aDb = eA[b];
        const bDb = eB[b];
        if (aDb < -42 || bDb < -42) continue;
        const delta = Math.abs(aDb - bDb);
        if (delta > 6) continue;
        const overlap = Math.min(aDb, bDb) + 42 - delta * 0.6;
        if (overlap > 6 && (!best || overlap > best.overlapDb)) {
          best = {
            a: shortTrackCode(tA),
            b: shortTrackCode(tB),
            freqHz: ERB_CENTER_HZ[b],
            overlapDb: Math.round(overlap * 10) / 10,
          };
        }
      }
    }
  }
  if (!best) return null;
  const freqLabel = best.freqHz >= 1000 ? `${(best.freqHz / 1000).toFixed(1)}k` : `${best.freqHz} Hz`;
  return {
    label: `${best.a}/${best.b} @ ${freqLabel}`,
    freqHz: best.freqHz,
    overlapDb: best.overlapDb,
  };
}

function shortTrackCode(track?: Pick<DAWTrack, 'id' | 'name' | 'stemType'>): string {
  if (!track || track.id === 'master') return 'MST';
  const key = (track.stemType || track.name || track.id).toLowerCase();
  if (key.includes('voc')) return 'VOC';
  if (key.includes('drum') || key.includes('kick') || key.includes('snare')) return 'DRM';
  if (key.includes('bass')) return 'BAS';
  if (key.includes('syn') || key.includes('lead') || key.includes('pad')) return 'SYN';
  if (key.includes('gui')) return 'GTR';
  if (key.includes('key') || key.includes('pia')) return 'KEY';
  return stripNonAlphanumeric(track.name || track.id).slice(0, 3).toUpperCase() || 'TRK';
}

/**
 * Converts a reference-match result into editable stock-knob staged operations
 * targeting the canonical Master Bus chain (`eq`, `comp`, `saturator`, `limiter`, and stereo width).
 */
export function matchResultToStagedPlan(result: MatchResult, referenceName: string): StagedPlan {
  const ops: StagedOp[] = [];
  const activeEq = result.eqBands.filter((b) => b.enabled && Math.abs(b.gainDb) >= 0.15);
  if (activeEq.length > 0) {
    const peakBand = activeEq.reduce((best, b) => (Math.abs(b.gainDb) > Math.abs(best.gainDb) ? b : best));
    const peakSign = peakBand.gainDb >= 0 ? '+' : '';
    ops.push({
      op: 'set_device_param',
      trackId: 'master',
      device: 'eq',
      bands: result.eqBands.map((b, idx) => ({
        index: idx,
        id: b.id,
        freqHz: b.freq,
        gainDb: b.gainDb,
        q: b.q,
        type: b.type === 'lowshelf' ? 'lowshelf' : b.type === 'highshelf' ? 'highshelf' : 'bell',
        enabled: b.enabled,
      })),
      label: 'Tonal Match EQ',
      summary: `${activeEq.length} bands · ${peakBand.label} ${peakSign}${peakBand.gainDb.toFixed(1)} dB`,
      staged: true,
    });
  }

  ops.push({
    op: 'set_device_param',
    trackId: 'master',
    device: 'comp',
    params: {
      thresholdDb: result.comp.thresholdDb,
      ratio: result.comp.ratio,
      attackMs: result.comp.attackMs,
      releaseMs: result.comp.releaseMs,
      kneeDb: result.comp.kneeDb,
      makeupDb: result.comp.makeupDb,
      mix: result.comp.mix,
    },
    label: 'Dynamics Match Comp',
    summary: `${result.comp.ratio.toFixed(1)}:1 · Thr ${result.comp.thresholdDb.toFixed(1)} dB`,
    staged: true,
  });

  if (result.saturator.drive > 0.02 && result.saturator.mix > 0.02) {
    ops.push({
      op: 'set_device_param',
      trackId: 'master',
      device: 'saturator',
      params: {
        drive: result.saturator.drive,
        mix: result.saturator.mix,
        tone: result.saturator.tone,
        mode: result.saturator.mode,
      },
      label: 'Harmonic Match Sat',
      summary: `${result.saturator.mode.toUpperCase()} · Drive ${Math.round(result.saturator.drive * 100)}%`,
      staged: true,
    });
  }

  ops.push({
    op: 'set_device_param',
    trackId: 'master',
    device: 'limiter',
    params: {
      ceilingDb: result.limiter.ceilingDb,
      driveDb: result.limiter.gainDb,
      liftDb: result.limiter.liftDb,
      releaseMs: result.limiter.releaseMs,
      clipKnee: result.limiter.clipKnee,
    },
    label: 'Loudness Limiter',
    summary: `Ceil ${result.limiter.ceilingDb.toFixed(1)} dBTP · +${result.limiter.gainDb.toFixed(1)} dB`,
    staged: true,
  });

  if (Math.abs(result.stereoWidth - 1) > 0.03) {
    ops.push({
      op: 'set_mixer',
      trackId: 'master',
      width: result.stereoWidth,
      label: 'Stereo Width',
      summary: `Width ${Math.round(result.stereoWidth * 100)}%`,
      staged: true,
    });
  }

  const cleanRef = referenceName.trim() || 'Reference';
  return {
    id: `match-ref-${Date.now()}`,
    title: 'REFERENCE MATCH',
    rationale: `Matched "${cleanRef}" tonal balance, dynamics (${result.afterMetrics.lufsI.toFixed(1)} LUFS, ${result.afterMetrics.truePeakDbtp.toFixed(1)} dBTP), and stereo width.`,
    loudnessMatch: {
      targetLufs: result.afterMetrics.lufsI,
      measuredLufs: result.beforeMetrics.lufsI,
      compensationDb: result.abCompensationDb,
      deltaLufs: 0,
    },
    operations: ops,
  };
}

const VALID_COMPANION_OPS = new Set<string>([
  'add_device',
  'set_device_param',
  'set_mixer',
  'set_bus_routing',
  'set_wclap_device',
  'set_wclap_param',
  'set_tempo_map',
  'set_vca',
  'set_aux_bus',
  'set_control_room',
  'add_automation',
  'set_spatial',
  'set_master_eq',
  'match_lufs',
]);

function parseTrailingIndex(raw: string | undefined, maxIndex: number): number {
  if (!raw) return 0;
  let digits = '';
  for (let i = raw.length - 1; i >= 0; i--) {
    const code = raw.charCodeAt(i);
    if (code >= 48 && code <= 57) {
      digits = raw[i] + digits;
    } else if (digits.length > 0) {
      break;
    }
  }
  if (digits.length > 0) {
    const parsed = Number.parseInt(digits, 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.min(maxIndex, parsed - 1);
    }
  }
  return 0;
}

function resolveAuxTarget(auxId: string | undefined): { auxIdx: number; returnId: AuxReturnId | null } {
  const clean = (auxId ?? '').trim().toLowerCase();
  if (clean === 'a' || clean === 'auxa' || clean === 'aux-a' || clean === 'aux-1' || clean === 'aux1') {
    return { auxIdx: 0, returnId: 'a' };
  }
  if (clean === 'b' || clean === 'auxb' || clean === 'aux-b' || clean === 'aux-2' || clean === 'aux2') {
    return { auxIdx: 1, returnId: 'b' };
  }
  const idx = parseTrailingIndex(clean, 15);
  return { auxIdx: idx, returnId: idx === 0 ? 'a' : idx === 1 ? 'b' : null };
}

/**
 * Maps companion / voice actions onto staged preview operations across all 14 operationSchema ops.
 */
export function liveActionsToStagedOps(actions: readonly Record<string, unknown>[]): StagedOp[] {
  const ops: StagedOp[] = [];
  for (const action of actions) {
    const type = String(action.type ?? '');
    if ((type === 'stage_graph' || type === 'stage_mix_branch') && Array.isArray(action.operations)) {
      for (const rawOp of action.operations) {
        if (rawOp && typeof rawOp === 'object') {
          const rec = rawOp as Record<string, unknown>;
          const opName = String(rec.op ?? '');
          if (!VALID_COMPANION_OPS.has(opName)) continue;
          ops.push({
            ...(rec as unknown as StagedOp),
            label: typeof rec.label === 'string' && rec.label ? rec.label : opName.toUpperCase(),
            summary: typeof rec.summary === 'string' && rec.summary ? rec.summary : opName,
            staged: true,
          });
        }
      }
      continue;
    }
    if (type === 'set_track_state') {
      const trackId = typeof action.trackId === 'string' && action.trackId ? action.trackId : 'master';
      const parts: string[] = [];
      if (typeof action.volumeDb === 'number') parts.push(`${action.volumeDb >= 0 ? '+' : ''}${action.volumeDb.toFixed(1)} dB`);
      if (typeof action.pan === 'number') parts.push(`Pan ${Math.round(action.pan * 100)}`);
      if (typeof action.mute === 'boolean') parts.push(action.mute ? 'Mute' : 'Unmute');
      if (typeof action.solo === 'boolean') parts.push(action.solo ? 'Solo' : 'Unsolo');
      ops.push({
        op: 'set_mixer',
        trackId,
        ...(typeof action.volumeDb === 'number' ? { volumeDb: action.volumeDb } : {}),
        ...(typeof action.pan === 'number' ? { pan: action.pan } : {}),
        ...(typeof action.mute === 'boolean' ? { mute: action.mute } : {}),
        ...(typeof action.solo === 'boolean' ? { solo: action.solo } : {}),
        label: 'Track Balance',
        summary: parts.join(' · ') || 'Updated mixer',
        staged: true,
      });
      continue;
    }
    if (type === 'adjust_device_param') {
      const trackId = typeof action.trackId === 'string' && action.trackId ? action.trackId : 'master';
      const rawDev = String(action.device ?? 'eq').toLowerCase();
      const device = (STOCK_DEVICES.has(rawDev) ? rawDev : 'eq') as AssistantDeviceKind;
      const params =
        action.params && typeof action.params === 'object'
          ? (action.params as Record<string, number | string | boolean>)
          : undefined;
      ops.push({
        op: 'set_device_param',
        trackId,
        device,
        ...(params ? { params } : {}),
        label: `${device.toUpperCase()} Adjust`,
        summary: params ? Object.keys(params).slice(0, 2).join(', ') : 'Adjusted parameter',
        staged: true,
      });
    }
  }
  return ops;
}

export interface CompanionDispatchResult {
  stagedOps: StagedOp[];
  stageTitle?: string;
  stageRationale?: string;
  compensationDb: number;
  targetLufs?: number;
  preparedEdit: PreparedEdit | null;
  transportExecuted: number;
}

/**
 * Executes live companion actions (`transport` incl. `select_range`, `stage_graph`, and `prepare_edit`)
 * directly against `dawEngine`, `useDawStore`, and the AI Deck prefill hook.
 */
export function applyCompanionActions(
  actions: readonly Record<string, unknown>[],
  opts?: { onPrepareEdit?: (draft: PreparedEdit) => void },
): CompanionDispatchResult {
  const state = useDawStore.getState();
  let transportExecuted = 0;
  let preparedEdit: PreparedEdit | null = null;
  let stageTitle: string | undefined;
  let stageRationale: string | undefined;
  let compensationDb = 0;
  let targetLufs: number | undefined;

  for (const act of actions) {
    const type = String(act.type ?? '');

    if (type === 'transport' || type === 'transport_control') {
      const cmd = String(act.command ?? '').toLowerCase();
      const startSec =
        typeof act.startSec === 'number'
          ? act.startSec
          : typeof act.loopStartSec === 'number'
            ? act.loopStartSec
            : undefined;
      const endSec =
        typeof act.endSec === 'number'
          ? act.endSec
          : typeof act.loopEndSec === 'number'
            ? act.loopEndSec
            : undefined;

      if (cmd === 'play') {
        void dawEngine.startTransport();
        transportExecuted += 1;
      } else if (cmd === 'pause') {
        dawEngine.pauseTransport();
        transportExecuted += 1;
      } else if (cmd === 'stop') {
        dawEngine.stopTransport();
        state.setPlayhead(0, true);
        transportExecuted += 1;
      } else if (cmd === 'seek' && typeof act.positionSec === 'number') {
        dawEngine.seek(act.positionSec);
        state.setPlayhead(act.positionSec, true);
        transportExecuted += 1;
      } else if (cmd === 'loop' && startSec !== undefined && endSec !== undefined && endSec > startSec) {
        state.setSelection({ start: startSec, end: endSec });
        state.setLoopRange(startSec, endSec);
        if (!state.loop) state.setLoop(true);
        transportExecuted += 1;
      } else if (cmd === 'select_range' && startSec !== undefined && endSec !== undefined && endSec > startSec) {
        state.setSelection({ start: startSec, end: endSec });
        if (typeof act.trackId === 'string' && act.trackId) {
          state.setSelectedTrackId(act.trackId);
        }
        transportExecuted += 1;
      }
      continue;
    }

    if (type === 'stage_graph') {
      if (typeof act.title === 'string' && act.title.trim()) stageTitle = act.title.trim();
      if (typeof act.rationale === 'string' && act.rationale.trim()) stageRationale = act.rationale.trim();
      if (typeof act.compensationDb === 'number' && Number.isFinite(act.compensationDb)) {
        compensationDb = act.compensationDb;
      }
      if (typeof act.targetLufs === 'number' && Number.isFinite(act.targetLufs)) {
        targetLufs = act.targetLufs;
      }
      continue;
    }

    if (type === 'prepare_edit') {
      const rawTask = String(act.task ?? 'edit').toLowerCase();
      const task: PreparedEdit['task'] =
        rawTask === 'layer' ||
        rawTask === 'extend' ||
        rawTask === 'accompany' ||
        rawTask === 'remix' ||
        rawTask === 'extract' ||
        rawTask === 'isolate'
          ? rawTask
          : 'edit';
      const hasStart = typeof act.startSec === 'number' && Number.isFinite(act.startSec);
      const hasEnd = typeof act.endSec === 'number' && Number.isFinite(act.endSec);
      const startSec = hasStart ? Math.max(0, act.startSec as number) : undefined;
      const endSec =
        startSec !== undefined && hasEnd && (act.endSec as number) > startSec
          ? (act.endSec as number)
          : undefined;
      const rawTier = String(act.qualityTier ?? 'balanced').toLowerCase();
      const qualityTier: PreparedEdit['qualityTier'] =
        rawTier === 'master' ? 'master' : rawTier === 'fast' ? 'fast' : 'balanced';
      const rawSep = String(act.separatorMode ?? '').toLowerCase();
      const separatorMode: PreparedSeparatorMode | undefined =
        rawSep === '6stem' || rawSep === 'drum_kit' || rawSep === 'dereverb' || rawSep === 'debleed'
          ? rawSep
          : task === 'isolate'
            ? '6stem'
            : undefined;

      const trackName = typeof act.trackName === 'string' && act.trackName.trim() ? act.trackName.trim() : undefined;
      const explicitTrackId = typeof act.trackId === 'string' && act.trackId.trim() ? act.trackId.trim() : undefined;
      const matchedTrack =
        explicitTrackId
          ? state.tracks.find((t) => t.id === explicitTrackId)
          : trackName
            ? state.tracks.find((t) => t.name.toLowerCase() === trackName.toLowerCase())
            : undefined;

      const estimatedCredits =
        typeof act.estimatedCredits === 'number' && Number.isFinite(act.estimatedCredits)
          ? act.estimatedCredits
          : undefined;
      const priceUsd =
        typeof act.priceUsd === 'number' && Number.isFinite(act.priceUsd)
          ? act.priceUsd
          : undefined;

      const draft: PreparedEdit = {
        task,
        ...(startSec !== undefined && endSec !== undefined ? { startSec, endSec } : {}),
        prompt: typeof act.prompt === 'string' ? act.prompt.trim() : '',
        ...(trackName ? { trackName } : {}),
        ...(matchedTrack ? { trackId: matchedTrack.id } : explicitTrackId ? { trackId: explicitTrackId } : {}),
        qualityTier,
        ...(separatorMode ? { separatorMode } : {}),
        ...(estimatedCredits !== undefined ? { estimatedCredits } : {}),
        ...(priceUsd !== undefined ? { priceUsd } : {}),
        requiresConfirmation: true,
      };
      preparedEdit = draft;

      if (draft.startSec !== undefined && draft.endSec !== undefined) {
        state.setSelection({ start: draft.startSec, end: draft.endSec });
      } else if (draft.task === 'extract' || draft.task === 'isolate') {
        state.setSelection(null);
      }
      if (draft.trackId) {
        state.setSelectedTrackId(draft.trackId);
      }
      opts?.onPrepareEdit?.(draft);
    }
  }

  return {
    stagedOps: liveActionsToStagedOps(actions),
    ...(stageTitle ? { stageTitle } : {}),
    ...(stageRationale ? { stageRationale } : {}),
    compensationDb,
    ...(targetLufs !== undefined ? { targetLufs } : {}),
    preparedEdit,
    transportExecuted,
  };
}

/**
 * Strips UI-only staging fields so an operation strictly conforms to the backend turn/audit schema.
 */
export function sanitizeOperationForApi(op: StagedOp): Record<string, unknown> {
  const base: Record<string, unknown> = {
    op: op.op,
    ...(op.label ? { label: op.label.slice(0, 64) } : {}),
    ...(op.summary ? { summary: op.summary.slice(0, 200) } : {}),
  };

  if (op.op === 'add_device') {
    return {
      ...base,
      trackId: op.trackId || 'master',
      device: op.device || 'eq',
      ...(typeof op.slot === 'number' ? { slot: clamp(Math.round(op.slot), 0, 16) } : {}),
      ...(op.preset ? { preset: op.preset.slice(0, 64) } : {}),
      ...(op.params ? { params: op.params } : {}),
    };
  }
  if (op.op === 'set_device_param') {
    return {
      ...base,
      trackId: op.trackId || 'master',
      ...(op.deviceId ? { deviceId: op.deviceId } : {}),
      device: op.device || 'eq',
      ...(op.params ? { params: op.params } : {}),
      ...(op.bands?.length ? { bands: op.bands.slice(0, 8) } : {}),
    };
  }
  if (op.op === 'set_mixer') {
    return {
      ...base,
      trackId: op.trackId || 'master',
      ...(typeof op.volumeDb === 'number' ? { volumeDb: clamp(op.volumeDb, -60, 12) } : {}),
      ...(typeof op.trimDb === 'number' ? { trimDb: clamp(op.trimDb, -24, 24) } : {}),
      ...(typeof op.pan === 'number' ? { pan: clamp(op.pan, -1, 1) } : {}),
      ...(typeof op.width === 'number' ? { width: clamp(op.width, 0, 2) } : {}),
      ...(typeof op.hpfHz === 'number' ? { hpfHz: clamp(op.hpfHz, 20, 500) } : {}),
      ...(typeof op.mute === 'boolean' ? { mute: op.mute } : {}),
      ...(typeof op.solo === 'boolean' ? { solo: op.solo } : {}),
      ...(typeof op.polarity === 'boolean' ? { polarity: op.polarity } : {}),
      ...(typeof op.mono === 'boolean' ? { mono: op.mono } : {}),
      ...(typeof op.sendA === 'number' ? { sendA: clamp(op.sendA, 0, 1) } : {}),
      ...(typeof op.sendB === 'number' ? { sendB: clamp(op.sendB, 0, 1) } : {}),
      ...(op.sidechainSource !== undefined ? { sidechainSource: op.sidechainSource } : {}),
    };
  }
  if (op.op === 'set_bus_routing') {
    return {
      ...base,
      trackId: op.trackId || 'master',
      ...(op.groupId !== undefined
        ? { groupId: op.groupId && VALID_GROUP_BUSES.has(op.groupId) ? op.groupId : null }
        : {}),
      ...(typeof op.sendA === 'number' ? { sendA: clamp(op.sendA, 0, 1) } : {}),
      ...(typeof op.sendB === 'number' ? { sendB: clamp(op.sendB, 0, 1) } : {}),
      ...(op.sidechainSource !== undefined ? { sidechainSource: op.sidechainSource } : {}),
    };
  }
  if (op.op === 'set_wclap_device') {
    return {
      ...base,
      trackId: op.trackId || 'master',
      pluginId: resolveWclapPluginId(op.pluginId || ''),
      ...(typeof op.slot === 'number' ? { slot: clamp(Math.round(op.slot), 0, 16) } : {}),
      ...(typeof op.bypass === 'boolean' ? { bypass: op.bypass } : {}),
      ...(op.params ? { params: op.params } : {}),
    };
  }
  if (op.op === 'set_wclap_param') {
    return {
      ...base,
      trackId: op.trackId || 'master',
      pluginId: resolveWclapPluginId(op.pluginId || ''),
      ...(op.deviceId ? { deviceId: op.deviceId } : {}),
      params: op.params ?? {},
    };
  }
  if (op.op === 'set_tempo_map') {
    return {
      ...base,
      points: (op.points ?? []).slice(0, 64),
    };
  }
  if (op.op === 'set_vca') {
    return {
      ...base,
      vcaId: op.vcaId || 'vca-1',
      ...(op.name ? { name: op.name.slice(0, 64) } : {}),
      ...(typeof op.gainDb === 'number' ? { gainDb: clamp(op.gainDb, -60, 6) } : {}),
      ...(typeof op.mute === 'boolean' ? { mute: op.mute } : {}),
      ...(typeof op.solo === 'boolean' ? { solo: op.solo } : {}),
      ...(Array.isArray(op.memberTrackIds) ? { memberTrackIds: op.memberTrackIds.slice(0, 32) } : {}),
    };
  }
  if (op.op === 'set_aux_bus') {
    return {
      ...base,
      trackId: op.trackId || 'master',
      auxId: op.auxId || 'aux-1',
      ...(typeof op.sendLevel === 'number' ? { sendLevel: clamp(op.sendLevel, 0, 1) } : {}),
      ...(typeof op.preFader === 'boolean' ? { preFader: op.preFader } : {}),
      ...(typeof op.soloSafe === 'boolean' ? { soloSafe: op.soloSafe } : {}),
      ...(typeof op.returnGainDb === 'number' ? { returnGainDb: clamp(op.returnGainDb, -60, 12) } : {}),
    };
  }
  if (op.op === 'set_control_room') {
    const apiRefSource =
      op.refSource === 'refA' || op.refSource === 'refB' ? 'ref' : op.refSource;
    return {
      ...base,
      ...(typeof op.monitorLevelDb === 'number' ? { monitorLevelDb: clamp(op.monitorLevelDb, -60, 6) } : {}),
      ...(typeof op.dimEnabled === 'boolean' ? { dimEnabled: op.dimEnabled } : {}),
      ...(typeof op.dimDb === 'number' ? { dimDb: clamp(op.dimDb, -30, -3) } : {}),
      ...(typeof op.monoCheck === 'boolean' ? { monoCheck: op.monoCheck } : {}),
      ...(apiRefSource ? { refSource: apiRefSource } : {}),
      ...(op.calibrationProfile ? { calibrationProfile: op.calibrationProfile } : {}),
    };
  }
  if (op.op === 'add_automation') {
    return {
      ...base,
      trackId: op.trackId || 'master',
      parameter: op.parameter || 'volume',
      mode: op.mode === 'absolute' ? 'absolute' : 'trim',
      points: (op.points ?? []).slice(0, 64),
    };
  }
  if (op.op === 'set_spatial') {
    return {
      ...base,
      trackId: op.trackId || 'master',
      ...(typeof op.azimuthDeg === 'number' ? { azimuthDeg: clamp(op.azimuthDeg, -180, 180) } : {}),
      ...(typeof op.elevationDeg === 'number' ? { elevationDeg: clamp(op.elevationDeg, -90, 90) } : {}),
      ...(typeof op.distance === 'number' ? { distance: clamp(op.distance, 0.2, 10) } : {}),
      ...(typeof op.spread === 'number' ? { spread: clamp(op.spread, 0, 1) } : {}),
      ...(typeof op.roomSize === 'number' ? { roomSize: clamp(op.roomSize, 0, 1) } : {}),
      ...(typeof op.binaural === 'boolean' ? { binaural: op.binaural } : {}),
    };
  }
  if (op.op === 'set_master_eq') {
    return {
      ...base,
      ...(typeof op.linearPhase === 'boolean' ? { linearPhase: op.linearPhase } : {}),
      bands: (op.bands ?? []).slice(0, 8),
    };
  }
  return {
    ...base,
    ...(op.preset === 'STR' || op.preset === 'CLB' || op.preset === 'BRC' || op.preset === 'CUSTOM'
      ? { preset: op.preset }
      : {}),
    targetLufs: clamp(op.targetLufs ?? -14, -26, -6),
    ceilingDbtp: clamp(op.ceilingDbtp ?? -1.0, -3, -0.1),
    ...(typeof op.makeupGainDb === 'number' ? { makeupGainDb: clamp(op.makeupGainDb, -18, 18) } : {}),
    autoLevelPreview: op.autoLevelPreview !== false,
  };
}

/**
 * Builds the Stage-1 `POST /api/editor/assistant` payload with live track/bus/32-band masking telemetry,
 * active branch context, and stateful prior applied turns (max 8).
 */
export function buildAssistantPayload(opts?: {
  branchId?: string;
  priorTurns?: readonly PriorTurnRecord[];
}) {
  const state = useDawStore.getState();
  const tele = dspHost.getTelemetry();
  const erbAll = dspHost.getAllTrackErbMasking();

  const spectrum = Array.from(tele.fftBins, (v) =>
    Number.isFinite(v) ? Math.max(-120, Math.min(24, Math.round(v * 10) / 10)) : -96,
  );
  const hasLiveMaster = Number.isFinite(tele.lufsIntegrated) && tele.lufsIntegrated > -69;
  const master = hasLiveMaster
    ? {
        lufsI: Math.max(-70, Math.min(0, Math.round(tele.lufsIntegrated * 10) / 10)),
        ...(Number.isFinite(tele.lufsShortTerm) && tele.lufsShortTerm > -69
          ? { lufsS: Math.max(-70, Math.min(0, Math.round(tele.lufsShortTerm * 10) / 10)) }
          : {}),
        ...(Number.isFinite(tele.lufsMomentary) && tele.lufsMomentary > -69
          ? { lufsM: Math.max(-70, Math.min(0, Math.round(tele.lufsMomentary * 10) / 10)) }
          : {}),
        ...(Number.isFinite(tele.lra) && tele.lra >= 0 ? { lra: Math.min(30, Math.round(tele.lra * 10) / 10) } : {}),
        ...(Number.isFinite(tele.truePeakMax) && tele.truePeakMax > -70
          ? { truePeakDbtp: Math.max(-70, Math.min(12, Math.round(tele.truePeakMax * 10) / 10)) }
          : {}),
        correlation: Math.max(-1, Math.min(1, Math.round((tele.phase || 0) * 100) / 100)),
        width: clamp(state.tracks.find((t) => t.id === 'master')?.bus?.width ?? 1, 0, 2),
        ...(spectrum.length >= 8 ? { spectrum: spectrum.slice(0, 512) } : {}),
      }
    : null;

  const trackTelemetry = state.tracks
    .filter((t) => t.id !== 'master' && t.mounted !== false)
    .flatMap((t) => {
      const m = tele.trackMeters[t.id];
      const erb32 = erbAll[t.id];
      const hasErb = Boolean(erb32 && erb32.length >= 8 && erb32.some((v) => Number.isFinite(v) && v > -90));
      const hasMeter = Boolean(
        m &&
          Number.isFinite(m.peakDb) &&
          m.peakDb > -70 &&
          Number.isFinite(m.rmsDb) &&
          m.rmsDb > -70,
      );
      if (!hasMeter && !hasErb) return [];

      const erbSpectrum = hasErb
        ? Array.from(erb32!, (v) => (Number.isFinite(v) ? Math.round(clamp(v, -120, 24) * 10) / 10 : -96))
        : undefined;
      const erbBands = hasErb ? downsample32To8Bands(erb32!) : undefined;
      const derivedRms = erbBands
        ? Math.round((erbBands.reduce((s, v) => s + v, 0) / erbBands.length) * 10) / 10
        : -24;
      const rmsDb = hasMeter ? clamp(m!.rmsDb, -70, 6) : clamp(derivedRms, -70, 6);
      const peakDb = hasMeter ? clamp(m!.peakDb, -70, 12) : clamp(rmsDb + 6, -70, 12);

      return [
        {
          id: t.id,
          name: t.name,
          role: toBackendRole(t),
          lufsI: clamp(rmsDb, -70, 0),
          peakDbfs: peakDb,
          rmsDbfs: rmsDb,
          pan: t.pan ?? 0,
          volumeDb: linearToDb(t.mixer?.volume ?? t.volume ?? 1),
          muted: Boolean(t.muted || t.mixer?.muted),
          solo: Boolean(t.solo || t.mixer?.solo),
          ...(erbBands ? { bands: erbBands } : {}),
          ...(erbSpectrum && erbSpectrum.length === 32 ? { erb32: erbSpectrum } : {}),
        },
      ];
    });

  const sessionTracks = state.tracks.map((t) => ({
    id: t.id,
    name: t.name,
    type: t.type,
    role: toBackendRole(t),
    volumeDb: linearToDb(t.mixer?.volume ?? t.volume ?? 1),
    pan: t.pan ?? 0,
    ...(t.bus
      ? {
          width: clamp(t.bus.width, 0, 2),
          trimDb: clamp(t.bus.trimDb, -24, 24),
          hpfHz: clamp(t.bus.hpfHz || 20, 20, 500),
        }
      : {}),
    muted: Boolean(t.muted || t.mixer?.muted),
    solo: Boolean(t.solo || t.mixer?.solo),
    devices: filterAssistantDevices(t.devices).map((d) => ({
      id: d.id,
      device: serializeDeviceKind(d),
      ...(d.pluginId ? { pluginId: d.pluginId } : {}),
      enabled: d.enabled && !d.bypassed,
      preset: d.preset,
      params: d.params,
    })),
  }));

  const activeDevices = state.tracks.flatMap((t) =>
    filterAssistantDevices(t.devices).map((d) => ({
      id: d.id,
      trackId: t.id,
      device: serializeDeviceKind(d),
      ...(d.pluginId ? { pluginId: d.pluginId } : {}),
      enabled: d.enabled && !d.bypassed,
      preset: d.preset,
      params: d.params,
    })),
  );

  const trimmedPrior = (opts?.priorTurns ?? []).slice(-MAX_PRIOR_TURNS);
  const cleanBranch = opts?.branchId?.trim();

  return {
    songId: state.songId || undefined,
    ...(cleanBranch ? { branchId: cleanBranch } : {}),
    bpm: state.bpm || 120,
    keyScale: state.keyScale || undefined,
    timeSignature: `${state.timeSignature[0]}/${state.timeSignature[1]}`,
    playhead: dspHost.getPlayhead() || state.playhead || 0,
    selection: state.selection
      ? { start: state.selection.start, end: state.selection.end, trackId: state.selectedTrackId }
      : undefined,
    targetLufs: state.matchTargetLufs ?? -14,
    tracks: sessionTracks,
    activeDevices,
    ...(trimmedPrior.length > 0 ? { priorTurns: trimmedPrior } : {}),
    ...(master ? { meterSnapshot: { master, tracks: trackTelemetry } } : {}),
  };
}

interface LocalScanTrackTelemetry {
  id: string;
  name: string;
  role: string;
  lufsI: number;
  peakDbfs: number;
  rmsDbfs: number;
  pan: number;
  volumeDb: number;
  muted: boolean;
  solo: boolean;
  correlation?: number;
  bands?: number[];
}

interface LocalScanSnapshot {
  master: {
    lufsI: number;
    truePeakDbtp?: number;
    correlation?: number;
    width?: number;
    bands?: number[];
  };
  tracks: LocalScanTrackTelemetry[];
}

const LOCAL_ROLE_PRIORITY: Readonly<Record<string, number>> = {
  vocals: 100,
  drums: 85,
  bass: 80,
  keys: 60,
  guitar: 60,
  synth: 58,
  other: 45,
  fx: 40,
};

const LOCAL_ROLE_CRITICAL_BANDS: Readonly<Record<string, readonly number[]>> = {
  vocals: [2, 3, 4, 5],
  drums: [0, 1, 5, 6],
  bass: [0, 1, 2],
  keys: [2, 3, 4],
  guitar: [2, 3, 4, 5],
  synth: [2, 3, 4, 5],
  fx: [4, 5, 6],
  other: [2, 3, 4],
};

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

function ltas31To8Bands(ltas31Db: readonly number[]): number[] {
  return EQ8_BAND_SPECS.map((spec) => {
    let power = 0;
    let count = 0;
    for (let i = 0; i < Math.min(ltas31Db.length, LTAS_31_CENTERS_HZ.length); i++) {
      const hz = LTAS_31_CENTERS_HZ[i];
      if (hz >= spec.rangeHz[0] && hz <= spec.rangeHz[1]) {
        const db = clamp(ltas31Db[i], -96, 12);
        power += Math.pow(10, db / 10);
        count++;
      }
    }
    const mean = count > 0 ? power / count : 1e-9;
    return round1(clamp(10 * Math.log10(Math.max(mean, 1e-10)), -96, 12));
  });
}

function analyzeLocalMixSnapshot(
  snapshot: LocalScanSnapshot,
  targetLufs: number,
): {
  summary: string;
  stagedOps: StagedOp[];
  loudnessMatch: {
    targetLufs: number;
    measuredLufs: number;
    abCompensationDb: number;
    deltaLufs: number;
  };
} {
  const activeTracks = snapshot.tracks.filter((t) => !t.muted);
  const soloTracks = activeTracks.filter((t) => t.solo);
  const evaluatedTracks = soloTracks.length > 0 ? soloTracks : activeTracks;

  const masterPeak =
    typeof snapshot.master.truePeakDbtp === 'number' && Number.isFinite(snapshot.master.truePeakDbtp)
      ? snapshot.master.truePeakDbtp
      : round1(snapshot.master.lufsI + 6);
  const lufsDeltaDb = round1(targetLufs - snapshot.master.lufsI);

  const enriched = evaluatedTracks.map((track) => {
    const validBands =
      Array.isArray(track.bands) && track.bands.length === 8 && Math.max(...track.bands) > -85
        ? track.bands
        : null;
    return {
      track,
      role: VALID_ROLES.has(track.role) ? track.role : 'other',
      bands: validBands,
    };
  });

  const masking: Array<{
    primaryTrackId: string;
    primaryName: string;
    maskerTrackId: string;
    maskerName: string;
    bandIndex: number;
    centerHz: number;
    freqRangeHz: readonly [number, number];
    overlapDb: number;
    suggestedCutDb: number;
    suggestedQ: number;
  }> = [];

  for (let i = 0; i < enriched.length; i++) {
    for (let j = i + 1; j < enriched.length; j++) {
      const a = enriched[i];
      const b = enriched[j];
      if (!a.bands || !b.bands) continue;
      const prioA = LOCAL_ROLE_PRIORITY[a.role] ?? 45;
      const prioB = LOCAL_ROLE_PRIORITY[b.role] ?? 45;
      const primary = prioA >= prioB ? a : b;
      const masker = primary === a ? b : a;
      const criticalBands = LOCAL_ROLE_CRITICAL_BANDS[primary.role] ?? [2, 3, 4];

      for (const bandIdx of criticalBands) {
        const pDb = primary.bands![bandIdx];
        const mDb = masker.bands![bandIdx];
        if (pDb < -48 || mDb < -48) continue;
        const marginDb = primary.role === 'vocals' ? 3.0 : 2.0;
        const overlapDb = round1(mDb - (pDb - marginDb));
        if (overlapDb < 0.8) continue;
        const spec = EQ8_BAND_SPECS[bandIdx];
        const suggestedCutDb = -round1(clamp(overlapDb * 0.65, 1.0, 5.5));
        const suggestedQ = bandIdx <= 1 ? 1.4 : 2.2;
        masking.push({
          primaryTrackId: primary.track.id,
          primaryName: primary.track.name,
          maskerTrackId: masker.track.id,
          maskerName: masker.track.name,
          bandIndex: bandIdx,
          centerHz: spec.freq,
          freqRangeHz: spec.rangeHz,
          overlapDb,
          suggestedCutDb,
          suggestedQ,
        });
      }
    }
  }

  masking.sort((a, b) => b.overlapDb - a.overlapDb);
  const topMasking = masking.slice(0, 8);
  const stagedOps: StagedOp[] = [];

  for (const item of enriched) {
    const { track, role, bands } = item;
    const targetHeadroomDb = role === 'drums' ? 3.5 : 4.5;
    let recommendedTrimDb = 0;
    let recommendedHpfHz: number | null = null;

    if (track.peakDbfs > -targetHeadroomDb + 1.5) {
      recommendedTrimDb = round1(-targetHeadroomDb - track.peakDbfs);
    }

    if (bands && role !== 'bass' && role !== 'drums') {
      const subDb = bands[0];
      const midRefDb = (bands[2] + bands[3] + bands[4]) / 3;
      if (subDb > -38 && subDb > midRefDb - 14) {
        recommendedHpfHz = role === 'vocals' ? 95 : 85;
      }
    }

    if (recommendedTrimDb <= -1.0 || recommendedHpfHz !== null) {
      const parts: string[] = [];
      if (recommendedHpfHz !== null) parts.push(`HPF ${recommendedHpfHz} Hz`);
      if (recommendedTrimDb <= -1.0) parts.push(`Trim ${recommendedTrimDb} dB`);
      const tag = track.name.trim().toUpperCase().slice(0, 12);
      stagedOps.push({
        op: 'set_mixer',
        trackId: track.id,
        ...(recommendedTrimDb <= -1.0 ? { trimDb: recommendedTrimDb } : {}),
        ...(recommendedHpfHz !== null ? { hpfHz: recommendedHpfHz } : {}),
        label: `${tag} · CHANNEL STRIP`,
        summary: parts.join(' · '),
        staged: true,
      });
    }
  }

  for (const m of topMasking.slice(0, 3)) {
    const maskerTag = m.maskerName.trim().toUpperCase().slice(0, 12);
    const primaryTag = m.primaryName.trim().toUpperCase().slice(0, 12);
    stagedOps.push({
      op: 'set_device_param',
      trackId: m.maskerTrackId,
      device: 'eq',
      bands: [
        {
          index: m.bandIndex,
          id: EQ8_BAND_SPECS[m.bandIndex].id,
          freqHz: m.centerHz,
          gainDb: round1(m.suggestedCutDb * 0.5),
          q: m.suggestedQ,
          type: 'bell',
          dynamicDb: round1(m.suggestedCutDb * 0.5),
          sidechainTrackId: m.primaryTrackId,
        },
      ],
      label: `${maskerTag} · DYNAMIC DUCK`,
      summary: `Sidechain ${m.suggestedCutDb} dB @ ${m.centerHz >= 1000 ? `${round1(m.centerHz / 1000)} kHz` : `${m.centerHz} Hz`} keyed from ${primaryTag}`,
      staged: true,
    });
  }

  if (typeof snapshot.master.correlation === 'number' && snapshot.master.correlation < 0.15) {
    const curWidth = typeof snapshot.master.width === 'number' ? snapshot.master.width : 1;
    const nextWidth = round1(clamp(curWidth * 0.8, 0.5, 1.0));
    stagedOps.push({
      op: 'set_mixer',
      trackId: 'master',
      width: nextWidth,
      label: 'MASTER · PHASE FOCUS',
      summary: `Correlation ${snapshot.master.correlation.toFixed(2)} · Width ${Math.round(nextWidth * 100)}%`,
      staged: true,
    });
  }

  if (Math.abs(lufsDeltaDb) >= 1.0 || masterPeak > -0.8) {
    const ceilingDbtp = targetLufs <= -20 ? -2.0 : targetLufs >= -10 ? -0.3 : -1.0;
    stagedOps.push({
      op: 'match_lufs',
      targetLufs,
      ceilingDbtp,
      makeupGainDb: round1(clamp(lufsDeltaDb, -12, 12)),
      autoLevelPreview: true,
      label: 'MASTER · LUFS MATCH',
      summary: `Target ${targetLufs.toFixed(1)} LUFS · Ceiling ${ceilingDbtp.toFixed(1)} dBTP · Offset ${lufsDeltaDb >= 0 ? '+' : ''}${lufsDeltaDb.toFixed(1)} dB`,
      staged: true,
    });
  }

  const tracksWithBands = enriched.filter((e) => e.bands !== null).length;
  const summaryParts: string[] = [];
  if (topMasking.length > 0) {
    const top = topMasking[0];
    summaryParts.push(
      `Measured +${top.overlapDb} dB overlap at ${top.freqRangeHz[0]}–${top.freqRangeHz[1]} Hz between ${top.primaryName} & ${top.maskerName}`,
    );
  } else if (tracksWithBands >= 2) {
    summaryParts.push(`Clean stem separation across ${tracksWithBands} measured tracks`);
  } else if (evaluatedTracks.length > 0) {
    summaryParts.push(`Measured loudness & headroom across ${evaluatedTracks.length} active tracks`);
  } else {
    summaryParts.push('Measured master loudness & stereo balance');
  }
  summaryParts.push(
    `Master at ${round1(snapshot.master.lufsI)} LUFS / ${round1(masterPeak)} dBTP (target ${targetLufs.toFixed(1)} LUFS)`,
  );

  return {
    summary: `${summaryParts.join('. ')}.`,
    stagedOps,
    loudnessMatch: {
      targetLufs,
      measuredLufs: round1(snapshot.master.lufsI),
      abCompensationDb: round1(-lufsDeltaDb),
      deltaLufs: 0.0,
    },
  };
}

async function measureOfflineSnapshot(): Promise<LocalScanSnapshot | null> {
  const state = useDawStore.getState();
  const totalDur = Math.max(1, state.duration || 30);
  const startSec = clamp(state.selection?.start ?? 0, 0, Math.max(0, totalDur - 1));
  const endSec = clamp(state.selection?.end ?? Math.min(totalDur, startSec + 12), startSec + 1, totalDur);
  const audibleTrackIds = state.tracks
    .filter((t) => t.mounted !== false && !(t.muted || t.mixer?.muted) && t.clips.length > 0)
    .map((t) => t.id);

  let masterLeft: Float32Array | null = null;
  let masterRight: Float32Array | null = null;
  let masterSr = 48000;

  if (audibleTrackIds.length > 0) {
    try {
      const wavBlob = await dawEngine.render(audibleTrackIds, endSec, false, startSec);
      const parsed = parseWav(await wavBlob.arrayBuffer(), { strict: false });
      if (parsed && parsed.totalFrames > 0) {
        masterSr = parsed.sampleRate;
        masterLeft = new Float32Array(parsed.totalFrames);
        masterRight = new Float32Array(parsed.totalFrames);
        for (let i = 0; i < parsed.totalFrames; i++) {
          masterLeft[i] = parsed.readSample(i, 0);
          masterRight[i] = parsed.readSample(i, parsed.channels > 1 ? 1 : 0);
        }
      }
    } catch (renderErr) {
      console.warn('[assistant] Offline master render skipped for local scan, reading clip buffer:', renderErr);
    }
  }

  if (!masterLeft || !masterRight) {
    const masterTrack = state.tracks.find((t) => t.id === 'master') ?? state.tracks[0];
    const masterClip = masterTrack?.clips[0];
    const masterBuf =
      masterTrack && masterClip ? dawEngine.getClipAudioBuffer(masterTrack.id, masterClip.id) : undefined;
    if (!masterBuf || masterBuf.length === 0) return null;
    masterSr = masterBuf.sampleRate || 48000;
    masterLeft = masterBuf.getChannelData(0);
    masterRight = masterBuf.numberOfChannels > 1 ? masterBuf.getChannelData(1) : masterLeft;
  }

  const masterMeasured = await measureLoudness([masterLeft, masterRight], masterSr);
  const masterMetrics = analyzeReferenceMetrics(masterLeft, masterRight, masterSr, {
    lufsI: Number.isFinite(masterMeasured.lufsIntegrated) ? masterMeasured.lufsIntegrated : undefined,
    truePeakDbtp: Number.isFinite(masterMeasured.truePeakDbTp) ? masterMeasured.truePeakDbTp : undefined,
  });
  if (!Number.isFinite(masterMetrics.lufsI) || masterMetrics.lufsI <= -69) {
    return null;
  }

  const trackSnapshots: LocalScanTrackTelemetry[] = [];

  for (const t of state.tracks) {
    if (t.id === 'master' || t.mounted === false) continue;
    const clip = t.clips[0];
    const buf = clip ? dawEngine.getClipAudioBuffer(t.id, clip.id) : undefined;
    if (!buf || buf.length === 0) continue;
    const l = buf.getChannelData(0);
    const r = buf.numberOfChannels > 1 ? buf.getChannelData(1) : l;
    const measured = await measureLoudness([l, r], buf.sampleRate);
    const metrics = analyzeReferenceMetrics(l, r, buf.sampleRate, {
      lufsI: Number.isFinite(measured.lufsIntegrated) ? measured.lufsIntegrated : undefined,
      truePeakDbtp: Number.isFinite(measured.truePeakDbTp) ? measured.truePeakDbTp : undefined,
    });
    if (!Number.isFinite(metrics.lufsI) || metrics.lufsI <= -69) continue;
    trackSnapshots.push({
      id: t.id,
      name: t.name,
      role: toBackendRole(t),
      lufsI: clamp(round1(metrics.lufsI), -70, 0),
      peakDbfs: clamp(round1(metrics.truePeakDbtp), -70, 12),
      rmsDbfs: clamp(round1(metrics.rmsDb), -70, 6),
      pan: t.pan ?? 0,
      volumeDb: linearToDb(t.mixer?.volume ?? t.volume ?? 1),
      muted: Boolean(t.muted || t.mixer?.muted),
      solo: Boolean(t.solo || t.mixer?.solo),
      correlation: metrics.correlation,
      bands: ltas31To8Bands(metrics.ltas31Db),
    });
  }

  return {
    master: {
      lufsI: clamp(round1(masterMetrics.lufsI), -70, 0),
      truePeakDbtp: clamp(round1(masterMetrics.truePeakDbtp), -70, 12),
      correlation: masterMetrics.correlation,
      width: clamp(state.tracks.find((t) => t.id === 'master')?.bus?.width ?? 1, 0, 2),
      bands: ltas31To8Bands(masterMetrics.ltas31Db),
    },
    tracks: trackSnapshots,
  };
}

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/**
 * Builds an immutable staged "B" `SessionState` incorporating every proposed Copilot edit
 * (devices, faders, buses, sends, VCAs, tempo, automation, spatial, and control room)
 * without mutating the live Zustand store.
 */
export function buildAuditStateOverride(
  state: ReturnType<typeof useDawStore.getState>,
  operations: readonly StagedOp[],
): SessionState {
  const computed = computeNextStateForOps(operations, state);
  const vcaMemberMap = new Map<string, number>();
  for (const vca of computed.vcaUpdates) {
    for (const memberId of vca.memberTrackIds ?? []) {
      vcaMemberMap.set(memberId, vca.vcaIdx);
    }
  }
  const sendsByTrack = new Map<string, SendSlot[]>();
  const soloSafeByTrack = new Map<string, boolean>();
  for (const aux of computed.auxUpdates) {
    if (aux.sendLevel !== undefined) {
      const prev = sendsByTrack.get(aux.trackId) ?? [];
      const nextSlot: SendSlot = {
        auxIdx: aux.auxIdx,
        gain: aux.sendLevel,
        tap: aux.preFader ? 'pre-fader' : 'post-fader',
      };
      sendsByTrack.set(aux.trackId, [
        ...prev.filter((s) => s.auxIdx !== aux.auxIdx),
        nextSlot,
      ]);
    }
    if (aux.soloSafe !== undefined) {
      soloSafeByTrack.set(aux.trackId, aux.soloSafe);
    }
  }

  const baseTracks: DAWTrack[] = [...state.tracks];
  for (const groupId of computed.materializedGroupIds) {
    if (!baseTracks.some((t) => t.id === groupId)) {
      baseTracks.push(createMaterializedGroupBusTrack(groupId));
    }
  }

  const nextAuxBuses: Record<number, string> = { ...(state.auxBuses ?? {}) };
  for (const aux of computed.auxUpdates) {
    if (aux.auxIdx >= 2) {
      const existingAuxId = nextAuxBuses[aux.auxIdx] ?? `aux-${aux.auxIdx}`;
      nextAuxBuses[aux.auxIdx] = existingAuxId;
      if (!baseTracks.some((t) => t.id === existingAuxId)) {
        baseTracks.push({
          id: existingAuxId,
          name: `Aux ${aux.auxIdx + 1}`,
          type: 'aux',
          color: 'var(--cyan)',
          volume: aux.returnGainDb !== undefined ? dbToLinear(aux.returnGainDb) : 1.0,
          pan: 0,
          muted: false,
          solo: false,
          mixer: {
            volume: aux.returnGainDb !== undefined ? dbToLinear(aux.returnGainDb) : 1.0,
            pan: 0,
            muted: false,
            solo: false,
          },
          fx: structuredClone(DEFAULT_FX),
          devices: [],
          bus: { ...createDefaultBus(), outBus: 'master', soloSafe: aux.soloSafe ?? true },
          spatial: createDefaultSpatial(),
          clips: [],
          mounted: true,
        });
      }
    }
  }

  const nextTracks: DAWTrack[] = baseTracks.map((t) => {
    const nextDev = computed.trackDevices.get(t.id);
    const nextBusRaw = computed.trackBuses.get(t.id);
    const nextMix = computed.trackMixers.get(t.id);
    const nextSp = computed.trackSpatials.get(t.id);
    const vcaIdx = vcaMemberMap.get(t.id);
    const extraSends = sendsByTrack.get(t.id);
    const soloSafe = soloSafeByTrack.get(t.id);
    if (
      !nextDev &&
      !nextBusRaw &&
      !nextMix &&
      !nextSp &&
      vcaIdx === undefined &&
      !extraSends &&
      soloSafe === undefined
    ) {
      return t;
    }
    let mergedBus: Bus | undefined = nextBusRaw
      ? { ...DEFAULT_BUS, ...(t.bus ?? {}), ...nextBusRaw }
      : t.bus
        ? { ...DEFAULT_BUS, ...t.bus }
        : undefined;
    if (vcaIdx !== undefined || extraSends || soloSafe !== undefined) {
      const baseBus: Bus = mergedBus ?? { ...DEFAULT_BUS };
      const existingSends = Array.isArray(baseBus.sends) ? [...baseBus.sends] : [];
      const mergedSends = extraSends
        ? [
            ...existingSends.filter((s) => !extraSends.some((ns) => ns.auxIdx === s.auxIdx)),
            ...extraSends,
          ]
        : existingSends;
      mergedBus = {
        ...baseBus,
        ...(vcaIdx !== undefined ? { vcaIndex: vcaIdx } : {}),
        ...(soloSafe !== undefined ? { soloSafe } : {}),
        ...(extraSends ? { sends: mergedSends } : {}),
      };
    }
    return {
      ...t,
      ...(nextDev ? { devices: nextDev } : {}),
      ...(mergedBus ? { bus: mergedBus } : {}),
      ...(nextMix
        ? {
            volume: nextMix.volume,
            pan: nextMix.pan,
            muted: nextMix.muted,
            solo: nextMix.solo,
            mixer: { ...(t.mixer ?? {}), ...nextMix },
          }
        : {}),
      ...(nextSp ? { spatial: nextSp } : {}),
    };
  });

  const nextAuxReturns: AuxReturns = structuredClone(state.auxReturns);
  for (const aux of computed.auxUpdates) {
    if (aux.returnId === 'a' || aux.returnId === 'b') {
      const ch = nextAuxReturns[aux.returnId];
      if (aux.returnGainDb !== undefined) ch.gainDb = aux.returnGainDb;
      if (aux.soloSafe !== undefined) ch.soloSafe = aux.soloSafe;
    }
  }

  const nextVcaGroups: VcaStrip[] = structuredClone(state.vcaGroups ?? []);
  for (const vca of computed.vcaUpdates) {
    const existing = nextVcaGroups.find((g) => g.index === vca.vcaIdx);
    if (existing) {
      if (vca.name !== undefined) existing.name = vca.name;
      if (vca.gain !== undefined) existing.gain = vca.gain;
      if (vca.muted !== undefined) existing.muted = vca.muted;
      if (vca.solo !== undefined) existing.solo = vca.solo;
    } else {
      nextVcaGroups.push({
        index: vca.vcaIdx,
        name: vca.name || `VCA ${vca.vcaIdx + 1}`,
        gain: vca.gain ?? 1,
        muted: vca.muted ?? false,
        solo: vca.solo ?? false,
      });
    }
  }

  const mergedLanes: AutomationLane[] = [
    ...state.automationLanes.filter(
      (existing) =>
        !computed.automationLanes.some(
          (nl) => nl.trackId === existing.trackId && nl.param === existing.param,
        ),
    ),
    ...computed.automationLanes,
  ];

  const nextControlRoom: ControlRoomState | undefined = computed.controlRoom
    ? { ...state.controlRoom, ...computed.controlRoom }
    : state.controlRoom;

  const nextMeterMap = computed.meterNodes.length > 0 ? computed.meterNodes : state.meterMap;
  const nextTimeSignature: [number, number] =
    computed.meterNodes.length > 0
      ? [computed.meterNodes[0].num, computed.meterNodes[0].den]
      : state.timeSignature;

  return {
    tracks: nextTracks,
    takes: state.takes,
    duration: state.duration,
    bpm: computed.primaryBpm ?? state.bpm,
    timeSignature: nextTimeSignature,
    originals: state.originals,
    sectionEdits: state.sectionEdits,
    selectedTrackId: state.selectedTrackId,
    automationLanes: mergedLanes,
    modRoutes: state.modRoutes,
    auxReturns: nextAuxReturns,
    auxBuses: nextAuxBuses,
    tempoMap: computed.tempoNodes.length > 0 ? computed.tempoNodes : state.tempoMap,
    meterMap: nextMeterMap,
    markers: state.markers,
    vcaGroups: nextVcaGroups,
    modMacros: state.modMacros,
    modSources: state.modSources,
    globalModRoutes: state.globalModRoutes,
    abCompareOriginal: false,
    metronomeEnabled: false,
    dimSolo: computed.dimSolo,
    monoMaster: computed.monoMaster,
    controlRoom: nextControlRoom,
  };
}

/**
 * Renders a short (<= 4 s, <= 3.6 MB) RIFF WAV preview of the staged "B" mix for Stage-2 acoustic audit.
 */
export async function renderAuditPreviewWavBase64(
  planRange?: { startSec: number; endSec: number },
  operations: readonly StagedOp[] = [],
): Promise<string | null> {
  const state = useDawStore.getState();
  const stateOverride = buildAuditStateOverride(state, operations);
  const totalDur = Math.max(1, stateOverride.duration || 30);
  const startSec = clamp(
    planRange?.startSec ?? state.selection?.start ?? dspHost.getPlayhead() ?? 0,
    0,
    Math.max(0, totalDur - 1),
  );
  const endSec = clamp(
    planRange?.endSec ?? state.selection?.end ?? startSec + 4.0,
    startSec + 0.75,
    Math.min(totalDur, startSec + 4.5),
  );

  const hasSeparatedStems = stateOverride.tracks.some(
    (t) =>
      t.id !== 'master' &&
      t.mounted !== false &&
      !(t.muted || t.mixer?.muted) &&
      (t.type === 'stem' || Boolean(t.stemType)),
  );

  const audibleTrackIds = stateOverride.tracks
    .filter((t) => {
      if (t.mounted === false || t.muted || t.mixer?.muted) return false;
      if (t.id === 'master' && hasSeparatedStems) return false;
      const isInstrumentOrBus =
        t.type === 'pianoroll' ||
        t.type === 'sequencer' ||
        t.type === 'strudel' ||
        t.type === 'aux' ||
        t.type === 'bus' ||
        t.kind === 'bus' ||
        Boolean(t.instrumentKind) ||
        (t.samplerZones?.length ?? 0) > 0 ||
        (t.pianoRollNotes?.length ?? 0) > 0 ||
        (t.midiNotes?.length ?? 0) > 0 ||
        (t.sequencerVoices?.length ?? 0) > 0 ||
        (t.drumPattern?.length ?? 0) > 0 ||
        Boolean(t.strudelCode || t.patternCode) ||
        Boolean(
          t.devices?.some(
            (d) => d.enabled && !d.bypassed && (d.kind === 'drums' || d.kind === 'sampler' || d.kind === 'wclap'),
          ),
        );
      return t.clips.length > 0 || isInstrumentOrBus;
    })
    .map((t) => t.id);

  if (audibleTrackIds.length === 0) return null;

  try {
    const wavBlob = await dawEngine.render(audibleTrackIds, endSec, false, startSec, {
      stateOverride,
    });
    const bytes = new Uint8Array(await wavBlob.arrayBuffer());
    if (bytes.byteLength < 44 || bytes.byteLength > MAX_AUDIT_WAV_BYTES) {
      console.warn(
        '[assistant] Rendered audit preview out of bounds, skipping acoustic check:',
        bytes.byteLength,
      );
      return null;
    }
    return uint8ToBase64(bytes);
  } catch (err) {
    console.warn('[assistant] Direct render preview failed, skipping acoustic check:', err);
    return null;
  }
}

/**
 * Triggers the non-blocking Stage-2 psychoacoustic audit (`POST /api/editor/assistant/audit`).
 * Included in the Stage-1 turn's credits (consumes single-use `turnId`, zero extra charge).
 */
export async function requestAssistantAudit(
  params: {
    turnId: string;
    songId?: string;
    previewAudioB64: string;
    plan: StagedPlan;
    operations: readonly StagedOp[];
  },
  signal?: AbortSignal,
): Promise<AuditResult> {
  const res = await api.fetch('/api/editor/assistant/audit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      turnId: params.turnId,
      ...(params.songId ? { songId: params.songId } : {}),
      previewAudioB64: params.previewAudioB64,
      plan: {
        id: params.plan.id,
        title: params.plan.title.slice(0, 128),
        summary: params.plan.rationale.slice(0, 1000),
        rationale: params.plan.rationale.slice(0, 1000),
        operations: params.operations.slice(0, 16).map(sanitizeOperationForApi),
      },
    }),
    ...(signal ? { signal } : {}),
  });
  const data = (await res.json().catch((err) => {
    console.warn('[assistant] Failed to parse acoustic check response JSON:', err);
    return {};
  })) as Partial<AuditResult> & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || 'Acoustic check unavailable');
  }
  return data as AuditResult;
}

function resolveOpAccent(op: StagedOp, tracks: readonly DAWTrack[]): string {
  if (op.op === 'add_automation') return 'var(--amber)';
  if (op.op === 'set_master_eq' || op.op === 'match_lufs' || op.trackId === 'master') {
    return 'var(--primary)';
  }
  const track = op.trackId ? tracks.find((t) => t.id === op.trackId) : undefined;
  if (track?.color) return track.color;
  if (track) return getStemColor(track.stemType || track.name);
  return 'var(--accent)';
}

function createAssistantDevice(kind: AssistantDeviceKind, preset?: string): Device {
  return createDefaultDevice(kind as DeviceKind, preset);
}

function mapAutomationCurve(
  rawCurve?: 'linear' | 'smooth' | 'exp' | 'step',
): { curve: number; curveMode: 'quad' | 'step' | 'smoothstep' } {
  if (rawCurve === 'exp') return { curve: -0.65, curveMode: 'quad' };
  if (rawCurve === 'step') return { curve: 0, curveMode: 'step' };
  if (rawCurve === 'smooth') return { curve: 0, curveMode: 'smoothstep' };
  return { curve: 0, curveMode: 'quad' };
}

const STRIP_AUTOMATION_PARAMS = new Set([
  'volume',
  'volumedb',
  'pan',
  'trimdb',
  'trim',
  'hpfhz',
  'hpf',
  'width',
  'senda',
  'sendb',
]);

export interface VcaUpdate {
  vcaIdx: number;
  name?: string;
  gain?: number;
  muted?: boolean;
  solo?: boolean;
  memberTrackIds?: string[];
  removedTrackIds?: string[];
}

export interface AuxUpdate {
  trackId: string;
  auxIdx: number;
  returnId: AuxReturnId | null;
  sendLevel?: number;
  preFader?: boolean;
  soloSafe?: boolean;
  returnGainDb?: number;
}

export function computeNextStateForOps(
  operations: readonly StagedOp[],
  state: ReturnType<typeof useDawStore.getState>,
): {
  trackDevices: Map<string, Device[]>;
  trackBuses: Map<string, Bus>;
  trackMixers: Map<string, { volume: number; pan: number; muted: boolean; solo: boolean }>;
  trackSpatials: Map<string, Spatial>;
  automationLanes: AutomationLane[];
  automationDeviceKinds: Map<string, DeviceKind>;
  matchTargetLufs: number | null;
  matchAutoLevelPreview: boolean | null;
  matchHasExplicitMakeup: boolean;
  tempoNodes: TempoNode[];
  meterNodes: MeterNode[];
  primaryBpm: number | null;
  vcaUpdates: VcaUpdate[];
  auxUpdates: AuxUpdate[];
  controlRoom: Partial<ControlRoomState> | null;
  dimSolo: boolean;
  monoMaster: boolean;
  hasWclapUpdates: boolean;
  materializedGroupIds: GroupBusId[];
} {
  const trackDevices = new Map<string, Device[]>();
  const trackBuses = new Map<string, Bus>();
  const trackMixers = new Map<string, { volume: number; pan: number; muted: boolean; solo: boolean }>();
  const trackSpatials = new Map<string, Spatial>();
  const automationLanes: AutomationLane[] = [];
  const automationDeviceKinds = new Map<string, DeviceKind>();
  const tempoNodes: TempoNode[] = [];
  const meterNodes: MeterNode[] = [];
  const vcaUpdates: VcaUpdate[] = [];
  const auxUpdates: AuxUpdate[] = [];
  const materializedGroupIds = new Set<GroupBusId>();
  let matchTargetLufs: number | null = null;
  let matchAutoLevelPreview: boolean | null = null;
  let matchHasExplicitMakeup = false;
  let primaryBpm: number | null = null;
  let controlRoom: Partial<ControlRoomState> | null = null;
  const dimSolo: boolean = Boolean(state.dimSolo);
  let monoMaster: boolean = Boolean(state.monoMaster);
  let hasWclapUpdates = false;

  const markGroupIfMissing = (id: string) => {
    if (VALID_GROUP_BUSES.has(id) && !state.tracks.some((t) => t.id === id)) {
      materializedGroupIds.add(id as GroupBusId);
    }
  };

  const getTrack = (id?: string) => {
    const key = id || 'master';
    const found = state.tracks.find((t) => t.id === key);
    if (found) return found;
    return key === 'master' ? state.tracks[0] : undefined;
  };
  const getDevices = (trackId: string): Device[] => {
    const existing = trackDevices.get(trackId);
    if (existing) return existing;
    const t = getTrack(trackId);
    const cloned = structuredClone(t?.devices ?? []);
    trackDevices.set(trackId, cloned);
    return cloned;
  };
  const ensureMasterChain = () => {
    const current = getDevices('master');
    const chain = ensureMasterChainDevices(current);
    trackDevices.set('master', chain.devices);
    return chain;
  };
  const getBus = (trackId: string): Bus => {
    const existing = trackBuses.get(trackId);
    if (existing) return existing;
    const t = getTrack(trackId);
    const cloned = { ...DEFAULT_BUS, ...(t?.bus ?? {}) };
    trackBuses.set(trackId, cloned);
    return cloned;
  };
  const getMixer = (trackId: string) => {
    const existing = trackMixers.get(trackId);
    if (existing) return existing;
    const t = getTrack(trackId);
    const cloned = {
      volume: t?.mixer?.volume ?? t?.volume ?? 1,
      pan: t?.mixer?.pan ?? t?.pan ?? 0,
      muted: Boolean(t?.mixer?.muted ?? t?.muted),
      solo: Boolean(t?.mixer?.solo ?? t?.solo),
    };
    trackMixers.set(trackId, cloned);
    return cloned;
  };
  const getSpatial = (trackId: string): Spatial => {
    const existing = trackSpatials.get(trackId);
    if (existing) return existing;
    const t = getTrack(trackId);
    const cloned = {
      ...DEFAULT_SPATIAL,
      ...(t?.spatial ?? {}),
      orbitKeyframes: structuredClone(t?.spatial?.orbitKeyframes ?? []),
    };
    trackSpatials.set(trackId, cloned);
    return cloned;
  };

  for (const op of operations) {
    const targetId = op.trackId || 'master';
    markGroupIfMissing(targetId);

    if (op.op === 'add_device' && op.device) {
      const created = createAssistantDevice(op.device, op.preset);
      if (op.params) created.params = { ...created.params, ...op.params };
      if (targetId === 'master') {
        const chain = ensureMasterChain();
        if (op.device === 'limiter') {
          chain.limiter.enabled = true;
          chain.limiter.bypassed = false;
          chain.limiter.params = { ...chain.limiter.params, ...created.params };
        } else {
          trackDevices.set('master', insertBeforeMasterLimiter(chain.devices, created));
        }
      } else {
        const list = getDevices(targetId);
        if (typeof op.slot === 'number' && op.slot >= 0 && op.slot <= list.length) {
          list.splice(op.slot, 0, created);
        } else {
          list.push(created);
        }
      }
      continue;
    }

    if (op.op === 'set_device_param' && op.device) {
      let dev: Device | undefined;
      if (targetId === 'master') {
        const chain = ensureMasterChain();
        if (op.device === 'eq') {
          dev = chain.eq;
        } else if (op.device === 'limiter') {
          dev = chain.limiter;
        } else {
          const lookupKind = op.device as DeviceKind;
          dev =
            (op.deviceId ? chain.devices.find((d) => d.id === op.deviceId) : undefined) ??
            chain.devices.find((d) => d.kind === lookupKind);
          if (!dev) {
            dev = createAssistantDevice(op.device, op.preset);
            trackDevices.set('master', insertBeforeMasterLimiter(chain.devices, dev));
          }
        }
      } else {
        const list = getDevices(targetId);
        const lookupKind = op.device as DeviceKind;
        dev =
          (op.deviceId ? list.find((d) => d.id === op.deviceId) : undefined) ??
          list.find((d) => d.kind === lookupKind);
        if (!dev) {
          dev = createAssistantDevice(op.device, op.preset);
          list.push(dev);
        }
      }
      dev.enabled = true;
      dev.bypassed = false;
      if (op.params) {
        dev.params = { ...dev.params, ...op.params };
      }
      if (op.bands?.length) {
        dev.params = { ...dev.params, ...encodeBandParams(op.bands) };
        const scBand = op.bands.find((b) => b.sidechainTrackId);
        if (scBand?.sidechainTrackId) {
          const bus = getBus(targetId);
          bus.sidechainSource = scBand.sidechainTrackId;
        }
      }
      continue;
    }

    if (op.op === 'set_mixer') {
      const mixer = getMixer(targetId);
      const bus = getBus(targetId);
      if (typeof op.volumeDb === 'number') mixer.volume = dbToLinear(op.volumeDb);
      if (typeof op.pan === 'number') mixer.pan = clamp(op.pan, -1, 1);
      if (typeof op.mute === 'boolean') mixer.muted = op.mute;
      if (typeof op.solo === 'boolean') mixer.solo = op.solo;
      if (typeof op.trimDb === 'number') bus.trimDb = clamp(op.trimDb, -24, 24);
      if (typeof op.hpfHz === 'number') bus.hpfHz = clamp(op.hpfHz, 20, 500);
      if (typeof op.width === 'number') bus.width = clamp(op.width, 0, 2);
      if (typeof op.polarity === 'boolean') bus.polarity = op.polarity;
      if (typeof op.mono === 'boolean') {
        bus.mono = op.mono;
        if (targetId === 'master') monoMaster = op.mono;
      }
      if (typeof op.sendA === 'number') bus.sendA = clamp(op.sendA, 0, 1);
      if (typeof op.sendB === 'number') bus.sendB = clamp(op.sendB, 0, 1);
      if (op.sidechainSource !== undefined) bus.sidechainSource = op.sidechainSource;
      continue;
    }

    if (op.op === 'set_bus_routing') {
      const bus = getBus(targetId);
      if (op.groupId !== undefined) {
        const nextOutBus = op.groupId && VALID_GROUP_BUSES.has(op.groupId) ? op.groupId : 'master';
        bus.outBus = nextOutBus;
        if (nextOutBus !== 'master') {
          markGroupIfMissing(nextOutBus);
        }
      }
      if (typeof op.sendA === 'number') bus.sendA = clamp(op.sendA, 0, 1);
      if (typeof op.sendB === 'number') bus.sendB = clamp(op.sendB, 0, 1);
      if (op.sidechainSource !== undefined) bus.sidechainSource = op.sidechainSource;
      continue;
    }

    if (op.op === 'set_wclap_device' && op.pluginId) {
      hasWclapUpdates = true;
      const canonicalId = resolveWclapPluginId(op.pluginId);
      const list = targetId === 'master' ? ensureMasterChain().devices : getDevices(targetId);
      let dev = list.find((d) => d.kind === 'wclap' && d.pluginId === canonicalId);
      if (!dev) {
        dev = {
          ...createDefaultDevice('wclap'),
          name: resolveWclapDisplayName(canonicalId),
          pluginId: canonicalId,
        };
        if (targetId === 'master') {
          trackDevices.set('master', insertBeforeMasterLimiter(list, dev));
        } else if (typeof op.slot === 'number' && op.slot >= 0 && op.slot <= list.length) {
          list.splice(op.slot, 0, dev);
        } else {
          list.push(dev);
        }
      }
      dev.enabled = op.bypass !== true;
      dev.bypassed = op.bypass === true;
      if (op.params) {
        dev.params = { ...dev.params, ...op.params };
      }
      continue;
    }

    if (op.op === 'set_wclap_param' && op.pluginId) {
      hasWclapUpdates = true;
      const canonicalId = resolveWclapPluginId(op.pluginId);
      const list = targetId === 'master' ? ensureMasterChain().devices : getDevices(targetId);
      let dev =
        (op.deviceId ? list.find((d) => d.id === op.deviceId) : undefined) ??
        list.find((d) => d.kind === 'wclap' && d.pluginId === canonicalId);
      if (!dev) {
        dev = {
          ...createDefaultDevice('wclap'),
          name: resolveWclapDisplayName(canonicalId),
          pluginId: canonicalId,
        };
        if (targetId === 'master') {
          trackDevices.set('master', insertBeforeMasterLimiter(list, dev));
        } else {
          list.push(dev);
        }
      }
      dev.enabled = true;
      dev.bypassed = false;
      if (op.params) {
        dev.params = { ...dev.params, ...op.params };
      }
      continue;
    }

    if (op.op === 'set_tempo_map' && op.points?.length) {
      const sortedPts = [...op.points]
        .filter((pt) => typeof pt.timeSec === 'number' && Number.isFinite(pt.timeSec))
        .sort((a, b) => Math.max(0, a.timeSec) - Math.max(0, b.timeSec));
      let curTime = 0;
      let curBeat = 0;
      let curBpm = state.bpm > 0 ? state.bpm : 120;
      let curCurve = 0;
      let curBar = 0;
      let curBarStartBeat = 0;
      let curNum = state.timeSignature?.[0] || 4;
      let curDen = state.timeSignature?.[1] || 4;
      const baseNum = curNum;
      const baseDen = curDen;

      for (const pt of sortedPts) {
        const ptTime = Math.max(0, pt.timeSec);
        const hasBpm = typeof pt.bpm === 'number' && Number.isFinite(pt.bpm);
        const safeBpm = hasBpm ? clamp(pt.bpm!, 30, 300) : curBpm;
        const dt = Math.max(0, ptTime - curTime);
        if (dt > 0) {
          if (curCurve !== 0 && Math.abs(safeBpm - curBpm) > 1e-6) {
            curBeat += (dt * (safeBpm - curBpm)) / (60 * Math.log(safeBpm / curBpm));
          } else {
            curBeat += (dt * curBpm) / 60;
          }
          curTime = ptTime;
        }
        if (hasBpm) {
          if (primaryBpm === null) primaryBpm = safeBpm;
          const nextCurve = pt.curve === 'linear' ? 1 : 0;
          tempoNodes.push({
            beat: curBeat,
            bpm: safeBpm,
            curve: nextCurve,
          });
          curBpm = safeBpm;
          curCurve = nextCurve;
        }
        if (pt.meterNumerator !== undefined || pt.meterDenominator !== undefined) {
          const beatsPerBar = Math.max(0.25, curNum * (4 / curDen));
          const deltaBars = Math.max(0, Math.round((curBeat - curBarStartBeat) / beatsPerBar));
          curBar += deltaBars;
          curBarStartBeat = curBeat;
          if (typeof pt.meterNumerator === 'number' && Number.isFinite(pt.meterNumerator)) {
            curNum = Math.max(1, Math.min(16, Math.round(pt.meterNumerator)));
          }
          if (
            pt.meterDenominator === 2 ||
            pt.meterDenominator === 4 ||
            pt.meterDenominator === 8 ||
            pt.meterDenominator === 16
          ) {
            curDen = pt.meterDenominator;
          }
          const existingIdx = meterNodes.findIndex((m) => m.bar === curBar);
          const node: MeterNode = { bar: curBar, num: curNum, den: curDen };
          if (existingIdx >= 0) meterNodes[existingIdx] = node;
          else meterNodes.push(node);
        }
      }
      if (meterNodes.length > 0 && meterNodes[0].bar > 0) {
        meterNodes.unshift({ bar: 0, num: baseNum, den: baseDen });
      }
      continue;
    }

    if (op.op === 'set_vca') {
      const vcaIdx = parseTrailingIndex(op.vcaId, 15);
      const gain = typeof op.gainDb === 'number' ? dbToLinear(clamp(op.gainDb, -60, 6)) : undefined;
      const cleanName = typeof op.name === 'string' && op.name.trim() ? op.name.trim().slice(0, 64) : undefined;
      const removedTrackIds: string[] = [];
      if (Array.isArray(op.memberTrackIds)) {
        const nextMembers = new Set(op.memberTrackIds);
        for (const tr of state.tracks) {
          const currentVca = trackBuses.has(tr.id)
            ? trackBuses.get(tr.id)!.vcaIndex
            : tr.bus?.vcaIndex;
          if (currentVca === vcaIdx && !nextMembers.has(tr.id)) {
            const bus = getBus(tr.id);
            bus.vcaIndex = null;
            removedTrackIds.push(tr.id);
          }
        }
        for (const memberId of op.memberTrackIds) {
          const bus = getBus(memberId);
          bus.vcaIndex = vcaIdx;
        }
      }
      vcaUpdates.push({
        vcaIdx,
        ...(cleanName ? { name: cleanName } : {}),
        ...(gain !== undefined ? { gain } : {}),
        ...(typeof op.mute === 'boolean' ? { muted: op.mute } : {}),
        ...(typeof op.solo === 'boolean' ? { solo: op.solo } : {}),
        ...(Array.isArray(op.memberTrackIds) ? { memberTrackIds: op.memberTrackIds } : {}),
        ...(removedTrackIds.length > 0 ? { removedTrackIds } : {}),
      });
      continue;
    }

    if (op.op === 'set_aux_bus') {
      const { auxIdx, returnId } = resolveAuxTarget(op.auxId);
      const bus = getBus(targetId);
      if (typeof op.sendLevel === 'number' || typeof op.preFader === 'boolean') {
        const existingSends = Array.isArray(bus.sends) ? [...bus.sends] : [];
        const slotIdx = existingSends.findIndex((s) => s.auxIdx === auxIdx);
        const existingSlot = slotIdx >= 0 ? existingSends[slotIdx] : undefined;
        const lvl =
          typeof op.sendLevel === 'number'
            ? clamp(op.sendLevel, 0, 1)
            : (existingSlot?.gain ?? (returnId === 'a' ? bus.sendA : returnId === 'b' ? bus.sendB : 0));
        if (typeof op.sendLevel === 'number') {
          if (returnId === 'a') bus.sendA = lvl;
          else if (returnId === 'b') bus.sendB = lvl;
        }
        const tap = (
          typeof op.preFader === 'boolean'
            ? op.preFader
              ? 'pre-fader'
              : 'post-fader'
            : (existingSlot?.tap ?? 'post-fader')
        ) as 'pre-fader' | 'post-fader';
        const nextSlot: SendSlot = {
          ...(existingSlot ?? {}),
          auxIdx,
          gain: lvl,
          tap,
        };
        if (slotIdx >= 0) existingSends[slotIdx] = nextSlot;
        else existingSends.push(nextSlot);
        bus.sends = existingSends;
      }
      if (typeof op.soloSafe === 'boolean') {
        bus.soloSafe = op.soloSafe;
      }
      auxUpdates.push({
        trackId: targetId,
        auxIdx,
        returnId,
        ...(typeof op.sendLevel === 'number' ? { sendLevel: clamp(op.sendLevel, 0, 1) } : {}),
        ...(typeof op.preFader === 'boolean' ? { preFader: op.preFader } : {}),
        ...(typeof op.soloSafe === 'boolean' ? { soloSafe: op.soloSafe } : {}),
        ...(typeof op.returnGainDb === 'number' ? { returnGainDb: clamp(op.returnGainDb, -60, 12) } : {}),
      });
      continue;
    }

    if (op.op === 'set_control_room') {
      const nextMonitor: Partial<ControlRoomState> = { ...(controlRoom ?? {}) };
      if (typeof op.dimEnabled === 'boolean') {
        nextMonitor.dim = op.dimEnabled;
      }
      if (typeof op.dimDb === 'number' && Number.isFinite(op.dimDb)) {
        nextMonitor.dimDb = clamp(op.dimDb, -30, -3);
      }
      if (typeof op.monitorLevelDb === 'number' && Number.isFinite(op.monitorLevelDb)) {
        nextMonitor.monitorLevelDb = clamp(op.monitorLevelDb, -60, 6);
      }
      if (typeof op.monoCheck === 'boolean') {
        nextMonitor.checkMode = op.monoCheck ? 'mono' : 'stereo';
      }
      if (op.refSource) {
        if (op.refSource === 'delta') {
          nextMonitor.refDelta = true;
          nextMonitor.refActive = false;
        } else if (op.refSource === 'ref' || op.refSource === 'refA' || op.refSource === 'refB') {
          nextMonitor.refActive = true;
          nextMonitor.refDelta = false;
          if (op.refSource === 'refA') nextMonitor.refLabel = 'Ref A';
          else if (op.refSource === 'refB') nextMonitor.refLabel = 'Ref B';
        } else {
          nextMonitor.refActive = false;
          nextMonitor.refDelta = false;
        }
      }
      if (op.calibrationProfile) {
        const preset = mapCalibrationProfileToPreset(op.calibrationProfile);
        if (preset) {
          nextMonitor.calId = preset.id;
          nextMonitor.calBands = preset.bands.map((b) => ({ ...b }));
        }
      }
      controlRoom = nextMonitor;
      continue;
    }

    if (op.op === 'add_automation' && op.parameter && op.points?.length) {
      const isTrim = op.mode !== 'absolute';
      const rawParam = op.parameter.trim();
      const paramLower = rawParam.toLowerCase();
      const isStripParam = STRIP_AUTOMATION_PARAMS.has(paramLower);
      const isSpatialParam = rawParam.startsWith('spatial:');

      let resolvedDevice: Device | undefined;
      let resolvedParamKey: string | undefined;
      let laneParam = rawParam;

      if (!isStripParam && !isSpatialParam) {
        const list = getDevices(targetId);
        if (rawParam.startsWith('device:')) {
          const parts = rawParam.split(':');
          if (parts.length >= 3) {
            resolvedDevice = list.find((d) => d.id === parts[1]);
            resolvedParamKey = parts.slice(2).join(':');
          }
        } else {
          const sep = rawParam.includes(':') ? ':' : rawParam.includes('.') ? '.' : null;
          if (sep) {
            const parts = rawParam.split(sep);
            if (parts[0] === 'wclap' && parts.length >= 3) {
              resolvedDevice = list.find(
                (d) => d.kind === 'wclap' && (d.pluginId === parts[1] || d.id === parts[1]),
              );
              resolvedParamKey = parts.slice(2).join(sep);
            } else if (parts.length >= 2) {
              const prefix = parts[0];
              resolvedDevice =
                list.find((d) => d.id === prefix) ??
                list.find((d) => d.kind === prefix) ??
                list.find((d) => d.pluginId === prefix);
              resolvedParamKey = parts.slice(1).join(sep);
            }
          }
        }
        if (resolvedDevice && resolvedParamKey) {
          laneParam = `device:${resolvedDevice.id}:${resolvedParamKey}`;
        }
      }

      const trackForBase = getTrack(targetId);
      const baseMixer = trackMixers.get(targetId) ?? {
        volume: trackForBase?.mixer?.volume ?? trackForBase?.volume ?? 1,
        pan: trackForBase?.mixer?.pan ?? trackForBase?.pan ?? 0,
      };
      const baseBus = trackBuses.get(targetId) ?? { ...DEFAULT_BUS, ...(trackForBase?.bus ?? {}) };

      const getBaselineRaw = (): number => {
        if (resolvedDevice && resolvedParamKey) {
          const cur = resolvedDevice.params?.[resolvedParamKey];
          return typeof cur === 'number' && Number.isFinite(cur) ? cur : 0;
        }
        if (paramLower === 'volume' || paramLower === 'volumedb') {
          return baseMixer.volume > 1e-4 ? 20 * Math.log10(baseMixer.volume) : -60;
        }
        if (paramLower === 'pan') return baseMixer.pan ?? 0;
        if (paramLower === 'trimdb' || paramLower === 'trim') return baseBus.trimDb ?? 0;
        if (paramLower === 'hpfhz' || paramLower === 'hpf') return baseBus.hpfHz || 20;
        if (paramLower === 'width') return baseBus.width ?? 1;
        if (paramLower === 'senda') return baseBus.sendA ?? 0;
        if (paramLower === 'sendb') return baseBus.sendB ?? 0;
        return 0;
      };

      const baselineRaw = getBaselineRaw();

      const toNormValue = (rawVal: number): number => {
        if (resolvedDevice && resolvedParamKey) {
          const eff = isTrim ? baselineRaw + rawVal : rawVal;
          return normalizeDeviceParam(resolvedDevice.kind, resolvedParamKey, eff, resolvedDevice.pluginId);
        }
        if (isSpatialParam) {
          const spKey = rawParam.slice('spatial:'.length);
          const curSp = trackSpatials.get(targetId) ?? trackForBase?.spatial;
          const curVal =
            curSp && typeof (curSp as unknown as Record<string, unknown>)[spKey] === 'number'
              ? ((curSp as unknown as Record<string, unknown>)[spKey] as number)
              : 0;
          const eff = isTrim ? curVal + rawVal : rawVal;
          return normalizeDeviceParam('spatial', spKey, eff);
        }
        if (isTrim) {
          if (paramLower === 'volume' || paramLower === 'volumedb') {
            return automationValueToNorm('volumeDb', baselineRaw + rawVal, 'absolute');
          }
          if (paramLower === 'pan') {
            return automationValueToNorm('pan', clamp(baselineRaw + rawVal, -1, 1), 'absolute');
          }
          if (paramLower === 'trimdb' || paramLower === 'trim') {
            return automationValueToNorm('trimDb', clamp(baselineRaw + rawVal, -24, 24), 'absolute');
          }
          if (paramLower === 'hpfhz' || paramLower === 'hpf') {
            return automationValueToNorm('hpfHz', clamp(baselineRaw + rawVal, 20, 2000), 'absolute');
          }
          if (paramLower === 'width') {
            return automationValueToNorm('width', clamp(baselineRaw + rawVal, 0, 2), 'absolute');
          }
          if (paramLower === 'senda' || paramLower === 'sendb') {
            return automationValueToNorm(paramLower, clamp(baselineRaw + rawVal, 0, 1.5), 'absolute');
          }
        }
        return automationValueToNorm(rawParam, rawVal, op.mode ?? 'trim');
      };

      const sortedRawPts = [...op.points]
        .filter((p) => typeof p.timeSec === 'number' && Number.isFinite(p.timeSec))
        .sort((a, b) => a.timeSec - b.timeSec);

      const expandedPoints: AutomationPoint[] = [];
      let ptSeq = 0;
      for (let i = 0; i < sortedRawPts.length; i++) {
        const p = sortedRawPts[i];
        const rawVal = typeof p.value === 'number' && Number.isFinite(p.value) ? p.value : 0;
        const rampSec = typeof p.rampSec === 'number' && Number.isFinite(p.rampSec) && p.rampSec > 0 ? p.rampSec : 0;
        const mappedCurve = mapAutomationCurve(p.curve);

        if (rampSec > 0) {
          if (i > 0) {
            const prev = sortedRawPts[i - 1];
            const prevVal = typeof prev.value === 'number' && Number.isFinite(prev.value) ? prev.value : 0;
            if (p.timeSec - prev.timeSec > rampSec + 1e-4) {
              const anchorTime = Math.max(prev.timeSec + 0.002, p.timeSec - rampSec);
              expandedPoints.push({
                id: `pt-${targetId}-${laneParam}-${ptSeq++}`,
                time: anchorTime,
                value: toNormValue(prevVal),
                curve: mappedCurve.curve,
                curveMode: mappedCurve.curveMode,
              });
            }
          } else if (p.timeSec > 0.002) {
            const anchorTime = Math.max(0, p.timeSec - rampSec);
            const anchorRaw = isTrim ? 0 : baselineRaw;
            expandedPoints.push({
              id: `pt-${targetId}-${laneParam}-${ptSeq++}`,
              time: anchorTime,
              value: toNormValue(anchorRaw),
              curve: mappedCurve.curve,
              curveMode: mappedCurve.curveMode,
            });
          }
        }

        expandedPoints.push({
          id: `pt-${targetId}-${laneParam}-${ptSeq++}`,
          time: Math.max(0, p.timeSec),
          value: toNormValue(rawVal),
          curve: mappedCurve.curve,
          curveMode: mappedCurve.curveMode,
        });
      }

      const lane: AutomationLane = {
        id: `auto-${targetId}-${laneParam}`,
        trackId: targetId,
        param: laneParam,
        ...(resolvedDevice && resolvedParamKey
          ? { deviceId: resolvedDevice.id, paramKey: resolvedParamKey }
          : {}),
        mode: 'read',
        visible: true,
        trimOffset: 0,
        points: expandedPoints,
      };
      automationLanes.push(lane);
      if (resolvedDevice) {
        automationDeviceKinds.set(lane.id, resolvedDevice.kind);
      }
      continue;
    }

    if (op.op === 'set_spatial') {
      const sp = getSpatial(targetId);
      sp.enabled = true;
      if (typeof op.azimuthDeg === 'number') sp.azimuth = op.azimuthDeg;
      if (typeof op.elevationDeg === 'number') sp.elevation = op.elevationDeg;
      if (typeof op.distance === 'number') sp.distance = op.distance;
      if (typeof op.spread === 'number') sp.spread = op.spread;
      if (typeof op.roomSize === 'number') sp.roomSize = op.roomSize;
      if (typeof op.binaural === 'boolean') sp.binaural = op.binaural;
      continue;
    }

    if (op.op === 'set_master_eq' && op.bands?.length) {
      const chain = ensureMasterChain();
      chain.eq.enabled = true;
      chain.eq.bypassed = false;
      chain.eq.params = {
        ...chain.eq.params,
        ...(typeof op.linearPhase === 'boolean' ? { linearPhase: op.linearPhase } : {}),
        ...encodeBandParams(op.bands),
      };
      continue;
    }

    if (op.op === 'match_lufs' && typeof op.targetLufs === 'number') {
      matchTargetLufs = op.targetLufs;
      if (typeof op.autoLevelPreview === 'boolean') {
        matchAutoLevelPreview = op.autoLevelPreview;
      }
      const chain = ensureMasterChain();
      chain.limiter.enabled = true;
      chain.limiter.bypassed = false;
      if (typeof op.makeupGainDb === 'number' && Number.isFinite(op.makeupGainDb)) {
        matchHasExplicitMakeup = true;
        const bus = getBus('master');
        const curDrive = Number(chain.limiter.params?.driveDb ?? 0);
        const { driveDb, trimDb } = applyStaticLufsGainDelta(curDrive, bus.trimDb, op.makeupGainDb);
        chain.limiter.params = {
          ...chain.limiter.params,
          targetLufs: 0,
          driveDb,
          ...(typeof op.ceilingDbtp === 'number' ? { ceilingDb: op.ceilingDbtp } : {}),
        };
        bus.trimDb = trimDb;
      } else {
        chain.limiter.params = {
          ...chain.limiter.params,
          targetLufs: op.targetLufs,
          ...(typeof op.ceilingDbtp === 'number' ? { ceilingDb: op.ceilingDbtp } : {}),
        };
      }
    }
  }

  return {
    trackDevices,
    trackBuses,
    trackMixers,
    trackSpatials,
    automationLanes,
    automationDeviceKinds,
    matchTargetLufs,
    matchAutoLevelPreview,
    matchHasExplicitMakeup,
    tempoNodes,
    meterNodes,
    primaryBpm,
    vcaUpdates,
    auxUpdates,
    controlRoom,
    dimSolo,
    monoMaster,
    hasWclapUpdates,
    materializedGroupIds: Array.from(materializedGroupIds),
  };
}

export function restorePreviewAudioSnapshot(snap: PreviewSnapshot): void {
  for (const [trackId, ts] of snap.tracks.entries()) {
    dawEngine.updateTrackDevices(trackId, ts.devices);
    dawEngine.updateTrackBus(trackId, ts.bus);
    dawEngine.setTrackVca(trackId, ts.bus.vcaIndex ?? null);
    dawEngine.setTrackSoloSafe(trackId, Boolean(ts.bus.soloSafe));
    for (const auxIdx of ts.touchedAuxIndices) {
      const origSlot = ts.bus.sends?.find((s) => s.auxIdx === auxIdx);
      dawEngine.setTrackSend(
        trackId,
        origSlot ?? { auxIdx, gain: 0, tap: 'post-fader' },
      );
    }
    dawEngine.updateTrackMixer(trackId, {
      volume: ts.volume,
      pan: ts.pan,
      muted: ts.muted,
      solo: ts.solo,
    });
    dawEngine.updateTrackSpatial(trackId, ts.spatial);
    for (const param of ts.automationParams) {
      const origLane = snap.existingLanes.find((l) => l.trackId === trackId && l.param === param);
      if (origLane) dawEngine.setAutomationLane(origLane);
      else dawEngine.clearAutomation(trackId, param);
    }
  }
  dawEngine.setTempoMap(snap.tempoMap);
  if (snap.meterMap && snap.meterMap.length > 0) {
    dawEngine.setMeterMap(snap.meterMap);
  }
  dawEngine.setBpm(snap.bpm);
  const existingVcaIndices = new Set(snap.vcaGroups.map((g) => g.index));
  for (const idx of snap.touchedVcaIndices) {
    if (!existingVcaIndices.has(idx)) {
      dawEngine.setVcaGain(idx, 1);
      dawEngine.setVcaMute(idx, false);
      dawEngine.setVcaSolo(idx, false);
    }
  }
  dawEngine.syncVcaGroups(snap.vcaGroups);
  dawEngine.syncAuxReturns(snap.auxReturns);
  dawEngine.syncAuxBuses(snap.auxBuses);
  dawEngine.setMonitorState(snap.controlRoom);
  if (snap.controlRoom.calBands) {
    for (const band of expandCalBandsForMonitor(snap.controlRoom.calBands)) {
      dawEngine.setMonitorCalBand(band.band, band.freq, band.gainDb, band.q);
    }
  }
  dawEngine.setMonitorMute(Boolean(snap.controlRoom.muted));
  dawEngine.setMonitorTalkbackDim(Boolean(snap.controlRoom.talkbackDim));
  if (snap.hasWclapUpdates) {
    const liveTracks = useDawStore.getState().tracks.map((t) => {
      const ts = snap.tracks.get(t.id);
      return ts ? { ...t, devices: ts.devices } : t;
    });
    void wclapHost.hydrateTracks(liveTracks, snap.auxReturns, snap.auxBuses);
  }
}

export function applyStagedOpsToStore(
  chosenOps: readonly StagedOp[],
  store: ReturnType<typeof useDawStore.getState> = useDawStore.getState(),
): ReturnType<typeof computeNextStateForOps> {
  const computed = computeNextStateForOps(chosenOps, store);

  store.pushHistory();

  for (const groupId of computed.materializedGroupIds) {
    store.ensureGroupBusTrack(groupId);
  }
  for (const aux of computed.auxUpdates) {
    if (aux.auxIdx >= 2) {
      store.ensureDynamicAuxTrack(aux.auxIdx);
    }
  }

  for (const [id, devices] of computed.trackDevices.entries()) {
    store.setTrackDevices(id, devices);
  }
  for (const [id, bus] of computed.trackBuses.entries()) {
    store.updateTrackBus(id, bus);
  }
  for (const [id, mixer] of computed.trackMixers.entries()) {
    store.updateTrackMixer(id, mixer);
  }
  for (const [id, spatial] of computed.trackSpatials.entries()) {
    store.updateTrackSpatial(id, spatial);
  }
  for (const lane of computed.automationLanes) {
    store.upsertAutomationLane(lane);
  }
  if (computed.matchTargetLufs !== null) {
    store.setMatchTargetLufs(computed.matchTargetLufs);
    if (!computed.matchHasExplicitMakeup) {
      void dawEngine.matchLufs(computed.matchTargetLufs).then((res) => {
        if (!res || !Number.isFinite(res.gainDb)) return;
        const latest = useDawStore.getState();
        const master = latest.tracks.find((t) => t.id === 'master');
        if (!master) return;
        const chain = ensureMasterChainDevices(structuredClone(master.devices ?? []));
        const curDrive = Number(chain.limiter.params?.driveDb ?? 0);
        const curTrim = Number(master.bus?.trimDb ?? 0);
        const { driveDb, trimDb } = applyStaticLufsGainDelta(curDrive, curTrim, res.gainDb);
        chain.limiter.params = {
          ...chain.limiter.params,
          targetLufs: 0,
          driveDb,
        };
        latest.setTrackDevices('master', chain.devices);
        if (Math.abs(trimDb - curTrim) > 1e-6) {
          latest.updateTrackBus('master', { ...(master.bus ?? DEFAULT_BUS), trimDb });
        }
      });
    }
  }
  if (computed.tempoNodes.length > 0) {
    store.setTempoMap(computed.tempoNodes);
    if (computed.primaryBpm !== null && useDawStore.getState().bpm !== computed.primaryBpm) {
      store.setBpm(computed.primaryBpm, 'user');
    }
  }
  if (computed.meterNodes.length > 0) {
    store.setMeterMap(computed.meterNodes);
  }
  if (computed.vcaUpdates.length > 0) {
    const mergedVcaGroups: VcaStrip[] = structuredClone(useDawStore.getState().vcaGroups ?? []);
    for (const vca of computed.vcaUpdates) {
      const existing = mergedVcaGroups.find((g) => g.index === vca.vcaIdx);
      if (existing) {
        if (vca.name !== undefined) existing.name = vca.name;
        if (vca.gain !== undefined) existing.gain = vca.gain;
        if (vca.muted !== undefined) existing.muted = vca.muted;
        if (vca.solo !== undefined) existing.solo = vca.solo;
      } else {
        mergedVcaGroups.push({
          index: vca.vcaIdx,
          name: vca.name || `VCA ${vca.vcaIdx + 1}`,
          gain: vca.gain ?? 1,
          muted: vca.muted ?? false,
          solo: vca.solo ?? false,
        });
      }
      for (const removedId of vca.removedTrackIds ?? []) {
        dawEngine.setTrackVca(removedId, null);
      }
      for (const memberId of vca.memberTrackIds ?? []) {
        dawEngine.setTrackVca(memberId, vca.vcaIdx);
      }
    }
    store.setVcaGroups(mergedVcaGroups);
  }
  for (const aux of computed.auxUpdates) {
    if (aux.sendLevel !== undefined || aux.preFader !== undefined) {
      const updatedBus = computed.trackBuses.get(aux.trackId);
      const slot = updatedBus?.sends?.find((s) => s.auxIdx === aux.auxIdx);
      if (slot) {
        dawEngine.setTrackSend(aux.trackId, slot);
      } else if (aux.sendLevel !== undefined) {
        dawEngine.setTrackSend(aux.trackId, {
          auxIdx: aux.auxIdx,
          gain: aux.sendLevel,
          tap: aux.preFader ? 'pre-fader' : 'post-fader',
        });
      }
    }
    if (aux.soloSafe !== undefined) {
      dawEngine.setTrackSoloSafe(aux.trackId, aux.soloSafe);
    }
    if (aux.returnId && (aux.returnGainDb !== undefined || aux.soloSafe !== undefined)) {
      store.updateAuxReturn(aux.returnId, {
        ...(aux.returnGainDb !== undefined ? { gainDb: aux.returnGainDb } : {}),
        ...(aux.soloSafe !== undefined ? { soloSafe: aux.soloSafe } : {}),
      });
    } else if (aux.auxIdx >= 2 && (aux.returnGainDb !== undefined || aux.soloSafe !== undefined)) {
      const auxTrack = store.ensureDynamicAuxTrack(aux.auxIdx);
      if (aux.returnGainDb !== undefined) {
        store.updateTrackMixer(auxTrack.id, { volume: dbToLinear(aux.returnGainDb) });
      }
      if (aux.soloSafe !== undefined) {
        store.updateTrackBus(auxTrack.id, { soloSafe: aux.soloSafe });
      }
    }
  }
  if (computed.controlRoom) {
    store.setControlRoom(computed.controlRoom);
  }
  if (computed.dimSolo !== store.dimSolo) {
    store.setDimSolo(computed.dimSolo);
  }
  if (computed.monoMaster !== store.monoMaster) {
    store.setMonoMaster(computed.monoMaster);
  }
  if (computed.hasWclapUpdates) {
    const updated = useDawStore.getState();
    void wclapHost.hydrateTracks(updated.tracks, updated.auxReturns, updated.auxBuses);
  }

  return computed;
}

function buildPhaseNullSnapshots(
  state: ReturnType<typeof useDawStore.getState>,
  computed: ReturnType<typeof computeNextStateForOps>,
): { stateA: BranchStateSnapshot; stateB: BranchStateSnapshot } {
  const baseTracks = state.tracks;
  const candidateBTracks: DAWTrack[] = [...baseTracks];
  for (const groupId of computed.materializedGroupIds) {
    if (!candidateBTracks.some((t) => t.id === groupId)) {
      candidateBTracks.push(createMaterializedGroupBusTrack(groupId));
    }
  }
  const nextAuxBuses: Record<number, string> = { ...(state.auxBuses ?? {}) };
  for (const aux of computed.auxUpdates) {
    if (aux.auxIdx >= 2 && !nextAuxBuses[aux.auxIdx]) {
      const auxTrackId = `aux-${aux.auxIdx + 1}`;
      nextAuxBuses[aux.auxIdx] = auxTrackId;
      if (!candidateBTracks.some((t) => t.id === auxTrackId)) {
        candidateBTracks.push({
          id: auxTrackId,
          name: `Aux ${aux.auxIdx + 1}`,
          type: 'aux',
          kind: 'bus',
          color: 'var(--accent)',
          volume: aux.returnGainDb !== undefined ? dbToLinear(aux.returnGainDb) : 1.0,
          pan: 0,
          muted: false,
          solo: false,
          mixer: {
            volume: aux.returnGainDb !== undefined ? dbToLinear(aux.returnGainDb) : 1.0,
            pan: 0,
            muted: false,
            solo: false,
          },
          fx: structuredClone(DEFAULT_FX),
          devices: [],
          bus: { ...createDefaultBus(), outBus: 'master', soloSafe: aux.soloSafe ?? true },
          spatial: createDefaultSpatial(),
          clips: [],
          mounted: true,
        });
      }
    }
  }
  const nextTracks: DAWTrack[] = candidateBTracks.map((t) => {
    const nextDev = computed.trackDevices.get(t.id);
    const nextBus = computed.trackBuses.get(t.id);
    const nextMix = computed.trackMixers.get(t.id);
    const nextSp = computed.trackSpatials.get(t.id);
    if (!nextDev && !nextBus && !nextMix && !nextSp) return t;
    return {
      ...t,
      ...(nextDev ? { devices: nextDev } : {}),
      ...(nextBus ? { bus: nextBus } : {}),
      ...(nextMix
        ? {
            volume: nextMix.volume,
            pan: nextMix.pan,
            muted: nextMix.muted,
            solo: nextMix.solo,
            mixer: { ...(t.mixer ?? {}), ...nextMix },
          }
        : {}),
      ...(nextSp ? { spatial: nextSp } : {}),
    };
  });

  const nextAuxReturns: AuxReturns = structuredClone(state.auxReturns);
  for (const aux of computed.auxUpdates) {
    if (aux.returnId === 'a' || aux.returnId === 'b') {
      const ch = nextAuxReturns[aux.returnId];
      if (aux.returnGainDb !== undefined) ch.gainDb = aux.returnGainDb;
      if (aux.soloSafe !== undefined) ch.soloSafe = aux.soloSafe;
    }
  }

  const nextVcaGroups: VcaStrip[] = structuredClone(state.vcaGroups ?? []);
  for (const vca of computed.vcaUpdates) {
    const existing = nextVcaGroups.find((g) => g.index === vca.vcaIdx);
    if (existing) {
      if (vca.name !== undefined) existing.name = vca.name;
      if (vca.gain !== undefined) existing.gain = vca.gain;
      if (vca.muted !== undefined) existing.muted = vca.muted;
      if (vca.solo !== undefined) existing.solo = vca.solo;
    } else {
      nextVcaGroups.push({
        index: vca.vcaIdx,
        name: vca.name || `VCA ${vca.vcaIdx + 1}`,
        gain: vca.gain ?? 1,
        muted: vca.muted ?? false,
        solo: vca.solo ?? false,
      });
    }
  }

  const mergedLanes: AutomationLane[] = [
    ...state.automationLanes.filter(
      (existing) =>
        !computed.automationLanes.some(
          (nl) => nl.trackId === existing.trackId && nl.param === existing.param,
        ),
    ),
    ...computed.automationLanes,
  ];

  const nextMeterMap = computed.meterNodes.length > 0 ? computed.meterNodes : state.meterMap;
  const nextTimeSignature: [number, number] =
    computed.meterNodes.length > 0
      ? [computed.meterNodes[0].num, computed.meterNodes[0].den]
      : state.timeSignature;

  return {
    stateA: {
      songId: state.songId,
      songTitle: state.songTitle,
      bpm: state.bpm,
      timeSignature: state.timeSignature,
      duration: state.duration,
      tracks: baseTracks,
      automationLanes: state.automationLanes,
      auxReturns: state.auxReturns,
      auxBuses: state.auxBuses,
      vcaGroups: state.vcaGroups,
      tempoMap: state.tempoMap,
      meterMap: state.meterMap,
      dimSolo: state.dimSolo,
      monoMaster: state.monoMaster,
    },
    stateB: {
      songId: state.songId,
      songTitle: state.songTitle,
      bpm: computed.primaryBpm ?? state.bpm,
      timeSignature: nextTimeSignature,
      duration: state.duration,
      tracks: nextTracks,
      automationLanes: mergedLanes,
      auxReturns: nextAuxReturns,
      auxBuses: nextAuxBuses,
      vcaGroups: nextVcaGroups,
      tempoMap: computed.tempoNodes.length > 0 ? computed.tempoNodes : state.tempoMap,
      meterMap: nextMeterMap,
      dimSolo: computed.dimSolo,
      monoMaster: computed.monoMaster,
    },
  };
}

export const Assistant: React.FC<AssistantProps> = ({ branchId, onStatusChange, onPrepareEdit }) => {
  const { refreshSession, refreshCredits } = useSession();
  const isMobile = useMobile();
  const { height: windowH } = useViewport();
  const songId = useDawStore((s) => s.songId);
  const tracks = useDawStore((s) => s.tracks);
  const matchTargetLufs = useDawStore((s) => s.matchTargetLufs);
  const setMatchTargetLufs = useDawStore((s) => s.setMatchTargetLufs);
  const setControlRoom = useDawStore((s) => s.setControlRoom);
  const ceilDb = useDawStore((s) => {
    const raw = getMasterLimiterDevice(s.tracks)?.params?.ceilingDb;
    return typeof raw === 'number' && Number.isFinite(raw) ? raw : -1.0;
  });

  const [input, setInput] = useState('');
  const [userPrompt, setUserPrompt] = useState<string | null>(null);
  const [plan, setPlan] = useState<StagedPlan | null>(null);
  const [selectedOpIndices, setSelectedOpIndices] = useState<Set<number>>(new Set());
  const [applied, setApplied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [statusStep, setStatusStep] = useState<string>('');
  const [errorText, setErrorText] = useState<string | null>(null);
  const [previewSide, setPreviewSide] = useState<PreviewSide>('A');
  const [opsPage, setOpsPage] = useState(0);
  const [quickPrompts, setQuickPrompts] = useState<QuickPrompt[]>(() => normalizeQuickPrompts([]));
  const [opsPerPage, setOpsPerPage] = useState<number>(3);
  const [priorTurns, setPriorTurns] = useState<PriorTurnRecord[]>([]);
  const [auditBusy, setAuditBusy] = useState(false);
  const [auditResult, setAuditResult] = useState<AuditResult | null>(null);
  const [maskingHint, setMaskingHint] = useState<string>('Clear');
  const [deltaRendering, setDeltaRendering] = useState(false);
  const [voiceActive, setVoiceActive] = useState(false);
  const [refSlots, setRefSlots] = useState<{
    refA: { clipId: number; name: string; gainDb: number; lufsNote: string } | null;
    refB: { clipId: number; name: string; gainDb: number; lufsNote: string } | null;
  }>({ refA: null, refB: null });
  const [activeRefCompare, setActiveRefCompare] = useState<'mix' | 'refA' | 'refB' | 'delta'>('mix');
  const pendingRefSlotRef = useRef<'refA' | 'refB'>('refA');

  const abortRef = useRef<AbortController | null>(null);
  const auditAbortRef = useRef<AbortController | null>(null);
  const refFileInputRef = useRef<HTMLInputElement | null>(null);
  const voiceCaptureRef = useRef<{
    unsubscribe: () => void;
    chunks: Float32Array[];
    startedAt: number;
    timerId: number | null;
  } | null>(null);
  const voiceReplyAudioRef = useRef<HTMLAudioElement | null>(null);
  const deltaReqSeqRef = useRef<number>(0);
  const previewSnapshotRef = useRef<PreviewSnapshot | null>(null);
  const diffListRef = useRef<HTMLDivElement | null>(null);
  const { height: diffListH } = useSize(diffListRef);

  const intLufsRef = useRef<HTMLSpanElement | null>(null);
  const shortLufsRef = useRef<HTMLSpanElement | null>(null);
  const truePeakRef = useRef<HTMLSpanElement | null>(null);
  const headroomRef = useRef<HTMLSpanElement | null>(null);
  const idleLufsPillRef = useRef<HTMLSpanElement | null>(null);
  const meterFillLRef = useRef<HTMLSpanElement | null>(null);
  const meterFillRRef = useRef<HTMLSpanElement | null>(null);

  const isIdle = !plan && !busy && !errorText;

  // Reset stateful priorTurns when opening a different song
  useEffect(() => {
    setPriorTurns([]);
    setAuditResult(null);
    setAuditBusy(false);
  }, [songId]);

  const trackCounts = useMemo(() => {
    const stems = tracks.filter((t) => t.id !== 'master' && t.mounted !== false);
    if (stems.length === 0) {
      return { active: 1, total: 1, label: '1 MASTER' };
    }
    const anySolo = stems.some((t) => Boolean(t.solo || t.mixer?.solo));
    const active = stems.filter((t) =>
      anySolo ? Boolean(t.solo || t.mixer?.solo) : !(t.muted || t.mixer?.muted),
    ).length;
    return { active, total: stems.length, label: `${active} / ${stems.length}` };
  }, [tracks]);

  const applyTelemetryDom = useCallback(
    (tele: Telemetry) => {
      const hasInt = Number.isFinite(tele.lufsIntegrated) && tele.lufsIntegrated > -69;
      const hasShort = Number.isFinite(tele.lufsShortTerm) && tele.lufsShortTerm > -69;
      const hasPeak = Number.isFinite(tele.truePeakMax) && tele.truePeakMax > -70;

      if (intLufsRef.current) {
        intLufsRef.current.textContent = hasInt ? `${tele.lufsIntegrated.toFixed(1)} LUFS` : '— LUFS';
        intLufsRef.current.classList.toggle('is-live', hasInt);
      }
      if (shortLufsRef.current) {
        shortLufsRef.current.textContent = hasShort ? `${tele.lufsShortTerm.toFixed(1)} LUFS` : '— LUFS';
        shortLufsRef.current.classList.toggle('is-live', hasShort);
      }
      if (truePeakRef.current) {
        truePeakRef.current.textContent = hasPeak ? `${tele.truePeakMax.toFixed(1)} dBTP` : '— dBTP';
        truePeakRef.current.classList.toggle('is-warn', hasPeak && tele.truePeakMax > -1.0 && tele.truePeakMax <= -0.1);
        truePeakRef.current.classList.toggle('is-hot', hasPeak && tele.truePeakMax > -0.1);
      }
      if (headroomRef.current) {
        if (hasInt) {
          const deltaLu = matchTargetLufs - tele.lufsIntegrated;
          const sign = deltaLu >= 0 ? '+' : '';
          headroomRef.current.textContent = `${sign}${deltaLu.toFixed(1)} LU · ${ceilDb.toFixed(1)} dBTP`;
          headroomRef.current.classList.toggle('is-hot', deltaLu < -1.0);
          headroomRef.current.classList.toggle('is-live', Math.abs(deltaLu) <= 1.0);
        } else {
          headroomRef.current.textContent = `Ceil ${ceilDb.toFixed(1)} dBTP`;
          headroomRef.current.classList.remove('is-hot', 'is-live');
        }
      }
      if (idleLufsPillRef.current) {
        idleLufsPillRef.current.textContent = `${matchTargetLufs.toFixed(0)} LUFS`;
      }
      if (meterFillLRef.current) {
        const rawL = Number.isFinite(tele.leftPeak) ? tele.leftPeak : 0;
        const clampedL = tele.playing && rawL > 0.008 ? Math.max(0, Math.min(1, rawL)) : 0;
        meterFillLRef.current.style.transform = `scaleX(${clampedL.toFixed(3)})`;
        meterFillLRef.current.style.opacity = clampedL > 0 ? '1' : '0';
      }
      if (meterFillRRef.current) {
        const rawR = Number.isFinite(tele.rightPeak) ? tele.rightPeak : 0;
        const clampedR = tele.playing && rawR > 0.008 ? Math.max(0, Math.min(1, rawR)) : 0;
        meterFillRRef.current.style.transform = `scaleX(${clampedR.toFixed(3)})`;
        meterFillRRef.current.style.opacity = clampedR > 0 ? '1' : '0';
      }

      const collision = summarizeLiveMasking(useDawStore.getState().tracks, dspHost.getAllTrackErbMasking());
      const nextHint = collision ? collision.label : 'Clear';
      setMaskingHint((prev) => (prev === nextHint ? prev : nextHint));
    },
    [matchTargetLufs, ceilDb],
  );

  // Real-time telemetry subscription (active on both Desktop and Mobile)
  useEffect(() => {
    if (!isIdle) return;
    applyTelemetryDom(dspHost.getTelemetry());
    return dspHost.subscribeTelemetry(applyTelemetryDom);
  }, [isIdle, applyTelemetryDom]);

  // Dynamically measure staged-diff list height so pagination keeps zero internal scrolling
  useLayoutEffect(() => {
    const el = diffListRef.current;
    if (!el || typeof window === 'undefined') return;
    const cs = window.getComputedStyle(el);
    const gapPx = parseFloat(cs.rowGap || cs.gap) || 4;
    const flexGrow = parseFloat(cs.flexGrow) || 0;
    const maxH = parseFloat(cs.maxHeight);
    const hasMaxH = Number.isFinite(maxH) && maxH > 0;
    const availH =
      flexGrow === 0 && hasMaxH
        ? maxH
        : hasMaxH && el.clientHeight > 0
          ? Math.min(el.clientHeight, maxH)
          : el.clientHeight;
    if (availH <= 0) return;
    const rowNode = el.querySelector<HTMLElement>('.diff-row');
    const fallbackRowH = isMobile ? 48 : 38;
    const rowH = rowNode && rowNode.getBoundingClientRect().height > 0 ? rowNode.getBoundingClientRect().height : fallbackRowH;
    const next = Math.max(1, Math.floor((availH + gapPx) / (rowH + gapPx)));
    setOpsPerPage((prev) => (prev === next ? prev : next));
  }, [diffListH, windowH, plan?.operations.length, isMobile]);

  const activeRoles = useMemo(() => {
    const set = new Set<string>();
    for (const t of tracks) {
      if (t.id === 'master' || t.mounted === false) continue;
      set.add(toBackendRole(t));
    }
    return Array.from(set).sort();
  }, [tracks]);

  const rolesKey = activeRoles.join(',');

  // Dynamically load contextual producer prompts from /api/editor/prompts
  useEffect(() => {
    const controller = new AbortController();
    const tele = dspHost.getTelemetry();
    const measured =
      Number.isFinite(tele.lufsIntegrated) && tele.lufsIntegrated > -69
        ? tele.lufsIntegrated
        : undefined;

    assistantClient
      .prompts(activeRoles, measured, controller.signal)
      .then((res) => {
        const raw = (res as { prompts?: unknown[] })?.prompts;
        if (!Array.isArray(raw)) return;
        setQuickPrompts(normalizeQuickPrompts(raw));
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          console.warn('[assistant] Could not refresh contextual prompts:', err);
        }
      });

    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rolesKey]);

  const restorePreviewAudio = useCallback(() => {
    deltaReqSeqRef.current += 1;
    setDeltaRendering(false);
    dawEngine.stopAuditionBuffer();
    const snap = previewSnapshotRef.current;
    if (!snap) {
      setPreviewSide('A');
      return;
    }
    restorePreviewAudioSnapshot(snap);
    previewSnapshotRef.current = null;
    setPreviewSide('A');
  }, []);

  const stopVoiceCaptureSilently = useCallback(() => {
    const active = voiceCaptureRef.current;
    if (active) {
      voiceCaptureRef.current = null;
      if (active.timerId !== null) window.clearTimeout(active.timerId);
      active.unsubscribe();
      dspHost.setCaptureActive(false);
    }
    if (voiceReplyAudioRef.current) {
      voiceReplyAudioRef.current.pause();
      voiceReplyAudioRef.current = null;
    }
    setVoiceActive(false);
  }, []);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      auditAbortRef.current?.abort();
      stopVoiceCaptureSilently();
      restorePreviewAudio();
    };
  }, [restorePreviewAudio, stopVoiceCaptureSilently]);

  useEffect(() => {
    onStatusChange?.({
      matched: Boolean(plan),
      deltaLufs: plan?.loudnessMatch.deltaLufs ?? 0.0,
      previewSide: plan ? previewSide : null,
      busy,
    });
  }, [onStatusChange, plan, previewSide, busy]);

  const applyPreviewAudio = useCallback(
    (targetPlan: StagedPlan, indices?: ReadonlySet<number>, deltaMode = false) => {
      restorePreviewAudio();
      const state = useDawStore.getState();
      const chosenOps = indices
        ? targetPlan.operations.filter((_, i) => indices.has(i))
        : targetPlan.operations;
      if (chosenOps.length === 0) {
        setPreviewSide('A');
        return;
      }

      const computed = computeNextStateForOps(chosenOps, state);

      if (deltaMode) {
        // True B − A acoustic phase-null delta audition across ALL EQ, comp, reverb, delay, volume, pan, spatial & master edits
        const reqSeq = ++deltaReqSeqRef.current;
        const totalDur = Math.max(1, state.duration || 30);
        const nowPlayhead = dspHost.getPlayhead() || state.playhead || 0;
        const start = clamp(
          targetPlan.range?.startSec ?? state.selection?.start ?? nowPlayhead,
          0,
          Math.max(0, totalDur - 0.5),
        );
        const end = clamp(
          targetPlan.range?.endSec ?? state.selection?.end ?? start + 6.0,
          start + 0.5,
          Math.min(totalDur, start + 12.0),
        );
        const { stateA, stateB } = buildPhaseNullSnapshots(state, computed);

        setPreviewSide('delta');
        setDeltaRendering(true);

        void (async () => {
          try {
            const deltaRes = await dawEngine.renderPhaseNullDelta(
              stateA,
              stateB,
              { start, end },
              { maxSec: Math.max(1, end - start) },
            );
            if (deltaReqSeqRef.current !== reqSeq) return;
            if (useDawStore.getState().isPlaying) {
              dawEngine.pauseTransport();
            }
            await dawEngine.auditionBuffer(deltaRes.deltaNull, deltaRes.sampleRate);
          } catch (err) {
            if (deltaReqSeqRef.current !== reqSeq) return;
            toast.error(sanitizeUiError(err, 'Phase-null delta audition failed'));
            setPreviewSide('A');
          } finally {
            if (deltaReqSeqRef.current === reqSeq) {
              setDeltaRendering(false);
            }
          }
        })();
        return;
      }

      const affectedIds = new Set<string>(['master']);
      for (const id of computed.trackDevices.keys()) affectedIds.add(id);
      for (const id of computed.trackBuses.keys()) affectedIds.add(id);
      for (const id of computed.trackMixers.keys()) affectedIds.add(id);
      for (const id of computed.trackSpatials.keys()) affectedIds.add(id);
      for (const lane of computed.automationLanes) affectedIds.add(lane.trackId);
      for (const vca of computed.vcaUpdates) {
        for (const memberId of vca.memberTrackIds ?? []) affectedIds.add(memberId);
        for (const removedId of vca.removedTrackIds ?? []) affectedIds.add(removedId);
      }
      for (const aux of computed.auxUpdates) affectedIds.add(aux.trackId);

      const touchedAuxByTrack = new Map<string, Set<number>>();
      for (const aux of computed.auxUpdates) {
        if (aux.sendLevel === undefined && aux.preFader === undefined) continue;
        const set = touchedAuxByTrack.get(aux.trackId) ?? new Set<number>();
        set.add(aux.auxIdx);
        touchedAuxByTrack.set(aux.trackId, set);
      }

      const snapTracks = new Map<string, TrackSnapshot>();
      for (const id of affectedIds) {
        const t = state.tracks.find((item) => item.id === id);
        if (!t) continue;
        snapTracks.set(id, {
          id,
          volume: t.mixer?.volume ?? t.volume ?? 1,
          pan: t.mixer?.pan ?? t.pan ?? 0,
          muted: Boolean(t.mixer?.muted ?? t.muted),
          solo: Boolean(t.mixer?.solo ?? t.solo),
          devices: structuredClone(t.devices ?? []),
          bus: {
            ...DEFAULT_BUS,
            ...(t.bus ?? {}),
            ...(t.bus?.sends ? { sends: structuredClone(t.bus.sends) } : {}),
          },
          spatial: {
            ...DEFAULT_SPATIAL,
            ...(t.spatial ?? {}),
            orbitKeyframes: structuredClone(t.spatial?.orbitKeyframes ?? []),
          },
          automationParams: computed.automationLanes
            .filter((l) => l.trackId === id)
            .map((l) => l.param),
          touchedAuxIndices: Array.from(touchedAuxByTrack.get(id) ?? []),
        });
      }

      previewSnapshotRef.current = {
        tracks: snapTracks,
        existingLanes: structuredClone(state.automationLanes),
        bpm: state.bpm,
        tempoMap: structuredClone(state.tempoMap ?? []),
        meterMap: structuredClone(state.meterMap ?? []),
        timeSignature: [...state.timeSignature] as [number, number],
        vcaGroups: structuredClone(state.vcaGroups ?? []),
        touchedVcaIndices: Array.from(new Set(computed.vcaUpdates.map((v) => v.vcaIdx))),
        dimSolo: state.dimSolo,
        monoMaster: state.monoMaster,
        auxReturns: structuredClone(state.auxReturns),
        auxBuses: { ...(state.auxBuses ?? {}) },
        controlRoom: structuredClone(state.controlRoom),
        hasWclapUpdates: computed.hasWclapUpdates,
      };

      for (const [id, devices] of computed.trackDevices.entries()) {
        dawEngine.updateTrackDevices(id, devices);
      }
      for (const [id, mixer] of computed.trackMixers.entries()) {
        dawEngine.updateTrackMixer(id, mixer);
      }
      for (const [id, spatial] of computed.trackSpatials.entries()) {
        dawEngine.updateTrackSpatial(id, spatial);
      }
      for (const lane of computed.automationLanes) {
        dawEngine.setAutomationLane(lane, computed.automationDeviceKinds.get(lane.id));
      }
      if (computed.tempoNodes.length > 0) {
        dawEngine.setTempoMap(computed.tempoNodes);
        if (computed.primaryBpm !== null) {
          dawEngine.setBpm(computed.primaryBpm);
        }
      }
      if (computed.meterNodes.length > 0) {
        dawEngine.setMeterMap(computed.meterNodes);
      }
      for (const vca of computed.vcaUpdates) {
        if (vca.gain !== undefined) dawEngine.setVcaGain(vca.vcaIdx, vca.gain);
        if (vca.muted !== undefined) dawEngine.setVcaMute(vca.vcaIdx, vca.muted);
        if (vca.solo !== undefined) dawEngine.setVcaSolo(vca.vcaIdx, vca.solo);
        for (const removedId of vca.removedTrackIds ?? []) {
          dawEngine.setTrackVca(removedId, null);
        }
        for (const memberId of vca.memberTrackIds ?? []) {
          dawEngine.setTrackVca(memberId, vca.vcaIdx);
        }
      }
      let auxReturnsChanged = false;
      const previewAuxReturns: AuxReturns = structuredClone(state.auxReturns);
      for (const aux of computed.auxUpdates) {
        if (aux.sendLevel !== undefined || aux.preFader !== undefined) {
          const updatedBus = computed.trackBuses.get(aux.trackId);
          const slot = updatedBus?.sends?.find((s) => s.auxIdx === aux.auxIdx);
          if (slot) {
            dawEngine.setTrackSend(aux.trackId, slot);
          } else if (aux.sendLevel !== undefined) {
            dawEngine.setTrackSend(aux.trackId, {
              auxIdx: aux.auxIdx,
              gain: aux.sendLevel,
              tap: aux.preFader ? 'pre-fader' : 'post-fader',
            });
          }
        }
        if (aux.soloSafe !== undefined) {
          dawEngine.setTrackSoloSafe(aux.trackId, aux.soloSafe);
        }
        if (aux.returnId && (aux.returnGainDb !== undefined || aux.soloSafe !== undefined)) {
          const ch = previewAuxReturns[aux.returnId];
          if (aux.returnGainDb !== undefined) ch.gainDb = aux.returnGainDb;
          if (aux.soloSafe !== undefined) ch.soloSafe = aux.soloSafe;
          auxReturnsChanged = true;
        }
      }
      if (auxReturnsChanged) {
        dawEngine.syncAuxReturns(previewAuxReturns);
      }
      if (computed.controlRoom) {
        const mergedControlRoom: ControlRoomState = {
          ...state.controlRoom,
          ...computed.controlRoom,
        };
        dawEngine.setMonitorState(mergedControlRoom);
        if (computed.controlRoom.calBands) {
          for (const band of expandCalBandsForMonitor(computed.controlRoom.calBands)) {
            dawEngine.setMonitorCalBand(band.band, band.freq, band.gainDb, band.q);
          }
        }
      }
      if (computed.hasWclapUpdates) {
        const previewTracks: DAWTrack[] = state.tracks.map((t) => {
          const nextDevs = computed.trackDevices.get(t.id);
          return nextDevs ? { ...t, devices: nextDevs } : t;
        });
        void wclapHost.hydrateTracks(previewTracks, previewAuxReturns, state.auxBuses);
      }

      // Loudness-matched compensationDb on master bus so A/B compares at Δ 0.0 LUFS
      // unless match_lufs explicitly disabled autoLevelPreview
      const compDb =
        computed.matchAutoLevelPreview === false ? 0 : targetPlan.loudnessMatch.compensationDb || 0;
      const masterBus = computed.trackBuses.get('master') ?? {
        ...DEFAULT_BUS,
        ...(state.tracks.find((t) => t.id === 'master')?.bus ?? {}),
      };
      for (const [id, bus] of computed.trackBuses.entries()) {
        if (id !== 'master') dawEngine.updateTrackBus(id, bus);
      }
      dawEngine.updateTrackBus('master', {
        ...masterBus,
        trimDb: clamp(masterBus.trimDb + compDb, -24, 24),
      });

      setPreviewSide('B');
    },
    [restorePreviewAudio],
  );

  const runStage2Audit = useCallback(
    (turnId: string, stagedPlan: StagedPlan, targetSongId?: string) => {
      auditAbortRef.current?.abort();
      const ctrl = new AbortController();
      auditAbortRef.current = ctrl;
      setAuditBusy(true);
      setAuditResult(null);

      void (async () => {
        try {
          const wavB64 = await renderAuditPreviewWavBase64(stagedPlan.range, stagedPlan.operations);
          if (ctrl.signal.aborted || !wavB64) {
            setAuditBusy(false);
            return;
          }
          const audited = await requestAssistantAudit(
            {
              turnId,
              songId: targetSongId,
              previewAudioB64: wavB64,
              plan: stagedPlan,
              operations: stagedPlan.operations,
            },
            ctrl.signal,
          );
          if (!ctrl.signal.aborted) {
            setAuditResult(audited);
          }
        } catch (err) {
          if (!ctrl.signal.aborted) {
            console.warn('[assistant] Non-blocking acoustic check skipped:', err);
          }
        } finally {
          if (auditAbortRef.current === ctrl) {
            auditAbortRef.current = null;
          }
          if (!ctrl.signal.aborted) {
            setAuditBusy(false);
          }
        }
      })();
    },
    [],
  );

  const handleSelectAuditionMode = (mode: PreviewSide) => {
    if (!plan) return;
    if (mode === 'A') {
      restorePreviewAudio();
      return;
    }
    applyPreviewAudio(plan, selectedOpIndices, mode === 'delta');
  };

  const handleToggleOpSelection = (opIndex: number) => {
    if (!plan || applied) return;
    setSelectedOpIndices((prev) => {
      const next = new Set(prev);
      if (next.has(opIndex)) next.delete(opIndex);
      else next.add(opIndex);
      if (previewSide === 'B' || previewSide === 'delta') {
        applyPreviewAudio(plan, next, previewSide === 'delta');
      }
      return next;
    });
  };

  const handleApplyPlan = () => {
    if (!plan || applied) return;
    const chosenOps = plan.operations.filter((_, idx) => selectedOpIndices.has(idx));
    if (chosenOps.length === 0) return;

    restorePreviewAudio();
    applyStagedOpsToStore(chosenOps, useDawStore.getState());

    const recordedTurn: PriorTurnRecord = {
      prompt: (userPrompt || plan.title || 'Mix adjustment').slice(0, 1000),
      appliedOps: chosenOps.slice(0, 16).map(sanitizeOperationForApi),
    };
    setPriorTurns((prev) => [...prev, recordedTurn].slice(-MAX_PRIOR_TURNS));

    setApplied(true);
    toast.success(`Applied ${chosenOps.length} mix diff${chosenOps.length === 1 ? '' : 's'}`);
  };

  const handleDismissPlan = () => {
    auditAbortRef.current?.abort();
    restorePreviewAudio();
    setPlan(null);
    setSelectedOpIndices(new Set());
    setUserPrompt(null);
    setApplied(false);
    setAuditBusy(false);
    setAuditResult(null);
    setErrorText(null);
    setOpsPage(0);
  };

  const handleScanMix = async () => {
    if (busy) return;
    auditAbortRef.current?.abort();
    restorePreviewAudio();
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setBusy(true);
    setErrorText(null);
    setApplied(false);
    setAuditBusy(false);
    setAuditResult(null);
    setOpsPage(0);
    setUserPrompt('Run masking, headroom & loudness scan.');
    setStatusStep('Measuring balance, masking & headroom...');

    try {
      const payload = buildAssistantPayload({ branchId, priorTurns });
      const snapshot: LocalScanSnapshot | null = payload.meterSnapshot ?? (await measureOfflineSnapshot());
      if (controller.signal.aborted) return;
      if (!snapshot) {
        setErrorText('Play the track briefly so live loudness and balance can be measured.');
        return;
      }
      const report = analyzeLocalMixSnapshot(snapshot, payload.targetLufs);

      if (controller.signal.aborted) return;

      const stagedOps = report.stagedOps;
      const lm = report.loudnessMatch;
      const nextPlan: StagedPlan = {
        id: `scan_${Date.now().toString(36)}`,
        title: 'MIX DIAGNOSTIC',
        rationale:
          report.summary.trim() ||
          `Measured ${snapshot.master.lufsI.toFixed(1)} LUFS against ${payload.targetLufs.toFixed(1)} LUFS target.`,
        loudnessMatch: {
          targetLufs: lm.targetLufs,
          measuredLufs: lm.measuredLufs,
          compensationDb: lm.abCompensationDb,
          deltaLufs: lm.deltaLufs,
        },
        operations: stagedOps,
      };
      const allIdx = new Set(stagedOps.map((_, i) => i));
      setPlan(nextPlan);
      setSelectedOpIndices(allIdx);
      if (stagedOps.length > 0) {
        applyPreviewAudio(nextPlan, allIdx, false);
      }
    } catch (err: unknown) {
      if (controller.signal.aborted) return;
      setErrorText(sanitizeUiError(err, 'Mix analysis failed'));
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      setBusy(false);
      setStatusStep('');
    }
  };

  const handleSubmitPrompt = async (promptText?: string) => {
    const trimmed = (promptText ?? input).trim();
    if (!trimmed || busy) return;

    const run = async (retry: boolean): Promise<void> => {
      if (
        !retry &&
        !(await openGate({
          steps: ['login', 'terms', 'funding'],
          action: 'studio',
        }))
      ) {
        return;
      }

      auditAbortRef.current?.abort();
      restorePreviewAudio();
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;

      setInput('');
      setUserPrompt(trimmed);
      setBusy(true);
      setErrorText(null);
      setApplied(false);
      setAuditBusy(false);
      setAuditResult(null);
      setOpsPage(0);
      setStatusStep('Analyzing session balance...');

      const streamedOps: StagedOp[] = [];
      let resolvedPlan: StagedPlan | null = null;
      let capturedTurnId: string | undefined;
      let streamError: string | null = null;

      try {
        const payload = buildAssistantPayload({ branchId, priorTurns });
        const result = await assistantClient.turn(
          {
            ...(payload as Record<string, unknown>),
            prompt: trimmed,
            stream: true,
          } as any,
          {
            signal: controller.signal,
            onEvent: (ev) => {
              const type = String(ev.type || '');
              if (type === 'status' && typeof ev.step === 'string') {
                setStatusStep(ev.step);
              } else if (type === 'operation' && ev.operation && typeof ev.operation === 'object') {
                streamedOps.push(ev.operation as StagedOp);
              } else if ((type === 'plan' || type === 'done') && ev.plan && typeof ev.plan === 'object') {
                resolvedPlan = ev.plan as StagedPlan;
                if (type === 'done' && typeof ev.turnId === 'string' && ev.turnId.trim()) {
                  capturedTurnId = ev.turnId.trim();
                }
              } else if (type === 'error' && typeof ev.message === 'string') {
                streamError = ev.message;
              }
            },
          },
        );

        if (controller.signal.aborted) return;
        if (streamError) throw new Error(streamError);

        if (!capturedTurnId && typeof (result as Record<string, unknown>)?.turnId === 'string') {
          capturedTurnId = String((result as Record<string, unknown>).turnId).trim() || undefined;
        }

        const finalPlan: StagedPlan | null =
          resolvedPlan ??
          ((result as Record<string, unknown>)?.plan as StagedPlan | undefined) ??
          (streamedOps.length > 0
            ? {
                id: `turn_${Date.now().toString(36)}`,
                title: 'STAGED MIX EDITS',
                rationale: String(
                  (result as Record<string, unknown>)?.summary ||
                    'Staged edits ready for loudness-matched audition.',
                ),
                loudnessMatch: {
                  targetLufs: matchTargetLufs,
                  measuredLufs: null,
                  compensationDb: 0,
                  deltaLufs: 0,
                },
                operations: streamedOps,
              }
            : null);

        if (!finalPlan) {
          throw new Error('No mix edits returned for that request.');
        }

        const allIdx = new Set(finalPlan.operations.map((_, i) => i));
        setPlan(finalPlan);
        setSelectedOpIndices(allIdx);
        if (finalPlan.operations.length > 0) {
          applyPreviewAudio(finalPlan, allIdx, false);
          if (capturedTurnId) {
            runStage2Audit(capturedTurnId, finalPlan, payload.songId);
          }
        }
        void refreshSession();
        void refreshCredits();
      } catch (err: unknown) {
        if (controller.signal.aborted) return;
        if (err instanceof UnpaidError) {
          if (abortRef.current === controller) abortRef.current = null;
          setBusy(false);
          setStatusStep('');
          if (
            !retry &&
            (await openGate({
              steps: ['terms', 'funding'],
              action: 'studio',
              reason: 'Out of credits. Add credits to continue.',
              force: true,
            }))
          ) {
            return run(true);
          }
          setInput(trimmed);
          setUserPrompt(null);
          return;
        }
        setErrorText(sanitizeUiError(err, 'Mix assistant request failed'));
      } finally {
        if (abortRef.current === controller) abortRef.current = null;
        setBusy(false);
        setStatusStep('');
      }
    };

    return run(false);
  };

  const handleMatchReferenceFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || busy) return;

    auditAbortRef.current?.abort();
    restorePreviewAudio();
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setBusy(true);
    setErrorText(null);
    setApplied(false);
    setAuditBusy(false);
    setAuditResult(null);
    setOpsPage(0);
    setUserPrompt(`Match reference: ${file.name}`);
    setStatusStep('Analyzing reference tone, loudness & stereo width...');

    try {
      const refBuf = await decodeAudioBuffer(await file.arrayBuffer());
      if (controller.signal.aborted) return;

      const state = useDawStore.getState();
      const totalDur = Math.max(1, state.duration || 30);
      const startSec = clamp(state.selection?.start ?? 0, 0, Math.max(0, totalDur - 1));
      const endSec = clamp(state.selection?.end ?? Math.min(totalDur, startSec + 16), startSec + 1, totalDur);
      const audibleTrackIds = state.tracks
        .filter((t) => t.mounted !== false && !(t.muted || t.mixer?.muted) && t.clips.length > 0)
        .map((t) => t.id);

      let userLeft: Float32Array | null = null;
      let userRight: Float32Array | null = null;
      let sampleRate = refBuf.sampleRate || 48000;

      if (audibleTrackIds.length > 0) {
        try {
          const wavBlob = await dawEngine.render(audibleTrackIds, endSec, false, startSec);
          const parsed = parseWav(await wavBlob.arrayBuffer(), { strict: false });
          if (parsed && parsed.totalFrames > 0) {
            sampleRate = parsed.sampleRate;
            userLeft = new Float32Array(parsed.totalFrames);
            userRight = new Float32Array(parsed.totalFrames);
            for (let i = 0; i < parsed.totalFrames; i++) {
              userLeft[i] = parsed.readSample(i, 0);
              userRight[i] = parsed.readSample(i, parsed.channels > 1 ? 1 : 0);
            }
          }
        } catch (renderErr) {
          console.warn('[assistant] Master bounce unavailable for reference match, using clip buffer:', renderErr);
        }
      }

      if (!userLeft || !userRight) {
        const master = state.tracks.find((t) => t.id === 'master') ?? state.tracks[0];
        const clip = master?.clips[0];
        const masterBuf = master && clip ? dawEngine.getClipAudioBuffer(master.id, clip.id) : undefined;
        if (!masterBuf || masterBuf.length === 0) {
          throw new Error('Load or play audio in the timeline before matching a reference track.');
        }
        sampleRate = masterBuf.sampleRate || 48000;
        userLeft = masterBuf.getChannelData(0);
        userRight = masterBuf.numberOfChannels > 1 ? masterBuf.getChannelData(1) : userLeft;
      }

      const refLeft = refBuf.getChannelData(0);
      const refRight = refBuf.numberOfChannels > 1 ? refBuf.getChannelData(1) : refLeft;
      const targetSlot = pendingRefSlotRef.current;
      const uploadedRef = dspHost.uploadClip(`assistant:${targetSlot}`, file.name, refBuf);
      const refMeasured = await measureLoudness([refLeft, refRight], refBuf.sampleRate || sampleRate).catch(
        () => null,
      );
      const result = await runReferenceMatchOffThread({
        userLeft,
        userRight,
        refLeft,
        refRight,
        sampleRate,
      });
      if (controller.signal.aborted) return;

      const refGainDb =
        refMeasured && Number.isFinite(refMeasured.lufsIntegrated) && refMeasured.lufsIntegrated > -65
          ? clamp(Number((result.afterMetrics.lufsI - refMeasured.lufsIntegrated).toFixed(1)), -24, 6)
          : 0;
      const slotInfo = {
        clipId: uploadedRef.clipId,
        name: file.name,
        gainDb: refGainDb,
        lufsNote: refMeasured ? `${refMeasured.lufsIntegrated.toFixed(1)} LUFS` : '',
      };
      setRefSlots((prev) => ({ ...prev, [targetSlot]: slotInfo }));
      setActiveRefCompare('mix');
      setControlRoom({
        refClipId: slotInfo.clipId,
        refGainDb: slotInfo.gainDb,
        refActive: false,
        refDelta: false,
        refLabel: `${targetSlot === 'refA' ? 'Ref A' : 'Ref B'}: ${slotInfo.name}`,
        refLufsNote: slotInfo.lufsNote,
      });

      const staged = matchResultToStagedPlan(result, file.name);
      const allIdx = new Set(staged.operations.map((_, i) => i));
      setPlan(staged);
      setSelectedOpIndices(allIdx);
      setOpsPage(0);
      if (staged.operations.length > 0) {
        applyPreviewAudio(staged, allIdx, false);
      }
      toast.success(`Reference ${targetSlot === 'refA' ? 'A' : 'B'} ready to compare`);
    } catch (err) {
      if (!controller.signal.aborted) {
        setErrorText(sanitizeUiError(err, 'Reference match failed'));
      }
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      setBusy(false);
      setStatusStep('');
    }
  };

  const handleVoiceTurn = async (
    params: { audioBytes?: Uint8Array; prompt?: string; sessionDurationSec: number },
    retry = false,
  ): Promise<void> => {
    const controller = new AbortController();
    abortRef.current?.abort();
    abortRef.current = controller;

    setBusy(true);
    setErrorText(null);
    setApplied(false);
    setAuditBusy(false);
    setAuditResult(null);
    setStatusStep('Running Talk Assistant turn...');

    try {
      const state = useDawStore.getState();
      const targetSongId = state.songId || songId || 'session';
      const liveRes = await runCompanionTurn(
        {
          songId: targetSongId,
          ...(params.audioBytes
            ? { audioBase64: uint8ToBase64(params.audioBytes), mimeType: 'audio/wav' }
            : {}),
          ...(params.prompt?.trim() ? { prompt: params.prompt.trim() } : {}),
          sessionDurationSec: Math.max(1, Math.min(180, Math.round(params.sessionDurationSec))),
          selectedTrackId: state.selectedTrackId,
          playheadSec: dspHost.getPlayhead() || state.playhead || 0,
          selection: state.selection,
          snapshot: buildAssistantPayload({ branchId, priorTurns }),
        },
        { signal: controller.signal },
      );
      if (controller.signal.aborted) return;

      const actions = Array.isArray(liveRes.actions) ? liveRes.actions : [];
      const dispatched = applyCompanionActions(actions, { onPrepareEdit });

      if (dispatched.stagedOps.length > 0) {
        const nextPlan: StagedPlan = {
          id: `voice-companion-${Date.now()}`,
          title: dispatched.stageTitle || 'TALK ASSISTANT',
          rationale:
            dispatched.stageRationale ||
            liveRes.reply ||
            'Staged talk assistant adjustments on preview branch.',
          loudnessMatch: {
            targetLufs: dispatched.targetLufs ?? matchTargetLufs,
            measuredLufs: null,
            compensationDb: dispatched.compensationDb,
            deltaLufs: 0,
          },
          operations: dispatched.stagedOps,
        };
        const allIdx = new Set(dispatched.stagedOps.map((_, i) => i));
        setPlan(nextPlan);
        setSelectedOpIndices(allIdx);
        setOpsPage(0);
        applyPreviewAudio(nextPlan, allIdx, false);
      } else if (dispatched.preparedEdit) {
        const pe = dispatched.preparedEdit;
        const rangePart =
          typeof pe.startSec === 'number' && typeof pe.endSec === 'number'
            ? ` (${formatShortTime(pe.startSec)}–${formatShortTime(pe.endSec)})`
            : '';
        const crPart = typeof pe.estimatedCredits === 'number' ? ` · ${pe.estimatedCredits} CR` : '';
        toast.success(
          `Prepared ${pe.task.toUpperCase()}${rangePart}${crPart} — review & confirm in Deck`,
        );
      } else if (liveRes.reply) {
        toast.success(liveRes.reply);
      }

      if (liveRes.audioBase64) {
        const mime = liveRes.mimeType || 'audio/wav';
        const replyAudio = new Audio(`data:${mime};base64,${liveRes.audioBase64}`);
        voiceReplyAudioRef.current = replyAudio;
        void replyAudio.play().catch((playErr) => {
          console.warn('[assistant] Could not auto-play voice companion reply audio:', playErr);
        });
      }

      void refreshSession();
      void refreshCredits();
    } catch (err) {
      if (controller.signal.aborted) return;
      if (err instanceof UnpaidError && !retry) {
        setBusy(false);
        setStatusStep('');
        if (
          await openGate({
            steps: ['terms', 'funding'],
            action: 'studio',
            reason: 'Out of credits. Add credits to continue.',
            force: true,
          })
        ) {
          return handleVoiceTurn(params, true);
        }
        return;
      }
      setErrorText(sanitizeUiError(err, 'Talk Assistant turn failed'));
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      setBusy(false);
      setStatusStep('');
    }
  };

  const finishVoiceCapture = useCallback(async () => {
    const active = voiceCaptureRef.current;
    if (!active) {
      setVoiceActive(false);
      return;
    }
    voiceCaptureRef.current = null;
    if (active.timerId !== null) window.clearTimeout(active.timerId);
    active.unsubscribe();
    dspHost.setCaptureActive(false);
    setVoiceActive(false);

    if (active.chunks.length === 0) {
      toast.info('No microphone audio captured.');
      return;
    }
    const elapsedSec = Math.max(1, (Date.now() - active.startedAt) / 1000);
    const sourceRate = dspHost.sampleRate || 48000;
    const mono16k = resampleMono(active.chunks, sourceRate, 16000);
    if (mono16k.length === 0) return;
    const wavBytes = encodeWav([mono16k], 16000, 16, { dither: false });
    await handleVoiceTurn({ audioBytes: wavBytes, sessionDurationSec: elapsedSec }, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [branchId, matchTargetLufs, onPrepareEdit, priorTurns, songId]);

  const handleToggleVoiceCompanion = async () => {
    if (busy) return;
    if (voiceActive) {
      await finishVoiceCapture();
      return;
    }
    if (!(await openGate({ steps: ['login', 'terms', 'funding'], action: 'studio' }))) {
      toast.info('Sign in with microphone access to use Talk Assistant.');
      return;
    }
    try {
      await dspHost.init();
      const connected = await dspHost.ensureMicInputConnected();
      if (!connected) {
        toast.error('Microphone access is required for Talk Assistant.');
        return;
      }
      const chunks: Float32Array[] = [];
      const unsubscribe = dspHost.subscribeCaptureChunks((left, right) => {
        if (left.length === 0) return;
        const mono = new Float32Array(left.length);
        const hasRight = right.length === left.length;
        for (let i = 0; i < left.length; i++) {
          mono[i] = hasRight ? (left[i] + right[i]) * 0.5 : left[i];
        }
        chunks.push(mono);
      });
      const timerId = window.setTimeout(() => {
        void finishVoiceCapture();
      }, 20_000);
      voiceCaptureRef.current = {
        unsubscribe,
        chunks,
        startedAt: Date.now(),
        timerId,
      };
      dspHost.setCaptureActive(true);
      setVoiceActive(true);
    } catch (err) {
      console.warn('[assistant] Could not start Voice Companion capture:', err);
      toast.error('Could not start Talk Assistant microphone capture.');
    }
  };

  const selectedCount = plan
    ? plan.operations.reduce((cnt, _, idx) => cnt + (selectedOpIndices.has(idx) ? 1 : 0), 0)
    : 0;
  const handleSelectRefCompare = (mode: 'mix' | 'refA' | 'refB' | 'delta') => {
    if (mode === 'refA' && !refSlots.refA) {
      pendingRefSlotRef.current = 'refA';
      refFileInputRef.current?.click();
      return;
    }
    if (mode === 'refB' && !refSlots.refB) {
      pendingRefSlotRef.current = 'refB';
      refFileInputRef.current?.click();
      return;
    }
    setActiveRefCompare(mode);
    if (mode === 'mix') {
      setControlRoom({ refActive: false, refDelta: false });
    } else if (mode === 'refA' && refSlots.refA) {
      setControlRoom({
        refClipId: refSlots.refA.clipId,
        refGainDb: refSlots.refA.gainDb,
        refActive: true,
        refDelta: false,
        refLabel: `Ref A: ${refSlots.refA.name}`,
        refLufsNote: refSlots.refA.lufsNote,
      });
    } else if (mode === 'refB' && refSlots.refB) {
      setControlRoom({
        refClipId: refSlots.refB.clipId,
        refGainDb: refSlots.refB.gainDb,
        refActive: true,
        refDelta: false,
        refLabel: `Ref B: ${refSlots.refB.name}`,
        refLufsNote: refSlots.refB.lufsNote,
      });
    } else if (mode === 'delta') {
      const slot = refSlots.refB && activeRefCompare === 'refB' ? refSlots.refB : (refSlots.refA ?? refSlots.refB);
      if (slot) {
        setControlRoom({
          refClipId: slot.clipId,
          refGainDb: slot.gainDb,
          refActive: false,
          refDelta: true,
        });
      }
    }
  };

  const totalOpPages = plan ? Math.max(1, Math.ceil(plan.operations.length / opsPerPage)) : 1;
  const safeOpPage = Math.max(0, Math.min(totalOpPages - 1, opsPage));
  const visibleOps = plan
    ? plan.operations
        .map((op, origIdx) => ({ op, origIdx }))
        .slice(safeOpPage * opsPerPage, (safeOpPage + 1) * opsPerPage)
    : [];

  const flaggedPills = useMemo(() => {
    if (!auditResult || auditResult.passed) return [];
    return AUDIT_CHECK_PILLS.filter((pill) => auditResult.checks[pill.key]?.detected);
  }, [auditResult]);

  return (
    <div className={`asst-panel ${isIdle ? 'is-idle' : 'has-active-card'}`}>
      <input
        ref={refFileInputRef}
        type="file"
        accept="audio/*"
        hidden
        aria-label="Choose reference audio track"
        onChange={(e) => void handleMatchReferenceFile(e)}
      />
      <div className="asst-feed">
        {busy && (
          <div className="msg-asst-card is-loading">
            <div className="asst-card-head">
              <span className="asst-card-title">
                <Loader2 size={12} className="toolbox-spin-icon" />
                <span>STAGING PLAN</span>
              </span>
              <Tooltip title="Stop analysis" description="Cancel the current mix assistant request">
                <button
                  type="button"
                  className="asst-dismiss-btn"
                  onClick={() => abortRef.current?.abort()}
                >
                  STOP
                </button>
              </Tooltip>
            </div>
            <div className="asst-diag">{statusStep || 'Analyzing mix...'}</div>
          </div>
        )}

        {errorText && !busy && (
          <div className="msg-asst-card is-error" role="alert">
            <div className="asst-card-head">
              <span className="asst-card-title">ASSISTANT</span>
              <Tooltip title="Dismiss error" description="Clear this status message">
                <button
                  type="button"
                  className="asst-dismiss-btn"
                  onClick={handleDismissPlan}
                  aria-label="Dismiss error"
                >
                  <X size={12} />
                </button>
              </Tooltip>
            </div>
            <div className="asst-diag">{errorText}</div>
          </div>
        )}

        {plan && !busy && (
          <div className="msg-asst-card">
            {/* Top Audition Switcher (A · Orig | B · Diff | Δ · Null) + Live Acoustic Check Badge */}
            <div className="asst-card-head">
              <div
                className="asst-audit-row"
                role="group"
                aria-label="Loudness-matched audition mode"
              >
                {(
                  [
                    { id: 'A' as const, label: 'A · Orig' },
                    { id: 'B' as const, label: 'B · Diff' },
                    { id: 'delta' as const, label: 'Δ · Null' },
                  ] as const
                ).map((mode) => {
                  const active = previewSide === mode.id;
                  return (
                    <button
                      key={mode.id}
                      type="button"
                      aria-pressed={active}
                      disabled={applied}
                      className={`asst-delta-toggle ${active ? 'active' : ''}`}
                      onClick={() => handleSelectAuditionMode(mode.id)}
                    >
                      {mode.id === 'delta' && deltaRendering ? 'Δ · …' : mode.label}
                    </button>
                  );
                })}
              </div>

              <div className="asst-card-head-right">
                {auditBusy && (
                  <span className="asst-audit-pill" role="status">
                    <Loader2 size={10} className="toolbox-spin-icon" />
                    <span>Acoustic Check...</span>
                  </span>
                )}
                {!auditBusy && auditResult && auditResult.passed && (
                  <span
                    className="asst-range-pill"
                    role="status"
                    data-testid="acoustic-check-badge"
                  >
                    <Check size={10} />
                    <span>Acoustic Check Passed ({auditResult.mixTranslationScore}/100)</span>
                  </span>
                )}
                {!auditBusy && auditResult && !auditResult.passed && (
                  <span
                    className="asst-audit-pill is-warn"
                    role="status"
                    data-testid="acoustic-check-badge"
                  >
                    <AlertTriangle size={10} />
                    <span>Check ({auditResult.mixTranslationScore}/100)</span>
                  </span>
                )}
                {totalOpPages > 1 && (
                  <div className="asst-ops-pager">
                    <Tooltip title="Previous staged edits">
                      <button
                        type="button"
                        className="asst-dismiss-btn"
                        disabled={safeOpPage <= 0}
                        onClick={() => setOpsPage((p) => Math.max(0, p - 1))}
                        aria-label="Previous staged edits"
                      >
                        ‹
                      </button>
                    </Tooltip>
                    <span>
                      {safeOpPage + 1}/{totalOpPages}
                    </span>
                    <Tooltip title="Next staged edits">
                      <button
                        type="button"
                        className="asst-dismiss-btn"
                        disabled={safeOpPage >= totalOpPages - 1}
                        onClick={() => setOpsPage((p) => Math.min(totalOpPages - 1, p + 1))}
                        aria-label="Next staged edits"
                      >
                        ›
                      </button>
                    </Tooltip>
                  </div>
                )}
                {!auditBusy && !auditResult && plan.range && (
                  <span className="asst-range-pill">
                    {formatShortTime(plan.range.startSec)} – {formatShortTime(plan.range.endSec)}
                  </span>
                )}
              </div>
            </div>

            {/* Diagnosis / Rationale — Always visible on BOTH Desktop & Mobile */}
            <div className="asst-diag" data-testid="assistant-diagnosis">
              <strong>Diagnosis: </strong>
              {plan.rationale}
            </div>

            {/* Stage-2 Flagged Issue Pills with 1-Click Refine Prompt */}
            {!auditBusy && auditResult && !auditResult.passed && (
              <div className="asst-audit-row">
                {flaggedPills.map((pill) => (
                  <Tooltip key={pill.key} title={`Fix ${pill.label}`} description={pill.refinePrompt}>
                    <button
                      type="button"
                      className="asst-audit-pill is-warn"
                      data-audit-pill={pill.key}
                      onClick={() => void handleSubmitPrompt(pill.refinePrompt)}
                    >
                      {pill.label} · Refine
                    </button>
                  </Tooltip>
                ))}
                {flaggedPills.length === 0 && auditResult.refinementSuggested && (
                  <button
                    type="button"
                    className="asst-audit-pill is-warn"
                    data-audit-pill="refine"
                    onClick={() => void handleSubmitPrompt(auditResult.refinementSuggested!)}
                  >
                    Refine Balance
                  </button>
                )}
              </div>
            )}

            {/* Cherry-Pickable Stock-Knob Diff Rows */}
            {visibleOps.length > 0 && (
              <div ref={diffListRef} className="diff-list">
                {visibleOps.map(({ op, origIdx }) => {
                  const rowColor = resolveOpAccent(op, tracks);
                  const checked = selectedOpIndices.has(origIdx);
                  const trackObj = op.trackId ? tracks.find((t) => t.id === op.trackId) : undefined;
                  const trackCode = shortTrackCode(
                    trackObj ?? (op.trackId ? { id: op.trackId, name: op.trackId } : undefined),
                  );
                  return (
                    <label
                      key={`${op.op}-${op.trackId ?? 'm'}-${origIdx}`}
                      className="diff-row"
                      style={{ '--row-col': rowColor } as React.CSSProperties}
                    >
                      <div className="diff-top">
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={applied}
                          aria-label={`Include ${op.label}`}
                          onChange={() => handleToggleOpSelection(origIdx)}
                        />
                        <span className="diff-label">
                          [{trackCode}] {op.label}
                        </span>
                        <span className={`diff-state ${applied ? 'is-applied' : ''}`}>
                          {applied ? 'APPLIED' : op.summary}
                        </span>
                      </div>
                    </label>
                  );
                })}
              </div>
            )}

            {(refSlots.refA || refSlots.refB) && (
              <div className="asst-audit-row" role="group" aria-label="Reference A/B comparison">
                <button
                  type="button"
                  className={`asst-delta-toggle ${activeRefCompare === 'mix' ? 'active' : ''}`}
                  aria-pressed={activeRefCompare === 'mix'}
                  onClick={() => handleSelectRefCompare('mix')}
                >
                  MIX
                </button>
                <button
                  type="button"
                  className={`asst-delta-toggle ${activeRefCompare === 'refA' ? 'active' : ''}`}
                  aria-pressed={activeRefCompare === 'refA'}
                  onClick={() => handleSelectRefCompare('refA')}
                >
                  {refSlots.refA ? 'REF A' : '+ REF A'}
                </button>
                <button
                  type="button"
                  className={`asst-delta-toggle ${activeRefCompare === 'refB' ? 'active' : ''}`}
                  aria-pressed={activeRefCompare === 'refB'}
                  onClick={() => handleSelectRefCompare('refB')}
                >
                  {refSlots.refB ? 'REF B' : '+ REF B'}
                </button>
                <button
                  type="button"
                  className={`asst-delta-toggle ${activeRefCompare === 'delta' ? 'active' : ''}`}
                  aria-pressed={activeRefCompare === 'delta'}
                  onClick={() => handleSelectRefCompare('delta')}
                >
                  Δ REF
                </button>
              </div>
            )}

            {/* Discard / Apply Bar */}
            <div className="ab-card-bar">
              <Tooltip title="Discard staged plan" description="Revert preview and close staged edits">
                <button
                  type="button"
                  className="asst-dismiss-btn"
                  onClick={handleDismissPlan}
                  aria-label="Discard staged edits"
                >
                  <span>Discard</span>
                </button>
              </Tooltip>
              {plan.operations.length > 0 && !applied && (
                <Tooltip
                  title="Apply selected diffs"
                  description="Commit checked mix adjustments to your project"
                >
                  <button
                    type="button"
                    className="asst-apply-btn"
                    disabled={selectedCount === 0}
                    onClick={handleApplyPlan}
                  >
                    <Check size={12} />
                    <span>
                      Apply {selectedCount} Diff{selectedCount === 1 ? '' : 's'}
                    </span>
                  </button>
                </Tooltip>
              )}
              {applied && (
                <span className="asst-applied-badge">
                  <Check size={12} />
                  <span>APPLIED</span>
                </span>
              )}
            </div>
          </div>
        )}

        {isIdle && (
          <>
            <div className="asst-idle-bar">
              <Tooltip
                title="Scan mix"
                description="Analyze live loudness, dynamics, and spectral balance to propose fixes"
              >
                <button
                  type="button"
                  className="asst-scan-btn"
                  onClick={() => void handleScanMix()}
                >
                  <Radar size={13} />
                  <span>SCAN</span>
                </button>
              </Tooltip>
              <Tooltip
                title="Match Reference"
                description="Match tonal balance, dynamics, and stereo width to a reference audio file"
              >
                <button
                  type="button"
                  className="asst-scan-btn"
                  onClick={() => {
                    pendingRefSlotRef.current = refSlots.refA && !refSlots.refB ? 'refB' : 'refA';
                    refFileInputRef.current?.click();
                  }}
                >
                  <AudioLines size={13} />
                  <span>{refSlots.refA && !refSlots.refB ? 'REF B' : 'MATCH REF'}</span>
                </button>
              </Tooltip>
              <Tooltip
                title={voiceActive ? 'Stop Talk Assistant' : 'Talk Assistant'}
                description="Speak mix or transport instructions directly into the mix assistant"
              >
                <button
                  type="button"
                  className={`asst-delta-toggle ${voiceActive ? 'active' : ''}`}
                  aria-pressed={voiceActive}
                  onClick={() => void handleToggleVoiceCompanion()}
                >
                  {voiceActive ? <MicOff size={13} /> : <Mic size={13} />}
                  <span>{voiceActive ? 'STOP' : 'TALK'}</span>
                </button>
              </Tooltip>
              <Tooltip
                title="Target loudness"
                description="Click to cycle loudness target (-14 / -11 / -9 / -23 LUFS)"
              >
                <button
                  type="button"
                  className="asst-target-pill is-interactive"
                  aria-label={`Target loudness ${matchTargetLufs.toFixed(0)} LUFS`}
                  onClick={() => {
                    const idx = LOUDNESS_TARGET_PRESETS.findIndex((v) => Math.abs(v - matchTargetLufs) < 0.5);
                    const next = LOUDNESS_TARGET_PRESETS[(idx + 1) % LOUDNESS_TARGET_PRESETS.length];
                    setMatchTargetLufs(next);
                  }}
                >
                  <span ref={idleLufsPillRef}>{matchTargetLufs.toFixed(0)} LUFS</span>
                </button>
              </Tooltip>
            </div>

            {/* Live Acoustic Telemetry Snapshot — Full Parity on Desktop AND Mobile */}
            <div
              className="asst-telemetry-card"
              aria-label="Live acoustic telemetry"
              data-testid="assistant-telemetry"
            >
              <div className="asst-tele-row-3">
                <Tooltip title="Integrated Loudness" description="Average perceived loudness over playback (LUFS)">
                  <div className="asst-tele-cell">
                    <span className="asst-tele-lbl">INT LUFS</span>
                    <span ref={intLufsRef} className="asst-tele-val">— LUFS</span>
                  </div>
                </Tooltip>
                <Tooltip title="Short-Term Loudness" description="3-second rolling loudness window (LUFS)">
                  <div className="asst-tele-cell">
                    <span className="asst-tele-lbl">SHORT</span>
                    <span ref={shortLufsRef} className="asst-tele-val">— LUFS</span>
                  </div>
                </Tooltip>
                <Tooltip title="True Peak" description="Inter-sample peak level against limiter ceiling (dBTP)">
                  <div className="asst-tele-cell">
                    <span className="asst-tele-lbl">TRUE PEAK</span>
                    <span ref={truePeakRef} className="asst-tele-val">— dBTP</span>
                  </div>
                </Tooltip>
              </div>
              <div className="asst-tele-row-2">
                <Tooltip title="Active Tracks & Masking" description="Unmuted stems feeding the mix bus and live masking status">
                  <div className="asst-tele-cell">
                    <span className="asst-tele-lbl">TRACKS · MASK</span>
                    <span className="asst-tele-val is-accent">
                      {trackCounts.label} · {maskingHint}
                    </span>
                  </div>
                </Tooltip>
                <Tooltip title="Limiter Headroom" description="Live target delta and master true-peak ceiling">
                  <div className="asst-tele-cell">
                    <span className="asst-tele-lbl">HEADROOM</span>
                    <span ref={headroomRef} className="asst-tele-val">
                      Ceil {ceilDb.toFixed(1)} dBTP
                    </span>
                  </div>
                </Tooltip>
              </div>
              <div className="asst-tele-meter" aria-hidden="true">
                <div className="asst-tele-meter-ch">
                  <span className="asst-tele-meter-lbl">L</span>
                  <span className="asst-tele-meter-track">
                    <span ref={meterFillLRef} className="asst-tele-meter-fill" />
                  </span>
                </div>
                <div className="asst-tele-meter-ch">
                  <span className="asst-tele-meter-lbl">R</span>
                  <span className="asst-tele-meter-track">
                    <span ref={meterFillRRef} className="asst-tele-meter-fill" />
                  </span>
                </div>
              </div>
            </div>
          </>
        )}
      </div>

      {/* Live Contextual Producer Prompts from /api/editor/prompts */}
      {!plan && !busy && quickPrompts.length > 0 && (
        <div className="asst-quick-block">
          <div className="quick-prompts-grid">
            {quickPrompts.slice(0, isMobile && windowH > 0 && windowH < 740 ? 2 : 4).map((qp) => (
              <Tooltip key={qp.id} title={qp.label} description={qp.prompt}>
                <button
                  type="button"
                  className="qp-btn"
                  disabled={busy}
                  onClick={() => void handleSubmitPrompt(qp.prompt)}
                >
                  <span className="qp-label">{qp.label}</span>
                  <span className="qp-arrow" aria-hidden="true">→</span>
                </button>
              </Tooltip>
            ))}
          </div>
        </div>
      )}

      {/* Pinned Prompt Input + SEND */}
      <form
        className="asst-input-row"
        onSubmit={(e) => {
          e.preventDefault();
          void handleSubmitPrompt();
        }}
      >
        <input
          type="text"
          className="asst-input"
          aria-label="Refine mix"
          placeholder={isMobile ? 'Describe mix change...' : 'Describe mix change (e.g. tighter bass)...'}
          value={input}
          disabled={busy}
          onChange={(e) => setInput(e.target.value)}
        />
        <Tooltip title="Send mix prompt" description="Stage loudness-matched EQ, dynamics, or balance edits">
          <button
            type="submit"
            className="asst-send-btn"
            disabled={busy || !input.trim()}
          >
            <ArrowRight size={13} />
            <span>SEND</span>
          </button>
        </Tooltip>
      </form>
    </div>
  );
};
