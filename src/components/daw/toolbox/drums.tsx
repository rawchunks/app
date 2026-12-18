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
import { DRUM_OUT_BUS_MAP, encodeDrumVoice } from '@/lib/daw/host';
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
export type DrumKitId = '808' | '909' | 'acoustic';

export interface DrumVoiceState extends SequencerVoice {
  voiceId?: number;
  chokeGroup?: number; // 0 = OFF, 1..7
  rate?: DrumRateId; // non-destructive per-lane playback rate
  stepOffsetsMs?: number[]; // per-step micro-timing nudge (-40..+40 ms)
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

const DRUM_KITS: ReadonlyArray<{ id: DrumKitId; label: string }> = [
  { id: '808', label: '808' },
  { id: '909', label: '909' },
  { id: 'acoustic', label: 'ACOUSTIC' },
] as const;

const CHOKE_GROUP_OPTIONS = [0, 1, 2, 3, 4, 5, 6, 7] as const;
const MAX_OFFSET_MS = 40;
const VOICES_PER_BANK = 8;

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

function createEmptyVoices16(stepCount = DRUM_STEPS): DrumVoiceState[] {
  return DRUM_KIT_16.map((spec) => ({
    voiceId: spec.voiceId,
    name: spec.name,
    steps: new Array<boolean>(stepCount).fill(false),
    velocity: new Array<number>(stepCount).fill(spec.defaultVel),
    muted: false,
    volume: 1,
    chokeGroup: spec.defaultChoke,
    rate: '1x',
    stepOffsetsMs: new Array<number>(stepCount).fill(0),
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
  const stepLen = Math.max(
    DRUM_STEPS,
    ...(existing ?? []).map((v) => v.steps?.length ?? DRUM_STEPS),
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
    const steps = Array.from({ length: stepLen }, (_, s) => Boolean(raw.steps?.[s]));
    const velocity = Array.from({ length: stepLen }, (_, s) => {
      const v = raw.velocity?.[s];
      return typeof v === 'number' && Number.isFinite(v) ? Math.max(0.05, Math.min(1, v)) : spec.defaultVel;
    });
    const stepOffsetsMs = Array.from({ length: stepLen }, (_, s) => clampOffsetMs(ext.stepOffsetsMs?.[s]));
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
  const [subMode, setSubMode] = useState<'matrix' | 'pads' | 'euclid'>('matrix');
  const [activePadState, setActivePadState] = useState<{ voiceId: number; vel: number } | null>(null);
  const [euclidHits, setEuclidHits] = useState<number>(5);
  const [euclidRot, setEuclidRot] = useState<number>(0);
  const padTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const sequencerTrack =
    (track && isExplicitDrumTrack(track) ? track : null) ||
    tracks.find((t) => t.id === selectedTrackId && isPopulatedStoreDrumTrack(t)) ||
    tracks.find((t) => isPopulatedStoreDrumTrack(t));

  const drumDevice = (sequencerTrack?.devices ?? []).find((d) => d.kind === 'drums') ?? null;
  const kitRaw = drumDevice?.params?.kit;
  const kit: DrumKitId =
    kitRaw === '808' || kitRaw === '909' || kitRaw === 'acoustic' ? kitRaw : '909';
  const punch = typeof drumDevice?.params?.punch === 'number' ? drumDevice.params.punch : 0.6;
  const tone = typeof drumDevice?.params?.tone === 'number' ? drumDevice.params.tone : 0.5;
  const swing = typeof drumDevice?.params?.swing === 'number' ? drumDevice.params.swing : 0;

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
        {(['matrix', 'pads', 'euclid'] as const).map((m) => (
          <Tooltip
            key={m}
            title={m === 'matrix' ? '16-Voice Matrix' : m === 'pads' ? '16 Velocity Pads' : 'Euclidean Rhythm'}
            description={
              m === 'matrix'
                ? 'Program all 16 voices with choke groups, micro-timing, and non-destructive poly-rate'
                : m === 'pads'
                  ? 'Tap top (hard) to bottom (soft) to play all 16 distinct voices'
                  : 'Generate evenly distributed rhythmic patterns'
            }
          >
            <button
              type="button"
              className={`wb-btn-xs ${subMode === m ? 'is-cyan' : ''}`}
              onClick={() => setSubMode(m)}
            >
              {m === 'matrix' ? '16-STEP' : m === 'pads' ? '16 PADS' : 'EUCLID'}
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

                  return (
                    <Tooltip
                      key={stepIdx}
                      title={`${spec.label} · Step ${stepIdx + 1}${offsetMs !== 0 ? ` (${offsetMs > 0 ? `+${offsetMs}` : offsetMs}ms)` : ''}`}
                      description={isActive ? 'Click to clear hit' : 'Click to add hit'}
                    >
                      <button
                        type="button"
                        className={`sequencer-step-pad ${isActive ? 'active' : ''} ${isMeasureStart ? 'measure-start' : ''} ${isAlternatingMeasure ? 'alt-measure' : ''} ${isCurrent || isCursor ? 'playhead-active' : ''}`}
                        onClick={() => handleStepClick(voiceIdx, stepIdx)}
                        aria-pressed={isActive}
                        aria-label={`${spec.name} step ${stepIdx + 1}`}
                      >
                        <div
                          className="sequencer-pad-led"
                          style={
                            isActive
                              ? {
                                  opacity: Math.max(0.35, voice.velocity[stepIdx] ?? spec.defaultVel),
                                  transform:
                                    offsetMs !== 0
                                      ? `translateX(${Math.round((offsetMs / MAX_OFFSET_MS) * 4)}px)`
                                      : undefined,
                                }
                              : undefined
                          }
                        />
                        {offsetMs !== 0 && isActive && <span className="wb-step-nudge-dot" aria-hidden="true" />}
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
      <div className="daw-instrument-modal-body">
        <InstrumentModalTabs active="drums" />
        {renderToolbar(false, true)}
        {renderGrooveStrip()}
        {subMode === 'matrix' ? renderMatrixBody() : subMode === 'pads' ? render16Pads() : renderEuclidRing()}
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
