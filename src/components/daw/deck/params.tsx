import React, { useEffect, useMemo, useState } from 'react';
import { ArrowUp, ChevronLeft, ChevronRight, ExternalLink, Mic2, Plus, Sparkles } from 'lucide-react';
import {
  useOptions,
  type Choice,
  type DurationPresetOption,
  type Options,
  type QualityTier,
  type QualityTierOption,
  type SeparatorModeOption,
} from '@/hooks/use-options';
import { useMobile } from '@/hooks/use-viewport';
import { voiceReady } from '@/hooks/use-voices';
import { Modal } from '@/components/ui/modal';
import { Button } from '@/components/ui/button';
import { Slider } from '@/components/ui/slider';
import { Tooltip } from '@/components/ui/tooltip';
import { taskLabel } from '@/lib/daw/takes';
import { isSeparableExtract } from '@/lib/daw/pricing';
import { useDawStore } from '@/lib/daw/store';
import type { DAWTrack, Spatial } from '@/lib/daw/types';
import { duration as formatDuration } from '@/lib/format';
import type { RemixMode, SpacePreset, Task, Voice, VoiceDelivery } from '@/lib/schema';

export interface ExtendPreset {
  value: number;
  shortLabel: string;
  label: string;
}

export interface Summary {
  tag: string;
  value: string;
  shortVal: string;
  title: string;
}

export const SPACE_PRESET_COORDS: Readonly<Record<SpacePreset, Partial<Spatial>>> = {
  off: {
    enabled: false,
    binaural: false,
    mode: 'stereo',
    azimuth: 0,
    elevation: 0,
    distance: 1,
    spread: 0,
    roomSize: 0,
  },
  front: {
    enabled: true,
    binaural: true,
    mode: 'binaural',
    azimuth: 0,
    elevation: 0,
    distance: 1.0,
    spread: 0.25,
    roomSize: 0.14,
  },
  wide: {
    enabled: true,
    binaural: true,
    mode: 'binaural',
    azimuth: 0,
    elevation: 6,
    distance: 1.5,
    spread: 0.75,
    roomSize: 0.28,
  },
  close: {
    enabled: true,
    binaural: true,
    mode: 'binaural',
    azimuth: 0,
    elevation: 0,
    distance: 0.45,
    spread: 0.1,
    roomSize: 0.06,
  },
};

export const SIX_STEM_TARGETS = [
  { id: 'vocals', label: 'Vocals' },
  { id: 'drums', label: 'Drums' },
  { id: 'bass', label: 'Bass' },
  { id: 'guitar', label: 'Guitar' },
  { id: 'piano', label: 'Piano' },
  { id: 'other', label: 'Other' },
] as const;

export const DRUM_KIT_PIECES = [
  { id: 'kick', label: 'Kick' },
  { id: 'snare', label: 'Snare' },
  { id: 'toms', label: 'Toms' },
  { id: 'hihat', label: 'Hi-Hat' },
  { id: 'cymbals', label: 'Cymbals' },
] as const;

export function resolveMidiGuideTracks(tracks: readonly DAWTrack[]): DAWTrack[] {
  return tracks.filter((t) => {
    if (t.mounted === false) return false;
    if (Array.isArray(t.midiNotes) && t.midiNotes.length > 0) return true;
    if (Array.isArray(t.pianoRollNotes) && t.pianoRollNotes.length > 0) return true;
    if (Array.isArray(t.sequencerVoices) && t.sequencerVoices.some((v) => !v.muted && v.steps.some(Boolean))) {
      return true;
    }
    return false;
  });
}

export function resolveVoiceTargetTrackId(
  tracks: readonly DAWTrack[],
  selectedTrackId: string,
): string {
  const vocalTrack = tracks.find(
    (t) =>
      t.stemType === 'vocals' ||
      t.stemType === 'lead_vocals' ||
      t.name.toLowerCase().includes('vocal') ||
      t.name.trim().toUpperCase() === 'VOC',
  );
  if (vocalTrack) return vocalTrack.id;
  if (selectedTrackId && tracks.some((t) => t.id === selectedTrackId)) {
    return selectedTrackId;
  }
  return tracks[0]?.id ?? 'master';
}

export function taskSupportsVoice(task: Task, instrument: string): boolean {
  if (task === 'remix' || task === 'edit' || task === 'extend') return true;
  if (task === 'lego') {
    const clean = instrument.trim().toLowerCase();
    return clean === 'vocals' || clean === 'backing_vocals';
  }
  return false;
}

export interface ResolvedVoiceParams {
  voiceId: string;
  voiceMode: VoiceDelivery;
  resemblance: number;
  blend: number;
  pitch: 'auto' | number;
  harmony: boolean;
  space: SpacePreset;
  vibratoRate: number;
  vibratoDepth: number;
  fryCorrection: number;
}

export function resolveVoiceParams(
  parameters: Record<string, string | number | string[]>,
  voicePolicy?: Options['voices'],
): ResolvedVoiceParams {
  const voiceId = typeof parameters.voiceId === 'string' ? parameters.voiceId : '';
  const voiceMode: VoiceDelivery = parameters.voiceMode === 'trained' ? 'trained' : 'instant';
  const rDefault = voicePolicy?.parameters?.resemblance?.default ?? 0.7;
  const rMin = voicePolicy?.parameters?.resemblance?.min ?? 0;
  const rMax = voicePolicy?.parameters?.resemblance?.max ?? 1;
  const rawRes = Number(parameters.voiceCoverStrength);
  const resemblance = Number.isFinite(rawRes)
    ? Math.max(rMin, Math.min(rMax, rawRes))
    : rDefault;

  const bDefault = voicePolicy?.parameters?.blend?.default ?? 1;
  const bMin = voicePolicy?.parameters?.blend?.min ?? 0;
  const bMax = voicePolicy?.parameters?.blend?.max ?? 1;
  const rawBlend = Number(parameters.voiceBlend);
  const blend = Number.isFinite(rawBlend) ? Math.max(bMin, Math.min(bMax, rawBlend)) : bDefault;

  const pMin = voicePolicy?.parameters?.pitch?.min ?? -12;
  const pMax = voicePolicy?.parameters?.pitch?.max ?? 12;
  let pitch: 'auto' | number = 'auto';
  if (typeof parameters.voicePitch === 'number' && Number.isFinite(parameters.voicePitch)) {
    pitch = Math.max(pMin, Math.min(pMax, Math.round(parameters.voicePitch)));
  } else if (
    typeof parameters.voicePitch === 'string' &&
    parameters.voicePitch !== '' &&
    parameters.voicePitch !== 'auto'
  ) {
    const parsed = Number(parameters.voicePitch);
    if (Number.isFinite(parsed)) {
      pitch = Math.max(pMin, Math.min(pMax, Math.round(parsed)));
    }
  }

  const hDefault = voicePolicy?.parameters?.harmony?.default ?? true;
  const harmony =
    parameters.voiceHarmony === undefined
      ? hDefault
      : parameters.voiceHarmony !== 0 &&
        parameters.voiceHarmony !== '0' &&
        parameters.voiceHarmony !== 'false';

  const rawSpace = parameters.voiceSpace;
  const space: SpacePreset =
    rawSpace === 'front' || rawSpace === 'wide' || rawSpace === 'close' || rawSpace === 'off'
      ? rawSpace
      : 'off';

  const vrMin = voicePolicy?.parameters?.vibratoRate?.min ?? 0;
  const vrMax = voicePolicy?.parameters?.vibratoRate?.max ?? 12;
  const vrDefault = voicePolicy?.parameters?.vibratoRate?.default ?? 0;
  const rawVibRate = Number(parameters.vibratoRate);
  const vibratoRate = Number.isFinite(rawVibRate)
    ? Math.max(vrMin, Math.min(vrMax, Number(rawVibRate.toFixed(1))))
    : vrDefault;

  const vdMin = voicePolicy?.parameters?.vibratoDepth?.min ?? 0;
  const vdMax = voicePolicy?.parameters?.vibratoDepth?.max ?? 150;
  const vdDefault = voicePolicy?.parameters?.vibratoDepth?.default ?? 0;
  const rawVibDepth = Number(parameters.vibratoDepth);
  const vibratoDepth = Number.isFinite(rawVibDepth)
    ? Math.max(vdMin, Math.min(vdMax, Math.round(rawVibDepth)))
    : vdDefault;

  const fryMin = voicePolicy?.parameters?.fryRepair?.min ?? 0;
  const fryMax = voicePolicy?.parameters?.fryRepair?.max ?? 1;
  const fryDefault = voicePolicy?.parameters?.fryRepair?.default ?? 0;
  const rawFry = parameters.fryCorrection;
  let fryCorrection = fryDefault;
  if (rawFry === 'true') {
    fryCorrection = fryMax;
  } else if (rawFry === 'false') {
    fryCorrection = fryMin;
  } else {
    const parsedFry = Number(rawFry);
    if (Number.isFinite(parsedFry)) {
      fryCorrection = Math.max(fryMin, Math.min(fryMax, Number(parsedFry.toFixed(2))));
    }
  }

  return {
    voiceId,
    voiceMode,
    resemblance,
    blend,
    pitch,
    harmony,
    space,
    vibratoRate,
    vibratoDepth,
    fryCorrection,
  };
}

export function resolveQualityOptions(
  options: Options['editing'] | undefined,
  task: Task,
): Choice[] {
  const allModes = options?.qualities ?? options?.modes ?? [];
  const taskDef = options?.tasks?.find((t) => t.id === task);
  if (!taskDef || taskDef.modes.length === 0) return [];
  return taskDef.modes
    .map((id) => allModes.find((m) => m.id === id))
    .filter((m): m is Choice => Boolean(m));
}

export function deriveExtendPresets(
  currentDuration: number,
  bounds: { min: number; max: number } | undefined,
  _durationPresets?: readonly DurationPresetOption[],
  extendDeltas?: readonly number[],
): ExtendPreset[] {
  if (!bounds) return [];
  const baseDur = Math.max(bounds.min, Math.ceil(currentDuration || bounds.min));
  const maxDur = bounds.max;
  if (baseDur >= maxDur) return [];

  const deltas =
    Array.isArray(extendDeltas) && extendDeltas.length > 0 ? extendDeltas : [15, 30, 45, 60, 120];
  const candidates: ExtendPreset[] = [
    ...deltas.map((delta) => {
      const value = Math.min(maxDur, baseDur + delta);
      const actualAdded = Math.max(1, value - baseDur);
      return {
        value,
        shortLabel: `+${actualAdded}s`,
        label: `+${actualAdded}s (${formatDuration(value)})`,
      };
    }),
    {
      value: maxDur,
      shortLabel: 'Max',
      label: `Max (${formatDuration(maxDur)})`,
    },
  ];

  const deduped: ExtendPreset[] = [];
  for (const preset of candidates) {
    if (preset.value <= baseDur) continue;
    const existingIdx = deduped.findIndex((p) => p.value === preset.value);
    if (existingIdx === -1) {
      deduped.push(preset);
    } else if (preset.shortLabel === 'Max') {
      deduped[existingIdx] = preset;
    }
  }
  return deduped;
}

export function resolveEditIntensity(val0to1: number): {
  mode: 'conservative' | 'balanced' | 'aggressive';
  strength: number;
} {
  const clamped = Math.max(0, Math.min(1, Number(val0to1.toFixed(2))));
  if (clamped <= 0.02) return { mode: 'conservative', strength: 0 };
  if (clamped >= 0.98) return { mode: 'aggressive', strength: 1 };
  return { mode: 'balanced', strength: clamped };
}

export function resolveDeckLists(options: Options['editing'] | undefined) {
  const aiTasks = options?.tasks ?? [];
  const editPresets = options?.editPresets ?? [];
  const remixPresets = options?.remixPresets ?? [];
  const remixModes = options?.remixModes ?? [];
  const completePresets = options?.completePresets ?? [];
  const instrumentList = options?.parameters?.trackName?.options ?? options?.tracks ?? [];
  const trackClassesOptions = options?.parameters?.trackClasses?.options ?? instrumentList;
  const baseStems = options?.stems ?? [];
  const seenStems = new Set(baseStems.map((s) => s.id));
  const stemList = [...baseStems, ...instrumentList.filter((t) => !seenStems.has(t.id))];
  const qualityTiers: QualityTierOption[] = options?.qualityTiers ?? [];
  const separatorModes: SeparatorModeOption[] = options?.separatorModes ?? [];
  const takesMin = Math.max(1, Math.min(2, options?.takes?.min ?? 1));
  const takesMax = Math.max(takesMin, Math.min(2, options?.takes?.max ?? 2));
  const takeCounts = Array.from(
    { length: takesMax - takesMin + 1 },
    (_, i) => takesMin + i,
  );
  const extendDeltas = options?.extendDeltas ?? [];
  return {
    aiTasks,
    editPresets,
    remixPresets,
    remixModes,
    completePresets,
    instrumentList,
    trackClassesOptions,
    stemList,
    qualityTiers,
    separatorModes,
    takeCounts,
    extendDeltas,
  };
}

export interface ParamsProps {
  isOpen: boolean;
  onClose: () => void;
  options?: Options['editing'];
  durationPresets?: readonly DurationPresetOption[];
  parameters: Record<string, string | number | string[]>;
  onParametersChange: (values: Record<string, string | number | string[]>) => void;
  task: Task;
  onSelectTask?: (task: Task) => void;
  selectedQuality: string;
  onQualityChange: (quality: string) => void;
  editMode: 'conservative' | 'balanced' | 'aggressive';
  onEditModeChange: (mode: 'conservative' | 'balanced' | 'aggressive') => void;
  editStrength: number;
  onEditStrengthChange: (strength: number) => void;
  instrument: string;
  onSelectInstrument: (instrument: string) => void;
  remixStrength: number;
  onRemixStrengthChange: (strength: number) => void;
  remixMode: RemixMode;
  onRemixModeChange: (mode: RemixMode) => void;
  targetDuration: number;
  onTargetDurationChange: (dur: number) => void;
  stemType: string;
  onStemTypeChange: (type: string) => void;
  completePreset: string;
  onCompletePresetChange: (presetId: string) => void;
  songDuration: number;
  contextChipText: string;
  activeSummary: Summary;
  filterDescription: string;
  voices?: Voice[];
  dynamicCredits?: number | null;
  onOpenVoiceModal?: () => void;
  onApplySpace?: (preset: SpacePreset) => void;
  onOpenStage?: () => void;
  onExecute: () => void;
}

export const ParamsModal: React.FC<ParamsProps> = ({
  isOpen,
  onClose,
  options: optionsProp,
  durationPresets: durationPresetsProp,
  parameters,
  onParametersChange,
  task,
  onSelectTask,
  selectedQuality,
  onQualityChange,
  editMode,
  onEditModeChange,
  editStrength,
  onEditStrengthChange,
  instrument,
  onSelectInstrument,
  remixStrength,
  onRemixStrengthChange,
  remixMode,
  onRemixModeChange,
  targetDuration,
  onTargetDurationChange,
  stemType,
  onStemTypeChange,
  completePreset,
  onCompletePresetChange,
  songDuration,
  contextChipText,
  activeSummary,
  filterDescription,
  voices = [],
  dynamicCredits = null,
  onOpenVoiceModal,
  onApplySpace,
  onOpenStage,
  onExecute,
}) => {
  const { data: queryOptions } = useOptions();
  const isMobile = useMobile();
  const isVoiceSwapInit = task === 'remix' && remixMode === 'voice';
  const [modalTab, setModalTab] = useState<'core' | 'voice' | 'render'>(
    isVoiceSwapInit ? 'voice' : 'core',
  );
  const tracks = useDawStore((s) => s.tracks);
  const selectedTrackId = useDawStore((s) => s.selectedTrackId);
  const selection = useDawStore((s) => s.selection);
  const songScore = useDawStore((s) => s.songScore);
  const options = optionsProp ?? queryOptions?.editing;
  const voicePolicy = queryOptions?.voices;
  const durationPresets = durationPresetsProp ?? queryOptions?.generation?.durationPresets;

  const legoContextTrackIds = useMemo(() => {
    const raw = parameters.legoContextTrackIds;
    return Array.isArray(raw) ? raw.map(String).filter(Boolean) : [];
  }, [parameters.legoContextTrackIds]);

  const contextTrackCandidates = useMemo(
    () => tracks.filter((t) => t.id !== 'master' && t.id !== selectedTrackId && t.mounted !== false),
    [tracks, selectedTrackId],
  );
  const midiGuideTracks = useMemo(() => resolveMidiGuideTracks(tracks), [tracks]);
  const selectedMidiGuideId = typeof parameters.midiGuideTrackId === 'string' ? parameters.midiGuideTrackId : '';
  const useScoreSections = parameters.useScoreSections === 1 || parameters.useScoreSections === '1';
  const scoreSectionCount = songScore?.sections?.length ?? 0;

  const mimoPasses: 1 | 2 | 3 =
    Number(parameters.mimoPasses) === 3 ? 3 : Number(parameters.mimoPasses) === 2 ? 2 : 1;

  const [ctxPage, setCtxPage] = useState(0);
  const ctxPerPage = 4;
  const ctxPageCount = Math.max(1, Math.ceil(contextTrackCandidates.length / ctxPerPage));
  const safeCtxPage = Math.max(0, Math.min(ctxPage, ctxPageCount - 1));
  const visibleContextTracks = useMemo(
    () => contextTrackCandidates.slice(safeCtxPage * ctxPerPage, (safeCtxPage + 1) * ctxPerPage),
    [contextTrackCandidates, safeCtxPage],
  );

  const [midiPage, setMidiPage] = useState(0);
  const midiPerPage = 4;
  const midiPageCount = Math.max(1, Math.ceil(midiGuideTracks.length / midiPerPage));
  const safeMidiPage = Math.max(0, Math.min(midiPage, midiPageCount - 1));
  const visibleMidiGuideTracks = useMemo(
    () => midiGuideTracks.slice(safeMidiPage * midiPerPage, (safeMidiPage + 1) * midiPerPage),
    [midiGuideTracks, safeMidiPage],
  );

  const seedStr = parameters.seed !== undefined && parameters.seed !== '' ? String(parameters.seed) : '';

  const {
    editPresets,
    remixPresets,
    remixModes,
    completePresets,
    instrumentList,
    trackClassesOptions,
    qualityTiers,
    separatorModes,
    takeCounts,
    extendDeltas,
  } = useMemo(() => resolveDeckLists(options), [options]);

  const qualityOptions = useMemo(
    () => resolveQualityOptions(options, task),
    [options, task],
  );

  const extendPresets = useMemo(
    () => deriveExtendPresets(songDuration, options?.duration, durationPresets, extendDeltas),
    [songDuration, options?.duration, durationPresets, extendDeltas],
  );

  const voiceParams = useMemo(
    () => resolveVoiceParams(parameters, voicePolicy),
    [parameters, voicePolicy],
  );
  const readyVoices = useMemo(
    () => voices.filter((v) => voiceReady(v, 'instant') || voiceReady(v, 'trained')),
    [voices],
  );
  const selectedVoice = useMemo(
    () => readyVoices.find((v) => v.id === voiceParams.voiceId) ?? null,
    [readyVoices, voiceParams.voiceId],
  );
  const showVoiceControls = taskSupportsVoice(task, instrument);
  const isVoiceSwap = task === 'remix' && remixMode === 'voice';
  const isSelectedHd = Boolean(selectedVoice && voiceReady(selectedVoice, 'trained'));
  const spacePresets = voicePolicy?.parameters?.spacePresets ?? [
    { id: 'off' as SpacePreset, label: 'OFF' },
    { id: 'front' as SpacePreset, label: 'FRONT' },
    { id: 'wide' as SpacePreset, label: 'WIDE' },
    { id: 'close' as SpacePreset, label: 'CLOSE' },
  ];
  const resSpec = voicePolicy?.parameters?.resemblance;
  const resLabel = resSpec?.label ?? 'Resemblance';
  const resMin = resSpec?.min ?? 0;
  const resMax = resSpec?.max ?? 1;
  const resStep = resSpec?.step ?? 0.05;
  const resDefault = resSpec?.default ?? 0.7;
  const blendSpec = voicePolicy?.parameters?.blend;
  const blendLabel = blendSpec?.label ?? 'Blend';
  const blendMin = blendSpec?.min ?? 0;
  const blendMax = blendSpec?.max ?? 1;
  const blendStep = blendSpec?.step ?? 0.05;
  const blendDefault = blendSpec?.default ?? 1;
  const pitchMin = voicePolicy?.parameters?.pitch?.min ?? -12;
  const pitchMax = voicePolicy?.parameters?.pitch?.max ?? 12;
  const pitchStep = voicePolicy?.parameters?.pitch?.step ?? 1;
  const vibRateSpec = voicePolicy?.parameters?.vibratoRate;
  const vibRateLabel = vibRateSpec?.label ?? 'Vibrato Rate';
  const vibRateMin = vibRateSpec?.min ?? 0;
  const vibRateMax = vibRateSpec?.max ?? 12;
  const vibRateStep = vibRateSpec?.step ?? 0.5;
  const vibRateDefault = vibRateSpec?.default ?? 0;
  const vibDepthSpec = voicePolicy?.parameters?.vibratoDepth;
  const vibDepthLabel = vibDepthSpec?.label ?? 'Vibrato Depth';
  const vibDepthMin = vibDepthSpec?.min ?? 0;
  const vibDepthMax = vibDepthSpec?.max ?? 150;
  const vibDepthStep = vibDepthSpec?.step ?? 5;
  const vibDepthDefault = vibDepthSpec?.default ?? 0;
  const frySpec = voicePolicy?.parameters?.fryRepair;
  const fryLabel = frySpec?.label ?? 'Fry Repair';
  const fryMin = frySpec?.min ?? 0;
  const fryMax = frySpec?.max ?? 1;
  const fryStep = frySpec?.step ?? 0.05;
  const fryDefault = frySpec?.default ?? 0;

  const durationBounds = options?.duration;
  const baseDur = durationBounds
    ? Math.max(durationBounds.min, Math.ceil(songDuration || durationBounds.min))
    : Math.max(1, Math.ceil(songDuration || 1));
  const minExtendDur = durationBounds
    ? Math.min(durationBounds.max, Math.max(durationBounds.min, baseDur + 1))
    : baseDur + 1;
  const maxExtendDur = durationBounds?.max ?? Math.max(minExtendDur, Math.round(targetDuration));
  const addedExtendSec = Math.max(0, Math.round(targetDuration - baseDur));
  const extendStepSec = durationBounds?.min ?? 5;

  const effectiveEditVal =
    editMode === 'conservative' ? 0 : editMode === 'aggressive' ? 1 : editStrength;
  const effectiveEditPct = Math.round(effectiveEditVal * 100);
  const closestEditPreset =
    editPresets.length > 0
      ? editPresets.reduce((prev, curr) =>
          Math.abs(curr.strength - effectiveEditVal) < Math.abs(prev.strength - effectiveEditVal)
            ? curr
            : prev,
        )
      : undefined;

  const handleEditIntensityChange = (val0to1: number) => {
    const next = resolveEditIntensity(val0to1);
    onEditModeChange(next.mode);
    onEditStrengthChange(next.strength);
  };

  const crossfadeParam = options?.parameters?.editCrossfadeSec;
  const crossfadeMin = crossfadeParam?.min ?? 0.02;
  const crossfadeMax = crossfadeParam?.max ?? 0.5;
  const crossfadeStep = crossfadeParam?.step ?? 0.01;
  const crossfadeDelta = Number((crossfadeStep * 2).toFixed(2));
  const rawCrossfade = Number(parameters.editCrossfadeSec);
  const editCrossfadeSec = Number.isFinite(rawCrossfade)
    ? Math.max(crossfadeMin, Math.min(crossfadeMax, rawCrossfade))
    : Math.max(crossfadeMin, Math.min(crossfadeMax, 0.05));

  const remixParam = options?.parameters?.remixStrength;
  const remixMin = remixParam?.min ?? 0.05;
  const remixMax = remixParam?.max ?? 1;
  const remixStep = remixParam?.step ?? 0.05;
  const remixStepPct = Math.round(remixStep * 100);
  const closestRemixPreset =
    remixPresets.length > 0
      ? remixPresets.reduce((prev, curr) =>
          Math.abs(curr.value - remixStrength) < Math.abs(prev.value - remixStrength) ? curr : prev,
        )
      : undefined;
  const sortedRemixPresets = useMemo(
    () => [...remixPresets].sort((a, b) => a.value - b.value),
    [remixPresets],
  );
  const activeRemixMode = remixModes.find((m) => m.id === remixMode) ?? remixModes[0];

  const activeInstrumentLabel =
    instrumentList.find((i) => i.id === instrument)?.label ?? instrument;
  const activeCompletePreset =
    completePresets.find((p) => p.id === completePreset) ?? completePresets[0];

  const currentTrackClasses = useMemo(() => {
    if (Array.isArray(parameters.trackClasses)) {
      return parameters.trackClasses.map((s) => s.trim()).filter(Boolean);
    }
    return String(parameters.trackClasses || activeCompletePreset?.classes || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }, [parameters.trackClasses, activeCompletePreset?.classes]);

  const qualityTier = (
    parameters.qualityTier === 'fast' ||
    parameters.qualityTier === 'balanced' ||
    parameters.qualityTier === 'master'
      ? parameters.qualityTier
      : selectedQuality === 'turbo'
        ? 'fast'
        : selectedQuality === 'sft'
          ? 'master'
          : 'balanced'
  ) as QualityTier;
  const separatorMode = String(parameters.separatorMode || separatorModes[0]?.id || '6stem');
  const activeSeparator =
    separatorModes.find((sep) => sep.id === separatorMode) ?? separatorModes[0] ?? null;
  const isIsolate6Stem = task === 'extract' && parameters.isolateMode === '6stem';
  const hasSubRegion = Boolean(selection && selection.end > selection.start);
  const isGenerativeExtract =
    task === 'extract' && !isIsolate6Stem && !isSeparableExtract({ stemType, hasSubRegion });
  const effectiveRenderTier: QualityTier = isGenerativeExtract
    ? qualityTier === 'master'
      ? 'master'
      : 'balanced'
    : qualityTier;
  const visibleQualityTiers = isGenerativeExtract
    ? qualityTiers.filter((t) => t.id !== 'fast')
    : qualityTiers;
  const showSeparatorRender = isIsolate6Stem && separatorModes.length > 0;
  const batchSize = Math.max(1, Math.min(2, Math.round(Number(parameters.batchSize) || 1)));
  const morphVal = Number.isFinite(Number(parameters.flowEditNMax))
    ? Math.max(0, Math.min(1, Number(parameters.flowEditNMax)))
    : 0.25;
  const varianceVal = Number.isFinite(Number(parameters.retakeVariance))
    ? Math.max(0, Math.min(1, Number(parameters.retakeVariance)))
    : 0.5;

  const qualityDescription = (tier: QualityTier, fallback: string) => {
    const genModes = queryOptions?.generation?.modes ?? [];
    if (tier === 'fast') return genModes.find((m) => m.id === 'turbo')?.description || fallback;
    if (tier === 'balanced') return fallback;
    if (tier === 'master') return genModes.find((m) => m.id === 'sft')?.description || fallback;
    return fallback;
  };

  const handleSelectQualityTier = (tier: QualityTier) => {
    onParametersChange({ ...parameters, qualityTier: tier });
    if (qualityOptions.length > 0) {
      const hasTurbo = qualityOptions.some((q) => q.id === 'turbo');
      const hasSft = qualityOptions.some((q) => q.id === 'sft');
      const hasBase = qualityOptions.some((q) => q.id === 'base');
      if (tier === 'fast' && hasTurbo) onQualityChange('turbo');
      else if (tier === 'master' && hasSft) onQualityChange('sft');
      else if (hasBase) onQualityChange('base');
      else onQualityChange(qualityOptions[0].id);
    }
  };

  const [voicePage, setVoicePage] = useState(0);
  const voicesPerPage = 6;
  const voicePageCount = Math.max(1, Math.ceil(readyVoices.length / voicesPerPage));
  const safeVoicePage = Math.max(0, Math.min(voicePage, voicePageCount - 1));
  const visibleVoices = useMemo(
    () =>
      readyVoices.slice(
        safeVoicePage * voicesPerPage,
        (safeVoicePage + 1) * voicesPerPage,
      ),
    [readyVoices, safeVoicePage],
  );
  const showRenderTab = task !== 'extract' || showSeparatorRender || isGenerativeExtract;

  useEffect(() => {
    setModalTab(isVoiceSwap ? 'voice' : 'core');
  }, [task, isVoiceSwap, isOpen]);

  const activeModalTab: 'core' | 'voice' | 'render' =
    modalTab === 'voice' && !showVoiceControls
      ? 'core'
      : modalTab === 'render' && !showRenderTab
        ? 'core'
        : modalTab;

  const coreTabLabel =
    task === 'edit'
      ? 'INTENSITY'
      : task === 'remix'
        ? 'REMIX'
        : task === 'lego'
          ? 'LAYER'
          : task === 'extend'
            ? 'EXTEND'
            : task === 'complete'
              ? 'ARRANGE'
              : 'SPLIT';

  const coreTabMeta =
    task === 'edit'
      ? `${effectiveEditPct}%`
      : task === 'remix'
        ? isVoiceSwap
          ? 'VOICE'
          : `${Math.round(remixStrength * 100)}%`
        : task === 'lego'
          ? activeInstrumentLabel.toUpperCase()
          : task === 'extend'
            ? `+${addedExtendSec}S`
            : task === 'complete'
              ? (activeCompletePreset?.label ?? 'AUTO').toUpperCase()
              : isIsolate6Stem
                ? separatorMode.toUpperCase()
                : (stemType || 'ALL').toUpperCase();

  const renderTabMeta =
    showSeparatorRender
      ? (activeSeparator?.label ?? separatorMode).toUpperCase()
      : `${effectiveRenderTier.toUpperCase()} · ${batchSize}×`;

  const guideAnchor =
    task === 'lego'
      ? 'ai.layer-parameters'
      : task === 'complete'
        ? 'ai.accompany-parameters'
        : `ai.${task}-parameters`;

  return (
    <Modal
      guideOwner="ai"
      guideAnchor={guideAnchor}
      isOpen={isOpen}
      onClose={onClose}
      title={`Parameters · ${taskLabel(task)}`}
      size="md"
      className="c1-params-modal"
    >
      <div className="toolbox-param-modal">
        <div className="toolbox-param-modal-header">
          <div className="toolbox-param-modal-badges">
            <span className="toolbox-prompt-modal-badge">{contextChipText}</span>
            <span className="toolbox-param-modal-current">
              {activeSummary.tag}: {activeSummary.value}
            </span>
            {isMobile && task !== 'extract' && onSelectTask && (
              <button
                type="button"
                className="toolbox-param-chip"
                onClick={() => {
                  onSelectTask('extract');
                  onStemTypeChange('all');
                  onParametersChange({
                    ...parameters,
                    isolateMode: '6stem',
                    separatorMode: '6stem',
                  });
                  setModalTab('core');
                }}
              >
                <Sparkles size={11} aria-hidden="true" />
                <span>ISOLATE 6-STEM</span>
              </button>
            )}
          </div>
          {(showVoiceControls || showRenderTab) && (
            <div className="toolbox-param-tabs" role="tablist" aria-label="Parameter sections">
              <button
                type="button"
                role="tab"
                aria-selected={activeModalTab === 'core'}
                className={`toolbox-param-tab ${activeModalTab === 'core' ? 'active' : ''}`}
                onClick={() => setModalTab('core')}
              >
                <span>{coreTabLabel}</span>
                <span className="toolbox-param-tab-meta">{coreTabMeta}</span>
              </button>
              {showVoiceControls && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeModalTab === 'voice'}
                  className={`toolbox-param-tab ${activeModalTab === 'voice' ? 'active' : ''}`}
                  onClick={() => setModalTab('voice')}
                >
                  <span>VOICE</span>
                  <span className="toolbox-param-tab-meta">
                    {selectedVoice ? selectedVoice.name.toUpperCase() : 'DEFAULT'}
                  </span>
                </button>
              )}
              {showRenderTab && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeModalTab === 'render'}
                  className={`toolbox-param-tab ${activeModalTab === 'render' ? 'active' : ''}`}
                  onClick={() => setModalTab('render')}
                >
                  <span>{task === 'extract' ? 'SEPARATOR' : 'RENDER'}</span>
                  <span className="toolbox-param-tab-meta">{renderTabMeta}</span>
                </button>
              )}
            </div>
          )}
          {filterDescription && task !== 'edit' && task !== 'remix' && (
            <p className="toolbox-param-modal-desc">{filterDescription}</p>
          )}
        </div>

        {activeModalTab === 'core' && task === 'edit' && (
          <>
            <div className="toolbox-param-section">
              <div className="toolbox-param-section-head">
                <span className="daw-field-label">EDIT INTENSITY</span>
                <span className="toolbox-param-readout-tag">
                  {(closestEditPreset?.shortLabel ?? 'Custom').toUpperCase()} · {effectiveEditPct}%
                </span>
              </div>
              {editPresets.length > 0 && (
                <>
                  <div className="toolbox-param-pill-strip cols-5" role="group" aria-label="Intensity presets">
                    {editPresets.map((preset) => {
                      const isSelected = closestEditPreset?.id === preset.id;
                      return (
                        <Tooltip key={preset.id} title={preset.label} description={preset.desc}>
                          <button
                            type="button"
                            className={`toolbox-param-pill-btn ${isSelected ? 'active' : ''}`}
                            aria-pressed={isSelected}
                            onClick={() => handleEditIntensityChange(preset.strength)}
                          >
                            <span className="preset-btn-title">{preset.shortLabel}</span>
                            <span className="preset-btn-val">{Math.round(preset.strength * 100)}%</span>
                          </button>
                        </Tooltip>
                      );
                    })}
                  </div>
                  {closestEditPreset?.desc && (
                    <p className="toolbox-param-preset-desc">{closestEditPreset.desc}</p>
                  )}
                </>
              )}
              <div className="toolbox-param-slider-row">
                <Tooltip title="Decrease intensity" description="Reduce edit intensity by 5%">
                  <button
                    type="button"
                    className="toolbox-param-step-btn"
                    onClick={() => handleEditIntensityChange(effectiveEditVal - 0.05)}
                  >
                    -5%
                  </button>
                </Tooltip>
                <Slider
                  min={0}
                  max={1}
                  step={0.01}
                  value={effectiveEditVal}
                  defaultValue={editPresets[Math.floor(editPresets.length / 2)]?.strength}
                  onChange={handleEditIntensityChange}
                />
                <Tooltip title="Increase intensity" description="Increase edit intensity by 5%">
                  <button
                    type="button"
                    className="toolbox-param-step-btn"
                    onClick={() => handleEditIntensityChange(effectiveEditVal + 0.05)}
                  >
                    +5%
                  </button>
                </Tooltip>
              </div>
            </div>

            {crossfadeParam && (
              <div className="toolbox-param-section">
                <div className="toolbox-param-section-head">
                  <span className="daw-field-label">{crossfadeParam.label.toUpperCase()}</span>
                  <span className="toolbox-param-readout-val">
                    {editCrossfadeSec.toFixed(2)}s
                  </span>
                </div>
                <div className="toolbox-param-slider-row">
                  <Tooltip
                    title={`Shorter ${crossfadeParam.label.toLowerCase()}`}
                    description={`Decrease seam transition by ${crossfadeDelta}s`}
                  >
                    <button
                      type="button"
                      className="toolbox-param-step-btn"
                      onClick={() =>
                        onParametersChange({
                          ...parameters,
                          editCrossfadeSec: Math.max(
                            crossfadeMin,
                            Number((editCrossfadeSec - crossfadeDelta).toFixed(2)),
                          ),
                        })
                      }
                    >
                      -{crossfadeDelta}s
                    </button>
                  </Tooltip>
                  <Slider
                    min={crossfadeMin}
                    max={crossfadeMax}
                    step={crossfadeStep}
                    value={editCrossfadeSec}
                    onChange={(val) =>
                      onParametersChange({
                        ...parameters,
                        editCrossfadeSec: Number(val.toFixed(2)),
                      })
                    }
                  />
                  <Tooltip
                    title={`Longer ${crossfadeParam.label.toLowerCase()}`}
                    description={`Increase seam transition by ${crossfadeDelta}s`}
                  >
                    <button
                      type="button"
                      className="toolbox-param-step-btn"
                      onClick={() =>
                        onParametersChange({
                          ...parameters,
                          editCrossfadeSec: Math.min(
                            crossfadeMax,
                            Number((editCrossfadeSec + crossfadeDelta).toFixed(2)),
                          ),
                        })
                      }
                    >
                      +{crossfadeDelta}s
                    </button>
                  </Tooltip>
                </div>
              </div>
            )}
          </>
        )}

        {activeModalTab === 'core' && task === 'lego' && (
          <div className="toolbox-param-section">
            <div className="toolbox-param-section-head">
              <span className="daw-field-label">PRESELECT INSTRUMENT LAYER</span>
              <span className="toolbox-param-readout-tag">{activeInstrumentLabel.toUpperCase()}</span>
            </div>
            <div className="toolbox-param-presets-grid cols-4">
              {instrumentList.map((inst) => {
                const isSelected = instrument === inst.id;
                return (
                  <Tooltip
                    key={inst.id}
                    title={inst.label}
                    description={`Generate a new ${inst.label.toLowerCase()} layer locked to your arrangement`}
                  >
                    <button
                      type="button"
                      className={`toolbox-param-preset-btn compact ${isSelected ? 'active' : ''}`}
                      onClick={() => onSelectInstrument(inst.id)}
                    >
                      <span className="preset-btn-title">{inst.label}</span>
                    </button>
                  </Tooltip>
                );
              })}
            </div>
          </div>
        )}

        {activeModalTab === 'core' && task === 'extend' && (
          <div className="toolbox-param-section">
            <div className="toolbox-param-section-head">
              <span className="daw-field-label">EXTENSION TARGET</span>
              <span className="toolbox-param-readout-tag">
                +{addedExtendSec}S · {formatDuration(targetDuration)}
              </span>
            </div>
            {extendPresets.length > 0 && (
              <div className="toolbox-param-pill-strip cols-3" role="group" aria-label="Extension length presets">
                {extendPresets.map((preset) => {
                  const isSelected = Math.abs(Math.round(targetDuration) - preset.value) <= 2;
                  return (
                    <Tooltip
                      key={preset.value}
                      title={preset.label}
                      description={`Extend arrangement to ${formatDuration(preset.value)} total duration`}
                    >
                      <button
                        type="button"
                        className={`toolbox-param-pill-btn ${isSelected ? 'active' : ''}`}
                        aria-pressed={isSelected}
                        onClick={() => onTargetDurationChange(preset.value)}
                      >
                        <span className="preset-btn-title">{preset.shortLabel}</span>
                        <span className="preset-btn-val">{formatDuration(preset.value)}</span>
                      </button>
                    </Tooltip>
                  );
                })}
              </div>
            )}
            <div className="toolbox-param-slider-row">
              <Tooltip title="Shorten target" description={`Decrease target duration by ${extendStepSec}s`}>
                <button
                  type="button"
                  className="toolbox-param-step-btn"
                  onClick={() =>
                    onTargetDurationChange(
                      Math.max(minExtendDur, Math.round(targetDuration) - extendStepSec),
                    )
                  }
                >
                  -{extendStepSec}s
                </button>
              </Tooltip>
              <Slider
                min={minExtendDur}
                max={maxExtendDur}
                step={1}
                value={Math.max(minExtendDur, Math.min(maxExtendDur, Math.round(targetDuration)))}
                onChange={(val) => onTargetDurationChange(Math.round(val))}
              />
              <Tooltip title="Extend target" description={`Increase target duration by ${extendStepSec}s`}>
                <button
                  type="button"
                  className="toolbox-param-step-btn"
                  onClick={() =>
                    onTargetDurationChange(
                      Math.min(maxExtendDur, Math.round(targetDuration) + extendStepSec),
                    )
                  }
                >
                  +{extendStepSec}s
                </button>
              </Tooltip>
            </div>
            <div className="toolbox-param-scale-labels">
              <span>Min: {formatDuration(minExtendDur)}</span>
              <span>Source: {formatDuration(baseDur)}</span>
              <span>Max: {formatDuration(maxExtendDur)}</span>
            </div>
          </div>
        )}

        {activeModalTab === 'core' && task === 'complete' && (
          <>
            {completePresets.length > 0 && (
              <div className="toolbox-param-section">
                <div className="toolbox-param-section-head">
                  <span className="daw-field-label">PRESELECT ARRANGEMENT FOCUS</span>
                  <span className="toolbox-param-readout-tag">
                    {(activeCompletePreset?.label ?? '').toUpperCase()}
                  </span>
                </div>
                <div className="toolbox-param-presets-grid cols-3">
                  {completePresets.map((preset) => {
                    const isSelected = activeCompletePreset?.id === preset.id;
                    return (
                      <Tooltip key={preset.id} title={preset.label} description={preset.desc || preset.classes}>
                        <button
                          type="button"
                          className={`toolbox-param-preset-btn ${isSelected ? 'active' : ''}`}
                          onClick={() => {
                            onCompletePresetChange(preset.id);
                            onParametersChange({ ...parameters, trackClasses: preset.classes });
                          }}
                        >
                          <span className="preset-btn-title">{preset.label}</span>
                          <span className="preset-btn-sub">{preset.classes}</span>
                        </button>
                      </Tooltip>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="toolbox-param-section">
              <div className="toolbox-param-section-head">
                <span className="daw-field-label">ACTIVE TRACKS</span>
                <span className="toolbox-param-readout-val">{currentTrackClasses.join(', ')}</span>
              </div>
              <div className="toolbox-param-chip-list">
                {trackClassesOptions.map((inst) => {
                  const isIncluded = currentTrackClasses.includes(inst.id);
                  return (
                    <Tooltip
                      key={inst.id}
                      title={inst.label}
                      description={
                        isIncluded
                          ? `Remove ${inst.label.toLowerCase()} from accompaniment`
                          : `Include ${inst.label.toLowerCase()} in accompaniment`
                      }
                    >
                      <button
                        type="button"
                        className={`toolbox-param-chip ${isIncluded ? 'active' : ''}`}
                        onClick={() => {
                          const next = isIncluded
                            ? currentTrackClasses.filter((c) => c !== inst.id)
                            : [...currentTrackClasses, inst.id];
                          if (next.length > 0) {
                            onParametersChange({ ...parameters, trackClasses: next.join(', ') });
                          }
                        }}
                      >
                        {isIncluded ? '✓ ' : '+ '}
                        {inst.label}
                      </button>
                    </Tooltip>
                  );
                })}
              </div>
            </div>
          </>
        )}

        {activeModalTab === 'core' && task === 'remix' && (
          <>
            {remixModes.length > 0 && (
              <div className="toolbox-param-section">
                <div className="toolbox-param-section-head">
                  <span className="daw-field-label">REMIX MODE</span>
                  <span className="toolbox-param-readout-tag">
                    {(activeRemixMode?.label ?? remixMode).toUpperCase()}
                  </span>
                </div>
                <div className="toolbox-param-chip-list">
                  {remixModes.map((mode) => (
                    <Tooltip key={mode.id} title={mode.label} description={mode.desc}>
                      <button
                        type="button"
                        className={`toolbox-param-chip ${remixMode === mode.id ? 'active' : ''}`}
                        onClick={() => onRemixModeChange(mode.id)}
                      >
                        {mode.label}
                      </button>
                    </Tooltip>
                  ))}
                </div>
              </div>
            )}

            {!isVoiceSwap && (
              <div className="toolbox-param-section">
                <div className="toolbox-param-section-head">
                  <span className="daw-field-label">
                    {(remixParam?.label ?? 'Source preservation').toUpperCase()}
                  </span>
                  <span className="toolbox-param-readout-tag">
                    {(closestRemixPreset?.shortLabel ?? 'Custom').toUpperCase()} · {Math.round(remixStrength * 100)}%
                  </span>
                </div>
                {remixPresets.length > 0 && (
                  <>
                    <div className="toolbox-param-pill-strip cols-4" role="group" aria-label="Remix profiles">
                      {remixPresets.map((preset) => {
                        const isSelected = closestRemixPreset?.value === preset.value;
                        return (
                          <Tooltip key={preset.value} title={preset.label} description={preset.desc}>
                            <button
                              type="button"
                              className={`toolbox-param-pill-btn ${isSelected ? 'active' : ''}`}
                              aria-pressed={isSelected}
                              onClick={() => onRemixStrengthChange(preset.value)}
                            >
                              <span className="preset-btn-title">{preset.shortLabel}</span>
                              <span className="preset-btn-val">{Math.round(preset.value * 100)}%</span>
                            </button>
                          </Tooltip>
                        );
                      })}
                    </div>
                    {closestRemixPreset?.desc && (
                      <p className="toolbox-param-preset-desc">{closestRemixPreset.desc}</p>
                    )}
                  </>
                )}
                <div className="toolbox-param-slider-row">
                  <Tooltip
                    title="Less preservation"
                    description={`Decrease source preservation by ${remixStepPct}%`}
                  >
                    <button
                      type="button"
                      className="toolbox-param-step-btn"
                      onClick={() =>
                        onRemixStrengthChange(
                          Math.max(remixMin, Number((remixStrength - remixStep).toFixed(2))),
                        )
                      }
                    >
                      -{remixStepPct}%
                    </button>
                  </Tooltip>
                  <Slider
                    min={remixMin}
                    max={remixMax}
                    step={0.01}
                    value={Math.max(remixMin, Math.min(remixMax, remixStrength))}
                    defaultValue={sortedRemixPresets[Math.floor(sortedRemixPresets.length / 2)]?.value}
                    onChange={(val) => onRemixStrengthChange(Number(val.toFixed(2)))}
                  />
                  <Tooltip
                    title="More preservation"
                    description={`Increase source preservation by ${remixStepPct}%`}
                  >
                    <button
                      type="button"
                      className="toolbox-param-step-btn"
                      onClick={() =>
                        onRemixStrengthChange(
                          Math.min(remixMax, Number((remixStrength + remixStep).toFixed(2))),
                        )
                      }
                    >
                      +{remixStepPct}%
                    </button>
                  </Tooltip>
                </div>
              </div>
            )}
          </>
        )}

        {activeModalTab === 'voice' && showVoiceControls && (
          <div className="toolbox-param-section">
            <div className="toolbox-param-section-head">
              <span className="daw-field-label">VOICE &amp; 3D SPACE</span>
              <div className="toolbox-param-modal-badges">
                {selectedVoice && (
                  <span className="toolbox-param-readout-tag">
                    {selectedVoice.name.toUpperCase()}
                  </span>
                )}
                {selectedVoice && (
                  <button
                    type="button"
                    className="toolbox-param-chip"
                    aria-label="Clear selected voice"
                    onClick={() => onParametersChange({ ...parameters, voiceId: '' })}
                  >
                    CLEAR
                  </button>
                )}
                {voicePageCount > 1 && (
                  <>
                    <button
                      type="button"
                      className="toolbox-param-chip"
                      disabled={safeVoicePage <= 0}
                      aria-label="Previous voices"
                      onClick={() => setVoicePage((p) => Math.max(0, p - 1))}
                    >
                      <ChevronLeft size={10} />
                    </button>
                    <span className="toolbox-param-readout-tag">
                      {safeVoicePage + 1}/{voicePageCount}
                    </span>
                    <button
                      type="button"
                      className="toolbox-param-chip"
                      disabled={safeVoicePage >= voicePageCount - 1}
                      aria-label="Next voices"
                      onClick={() => setVoicePage((p) => Math.min(voicePageCount - 1, p + 1))}
                    >
                      <ChevronRight size={10} />
                    </button>
                  </>
                )}
              </div>
            </div>

            <div className="toolbox-param-chip-list">
              {!isVoiceSwap && (
                <button
                  type="button"
                  className={`toolbox-param-chip ${!selectedVoice ? 'active' : ''}`}
                  onClick={() => onParametersChange({ ...parameters, voiceId: '' })}
                >
                  DEFAULT
                </button>
              )}
              {visibleVoices.map((v) => {
                const isHd = voiceReady(v, 'trained');
                const isSelected = selectedVoice?.id === v.id;
                return (
                  <button
                    key={v.id}
                    type="button"
                    aria-pressed={isSelected}
                    className={`toolbox-param-chip ${isSelected ? 'active' : ''}`}
                    onClick={() => {
                      if (isSelected) {
                        onParametersChange({ ...parameters, voiceId: '' });
                        return;
                      }
                      onParametersChange({
                        ...parameters,
                        voiceId: v.id,
                        voiceMode: isHd ? 'trained' : 'instant',
                      });
                    }}
                  >
                    <Mic2 size={10} />
                    <span>{v.name}</span>
                    {isHd && <span className="deck-voice-hd">HD</span>}
                  </button>
                );
              })}
              {onOpenVoiceModal && (
                <button
                  type="button"
                  className="toolbox-param-chip"
                  onClick={() => {
                    onClose();
                    onOpenVoiceModal();
                  }}
                >
                  <Plus size={10} />
                  <span>NEW</span>
                </button>
              )}
            </div>

            {selectedVoice && (
              <>
                <div className="toolbox-param-chip-list">
                  <button
                    type="button"
                    className={`toolbox-param-chip ${voiceParams.harmony ? 'active' : ''}`}
                    onClick={() =>
                      onParametersChange({
                        ...parameters,
                        voiceHarmony: voiceParams.harmony ? 0 : 1,
                      })
                    }
                  >
                    HARMONY {voiceParams.harmony ? 'ON' : 'OFF'}
                  </button>
                </div>

                {isSelectedHd && (
                  <div className="toolbox-param-slider-row">
                    <span className="daw-field-label">
                      {resLabel.toUpperCase()} {Math.round(voiceParams.resemblance * 100)}%
                    </span>
                    <Slider
                      min={resMin}
                      max={resMax}
                      step={resStep}
                      value={voiceParams.resemblance}
                      defaultValue={resDefault}
                      ariaLabel={resLabel}
                      ariaValueText={`${Math.round(voiceParams.resemblance * 100)} percent ${resLabel.toLowerCase()}`}
                      onChange={(val) =>
                        onParametersChange({
                          ...parameters,
                          voiceCoverStrength: Number(val.toFixed(2)),
                        })
                      }
                    />
                  </div>
                )}

                {isVoiceSwap && (
                  <div className="toolbox-param-slider-row">
                    <span className="daw-field-label">
                      {blendLabel.toUpperCase()} {Math.round(voiceParams.blend * 100)}%
                    </span>
                    <Slider
                      min={blendMin}
                      max={blendMax}
                      step={blendStep}
                      value={voiceParams.blend}
                      defaultValue={blendDefault}
                      ariaLabel={blendLabel}
                      ariaValueText={`${Math.round(voiceParams.blend * 100)} percent ${blendLabel.toLowerCase()}`}
                      onChange={(val) =>
                        onParametersChange({
                          ...parameters,
                          voiceBlend: Number(val.toFixed(2)),
                        })
                      }
                    />
                  </div>
                )}

                <div className="toolbox-param-slider-row">
                  <span className="daw-field-label">
                    PITCH{' '}
                    {voiceParams.pitch === 'auto'
                      ? 'AUTO'
                      : `${voiceParams.pitch > 0 ? '+' : ''}${voiceParams.pitch} ST`}
                  </span>
                  <button
                    type="button"
                    className="toolbox-param-step-btn"
                    onClick={() =>
                      onParametersChange({
                        ...parameters,
                        voicePitch:
                          voiceParams.pitch === 'auto'
                            ? 0
                            : Math.max(pitchMin, voiceParams.pitch - pitchStep),
                      })
                    }
                  >
                    −
                  </button>
                  <button
                    type="button"
                    className="toolbox-param-step-btn"
                    onClick={() =>
                      onParametersChange({
                        ...parameters,
                        voicePitch: voiceParams.pitch === 'auto' ? 0 : 'auto',
                      })
                    }
                  >
                    {voiceParams.pitch === 'auto' ? 'AUTO' : 'RESET'}
                  </button>
                  <button
                    type="button"
                    className="toolbox-param-step-btn"
                    onClick={() =>
                      onParametersChange({
                        ...parameters,
                        voicePitch:
                          voiceParams.pitch === 'auto'
                            ? 0
                            : Math.min(pitchMax, voiceParams.pitch + pitchStep),
                      })
                    }
                  >
                    +
                  </button>
                </div>

                {isVoiceSwap && (
                  <>
                    <div className="toolbox-param-slider-row">
                      <span className="daw-field-label">
                        {vibRateLabel.toUpperCase()} {voiceParams.vibratoRate > 0 ? `${voiceParams.vibratoRate.toFixed(1)} HZ` : 'AUTO'}
                      </span>
                      <Slider
                        min={vibRateMin}
                        max={vibRateMax}
                        step={vibRateStep}
                        value={voiceParams.vibratoRate}
                        defaultValue={vibRateDefault}
                        ariaLabel={vibRateLabel}
                        ariaValueText={
                          voiceParams.vibratoRate > 0
                            ? `${voiceParams.vibratoRate.toFixed(1)} hertz`
                            : 'Automatic'
                        }
                        onChange={(val) =>
                          onParametersChange({
                            ...parameters,
                            vibratoRate: Number(val.toFixed(1)),
                          })
                        }
                      />
                    </div>
                    <div className="toolbox-param-slider-row">
                      <span className="daw-field-label">
                        {vibDepthLabel.toUpperCase()} {voiceParams.vibratoDepth > 0 ? `${voiceParams.vibratoDepth} CT` : 'AUTO'}
                      </span>
                      <Slider
                        min={vibDepthMin}
                        max={vibDepthMax}
                        step={vibDepthStep}
                        value={voiceParams.vibratoDepth}
                        defaultValue={vibDepthDefault}
                        ariaLabel={vibDepthLabel}
                        ariaValueText={
                          voiceParams.vibratoDepth > 0
                            ? `${voiceParams.vibratoDepth} cents`
                            : 'Automatic'
                        }
                        onChange={(val) =>
                          onParametersChange({
                            ...parameters,
                            vibratoDepth: Math.round(val),
                          })
                        }
                      />
                    </div>
                    <div className="toolbox-param-slider-row">
                      <span className="daw-field-label">
                        {fryLabel.toUpperCase()} {Math.round(voiceParams.fryCorrection * 100)}%
                      </span>
                      <Slider
                        min={fryMin}
                        max={fryMax}
                        step={fryStep}
                        value={voiceParams.fryCorrection}
                        defaultValue={fryDefault}
                        ariaLabel={fryLabel}
                        ariaValueText={`${Math.round(voiceParams.fryCorrection * 100)} percent ${fryLabel.toLowerCase()}`}
                        onChange={(val) =>
                          onParametersChange({
                            ...parameters,
                            fryCorrection: Number(val.toFixed(2)),
                          })
                        }
                      />
                    </div>
                  </>
                )}
              </>
            )}

            {isVoiceSwap && (
              <div className="toolbox-param-chip-list">
                {spacePresets.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    className={`toolbox-param-chip ${voiceParams.space === preset.id ? 'active' : ''}`}
                    onClick={() => onApplySpace?.(preset.id)}
                  >
                    {preset.label}
                  </button>
                ))}
                {onOpenStage && (
                  <button
                    type="button"
                    className="toolbox-param-chip"
                    onClick={() => {
                      onClose();
                      onOpenStage();
                    }}
                  >
                    <span>STAGE</span>
                    <ExternalLink size={10} />
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {activeModalTab === 'core' && task === 'extract' && (
          <div className="toolbox-param-section">
            <div className="toolbox-param-section-head">
              <span className="daw-field-label">SEPARATION MODES</span>
              <span className="toolbox-param-readout-tag">
                {separatorMode === 'drum_kit'
                  ? `${DRUM_KIT_PIECES.map((p) => p.label).join(' · ')} + MIDI`
                  : separatorMode === 'debleed'
                    ? 'DE-BLEED'
                    : separatorMode === 'dereverb'
                      ? 'DE-REVERB'
                      : SIX_STEM_TARGETS.map((s) => s.label).join(' · ')}
              </span>
            </div>
            <div className="toolbox-param-chip-list">
              <button
                type="button"
                className={`toolbox-param-chip ${separatorMode === '6stem' ? 'active' : ''}`}
                aria-pressed={separatorMode === '6stem'}
                onClick={() => {
                  onStemTypeChange('all');
                  onParametersChange({
                    ...parameters,
                    isolateMode: '6stem',
                    separatorMode: '6stem',
                  });
                }}
              >
                6-Stem Split
              </button>
              <button
                type="button"
                className={`toolbox-param-chip ${separatorMode === 'drum_kit' ? 'active' : ''}`}
                aria-pressed={separatorMode === 'drum_kit'}
                onClick={() => {
                  onStemTypeChange('drums');
                  onParametersChange({
                    ...parameters,
                    isolateMode: '6stem',
                    separatorMode: 'drum_kit',
                  });
                }}
              >
                5-Piece Drum Kit
              </button>
              <button
                type="button"
                className={`toolbox-param-chip ${separatorMode === 'debleed' ? 'active' : ''}`}
                aria-pressed={separatorMode === 'debleed'}
                onClick={() =>
                  onParametersChange({ ...parameters, isolateMode: '6stem', separatorMode: 'debleed' })
                }
              >
                De-Bleed
              </button>
              <button
                type="button"
                className={`toolbox-param-chip ${separatorMode === 'dereverb' ? 'active' : ''}`}
                aria-pressed={separatorMode === 'dereverb'}
                onClick={() =>
                  onParametersChange({ ...parameters, isolateMode: '6stem', separatorMode: 'dereverb' })
                }
              >
                De-Reverb
              </button>
            </div>
            <div className="toolbox-param-chip-list">
              <span className="daw-field-label">PASSES</span>
              {([
                { count: 1, hint: 'Fast' },
                { count: 2, hint: 'Clean' },
                { count: 3, hint: 'Ultra' },
              ] as const).map(({ count, hint }) => (
                <button
                  key={count}
                  type="button"
                  className={`toolbox-param-chip ${mimoPasses === count ? 'active' : ''}`}
                  aria-pressed={mimoPasses === count}
                  onClick={() => onParametersChange({ ...parameters, mimoPasses: count })}
                >
                  {count} {hint}
                </button>
              ))}
            </div>
          </div>
        )}

        {activeModalTab === 'render' && showRenderTab && (
        <div className="toolbox-param-section">
          <div className="toolbox-param-section-head">
            <span className="daw-field-label">
              {showSeparatorRender ? 'SEPARATOR' : 'QUALITY & TAKES'}
            </span>
            <span className="toolbox-param-readout-tag">
              {showSeparatorRender
                ? (activeSeparator?.label ?? separatorMode).toUpperCase()
                : `${effectiveRenderTier.toUpperCase()} · ${batchSize} TAKE${batchSize > 1 ? 'S' : ''}`}
            </span>
          </div>
          {!showSeparatorRender && !isVoiceSwap && visibleQualityTiers.length > 0 && (
            <div className="toolbox-param-chip-list">
              {visibleQualityTiers.map((tier) => {
                const tierCredits = options?.tiers?.[tier.id]?.credits;
                return (
                  <Tooltip
                    key={tier.id}
                    title={`Quality: ${tier.label}${tierCredits ? ` (${tierCredits} CR/take)` : ''}`}
                    description={qualityDescription(tier.id, tier.desc)}
                  >
                    <button
                      type="button"
                      className={`toolbox-param-chip ${effectiveRenderTier === tier.id ? 'active' : ''}`}
                      onClick={() => handleSelectQualityTier(tier.id)}
                    >
                      <span>{tier.label}</span>
                      {typeof tierCredits === 'number' && (
                        <span className="deck-tier-cr-badge">{tierCredits}CR</span>
                      )}
                    </button>
                  </Tooltip>
                );
              })}
            </div>
          )}
          <div className="toolbox-param-chip-list">
            {showSeparatorRender
              ? separatorModes.map((sep) => {
                  const sepId = sep.id;
                  return (
                    <Tooltip key={sepId} title={sep.label} description={sep.desc}>
                      <button
                        type="button"
                        className={`toolbox-param-chip ${activeSeparator?.id === sep.id ? 'active' : ''}`}
                        aria-pressed={activeSeparator?.id === sep.id}
                        onClick={() => {
                          if (sepId === 'drum_kit') onStemTypeChange('drums');
                          onParametersChange({
                            ...parameters,
                            separatorMode: sepId,
                            isolateMode: '6stem',
                          });
                        }}
                      >
                        {sep.label}
                      </button>
                    </Tooltip>
                  );
                })
              : takeCounts.map((n) => (
                  <Tooltip
                    key={n}
                    title={`${n} Take${n > 1 ? 's' : ''}`}
                    description={`Generate ${n} variation${n > 1 ? 's' : ''} to audition and compare`}
                  >
                    <button
                      type="button"
                      className={`toolbox-param-chip ${batchSize === n ? 'active' : ''}`}
                      onClick={() => onParametersChange({ ...parameters, batchSize: n })}
                    >
                      {n} TAKE{n > 1 ? 'S' : ''}
                    </button>
                  </Tooltip>
                ))}
          </div>
          {(task === 'lego' || task === 'edit') && !isVoiceSwap && contextTrackCandidates.length > 0 && (
            <div className="toolbox-param-chip-list">
              <span className="daw-field-label">CONTEXT</span>
              {visibleContextTracks.map((ctxTrack) => {
                const active = legoContextTrackIds.includes(ctxTrack.id);
                return (
                  <button
                    key={ctxTrack.id}
                    type="button"
                    className={`toolbox-param-chip deck-ctx-chip ${active ? 'active' : ''}`}
                    aria-pressed={active}
                    onClick={() => {
                      const next = active
                        ? legoContextTrackIds.filter((id) => id !== ctxTrack.id)
                        : [...legoContextTrackIds, ctxTrack.id];
                      onParametersChange({ ...parameters, legoContextTrackIds: next });
                    }}
                  >
                    {active ? '✓ ' : '+ '}{ctxTrack.name}
                  </button>
                );
              })}
              {ctxPageCount > 1 && (
                <>
                  <button
                    type="button"
                    className="toolbox-param-chip"
                    disabled={safeCtxPage <= 0}
                    aria-label="Previous context tracks"
                    onClick={() => setCtxPage((p) => Math.max(0, p - 1))}
                  >
                    <ChevronLeft size={10} />
                  </button>
                  <button
                    type="button"
                    className="toolbox-param-chip"
                    disabled={safeCtxPage >= ctxPageCount - 1}
                    aria-label="Next context tracks"
                    onClick={() => setCtxPage((p) => Math.min(ctxPageCount - 1, p + 1))}
                  >
                    <ChevronRight size={10} />
                  </button>
                </>
              )}
            </div>
          )}
          {task !== 'extract' && !isVoiceSwap && (scoreSectionCount > 0 || midiGuideTracks.length > 0) && (
            <div className="toolbox-param-chip-list">
              {scoreSectionCount > 0 && (
                <button
                  type="button"
                  className={`toolbox-param-chip ${useScoreSections ? 'active' : ''}`}
                  aria-pressed={useScoreSections}
                  onClick={() =>
                    onParametersChange({ ...parameters, useScoreSections: useScoreSections ? 0 : 1 })
                  }
                >
                  Structure Plan ({scoreSectionCount})
                </button>
              )}
              {midiGuideTracks.length > 0 && (
                <>
                  <span className="daw-field-label">MIDI GUIDE</span>
                  {visibleMidiGuideTracks.map((mt) => {
                    const active = selectedMidiGuideId === mt.id;
                    return (
                      <button
                        key={mt.id}
                        type="button"
                        className={`toolbox-param-chip ${active ? 'active' : ''}`}
                        aria-pressed={active}
                        onClick={() =>
                          onParametersChange({
                            ...parameters,
                            midiGuideTrackId: active ? '' : mt.id,
                          })
                        }
                      >
                        {active ? '✓ ' : ''}{mt.name}
                      </button>
                    );
                  })}
                  {midiPageCount > 1 && (
                    <>
                      <button
                        type="button"
                        className="toolbox-param-chip"
                        disabled={safeMidiPage <= 0}
                        aria-label="Previous MIDI guide tracks"
                        onClick={() => setMidiPage((p) => Math.max(0, p - 1))}
                      >
                        <ChevronLeft size={10} />
                      </button>
                      <button
                        type="button"
                        className="toolbox-param-chip"
                        disabled={safeMidiPage >= midiPageCount - 1}
                        aria-label="Next MIDI guide tracks"
                        onClick={() => setMidiPage((p) => Math.min(midiPageCount - 1, p + 1))}
                      >
                        <ChevronRight size={10} />
                      </button>
                    </>
                  )}
                </>
              )}
            </div>
          )}
          {task !== 'extract' && !isVoiceSwap && (
            <div className="deck-seed-row">
              <span className="daw-field-label">SEED</span>
              <input
                type="number"
                aria-label="Deterministic generation seed"
                placeholder="Random"
                className="toolbox-param-input"
                min={0}
                max={999999}
                value={seedStr}
                onChange={(e) => {
                  const val = e.target.value.trim();
                  if (!val) {
                    const next = { ...parameters };
                    delete next.seed;
                    onParametersChange(next);
                  } else {
                    onParametersChange({ ...parameters, seed: Math.max(0, Math.round(Number(val) || 0)) });
                  }
                }}
              />
              <button
                type="button"
                className="toolbox-param-chip"
                onClick={() =>
                  onParametersChange({ ...parameters, seed: Math.floor(1000 + Math.random() * 9000) })
                }
              >
                ROLL
              </button>
              {seedStr && (
                <button
                  type="button"
                  className="toolbox-param-chip"
                  onClick={() => {
                    const next = { ...parameters };
                    delete next.seed;
                    onParametersChange(next);
                  }}
                >
                  AUTO
                </button>
              )}
            </div>
          )}
          {task === 'remix' && !isVoiceSwap && (
            <Tooltip
              title={`Morph · ${Math.round(morphVal * 100)}%`}
              description="Controls how smoothly remixed audio blends with the original structure"
            >
              <div className="toolbox-param-slider-row">
                <span className="daw-field-label">MORPH {Math.round(morphVal * 100)}%</span>
                <Slider
                  min={0}
                  max={1}
                  step={0.01}
                  value={morphVal}
                  defaultValue={0.25}
                  onChange={(val) =>
                    onParametersChange({ ...parameters, flowEditNMax: Number(val.toFixed(2)) })
                  }
                />
              </div>
            </Tooltip>
          )}
          {task !== 'extract' && !isVoiceSwap && (
            <Tooltip
              title={`Variance · ${Math.round(varianceVal * 100)}%`}
              description="Controls creative diversity across generated takes"
            >
              <div className="toolbox-param-slider-row">
                <span className="daw-field-label">VARIANCE {Math.round(varianceVal * 100)}%</span>
                <Slider
                  min={0}
                  max={1}
                  step={0.01}
                  value={varianceVal}
                  defaultValue={0.5}
                  onChange={(val) =>
                    onParametersChange({ ...parameters, retakeVariance: Number(val.toFixed(2)) })
                  }
                />
              </div>
            </Tooltip>
          )}
        </div>
        )}

        <div className="toolbox-param-modal-footer">
          <Button variant="ghost" size="sm" onClick={onClose}>
            DONE
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={!options}
            onClick={() => {
              onClose();
              onExecute();
            }}
          >
            <ArrowUp size={12} />
            <span>
              {`${isVoiceSwap ? 'SWAP VOICE' : taskLabel(task).toUpperCase()}${
                dynamicCredits !== null ? ` · ${dynamicCredits} CR` : ''
              }`}
            </span>
          </Button>
        </div>
      </div>
    </Modal>
  );
};
