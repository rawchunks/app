import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Disc,
  Drum,
  Maximize2,
  Plus,
  Shuffle,
  Sparkles,
  Trash2,
  Volume2,
} from 'lucide-react';
import { toast } from 'sonner';
import { useDawStore } from '@/lib/daw/store';
import {
  DEFAULT_FX,
  isTrackSynthModified,
  type DAWTrack,
  type SequencerVoice,
} from '@/lib/daw/types';
import { dawEngine } from '@/lib/daw/engine';
import { DRUM_OUT_BUS_MAP, analyzeDrumResynthBuffer, encodeDrumVoice } from '@/lib/daw/host';
import { decodeAudioFile } from '@/lib/audio/peaks';
import { getDecodedAudioBuffer } from '@/lib/audio/fetch';
import { midiHost, midiNoteToDrumVoice } from '@/lib/daw/midi';
import { DRUM_STEPS } from '@/lib/daw/notes';
import { GM_DRUM_KIT } from '@/lib/daw/strudel/parse';
import { getDrumKeycap } from '@/lib/daw/keymap';
import { useDrumMusicalTyping } from '@/hooks/use-typing';
import { useMobile } from '@/hooks/use-viewport';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { Select, SelectContent, SelectItem, SelectTrigger } from '@/components/ui/select';
import { Tooltip } from '@/components/ui/tooltip';
import { colorAlpha, readPluginPalette, resolveDrumToken, tokenColor } from '@/components/daw/theme';
import {
  ActiveInstrumentRow,
  EmptyInstrumentCard,
  InstrumentInstanceSwitcher,
  InstrumentModalTabs,
  InstrumentPlayButton,
  SynthVersionPills,
  useInstrumentModal,
  useModalTabSwitch,
} from './shared';
import {
  DRAFT_DRUMS_PREVIEW_ID,
  LayerPreviewButton,
  clearDraftPreview,
} from './preview';

export interface DrumsProps {
  track?: DAWTrack;
  inline?: boolean;
}

export type DrumRateId = 'half' | 'trip' | '1x' | '2x';
export type DrumKitId = '808' | '909' | 'acoustic' | 'fm' | 'modal';
export type DrumPatternLogic = 'none' | 'or' | 'and' | 'xor';
export type DrumMapMotion = 'orbit' | 'path' | 'drift' | 'jitter';

export interface DrumVoiceState extends SequencerVoice {
  voiceId?: number;
  chokeGroup?: number; // 0 = OFF, 1..7
  rate?: DrumRateId; // non-destructive per-lane playback rate
  stepOffsetsMs?: number[]; // per-step micro-timing nudge (-40..+40 ms)
  probability?: number[]; // per-step trigger probability (0..1)
  ratchet?: number[]; // per-step ratchet subdivisions (1..8)
  stepLength?: number; // per-lane step count (1..64)
  patternLogic?: DrumPatternLogic; // OR / AND / XOR combinator
  pLocks?: Record<number, Record<string, number>>; // per-step pitch/decay/pan locks
}

export interface DrumVoiceSpec {
  voiceId: number;
  name: string; // canonical encodeDrumVoice-exact identifier
  label: string; // clean UI label
  triggerKey: string;
  gmMidi: number;
  defaultChoke: number;
  defaultVel: number;
  color: string;
}

export const POLY_RATES: ReadonlyArray<{
  id: DrumRateId;
  label: string;
  factor: number;
  desc: string;
}> = [
  { id: 'half', label: '½×', factor: 0.5, desc: 'Half-time 1/8 lane rate (preserves all steps)' },
  { id: 'trip', label: '1/12T', factor: 0.75, desc: 'Eighth-note triplet 1/12T lane rate (12 steps/bar)' },
  { id: '1x', label: '1×', factor: 1, desc: 'Standard 1/16 step rate' },
  { id: '2x', label: '2×', factor: 2, desc: 'Double-time 1/32 lane rate (preserves all steps)' },
] as const;

export const DRUM_KITS: ReadonlyArray<{ id: DrumKitId; label: string; code: number }> = [
  { id: '808', label: '808', code: 0 },
  { id: '909', label: '909', code: 1 },
  { id: 'acoustic', label: 'ACOUSTIC', code: 2 },
  { id: 'fm', label: 'FM', code: 3 },
  { id: 'modal', label: 'MODAL', code: 4 },
] as const;

export const KIT_PRESETS = DRUM_KITS;

const CHOKE_GROUP_OPTIONS = [0, 1, 2, 3, 4, 5, 6, 7] as const;
const RATCHET_OPTIONS = [1, 2, 3, 4, 5, 6, 7, 8] as const;
const PATTERN_LOGIC_OPTIONS: ReadonlyArray<{ id: DrumPatternLogic; label: string }> = [
  { id: 'none', label: 'OFF' },
  { id: 'or', label: 'OR' },
  { id: 'and', label: 'AND' },
  { id: 'xor', label: 'XOR' },
] as const;
const MAP_MOTION_OPTIONS: ReadonlyArray<{ id: DrumMapMotion; label: string }> = [
  { id: 'orbit', label: 'ORBIT' },
  { id: 'path', label: 'PATH' },
  { id: 'drift', label: 'DRIFT' },
  { id: 'jitter', label: 'JITTER' },
] as const;
const BEAT_MAP_GRID = 17;
const MAX_LANE_STEPS = 64;
const MAX_OFFSET_MS = 40;
const VOICES_PER_BANK = 8;
const VOICE_BASE_HZ: readonly number[] = [
  55, 195, 7200, 6800, 1200, 950, 92, 132, 178, 5200, 4800, 560, 2400, 8200, 240, 48,
];

const DRUM_VOICE_META: ReadonlyArray<{
  name: string;
  label: string;
  triggerKey: string;
  defaultChoke: number;
  defaultVel: number;
}> = [
  { name: 'KICK', label: 'Kick', triggerKey: 'bd', defaultChoke: 0, defaultVel: 0.92 },
  { name: 'SNARE', label: 'Snare', triggerKey: 'sd', defaultChoke: 0, defaultVel: 0.85 },
  { name: 'CLOSED HAT', label: 'Cl Hat', triggerKey: 'ch', defaultChoke: 1, defaultVel: 0.72 },
  { name: 'OPEN HAT', label: 'Op Hat', triggerKey: 'oh', defaultChoke: 1, defaultVel: 0.76 },
  { name: 'CLAP', label: 'Clap', triggerKey: 'cp', defaultChoke: 0, defaultVel: 0.84 },
  { name: 'RIM', label: 'Rim', triggerKey: 'rim', defaultChoke: 0, defaultVel: 0.78 },
  { name: 'LOW TOM', label: 'Lo Tom', triggerKey: 'lt', defaultChoke: 0, defaultVel: 0.82 },
  { name: 'MID TOM', label: 'Mid Tom', triggerKey: 'mt', defaultChoke: 0, defaultVel: 0.82 },
  { name: 'HIGH TOM', label: 'Hi Tom', triggerKey: 'ht', defaultChoke: 0, defaultVel: 0.80 },
  { name: 'RIDE', label: 'Ride', triggerKey: 'ride', defaultChoke: 0, defaultVel: 0.74 },
  { name: 'CRASH', label: 'Crash', triggerKey: 'crash', defaultChoke: 0, defaultVel: 0.78 },
  { name: 'COWBELL', label: 'Cowbell', triggerKey: 'cb', defaultChoke: 0, defaultVel: 0.78 },
  { name: 'CLAVE', label: 'Clave', triggerKey: 'clave', defaultChoke: 0, defaultVel: 0.76 },
  { name: 'SHAKER', label: 'Shaker', triggerKey: 'shaker', defaultChoke: 0, defaultVel: 0.68 },
  { name: 'PERC', label: 'Perc 1', triggerKey: 'perc', defaultChoke: 0, defaultVel: 0.78 },
  { name: 'SUB', label: 'Perc 2', triggerKey: 'sub', defaultChoke: 0, defaultVel: 0.86 },
];

export const DRUM_KIT_16: readonly DrumVoiceSpec[] = DRUM_VOICE_META.map((meta, idx) => ({
  voiceId: idx,
  name: meta.name,
  label: meta.label,
  triggerKey: meta.triggerKey,
  gmMidi: GM_DRUM_KIT[idx]?.gmMidi ?? (36 + idx),
  defaultChoke: meta.defaultChoke,
  defaultVel: meta.defaultVel,
  color: `var(${resolveDrumToken(idx)})`,
}));

export const DRUM_OUT_OPTIONS = Object.keys(DRUM_OUT_BUS_MAP) as readonly string[];

function formatDrumOutLabel(bus: string): string {
  if (bus === 'main') return 'MAIN';
  const idx = DRUM_OUT_BUS_MAP[bus];
  if (idx === 0) return 'BUS 1 (AUX A)';
  if (idx === 1) return 'BUS 2 (AUX B)';
  if (typeof idx === 'number' && idx >= 2) return `BUS ${idx + 1}`;
  return bus.toUpperCase();
}

function clampChokeGroup(val: unknown, fallback = 0): number {
  const n = typeof val === 'number' ? Math.round(val) : fallback;
  return Number.isFinite(n) ? Math.max(0, Math.min(7, n)) : fallback;
}

function normalizeRateId(val: unknown): DrumRateId {
  if (val === 'half' || val === 0.5) return 'half';
  if (val === 'trip' || val === 0.75) return 'trip';
  if (val === '2x' || val === 2) return '2x';
  return '1x';
}

function clampOffsetMs(val: unknown): number {
  const n = typeof val === 'number' && Number.isFinite(val) ? Math.round(val) : 0;
  return Math.max(-MAX_OFFSET_MS, Math.min(MAX_OFFSET_MS, n));
}

function clampProb(val: unknown): number {
  const n = typeof val === 'number' && Number.isFinite(val) ? val : 1;
  return Math.max(0, Math.min(1, Number(n.toFixed(2))));
}

function clampRatchet(val: unknown): number {
  const n = typeof val === 'number' && Number.isFinite(val) ? Math.round(val) : 1;
  return Math.max(1, Math.min(8, n));
}

function clampStepLength(val: unknown, fallback = DRUM_STEPS): number {
  const n = typeof val === 'number' && Number.isFinite(val) ? Math.round(val) : fallback;
  return Math.max(1, Math.min(MAX_LANE_STEPS, n));
}

function normalizePatternLogic(val: unknown): DrumPatternLogic {
  if (val === 'or' || val === 'and' || val === 'xor') return val;
  return 'none';
}

function normalizeDrumKit(raw: unknown): DrumKitId {
  if (raw === '808' || raw === '909' || raw === 'acoustic' || raw === 'fm' || raw === 'modal') {
    return raw;
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const idx = Math.max(0, Math.min(DRUM_KITS.length - 1, Math.round(raw)));
    return DRUM_KITS[idx]?.id ?? '909';
  }
  return '909';
}

function createEmptyVoices16(stepCount = DRUM_STEPS): DrumVoiceState[] {
  const len = clampStepLength(stepCount, DRUM_STEPS);
  return DRUM_KIT_16.map((spec) => ({
    voiceId: spec.voiceId,
    name: spec.name,
    steps: new Array<boolean>(len).fill(false),
    velocity: new Array<number>(len).fill(spec.defaultVel),
    muted: false,
    volume: 1,
    chokeGroup: spec.defaultChoke,
    rate: '1x',
    stepOffsetsMs: new Array<number>(len).fill(0),
    probability: new Array<number>(len).fill(1),
    ratchet: new Array<number>(len).fill(1),
    stepLength: len,
    patternLogic: 'none',
    pLocks: {},
  }));
}

const EMPTY_VOICES_16: DrumVoiceState[] = createEmptyVoices16(DRUM_STEPS);

function parseChokeMapParam(raw: unknown): number[] | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const parts = raw.split(',').map((s) => Number(s.trim()));
  if (parts.length !== DRUM_KIT_16.length) return null;
  return parts.map((n, i) => clampChokeGroup(n, DRUM_KIT_16[i].defaultChoke));
}

/**
 * Normalizes any legacy 5-voice or full 16-voice drum pattern into all 16 distinct voices
 * (`0..15` matching `GM_DRUM_KIT` / `drums.rs`) without losing any user steps or settings.
 */
export function normalizeVoices16(
  existing?: readonly SequencerVoice[],
  chokeParam?: unknown,
): DrumVoiceState[] {
  const persistedChokes = parseChokeMapParam(chokeParam);
  const stepLen = clampStepLength(
    Math.max(
      DRUM_STEPS,
      ...(existing ?? []).map((v) => Math.max(v.steps?.length ?? DRUM_STEPS, v.stepLength ?? 0)),
    ),
    DRUM_STEPS,
  );
  const base = createEmptyVoices16(stepLen);
  if (persistedChokes) {
    for (let i = 0; i < DRUM_KIT_16.length; i++) {
      base[i].chokeGroup = persistedChokes[i];
    }
  }
  if (!existing || existing.length === 0) return base;

  const isAlready16 = existing.length === DRUM_KIT_16.length;
  existing.forEach((raw, idx) => {
    const ext = raw as DrumVoiceState;
    const targetId =
      typeof ext.voiceId === 'number' && ext.voiceId >= 0 && ext.voiceId < DRUM_KIT_16.length
        ? ext.voiceId
        : isAlready16
          ? idx
          : encodeDrumVoice(raw.name);
    if (targetId < 0 || targetId >= DRUM_KIT_16.length) return;

    const spec = DRUM_KIT_16[targetId];
    const laneLen = clampStepLength(ext.stepLength ?? raw.steps?.length ?? stepLen, stepLen);
    const allocLen = Math.max(stepLen, laneLen);
    const steps = Array.from({ length: allocLen }, (_, s) => Boolean(raw.steps?.[s]));
    const velocity = Array.from({ length: allocLen }, (_, s) => {
      const v = raw.velocity?.[s];
      return typeof v === 'number' && Number.isFinite(v) ? Math.max(0.05, Math.min(1, v)) : spec.defaultVel;
    });
    const stepOffsetsMs = Array.from({ length: allocLen }, (_, s) => clampOffsetMs(ext.stepOffsetsMs?.[s]));
    const probability = Array.from({ length: allocLen }, (_, s) => clampProb(ext.probability?.[s]));
    const ratchet = Array.from({ length: allocLen }, (_, s) => clampRatchet(ext.ratchet?.[s]));
    const pLocks: Record<number, Record<string, number>> = {};
    if (ext.pLocks && typeof ext.pLocks === 'object') {
      for (const [k, locks] of Object.entries(ext.pLocks)) {
        const stepIdx = Number(k);
        if (!Number.isInteger(stepIdx) || stepIdx < 0 || stepIdx >= allocLen) continue;
        if (!locks || typeof locks !== 'object') continue;
        const clean: Record<string, number> = {};
        for (const [lk, lv] of Object.entries(locks)) {
          if (typeof lv === 'number' && Number.isFinite(lv)) clean[lk] = lv;
        }
        if (Object.keys(clean).length > 0) pLocks[stepIdx] = clean;
      }
    }
    const chokeGroup =
      typeof ext.chokeGroup === 'number'
        ? clampChokeGroup(ext.chokeGroup, spec.defaultChoke)
        : (persistedChokes?.[targetId] ?? spec.defaultChoke);

    const rawVol = raw.volume;
    const volume =
      typeof rawVol === 'number' && Number.isFinite(rawVol)
        ? Math.max(0, Math.min(1.5, rawVol))
        : 1;

    base[targetId] = {
      voiceId: targetId,
      name: spec.name,
      steps,
      velocity,
      muted: Boolean(raw.muted),
      volume,
      chokeGroup,
      rate: normalizeRateId(ext.rate),
      stepOffsetsMs,
      probability,
      ratchet,
      stepLength: laneLen,
      patternLogic: normalizePatternLogic(ext.patternLogic),
      pLocks,
    };
  });

  return base;
}

const GROOVE_PRESETS: ReadonlyArray<{
  id: string;
  label: string;
  pattern: Partial<Record<number, number[]>>;
}> = [
  {
    id: 'house',
    label: 'HOUSE',
    pattern: {
      0: [0, 4, 8, 12],
      2: [0, 4, 8, 12],
      3: [2, 6, 10, 14],
      4: [4, 12],
      13: [1, 3, 5, 7, 9, 11, 13, 15],
      14: [7, 15],
    },
  },
  {
    id: 'boombap',
    label: 'BOOM BAP',
    pattern: {
      0: [0, 7, 10],
      1: [4, 12],
      2: [0, 2, 4, 6, 8, 10, 12, 14],
      3: [14],
      5: [15],
      15: [0, 10],
    },
  },
  {
    id: 'trap',
    label: 'TRAP',
    pattern: {
      0: [0, 6, 10],
      1: [8],
      2: [0, 2, 3, 4, 6, 8, 10, 11, 12, 14, 15],
      4: [8],
      5: [5, 13],
      11: [11],
      15: [0, 6, 10],
    },
  },
  {
    id: 'breaks',
    label: 'BREAKS',
    pattern: {
      0: [0, 10],
      1: [4, 7, 12, 15],
      2: [0, 2, 4, 6, 8, 10, 12, 14],
      3: [6],
      6: [13],
      9: [0, 4, 8, 12],
      14: [3, 9],
    },
  },
  {
    id: 'afro',
    label: 'AFRO',
    pattern: {
      0: [0, 6, 10, 14],
      1: [4, 12],
      4: [3, 11],
      5: [2, 6, 10],
      12: [0, 3, 6, 10, 12],
      13: [0, 2, 4, 6, 8, 10, 12, 14],
      14: [5, 9, 13],
    },
  },
];

function computeEuclidean(hits: number, steps: number, rotation = 0): boolean[] {
  const n = Math.max(1, steps);
  const k = Math.max(0, Math.min(n, hits));
  const out = new Array<boolean>(n).fill(false);
  if (k === 0) return out;
  for (let i = 0; i < n; i++) {
    const cur = Math.floor(((i + 1) * k) / n);
    const prev = Math.floor((i * k) / n);
    if (cur > prev) {
      out[(i + rotation) % n] = true;
    }
  }
  return out;
}

/**
 * Deterministic 17x17 bilinear beat-map synthesizer morphing 4 corner groove archetypes
 * (HOUSE [0,0], TRAP [1,0], BREAKS [0,1], AFRO [1,1]) + timbre coordinates.
 */
function buildBeatMapPattern(
  mapX: number,
  mapY: number,
  stepCount: number,
): {
  stepsByVoice: boolean[][];
  timbre: { punch: number; tone: number; subBody: number; rotHat: number; liveVar: number };
} {
  const u = Math.max(0, Math.min(1, mapX));
  const v = Math.max(0, Math.min(1, mapY));
  const c00 = GROOVE_PRESETS[0].pattern; // House
  const c10 = GROOVE_PRESETS[2].pattern; // Trap
  const c01 = GROOVE_PRESETS[3].pattern; // Breaks
  const c11 = GROOVE_PRESETS[4].pattern; // Afro

  const w00 = (1 - u) * (1 - v);
  const w10 = u * (1 - v);
  const w01 = (1 - u) * v;
  const w11 = u * v;

  const stepsByVoice: boolean[][] = Array.from({ length: DRUM_KIT_16.length }, (_, voiceIdx) => {
    const s00 = new Set(c00[voiceIdx] ?? []);
    const s10 = new Set(c10[voiceIdx] ?? []);
    const s01 = new Set(c01[voiceIdx] ?? []);
    const s11 = new Set(c11[voiceIdx] ?? []);
    return Array.from({ length: stepCount }, (_, stepIdx) => {
      const m = stepIdx % DRUM_STEPS;
      const weight =
        (s00.has(m) ? w00 : 0) +
        (s10.has(m) ? w10 : 0) +
        (s01.has(m) ? w01 : 0) +
        (s11.has(m) ? w11 : 0);
      const bias = ((voiceIdx * 7 + m * 13) % 17) / 68;
      return weight >= 0.42 + bias * 0.16;
    });
  });

  const timbre = {
    punch: Number((0.45 + 0.45 * (0.6 * u + 0.4 * (1 - v))).toFixed(2)),
    tone: Number((0.28 + 0.62 * (0.5 * u + 0.5 * v)).toFixed(2)),
    subBody: Number((0.15 + 0.7 * (u * (1 - 0.35 * v))).toFixed(2)),
    rotHat: Number((0.1 + 0.75 * v).toFixed(2)),
    liveVar: Number((0.08 + 0.55 * (v * (0.5 + 0.5 * u))).toFixed(2)),
  };

  return { stepsByVoice, timbre };
}

function buildGrooveBendOffsets(
  preset: 'push' | 'drag' | 'sbend' | 'flat',
  stepCount: number,
): number[] {
  return Array.from({ length: stepCount }, (_, s) => {
    const phase = (s % DRUM_STEPS) / DRUM_STEPS;
    if (preset === 'flat') return 0;
    if (preset === 'push') return Math.round(-Math.sin(phase * Math.PI) * 22);
    if (preset === 'drag') return Math.round(Math.sin(phase * Math.PI) * 24);
    return Math.round(Math.sin(phase * Math.PI * 2) * 26);
  });
}

const isExplicitDrumTrack = (t: DAWTrack) =>
  t.type === 'sequencer' ||
  t.instrumentKind === 'drums' ||
  Boolean(t.drumPattern && t.drumPattern.length > 0) ||
  Boolean(t.sequencerVoices && t.sequencerVoices.length > 0);

const isPopulatedStoreDrumTrack = (t: DAWTrack) =>
  t.type === 'sequencer' ||
  t.instrumentKind === 'drums' ||
  (Boolean(t.sequencerVoices && t.sequencerVoices.length > 0) && isTrackSynthModified(t));

export const Drums: React.FC<DrumsProps> = ({ track, inline = false }) => {
  const tracks = useDawStore((s) => s.tracks);
  const selectedTrackId = useDawStore((s) => s.selectedTrackId);
  const setSelectedTrackId = useDawStore((s) => s.setSelectedTrackId);
  const addTrack = useDawStore((s) => s.addTrack);
  const addInstrumentTrack = useDawStore((s) => s.addInstrumentTrack);
  const addTrackDevice = useDawStore((s) => s.addTrackDevice);
  const updateTrackDevice = useDawStore((s) => s.updateTrackDevice);
  const ensureDynamicAuxTrack = useDawStore((s) => s.ensureDynamicAuxTrack);
  const isPlaying = useDawStore((s) => s.isPlaying);
  const bpm = useDawStore((s) => s.bpm);
  const sequencerSteps = useDawStore((s) => s.sequencerSteps);
  const pushHistory = useDawStore((s) => s.pushHistory);

  const isMobile = useMobile();

  const [voiceBank, setVoiceBank] = useState<0 | 1>(0);
  const [previewVoiceIdx, setPreviewVoiceIdx] = useState<number>(0);
  const [isKeyRecEnabled, setIsKeyRecEnabled] = useState<boolean>(true);
  const [stepCursor, setStepCursor] = useState<number>(0);
  const [stepPage, setStepPage] = useState<number>(0);
  const [subMode, setSubMode] = useState<'matrix' | 'pads' | 'euclid' | 'map'>('matrix');
  const [grooveMode, setGrooveMode] = useState<'swing' | 'bend'>('swing');
  const [bendScope, setBendScope] = useState<'lane' | 'all'>('lane');
  const [pLockOpen, setPLockOpen] = useState<boolean>(false);
  const [logicPartnerIdx, setLogicPartnerIdx] = useState<number>(1);
  const [mapCoord, setMapCoord] = useState<{ x: number; y: number }>({ x: 0.25, y: 0.25 });
  const [mapMotion, setMapMotion] = useState<DrumMapMotion>('orbit');
  const [mapRunning, setMapRunning] = useState<boolean>(false);
  const [mapTarget, setMapTarget] = useState<'both' | 'pattern' | 'timbre'>('both');
  const [mapPath, setMapPath] = useState<Array<{ x: number; y: number }>>([
    { x: 0.2, y: 0.2 },
    { x: 0.8, y: 0.25 },
    { x: 0.75, y: 0.8 },
    { x: 0.25, y: 0.75 },
  ]);
  const [resynthing, setResynthing] = useState<boolean>(false);
  const [activePadState, setActivePadState] = useState<{ voiceId: number; vel: number } | null>(null);
  const [euclidHits, setEuclidHits] = useState<number>(5);
  const [euclidRot, setEuclidRot] = useState<number>(0);
  const padTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const resynthInputRef = useRef<HTMLInputElement | null>(null);
  const bendCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const mapCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const mapPosRef = useRef<{ x: number; y: number }>({ x: 0.25, y: 0.25 });
  const mapPhaseRef = useRef<number>(0);
  const mapLastPatchRef = useRef<number>(0);
  const mapDragPathRef = useRef<boolean>(false);

  const sequencerTrack =
    (track && isExplicitDrumTrack(track) ? track : null) ||
    tracks.find((t) => t.id === selectedTrackId && isPopulatedStoreDrumTrack(t)) ||
    tracks.find((t) => isPopulatedStoreDrumTrack(t));

  const drumDevice = (sequencerTrack?.devices ?? []).find((d) => d.kind === 'drums') ?? null;
  const kit: DrumKitId = normalizeDrumKit(drumDevice?.params?.kit);
  const punch = typeof drumDevice?.params?.punch === 'number' ? drumDevice.params.punch : 0.6;
  const tone = typeof drumDevice?.params?.tone === 'number' ? drumDevice.params.tone : 0.5;
  const swing = typeof drumDevice?.params?.swing === 'number' ? drumDevice.params.swing : 0;
  const liveVar = typeof drumDevice?.params?.liveVar === 'number' ? drumDevice.params.liveVar : 0;
  const loadGlitch =
    typeof drumDevice?.params?.loadGlitch === 'number' ? drumDevice.params.loadGlitch : 0;
  const subBody = typeof drumDevice?.params?.subBody === 'number' ? drumDevice.params.subBody : 0;
  const rotHat = typeof drumDevice?.params?.rotHat === 'number' ? drumDevice.params.rotHat : 0;

  const { isModalOpen, setIsModalOpen } = useInstrumentModal({
    tool: 'sequencer',
    ownerId: 'drums',
    trackId: sequencerTrack?.id,
    createGuideTarget: 'drums.create',
    createDescription: 'Use CREATE DRUMS TRACK to add a drum lane.',
    focusForStep: (step) => (step.id === 'D1' ? '[data-guide="drums.steps"] button' : undefined),
  });
  useModalTabSwitch('drums', setIsModalOpen);

  const rawVoices = sequencerTrack?.drumPattern ?? sequencerTrack?.sequencerVoices;
  const chokeMapParam = drumDevice?.params?.chokeGroups;
  const voices = useMemo<DrumVoiceState[]>(
    () => (rawVoices ? normalizeVoices16(rawVoices, chokeMapParam) : EMPTY_VOICES_16),
    [rawVoices, chokeMapParam],
  );

  const totalSteps = Math.max(DRUM_STEPS, ...voices.map((v) => v.steps.length));
  const stepsPerPage = isMobile ? 8 : 16;
  const stepPageCount = Math.max(1, Math.ceil(totalSteps / stepsPerPage));
  const safePage = Math.max(0, Math.min(stepPage, stepPageCount - 1));
  const pageStart = safePage * stepsPerPage;
  const pageEnd = Math.min(totalSteps, pageStart + stepsPerPage);
  const visibleStepCount = Math.max(1, pageEnd - pageStart);

  const bankStart = voiceBank * VOICES_PER_BANK;
  const bankEnd = Math.min(voices.length, bankStart + VOICES_PER_BANK);
  const bankVoices = voices.slice(bankStart, bankEnd);
  const bankAHits = useMemo(
    () => voices.slice(0, VOICES_PER_BANK).reduce((acc, v) => acc + v.steps.filter(Boolean).length, 0),
    [voices],
  );
  const bankBHits = useMemo(
    () => voices.slice(VOICES_PER_BANK).reduce((acc, v) => acc + v.steps.filter(Boolean).length, 0),
    [voices],
  );

  useEffect(() => {
    const cursorPage = Math.min(stepPageCount - 1, Math.floor(stepCursor / stepsPerPage));
    setStepPage((prev) => (prev === cursorPage ? prev : cursorPage));
  }, [stepCursor, stepsPerPage, stepPageCount]);

  useEffect(
    () => () => {
      if (padTimerRef.current !== null) clearTimeout(padTimerRef.current);
      clearDraftPreview(DRAFT_DRUMS_PREVIEW_ID);
    },
    [],
  );

  const activeStep =
    sequencerTrack && sequencerSteps && typeof sequencerSteps[sequencerTrack.id] === 'number'
      ? (sequencerSteps[sequencerTrack.id] as number)
      : 0;

  const safeVoiceIdx = Math.max(0, Math.min(previewVoiceIdx, voices.length - 1));
  const safeStepIdx = Math.max(0, Math.min(stepCursor, totalSteps - 1));
  const activePreviewVoice = voices[safeVoiceIdx] ?? EMPTY_VOICES_16[0];
  const activePreviewSpec = DRUM_KIT_16[safeVoiceIdx] ?? DRUM_KIT_16[0];
  const selectedStepOffsetMs = clampOffsetMs(activePreviewVoice?.stepOffsetsMs?.[safeStepIdx]);
  const selectedStepVelocity = activePreviewVoice?.velocity?.[safeStepIdx] ?? activePreviewSpec.defaultVel;
  const selectedStepProb = clampProb(activePreviewVoice?.probability?.[safeStepIdx]);
  const selectedStepRatchet = clampRatchet(activePreviewVoice?.ratchet?.[safeStepIdx]);
  const selectedVoiceLen = clampStepLength(
    activePreviewVoice?.stepLength ?? activePreviewVoice?.steps?.length ?? DRUM_STEPS,
    DRUM_STEPS,
  );
  const selectedVoiceLogic = normalizePatternLogic(activePreviewVoice?.patternLogic);
  const selectedStepPLock = activePreviewVoice?.pLocks?.[safeStepIdx] ?? null;
  const hasSelectedStepPLock = Boolean(
    selectedStepPLock && Object.keys(selectedStepPLock).length > 0,
  );
  const selectedVoiceChoke = clampChokeGroup(
    activePreviewVoice?.chokeGroup,
    activePreviewSpec.defaultChoke,
  );
  const selectedVoiceMuted = Boolean(activePreviewVoice?.muted);
  const selectedVoiceVolume =
    typeof activePreviewVoice?.volume === 'number' && Number.isFinite(activePreviewVoice.volume)
      ? Math.max(0, Math.min(1.5, activePreviewVoice.volume))
      : 1;
  const selectedVoiceRate = normalizeRateId(activePreviewVoice?.rate);
  const selectedVoicePitch =
    typeof drumDevice?.params?.[`voicePitch${safeVoiceIdx}`] === 'number'
      ? Number(drumDevice.params[`voicePitch${safeVoiceIdx}`])
      : 0;
  const selectedVoiceDecay =
    typeof drumDevice?.params?.[`voiceDecay${safeVoiceIdx}`] === 'number'
      ? Number(drumDevice.params[`voiceDecay${safeVoiceIdx}`])
      : 1;
  const selectedVoicePan =
    typeof drumDevice?.params?.[`voicePan${safeVoiceIdx}`] === 'number'
      ? Number(drumDevice.params[`voicePan${safeVoiceIdx}`])
      : 0;
  const rawVoiceOut = drumDevice?.params?.[`voiceOut${safeVoiceIdx}`];
  const selectedVoiceOut =
    typeof rawVoiceOut === 'string' && Object.prototype.hasOwnProperty.call(DRUM_OUT_BUS_MAP, rawVoiceOut)
      ? rawVoiceOut
      : 'main';

  const ensureDrumTrack = useCallback(
    () => sequencerTrack ?? addTrack('sequencer', 'Drums', { openModal: false }),
    [sequencerTrack, addTrack],
  );

  const patchDrumDevice = useCallback(
    (patch: Record<string, number | string | boolean>) => {
      const target = ensureDrumTrack();
      const existing = (target.devices ?? []).find((d) => d.kind === 'drums');
      const dev = existing ?? addTrackDevice(target.id, 'drums');
      updateTrackDevice(target.id, dev.id, { params: patch });
      if (typeof patch.swing === 'number' || typeof patch.chokeGroups === 'string') {
        const latest = useDawStore.getState().tracks.find((t) => t.id === target.id);
        if (latest) {
          dawEngine.scheduleSequencer(latest);
        }
      }
    },
    [ensureDrumTrack, addTrackDevice, updateTrackDevice],
  );

  const handleVoiceOutChange = useCallback(
    (voiceIdx: number, busKey: string) => {
      const safeBus = Object.prototype.hasOwnProperty.call(DRUM_OUT_BUS_MAP, busKey)
        ? busKey
        : 'main';
      const auxIdx = DRUM_OUT_BUS_MAP[safeBus];
      if (typeof auxIdx === 'number' && auxIdx >= 2 && auxIdx <= 15) {
        ensureDynamicAuxTrack(auxIdx);
      }
      patchDrumDevice({ [`voiceOut${voiceIdx}`]: safeBus });
    },
    [ensureDynamicAuxTrack, patchDrumDevice],
  );

  const commitVoices = useCallback(
    (
      target: DAWTrack,
      nextVoices: DrumVoiceState[],
      options?: { syncChokeParam?: boolean },
    ) => {
      const wasOnOriginalStem = target.type === 'stem' && !target.activeVersionId;

      useDawStore.setState((state) => ({
        tracks: state.tracks.map((t) => {
          if (t.id !== target.id) return t;
          const isStem = t.type === 'stem';
          const existingVersions = t.versions ?? [];
          let activeVerId = t.activeVersionId || existingVersions[existingVersions.length - 1]?.id;
          let nextVersions = existingVersions.length > 0
            ? existingVersions.map((ver) =>
                ver.id === activeVerId
                  ? { ...ver, sequencerVoices: structuredClone(nextVoices) }
                  : ver,
              )
            : undefined;
          if (isStem && (!nextVersions || nextVersions.length === 0)) {
            activeVerId = `ver-sequencer-1-${Date.now().toString(36)}`;
            nextVersions = [
              {
                id: activeVerId,
                versionNumber: 1,
                number: 1,
                createdAt: new Date().toISOString(),
                sequencerVoices: structuredClone(nextVoices),
              },
            ];
          }
          const nextMixer = t.mixer ? { ...t.mixer, muted: false } : undefined;
          return {
            ...t,
            isWip: true,
            mounted: true,
            muted: false,
            ...(nextMixer ? { mixer: nextMixer } : {}),
            sequencerVoices: nextVoices,
            drumPattern: nextVoices,
            ...(activeVerId ? { activeVersionId: activeVerId } : {}),
            ...(isStem && activeVerId ? { activeVersionTakeId: activeVerId } : {}),
            ...(nextVersions ? { versions: nextVersions } : {}),
          };
        }),
      }));

      if (wasOnOriginalStem) {
        dawEngine.clearTrackSources(target.id);
      }

      if (options?.syncChokeParam) {
        const chokeStr = nextVoices
          .map((v, idx) => clampChokeGroup(v.chokeGroup, DRUM_KIT_16[idx]?.defaultChoke ?? 0))
          .join(',');
        const latest = useDawStore.getState().tracks.find((t) => t.id === target.id);
        const existingDev = (latest?.devices ?? []).find((d) => d.kind === 'drums');
        const dev = existingDev ?? addTrackDevice(target.id, 'drums');
        updateTrackDevice(target.id, dev.id, { params: { chokeGroups: chokeStr } });
      }

      const updated = useDawStore.getState().tracks.find((t) => t.id === target.id);
      if (updated) {
        dawEngine.scheduleSequencer(updated);
        if (updated.mixer) {
          dawEngine.updateTrackMixer(target.id, updated.mixer as Parameters<typeof dawEngine.updateTrackMixer>[1]);
        }
      }
    },
    [addTrackDevice, updateTrackDevice],
  );

  const handleVoiceAudition = useCallback(
    (voiceIdx: number, vel?: number) => {
      const spec = DRUM_KIT_16[voiceIdx];
      if (!spec) return;
      const vState = voices[voiceIdx];
      if (vState?.muted) return;
      const voiceVol =
        typeof vState?.volume === 'number' && Number.isFinite(vState.volume)
          ? Math.max(0, Math.min(1.5, vState.volume))
          : 1;
      if (voiceVol <= 0.001) return;
      const targetId = sequencerTrack?.id ?? DRAFT_DRUMS_PREVIEW_ID;
      const effVel = Math.max(0.05, Math.min(1, (vel ?? spec.defaultVel) * voiceVol));
      dawEngine.triggerDrum(targetId, spec.triggerKey, effVel);
    },
    [sequencerTrack?.id, voices],
  );

  const handleToggleVoiceMute = useCallback(
    (voiceIdx: number) => {
      const target = ensureDrumTrack();
      const liveTarget = useDawStore.getState().tracks.find((t) => t.id === target.id) ?? target;
      const baseVoices = normalizeVoices16(
        liveTarget.drumPattern ?? liveTarget.sequencerVoices ?? voices,
        chokeMapParam,
      );
      const nextVoices = baseVoices.map((v, idx) =>
        idx === voiceIdx ? { ...v, muted: !v.muted } : v,
      );
      commitVoices(liveTarget, nextVoices);
    },
    [ensureDrumTrack, voices, chokeMapParam, commitVoices],
  );

  const handleSetVoiceVolume = useCallback(
    (voiceIdx: number, nextVol: number) => {
      const clamped = Math.max(0, Math.min(1.5, Number.isFinite(nextVol) ? nextVol : 1));
      const target = ensureDrumTrack();
      const liveTarget = useDawStore.getState().tracks.find((t) => t.id === target.id) ?? target;
      const baseVoices = normalizeVoices16(
        liveTarget.drumPattern ?? liveTarget.sequencerVoices ?? voices,
        chokeMapParam,
      );
      const nextVoices = baseVoices.map((v, idx) =>
        idx === voiceIdx ? { ...v, volume: clamped } : v,
      );
      commitVoices(liveTarget, nextVoices);
    },
    [ensureDrumTrack, voices, chokeMapParam, commitVoices],
  );

  const handleStepClick = useCallback(
    (voiceIdx: number, stepIdx: number) => {
      const voice = voices[voiceIdx];
      const spec = DRUM_KIT_16[voiceIdx];
      if (!voice || !spec) return;
      setPreviewVoiceIdx(voiceIdx);
      setStepCursor(stepIdx);
      const target = ensureDrumTrack();
      const baseVoices = normalizeVoices16(
        target.drumPattern ?? target.sequencerVoices ?? voices,
        chokeMapParam,
      );
      const willBeActive = !baseVoices[voiceIdx].steps[stepIdx];
      const nextVoices = baseVoices.map((v, idx) => {
        if (idx !== voiceIdx) return v;
        const nextSteps = [...v.steps];
        nextSteps[stepIdx] = willBeActive;
        return { ...v, steps: nextSteps };
      });
      commitVoices(target, nextVoices);
      if (willBeActive) {
        const vState = baseVoices[voiceIdx];
        const voiceVol =
          typeof vState?.volume === 'number' && Number.isFinite(vState.volume)
            ? Math.max(0, Math.min(1.5, vState.volume))
            : 1;
        if (!vState?.muted && voiceVol > 0.001) {
          const effVel = Math.max(
            0.05,
            Math.min(1, (vState.velocity[stepIdx] ?? spec.defaultVel) * voiceVol),
          );
          dawEngine.triggerDrum(target.id, spec.triggerKey, effVel);
        }
      }
    },
    [voices, ensureDrumTrack, chokeMapParam, commitVoices],
  );

  /**
   * 100% NON-DESTRUCTIVE poly-rate switching (`½× | 1× | 2×`):
   * updates ONLY the lane's rate multiplier while preserving every user step, velocity, and offset intact.
   */
  const handleSetLaneRate = useCallback(
    (voiceIdx: number, nextRate: DrumRateId) => {
      const target = ensureDrumTrack();
      const baseVoices = normalizeVoices16(
        target.drumPattern ?? target.sequencerVoices ?? voices,
        chokeMapParam,
      );
      const nextVoices = baseVoices.map((v, idx) =>
        idx === voiceIdx ? { ...v, rate: nextRate } : v,
      );
      commitVoices(target, nextVoices);
    },
    [ensureDrumTrack, voices, chokeMapParam, commitVoices],
  );

  const handleCycleLaneRate = useCallback(
    (voiceIdx: number) => {
      const curRate = normalizeRateId(voices[voiceIdx]?.rate);
      const curIdx = POLY_RATES.findIndex((r) => r.id === curRate);
      const nextSpec = POLY_RATES[(curIdx + 1) % POLY_RATES.length];
      handleSetLaneRate(voiceIdx, nextSpec.id);
    },
    [voices, handleSetLaneRate],
  );

  const handleSetChokeGroup = useCallback(
    (voiceIdx: number, group: number) => {
      const clamped = clampChokeGroup(group, 0);
      const target = ensureDrumTrack();
      dawEngine.setDrumChokeGroup(target.id, voiceIdx, clamped);
      const baseVoices = normalizeVoices16(
        target.drumPattern ?? target.sequencerVoices ?? voices,
        chokeMapParam,
      );
      const nextVoices = baseVoices.map((v, idx) =>
        idx === voiceIdx ? { ...v, chokeGroup: clamped } : v,
      );
      commitVoices(target, nextVoices, { syncChokeParam: true });
    },
    [ensureDrumTrack, voices, chokeMapParam, commitVoices],
  );

  const handleCycleChokeGroup = useCallback(
    (voiceIdx: number) => {
      const cur = clampChokeGroup(voices[voiceIdx]?.chokeGroup, DRUM_KIT_16[voiceIdx]?.defaultChoke ?? 0);
      handleSetChokeGroup(voiceIdx, (cur + 1) % 8);
    },
    [voices, handleSetChokeGroup],
  );

  const handleSetStepOffsetMs = useCallback(
    (voiceIdx: number, stepIdx: number, offsetMs: number) => {
      const clamped = clampOffsetMs(offsetMs);
      const target = ensureDrumTrack();
      const baseVoices = normalizeVoices16(
        target.drumPattern ?? target.sequencerVoices ?? voices,
        chokeMapParam,
      );
      const nextVoices = baseVoices.map((v, idx) => {
        if (idx !== voiceIdx) return v;
        const nextOffsets = Array.from({ length: v.steps.length }, (_, s) =>
          s === stepIdx ? clamped : clampOffsetMs(v.stepOffsetsMs?.[s]),
        );
        return { ...v, stepOffsetsMs: nextOffsets };
      });
      commitVoices(target, nextVoices);
    },
    [ensureDrumTrack, voices, chokeMapParam, commitVoices],
  );

  const handleSetStepVelocity = useCallback(
    (voiceIdx: number, stepIdx: number, velocity: number) => {
      const clamped = Math.max(0.1, Math.min(1, Number.isFinite(velocity) ? velocity : 0.85));
      const target = ensureDrumTrack();
      const baseVoices = normalizeVoices16(
        target.drumPattern ?? target.sequencerVoices ?? voices,
        chokeMapParam,
      );
      const nextVoices = baseVoices.map((v, idx) => {
        if (idx !== voiceIdx) return v;
        const nextVel = [...v.velocity];
        nextVel[stepIdx] = clamped;
        return { ...v, velocity: nextVel };
      });
      commitVoices(target, nextVoices);
    },
    [ensureDrumTrack, voices, chokeMapParam, commitVoices],
  );

  const handleSetStepProb = useCallback(
    (voiceIdx: number, stepIdx: number, prob: number) => {
      const clamped = clampProb(prob);
      const target = ensureDrumTrack();
      const baseVoices = normalizeVoices16(
        target.drumPattern ?? target.sequencerVoices ?? voices,
        chokeMapParam,
      );
      const nextVoices = baseVoices.map((v, idx) => {
        if (idx !== voiceIdx) return v;
        const nextProb = Array.from({ length: v.steps.length }, (_, s) =>
          s === stepIdx ? clamped : clampProb(v.probability?.[s]),
        );
        return { ...v, probability: nextProb };
      });
      commitVoices(target, nextVoices);
    },
    [ensureDrumTrack, voices, chokeMapParam, commitVoices],
  );

  const handleSetStepRatchet = useCallback(
    (voiceIdx: number, stepIdx: number, ratchetVal: number) => {
      const clamped = clampRatchet(ratchetVal);
      const target = ensureDrumTrack();
      const baseVoices = normalizeVoices16(
        target.drumPattern ?? target.sequencerVoices ?? voices,
        chokeMapParam,
      );
      const nextVoices = baseVoices.map((v, idx) => {
        if (idx !== voiceIdx) return v;
        const nextRatchet = Array.from({ length: v.steps.length }, (_, s) =>
          s === stepIdx ? clamped : clampRatchet(v.ratchet?.[s]),
        );
        return { ...v, ratchet: nextRatchet };
      });
      commitVoices(target, nextVoices);
      if (clamped > 1 && baseVoices[voiceIdx]?.steps[stepIdx]) {
        const spec = DRUM_KIT_16[voiceIdx];
        const stepMs = Math.max(25, Math.round((60_000 / Math.max(40, bpm) / 4) / clamped));
        for (let r = 0; r < clamped; r++) {
          setTimeout(() => {
            if (spec) handleVoiceAudition(voiceIdx, Math.max(0.25, selectedStepVelocity * (1 - r * 0.06)));
          }, r * stepMs);
        }
      }
    },
    [ensureDrumTrack, voices, chokeMapParam, commitVoices, bpm, handleVoiceAudition, selectedStepVelocity],
  );

  const handleSetStepPLock = useCallback(
    (voiceIdx: number, stepIdx: number, key: 'pitch' | 'decay' | 'pan', val: number) => {
      const target = ensureDrumTrack();
      const baseVoices = normalizeVoices16(
        target.drumPattern ?? target.sequencerVoices ?? voices,
        chokeMapParam,
      );
      const nextVoices = baseVoices.map((v, idx) => {
        if (idx !== voiceIdx) return v;
        const prevLocks = { ...(v.pLocks ?? {}) };
        const stepLock = { ...(prevLocks[stepIdx] ?? {}), [key]: val };
        prevLocks[stepIdx] = stepLock;
        return { ...v, pLocks: prevLocks };
      });
      commitVoices(target, nextVoices);
      const paramKey =
        key === 'pitch'
          ? `voicePitch${voiceIdx}`
          : key === 'decay'
            ? `voiceDecay${voiceIdx}`
            : `voicePan${voiceIdx}`;
      patchDrumDevice({ [paramKey]: val });
    },
    [ensureDrumTrack, voices, chokeMapParam, commitVoices, patchDrumDevice],
  );

  const handleClearStepPLock = useCallback(
    (voiceIdx: number, stepIdx: number) => {
      const target = ensureDrumTrack();
      const baseVoices = normalizeVoices16(
        target.drumPattern ?? target.sequencerVoices ?? voices,
        chokeMapParam,
      );
      const nextVoices = baseVoices.map((v, idx) => {
        if (idx !== voiceIdx) return v;
        const nextLocks = { ...(v.pLocks ?? {}) };
        delete nextLocks[stepIdx];
        return { ...v, pLocks: nextLocks };
      });
      commitVoices(target, nextVoices);
    },
    [ensureDrumTrack, voices, chokeMapParam, commitVoices],
  );

  const handleSetLaneStepLength = useCallback(
    (voiceIdx: number, nextLen: number) => {
      const clamped = clampStepLength(nextLen, DRUM_STEPS);
      const target = ensureDrumTrack();
      const baseVoices = normalizeVoices16(
        target.drumPattern ?? target.sequencerVoices ?? voices,
        chokeMapParam,
      );
      const nextMax = Math.max(
        DRUM_STEPS,
        clamped,
        ...baseVoices.map((v, i) => (i === voiceIdx ? clamped : clampStepLength(v.stepLength ?? v.steps.length))),
      );
      const nextVoices = baseVoices.map((v, idx) => {
        const spec = DRUM_KIT_16[idx];
        const laneLen = idx === voiceIdx ? clamped : clampStepLength(v.stepLength ?? v.steps.length);
        const steps = Array.from({ length: nextMax }, (_, s) =>
          s < laneLen ? Boolean(v.steps[s]) : false,
        );
        const velocity = Array.from({ length: nextMax }, (_, s) => v.velocity[s] ?? spec.defaultVel);
        const stepOffsetsMs = Array.from({ length: nextMax }, (_, s) => clampOffsetMs(v.stepOffsetsMs?.[s]));
        const probability = Array.from({ length: nextMax }, (_, s) => clampProb(v.probability?.[s]));
        const ratchet = Array.from({ length: nextMax }, (_, s) => clampRatchet(v.ratchet?.[s]));
        return {
          ...v,
          steps,
          velocity,
          stepOffsetsMs,
          probability,
          ratchet,
          stepLength: laneLen,
        };
      });
      commitVoices(target, nextVoices);
      if (stepCursor >= clamped) {
        setStepCursor(Math.max(0, clamped - 1));
      }
    },
    [ensureDrumTrack, voices, chokeMapParam, commitVoices, stepCursor],
  );

  const handleApplyPatternLogic = useCallback(
    (voiceIdx: number, logic: DrumPatternLogic, partnerIdx: number) => {
      const target = ensureDrumTrack();
      const baseVoices = normalizeVoices16(
        target.drumPattern ?? target.sequencerVoices ?? voices,
        chokeMapParam,
      );
      const partner = baseVoices[Math.max(0, Math.min(DRUM_KIT_16.length - 1, partnerIdx))];
      const nextVoices = baseVoices.map((v, idx) => {
        if (idx !== voiceIdx) return v;
        if (logic === 'none' || !partner) {
          return { ...v, patternLogic: 'none' as DrumPatternLogic };
        }
        const laneLen = clampStepLength(v.stepLength ?? v.steps.length);
        const pLen = clampStepLength(partner.stepLength ?? partner.steps.length);
        const nextSteps = v.steps.map((a, s) => {
          if (s >= laneLen) return false;
          const b = Boolean(partner.steps[s % pLen]);
          if (logic === 'or') return a || b;
          if (logic === 'and') return a && b;
          return a !== b;
        });
        return {
          ...v,
          steps: nextSteps,
          patternLogic: logic,
        };
      });
      pushHistory();
      commitVoices(target, nextVoices);
      if (logic !== 'none') {
        const pSpec = DRUM_KIT_16[partnerIdx];
        toast.success(
          `Applied ${logic.toUpperCase()} (${DRUM_KIT_16[voiceIdx]?.label ?? 'Lane'} ${logic.toUpperCase()} ${pSpec?.label ?? 'Partner'})`,
        );
      }
    },
    [ensureDrumTrack, voices, chokeMapParam, pushHistory, commitVoices],
  );

  const handleApplyGrooveBendPreset = useCallback(
    (preset: 'push' | 'drag' | 'sbend' | 'flat') => {
      const target = ensureDrumTrack();
      const baseVoices = normalizeVoices16(
        target.drumPattern ?? target.sequencerVoices ?? voices,
        chokeMapParam,
      );
      const offsets = buildGrooveBendOffsets(preset, totalSteps);
      const nextVoices = baseVoices.map((v, idx) => {
        if (bendScope === 'lane' && idx !== safeVoiceIdx) return v;
        return {
          ...v,
          stepOffsetsMs: v.steps.map((_, s) => offsets[s] ?? 0),
        };
      });
      pushHistory();
      commitVoices(target, nextVoices);
    },
    [ensureDrumTrack, voices, chokeMapParam, totalSteps, bendScope, safeVoiceIdx, pushHistory, commitVoices],
  );

  const applyBeatMapPoint = useCallback(
    (x: number, y: number, commitPattern: boolean) => {
      const cx = Math.max(0, Math.min(1, x));
      const cy = Math.max(0, Math.min(1, y));
      mapPosRef.current = { x: cx, y: cy };
      setMapCoord({ x: cx, y: cy });
      const { stepsByVoice, timbre } = buildBeatMapPattern(cx, cy, totalSteps);
      if (mapTarget === 'both' || mapTarget === 'timbre') {
        patchDrumDevice(timbre);
      }
      if (commitPattern && (mapTarget === 'both' || mapTarget === 'pattern')) {
        const target = ensureDrumTrack();
        const baseVoices = normalizeVoices16(
          target.drumPattern ?? target.sequencerVoices ?? voices,
          chokeMapParam,
        );
        const nextVoices = baseVoices.map((v, idx) => ({
          ...v,
          steps: stepsByVoice[idx] ?? v.steps,
        }));
        commitVoices(target, nextVoices);
      }
    },
    [totalSteps, mapTarget, patchDrumDevice, ensureDrumTrack, voices, chokeMapParam, commitVoices],
  );

  const runDrumResynthFromBuffer = useCallback(
    async (buf: AudioBuffer, sourceLabel: string) => {
      if (!buf || buf.length < 64) {
        toast.info('Audio clip is too short to resynthesize');
        return;
      }
      setResynthing(true);
      try {
        const sr = Math.max(8000, Math.round(buf.sampleRate || 48000));
        const len = Math.min(buf.length, Math.round(sr * 2));
        const ch0 = buf.getChannelData(0);
        const ch1 = buf.numberOfChannels > 1 ? buf.getChannelData(1) : null;
        const mono = new Float32Array(len);
        for (let i = 0; i < len; i++) {
          mono[i] = ch1 ? 0.5 * (ch0[i] + ch1[i]) : ch0[i];
        }
        const model = await analyzeDrumResynthBuffer(mono, sr);
        const validPitch = Array.from(model.pitchHz).filter((hz) => hz > 25 && hz < 4200);
        const f0 =
          model.partials[0]?.freqHz ??
          (validPitch.length > 0 ? validPitch[Math.floor(validPitch.length / 2)] : VOICE_BASE_HZ[safeVoiceIdx]);
        const baseHz = VOICE_BASE_HZ[safeVoiceIdx] || 55;
        const pitchSemi = Math.max(-12, Math.min(12, Math.round(12 * Math.log2(Math.max(20, f0) / baseHz))));
        const topPartials = model.partials.slice(0, 6);
        const ampSum = topPartials.reduce((acc, p) => acc + p.amp, 0);
        const weightedDecay =
          ampSum > 1e-6
            ? topPartials.reduce((acc, p) => acc + p.decaySec * p.amp, 0) / ampSum
            : 0.25;
        const decayScale = Math.max(0.1, Math.min(2.0, Number((weightedDecay / 0.24).toFixed(2))));
        const centroidHz =
          ampSum > 1e-6
            ? topPartials.reduce((acc, p) => acc + p.freqHz * p.amp, 0) / ampSum
            : 1200;
        const noisePeak = Array.from(model.noiseEnv).reduce((m, v) => Math.max(m, v), 0);
        const toneVal = Math.max(
          0,
          Math.min(1, Number((Math.log2(Math.max(80, centroidHz) / 80) / 8 + noisePeak * 0.25).toFixed(2))),
        );
        const pitchDrop =
          validPitch.length >= 2 && validPitch[validPitch.length - 1] > 0
            ? validPitch[0] / validPitch[validPitch.length - 1]
            : 1.2;
        const punchVal = Math.max(
          0.25,
          Math.min(1, Number((0.4 + Math.min(0.6, Math.max(0, pitchDrop - 1) * 0.45 + noisePeak * 0.2)).toFixed(2))),
        );
        const subEnergy = model.partials
          .filter((p) => p.freqHz < 120)
          .reduce((acc, p) => acc + p.amp, 0);
        const subVal = Math.max(0, Math.min(1, Number((ampSum > 1e-6 ? subEnergy / ampSum : 0.2).toFixed(2))));
        const ratio =
          model.partials.length >= 2 && f0 > 0 ? model.partials[1].freqHz / f0 : 1.5;
        const targetKit: DrumKitId = Math.abs(ratio - Math.round(ratio)) > 0.14 ? 'modal' : 'fm';

        patchDrumDevice({
          kit: targetKit,
          punch: punchVal,
          tone: toneVal,
          subBody: subVal,
          [`voicePitch${safeVoiceIdx}`]: pitchSemi,
          [`voiceDecay${safeVoiceIdx}`]: decayScale,
        });
        handleVoiceAudition(safeVoiceIdx);
        toast.success(
          `Resynthesized ${sourceLabel}: ${Math.round(f0)} Hz · ${model.partials.length} partials → ${targetKit.toUpperCase()}`,
        );
      } catch (err) {
        console.warn('[Drums] Resynth failed:', err);
        toast.error('Could not analyze drum audio hit');
      } finally {
        setResynthing(false);
      }
    },
    [safeVoiceIdx, patchDrumDevice, handleVoiceAudition],
  );

  const handleResynthAction = useCallback(async () => {
    if (resynthing) return;
    const st = useDawStore.getState();
    const sel = st.selection;
    if (sel && sel.end > sel.start + 0.02) {
      const srcTrack =
        st.tracks.find((t) => t.id === st.selectedTrackId && t.clips.length > 0) ??
        st.tracks.find((t) => t.clips.length > 0);
      const clip = srcTrack?.clips.find(
        (c) => c.startTime < sel.end && c.startTime + c.duration > sel.start,
      ) ?? srcTrack?.clips[0];
      if (srcTrack && clip) {
        const buf =
          clip.buffer ??
          dawEngine.getClipAudioBuffer(srcTrack.id, clip.id) ??
          (clip.url ? await getDecodedAudioBuffer(clip.url, 'high').catch(() => undefined) : undefined);
        if (buf) {
          const sr = buf.sampleRate || 48000;
          const relStart = Math.max(0, Math.round((sel.start - clip.startTime + (clip.offset || 0)) * sr));
          const relEnd = Math.min(buf.length, Math.max(relStart + 128, Math.round((sel.end - clip.startTime + (clip.offset || 0)) * sr)));
          const sliceLen = Math.max(64, relEnd - relStart);
          const monoSlice = new Float32Array(sliceLen);
          const ch0 = buf.getChannelData(0);
          for (let i = 0; i < sliceLen && relStart + i < buf.length; i++) {
            monoSlice[i] = ch0[relStart + i];
          }
          const sliceBuf = {
            sampleRate: sr,
            length: sliceLen,
            duration: sliceLen / sr,
            numberOfChannels: 1,
            getChannelData: () => monoSlice,
          } as unknown as AudioBuffer;
          await runDrumResynthFromBuffer(sliceBuf, srcTrack.name || 'selection');
          return;
        }
      }
    }
    resynthInputRef.current?.click();
  }, [resynthing, runDrumResynthFromBuffer]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onPaletteResynth = () => {
      setIsModalOpen(true);
      setTimeout(() => {
        void handleResynthAction();
      }, 60);
    };
    window.addEventListener('daw:drum-resynth', onPaletteResynth);
    return () => window.removeEventListener('daw:drum-resynth', onPaletteResynth);
  }, [handleResynthAction, setIsModalOpen]);

  // Paint inline SWING | BEND groove curve canvas (100% token palette)
  useEffect(() => {
    if (grooveMode !== 'bend' || (!isModalOpen && !inline)) return;
    const canvas = bendCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const dpr = typeof window !== 'undefined' ? Math.max(1, Math.min(2, window.devicePixelRatio || 1)) : 1;
    const w = Math.max(160, Math.round(canvas.clientWidth || 320));
    const h = Math.max(36, Math.round(canvas.clientHeight || 44));
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const pal = readPluginPalette();
    const offsets = activePreviewVoice?.stepOffsetsMs ?? [];
    const steps = visibleStepCount;
    const stepW = w / Math.max(1, steps);
    const midY = h * 0.5;

    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = pal.surface0;
    ctx.fillRect(0, 0, w, h);

    // Zero center line & beat dividers
    ctx.strokeStyle = pal.border;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, midY + 0.5);
    ctx.lineTo(w, midY + 0.5);
    for (let i = 0; i <= steps; i += 4) {
      const gx = Math.round(i * stepW) + 0.5;
      ctx.moveTo(gx, 0);
      ctx.lineTo(gx, h);
    }
    ctx.stroke();

    // Curve line & step offset handles
    ctx.strokeStyle = pal.accent;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    for (let i = 0; i < steps; i++) {
      const sIdx = pageStart + i;
      const ms = clampOffsetMs(offsets[sIdx]);
      const cx = (i + 0.5) * stepW;
      const cy = midY - (ms / MAX_OFFSET_MS) * (midY - 6);
      if (i === 0) ctx.moveTo(cx, cy);
      else ctx.lineTo(cx, cy);
    }
    ctx.stroke();

    for (let i = 0; i < steps; i++) {
      const sIdx = pageStart + i;
      const ms = clampOffsetMs(offsets[sIdx]);
      const cx = (i + 0.5) * stepW;
      const cy = midY - (ms / MAX_OFFSET_MS) * (midY - 6);
      const isSelected = sIdx === safeStepIdx;
      ctx.fillStyle = ms !== 0 ? pal.amber : pal.borderHi;
      ctx.fillRect(cx - 1, Math.min(midY, cy), 2, Math.max(1, Math.abs(cy - midY)));
      ctx.beginPath();
      ctx.arc(cx, cy, isSelected ? 4 : 3, 0, Math.PI * 2);
      ctx.fillStyle = isSelected ? pal.primary : ms !== 0 ? pal.accent : pal.inkDim;
      ctx.fill();
    }
    ctx.restore();
  }, [grooveMode, isModalOpen, inline, activePreviewVoice, visibleStepCount, pageStart, safeStepIdx]);

  // Paint & animate 17x17 2D MAP canvas (Orbit / Path / Drift / Jitter)
  const paintBeatMapCanvas = useCallback(
    (pos: { x: number; y: number }) => {
      const canvas = mapCanvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      const dpr = typeof window !== 'undefined' ? Math.max(1, Math.min(2, window.devicePixelRatio || 1)) : 1;
      const size = Math.max(120, Math.round(canvas.clientWidth || 168));
      if (canvas.width !== Math.round(size * dpr) || canvas.height !== Math.round(size * dpr)) {
        canvas.width = Math.round(size * dpr);
        canvas.height = Math.round(size * dpr);
      }
      const pal = readPluginPalette();
      const pad = 10;
      const inner = size - pad * 2;

      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = pal.surface0;
      ctx.fillRect(0, 0, size, size);

      // 17x17 beat-map lattice dots
      for (let gx = 0; gx < BEAT_MAP_GRID; gx++) {
        for (let gy = 0; gy < BEAT_MAP_GRID; gy++) {
          const px = pad + (gx / (BEAT_MAP_GRID - 1)) * inner;
          const py = pad + (gy / (BEAT_MAP_GRID - 1)) * inner;
          const isMajor = gx % 4 === 0 && gy % 4 === 0;
          ctx.fillStyle = isMajor ? colorAlpha(pal.accent, 0.45) : colorAlpha(pal.borderHi, 0.7);
          ctx.fillRect(px - (isMajor ? 1.2 : 0.7), py - (isMajor ? 1.2 : 0.7), isMajor ? 2.4 : 1.4, isMajor ? 2.4 : 1.4);
        }
      }

      // Corner labels
      ctx.font = 'bold 9px "Courier New", monospace';
      ctx.fillStyle = pal.inkDim;
      ctx.textAlign = 'left';
      ctx.fillText('HOUSE', 4, 10);
      ctx.textAlign = 'right';
      ctx.fillText('TRAP', size - 4, 10);
      ctx.textAlign = 'left';
      ctx.fillText('BREAKS', 4, size - 4);
      ctx.textAlign = 'right';
      ctx.fillText('AFRO', size - 4, size - 4);

      // Path overlay when in Path mode
      if (mapMotion === 'path' && mapPath.length > 1) {
        ctx.strokeStyle = colorAlpha(pal.amber, 0.7);
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        mapPath.forEach((pt, i) => {
          const px = pad + pt.x * inner;
          const py = pad + pt.y * inner;
          if (i === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        });
        ctx.closePath();
        ctx.stroke();
      }

      // Current 2D cursor
      const cx = pad + pos.x * inner;
      const cy = pad + pos.y * inner;
      ctx.beginPath();
      ctx.arc(cx, cy, 10, 0, Math.PI * 2);
      ctx.fillStyle = colorAlpha(pal.primary, 0.18);
      ctx.fill();
      ctx.beginPath();
      ctx.arc(cx, cy, 4.5, 0, Math.PI * 2);
      ctx.fillStyle = pal.primary;
      ctx.fill();
      ctx.strokeStyle = pal.ink;
      ctx.lineWidth = 1.2;
      ctx.stroke();
      ctx.restore();
    },
    [mapMotion, mapPath],
  );

  useEffect(() => {
    if (subMode !== 'map' || (!isModalOpen && !inline)) return;
    paintBeatMapCanvas(mapCoord);
  }, [subMode, isModalOpen, inline, mapCoord, paintBeatMapCanvas]);

  useEffect(() => {
    if (subMode !== 'map' || !mapRunning || (!isModalOpen && !inline)) return;
    let raf = 0;
    let prevTs = performance.now();
    const tick = (now: number) => {
      const dt = Math.min(0.08, Math.max(0.001, (now - prevTs) / 1000));
      prevTs = now;
      const rateHz = (bpm / 60) * 0.25;
      mapPhaseRef.current = (mapPhaseRef.current + dt * rateHz) % 1;
      const ph = mapPhaseRef.current;

      let nx = mapPosRef.current.x;
      let ny = mapPosRef.current.y;
      if (mapMotion === 'orbit') {
        nx = 0.5 + 0.36 * Math.cos(ph * Math.PI * 2);
        ny = 0.5 + 0.36 * Math.sin(ph * Math.PI * 2);
      } else if (mapMotion === 'path' && mapPath.length >= 2) {
        const segFloat = ph * mapPath.length;
        const idx0 = Math.floor(segFloat) % mapPath.length;
        const idx1 = (idx0 + 1) % mapPath.length;
        const frac = segFloat - Math.floor(segFloat);
        nx = mapPath[idx0].x + (mapPath[idx1].x - mapPath[idx0].x) * frac;
        ny = mapPath[idx0].y + (mapPath[idx1].y - mapPath[idx0].y) * frac;
      } else if (mapMotion === 'drift') {
        nx = 0.5 + 0.42 * Math.sin(ph * Math.PI * 2);
        ny = 0.5 + 0.42 * Math.sin(ph * Math.PI * 6 + 0.7);
      } else {
        const s = Math.sin(now * 0.017) * 0.08;
        const c = Math.cos(now * 0.023) * 0.08;
        nx = Math.max(0.04, Math.min(0.96, mapCoord.x + s));
        ny = Math.max(0.04, Math.min(0.96, mapCoord.y + c));
      }

      mapPosRef.current = { x: nx, y: ny };
      paintBeatMapCanvas(mapPosRef.current);

      if (now - mapLastPatchRef.current >= 140) {
        mapLastPatchRef.current = now;
        const { timbre } = buildBeatMapPattern(nx, ny, totalSteps);
        if (mapTarget === 'both' || mapTarget === 'timbre') {
          patchDrumDevice(timbre);
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [
    subMode,
    mapRunning,
    isModalOpen,
    inline,
    bpm,
    mapMotion,
    mapPath,
    mapCoord.x,
    mapCoord.y,
    mapTarget,
    totalSteps,
    patchDrumDevice,
    paintBeatMapCanvas,
  ]);

  const handleApplyGroove = (grooveId: string) => {
    const preset = GROOVE_PRESETS.find((g) => g.id === grooveId);
    if (!preset) return;
    pushHistory();
    const target = ensureDrumTrack();
    const baseVoices = normalizeVoices16(
      target.drumPattern ?? target.sequencerVoices ?? voices,
      chokeMapParam,
    );
    const nextVoices = baseVoices.map((v, idx) => {
      const hitIndices = new Set(preset.pattern[idx] ?? []);
      return {
        ...v,
        steps: v.steps.map((_, stepIdx) => hitIndices.has(stepIdx)),
      };
    });
    commitVoices(target, nextVoices);
    toast.success(`Loaded ${preset.label} groove`);
  };

  const handleApplyEuclidean = (voiceIdx: number, hits: number, rot: number) => {
    const target = ensureDrumTrack();
    const pattern = computeEuclidean(hits, totalSteps, rot);
    const baseVoices = normalizeVoices16(
      target.drumPattern ?? target.sequencerVoices ?? voices,
      chokeMapParam,
    );
    const nextVoices = baseVoices.map((v, idx) =>
      idx === voiceIdx ? { ...v, steps: pattern } : v,
    );
    commitVoices(target, nextVoices);
  };

  const handleRandomizeBank = () => {
    pushHistory();
    const target = ensureDrumTrack();
    const baseVoices = normalizeVoices16(
      target.drumPattern ?? target.sequencerVoices ?? voices,
      chokeMapParam,
    );
    const nextVoices = baseVoices.map((v, idx) => {
      if (idx < bankStart || idx >= bankEnd) return v;
      return {
        ...v,
        steps: v.steps.map(() => Math.random() < 0.25),
      };
    });
    commitVoices(target, nextVoices);
  };

  const handleClearAll = () => {
    if (!sequencerTrack) return;
    pushHistory();
    const baseVoices = normalizeVoices16(
      sequencerTrack.drumPattern ?? sequencerTrack.sequencerVoices ?? voices,
      chokeMapParam,
    );
    const nextVoices = baseVoices.map((v) => ({
      ...v,
      steps: new Array<boolean>(v.steps.length).fill(false),
      stepOffsetsMs: new Array<number>(v.steps.length).fill(0),
    }));
    commitVoices(sequencerTrack, nextVoices);
  };

  const handleTriggerPad = (pad: DrumVoiceSpec, e: React.PointerEvent<HTMLButtonElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const relY = Math.max(0, Math.min(1, (e.clientY - rect.top) / Math.max(1, rect.height)));
    const vel = Number((1 - relY * 0.72).toFixed(2));
    setActivePadState({ voiceId: pad.voiceId, vel });
    setPreviewVoiceIdx(pad.voiceId);
    setVoiceBank(pad.voiceId < VOICES_PER_BANK ? 0 : 1);

    const vState = voices[pad.voiceId];
    const voiceVol =
      typeof vState?.volume === 'number' && Number.isFinite(vState.volume)
        ? Math.max(0, Math.min(1.5, vState.volume))
        : 1;
    const targetId = sequencerTrack?.id ?? DRAFT_DRUMS_PREVIEW_ID;
    if (!vState?.muted && voiceVol > 0.001) {
      const scaledVel = Math.max(0.05, Math.min(1, vel * voiceVol));
      void dawEngine.triggerDrum(targetId, pad.triggerKey, scaledVel).catch((err) => {
        console.warn('[Drums] Pad trigger failed:', err);
      });
    }

    if (isKeyRecEnabled) {
      const target = ensureDrumTrack();
      const targetStep = isPlaying ? activeStep : stepCursor;
      const baseVoices = normalizeVoices16(
        target.drumPattern ?? target.sequencerVoices ?? voices,
        chokeMapParam,
      );
      const nextVoices = baseVoices.map((v, idx) => {
        if (idx !== pad.voiceId) return v;
        const nextSteps = [...v.steps];
        const nextVel = [...v.velocity];
        nextSteps[targetStep] = true;
        nextVel[targetStep] = vel;
        return { ...v, steps: nextSteps, velocity: nextVel };
      });
      commitVoices(target, nextVoices);
      if (!isPlaying) {
        setStepCursor((prev) => (prev + 1) % totalSteps);
      }
    }

    if (padTimerRef.current !== null) clearTimeout(padTimerRef.current);
    padTimerRef.current = setTimeout(() => {
      setActivePadState((cur) => (cur?.voiceId === pad.voiceId ? null : cur));
    }, 170);
  };

  const handleDrumTypingTrigger = useCallback(
    (voiceIdx: number, shouldRecord: boolean) => {
      if (voiceIdx < 0 || voiceIdx >= voices.length) return;
      const spec = DRUM_KIT_16[voiceIdx];
      if (!spec) return;
      const vel = spec.defaultVel;
      setPreviewVoiceIdx(voiceIdx);
      if (subMode !== 'pads') {
        setVoiceBank(voiceIdx < VOICES_PER_BANK ? 0 : 1);
      }
      setActivePadState({ voiceId: voiceIdx, vel });
      if (padTimerRef.current !== null) clearTimeout(padTimerRef.current);
      padTimerRef.current = setTimeout(() => {
        setActivePadState((cur) => (cur?.voiceId === voiceIdx ? null : cur));
      }, 170);
      handleVoiceAudition(voiceIdx, vel);
      if (shouldRecord) {
        const target = ensureDrumTrack();
        const targetStep = isPlaying ? activeStep : stepCursor;
        const baseVoices = normalizeVoices16(
          target.drumPattern ?? target.sequencerVoices ?? voices,
          chokeMapParam,
        );
        const nextVoices = baseVoices.map((v, idx) => {
          if (idx !== voiceIdx) return v;
          const nextSteps = [...v.steps];
          const nextVel = [...v.velocity];
          nextSteps[targetStep] = true;
          nextVel[targetStep] = vel;
          return { ...v, steps: nextSteps, velocity: nextVel };
        });
        commitVoices(target, nextVoices);
        if (!isPlaying) {
          setStepCursor((prev) => (prev + 1) % totalSteps);
        }
      }
    },
    [
      subMode,
      voices,
      handleVoiceAudition,
      ensureDrumTrack,
      isPlaying,
      activeStep,
      stepCursor,
      chokeMapParam,
      commitVoices,
      totalSteps,
    ],
  );

  const { heldVoices } = useDrumMusicalTyping({
    enabled: isModalOpen || inline,
    stepCursor,
    setStepCursor,
    maxSteps: totalSteps,
    recordEnabled: isKeyRecEnabled,
    onTriggerVoice: handleDrumTypingTrigger,
  });

  // Hardware MIDI pad triggering (GM drum notes matching Rust Drums::midi_to_voice)
  useEffect(() => {
    if (!isModalOpen && !inline) return;
    return midiHost.onEvent(
      (pkt) => {
        if (pkt.kind !== 'note_on' || pkt.note === undefined) return;
        const voiceIdx = midiNoteToDrumVoice(pkt.note);
        const matched = DRUM_KIT_16[voiceIdx];
        if (!matched) return;
        const vel = Math.max(0.1, Math.min(1, typeof pkt.velocity === 'number' ? pkt.velocity : matched.defaultVel));
        setActivePadState({ voiceId: matched.voiceId, vel });
        setPreviewVoiceIdx(matched.voiceId);
        if (subMode !== 'pads') {
          setVoiceBank(matched.voiceId < VOICES_PER_BANK ? 0 : 1);
        }
        const vState = voices[matched.voiceId];
        const voiceVol =
          typeof vState?.volume === 'number' && Number.isFinite(vState.volume)
            ? Math.max(0, Math.min(1.5, vState.volume))
            : 1;
        const targetId = sequencerTrack?.id ?? DRAFT_DRUMS_PREVIEW_ID;
        if (!vState?.muted && voiceVol > 0.001) {
          const scaledVel = Math.max(0.05, Math.min(1, vel * voiceVol));
          void dawEngine.triggerDrum(targetId, matched.triggerKey, scaledVel).catch((err) => {
            console.warn('[Drums] MIDI pad trigger failed:', err);
          });
        }
        if (isKeyRecEnabled) {
          const target = ensureDrumTrack();
          const targetStep = isPlaying ? activeStep : stepCursor;
          const baseVoices = normalizeVoices16(
            target.drumPattern ?? target.sequencerVoices ?? voices,
            chokeMapParam,
          );
          const nextVoices = baseVoices.map((v, idx) => {
            if (idx !== matched.voiceId) return v;
            const nextSteps = [...v.steps];
            const nextVel = [...v.velocity];
            nextSteps[targetStep] = true;
            nextVel[targetStep] = vel;
            return { ...v, steps: nextSteps, velocity: nextVel };
          });
          commitVoices(target, nextVoices);
          if (!isPlaying) setStepCursor((prev) => (prev + 1) % totalSteps);
        }
        if (padTimerRef.current !== null) clearTimeout(padTimerRef.current);
        padTimerRef.current = setTimeout(() => {
          setActivePadState((cur) => (cur?.voiceId === matched.voiceId ? null : cur));
        }, 170);
      },
      { handlesDrums: true },
    );
  }, [
    isModalOpen,
    inline,
    subMode,
    sequencerTrack?.id,
    isKeyRecEnabled,
    ensureDrumTrack,
    isPlaying,
    activeStep,
    stepCursor,
    voices,
    chokeMapParam,
    commitVoices,
    totalSteps,
  ]);

  const handleAddNewDrumsTrack = () => {
    const created = addInstrumentTrack('drums');
    const upgraded = createEmptyVoices16(DRUM_STEPS);
    commitVoices(created, upgraded, { syncChokeParam: true });
    setSelectedTrackId(created.id);
    setIsModalOpen(true);
    toast.success(`Created ${created.name} track`);
  };

  const hasActiveSteps = voices.some((v) => v.steps.some(Boolean));

  const prevBpmRef = useRef(bpm);
  useEffect(() => {
    if (prevBpmRef.current === bpm) return;
    prevBpmRef.current = bpm;
    if (sequencerTrack && hasActiveSteps) {
      dawEngine.scheduleSequencer(sequencerTrack);
    }
  }, [bpm, sequencerTrack, hasActiveSteps]);

  const renderGrooveStrip = () => (
    <div className="wb-drums-grooves">
      <div className="wb-pill-strip">
        {DRUM_KITS.map((k) => (
          <Tooltip key={k.id} title={`${k.label} Kit`} description="Switch drum synthesis voice character">
            <button
              type="button"
              className={`wb-preset-pill ${kit === k.id ? 'active' : ''}`}
              aria-pressed={kit === k.id}
              onClick={() => patchDrumDevice({ kit: k.id })}
            >
              {k.label}
            </button>
          </Tooltip>
        ))}
        {GROOVE_PRESETS.map((g) => (
          <Tooltip key={g.id} title={`Load ${g.label} Groove`} description="Fill the 16-voice grid with this rhythm preset">
            <button
              type="button"
              className="wb-preset-pill"
              onClick={() => handleApplyGroove(g.id)}
            >
              {g.label}
            </button>
          </Tooltip>
        ))}
      </div>

      {/* Punch / Tone / Swing Real-Time Drum Controls */}
      <div className="wb-drums-macros">
        <Tooltip title="Drum Punch" description="Boost transient snap and attack weight">
          <label className="wb-drum-macro">
            <span>PUNCH {Math.round(punch * 100)}%</span>
            <input
              type="range"
              aria-label="Drum Punch"
              min={0}
              max={1}
              step={0.02}
              value={punch}
              onChange={(e) => patchDrumDevice({ punch: parseFloat(e.target.value) })}
            />
          </label>
        </Tooltip>
        <Tooltip title="Drum Tone" description="Shape kit brightness from warm to crisp">
          <label className="wb-drum-macro">
            <span>TONE {Math.round(tone * 100)}%</span>
            <input
              type="range"
              aria-label="Drum Tone"
              min={0}
              max={1}
              step={0.02}
              value={tone}
              onChange={(e) => patchDrumDevice({ tone: parseFloat(e.target.value) })}
            />
          </label>
        </Tooltip>
        <Tooltip title="Groove Swing" description="Delay off-beat 16th steps (0–75%) for pocket and shuffle">
          <label className="wb-drum-macro">
            <span>SWING {Math.round(swing * 100)}%</span>
            <input
              type="range"
              aria-label="Drum Swing"
              min={0}
              max={0.75}
              step={0.01}
              value={swing}
              onChange={(e) => patchDrumDevice({ swing: parseFloat(e.target.value) })}
            />
          </label>
        </Tooltip>
      </div>

      {/* Live Variation, Load Glitch, Sub Body, Hat Groove + SWING|BEND Groove Toggle */}
      <div className="wb-zone-bar">
        <div className="wb-zone-loop-group" role="group" aria-label="Groove mode">
          <button
            type="button"
            className={`wb-preset-pill ${grooveMode === 'swing' ? 'active' : ''}`}
            aria-pressed={grooveMode === 'swing'}
            onClick={() => setGrooveMode('swing')}
          >
            SWING
          </button>
          <button
            type="button"
            className={`wb-preset-pill ${grooveMode === 'bend' ? 'active' : ''}`}
            aria-pressed={grooveMode === 'bend'}
            onClick={() => setGrooveMode('bend')}
          >
            BEND
          </button>
        </div>

        <Tooltip title="Live Variation" description="Subtle per-hit organic pitch, velocity, and timbre drift">
          <label className="wb-zone-ctrl wb-drum-macro">
            <span>LIVE {Math.round(liveVar * 100)}%</span>
            <input
              type="range"
              aria-label="Drum Live Variation"
              min={0}
              max={1}
              step={0.02}
              value={liveVar}
              onChange={(e) => patchDrumDevice({ liveVar: parseFloat(e.target.value) })}
            />
          </label>
        </Tooltip>

        <Tooltip title="Load Glitch" description="4-beat beat-repeat and bit-drop stutter buffer">
          <label className="wb-zone-ctrl wb-drum-macro">
            <span>LOAD {Math.round(loadGlitch * 100)}%</span>
            <input
              type="range"
              aria-label="Drum Load Glitch"
              min={0}
              max={1}
              step={0.02}
              value={loadGlitch}
              onChange={(e) => patchDrumDevice({ loadGlitch: parseFloat(e.target.value) })}
            />
          </label>
        </Tooltip>

        <Tooltip title="Sub Body" description="Phase-locked low-end reinforcement on Kick, Toms, and Sub">
          <label className="wb-zone-ctrl wb-drum-macro">
            <span>SUB {Math.round(subBody * 100)}%</span>
            <input
              type="range"
              aria-label="Drum Sub Body"
              min={0}
              max={1}
              step={0.02}
              value={subBody}
              onChange={(e) => patchDrumDevice({ subBody: parseFloat(e.target.value) })}
            />
          </label>
        </Tooltip>

        <Tooltip title="Rotating Hat Groove" description="Cyclic metallic phase and filter motion on hats and cymbals">
          <label className="wb-zone-ctrl wb-drum-macro">
            <span>HAT {Math.round(rotHat * 100)}%</span>
            <input
              type="range"
              aria-label="Drum Rotating Hat"
              min={0}
              max={1}
              step={0.02}
              value={rotHat}
              onChange={(e) => patchDrumDevice({ rotHat: parseFloat(e.target.value) })}
            />
          </label>
        </Tooltip>
      </div>

      {/* Inline Micro-Timing Groove Bend Canvas */}
      {grooveMode === 'bend' && (
        <div className="wb-zone-bar">
          <div className="wb-pill-strip">
            <span className="wb-zone-pill">BEND · ±{MAX_OFFSET_MS}ms</span>
            <button
              type="button"
              className={`wb-preset-pill ${bendScope === 'lane' ? 'active' : ''}`}
              onClick={() => setBendScope('lane')}
            >
              LANE
            </button>
            <button
              type="button"
              className={`wb-preset-pill ${bendScope === 'all' ? 'active' : ''}`}
              onClick={() => setBendScope('all')}
            >
              ALL
            </button>
            {(['push', 'drag', 'sbend', 'flat'] as const).map((p) => (
              <button
                key={p}
                type="button"
                className="wb-preset-pill"
                onClick={() => handleApplyGrooveBendPreset(p)}
              >
                {p === 'sbend' ? 'S-BEND' : p.toUpperCase()}
              </button>
            ))}
          </div>
          <canvas
            ref={bendCanvasRef}
            className="wb-lane-canvas"
            style={{ height: '42px', borderRadius: '3px', border: '1px solid var(--border-studio)' }}
            aria-label="Micro-timing groove bend canvas"
            onPointerDown={(e) => {
              e.currentTarget.setPointerCapture(e.pointerId);
              const rect = e.currentTarget.getBoundingClientRect();
              const stepOffset = Math.max(
                0,
                Math.min(visibleStepCount - 1, Math.floor(((e.clientX - rect.left) / Math.max(1, rect.width)) * visibleStepCount)),
              );
              const sIdx = pageStart + stepOffset;
              const normY = 1 - Math.max(0, Math.min(1, (e.clientY - rect.top) / Math.max(1, rect.height)));
              const ms = Math.round((normY * 2 - 1) * MAX_OFFSET_MS);
              setStepCursor(sIdx);
              if (bendScope === 'all') {
                const target = ensureDrumTrack();
                const base = normalizeVoices16(target.drumPattern ?? target.sequencerVoices ?? voices, chokeMapParam);
                commitVoices(
                  target,
                  base.map((v) => ({
                    ...v,
                    stepOffsetsMs: v.steps.map((_, i) => (i === sIdx ? ms : clampOffsetMs(v.stepOffsetsMs?.[i]))),
                  })),
                );
              } else {
                handleSetStepOffsetMs(safeVoiceIdx, sIdx, ms);
              }
            }}
            onPointerMove={(e) => {
              if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
              const rect = e.currentTarget.getBoundingClientRect();
              const stepOffset = Math.max(
                0,
                Math.min(visibleStepCount - 1, Math.floor(((e.clientX - rect.left) / Math.max(1, rect.width)) * visibleStepCount)),
              );
              const sIdx = pageStart + stepOffset;
              const normY = 1 - Math.max(0, Math.min(1, (e.clientY - rect.top) / Math.max(1, rect.height)));
              const ms = Math.round((normY * 2 - 1) * MAX_OFFSET_MS);
              if (bendScope === 'all') {
                const target = ensureDrumTrack();
                const base = normalizeVoices16(target.drumPattern ?? target.sequencerVoices ?? voices, chokeMapParam);
                commitVoices(
                  target,
                  base.map((v) => ({
                    ...v,
                    stepOffsetsMs: v.steps.map((_, i) => (i === sIdx ? ms : clampOffsetMs(v.stepOffsetsMs?.[i]))),
                  })),
                );
              } else {
                handleSetStepOffsetMs(safeVoiceIdx, sIdx, ms);
              }
            }}
            onPointerUp={(e) => {
              try {
                e.currentTarget.releasePointerCapture(e.pointerId);
              } catch {
                // Ignore release error
              }
            }}
          />
        </div>
      )}

      <div className="wb-pill-strip">
        {subMode !== 'pads' && (
          <>
            <Tooltip title="Bank A (Voices 1–8)" description="Kick, Snare, Closed Hat, Open Hat, Clap, Rim, Low Tom, Mid Tom">
              <button
                type="button"
                className={`wb-btn-xs wb-bank-tab ${voiceBank === 0 ? 'is-green' : ''}`}
                aria-pressed={voiceBank === 0}
                onClick={() => {
                  setVoiceBank(0);
                  if (safeVoiceIdx >= VOICES_PER_BANK) setPreviewVoiceIdx(0);
                }}
              >
                BANK A · 1–8{bankAHits > 0 ? ` (${bankAHits})` : ''}
              </button>
            </Tooltip>
            <Tooltip title="Bank B (Voices 9–16)" description="High Tom, Ride, Crash, Cowbell, Clave, Shaker, Perc 1, Perc 2">
              <button
                type="button"
                className={`wb-btn-xs wb-bank-tab ${voiceBank === 1 ? 'is-green' : ''}`}
                aria-pressed={voiceBank === 1}
                onClick={() => {
                  setVoiceBank(1);
                  if (safeVoiceIdx < VOICES_PER_BANK) setPreviewVoiceIdx(VOICES_PER_BANK);
                }}
              >
                BANK B · 9–16{bankBHits > 0 ? ` (${bankBHits})` : ''}
              </button>
            </Tooltip>
          </>
        )}
        {(['matrix', 'pads', 'euclid', 'map'] as const).map((m) => (
          <Tooltip
            key={m}
            title={
              m === 'matrix'
                ? '16-Voice Matrix'
                : m === 'pads'
                  ? '16 Velocity Pads'
                  : m === 'euclid'
                    ? 'Euclidean Rhythm'
                    : '2D Beat & Timbre Map'
            }
            description={
              m === 'matrix'
                ? 'Program all 16 voices with probability, ratchet, P-locks, micro-timing, and poly-rate'
                : m === 'pads'
                  ? 'Tap top (hard) to bottom (soft) to play all 16 distinct voices'
                  : m === 'euclid'
                    ? 'Generate evenly distributed rhythmic patterns'
                    : 'Morph 17x17 groove patterns and drum timbre with Orbit, Path, Drift, or Jitter'
            }
          >
            <button
              type="button"
              className={`wb-btn-xs ${subMode === m ? 'is-cyan' : ''}`}
              onClick={() => setSubMode(m)}
            >
              {m === 'matrix' ? '16-STEP' : m === 'pads' ? '16 PADS' : m === 'euclid' ? 'EUCLID' : 'MAP'}
            </button>
          </Tooltip>
        ))}
      </div>
    </div>
  );

  const renderStepInspector = () => (
    <div className="wb-zone-bar wb-step-nudge-bar">
      <span className="wb-zone-pill">
        {activePreviewSpec.label.toUpperCase()} · S{safeStepIdx + 1}
      </span>

      <Tooltip title="Step Micro-Timing" description="Nudge this step early (-40ms) or late (+40ms) off the grid">
        <label className="wb-zone-ctrl wb-drum-macro">
          <span>
            NUDGE {selectedStepOffsetMs > 0 ? `+${selectedStepOffsetMs}` : selectedStepOffsetMs}ms
          </span>
          <input
            type="range"
            aria-label="Step Micro-Timing"
            min={-MAX_OFFSET_MS}
            max={MAX_OFFSET_MS}
            step={1}
            value={selectedStepOffsetMs}
            onChange={(e) =>
              handleSetStepOffsetMs(safeVoiceIdx, safeStepIdx, parseInt(e.target.value, 10))
            }
          />
        </label>
      </Tooltip>

      {selectedStepOffsetMs !== 0 && (
        <button
          type="button"
          className="wb-preset-pill"
          aria-label="Reset micro-timing"
          onClick={() => handleSetStepOffsetMs(safeVoiceIdx, safeStepIdx, 0)}
        >
          0ms
        </button>
      )}

      <Tooltip title="Step Velocity" description="Adjust accent level for the selected step">
        <label className="wb-zone-ctrl wb-drum-macro">
          <span>VEL {Math.round(selectedStepVelocity * 100)}%</span>
          <input
            type="range"
            aria-label="Step Velocity"
            min={0.1}
            max={1}
            step={0.05}
            value={selectedStepVelocity}
            onChange={(e) =>
              handleSetStepVelocity(safeVoiceIdx, safeStepIdx, parseFloat(e.target.value))
            }
          />
        </label>
      </Tooltip>

      <Tooltip title="Voice Choke Group" description="Voices in the same group (1–7) cut each other off cleanly">
        <label className="wb-zone-ctrl">
          <span>CHOKE</span>
          <select
            className="wb-mini-select"
            aria-label="Voice choke group"
            value={selectedVoiceChoke}
            onChange={(e) => handleSetChokeGroup(safeVoiceIdx, Number(e.target.value))}
          >
            {CHOKE_GROUP_OPTIONS.map((grp) => (
              <option key={grp} value={grp}>
                {grp === 0 ? 'OFF' : `GRP ${grp}`}
              </option>
            ))}
          </select>
        </label>
      </Tooltip>

      <div className="wb-zone-loop-group" role="group" aria-label="Voice poly-rate">
        {POLY_RATES.map((rate) => {
          const isRateActive = selectedVoiceRate === rate.id;
          return (
            <Tooltip key={rate.id} title={`Rate ${rate.label}`} description={rate.desc}>
              <button
                type="button"
                className={`wb-preset-pill ${isRateActive ? 'active' : ''}`}
                aria-pressed={isRateActive}
                onClick={() => handleSetLaneRate(safeVoiceIdx, rate.id)}
              >
                {rate.label}
              </button>
            </Tooltip>
          );
        })}
      </div>

      <Tooltip title="Pad Pitch" description="Tune this drum voice in semitones (-12 to +12)">
        <label className="wb-zone-ctrl wb-drum-macro">
          <span>PITCH {selectedVoicePitch > 0 ? `+${selectedVoicePitch}` : selectedVoicePitch}st</span>
          <input
            type="range"
            aria-label="Pad Pitch"
            min={-12}
            max={12}
            step={1}
            value={selectedVoicePitch}
            onChange={(e) =>
              patchDrumDevice({ [`voicePitch${safeVoiceIdx}`]: parseInt(e.target.value, 10) })
            }
          />
        </label>
      </Tooltip>

      <Tooltip title="Pad Decay" description="Shape tail length of this drum voice">
        <label className="wb-zone-ctrl wb-drum-macro">
          <span>DECAY {Math.round(selectedVoiceDecay * 100)}%</span>
          <input
            type="range"
            aria-label="Pad Decay"
            min={0.1}
            max={2}
            step={0.05}
            value={selectedVoiceDecay}
            onChange={(e) =>
              patchDrumDevice({ [`voiceDecay${safeVoiceIdx}`]: parseFloat(e.target.value) })
            }
          />
        </label>
      </Tooltip>

      <Tooltip title="Pad Pan" description="Place this drum voice across the stereo field">
        <label className="wb-zone-ctrl wb-drum-macro">
          <span>
            PAN {Math.abs(selectedVoicePan) < 0.03 ? 'C' : selectedVoicePan < 0 ? `L${Math.round(Math.abs(selectedVoicePan) * 100)}` : `R${Math.round(selectedVoicePan * 100)}`}
          </span>
          <input
            type="range"
            aria-label="Pad Pan"
            min={-1}
            max={1}
            step={0.05}
            value={selectedVoicePan}
            onChange={(e) =>
              patchDrumDevice({ [`voicePan${safeVoiceIdx}`]: parseFloat(e.target.value) })
            }
          />
        </label>
      </Tooltip>

      <Tooltip title="Pad Volume" description="Adjust output level for this drum voice (0–150%)">
        <label className="wb-zone-ctrl wb-drum-macro">
          <span>VOL {Math.round(selectedVoiceVolume * 100)}%</span>
          <input
            type="range"
            aria-label="Pad Volume"
            min={0}
            max={1.5}
            step={0.05}
            value={selectedVoiceVolume}
            onChange={(e) => handleSetVoiceVolume(safeVoiceIdx, parseFloat(e.target.value))}
          />
        </label>
      </Tooltip>

      <Tooltip
        title={selectedVoiceMuted ? 'Unmute Pad' : 'Mute Pad'}
        description="Toggle playback mute for this drum voice"
      >
        <button
          type="button"
          className={`wb-preset-pill ${selectedVoiceMuted ? 'active' : ''}`}
          aria-label="Mute Pad"
          aria-pressed={selectedVoiceMuted}
          onClick={() => handleToggleVoiceMute(safeVoiceIdx)}
        >
          {selectedVoiceMuted ? 'MUTED' : 'MUTE'}
        </button>
      </Tooltip>

      <Tooltip title="Pad Multi-Out" description="Route this drum voice to the main bus or any aux bus (Bus 1–16)">
        <label className="wb-zone-ctrl">
          <span>OUT</span>
          <select
            className="wb-mini-select"
            aria-label="Pad output bus"
            value={selectedVoiceOut}
            onChange={(e) => handleVoiceOutChange(safeVoiceIdx, e.target.value)}
          >
            {DRUM_OUT_OPTIONS.map((bus) => (
              <option key={bus} value={bus}>
                {formatDrumOutLabel(bus)}
              </option>
            ))}
          </select>
        </label>
      </Tooltip>

      <Tooltip title="Step Probability" description="Chance (0–100%) this step fires on each cycle">
        <label className="wb-zone-ctrl wb-drum-macro">
          <span>PROB {Math.round(selectedStepProb * 100)}%</span>
          <input
            type="range"
            aria-label="Step Probability"
            min={0}
            max={1}
            step={0.05}
            value={selectedStepProb}
            onChange={(e) => handleSetStepProb(safeVoiceIdx, safeStepIdx, parseFloat(e.target.value))}
          />
        </label>
      </Tooltip>

      <Tooltip title="Step Ratchet" description="Subdivide this step into 1x–8x rapid hits">
        <label className="wb-zone-ctrl">
          <span>RATCH</span>
          <select
            className="wb-mini-select"
            aria-label="Step Ratchet"
            value={selectedStepRatchet}
            onChange={(e) => handleSetStepRatchet(safeVoiceIdx, safeStepIdx, Number(e.target.value))}
          >
            {RATCHET_OPTIONS.map((r) => (
              <option key={r} value={r}>
                {r}×
              </option>
            ))}
          </select>
        </label>
      </Tooltip>

      <Tooltip title="Lane Step Length" description="Polymetric step count for this lane (1–64)">
        <label className="wb-zone-ctrl">
          <span>LEN</span>
          <select
            className="wb-mini-select"
            aria-label="Lane Step Length"
            value={selectedVoiceLen}
            onChange={(e) => handleSetLaneStepLength(safeVoiceIdx, Number(e.target.value))}
          >
            {Array.from({ length: MAX_LANE_STEPS }, (_, i) => i + 1).map((len) => (
              <option key={len} value={len}>
                {len}
              </option>
            ))}
          </select>
        </label>
      </Tooltip>

      <Tooltip title="Pattern Logic" description="Combine this lane with a partner lane via OR, AND, or XOR">
        <label className="wb-zone-ctrl">
          <span>LOGIC</span>
          <select
            className="wb-mini-select"
            aria-label="Pattern Logic"
            value={selectedVoiceLogic}
            onChange={(e) =>
              handleApplyPatternLogic(safeVoiceIdx, e.target.value as DrumPatternLogic, logicPartnerIdx)
            }
          >
            {PATTERN_LOGIC_OPTIONS.map((opt) => (
              <option key={opt.id} value={opt.id}>
                {opt.label}
              </option>
            ))}
          </select>
        </label>
      </Tooltip>

      <Tooltip title="Logic Partner Lane" description="Source lane combined when OR/AND/XOR is applied">
        <select
          className="wb-mini-select"
          aria-label="Logic partner lane"
          value={logicPartnerIdx}
          onChange={(e) => {
            const pIdx = Number(e.target.value);
            setLogicPartnerIdx(pIdx);
            if (selectedVoiceLogic !== 'none') {
              handleApplyPatternLogic(safeVoiceIdx, selectedVoiceLogic, pIdx);
            }
          }}
        >
          {DRUM_KIT_16.map((sp) => (
            <option key={sp.voiceId} value={sp.voiceId}>
              L{sp.voiceId + 1} · {sp.triggerKey.toUpperCase()}
            </option>
          ))}
        </select>
      </Tooltip>

      <Tooltip title="Step Parameter Locks" description="Lock custom pitch, decay, and pan overrides on this step">
        <button
          type="button"
          className={`wb-preset-pill ${pLockOpen || hasSelectedStepPLock ? 'active' : ''}`}
          aria-pressed={pLockOpen}
          onClick={() => setPLockOpen((v) => !v)}
        >
          P-LOCK{hasSelectedStepPLock ? ' ●' : ''}
        </button>
      </Tooltip>

      {pLockOpen && (
        <div className="wb-pill-strip" style={{ width: '100%', paddingTop: '3px', borderTop: '1px solid var(--border-studio)' }}>
          <span className="wb-zone-pill">LOCK S{safeStepIdx + 1}</span>
          <label className="wb-zone-ctrl wb-drum-macro">
            <span>
              PITCH {(selectedStepPLock?.pitch ?? selectedVoicePitch) > 0 ? `+${selectedStepPLock?.pitch ?? selectedVoicePitch}` : (selectedStepPLock?.pitch ?? selectedVoicePitch)}st
            </span>
            <input
              type="range"
              aria-label="Step Lock Pitch"
              min={-12}
              max={12}
              step={1}
              value={selectedStepPLock?.pitch ?? selectedVoicePitch}
              onChange={(e) =>
                handleSetStepPLock(safeVoiceIdx, safeStepIdx, 'pitch', parseInt(e.target.value, 10))
              }
            />
          </label>
          <label className="wb-zone-ctrl wb-drum-macro">
            <span>DEC {Math.round((selectedStepPLock?.decay ?? selectedVoiceDecay) * 100)}%</span>
            <input
              type="range"
              aria-label="Step Lock Decay"
              min={0.1}
              max={2}
              step={0.05}
              value={selectedStepPLock?.decay ?? selectedVoiceDecay}
              onChange={(e) =>
                handleSetStepPLock(safeVoiceIdx, safeStepIdx, 'decay', parseFloat(e.target.value))
              }
            />
          </label>
          <label className="wb-zone-ctrl wb-drum-macro">
            <span>
              PAN{' '}
              {Math.abs(selectedStepPLock?.pan ?? selectedVoicePan) < 0.03
                ? 'C'
                : (selectedStepPLock?.pan ?? selectedVoicePan) < 0
                  ? `L${Math.round(Math.abs(selectedStepPLock?.pan ?? selectedVoicePan) * 100)}`
                  : `R${Math.round((selectedStepPLock?.pan ?? selectedVoicePan) * 100)}`}
            </span>
            <input
              type="range"
              aria-label="Step Lock Pan"
              min={-1}
              max={1}
              step={0.05}
              value={selectedStepPLock?.pan ?? selectedVoicePan}
              onChange={(e) =>
                handleSetStepPLock(safeVoiceIdx, safeStepIdx, 'pan', parseFloat(e.target.value))
              }
            />
          </label>
          {hasSelectedStepPLock && (
            <button
              type="button"
              className="wb-preset-pill"
              onClick={() => handleClearStepPLock(safeVoiceIdx, safeStepIdx)}
            >
              CLR
            </button>
          )}
        </div>
      )}
    </div>
  );

  const renderMatrixBody = () => (
    <div data-guide="drums.steps" className="sequencer-grid wb-seq-grid wb-seq-16">
      {renderStepInspector()}

      <div className="sequencer-scale-row">
        <div className="sequencer-scale-spacer">VOICE · RATE · CHK</div>
        <div className="sequencer-steps-scale">
          {Array.from({ length: visibleStepCount }).map((_, offset) => {
            const stepIdx = pageStart + offset;
            const isBarBeat = stepIdx % 4 === 0;
            const isCurrent =
              (isPlaying && activeStep === stepIdx) ||
              (!isPlaying && stepCursor === stepIdx);
            return (
              <Tooltip
                key={stepIdx}
                title={`Step ${stepIdx + 1}`}
                description="Click to select step for recording and micro-timing"
              >
                <div
                  className={`sequencer-step-num ${isBarBeat ? 'bar-beat' : ''} ${isCurrent ? 'current' : ''}`}
                  onClick={() => setStepCursor(stepIdx)}
                >
                  {stepIdx + 1}
                </div>
              </Tooltip>
            );
          })}
        </div>
      </div>

      <div className="sequencer-lanes-list">
        {bankVoices.map((voice, localIdx) => {
          const voiceIdx = bankStart + localIdx;
          const spec = DRUM_KIT_16[voiceIdx];
          const keycap = getDrumKeycap(voiceIdx);
          const isHeld = heldVoices.has(voiceIdx);
          const isSelectedLane = voiceIdx === safeVoiceIdx;
          const rateId = normalizeRateId(voice.rate);
          const rateSpec =
            POLY_RATES.find((r) => r.id === rateId) ??
            POLY_RATES.find((r) => r.id === '1x') ??
            POLY_RATES[0];
          const chokeGrp = clampChokeGroup(voice.chokeGroup, spec.defaultChoke);

          return (
            <div key={spec.name} className="sequencer-voice-row">
              <div className={`sequencer-voice-strip ${isHeld || isSelectedLane ? 'active' : ''}`}>
                <Tooltip
                  title={`Audition ${spec.label}`}
                  description={keycap ? `Click or press [${keycap}] to trigger` : 'Click to trigger drum sound'}
                >
                  <div
                    className="sequencer-voice-badge-wrap"
                    onClick={() => {
                      setPreviewVoiceIdx(voiceIdx);
                      handleVoiceAudition(voiceIdx);
                    }}
                  >
                    {keycap && <kbd className="daw-keycap-badge">{keycap}</kbd>}
                    <span className="sequencer-voice-badge">{spec.label}</span>
                  </div>
                </Tooltip>
                <div className="wb-drum-lane-right">
                  <Tooltip
                    title={`${spec.label} Rate (${rateSpec.label})`}
                    description="Click to cycle ½×, 1×, 2× without altering your steps"
                  >
                    <button
                      type="button"
                      className={`wb-rate-chip ${rateSpec.id !== '1x' ? 'is-active' : ''}`}
                      aria-label={`${spec.label} rate ${rateSpec.label}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        setPreviewVoiceIdx(voiceIdx);
                        handleCycleLaneRate(voiceIdx);
                      }}
                    >
                      {rateSpec.label}
                    </button>
                  </Tooltip>
                  <Tooltip
                    title={`${spec.label} Choke (${chokeGrp === 0 ? 'OFF' : `Group ${chokeGrp}`})`}
                    description="Click to cycle choke group (OFF, 1–7)"
                  >
                    <button
                      type="button"
                      className={`wb-rate-chip wb-choke-chip ${chokeGrp > 0 ? 'is-active' : ''}`}
                      aria-label={`${spec.label} choke group ${chokeGrp === 0 ? 'OFF' : chokeGrp}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        setPreviewVoiceIdx(voiceIdx);
                        handleCycleChokeGroup(voiceIdx);
                      }}
                    >
                      {chokeGrp === 0 ? '—' : `C${chokeGrp}`}
                    </button>
                  </Tooltip>
                  <Volume2
                    size={11}
                    className="sequencer-voice-icon"
                    onClick={() => handleVoiceAudition(voiceIdx)}
                  />
                </div>
              </div>

              <div className="sequencer-steps-row">
                {Array.from({ length: visibleStepCount }).map((_, offset) => {
                  const stepIdx = pageStart + offset;
                  const isActive = Boolean(voice.steps[stepIdx]);
                  const isMeasureStart = stepIdx % 4 === 0;
                  const isCurrent = isPlaying && activeStep === stepIdx;
                  const isCursor = !isPlaying && stepCursor === stepIdx && isSelectedLane;
                  const measureIdx = Math.floor(stepIdx / 4);
                  const isAlternatingMeasure = measureIdx % 2 === 1;
                  const offsetMs = clampOffsetMs(voice.stepOffsetsMs?.[stepIdx]);
                  const stepProb = clampProb(voice.probability?.[stepIdx]);
                  const stepRatch = clampRatchet(voice.ratchet?.[stepIdx]);
                  const hasPLock = Boolean(voice.pLocks?.[stepIdx] && Object.keys(voice.pLocks[stepIdx]).length > 0);
                  const laneLen = clampStepLength(voice.stepLength ?? voice.steps.length);
                  const outsideLen = stepIdx >= laneLen;

                  return (
                    <Tooltip
                      key={stepIdx}
                      title={`${spec.label} · Step ${stepIdx + 1}${offsetMs !== 0 ? ` (${offsetMs > 0 ? `+${offsetMs}` : offsetMs}ms)` : ''}${stepRatch > 1 ? ` · ${stepRatch}×` : ''}${stepProb < 1 ? ` · ${Math.round(stepProb * 100)}%` : ''}`}
                      description={outsideLen ? `Beyond lane length (${laneLen})` : isActive ? 'Click to clear hit' : 'Click to add hit'}
                    >
                      <button
                        type="button"
                        className={`sequencer-step-pad ${isActive ? 'active' : ''} ${isMeasureStart ? 'measure-start' : ''} ${isAlternatingMeasure ? 'alt-measure' : ''} ${isCurrent || isCursor ? 'playhead-active' : ''}`}
                        style={outsideLen ? { opacity: 0.35 } : undefined}
                        onClick={() => handleStepClick(voiceIdx, stepIdx)}
                        aria-pressed={isActive}
                        aria-label={`${spec.name} step ${stepIdx + 1}`}
                      >
                        <div
                          className="sequencer-pad-led"
                          style={
                            isActive
                              ? {
                                  opacity: Math.max(0.28, (voice.velocity[stepIdx] ?? spec.defaultVel) * Math.max(0.4, stepProb)),
                                  transform:
                                    offsetMs !== 0
                                      ? `translateX(${Math.round((offsetMs / MAX_OFFSET_MS) * 4)}px)`
                                      : undefined,
                                }
                              : undefined
                          }
                        />
                        {isActive && (offsetMs !== 0 || hasPLock || stepRatch > 1) && (
                          <span
                            className="wb-step-nudge-dot"
                            aria-hidden="true"
                            style={
                              hasPLock
                                ? { background: 'var(--amber)' }
                                : stepRatch > 1
                                  ? { background: 'var(--primary)' }
                                  : undefined
                            }
                          />
                        )}
                      </button>
                    </Tooltip>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );

  const render16Pads = () => (
    <div className="wb-seq-grid">
      <div className="wb-zone-bar">
        <span className="wb-zone-pill">
          PAD {safeVoiceIdx + 1} · {activePreviewSpec.label.toUpperCase()}
        </span>
        <Tooltip title="Pad Volume" description="Adjust output level for this drum voice (0–150%)">
          <label className="wb-zone-ctrl wb-drum-macro">
            <span>VOL {Math.round(selectedVoiceVolume * 100)}%</span>
            <input
              type="range"
              aria-label="Pad Volume"
              min={0}
              max={1.5}
              step={0.05}
              value={selectedVoiceVolume}
              onChange={(e) => handleSetVoiceVolume(safeVoiceIdx, parseFloat(e.target.value))}
            />
          </label>
        </Tooltip>
        <Tooltip
          title={selectedVoiceMuted ? 'Unmute Pad' : 'Mute Pad'}
          description="Toggle playback mute for this drum voice"
        >
          <button
            type="button"
            className={`wb-preset-pill ${selectedVoiceMuted ? 'active' : ''}`}
            aria-label="Mute Pad"
            aria-pressed={selectedVoiceMuted}
            onClick={() => handleToggleVoiceMute(safeVoiceIdx)}
          >
            {selectedVoiceMuted ? 'MUTED' : 'MUTE'}
          </button>
        </Tooltip>
        <Tooltip title="Pad Multi-Out" description="Route this drum pad directly to Main or Aux Bus 1–16">
          <label className="wb-zone-ctrl">
            <span>OUT</span>
            <select
              className="wb-mini-select"
              aria-label="Pad output bus"
              value={selectedVoiceOut}
              onChange={(e) => handleVoiceOutChange(safeVoiceIdx, e.target.value)}
            >
              {DRUM_OUT_OPTIONS.map((bus) => (
                <option key={bus} value={bus}>
                  {formatDrumOutLabel(bus)}
                </option>
              ))}
            </select>
          </label>
        </Tooltip>
      </div>
      <div className="wb-pads-16-grid">
        {DRUM_KIT_16.map((pad, idx) => {
          const isHit = activePadState?.voiceId === pad.voiceId;
          const isHeld = heldVoices.has(pad.voiceId);
          const isLit = isHit || isHeld;
          const hitVel = isHit ? activePadState.vel : 0;
          const keycap = getDrumKeycap(pad.voiceId);
          const chokeGrp = clampChokeGroup(voices[pad.voiceId]?.chokeGroup, pad.defaultChoke);
          const padOutRaw = drumDevice?.params?.[`voiceOut${pad.voiceId}`];
          const padOutBus =
            typeof padOutRaw === 'string' && padOutRaw !== 'main' && Object.prototype.hasOwnProperty.call(DRUM_OUT_BUS_MAP, padOutRaw)
              ? `B${DRUM_OUT_BUS_MAP[padOutRaw] + 1}`
              : null;
          return (
            <Tooltip
              key={pad.name}
              title={`Pad ${idx + 1}: ${pad.label}${keycap ? ` [${keycap}]` : ''}${chokeGrp > 0 ? ` · Choke ${chokeGrp}` : ''}${padOutBus ? ` · ${padOutBus}` : ''}`}
              description={
                isKeyRecEnabled
                  ? 'Velocity-sensitive · Tap top (hard) to bottom (soft) to trigger & record into grid'
                  : 'Velocity-sensitive · Tap top (hard) to bottom (soft) to play live'
              }
            >
              <button
                type="button"
                className={`wb-drum-pad-16 ${isLit ? 'is-hit' : ''}`}
                style={{ '--pad-color': pad.color } as React.CSSProperties}
                onPointerDown={(e) => handleTriggerPad(pad, e)}
              >
                <div className="wb-pad-head">
                  <span className="wb-pad-idx">
                    {idx + 1}
                    {chokeGrp > 0 ? ` · C${chokeGrp}` : ''}
                    {padOutBus ? ` · ${padOutBus}` : ''}
                  </span>
                  {isHit && <span className="wb-pad-vel">{Math.round(hitVel * 100)}%</span>}
                  {keycap && <kbd className="daw-keycap-badge">{keycap}</kbd>}
                </div>
                <span className="wb-pad-lbl">{pad.label}</span>
                <div className="wb-pad-vel-track">
                  <div className="wb-pad-vel-bar" style={{ width: `${isHit ? hitVel * 100 : isHeld ? pad.defaultVel * 100 : 0}%` }} />
                </div>
              </button>
            </Tooltip>
          );
        })}
      </div>
    </div>
  );

  const renderEuclidRing = () => {
    const pattern = computeEuclidean(euclidHits, totalSteps, euclidRot);
    const radius = 56;
    const cx = 74;
    const cy = 74;
    const activeCoords: Array<{ x: number; y: number }> = [];
    const pal = readPluginPalette();

    return (
      <div className="wb-euclid-view">
        <svg className="wb-euclid-svg" viewBox="0 0 148 148" aria-label="Euclidean rhythm ring">
          <circle cx={cx} cy={cy} r={radius} fill="none" stroke={pal.border} strokeWidth="1.5" />
          {pattern.map((on, i) => {
            const angle = (i / totalSteps) * Math.PI * 2 - Math.PI / 2;
            const x = cx + Math.cos(angle) * radius;
            const y = cy + Math.sin(angle) * radius;
            if (on) activeCoords.push({ x, y });
            const isNow = isPlaying && activeStep === i;
            return (
              <circle
                key={i}
                cx={x}
                cy={y}
                r={on ? 5.5 : 3}
                fill={isNow ? pal.amber : on ? pal.primary : pal.surface2}
                stroke={on ? pal.accent : pal.borderHi}
                strokeWidth="1"
              />
            );
          })}
          {activeCoords.length > 1 && (
            <polygon
              points={activeCoords.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')}
              fill={colorAlpha(pal.primary, 0.14)}
              stroke={pal.primary}
              strokeWidth="1.5"
            />
          )}
          <text x={cx} y={cy - 4} textAnchor="middle" fill={pal.primary} fontSize="13" fontWeight="900">
            E({euclidHits},{totalSteps})
          </text>
          <text x={cx} y={cy + 12} textAnchor="middle" fill={pal.inkDim} fontSize="12" fontWeight="700">
            {activePreviewSpec.label.toUpperCase()}
          </text>
        </svg>

        <div className="wb-euclid-controls">
          <div className="wb-pill-strip">
            {bankVoices.map((v, localIdx) => {
              const voiceIdx = bankStart + localIdx;
              const spec = DRUM_KIT_16[voiceIdx];
              return (
                <Tooltip key={v.name} title={`Target ${spec.label}`} description="Select which drum lane receives the Euclidean pattern">
                  <button
                    type="button"
                    className={`wb-preset-pill ${voiceIdx === safeVoiceIdx ? 'active' : ''}`}
                    onClick={() => setPreviewVoiceIdx(voiceIdx)}
                  >
                    {spec.label}
                  </button>
                </Tooltip>
              );
            })}
          </div>
          <Tooltip title="Euclidean Hits" description="Number of active beats distributed evenly across steps">
            <label className="wb-euclid-slider-row">
              <span>HITS ({euclidHits})</span>
              <input
                type="range"
                min={0}
                max={totalSteps}
                step={1}
                value={euclidHits}
                onChange={(e) => {
                  const next = parseInt(e.target.value, 10);
                  setEuclidHits(next);
                  if (sequencerTrack) {
                    handleApplyEuclidean(safeVoiceIdx, next, euclidRot);
                  }
                }}
              />
            </label>
          </Tooltip>
          <Tooltip title="Pattern Rotation" description="Shift the generated Euclidean hits around the bar">
            <label className="wb-euclid-slider-row">
              <span>ROTATE ({euclidRot})</span>
              <input
                type="range"
                min={0}
                max={totalSteps - 1}
                step={1}
                value={euclidRot}
                onChange={(e) => {
                  const next = parseInt(e.target.value, 10);
                  setEuclidRot(next);
                  if (sequencerTrack) {
                    handleApplyEuclidean(safeVoiceIdx, euclidHits, next);
                  }
                }}
              />
            </label>
          </Tooltip>
          <Tooltip
            title={`Apply to ${activePreviewSpec.label}`}
            description="Write this Euclidean rhythm into the selected drum lane"
          >
            <button
              type="button"
              className="wb-btn-xs is-green"
              onClick={() => handleApplyEuclidean(safeVoiceIdx, euclidHits, euclidRot)}
            >
              APPLY TO {activePreviewSpec.label.toUpperCase()}
            </button>
          </Tooltip>
        </div>
      </div>
    );
  };

  const renderBeatMapView = () => {
    const cellX = Math.round(mapCoord.x * (BEAT_MAP_GRID - 1));
    const cellY = Math.round(mapCoord.y * (BEAT_MAP_GRID - 1));
    const updateFromPointer = (e: React.PointerEvent<HTMLCanvasElement>, commitPattern: boolean) => {
      const rect = e.currentTarget.getBoundingClientRect();
      const pad = 10;
      const nx = Math.max(0, Math.min(1, (e.clientX - rect.left - pad) / Math.max(1, rect.width - pad * 2)));
      const ny = Math.max(0, Math.min(1, (e.clientY - rect.top - pad) / Math.max(1, rect.height - pad * 2)));
      if (mapMotion === 'path' && mapDragPathRef.current) {
        setMapPath((prev) => [...prev.slice(-24), { x: nx, y: ny }]);
      }
      applyBeatMapPoint(nx, ny, commitPattern);
    };

    return (
      <div className="wb-euclid-view">
        <canvas
          ref={mapCanvasRef}
          className="wb-euclid-svg"
          style={{
            borderRadius: '4px',
            border: '1px solid var(--border-hi)',
            cursor: 'crosshair',
            touchAction: 'none',
          }}
          aria-label="17x17 2D beat and timbre map"
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            if (mapMotion === 'path') {
              mapDragPathRef.current = true;
              setMapPath([]);
            }
            updateFromPointer(e, true);
          }}
          onPointerMove={(e) => {
            if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
            updateFromPointer(e, false);
          }}
          onPointerUp={(e) => {
            mapDragPathRef.current = false;
            updateFromPointer(e, true);
            try {
              e.currentTarget.releasePointerCapture(e.pointerId);
            } catch {
              // Ignore release error
            }
          }}
        />

        <div className="wb-euclid-controls">
          <div className="wb-pill-strip">
            <span className="wb-zone-pill">
              MAP ({cellX},{cellY}) / 17×17
            </span>
            <button
              type="button"
              className={`wb-btn-xs ${mapRunning ? 'is-green' : ''}`}
              aria-pressed={mapRunning}
              onClick={() => setMapRunning((r) => !r)}
            >
              {mapRunning ? 'STOP' : 'RUN'}
            </button>
          </div>

          <div className="wb-pill-strip" role="group" aria-label="2D map trajectory">
            {MAP_MOTION_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                className={`wb-preset-pill ${mapMotion === opt.id ? 'active' : ''}`}
                aria-pressed={mapMotion === opt.id}
                onClick={() => setMapMotion(opt.id)}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <div className="wb-pill-strip" role="group" aria-label="2D map target">
            {(
              [
                { id: 'both', label: 'BOTH' },
                { id: 'pattern', label: 'PATTERN' },
                { id: 'timbre', label: 'TIMBRE' },
              ] as const
            ).map((t) => (
              <button
                key={t.id}
                type="button"
                className={`wb-preset-pill ${mapTarget === t.id ? 'active' : ''}`}
                aria-pressed={mapTarget === t.id}
                onClick={() => setMapTarget(t.id)}
              >
                {t.label}
              </button>
            ))}
          </div>

          <Tooltip title="Apply Beat Map" description="Commit the active 17x17 coordinate into the 16-voice drum grid">
            <button
              type="button"
              className="wb-btn-xs is-green"
              onClick={() => {
                pushHistory();
                applyBeatMapPoint(mapPosRef.current.x, mapPosRef.current.y, true);
                toast.success(`Applied 17×17 beat map (${cellX}, ${cellY})`);
              }}
            >
              COMMIT ({cellX},{cellY})
            </button>
          </Tooltip>
        </div>
      </div>
    );
  };

  const handleTogglePlay = useCallback(() => {
    if (isPlaying) {
      clearDraftPreview(DRAFT_DRUMS_PREVIEW_ID);
      dawEngine.pauseTransport();
      return;
    }
    if (sequencerTrack) {
      dawEngine.scheduleSequencer(sequencerTrack);
    } else if (subMode === 'euclid') {
      const draftEuclid = computeEuclidean(euclidHits, totalSteps, euclidRot);
      const draftVoices = voices.map((v, idx) => (idx === safeVoiceIdx ? { ...v, steps: draftEuclid } : v));
      const draftTrack: DAWTrack = {
        id: DRAFT_DRUMS_PREVIEW_ID,
        name: 'Drums Preview',
        type: 'sequencer',
        instrumentKind: 'drums',
        color: tokenColor('--orange'),
        volume: 0.95,
        pan: 0,
        muted: false,
        solo: false,
        fx: DEFAULT_FX,
        clips: [],
        drumPattern: draftVoices,
        sequencerVoices: draftVoices,
        devices: [
          {
            id: `${DRAFT_DRUMS_PREVIEW_ID}:drums`,
            kind: 'drums',
            name: 'Drums',
            enabled: true,
            bypassed: false,
            params: { kit, punch, tone, swing },
          },
        ],
      };
      const dispatch = () => {
        dawEngine.scheduleSequencer(draftTrack);
        dawEngine.updateTrackMixer(DRAFT_DRUMS_PREVIEW_ID, { volume: 0.95, muted: false, solo: false });
      };
      void dawEngine.init().then(dispatch).catch((err) => {
        console.warn('[Drums] Draft preview init failed:', err);
      });
    } else {
      void dawEngine.init().catch((err) => {
        console.warn('[Drums] Transport init failed:', err);
      });
    }
    void dawEngine.startTransport(false);
  }, [
    isPlaying,
    sequencerTrack,
    voices,
    kit,
    punch,
    tone,
    swing,
    subMode,
    euclidHits,
    totalSteps,
    euclidRot,
    safeVoiceIdx,
  ]);

  const renderToolbar = (showVoiceSelect: boolean, inModal = false) => (
    <div className="sequencer-toolbar daw-ui-toolbar">
      <div className="sequencer-meta">
        {!inModal && (
          <LayerPreviewButton
            isPlaying={isPlaying}
            onToggle={handleTogglePlay}
            compact={isMobile}
            tooltip="Preview layer"
          />
        )}
        <SynthVersionPills
          track={sequencerTrack}
          variant="instrument"
          guideId="drums.versions"
          label="Drums"
          showOriginal
        />
        <Badge variant="muted" className="wb-drums-lbl-wide">16 VOICES · {totalSteps} STEPS</Badge>
        {stepPageCount > 1 && (
          <div className="pianoroll-octave-picker">
            <Tooltip title="Previous Steps">
              <button
                type="button"
                className="pianoroll-mini-btn"
                disabled={safePage <= 0}
                onClick={() => setStepPage((p) => Math.max(0, p - 1))}
                aria-label="Previous steps"
              >
                <ChevronLeft size={12} />
              </button>
            </Tooltip>
            <span className="pianoroll-octave-val">
              {pageStart + 1}–{pageEnd}
            </span>
            <Tooltip title="Next Steps">
              <button
                type="button"
                className="pianoroll-mini-btn"
                disabled={safePage >= stepPageCount - 1}
                onClick={() => setStepPage((p) => Math.min(stepPageCount - 1, p + 1))}
                aria-label="Next steps"
              >
                <ChevronRight size={12} />
              </button>
            </Tooltip>
          </div>
        )}
        {showVoiceSelect && voices.length > 0 && (
          <Tooltip title="Drum Voice Lane" description="Choose drum voice to preview and edit">
            <Select
              value={String(safeVoiceIdx)}
              onValueChange={(v) => {
                const idx = parseInt(v, 10);
                setPreviewVoiceIdx(idx);
                setVoiceBank(idx < VOICES_PER_BANK ? 0 : 1);
                handleVoiceAudition(idx);
              }}
            >
              <SelectTrigger
                className="toolbox-text-input toolbox-select-compact daw-select daw-ui-select select-field-trigger"
                aria-label="Drum voice lane"
              >
                <span>
                  {activePreviewSpec.label.toUpperCase()} ({voices[safeVoiceIdx]?.steps.filter(Boolean).length ?? 0})
                </span>
                <ChevronDown size={11} aria-hidden="true" />
              </SelectTrigger>
              <SelectContent sheetTitle="DRUM VOICE LANE">
                {voices.map((v, idx) => (
                  <SelectItem key={v.name} value={String(idx)}>
                    {idx + 1}. {DRUM_KIT_16[idx]?.label.toUpperCase() ?? v.name} ({v.steps.filter(Boolean).length})
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Tooltip>
        )}
      </div>

      <div data-guide="drums.edit-actions" className="sequencer-controls-cluster">
        {!showVoiceSelect && (
          <Tooltip
            title={isKeyRecEnabled ? 'Pad Recording On' : 'Pad Recording Off'}
            description="Record pad & keyboard hits directly into the active step cursor"
          >
            <button
              type="button"
              data-guide="drums.pad-record"
              className={`daw-ui-btn daw-keyrec-btn ${isKeyRecEnabled ? 'active' : ''}`}
              onClick={() => setIsKeyRecEnabled((v) => !v)}
            >
              <Disc size={11} />
              <span>
                {inline && !inModal
                  ? `REC ${isKeyRecEnabled ? `S${(isPlaying ? activeStep : stepCursor) + 1}` : 'OFF'}`
                  : `PAD REC ${isKeyRecEnabled ? `• S${(isPlaying ? activeStep : stepCursor) + 1}` : 'OFF'}`}
              </span>
            </button>
          </Tooltip>
        )}

        <Tooltip title="Resynthesize Drum Hit" description="Extract pitch, modal partials, and noise from an audio hit into FM/Modal drum parameters">
          <button
            type="button"
            className="wb-btn-xs is-cyan"
            disabled={resynthing}
            aria-label="Resynthesize drum hit"
            onClick={() => void handleResynthAction()}
          >
            <Sparkles size={11} />
            <span>{resynthing ? '...' : 'RESYNTH'}</span>
          </button>
        </Tooltip>

        <Tooltip title="Randomize active bank steps">
          <Button
            size="sm"
            variant="ghost"
            className="sequencer-action-btn daw-ui-btn wb-drums-icon-action"
            aria-label="Randomize drum steps"
            onClick={handleRandomizeBank}
          >
            <Shuffle size={11} />
            <span className="daw-btn-label wb-drums-lbl-wide">RANDOMIZE</span>
          </Button>
        </Tooltip>

        <Tooltip title="Clear all steps">
          <Button
            size="sm"
            variant="ghost"
            className="sequencer-action-btn daw-ui-btn danger wb-drums-icon-action"
            disabled={!sequencerTrack || !hasActiveSteps}
            onClick={handleClearAll}
            aria-label="Clear all steps"
          >
            <Trash2 size={11} />
          </Button>
        </Tooltip>

        {inline && (
          <Tooltip title="Expand Drum Matrix">
            <button
              type="button"
              className="wb-btn-xs wb-drums-icon-action"
              aria-label="Expand Drum Matrix"
              onClick={() => setIsModalOpen(true)}
            >
              <Maximize2 size={10} />
            </button>
          </Tooltip>
        )}
      </div>
    </div>
  );

  const renderModal = () => (
    <Modal
      guideOwner="drums"
      guideAnchor="drums.matrix"
      isOpen={isModalOpen}
      onClose={() => setIsModalOpen(false)}
      title={`16-STEP DRUM MATRIX • ${(sequencerTrack?.name || 'DRUMS').toUpperCase()}`}
      headerMeta={
        <div className="wb-pill-strip">
          {sequencerTrack && (
            <InstrumentInstanceSwitcher
              activeTrackId={sequencerTrack.id}
              compact={isMobile}
              onSelectInstance={(inst) => {
                if (!isExplicitDrumTrack(inst)) {
                  setIsModalOpen(false);
                }
              }}
            />
          )}
          <InstrumentPlayButton isPlaying={isPlaying} onToggle={handleTogglePlay} shortcut="Space" />
        </div>
      }
      size="lg"
    >
      <div
        className="daw-instrument-modal-body"
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          const f = e.dataTransfer.files?.[0];
          if (!f) return;
          e.preventDefault();
          void decodeAudioFile(f)
            .then((decoded) => runDrumResynthFromBuffer(decoded, f.name))
            .catch(() => toast.error('Could not decode dropped drum hit'));
        }}
      >
        <input
          ref={resynthInputRef}
          type="file"
          accept="audio/*"
          className="wb-hidden-input"
          aria-label="Resynthesize drum audio file"
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = '';
            if (!f) return;
            void decodeAudioFile(f)
              .then((decoded) => runDrumResynthFromBuffer(decoded, f.name))
              .catch(() => toast.error('Could not decode drum audio file'));
          }}
        />
        <InstrumentModalTabs active="drums" />
        {renderToolbar(false, true)}
        {renderGrooveStrip()}
        {subMode === 'matrix'
          ? renderMatrixBody()
          : subMode === 'pads'
            ? render16Pads()
            : subMode === 'euclid'
              ? renderEuclidRing()
              : renderBeatMapView()}
        <div className="sequencer-footer daw-qwerty-hint">
          <span className="sequencer-hint">
            <strong>KEYS:</strong> <kbd>1</kbd>–<kbd>4</kbd> / <kbd>Q</kbd>–<kbd>R</kbd> (Bank A) · <kbd>A</kbd>–<kbd>F</kbd> / <kbd>Z</kbd>–<kbd>V</kbd> (Bank B)
          </span>
          <span className="sequencer-hint">
            <kbd>←</kbd>/<kbd>→</kbd> Step Cursor ({stepCursor + 1}/{totalSteps}) · Swing {Math.round(swing * 100)}%
          </span>
        </div>
      </div>
    </Modal>
  );

  if (!sequencerTrack) {
    return (
      <div className="sequencer-wrap wb-inst-item">
        <EmptyInstrumentCard
          classPrefix="sequencer"
          icon={<Drum size={16} />}
          title="Drums"
          description="Create a 16-step drum track to program kicks, snares & percussion."
          fullLabel="CREATE DRUMS TRACK"
          shortLabel="CREATE"
          guideId="drums.create"
          onCreate={() => setIsModalOpen(true)}
        />
        {renderModal()}
      </div>
    );
  }

  const activeHits = voices.reduce((acc, v) => acc + v.steps.filter(Boolean).length, 0);
  return (
    <div className="sequencer-wrap wb-inst-item">
      <ActiveInstrumentRow
        classPrefix="sequencer"
        icon={<Drum size={16} />}
        title={sequencerTrack.name || 'Drums'}
        summary={`${activeHits} ${activeHits === 1 ? 'hit' : 'hits'} · 16 voices · ${kit.toUpperCase()}`}
        ctaFull="OPEN DRUMS"
        ctaShort="OPEN"
        versionPills={
          <SynthVersionPills
            track={sequencerTrack}
            variant="instrument"
            guideId="drums.versions"
            label="Drums"
            showOriginal
          />
        }
        previewAction={
          <div className="wb-pill-strip">
            <Tooltip title="Add Another Drums Track" description="Create an independent drum machine instance">
              <button
                type="button"
                className="wb-btn-xs"
                aria-label="New Drums track"
                onClick={handleAddNewDrumsTrack}
              >
                <Plus size={10} />
              </button>
            </Tooltip>
            <LayerPreviewButton
              isPlaying={isPlaying}
              onToggle={handleTogglePlay}
              compact
              tooltip="Preview Drums layer"
            />
          </div>
        }
        onOpen={() => setIsModalOpen(true)}
      />
      {renderModal()}
    </div>
  );
};
