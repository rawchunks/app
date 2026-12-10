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
import { assistantClient, mixClient, runCompanionTurn } from '@/lib/daw/client';
import { openGate } from '@/lib/gate';
import { dawEngine } from '@/lib/daw/engine';
import type { SessionState } from '@/lib/daw/engine/context';
import { measureLoudness, runReferenceMatchOffThread } from '@/lib/daw/engine/render';
import type { BranchStateSnapshot } from '@/lib/daw/doc/diff';
import { automationValueToNorm, dspHost } from '@/lib/daw/host';
import type { MatchResult } from '@/lib/daw/match';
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
  type AuxReturnId,
  type AuxReturns,
  type Bus,
  type ControlRoomState,
  type DAWTrack,
  type Device,
  type DeviceKind,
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

export interface PreparedEdit {
  task: 'edit' | 'layer' | 'extend' | 'accompany' | 'remix' | 'extract' | 'isolate';
  startSec: number;
  endSec: number;
  prompt: string;
  trackName?: string;
  trackId?: string;
  qualityTier: QualityTier;
  estimatedCredits: number;
  priceUsd: number;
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
  | 'reverb'
  | 'delay'
  | 'saturator'
  | 'exciter'
  | 'pitch'
  | 'modulator'
  | 'spatial'
  | 'sculpt'
  | 'filter'
  | 'clipper';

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
  type?: 'bell' | 'lowshelf' | 'highshelf' | 'hpf' | 'lpf' | 'notch';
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
  refSource?: 'mix' | 'refA' | 'refB' | 'delta';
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
  presetTarget?: 'STR' | 'CLB' | 'BRC' | 'CUSTOM';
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
  vcaGroups: VcaStrip[];
  touchedVcaIndices: number[];
  dimSolo: boolean;
  monoMaster: boolean;
  auxReturns: AuxReturns;
  auxBuses: Record<number, string>;
  controlRoom: ControlRoomState;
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
  'reverb',
  'delay',
  'saturator',
  'exciter',
  'pitch',
  'modulator',
  'sculpt',
  'filter',
  'clipper',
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
  return devices.filter((d) => STOCK_DEVICES.has(d.kind));
}

function isClipperDevice(d: Device): boolean {
  if ((d.kind as string) === 'clipper') return true;
  if (d.kind !== 'limiter') return false;
  const clipKnee = Number(d.params?.clipKnee ?? 0);
  const liftDb = Number(d.params?.liftDb ?? 0);
  return clipKnee > 0.01 || liftDb > 0.05 || d.name.toLowerCase().includes('clip');
}

function serializeDeviceKind(d: Device): AssistantDeviceKind {
  if (isClipperDevice(d)) return 'clipper';
  return d.kind as AssistantDeviceKind;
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
  return Math.max(0, Math.min(1.5, Math.pow(10, db / 20)));
}

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : v > hi ? hi : v;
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

function mapEqBandType(type?: StagedBand['type']): EqBand['type'] {
  if (type === 'lowshelf') return 'lowshelf';
  if (type === 'highshelf') return 'highshelf';
  if (type === 'hpf') return 'highpass';
  if (type === 'lpf') return 'lowpass';
  return 'peaking';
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
 * Converts a local `$0` reference-match result into editable stock-knob staged operations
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
    rationale: `Matched "${cleanRef}" tonal balance, dynamics (${result.afterMetrics.lufsI.toFixed(1)} LUFS, ${result.afterMetrics.truePeakDbtp.toFixed(1)} dBTP), and stereo width locally.`,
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
      const startSec = typeof act.startSec === 'number' && Number.isFinite(act.startSec) ? Math.max(0, act.startSec) : 0;
      const endSec =
        typeof act.endSec === 'number' && Number.isFinite(act.endSec) && act.endSec > startSec
          ? act.endSec
          : startSec + 15;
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
      const rawTier = String(act.qualityTier ?? 'balanced').toLowerCase();
      const qualityTier: PreparedEdit['qualityTier'] =
        rawTier === 'master' ? 'master' : rawTier === 'fast' ? 'fast' : 'balanced';

      const trackName = typeof act.trackName === 'string' && act.trackName.trim() ? act.trackName.trim() : undefined;
      const explicitTrackId = typeof act.trackId === 'string' && act.trackId.trim() ? act.trackId.trim() : undefined;
      const matchedTrack =
        explicitTrackId
          ? state.tracks.find((t) => t.id === explicitTrackId)
          : trackName
            ? state.tracks.find((t) => t.name.toLowerCase() === trackName.toLowerCase())
            : undefined;

      const defaultCredits = qualityTier === 'master' ? 4 : qualityTier === 'balanced' ? 3 : 2;
      const draft: PreparedEdit = {
        task,
        startSec,
        endSec,
        prompt: typeof act.prompt === 'string' ? act.prompt.trim() : '',
        ...(trackName ? { trackName } : {}),
        ...(matchedTrack ? { trackId: matchedTrack.id } : explicitTrackId ? { trackId: explicitTrackId } : {}),
        qualityTier,
        estimatedCredits:
          typeof act.estimatedCredits === 'number' && Number.isFinite(act.estimatedCredits)
            ? act.estimatedCredits
            : defaultCredits,
        priceUsd:
          typeof act.priceUsd === 'number' && Number.isFinite(act.priceUsd)
            ? act.priceUsd
            : defaultCredits * 0.01,
        requiresConfirmation: true,
      };
      preparedEdit = draft;

      state.setSelection({ start: draft.startSec, end: draft.endSec });
      if (draft.trackId) {
        state.setSelectedTrackId(draft.trackId);
      }
      opts?.onPrepareEdit?.(draft);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('daw:prepare-edit', { detail: draft }));
      }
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
      pluginId: op.pluginId || '',
      ...(typeof op.slot === 'number' ? { slot: clamp(Math.round(op.slot), 0, 16) } : {}),
      ...(typeof op.bypass === 'boolean' ? { bypass: op.bypass } : {}),
      ...(op.params ? { params: op.params } : {}),
    };
  }
  if (op.op === 'set_wclap_param') {
    return {
      ...base,
      trackId: op.trackId || 'master',
      pluginId: op.pluginId || '',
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
      ...(typeof op.gainDb === 'number' ? { gainDb: clamp(op.gainDb, -60, 12) } : {}),
      ...(typeof op.mute === 'boolean' ? { mute: op.mute } : {}),
      ...(typeof op.solo === 'boolean' ? { solo: op.solo } : {}),
      ...(op.memberTrackIds?.length ? { memberTrackIds: op.memberTrackIds.slice(0, 32) } : {}),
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
    return {
      ...base,
      ...(typeof op.monitorLevelDb === 'number' ? { monitorLevelDb: clamp(op.monitorLevelDb, -60, 6) } : {}),
      ...(typeof op.dimEnabled === 'boolean' ? { dimEnabled: op.dimEnabled } : {}),
      ...(typeof op.dimDb === 'number' ? { dimDb: clamp(op.dimDb, -30, -3) } : {}),
      ...(typeof op.monoCheck === 'boolean' ? { monoCheck: op.monoCheck } : {}),
      ...(op.refSource ? { refSource: op.refSource } : {}),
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
          ...(erbSpectrum ? { spectrum: erbSpectrum } : {}),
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

async function measureOfflineSnapshot(): Promise<{
  master: { lufsI: number; truePeakDbtp: number };
  tracks: Array<{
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
  }>;
} | null> {
  const state = useDawStore.getState();
  const masterTrack = state.tracks.find((t) => t.id === 'master') ?? state.tracks[0];
  const masterClip = masterTrack?.clips[0];
  const masterBuf =
    masterTrack && masterClip ? dawEngine.getClipAudioBuffer(masterTrack.id, masterClip.id) : undefined;
  if (!masterBuf) return null;

  const ch0 = masterBuf.getChannelData(0);
  const ch1 = masterBuf.numberOfChannels > 1 ? masterBuf.getChannelData(1) : ch0;
  const masterMeasured = await measureLoudness([ch0, ch1], masterBuf.sampleRate);
  if (!Number.isFinite(masterMeasured.lufsIntegrated) || masterMeasured.lufsIntegrated <= -69) {
    return null;
  }

  const trackSnapshots: Array<{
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
  }> = [];

  for (const t of state.tracks) {
    if (t.id === 'master' || t.mounted === false) continue;
    const clip = t.clips[0];
    const buf = clip ? dawEngine.getClipAudioBuffer(t.id, clip.id) : undefined;
    if (!buf) continue;
    const l = buf.getChannelData(0);
    const r = buf.numberOfChannels > 1 ? buf.getChannelData(1) : l;
    const measured = await measureLoudness([l, r], buf.sampleRate);
    if (!Number.isFinite(measured.lufsIntegrated) || measured.lufsIntegrated <= -69) continue;
    let sumSq = 0;
    const stride = Math.max(1, Math.floor(l.length / 48000));
    let n = 0;
    for (let i = 0; i < l.length; i += stride) {
      sumSq += (l[i] * l[i] + r[i] * r[i]) * 0.5;
      n += 1;
    }
    const rmsDb = Math.max(-70, Math.min(6, 20 * Math.log10(Math.max(1e-5, Math.sqrt(sumSq / Math.max(1, n))))));
    trackSnapshots.push({
      id: t.id,
      name: t.name,
      role: toBackendRole(t),
      lufsI: Math.max(-70, Math.min(0, Math.round(measured.lufsIntegrated * 10) / 10)),
      peakDbfs: Math.max(-70, Math.min(12, Math.round(measured.truePeakDbTp * 10) / 10)),
      rmsDbfs: Math.round(rmsDb * 10) / 10,
      pan: t.pan ?? 0,
      volumeDb: linearToDb(t.mixer?.volume ?? t.volume ?? 1),
      muted: Boolean(t.muted || t.mixer?.muted),
      solo: Boolean(t.solo || t.mixer?.solo),
    });
  }

  return {
    master: {
      lufsI: Math.max(-70, Math.min(0, Math.round(masterMeasured.lufsIntegrated * 10) / 10)),
      truePeakDbtp: Math.max(-70, Math.min(12, Math.round(masterMeasured.truePeakDbTp * 10) / 10)),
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
      if (vca.gain !== undefined) existing.gain = vca.gain;
      if (vca.muted !== undefined) existing.muted = vca.muted;
    } else {
      nextVcaGroups.push({
        index: vca.vcaIdx,
        name: `VCA ${vca.vcaIdx + 1}`,
        gain: vca.gain ?? 1,
        muted: vca.muted ?? false,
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

  return {
    tracks: nextTracks,
    takes: state.takes,
    duration: state.duration,
    bpm: computed.primaryBpm ?? state.bpm,
    timeSignature: state.timeSignature,
    originals: state.originals,
    sectionEdits: state.sectionEdits,
    selectedTrackId: state.selectedTrackId,
    automationLanes: mergedLanes,
    modRoutes: state.modRoutes,
    auxReturns: nextAuxReturns,
    auxBuses: nextAuxBuses,
    tempoMap: computed.tempoNodes.length > 0 ? computed.tempoNodes : state.tempoMap,
    meterMap: state.meterMap,
    markers: state.markers,
    vcaGroups: nextVcaGroups,
    modMacros: state.modMacros,
    modSources: state.modSources,
    globalModRoutes: state.globalModRoutes,
    abCompareOriginal: false,
    metronomeEnabled: false,
    dimSolo: computed.dimSolo ?? state.dimSolo,
    monoMaster: computed.monoMaster ?? state.monoMaster,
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

function buildTelemetryPayload() {
  const state = useDawStore.getState();
  const tele = dspHost.getTelemetry();
  const spectrum = Array.from(tele.fftBins, (v) =>
    Number.isFinite(v) ? Math.max(-120, Math.min(24, Math.round(v * 10) / 10)) : -96,
  );
  const measuredLufs = Number.isFinite(tele.lufsIntegrated) && tele.lufsIntegrated > -69
    ? Math.max(-70, Math.min(0, Math.round(tele.lufsIntegrated * 10) / 10))
    : state.matchTargetLufs;
  const master = {
    lufsI: measuredLufs,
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
    ...(spectrum.length >= 8 ? { spectrum: spectrum.slice(0, 512) } : {}),
  };

  const trackTelemetry = state.tracks
    .filter((t) => t.id !== 'master' && t.mounted !== false)
    .map((t) => {
      const m = tele.trackMeters[t.id];
      const peakDb = m && Number.isFinite(m.peakDb) && m.peakDb > -70 ? Math.max(-70, Math.min(12, m.peakDb)) : -18;
      const rmsDb = m && Number.isFinite(m.rmsDb) && m.rmsDb > -70 ? Math.max(-70, Math.min(6, m.rmsDb)) : -22;
      return {
        id: t.id,
        name: t.name,
        role: toBackendRole(t),
        lufsI: Math.max(-70, Math.min(0, rmsDb)),
        peakDbfs: peakDb,
        rmsDbfs: rmsDb,
        pan: t.pan ?? 0,
        volumeDb: linearToDb(t.mixer?.volume ?? t.volume ?? 1),
        muted: Boolean(t.muted || t.mixer?.muted),
        solo: Boolean(t.solo || t.mixer?.solo),
      };
    });

  const studioTracks = state.tracks.map((t) => ({
    id: t.id,
    name: t.name,
    type: t.type,
    role: toBackendRole(t),
    volumeDb: linearToDb(t.mixer?.volume ?? t.volume ?? 1),
    pan: t.pan ?? 0,
    ...(t.bus ? { width: t.bus.width, trimDb: t.bus.trimDb, hpfHz: Math.max(20, Math.min(500, t.bus.hpfHz || 20)) } : {}),
    muted: Boolean(t.muted || t.mixer?.muted),
    solo: Boolean(t.solo || t.mixer?.solo),
    devices: (t.devices ?? []).map((d) => ({
      id: d.id,
      device: d.kind,
      enabled: d.enabled && !d.bypassed,
      preset: d.preset,
      params: d.params,
    })),
  }));

  const activeDevices = state.tracks.flatMap((t) =>
    (t.devices ?? []).map((d) => ({
      id: d.id,
      trackId: t.id,
      device: d.kind,
      enabled: d.enabled && !d.bypassed,
      preset: d.preset,
      params: d.params,
    })),
  );

  return {
    songId: state.songId || undefined,
    bpm: state.bpm || 120,
    keyScale: state.keyScale || undefined,
    timeSignature: `${state.timeSignature[0]}/${state.timeSignature[1]}`,
    playhead: dspHost.getPlayhead() || state.playhead || 0,
    selection: state.selection
      ? { start: state.selection.start, end: state.selection.end, trackId: state.selectedTrackId }
      : undefined,
    targetLufs: state.matchTargetLufs ?? -14,
    tracks: studioTracks,
    activeDevices,
    meterSnapshot: { master, tracks: trackTelemetry },
  };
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
  if (kind === 'clipper') {
    const base = createDefaultDevice('limiter', preset);
    return {
      ...base,
      name: 'Punch+Clip',
      params: {
        ...base.params,
        ceilingDb: -0.8,
        driveDb: 2.0,
        clipKnee: 0.42,
        liftDb: 1.5,
        mix: 1.0,
        deltaListen: false,
      },
    };
  }
  return createDefaultDevice(kind as DeviceKind, preset);
}

export interface VcaUpdate {
  vcaIdx: number;
  gain?: number;
  muted?: boolean;
  memberTrackIds?: string[];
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
  matchTargetLufs: number | null;
  tempoNodes: TempoNode[];
  primaryBpm: number | null;
  vcaUpdates: VcaUpdate[];
  auxUpdates: AuxUpdate[];
  controlRoom: Partial<ControlRoomState> | null;
  dimSolo: boolean | null;
  monoMaster: boolean | null;
  hasWclapUpdates: boolean;
  materializedGroupIds: GroupBusId[];
} {
  const trackDevices = new Map<string, Device[]>();
  const trackBuses = new Map<string, Bus>();
  const trackMixers = new Map<string, { volume: number; pan: number; muted: boolean; solo: boolean }>();
  const trackSpatials = new Map<string, Spatial>();
  const automationLanes: AutomationLane[] = [];
  const tempoNodes: TempoNode[] = [];
  const vcaUpdates: VcaUpdate[] = [];
  const auxUpdates: AuxUpdate[] = [];
  const materializedGroupIds = new Set<GroupBusId>();
  let matchTargetLufs: number | null = null;
  let primaryBpm: number | null = null;
  let controlRoom: Partial<ControlRoomState> | null = null;
  let dimSolo: boolean | null = null;
  let monoMaster: boolean | null = null;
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
        if (op.device === 'clipper') {
          chain.limiter.enabled = true;
          chain.limiter.bypassed = false;
          chain.limiter.name = created.name;
          chain.limiter.params = { ...chain.limiter.params, ...created.params };
        } else if (op.device === 'limiter') {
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
        } else if (op.device === 'limiter' || op.device === 'clipper') {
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
        const lookupKind: DeviceKind = op.device === 'clipper' ? 'limiter' : (op.device as DeviceKind);
        dev =
          (op.deviceId ? list.find((d) => d.id === op.deviceId) : undefined) ??
          (op.device === 'clipper'
            ? list.find((d) => isClipperDevice(d))
            : list.find((d) => d.kind === lookupKind));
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
      if (typeof op.mono === 'boolean') bus.mono = op.mono;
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
      const list = targetId === 'master' ? ensureMasterChain().devices : getDevices(targetId);
      let dev = list.find((d) => d.kind === 'wclap' && d.pluginId === op.pluginId);
      if (!dev) {
        const shortName = op.pluginId.includes('.')
          ? op.pluginId.slice(op.pluginId.lastIndexOf('.') + 1)
          : op.pluginId;
        dev = {
          ...createDefaultDevice('wclap'),
          name: shortName.slice(0, 1).toUpperCase() + shortName.slice(1),
          pluginId: op.pluginId,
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
      const list = targetId === 'master' ? ensureMasterChain().devices : getDevices(targetId);
      let dev =
        (op.deviceId ? list.find((d) => d.id === op.deviceId) : undefined) ??
        list.find((d) => d.kind === 'wclap' && d.pluginId === op.pluginId);
      if (!dev) {
        const shortName = op.pluginId.includes('.')
          ? op.pluginId.slice(op.pluginId.lastIndexOf('.') + 1)
          : op.pluginId;
        dev = {
          ...createDefaultDevice('wclap'),
          name: shortName.slice(0, 1).toUpperCase() + shortName.slice(1),
          pluginId: op.pluginId,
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
      const refBpm = state.bpm > 0 ? state.bpm : 120;
      for (const pt of op.points) {
        if (typeof pt.bpm !== 'number' || !Number.isFinite(pt.bpm)) continue;
        const safeBpm = clamp(pt.bpm, 30, 300);
        if (primaryBpm === null) primaryBpm = safeBpm;
        tempoNodes.push({
          beat: Math.max(0, (pt.timeSec * refBpm) / 60),
          bpm: safeBpm,
          curve: pt.curve === 'linear' ? 1 : 0,
        });
      }
      continue;
    }

    if (op.op === 'set_vca') {
      const vcaIdx = parseTrailingIndex(op.vcaId, 15);
      const gain = typeof op.gainDb === 'number' ? dbToLinear(op.gainDb) : undefined;
      vcaUpdates.push({
        vcaIdx,
        ...(gain !== undefined ? { gain } : {}),
        ...(typeof op.mute === 'boolean' ? { muted: op.mute } : {}),
        ...(op.memberTrackIds?.length ? { memberTrackIds: op.memberTrackIds } : {}),
      });
      if (op.memberTrackIds?.length) {
        for (const memberId of op.memberTrackIds) {
          const bus = getBus(memberId);
          bus.vcaIndex = vcaIdx;
        }
      }
      continue;
    }

    if (op.op === 'set_aux_bus') {
      const { auxIdx, returnId } = resolveAuxTarget(op.auxId);
      const bus = getBus(targetId);
      if (typeof op.sendLevel === 'number') {
        const lvl = clamp(op.sendLevel, 0, 1);
        if (returnId === 'a') bus.sendA = lvl;
        else if (returnId === 'b') bus.sendB = lvl;
        const existingSends = Array.isArray(bus.sends) ? [...bus.sends] : [];
        const slotIdx = existingSends.findIndex((s) => s.auxIdx === auxIdx);
        const nextSlot = {
          auxIdx,
          gain: lvl,
          tap: (op.preFader ? 'pre-fader' : 'post-fader') as 'pre-fader' | 'post-fader',
        };
        if (slotIdx >= 0) existingSends[slotIdx] = { ...existingSends[slotIdx], ...nextSlot };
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
        dimSolo = op.dimEnabled;
      }
      if (typeof op.monoCheck === 'boolean') {
        nextMonitor.checkMode = op.monoCheck ? 'mono' : 'stereo';
        monoMaster = op.monoCheck;
      } else if (op.calibrationProfile === 'phone') {
        nextMonitor.checkMode = 'phone';
      }
      if (op.refSource) {
        nextMonitor.refActive = op.refSource === 'refA' || op.refSource === 'refB';
      }
      if (typeof op.monitorLevelDb === 'number') {
        nextMonitor.refGainDb = clamp(op.monitorLevelDb, -60, 6);
      }
      controlRoom = nextMonitor;
      continue;
    }

    if (op.op === 'add_automation' && op.parameter && op.points?.length) {
      automationLanes.push({
        id: `auto-${targetId}-${op.parameter}`,
        trackId: targetId,
        param: op.parameter,
        mode: 'read',
        visible: true,
        trimOffset: 0,
        points: op.points.map((p, idx) => ({
          id: `pt-${targetId}-${op.parameter}-${idx}`,
          time: p.timeSec,
          value: automationValueToNorm(op.parameter!, typeof p.value === 'number' ? p.value : 0, op.mode),
        })),
      });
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
      const chain = ensureMasterChain();
      chain.limiter.enabled = true;
      chain.limiter.bypassed = false;
      chain.limiter.params = {
        ...chain.limiter.params,
        targetLufs: op.targetLufs,
        ...(typeof op.ceilingDbtp === 'number' ? { ceilingDb: op.ceilingDbtp } : {}),
      };
      if (typeof op.makeupGainDb === 'number') {
        const bus = getBus('master');
        bus.trimDb = clamp(bus.trimDb + op.makeupGainDb, -18, 18);
      }
    }
  }

  return {
    trackDevices,
    trackBuses,
    trackMixers,
    trackSpatials,
    automationLanes,
    matchTargetLufs,
    tempoNodes,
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
  dawEngine.setBpm(snap.bpm);
  const existingVcaIndices = new Set(snap.vcaGroups.map((g) => g.index));
  for (const idx of snap.touchedVcaIndices) {
    if (!existingVcaIndices.has(idx)) {
      dawEngine.setVcaGain(idx, 1);
      dawEngine.setVcaMute(idx, false);
    }
  }
  dawEngine.syncVcaGroups(snap.vcaGroups);
  dawEngine.syncAuxReturns(snap.auxReturns);
  dawEngine.syncAuxBuses(snap.auxBuses);
  dawEngine.setMonitorState(snap.controlRoom);
  dawEngine.setMonitorMute(Boolean(snap.controlRoom.muted));
  dawEngine.setMonitorTalkbackDim(Boolean(snap.controlRoom.talkbackDim));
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
    void dawEngine.matchLufs(computed.matchTargetLufs);
  }
  if (computed.tempoNodes.length > 0) {
    store.setTempoMap(computed.tempoNodes);
    if (computed.primaryBpm !== null && useDawStore.getState().bpm !== computed.primaryBpm) {
      store.setBpm(computed.primaryBpm, 'user');
    }
  }
  if (computed.vcaUpdates.length > 0) {
    const mergedVcaGroups: VcaStrip[] = structuredClone(useDawStore.getState().vcaGroups ?? []);
    for (const vca of computed.vcaUpdates) {
      const existing = mergedVcaGroups.find((g) => g.index === vca.vcaIdx);
      if (existing) {
        if (vca.gain !== undefined) existing.gain = vca.gain;
        if (vca.muted !== undefined) existing.muted = vca.muted;
      } else {
        mergedVcaGroups.push({
          index: vca.vcaIdx,
          name: `VCA ${vca.vcaIdx + 1}`,
          gain: vca.gain ?? 1,
          muted: vca.muted ?? false,
        });
      }
      for (const memberId of vca.memberTrackIds ?? []) {
        dawEngine.setTrackVca(memberId, vca.vcaIdx);
      }
    }
    store.setVcaGroups(mergedVcaGroups);
  }
  for (const aux of computed.auxUpdates) {
    if (aux.sendLevel !== undefined) {
      dawEngine.setTrackSend(aux.trackId, {
        auxIdx: aux.auxIdx,
        gain: aux.sendLevel,
        tap: aux.preFader ? 'pre-fader' : 'post-fader',
      });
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
    if (computed.dimSolo !== null) store.setDimSolo(computed.dimSolo);
    if (computed.monoMaster !== null) store.setMonoMaster(computed.monoMaster);
  }
  if (computed.hasWclapUpdates) {
    const updated = useDawStore.getState();
    void wclapHost.hydrateTracks(updated.tracks, updated.auxReturns, updated.auxBuses);
  }

  return computed;
}

export const Assistant: React.FC<AssistantProps> = ({ onStatusChange }) => {
  const isMobile = useMobile();
  const { height: windowH } = useViewport();
  const tracks = useDawStore((s) => s.tracks);
  const matchTargetLufs = useDawStore((s) => s.matchTargetLufs);
  const ceilDb = useDawStore((s) => s.masterEq.ceilDb);

  const [input, setInput] = useState('');
  const [userPrompt, setUserPrompt] = useState<string | null>(null);
  const [plan, setPlan] = useState<StagedPlan | null>(null);
  const [applied, setApplied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [statusStep, setStatusStep] = useState<string>('');
  const [errorText, setErrorText] = useState<string | null>(null);
  const [previewSide, setPreviewSide] = useState<'A' | 'B'>('A');
  const [opsPage, setOpsPage] = useState(0);
  const [quickPrompts, setQuickPrompts] = useState<QuickPrompt[]>([]);
  const [opsPerPage, setOpsPerPage] = useState<number>(2);

  const abortRef = useRef<AbortController | null>(null);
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
          headroomRef.current.textContent = `${matchTargetLufs.toFixed(0)} LUFS · ${ceilDb.toFixed(1)} dBTP`;
          headroomRef.current.classList.remove('is-hot', 'is-live');
        }
      }
      if (idleLufsPillRef.current) {
        idleLufsPillRef.current.textContent = hasInt
          ? `${tele.lufsIntegrated.toFixed(1)} / ${matchTargetLufs.toFixed(0)} LUFS`
          : `${matchTargetLufs.toFixed(0)} LUFS`;
      }
      if (meterFillLRef.current) {
        const clampedL = Math.max(0, Math.min(1, Number.isFinite(tele.leftPeak) ? tele.leftPeak : 0));
        meterFillLRef.current.style.transform = `scaleX(${clampedL.toFixed(3)})`;
      }
      if (meterFillRRef.current) {
        const clampedR = Math.max(0, Math.min(1, Number.isFinite(tele.rightPeak) ? tele.rightPeak : 0));
        meterFillRRef.current.style.transform = `scaleX(${clampedR.toFixed(3)})`;
      }
    },
    [matchTargetLufs, ceilDb],
  );

  // Zero-re-render real-time telemetry subscription for Acoustic Telemetry Snapshot & live LUFS badge
  useEffect(() => {
    if (!isIdle) return;
    applyTelemetryDom(dspHost.getTelemetry());
    return dspHost.subscribeTelemetry(applyTelemetryDom);
  }, [isIdle, applyTelemetryDom]);

  // Measure available staged-diff list height dynamically so opsPerPage never clips on any viewport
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
    const rowH = rowNode && rowNode.getBoundingClientRect().height > 0 ? rowNode.getBoundingClientRect().height : 42;
    const next = Math.max(1, Math.floor((availH + gapPx) / (rowH + gapPx)));
    setOpsPerPage((prev) => (prev === next ? prev : next));
  }, [diffListH, windowH, plan?.operations.length]);

  const activeRoles = useMemo(() => {
    const set = new Set<string>();
    for (const t of tracks) {
      if (t.id === 'master' || t.mounted === false) continue;
      set.add(toBackendRole(t));
    }
    return Array.from(set).sort();
  }, [tracks]);

  const rolesKey = activeRoles.join(',');

  // Dynamically load contextual producer prompts from /api/studio/prompts
  useEffect(() => {
    const controller = new AbortController();
    const tele = dspHost.getTelemetry();
    const measured =
      Number.isFinite(tele.lufsIntegrated) && tele.lufsIntegrated > -69
        ? tele.lufsIntegrated
        : undefined;

    studioClient
      .prompts(activeRoles, measured, controller.signal)
      .then((res) => {
        const raw = (res as { prompts?: unknown[] })?.prompts;
        if (!Array.isArray(raw)) return;
        const normalized: QuickPrompt[] = raw
          .map((item, idx) => {
            if (typeof item === 'string') {
              return { id: `qp-${idx}`, label: item, prompt: item };
            }
            if (item && typeof item === 'object') {
              const obj = item as Record<string, unknown>;
              const label = String(obj.label ?? obj.prompt ?? '').trim();
              const promptText = String(obj.prompt ?? obj.label ?? '').trim();
              if (!label) return null;
              return { id: String(obj.id ?? `qp-${idx}`), label, prompt: promptText };
            }
            return null;
          })
          .filter((item): item is QuickPrompt => Boolean(item))
          .slice(0, 4);
        if (normalized.length > 0) setQuickPrompts(normalized);
      })
      .catch(() => {});

    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rolesKey]);

  const restorePreviewAudio = useCallback(() => {
    const snap = previewSnapshotRef.current;
    if (!snap) return;
    for (const [trackId, ts] of snap.tracks.entries()) {
      dawEngine.updateTrackDevices(trackId, ts.devices);
      dawEngine.updateTrackBus(trackId, ts.bus);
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
    dawEngine.setMasterEq(snap.masterEq);
    previewSnapshotRef.current = null;
    setPreviewSide('A');
  }, []);

  // Ensure temporary preview state is restored cleanly on unmount
  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      restorePreviewAudio();
    };
  }, [restorePreviewAudio]);

  // Report live loudness-match status to right dock switcher badge
  useEffect(() => {
    onStatusChange?.({
      matched: Boolean(plan),
      deltaLufs: plan?.loudnessMatch.deltaLufs ?? 0.0,
      previewSide: plan ? previewSide : null,
      busy,
    });
  }, [onStatusChange, plan, previewSide, busy]);

  const applyPreviewAudio = useCallback(
    (targetPlan: StagedPlan) => {
      restorePreviewAudio();
      const state = useDawStore.getState();
      const computed = computeNextStateForOps(targetPlan.operations, state);

      // Snapshot every affected track (plus master for loudness-matched compensationDb)
      const affectedIds = new Set<string>(['master']);
      for (const id of computed.trackDevices.keys()) affectedIds.add(id);
      for (const id of computed.trackBuses.keys()) affectedIds.add(id);
      for (const id of computed.trackMixers.keys()) affectedIds.add(id);
      for (const id of computed.trackSpatials.keys()) affectedIds.add(id);
      for (const lane of computed.automationLanes) affectedIds.add(lane.trackId);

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
          bus: { ...DEFAULT_BUS, ...(t.bus ?? {}) },
          spatial: {
            ...DEFAULT_SPATIAL,
            ...(t.spatial ?? {}),
            orbitKeyframes: structuredClone(t.spatial?.orbitKeyframes ?? []),
          },
          automationParams: computed.automationLanes
            .filter((l) => l.trackId === id)
            .map((l) => l.param),
        });
      }

      previewSnapshotRef.current = {
        tracks: snapTracks,
        masterEq: {
          ...state.masterEq,
          bands: state.masterEq.bands.map((b) => ({ ...b })),
        },
        existingLanes: structuredClone(state.automationLanes),
      };

      // Apply staged DSP graph live to dawEngine without mutating store history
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
        dawEngine.setAutomationLane(lane);
      }
      if (computed.masterEq) {
        dawEngine.setMasterEq(computed.masterEq);
      }

      // Apply loudness-matched compensationDb on master bus so A/B compares at Δ 0.0 LUFS
      const compDb = targetPlan.loudnessMatch.compensationDb || 0;
      const masterBus = computed.trackBuses.get('master') ?? {
        ...DEFAULT_BUS,
        ...(state.tracks.find((t) => t.id === 'master')?.bus ?? {}),
      };
      for (const [id, bus] of computed.trackBuses.entries()) {
        if (id !== 'master') dawEngine.updateTrackBus(id, bus);
      }
      dawEngine.updateTrackBus('master', {
        ...masterBus,
        trimDb: Math.max(-24, Math.min(24, masterBus.trimDb + compDb)),
      });

      setPreviewSide('B');
    },
    [restorePreviewAudio],
  );

  const handleToggleAB = () => {
    if (!plan) return;
    if (previewSide === 'B') {
      restorePreviewAudio();
    } else {
      applyPreviewAudio(plan);
    }
  };

  const handleApplyPlan = () => {
    if (!plan || applied) return;
    // Restore clean pre-preview engine state before committing so Undo snapshot is exact
    restorePreviewAudio();

    const store = useDawStore.getState();
    const computed = computeNextStateForOps(plan.operations, store);

    store.pushHistory();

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
    if (computed.masterEq) {
      store.updateMasterEq(computed.masterEq);
    }
    if (computed.matchTargetLufs !== null) {
      store.setMatchTargetLufs(computed.matchTargetLufs);
      void dawEngine.matchLufs(computed.matchTargetLufs);
    }

    setApplied(true);
    toast.success(`Applied ${plan.operations.length} mix edit${plan.operations.length === 1 ? '' : 's'}`);
  };

  const handleDismissPlan = () => {
    restorePreviewAudio();
    setPlan(null);
    setUserPrompt(null);
    setApplied(false);
    setErrorText(null);
    setOpsPage(0);
  };

  const handleScanMix = async () => {
    if (busy) return;
    restorePreviewAudio();
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setBusy(true);
    setErrorText(null);
    setApplied(false);
    setOpsPage(0);
    setUserPrompt('Run objective masking, headroom & loudness analysis.');
    setStatusStep('Measuring spectral masking & headroom...');

    try {
      const payload = buildTelemetryPayload();
      const report = (await mixClient.analyze(
        {
          songId: payload.songId,
          targetLufs: payload.targetLufs,
          master: payload.meterSnapshot.master,
          tracks: payload.meterSnapshot.tracks,
        },
        controller.signal,
      )) as Record<string, any>;

      if (controller.signal.aborted) return;

      const stagedOps = Array.isArray(report?.stagedOps) ? (report.stagedOps as StagedOp[]) : [];
      const lm = report?.loudnessMatch ?? {};
      const nextPlan: StagedPlan = {
        id: `scan_${Date.now().toString(36)}`,
        title: 'MIX DIAGNOSTIC',
        rationale:
          typeof report?.summary === 'string' && report.summary.trim()
            ? report.summary.trim()
            : `Measured ${payload.meterSnapshot.master.lufsI.toFixed(1)} LUFS against ${payload.targetLufs.toFixed(1)} LUFS target.`,
        loudnessMatch: {
          targetLufs: typeof lm.targetLufs === 'number' ? lm.targetLufs : payload.targetLufs,
          measuredLufs: typeof lm.measuredLufs === 'number' ? lm.measuredLufs : payload.meterSnapshot.master.lufsI,
          compensationDb: typeof lm.abCompensationDb === 'number' ? lm.abCompensationDb : 0,
          deltaLufs: typeof lm.deltaLufs === 'number' ? lm.deltaLufs : 0,
        },
        operations: stagedOps,
      };
      setPlan(nextPlan);
      if (stagedOps.length > 0) {
        applyPreviewAudio(nextPlan);
      }
    } catch (err: unknown) {
      if (controller.signal.aborted) return;
      setErrorText(err instanceof Error ? err.message : 'Mix analysis failed');
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      setBusy(false);
      setStatusStep('');
    }
  };

  const handleSubmitPrompt = async (promptText?: string) => {
    const trimmed = (promptText ?? input).trim();
    if (!trimmed || busy) return;

    restorePreviewAudio();
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setInput('');
    setUserPrompt(trimmed);
    setBusy(true);
    setErrorText(null);
    setApplied(false);
    setOpsPage(0);
    setStatusStep('Analyzing session telemetry...');

    const streamedOps: StagedOp[] = [];
    let resolvedPlan: StagedPlan | null = null;
    let streamError: string | null = null;

    try {
      const payload = buildTelemetryPayload();
      const result = await studioClient.turn(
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
            } else if (type === 'error' && typeof ev.message === 'string') {
              streamError = ev.message;
            }
          },
        },
      );

      if (controller.signal.aborted) return;
      if (streamError) throw new Error(streamError);

      const finalPlan: StagedPlan | null =
        resolvedPlan ??
        ((result as Record<string, unknown>)?.plan as StagedPlan | undefined) ??
        (streamedOps.length > 0
          ? {
              id: `turn_${Date.now().toString(36)}`,
              title: 'STAGED MIX EDITS',
              rationale: String((result as Record<string, unknown>)?.summary || 'Staged edits ready for loudness-matched audition.'),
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

      setPlan(finalPlan);
      if (finalPlan.operations.length > 0) {
        applyPreviewAudio(finalPlan);
      }
    } catch (err: unknown) {
      if (controller.signal.aborted) return;
      setErrorText(err instanceof Error ? err.message : 'Mix assistant request failed');
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      setBusy(false);
      setStatusStep('');
    }
  };

  const totalOpPages = plan ? Math.max(1, Math.ceil(plan.operations.length / opsPerPage)) : 1;
  const safeOpPage = Math.max(0, Math.min(totalOpPages - 1, opsPage));
  const visibleOps = plan
    ? plan.operations.slice(safeOpPage * opsPerPage, (safeOpPage + 1) * opsPerPage)
    : [];

  return (
    <div className={`asst-panel ${isIdle ? 'is-idle' : 'has-active-card'}`}>
      <div className="asst-feed">
        {userPrompt && !isMobile && <div className="msg-user">{userPrompt}</div>}

        {busy && (
          <div className="msg-asst-card is-loading">
            <div className="asst-card-head">
              <span className="asst-card-title">
                <Loader2 size={12} className="toolbox-spin-icon" />
                <span>STAGING PLAN</span>
              </span>
              <button
                type="button"
                className="deck-btn-xs"
                onClick={() => abortRef.current?.abort()}
              >
                STOP
              </button>
            </div>
            <div className="asst-diag">{statusStep || 'Analyzing mix...'}</div>
          </div>
        )}

        {errorText && !busy && (
          <div className="msg-asst-card is-error" role="alert">
            <div className="asst-card-head">
              <span className="asst-card-title">ASSISTANT</span>
              <button type="button" className="deck-btn-xs" onClick={handleDismissPlan} aria-label="Dismiss error">
                <X size={12} />
              </button>
            </div>
            <div className="asst-diag">{errorText}</div>
          </div>
        )}

        {plan && !busy && (
          <div className="msg-asst-card">
            <div className="asst-card-head">
              <span className="asst-card-title">
                ◈ {plan.title} · {plan.operations.length} EDIT{plan.operations.length === 1 ? '' : 'S'}
              </span>
              <div className="asst-card-head-right">
                {totalOpPages > 1 && (
                  <div className="asst-ops-pager">
                    <button
                      type="button"
                      className="lyrics-pager-btn"
                      disabled={safeOpPage <= 0}
                      onClick={() => setOpsPage((p) => Math.max(0, p - 1))}
                      aria-label="Previous staged edits"
                    >
                      ‹
                    </button>
                    <span>
                      {safeOpPage + 1}/{totalOpPages}
                    </span>
                    <button
                      type="button"
                      className="lyrics-pager-btn"
                      disabled={safeOpPage >= totalOpPages - 1}
                      onClick={() => setOpsPage((p) => Math.min(totalOpPages - 1, p + 1))}
                      aria-label="Next staged edits"
                    >
                      ›
                    </button>
                  </div>
                )}
                {plan.range && (
                  <span className="asst-range-pill">
                    {formatShortTime(plan.range.startSec)} – {formatShortTime(plan.range.endSec)}
                  </span>
                )}
              </div>
            </div>

            {!isMobile && <div className="asst-diag">{plan.rationale}</div>}

            {visibleOps.length > 0 && (
              <div ref={diffListRef} className="diff-list">
                {visibleOps.map((op, idx) => {
                  const rowColor = resolveOpAccent(op, tracks);
                  return (
                    <div
                      key={`${op.op}-${op.trackId ?? 'm'}-${safeOpPage * opsPerPage + idx}`}
                      className="diff-row"
                      style={{ '--row-col': rowColor } as React.CSSProperties}
                    >
                      <div className="diff-top">
                        <span className="diff-label">{op.label}</span>
                        <span className={`diff-state ${applied ? 'is-applied' : ''}`}>
                          {applied ? 'APPLIED' : 'STAGED'}
                        </span>
                      </div>
                      <div className="diff-val">{op.summary}</div>
                    </div>
                  );
                })}
              </div>
            )}

            <div className="ab-card-bar">
              {plan.operations.length > 0 && !applied && (
                <>
                  <button
                    type="button"
                    className={`asst-ab-btn ${previewSide === 'B' ? 'is-b' : ''}`}
                    onClick={handleToggleAB}
                  >
                    <SlidersHorizontal size={12} />
                    <span>A/B PREVIEW · {previewSide}</span>
                  </button>
                  <button
                    type="button"
                    className="asst-apply-btn"
                    onClick={handleApplyPlan}
                  >
                    <Check size={12} />
                    <span>APPLY</span>
                  </button>
                </>
              )}
              {applied && (
                <span className="asst-applied-badge">
                  <Check size={12} />
                  <span>APPLIED</span>
                </span>
              )}
              <button
                type="button"
                className="asst-dismiss-btn"
                onClick={handleDismissPlan}
                aria-label="Dismiss staged edits"
              >
                <X size={12} />
              </button>
            </div>
          </div>
        )}

        {isIdle && (
          <>
            <div className="asst-idle-bar">
              <button
                type="button"
                className="asst-scan-btn"
                onClick={() => void handleScanMix()}
              >
                <Radar size={13} />
                <span>SCAN MIX</span>
              </button>
              <span ref={idleLufsPillRef} className="asst-target-pill">
                {matchTargetLufs.toFixed(0)} LUFS
              </span>
            </div>

            {!isMobile && (
              <div className="asst-telemetry-card" aria-label="Live acoustic telemetry">
                <div className="asst-tele-row-3">
                  <div className="asst-tele-cell">
                    <span className="asst-tele-lbl">INT LUFS</span>
                    <span ref={intLufsRef} className="asst-tele-val">— LUFS</span>
                  </div>
                  <div className="asst-tele-cell">
                    <span className="asst-tele-lbl">SHORT</span>
                    <span ref={shortLufsRef} className="asst-tele-val">— LUFS</span>
                  </div>
                  <div className="asst-tele-cell">
                    <span className="asst-tele-lbl">TRUE PEAK</span>
                    <span ref={truePeakRef} className="asst-tele-val">— dBTP</span>
                  </div>
                </div>
                <div className="asst-tele-row-2">
                  <div className="asst-tele-cell">
                    <span className="asst-tele-lbl">ACTIVE TRACKS</span>
                    <span className="asst-tele-val is-accent">{trackCounts.label}</span>
                  </div>
                  <div className="asst-tele-cell">
                    <span className="asst-tele-lbl">TARGET HEADROOM</span>
                    <span ref={headroomRef} className="asst-tele-val">
                      {matchTargetLufs.toFixed(0)} LUFS · {ceilDb.toFixed(1)} dBTP
                    </span>
                  </div>
                </div>
                <div className="asst-tele-meter" aria-hidden="true">
                  <span className="asst-tele-meter-track">
                    <span ref={meterFillLRef} className="asst-tele-meter-fill" />
                  </span>
                  <span className="asst-tele-meter-track">
                    <span ref={meterFillRRef} className="asst-tele-meter-fill" />
                  </span>
                </div>
              </div>
            )}
          </>
        )}
      </div>

      {/* Live Contextual Producer Prompts from /api/studio/prompts ONLY */}
      {!plan && !busy && quickPrompts.length > 0 && (
        <div className="asst-quick-block">
          <div className="quick-prompts-grid">
            {quickPrompts.map((qp) => (
              <button
                key={qp.id}
                type="button"
                className="qp-btn"
                disabled={busy}
                onClick={() => void handleSubmitPrompt(qp.prompt)}
              >
                <span className="qp-label">{qp.label}</span>
                <span className="qp-arrow" aria-hidden="true">→</span>
              </button>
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
          aria-label="Ask mix assistant"
          placeholder="Ask mix assistant..."
          value={input}
          disabled={busy}
          onChange={(e) => setInput(e.target.value)}
        />
        <button
          type="submit"
          className="asst-send-btn"
          disabled={busy || !input.trim()}
        >
          <ArrowRight size={13} />
          <span>SEND</span>
        </button>
      </form>
    </div>
  );
};
