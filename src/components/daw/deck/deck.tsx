import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  ArrowUp,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Diamond,
  ExternalLink,
  Layers,
  Maximize2,
  Mic2,
  Music,
  Music2,
  Shuffle,
  Sliders,
  Sparkles,
  Split,
  Undo2,
  X,
} from 'lucide-react';
import { prepareViews, useGuideOwner } from '@/components/guide/owners';
import { Modal } from '@/components/ui/modal';
import { Tooltip } from '@/components/ui/tooltip';
import { Picker as VoicePicker } from '@/components/voice/picker';
import {
  useOptions,
  type Options,
  type QualityTier,
  type SeparatorModeOption,
} from '@/hooks/use-options';
import { useMedia, useMobile } from '@/hooks/use-viewport';
import { voiceReady } from '@/hooks/use-voices';
import { sanitizeUiError } from '@/lib/api/errors';
import { dspHost } from '@/lib/daw/host';
import { useDawStore } from '@/lib/daw/store';
import { mounted, taskLabel } from '@/lib/daw/takes';
import type { RightTab } from '@/lib/daw/types';
import { clock, duration as formatShortTime } from '@/lib/format';
import type { RemixMode, Song, SpacePreset, Task, Voice } from '@/lib/schema';
import { isLyricsAlignmentDirty } from '../lyrics/align';
import { Canvas } from '../lyrics/canvas';
import type { LyricsPagerMeta } from '../lyrics/highlight';
import { LyricsSync } from '../lyrics/sync';
import { Assistant, type AssistantStatus } from './assistant';
import {
  DRUM_KIT_PIECES,
  SIX_STEM_TARGETS,
  SPACE_PRESET_COORDS,
  deriveExtendPresets,
  ParamsModal,
  resolveDeckLists,
  resolveEditIntensity,
  resolveMidiGuideTracks,
  resolveQualityOptions,
  resolveVoiceParams,
  resolveVoiceTargetTrackId,
  taskSupportsVoice,
  type Summary,
} from './params';
import { PromptModal } from './prompt';

export interface DeckProps {
  song?: Song;
  options?: Options['editing'];
  languages?: Options['generation']['languages'];
  optionsError?: string;
  parameters: Record<string, string | number | string[]>;
  onParametersChange: (values: Record<string, string | number | string[]>) => void;
  task: Task;
  onSelectTask: (task: Task) => void;
  prompt: string;
  onPromptChange: (prompt: string) => void;
  onExtractLyrics?: () => void;
  onAlignLyrics?: (customLyrics?: string) => void;
  selectedQuality: string;
  onQualityChange: (quality: string) => void;
  editMode: 'conservative' | 'balanced' | 'aggressive';
  onEditModeChange: (mode: 'conservative' | 'balanced' | 'aggressive') => void;
  editStrength: number;
  onEditStrengthChange: (strength: number) => void;
  instrument: string;
  onInstrumentChange: (instrument: string) => void;
  remixStrength: number;
  onRemixStrengthChange: (strength: number) => void;
  remixMode: RemixMode;
  onRemixModeChange: (mode: RemixMode) => void;
  targetDuration: number;
  onTargetDurationChange: (dur: number) => void;
  stemType: string;
  onStemTypeChange: (type: string) => void;
  voices?: Voice[];
  onOpenVoiceModal?: () => void;
  onOpenStage?: (trackId?: string) => void;
  onExecute: () => void;
  onCancelJob?: () => void;
  processing: boolean;
  progress?: number;
  selectedTrackId: string;
  activeBranch?: string;
  onClearSelection: () => void;
  onToggleLoop?: () => void;
  onUndo?: () => void;
  isFocusedMobile?: boolean;
  onFocusMobile?: () => void;
  promptInputRef?: React.RefObject<HTMLTextAreaElement | HTMLInputElement | null>;
  className?: string;
}

type SeparatorMode = 'pro-vocals' | 'hybrid' | 'standard' | '6stem' | 'drum_kit' | 'dereverb' | 'debleed';

const CANONICAL_OPS: ReadonlyArray<{
  id: Task;
  label: string;
  mobileLabel: string;
  icon: typeof Sparkles;
}> = [
    { id: 'edit', label: 'EDIT', mobileLabel: 'EDIT', icon: Sparkles },
    { id: 'lego', label: 'LAYER', mobileLabel: 'LAYER', icon: Layers },
    { id: 'extend', label: 'EXTEND', mobileLabel: 'EXTEND', icon: ArrowRight },
    { id: 'complete', label: 'ACCOMP', mobileLabel: 'ACCOMP', icon: Music2 },
    { id: 'remix', label: 'REMIX', mobileLabel: 'REMIX', icon: Shuffle },
    { id: 'extract', label: 'EXTRACT', mobileLabel: 'EXTRACT', icon: Split },
  ];

function formatMobileClock(sec: number): string {
  const safe = Math.max(0, Number.isFinite(sec) ? sec : 0);
  const m = Math.floor(safe / 60);
  const s = Math.floor(safe % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function resolveDynamicEditCredits(
  options: Options['editing'] | undefined,
  task: Task,
  qualityTier: QualityTier,
  selectedQuality: string,
  takesCount: number,
  separatorMode?: string,
): number | null {
  const taskOpt = options?.tasks?.find((t) => t.id === task);
  if (task === 'extract') {
    const mode = (separatorMode ?? '').trim().toLowerCase();
    const isSixStemOrKit = !mode || mode === '6stem' || mode === 'drum_kit';
    if (isSixStemOrKit) {
      return typeof taskOpt?.credits === 'number' && taskOpt.credits > 0 ? taskOpt.credits : null;
    }
    const standardIsolateCredits =
      options?.tiers?.fast?.credits ??
      options?.tasks?.find((t) => t.id === 'edit')?.credits ??
      taskOpt?.credits;
    return typeof standardIsolateCredits === 'number' && standardIsolateCredits > 0
      ? standardIsolateCredits
      : null;
  }
  const tierCredits = options?.tiers?.[qualityTier]?.credits;
  const modeOpt =
    options?.qualities?.find((q) => q.id === selectedQuality) ??
    options?.modes?.find((m) => m.id === selectedQuality);
  const unitCredits =
    typeof tierCredits === 'number' && tierCredits > 0
      ? tierCredits
      : typeof taskOpt?.credits === 'number' && taskOpt.credits > 0
        ? taskOpt.credits
        : typeof modeOpt?.credits === 'number' && modeOpt.credits > 0
          ? modeOpt.credits
          : null;
  if (unitCredits === null) return null;
  const mult = Math.max(1, Math.min(2, Math.round(takesCount || 1)));
  return unitCredits * mult;
}

export const Deck: React.FC<DeckProps> = ({
  options,
  languages,
  optionsError,
  parameters,
  onParametersChange,
  task,
  onSelectTask,
  prompt,
  onPromptChange,
  onExtractLyrics,
  onAlignLyrics,
  selectedQuality,
  onQualityChange,
  editMode,
  onEditModeChange,
  editStrength,
  onEditStrengthChange,
  instrument,
  onInstrumentChange,
  remixStrength,
  onRemixStrengthChange,
  remixMode,
  onRemixModeChange,
  targetDuration,
  onTargetDurationChange,
  stemType,
  onStemTypeChange,
  voices = [],
  onOpenVoiceModal,
  onOpenStage,
  onExecute,
  onCancelJob,
  processing,
  progress,
  selectedTrackId,
  activeBranch,
  onClearSelection,
  onToggleLoop,
  onUndo,
  onFocusMobile,
  promptInputRef,
  className = '',
}) => {
  const songId = useDawStore((s) => s.songId);
  const isMobile = useMobile();
  const canUndo = useDawStore((s) => s.past.length > 0);
  const tracks = useDawStore((s) => s.tracks);
  const songScore = useDawStore((s) => s.songScore);
  const selection = useDawStore((s) => s.selection);
  const songDuration = useDawStore((s) => s.duration);
  const bpm = useDawStore((s) => s.bpm);
  const timeSignature = useDawStore((s) => s.timeSignature);
  const takes = useDawStore((s) => s.takes);
  const lyrics = useDawStore((s) => s.lyrics ?? '');
  const vocalLanguage = useDawStore((s) => s.vocalLanguage);
  const isTranscribingLyrics = useDawStore((s) => s.isTranscribingLyrics);
  const lyricsAlignment = useDawStore((s) => s.lyricsAlignment ?? null);
  const isAligningLyrics = useDawStore((s) => s.isAligningLyrics);
  const activeRightTab = useDawStore((s) => s.activeRightTab);
  const setActiveRightTab = useDawStore((s) => s.setActiveRightTab);
  const updateTrackSpatial = useDawStore((s) => s.updateTrackSpatial);

  const { data: fullOptions } = useOptions();
  const durationPresets = fullOptions?.generation?.durationPresets;
  const voicePolicy = fullOptions?.voices;

  const [isPromptModalOpen, setIsPromptModalOpen] = useState(false);
  const [isParamModalOpen, setIsParamModalOpen] = useState(false);
  const [isLyricsModalOpen, setIsLyricsModalOpen] = useState(false);
  const [isLangModalOpen, setIsLangModalOpen] = useState(false);
  const [isVoiceMenuOpen, setIsVoiceMenuOpen] = useState(false);
  const voiceTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [completePreset, setCompletePreset] = useState('');
  const [stemPage, setStemPage] = useState(0);
  const [instPage, setInstPage] = useState(0);
  const [ctxPage, setCtxPage] = useState(0);
  const [editPresetPage, setEditPresetPage] = useState(0);
  const [extendPresetPage, setExtendPresetPage] = useState(0);
  const [completePresetPage, setCompletePresetPage] = useState(0);
  const [midiGuidePage, setMidiGuidePage] = useState(0);
  const [lyricsPagerMeta, setLyricsPagerMeta] = useState<LyricsPagerMeta | null>(null);
  const [assistantStatus, setAssistantStatus] = useState<AssistantStatus>({
    matched: false,
    deltaLufs: 0,
    previewSide: null,
    busy: false,
  });

  const mobileLyricsClockRef = useRef<HTMLSpanElement | null>(null);

  useEffect(() => {
    if (activeRightTab !== 'lyrics') return;
    const syncClock = (sec: number) => {
      if (mobileLyricsClockRef.current) {
        mobileLyricsClockRef.current.textContent = formatMobileClock(sec);
      }
    };
    syncClock(dspHost.isPlaying() ? dspHost.getPlayhead() : useDawStore.getState().playhead);
    const unsubTime = dspHost.subscribeTime(syncClock);
    const unsubStore = useDawStore.subscribe((state, prev) => {
      if (state.playhead !== prev.playhead && (!state.isPlaying || !dspHost.isPlaying())) {
        syncClock(state.playhead);
      }
    });
    return () => {
      unsubTime();
      unsubStore();
    };
  }, [activeRightTab]);

  // Guide owner preserving ALL existing AI guide anchors (E4, I1..I8)
  const guideView = { isPromptModalOpen, isParamModalOpen, isLyricsModalOpen, activeRightTab };
  const guideViewRef = useRef(guideView);
  guideViewRef.current = guideView;
  useGuideOwner({
    id: 'ai',
    scope: songId || 'loading',
    handles: (step) => step.owner === 'ai' || step.id === 'E4',
    prepare: ({ step }) => {
      if (step.id === 'I3' && !selection) {
        return {
          target: 'board.section',
          description: 'Click a section on the top ruler or drag a range on the waveform to select the edit region.',
        };
      }
      const needsCreateTab = step.id === 'E4' || ['I1', 'I3', 'I4', 'I5', 'I6', 'I7', 'I8'].includes(step.id);
      const result = prepareViews(
        guideView,
        () => guideViewRef.current,
        {
          isPromptModalOpen: setIsPromptModalOpen,
          isParamModalOpen: setIsParamModalOpen,
          isLyricsModalOpen: setIsLyricsModalOpen,
          activeRightTab: setActiveRightTab,
        },
        {
          isPromptModalOpen: step.id === 'I1',
          isParamModalOpen: ['I3', 'I4', 'I5', 'I6', 'I7', 'I8'].includes(step.id),
          isLyricsModalOpen: step.id === 'I2',
          ...(needsCreateTab ? { activeRightTab: 'create' as RightTab } : {}),
        },
      );
      const paramAnchors: Record<string, string> = {
        I3: 'ai.edit-parameters',
        I4: 'ai.layer-parameters',
        I5: 'ai.extend-parameters',
        I6: 'ai.accompany-parameters',
        I7: 'ai.remix-parameters',
        I8: 'ai.extract-parameters',
      };
      return {
        ...result,
        target: paramAnchors[step.id],
        focus:
          step.id === 'I1'
            ? 'textarea'
            : ['I3', 'I5', 'I7'].includes(step.id)
              ? 'input[type="range"]'
              : step.id === 'I4'
                ? 'input[type="text"]'
                : undefined,
      };
    },
  });

  const selectedTake = takes.find((t) => t.id === selectedTrackId);
  const matchedTrack = tracks.find((t) => t.id === selectedTrackId);
  const selectedTrack = matchedTrack || tracks[0];

  const trackName = selectedTake
    ? `#${selectedTake.take_number} ${taskLabel(selectedTake.task).toUpperCase()}`
    : selectedTrackId === 'master'
      ? 'MASTER'
      : (selectedTrack?.name || 'MASTER').toUpperCase();

  const shortRangeText = selection
    ? `${formatShortTime(selection.start)}–${formatShortTime(selection.end)}`
    : null;
  const spacedRangeText = selection
    ? `${formatShortTime(selection.start)} – ${formatShortTime(selection.end)}`
    : null;
  const contextChipText = shortRangeText ? `${trackName} · ${shortRangeText}` : trackName;

  const targetSec = selection ? Math.max(0, selection.end - selection.start) : Math.max(0, songDuration);
  const beatsPerBar = timeSignature[0] || 4;
  const safeBpm = bpm > 0 ? bpm : 120;
  const barDurSec = (60 / safeBpm) * beatsPerBar;
  const targetBars = barDurSec > 0 ? Math.max(1, Math.round(targetSec / barDurSec)) : 0;

  const {
    aiTasks,
    editPresets,
    remixPresets,
    remixModes,
    completePresets,
    instrumentList,
    stemList,
    qualityTiers,
    separatorModes,
    takeCounts,
    extendDeltas,
  } = useMemo(() => resolveDeckLists(options), [options]);

  const availableTaskIds = useMemo(
    () => new Set(aiTasks.map((t) => t.id)),
    [aiTasks],
  );

  const promptQuickTags = options?.promptTags ?? [];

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

  useEffect(() => {
    if (!selectedVoice) return;
    const nextMode = voiceReady(selectedVoice, 'trained') ? 'trained' : 'instant';
    if (parameters.voiceMode !== nextMode) {
      onParametersChange({ ...parameters, voiceMode: nextMode });
    }
  }, [selectedVoice, parameters, onParametersChange]);
  const spacePresets = voicePolicy?.parameters?.spacePresets ?? [
    { id: 'off' as SpacePreset, label: 'OFF' },
    { id: 'front' as SpacePreset, label: 'FRONT' },
    { id: 'wide' as SpacePreset, label: 'WIDE' },
    { id: 'close' as SpacePreset, label: 'CLOSE' },
  ];
  const resSpec = voicePolicy?.parameters?.resemblance;
  const resMin = resSpec?.min ?? 0;
  const resMax = resSpec?.max ?? 1;
  const resStep = resSpec?.step ?? 0.05;
  const blendSpec = voicePolicy?.parameters?.blend;
  const blendMin = blendSpec?.min ?? 0;
  const blendMax = blendSpec?.max ?? 1;
  const blendStep = blendSpec?.step ?? 0.05;
  const pitchMin = voicePolicy?.parameters?.pitch?.min ?? -12;
  const pitchMax = voicePolicy?.parameters?.pitch?.max ?? 12;
  const pitchStep = voicePolicy?.parameters?.pitch?.step ?? 1;
  const vibRateSpec = voicePolicy?.parameters?.vibratoRate;
  const vibRateLabel = vibRateSpec?.label ?? 'Vibrato Rate';
  const vibRateMin = vibRateSpec?.min ?? 0;
  const vibRateMax = vibRateSpec?.max ?? 12;
  const vibRateStep = vibRateSpec?.step ?? 0.5;
  const vibDepthSpec = voicePolicy?.parameters?.vibratoDepth;
  const vibDepthLabel = vibDepthSpec?.label ?? 'Vibrato Depth';
  const vibDepthMin = vibDepthSpec?.min ?? 0;
  const vibDepthMax = vibDepthSpec?.max ?? 150;
  const vibDepthStep = vibDepthSpec?.step ?? 5;
  const frySpec = voicePolicy?.parameters?.fryRepair;
  const fryLabel = frySpec?.label ?? 'Fry Repair';
  const fryMin = frySpec?.min ?? 0;
  const fryMax = frySpec?.max ?? 1;
  const fryStep = frySpec?.step ?? 0.05;

  const handleApplySpace = useCallback(
    (preset: SpacePreset) => {
      onParametersChange({ ...parameters, voiceSpace: preset });
      const targetId = resolveVoiceTargetTrackId(tracks, selectedTrackId);
      updateTrackSpatial(targetId, SPACE_PRESET_COORDS[preset]);
    },
    [onParametersChange, parameters, selectedTrackId, tracks, updateTrackSpatial],
  );

  const handleOpenStageClick = useCallback(() => {
    const targetId = resolveVoiceTargetTrackId(tracks, selectedTrackId);
    onOpenStage?.(targetId);
  }, [onOpenStage, selectedTrackId, tracks]);

  const durationBounds = options?.duration;
  const baseDur = durationBounds
    ? Math.max(durationBounds.min, Math.ceil(songDuration || durationBounds.min))
    : Math.max(1, Math.ceil(songDuration || 1));
  const addedExtendSec = Math.max(0, Math.round(targetDuration - baseDur));

  // Synced Edit Intensity (pills + slider + % badge ALWAYS 100% locked together)
  const effectiveEditVal =
    editMode === 'conservative' ? 0 : editMode === 'aggressive' ? 1 : editStrength;
  const effectiveEditPct = Math.round(effectiveEditVal * 100);
  const editPresetsPerPage = 4;
  const editPresetPageCount = Math.max(1, Math.ceil(editPresets.length / editPresetsPerPage));
  const safeEditPresetPage = Math.max(0, Math.min(editPresetPage, editPresetPageCount - 1));
  const editPillList = useMemo(
    () =>
      editPresets.slice(
        safeEditPresetPage * editPresetsPerPage,
        (safeEditPresetPage + 1) * editPresetsPerPage,
      ),
    [editPresets, safeEditPresetPage],
  );
  const closestEditPreset = useMemo(() => {
    if (editPresets.length === 0) return null;
    return editPresets.reduce((prev, curr) =>
      Math.abs(curr.strength - effectiveEditVal) < Math.abs(prev.strength - effectiveEditVal)
        ? curr
        : prev,
    );
  }, [editPresets, effectiveEditVal]);
  useEffect(() => {
    if (!closestEditPreset) return;
    const idx = editPresets.findIndex((p) => p.id === closestEditPreset.id);
    if (idx >= 0) {
      const targetPage = Math.floor(idx / editPresetsPerPage);
      setEditPresetPage((prev) => (prev === targetPage ? prev : targetPage));
    }
  }, [closestEditPreset, editPresets]);

  const extendPresetsPerPage = 4;
  const extendPresetPageCount = Math.max(1, Math.ceil(extendPresets.length / extendPresetsPerPage));
  const safeExtendPresetPage = Math.max(0, Math.min(extendPresetPage, extendPresetPageCount - 1));
  const visibleExtendPresets = useMemo(
    () =>
      extendPresets.slice(
        safeExtendPresetPage * extendPresetsPerPage,
        (safeExtendPresetPage + 1) * extendPresetsPerPage,
      ),
    [extendPresets, safeExtendPresetPage],
  );

  const completePresetsPerPage = 4;
  const completePresetPageCount = Math.max(1, Math.ceil(completePresets.length / completePresetsPerPage));
  const safeCompletePresetPage = Math.max(0, Math.min(completePresetPage, completePresetPageCount - 1));
  const visibleCompletePresets = useMemo(
    () =>
      completePresets.slice(
        safeCompletePresetPage * completePresetsPerPage,
        (safeCompletePresetPage + 1) * completePresetsPerPage,
      ),
    [completePresets, safeCompletePresetPage],
  );

  const mimoPasses: 1 | 2 | 3 =
    Number(parameters.mimoPasses) === 3 ? 3 : Number(parameters.mimoPasses) === 2 ? 2 : 1;

  const midiGuideTracks = useMemo(() => resolveMidiGuideTracks(tracks), [tracks]);
  const selectedMidiGuideId = typeof parameters.midiGuideTrackId === 'string' ? parameters.midiGuideTrackId : '';
  const useScoreSections = parameters.useScoreSections === 1 || parameters.useScoreSections === '1';
  const scoreSectionCount = songScore?.sections?.length ?? 0;
  const midiGuidePerPage = 2;
  const midiGuidePageCount = Math.max(1, Math.ceil(midiGuideTracks.length / midiGuidePerPage));
  const safeMidiGuidePage = Math.max(0, Math.min(midiGuidePage, midiGuidePageCount - 1));
  const visibleMidiGuideTracks = useMemo(
    () =>
      midiGuideTracks.slice(
        safeMidiGuidePage * midiGuidePerPage,
        (safeMidiGuidePage + 1) * midiGuidePerPage,
      ),
    [midiGuideTracks, safeMidiGuidePage],
  );

  const handleEditIntensityChange = useCallback(
    (val0to1: number) => {
      const next = resolveEditIntensity(val0to1);
      onEditModeChange(next.mode);
      onEditStrengthChange(next.strength);
    },
    [onEditModeChange, onEditStrengthChange],
  );

  // Unlocked GPU Parameters stored cleanly in `parameters`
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

  const separatorMode = (
    parameters.separatorMode === 'pro-vocals' ||
      parameters.separatorMode === 'hybrid' ||
      parameters.separatorMode === 'standard' ||
      parameters.separatorMode === '6stem' ||
      parameters.separatorMode === 'drum_kit' ||
      parameters.separatorMode === 'dereverb' ||
      parameters.separatorMode === 'debleed'
      ? parameters.separatorMode
      : 'pro-vocals'
  ) as SeparatorMode;

  const isIsolate6Stem =
    task === 'extract' &&
    (parameters.isolateMode === '6stem' ||
      separatorMode === '6stem' ||
      separatorMode === 'drum_kit' ||
      separatorMode === 'dereverb' ||
      separatorMode === 'debleed');

  const legoContextTrackIds = useMemo(() => {
    const raw = parameters.legoContextTrackIds;
    if (Array.isArray(raw)) return raw.map(String).filter(Boolean);
    return [];
  }, [parameters.legoContextTrackIds]);

  const contextTrackCandidates = useMemo(
    () => tracks.filter((t) => t.id !== 'master' && t.id !== selectedTrackId && t.mounted !== false),
    [tracks, selectedTrackId],
  );
  const stemsPerPage = 8;
  const stemPageCount = Math.max(1, Math.ceil(stemList.length / stemsPerPage));
  const safeStemPage = Math.max(0, Math.min(stemPage, stemPageCount - 1));
  const visibleStems = useMemo(
    () => stemList.slice(safeStemPage * stemsPerPage, (safeStemPage + 1) * stemsPerPage),
    [stemList, safeStemPage],
  );
  const instsPerPage = 4;
  const instPageCount = Math.max(1, Math.ceil(instrumentList.length / instsPerPage));
  const safeInstPage = Math.max(0, Math.min(instPage, instPageCount - 1));
  const visibleInstruments = useMemo(
    () => instrumentList.slice(safeInstPage * instsPerPage, (safeInstPage + 1) * instsPerPage),
    [instrumentList, safeInstPage],
  );
  useEffect(() => {
    const idx = instrumentList.findIndex((i) => i.id === instrument);
    if (idx >= 0) {
      const targetPage = Math.floor(idx / instsPerPage);
      setInstPage((prev) => (prev === targetPage ? prev : targetPage));
    }
  }, [instrument, instrumentList]);
  const isCompactDeck = useMedia('(max-width: 1140px)');
  const ctxPerPage = isCompactDeck ? 1 : 2;
  const ctxPageCount = Math.max(1, Math.ceil(contextTrackCandidates.length / ctxPerPage));
  const safeCtxPage = Math.max(0, Math.min(ctxPage, ctxPageCount - 1));
  const visibleContextTracks = useMemo(
    () => contextTrackCandidates.slice(safeCtxPage * ctxPerPage, (safeCtxPage + 1) * ctxPerPage),
    [contextTrackCandidates, safeCtxPage, ctxPerPage],
  );

  const mountedTakesCount = useMemo(() => {
    const activeTrack = tracks.find((t) => t.id === selectedTrackId);
    const laneCount = activeTrack?.takeLanes?.length ?? 0;
    if (laneCount > 0) return laneCount;
    return takes.filter((t) => mounted(t, tracks, takes)).length;
  }, [tracks, selectedTrackId, takes]);

  const seedValue = parameters.seed !== undefined && parameters.seed !== '' ? String(parameters.seed) : '';

  const toggleContextTrack = (trackId: string) => {
    const next = legoContextTrackIds.includes(trackId)
      ? legoContextTrackIds.filter((id) => id !== trackId)
      : [...legoContextTrackIds, trackId];
    onParametersChange({ ...parameters, legoContextTrackIds: next });
  };

  const takesCount = Math.max(1, Math.min(2, Math.round(Number(parameters.batchSize) || 1)));
  const morphVal = Number.isFinite(Number(parameters.flowEditNMax))
    ? Math.max(0, Math.min(1, Number(parameters.flowEditNMax)))
    : 0.25;
  const morphPct = Math.round(morphVal * 100);
  const varianceVal = Number.isFinite(Number(parameters.retakeVariance))
    ? Math.max(0, Math.min(1, Number(parameters.retakeVariance)))
    : 0.5;
  const variancePct = Math.round(varianceVal * 100);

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

  const handleSelectSeparator = (sep: SeparatorModeOption) => {
    onParametersChange({
      ...parameters,
      separatorMode: sep.id,
    });
  };

  const handleSelectTakes = (count: number) => {
    const clamped = Math.max(1, Math.min(2, Math.round(count || 1)));
    onParametersChange({ ...parameters, batchSize: clamped });
  };

  const handleMorphChange = (pct: number) => {
    onParametersChange({
      ...parameters,
      flowEditNMax: Number((Math.max(0, Math.min(100, pct)) / 100).toFixed(2)),
    });
  };

  const handleVarianceChange = (pct: number) => {
    onParametersChange({
      ...parameters,
      retakeVariance: Number((Math.max(0, Math.min(100, pct)) / 100).toFixed(2)),
    });
  };

  const handleSelectLayerInstrument = (nextInst: string) => {
    onInstrumentChange(nextInst);
  };

  const closestRemixPreset =
    remixPresets.length > 0
      ? remixPresets.reduce((prev, curr) =>
        Math.abs(curr.value - remixStrength) < Math.abs(prev.value - remixStrength) ? curr : prev,
      )
      : {
        id: String(remixStrength),
        value: remixStrength,
        label: `${Math.round(remixStrength * 100)}%`,
        shortLabel: `${Math.round(remixStrength * 100)}%`,
        desc: '',
      };

  const activeRemixMode =
    remixModes.find((m) => m.id === remixMode) ??
    remixModes[0] ?? { id: remixMode, label: remixMode, desc: '' };

  const activeInstrumentLabel =
    instrumentList.find((i) => i.id === instrument)?.label ?? instrument;
  const activeStemLabel = stemList.find((s) => s.id === stemType)?.label ?? stemType;
  const activeCompletePreset =
    completePresets.find((p) => p.id === completePreset) ??
    completePresets[0] ?? {
      id: completePreset,
      label: completePreset || 'Full Band',
      classes: String(parameters.trackClasses || ''),
      desc: '',
    };

  const activeSummary: Summary = useMemo(() => {
    if (task === 'edit') {
      return {
        tag: 'INTENSITY',
        value: closestEditPreset
          ? `${closestEditPreset.shortLabel} · ${effectiveEditPct}%`
          : `${effectiveEditPct}%`,
        shortVal: `${effectiveEditPct}%`,
        title: 'Edit Intensity & Crossfade',
      };
    }
    if (task === 'lego') {
      return {
        tag: 'STEM',
        value: activeInstrumentLabel,
        shortVal: activeInstrumentLabel.split(' ')[0],
        title: 'Layer Instrument',
      };
    }
    if (task === 'extract') {
      return {
        tag: 'TARGET',
        value: activeStemLabel,
        shortVal: activeStemLabel.split(' ')[0],
        title: 'Target Stem to Isolate',
      };
    }
    if (task === 'extend') {
      return {
        tag: 'LENGTH',
        value: `+${addedExtendSec}s (${formatShortTime(targetDuration)})`,
        shortVal: `+${addedExtendSec}s`,
        title: 'Extension Target Length',
      };
    }
    if (task === 'remix') {
      if (isVoiceSwap) {
        const pitchTxt =
          voiceParams.pitch === 'auto'
            ? 'AUTO'
            : `${voiceParams.pitch > 0 ? '+' : ''}${voiceParams.pitch}ST`;
        return {
          tag: 'VOICE',
          value: `${selectedVoice ? selectedVoice.name.toUpperCase() : 'SELECT'} · ${voiceParams.space.toUpperCase()} · ${pitchTxt}`,
          shortVal: selectedVoice ? selectedVoice.name.toUpperCase() : 'VOICE',
          title: 'Voice Swap & 3D Space',
        };
      }
      return {
        tag: 'BLEND',
        value: `${closestRemixPreset.shortLabel} · ${Math.round(remixStrength * 100)}%`,
        shortVal: `${Math.round(remixStrength * 100)}%`,
        title: 'Remix Mode & Source Preservation',
      };
    }
    return {
      tag: 'FOCUS',
      value: activeCompletePreset.label,
      shortVal: activeCompletePreset.label.split(' ')[0],
      title: 'Accompaniment Focus',
    };
  }, [
    task,
    closestEditPreset,
    effectiveEditPct,
    activeInstrumentLabel,
    activeStemLabel,
    addedExtendSec,
    targetDuration,
    closestRemixPreset.shortLabel,
    remixStrength,
    isVoiceSwap,
    selectedVoice,
    voiceParams.space,
    voiceParams.pitch,
    activeCompletePreset.label,
  ]);

  const activeDescription = useMemo(() => {
    if (task === 'edit') return closestEditPreset?.desc ?? '';
    if (task === 'lego') return `Layers new ${activeInstrumentLabel} stem locked to your arrangement`;
    if (task === 'extract') return `Isolates ${activeStemLabel} into its own track lane`;
    if (task === 'extend') return `Extends arrangement to ${formatShortTime(targetDuration)} total duration`;
    if (task === 'remix') return activeRemixMode.desc || closestRemixPreset.desc;
    return activeCompletePreset.desc || '';
  }, [
    task,
    closestEditPreset,
    activeInstrumentLabel,
    activeStemLabel,
    targetDuration,
    activeRemixMode.desc,
    closestRemixPreset.desc,
    activeCompletePreset.desc,
  ]);

  // Dynamic real price from options ONLY — ZERO hardcoded credit numbers!
  const dynamicCredits = useMemo(
    () => resolveDynamicEditCredits(options, task, qualityTier, selectedQuality, takesCount, separatorMode),
    [options, task, qualityTier, selectedQuality, takesCount, separatorMode],
  );

  const promptPlaceholder =
    task === 'edit'
      ? 'Describe section edit...'
      : task === 'lego'
        ? 'Describe new stem layer...'
        : task === 'extend'
          ? 'Describe continuation...'
          : task === 'remix'
            ? isVoiceSwap
              ? 'Optional delivery notes (e.g., intimate, belted, warm)...'
              : 'Describe remix style...'
            : 'Describe accompaniment...';

  const hasLyricsText = lyrics.trim().length > 0;
  const hasAlignedLines = Boolean(
    lyricsAlignment?.lines?.some((line) => typeof line.start === 'number'),
  );
  const isLyricsDirty = useMemo(
    () => isLyricsAlignmentDirty(lyrics, lyricsAlignment),
    [lyrics, lyricsAlignment],
  );

  const taskOptionById = useMemo(
    () => new Map(aiTasks.map((item) => [item.id, item])),
    [aiTasks],
  );

  const qualityDescription = useCallback(
    (tier: QualityTier, fallback: string) => {
      const genModes = fullOptions?.generation?.modes ?? [];
      if (tier === 'fast') {
        return genModes.find((m) => m.id === 'turbo')?.description || fallback;
      }
      if (tier === 'balanced') {
        return fallback;
      }
      if (tier === 'master') {
        return genModes.find((m) => m.id === 'sft')?.description || fallback;
      }
      return fallback;
    },
    [fullOptions?.generation?.modes],
  );

  const submitOpLabel = isVoiceSwap
    ? 'SWAP VOICE'
    : isIsolate6Stem
      ? 'ISOLATE'
      : taskLabel(task).toUpperCase();

  const handleOpenCreateFromLyrics = useCallback(() => {
    onSelectTask('edit');
    setActiveRightTab('create');
  }, [onSelectTask, setActiveRightTab]);

  return (
    <section
      aria-label="AI Edits & Lyrics Dock"
      className={`deck-workbench ${className}`.trim()}
      data-right-tab={activeRightTab}
      onClick={() => onFocusMobile?.()}
    >
      {/* Top Right-Dock Switcher Bar: AI EDITS | LYRICS | ASSISTANT */}
      <header className="deck-tabs-bar">
        <div className="deck-tab-group" role="tablist" aria-label="Right Workbench Tabs">
          <Tooltip title="AI Edits" description="Edit, layer, extend, accompany, remix, or extract tracks">
            <button
              type="button"
              role="tab"
              aria-selected={activeRightTab === 'create'}
              className={`deck-tab ${activeRightTab === 'create' ? 'active' : ''}`}
              onClick={() => setActiveRightTab('create')}
            >
              <Sparkles size={11} aria-hidden="true" />
              <span className="deck-tab-lbl-full">AI EDITS</span>
              <span className="deck-tab-lbl-short">AI</span>
            </button>
          </Tooltip>
          <Tooltip title="Synced Lyrics" description="View, edit, and time-sync lyrics with playback">
            <button
              type="button"
              role="tab"
              aria-selected={activeRightTab === 'lyrics'}
              className={`deck-tab ${activeRightTab === 'lyrics' ? 'active' : ''}`}
              onClick={() => setActiveRightTab('lyrics')}
            >
              <Music size={11} aria-hidden="true" />
              <span>LYRICS</span>
            </button>
          </Tooltip>
          <Tooltip title="Mix Assistant" description="Scan mix balance and stage loudness-matched adjustments">
            <button
              type="button"
              role="tab"
              aria-selected={activeRightTab === 'assistant'}
              className={`deck-tab ${activeRightTab === 'assistant' ? 'active' : ''}`}
              onClick={() => setActiveRightTab('assistant')}
            >
              <Diamond size={11} aria-hidden="true" />
              <span className="deck-tab-lbl-full">ASSISTANT</span>
              <span className="deck-tab-lbl-short">ASSIST</span>
            </button>
          </Tooltip>
        </div>

        {/* Right-side contextual status badge */}
        <div className="deck-tab-meta">
          {activeRightTab === 'create' && (
            <span className="deck-ctx-badge">
              <Tooltip
                title="Active target"
                description={
                  spacedRangeText
                    ? `${trackName} · Selected region [${spacedRangeText}]`
                    : `${trackName} · Full track`
                }
              >
                <span className="deck-ctx-text">
                  {shortRangeText ? (
                    <>
                      <span className="deck-ctx-track-prefix">{trackName} · </span>
                      <span>{shortRangeText}</span>
                    </>
                  ) : (
                    trackName
                  )}
                </span>
              </Tooltip>
              {selection && (
                <Tooltip title="Clear selection" description="Target the full track instead of a range">
                  <button
                    type="button"
                    className="deck-clear-range-btn"
                    onClick={(e) => {
                      e.stopPropagation();
                      onClearSelection();
                    }}
                    aria-label="Clear section selection"
                  >
                    <X size={10} />
                  </button>
                </Tooltip>
              )}
            </span>
          )}

          {activeRightTab === 'lyrics' && (
            <div className="deck-lyrics-meta-group">
              <div className="deck-lyrics-meta-controls">
                <LyricsSync
                  isTranscribing={isTranscribingLyrics}
                  isAligning={isAligningLyrics}
                  hasAlignedLines={hasAlignedLines}
                  hasLyricsText={hasLyricsText}
                  isDirty={isLyricsDirty}
                  onExtract={onExtractLyrics}
                  onAlign={onAlignLyrics}
                  lyrics={lyrics}
                  pill
                />
                <Tooltip title="Vocal language" description="Choose language used for lyrics alignment and vocals">
                  <button
                    type="button"
                    className="deck-lang-btn"
                    onClick={() => setIsLangModalOpen(true)}
                    aria-label="Select vocal language"
                  >
                    {(vocalLanguage || 'en').toUpperCase()}
                  </button>
                </Tooltip>
              </div>
              <div className="deck-lyrics-meta-mobile">
                {lyricsPagerMeta && (
                  <>
                    <Tooltip title="Previous lyrics page">
                      <button
                        type="button"
                        className="deck-mobile-pager-arrow"
                        disabled={lyricsPagerMeta.page <= 1}
                        onClick={lyricsPagerMeta.onPrev}
                        aria-label="Previous lyrics page"
                      >
                        ‹
                      </button>
                    </Tooltip>
                    <span>
                      {lyricsPagerMeta.page}/{lyricsPagerMeta.totalPages}
                    </span>
                    <Tooltip title="Next lyrics page">
                      <button
                        type="button"
                        className="deck-mobile-pager-arrow"
                        disabled={lyricsPagerMeta.page >= lyricsPagerMeta.totalPages}
                        onClick={lyricsPagerMeta.onNext}
                        aria-label="Next lyrics page"
                      >
                        ›
                      </button>
                    </Tooltip>
                    <span className="deck-meta-dot">·</span>
                  </>
                )}
                <span ref={mobileLyricsClockRef}>0:00</span>
              </div>
            </div>
          )}

          {activeRightTab === 'assistant' && assistantStatus.matched && (
            <Tooltip
              title="Loudness matched"
              description={`Loudness matched within ${Math.abs(assistantStatus.deltaLufs).toFixed(1)} LUFS`}
            >
              <span className="deck-lufs-badge is-matched">
                <span className="deck-sync-dot" aria-hidden="true" />
                <span className="deck-lufs-text">
                  Δ {Math.abs(assistantStatus.deltaLufs).toFixed(1)} LUFS
                </span>
              </span>
            </Tooltip>
          )}
        </div>
      </header>

      {/* Body Switcher: CREATE | LYRICS | ASSISTANT */}
      <div className="deck-workbench-body">
        {activeRightTab === 'create' && (
          <div className="deck-create-pane" role="tabpanel" aria-label="Create AI Operations">
            {optionsError && (
              <p role="alert" className="deck-error-alert">
                {sanitizeUiError(optionsError, 'Editor tools are temporarily unavailable — please retry')}
              </p>
            )}

            {/* Clean 7-Op Action Grid: EDIT | LAYER | EXTEND | ACCOMP / REMIX | EXTRACT | ISOLATE 6-STEM */}
            <div
              className="deck-ops-grid is-seven-op"
              role="tablist"
              data-guide="ai.operations"
              aria-label="Editor Operations"
            >
              {CANONICAL_OPS.map((op) => {
                const Icon = op.icon;
                const isActive = op.id === 'extract' ? task === 'extract' && !isIsolate6Stem : task === op.id;
                const isDisabled = aiTasks.length > 0 && !availableTaskIds.has(op.id);
                const taskOpt = taskOptionById.get(op.id);
                const desc = taskOpt?.description;
                return (
                  <Tooltip
                    key={op.id}
                    title={taskOpt?.label ?? op.label}
                    description={
                      isDisabled
                        ? `${desc ? `${desc} ` : ''}(Currently unavailable)`
                        : desc
                    }
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={isActive}
                      disabled={isDisabled}
                      data-op={op.id}
                      className={`deck-op-btn ${isActive ? 'active' : ''}`}
                      onClick={() => {
                        if (op.id === 'extract') {
                          onParametersChange({
                            ...parameters,
                            isolateMode: 'single',
                            separatorMode:
                              separatorMode === '6stem' ||
                              separatorMode === 'drum_kit' ||
                              separatorMode === 'dereverb' ||
                              separatorMode === 'debleed'
                                ? 'pro-vocals'
                                : separatorMode,
                          });
                        }
                        onSelectTask(op.id);
                      }}
                    >
                      <Icon size={12} aria-hidden="true" />
                      <span>{op.label}</span>
                    </button>
                  </Tooltip>
                );
              })}

              <Tooltip
                title="Isolate 6-Stem & Drum Kit"
                description="Split full mix into 6 stems, 5-piece drum kit, or de-reverb/de-bleed cleanup"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={isIsolate6Stem}
                  disabled={aiTasks.length > 0 && !availableTaskIds.has('extract')}
                  data-op="isolate-6stem"
                  className={`deck-op-btn deck-op-isolate-span deck-desktop-only ${isIsolate6Stem ? 'active' : ''}`}
                  onClick={() => {
                    onSelectTask('extract');
                    onStemTypeChange('all');
                    onParametersChange({
                      ...parameters,
                      isolateMode: '6stem',
                      separatorMode: '6stem',
                    });
                  }}
                >
                  <Sparkles size={12} aria-hidden="true" />
                  <span>ISOLATE 6-STEM</span>
                </button>
              </Tooltip>
            </div>

            {/* Prompt Box + Always-Visible Expander Button (or Stem / 6-Stem Picker for Extract) */}
            {task !== 'extract' ? (
              <div className="deck-prompt-section">
                <div className="deck-prompt-box">
                  <div className="deck-prompt-input-row">
                    <textarea
                      ref={promptInputRef as React.RefObject<HTMLTextAreaElement | null>}
                      name="editor-prompt"
                      aria-label="Edit Prompt"
                      className="deck-prompt-textarea"
                      placeholder={promptPlaceholder}
                      value={prompt}
                      rows={2}
                      onChange={(e) => onPromptChange(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.shiftKey && options) {
                          e.preventDefault();
                          onExecute();
                        }
                      }}
                    />
                    <Tooltip title="Expand prompt & style tags">
                      <button
                        type="button"
                        className="deck-prompt-expand-btn"
                        onClick={() => setIsPromptModalOpen(true)}
                        aria-label="Expand prompt editor"
                      >
                        <Maximize2 size={14} aria-hidden="true" />
                      </button>
                    </Tooltip>
                  </div>
                  <div className="deck-prompt-foot">
                    <span className="deck-prompt-duration">
                      {targetSec.toFixed(1)}s · {targetBars} BARS
                    </span>
                    {mountedTakesCount > 0 ? (
                      <span className="deck-takes-mounted-pill">
                        ✦ {mountedTakesCount} Take{mountedTakesCount === 1 ? '' : 's'} mounted
                      </span>
                    ) : (
                      <span className="deck-prompt-target">
                        <span>{spacedRangeText ? `${trackName} · ${spacedRangeText}` : `${trackName} · FULL MIX`}</span>
                        {selection && (
                          <button
                            type="button"
                            className="deck-clear-range-btn"
                            onClick={(e) => {
                              e.stopPropagation();
                              onClearSelection();
                            }}
                            aria-label="Clear section selection"
                          >
                            <X size={11} />
                          </button>
                        )}
                      </span>
                    )}
                  </div>
                </div>
              </div>
            ) : isIsolate6Stem ? (
              <div className="deck-extract-section">
                <div className="deck-extract-head">
                  <span className="deck-param-lbl">SEPARATION MODE</span>
                  <div className="deck-intensity-right">
                    <span className="deck-pct-pill is-cyan">
                      {separatorMode === 'drum_kit'
                        ? '5-PIECE + MIDI'
                        : separatorMode === 'debleed'
                          ? 'DE-BLEED'
                          : separatorMode === 'dereverb'
                            ? 'DE-REVERB'
                            : '6 STEMS'}
                    </span>
                    {isMobile && (
                      <button
                        type="button"
                        className="deck-seg-pill deck-mobile-only-btn"
                        onClick={() =>
                          onParametersChange({ ...parameters, isolateMode: 'single', separatorMode: 'pro-vocals' })
                        }
                      >
                        1 Stem
                      </button>
                    )}
                  </div>
                </div>
                <div className="deck-param-row">
                  <span className="deck-param-lbl">SPLIT</span>
                  <div className="deck-seg-group">
                    <button
                      type="button"
                      className={`deck-seg-pill ${separatorMode === '6stem' ? 'on-cyan' : ''}`}
                      aria-pressed={separatorMode === '6stem'}
                      title={`Split into ${SIX_STEM_TARGETS.map((s) => s.label).join(', ')}`}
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
                      className={`deck-seg-pill ${separatorMode === 'drum_kit' ? 'on-cyan' : ''}`}
                      aria-pressed={separatorMode === 'drum_kit'}
                      title={`Split drums into ${DRUM_KIT_PIECES.map((p) => p.label).join(', ')} with automatic Drum MIDI`}
                      onClick={() => {
                        onStemTypeChange('drums');
                        onParametersChange({ ...parameters, isolateMode: '6stem', separatorMode: 'drum_kit' });
                      }}
                    >
                      5-Piece Drum Kit
                    </button>
                  </div>
                </div>
                <div className="deck-param-row">
                  <span className="deck-param-lbl">CLEANUP</span>
                  <div className="deck-seg-group">
                    <button
                      type="button"
                      className={`deck-seg-pill ${separatorMode === 'debleed' ? 'on-green' : ''}`}
                      aria-pressed={separatorMode === 'debleed'}
                      onClick={() => onParametersChange({ ...parameters, isolateMode: '6stem', separatorMode: 'debleed' })}
                    >
                      De-Bleed
                    </button>
                    <button
                      type="button"
                      className={`deck-seg-pill ${separatorMode === 'dereverb' ? 'on-green' : ''}`}
                      aria-pressed={separatorMode === 'dereverb'}
                      onClick={() => onParametersChange({ ...parameters, isolateMode: '6stem', separatorMode: 'dereverb' })}
                    >
                      De-Reverb
                    </button>
                  </div>
                </div>
                <div className="deck-param-row">
                  <span className="deck-param-lbl">CLEANLINESS</span>
                  <div className="deck-seg-group">
                    {(
                      [
                        { count: 1 as const, label: 'Standard' },
                        { count: 2 as const, label: 'Clean' },
                        { count: 3 as const, label: 'Ultra' },
                      ] as const
                    ).map((tier) => (
                      <button
                        key={tier.count}
                        type="button"
                        className={`deck-seg-pill ${mimoPasses === tier.count ? 'on-cyan' : ''}`}
                        aria-pressed={mimoPasses === tier.count}
                        onClick={() => onParametersChange({ ...parameters, mimoPasses: tier.count })}
                      >
                        {tier.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            ) : (
              <div className="deck-extract-section">
                <div className="deck-extract-head">
                  <span className="deck-param-lbl">ISOLATION TARGET</span>
                  <div className="deck-intensity-right">
                    <span className="deck-pct-pill is-cyan">{activeStemLabel.toUpperCase()}</span>
                    {stemPageCount > 1 && (
                      <div className="deck-seg-group">
                        <button
                          type="button"
                          className="deck-seg-pill is-num"
                          disabled={safeStemPage <= 0}
                          aria-label="Previous isolation targets"
                          onClick={() => setStemPage((p) => Math.max(0, p - 1))}
                        >
                          <ChevronLeft size={10} />
                        </button>
                        <button
                          type="button"
                          className="deck-seg-pill is-num"
                          disabled={safeStemPage >= stemPageCount - 1}
                          aria-label="Next isolation targets"
                          onClick={() => setStemPage((p) => Math.min(stemPageCount - 1, p + 1))}
                        >
                          <ChevronRight size={10} />
                        </button>
                      </div>
                    )}
                    <button
                      type="button"
                      className="deck-seg-pill deck-mobile-only-btn"
                      onClick={() => {
                        onStemTypeChange('all');
                        onParametersChange({ ...parameters, isolateMode: '6stem', separatorMode: '6stem' });
                      }}
                    >
                      6-Stem / Kit
                    </button>
                  </div>
                </div>
                <div className="deck-extract-grid">
                  {visibleStems.map((stem) => (
                    <Tooltip
                      key={stem.id}
                      title={stem.label}
                      description={`Isolate ${stem.label.toLowerCase()} into its own track lane`}
                    >
                      <button
                        type="button"
                        className={`deck-seg-pill ${stemType === stem.id ? 'on-green' : ''}`}
                        onClick={() => onStemTypeChange(stem.id)}
                      >
                        {stem.label}
                      </button>
                    </Tooltip>
                  ))}
                </div>
              </div>
            )}

            {/* Desktop Full Synced Parameters + Unlocked GPU Options Card */}
            {!isIsolate6Stem && (
            <div className="deck-param-card">
              {/* Task Primary Control */}
              {task === 'edit' && (
                <div className="deck-intensity-block">
                  <div className="deck-param-row">
                    <div className="deck-intensity-title">
                      <span className="deck-param-lbl">INTENSITY</span>
                      {closestEditPreset && (
                        <span className="deck-intensity-name">{closestEditPreset.shortLabel}</span>
                      )}
                    </div>
                    <div className="deck-intensity-right">
                      <span className="deck-pct-pill">{effectiveEditPct}%</span>
                      {editPresetPageCount > 1 && (
                        <>
                          <button
                            type="button"
                            className="deck-expand-icon-btn deck-secondary-ctrl"
                            disabled={safeEditPresetPage <= 0}
                            aria-label="Previous intensity presets"
                            onClick={() => setEditPresetPage((p) => Math.max(0, p - 1))}
                          >
                            <ChevronLeft size={11} />
                          </button>
                          <button
                            type="button"
                            className="deck-expand-icon-btn deck-secondary-ctrl"
                            disabled={safeEditPresetPage >= editPresetPageCount - 1}
                            aria-label="Next intensity presets"
                            onClick={() => setEditPresetPage((p) => Math.min(editPresetPageCount - 1, p + 1))}
                          >
                            <ChevronRight size={11} />
                          </button>
                        </>
                      )}
                      <Tooltip title="All operation parameters" description="Fine-tune intensity, crossfade, and rendering options">
                        <button
                          type="button"
                          className="deck-expand-icon-btn"
                          onClick={() => setIsParamModalOpen(true)}
                          aria-label="Open granular parameters"
                        >
                          <Sliders size={12} />
                        </button>
                      </Tooltip>
                    </div>
                  </div>
                  {editPillList.length > 0 && (
                    <div className="deck-seg-group is-stretch deck-secondary-ctrl">
                      {editPillList.map((preset) => {
                        const active = closestEditPreset?.id === preset.id;
                        return (
                          <Tooltip key={preset.id} title={preset.label} description={preset.desc}>
                            <button
                              type="button"
                              className={`deck-seg-pill ${active ? 'on-green' : ''}`}
                              onClick={() => handleEditIntensityChange(preset.strength)}
                            >
                              {preset.shortLabel}
                            </button>
                          </Tooltip>
                        );
                      })}
                    </div>
                  )}
                  <Tooltip
                    title={`Edit Intensity · ${effectiveEditPct}%`}
                    description={closestEditPreset?.desc ?? 'Adjust how strongly the selected region is transformed'}
                  >
                    <div
                      className="deck-range-wrap"
                      style={{
                        '--range-pct': `${effectiveEditPct}%`,
                        '--range-color': 'var(--primary)',
                      } as React.CSSProperties}
                    >
                      <input
                        type="range"
                        aria-label="Edit intensity"
                        min={0}
                        max={100}
                        step={1}
                        value={effectiveEditPct}
                        onChange={(e) => handleEditIntensityChange(Number(e.target.value) / 100)}
                        className="deck-range-input"
                      />
                    </div>
                  </Tooltip>
                </div>
              )}

              {task === 'lego' && (
                <div className="deck-intensity-block">
                  <div className="deck-param-row">
                    <span className="deck-param-lbl">INSTRUMENT</span>
                    <div className="deck-intensity-right">
                      <span className="deck-pct-pill">{activeInstrumentLabel.toUpperCase()}</span>
                      {instPageCount > 1 && (
                        <>
                          <button
                            type="button"
                            className="deck-expand-icon-btn"
                            disabled={safeInstPage <= 0}
                            aria-label="Previous instruments"
                            onClick={() => setInstPage((p) => Math.max(0, p - 1))}
                          >
                            <ChevronLeft size={11} />
                          </button>
                          <button
                            type="button"
                            className="deck-expand-icon-btn"
                            disabled={safeInstPage >= instPageCount - 1}
                            aria-label="Next instruments"
                            onClick={() => setInstPage((p) => Math.min(instPageCount - 1, p + 1))}
                          >
                            <ChevronRight size={11} />
                          </button>
                        </>
                      )}
                      <Tooltip title="All instruments & parameters" description="Browse all instruments and rendering options">
                        <button
                          type="button"
                          className="deck-expand-icon-btn"
                          onClick={() => setIsParamModalOpen(true)}
                          aria-label="More instruments"
                        >
                          <Sliders size={12} />
                        </button>
                      </Tooltip>
                    </div>
                  </div>
                  <div className="deck-seg-group is-stretch">
                    {visibleInstruments.map((inst) => (
                      <Tooltip
                        key={inst.id}
                        title={inst.label}
                        description={`Layer a new ${inst.label.toLowerCase()} part locked to your arrangement`}
                      >
                        <button
                          type="button"
                          className={`deck-seg-pill ${instrument === inst.id ? 'on-green' : ''}`}
                          onClick={() => handleSelectLayerInstrument(inst.id)}
                        >
                          {inst.label}
                        </button>
                      </Tooltip>
                    ))}
                  </div>
                </div>
              )}

              {task === 'extend' && (
                <div className="deck-intensity-block">
                  <div className="deck-param-row">
                    <span className="deck-param-lbl">EXTEND LENGTH</span>
                    <div className="deck-intensity-right">
                      <span className="deck-pct-pill">
                        +{addedExtendSec}s ({formatShortTime(targetDuration)})
                      </span>
                      {extendPresetPageCount > 1 && (
                        <>
                          <button
                            type="button"
                            className="deck-expand-icon-btn"
                            disabled={safeExtendPresetPage <= 0}
                            aria-label="Previous extend presets"
                            onClick={() => setExtendPresetPage((p) => Math.max(0, p - 1))}
                          >
                            <ChevronLeft size={11} />
                          </button>
                          <button
                            type="button"
                            className="deck-expand-icon-btn"
                            disabled={safeExtendPresetPage >= extendPresetPageCount - 1}
                            aria-label="Next extend presets"
                            onClick={() => setExtendPresetPage((p) => Math.min(extendPresetPageCount - 1, p + 1))}
                          >
                            <ChevronRight size={11} />
                          </button>
                        </>
                      )}
                      <Tooltip title="Extension parameters" description="Set exact target length and rendering options">
                        <button
                          type="button"
                          className="deck-expand-icon-btn"
                          onClick={() => setIsParamModalOpen(true)}
                          aria-label="Open extension parameters"
                        >
                          <Sliders size={12} />
                        </button>
                      </Tooltip>
                    </div>
                  </div>
                  <div className="deck-seg-group is-stretch">
                    {visibleExtendPresets.map((preset) => (
                      <Tooltip
                        key={preset.value}
                        title={preset.label}
                        description={`Continue the song to ${formatShortTime(preset.value)} total duration`}
                      >
                        <button
                          type="button"
                          className={`deck-seg-pill ${Math.abs(Math.round(targetDuration) - preset.value) <= 2 ? 'on-green' : ''}`}
                          onClick={() => onTargetDurationChange(preset.value)}
                        >
                          {preset.shortLabel}
                        </button>
                      </Tooltip>
                    ))}
                  </div>
                </div>
              )}

              {task === 'complete' && (
                <div className="deck-intensity-block">
                  <div className="deck-param-row">
                    <span className="deck-param-lbl">ARRANGEMENT</span>
                    <div className="deck-intensity-right">
                      {completePresetPageCount > 1 && (
                        <>
                          <button
                            type="button"
                            className="deck-expand-icon-btn"
                            disabled={safeCompletePresetPage <= 0}
                            aria-label="Previous arrangement presets"
                            onClick={() => setCompletePresetPage((p) => Math.max(0, p - 1))}
                          >
                            <ChevronLeft size={11} />
                          </button>
                          <button
                            type="button"
                            className="deck-expand-icon-btn"
                            disabled={safeCompletePresetPage >= completePresetPageCount - 1}
                            aria-label="Next arrangement presets"
                            onClick={() => setCompletePresetPage((p) => Math.min(completePresetPageCount - 1, p + 1))}
                          >
                            <ChevronRight size={11} />
                          </button>
                        </>
                      )}
                      <Tooltip title="Accompaniment parameters" description="Pick individual instrument groups and rendering options">
                        <button
                          type="button"
                          className="deck-expand-icon-btn"
                          onClick={() => setIsParamModalOpen(true)}
                          aria-label="Configure accompaniment tracks"
                        >
                          <Sliders size={12} />
                        </button>
                      </Tooltip>
                    </div>
                  </div>
                  <div className="deck-seg-group is-stretch">
                    {visibleCompletePresets.map((preset) => (
                      <Tooltip
                        key={preset.id}
                        title={preset.label}
                        description={preset.desc || preset.classes}
                      >
                        <button
                          type="button"
                          className={`deck-seg-pill ${activeCompletePreset.id === preset.id ? 'on-green' : ''}`}
                          onClick={() => {
                            setCompletePreset(preset.id);
                            onParametersChange({ ...parameters, trackClasses: preset.classes });
                          }}
                        >
                          {preset.label.split(' ')[0]}
                        </button>
                      </Tooltip>
                    ))}
                  </div>
                </div>
              )}

              {task === 'remix' && (
                <div className="deck-intensity-block">
                  <div className="deck-param-row">
                    <span className="deck-param-lbl">MODE</span>
                    <div className="deck-intensity-right">
                      <div className="deck-seg-group">
                        {(remixModes.length > 0
                          ? remixModes
                          : [
                              { id: 'style' as RemixMode, label: 'STYLE', desc: '' },
                              { id: 'preserve' as RemixMode, label: 'PRESERVE', desc: '' },
                              { id: 'voice' as RemixMode, label: 'VOICE', desc: '' },
                            ]
                        ).map((mode) => (
                          <Tooltip key={mode.id} title={mode.label} description={mode.desc}>
                            <button
                              type="button"
                              className={`deck-seg-pill ${
                                remixMode === mode.id
                                  ? mode.id === 'voice'
                                    ? 'on-cyan'
                                    : 'on-green'
                                  : ''
                              }`}
                              onClick={() => onRemixModeChange(mode.id)}
                            >
                              {mode.label.toUpperCase()}
                            </button>
                          </Tooltip>
                        ))}
                      </div>
                      <Tooltip
                        title="Remix parameters"
                        description="Switch remix mode, voice settings, presets, and preservation strength"
                      >
                        <button
                          type="button"
                          className="deck-expand-icon-btn"
                          onClick={() => setIsParamModalOpen(true)}
                          aria-label="Open remix parameters"
                        >
                          <Sliders size={12} />
                        </button>
                      </Tooltip>
                    </div>
                  </div>
                  {!isVoiceSwap && (
                    <Tooltip
                      title={`Source Preservation · ${Math.round(remixStrength * 100)}%`}
                      description={closestRemixPreset.desc || activeRemixMode.desc}
                    >
                      <div
                        className="deck-range-wrap"
                        style={{
                          '--range-pct': `${Math.round(remixStrength * 100)}%`,
                          '--range-color': 'var(--primary)',
                        } as React.CSSProperties}
                      >
                        <input
                          type="range"
                          aria-label="Remix source preservation"
                          min={5}
                          max={100}
                          step={1}
                          value={Math.round(remixStrength * 100)}
                          onChange={(e) => onRemixStrengthChange(Number(e.target.value) / 100)}
                          className="deck-range-input"
                        />
                      </div>
                    </Tooltip>
                  )}
                </div>
              )}

              {task !== 'extract' && <div className="deck-param-divider" />}

              {/* Desktop Render Options — show only controls active for the selected operation */}
              <div className="deck-gpu-rows">
                {showVoiceControls && (
                  <div className={`deck-param-row${isVoiceSwap ? '' : ' deck-secondary-ctrl'}`}>
                    <span className="deck-param-lbl">VOICE</span>
                    <div className="deck-seg-group">
                      <button
                        ref={voiceTriggerRef}
                        type="button"
                        className={`deck-seg-pill is-truncate ${selectedVoice ? 'on-cyan' : ''}`}
                        aria-haspopup="listbox"
                        aria-expanded={isVoiceMenuOpen}
                        onClick={() => setIsVoiceMenuOpen((v) => !v)}
                      >
                        <Mic2 size={10} aria-hidden="true" />
                        <span>
                          {selectedVoice
                            ? selectedVoice.name.toUpperCase()
                            : isVoiceSwap
                              ? 'SELECT VOICE'
                              : 'DEFAULT'}
                        </span>
                        {isSelectedHd && <span className="deck-voice-hd">HD</span>}
                        <ChevronDown size={10} aria-hidden="true" />
                      </button>
                      {selectedVoice && (
                        <Tooltip
                          title="Clear voice"
                          description={isVoiceSwap ? 'Clear selected voice' : 'Reset to default vocals'}
                        >
                          <button
                            type="button"
                            className="deck-seg-pill"
                            aria-label="Clear voice"
                            onClick={() =>
                              onParametersChange({ ...parameters, voiceId: '' })
                            }
                          >
                            <X size={10} aria-hidden="true" />
                          </button>
                        </Tooltip>
                      )}
                      <VoicePicker
                        open={isVoiceMenuOpen}
                        onClose={() => setIsVoiceMenuOpen(false)}
                        anchorRef={voiceTriggerRef}
                        voices={readyVoices}
                        selectedVoiceId={selectedVoice?.id ?? ''}
                        allowDefault={!isVoiceSwap}
                        showTune={false}
                        placement="top"
                        align="end"
                        onClear={() =>
                          onParametersChange({ ...parameters, voiceId: '' })
                        }
                        onSelect={(id, delivery) =>
                          onParametersChange({
                            ...parameters,
                            voiceId: id,
                            voiceMode: delivery,
                          })
                        }
                        onManage={onOpenVoiceModal}
                        onCreate={onOpenVoiceModal}
                        manageLabel="+ NEW VOICE"
                      />

                      {isVoiceSwap && (
                        <Tooltip
                          title={`Harmonies ${voiceParams.harmony ? 'On' : 'Off'}`}
                          description="Preserve backing harmonies and ad-libs cleanly"
                        >
                          <button
                            type="button"
                            className={`deck-seg-pill ${voiceParams.harmony ? 'on-green' : ''}`}
                            aria-pressed={voiceParams.harmony}
                            onClick={() =>
                              onParametersChange({
                                ...parameters,
                                voiceHarmony: voiceParams.harmony ? 0 : 1,
                              })
                            }
                          >
                            {isMobile ? 'HARM' : 'HARMONY'}
                          </button>
                        </Tooltip>
                      )}
                    </div>
                  </div>
                )}

                {isVoiceSwap && (
                  <div className="deck-param-row">
                    <span className="deck-param-lbl">SPACE 3D</span>
                    <div className="deck-seg-group">
                      {spacePresets.map((preset) => (
                        <button
                          key={preset.id}
                          type="button"
                          className={`deck-seg-pill ${
                            voiceParams.space === preset.id ? 'on-cyan' : ''
                          }`}
                          onClick={() => handleApplySpace(preset.id)}
                        >
                          {preset.label}
                        </button>
                      ))}
                      {onOpenStage && (
                        <Tooltip
                          title="Open 3D Stage"
                          description="Fine-tune azimuth, distance, width, and room depth in 3D Stage"
                        >
                          <button
                            type="button"
                            className="deck-seg-pill"
                            onClick={handleOpenStageClick}
                          >
                            <span>STAGE</span>
                            <ExternalLink size={9} aria-hidden="true" />
                          </button>
                        </Tooltip>
                      )}
                    </div>
                  </div>
                )}

                {isVoiceSwap && isSelectedHd && (
                  <div className="deck-dual-sliders-row">
                    <Tooltip
                      title={`Resemblance · ${Math.round(voiceParams.resemblance * 100)}%`}
                      description="How closely vocal timbre follows your HD voice"
                    >
                      <div className="deck-dual-slider-cell">
                        <span className="deck-dual-lbl">RESEMBLANCE</span>
                        <div
                          className="deck-range-wrap"
                          style={{
                            '--range-pct': `${Math.round(
                              ((voiceParams.resemblance - resMin) / Math.max(0.01, resMax - resMin)) *
                                100,
                            )}%`,
                            '--range-color': 'var(--primary)',
                          } as React.CSSProperties}
                        >
                          <input
                            type="range"
                            aria-label="Voice resemblance"
                            aria-valuetext={`${Math.round(voiceParams.resemblance * 100)} percent resemblance`}
                            min={Math.round(resMin * 100)}
                            max={Math.round(resMax * 100)}
                            step={Math.max(1, Math.round(resStep * 100))}
                            value={Math.round(voiceParams.resemblance * 100)}
                            onChange={(e) =>
                              onParametersChange({
                                ...parameters,
                                voiceCoverStrength: Number((Number(e.target.value) / 100).toFixed(2)),
                              })
                            }
                            className="deck-range-input"
                          />
                        </div>
                        <span className="deck-slider-val is-green">
                          {Math.round(voiceParams.resemblance * 100)}%
                        </span>
                      </div>
                    </Tooltip>
                  </div>
                )}

                {isVoiceSwap && (
                  <div className="deck-dual-sliders-row">
                    <Tooltip
                      title={`Voice Blend · ${Math.round(voiceParams.blend * 100)}%`}
                      description="Balance between target voice timbre and original vocal character"
                    >
                      <div className="deck-dual-slider-cell">
                        <span className="deck-dual-lbl">BLEND</span>
                        <div
                          className="deck-range-wrap"
                          style={{
                            '--range-pct': `${Math.round(
                              ((voiceParams.blend - blendMin) / Math.max(0.01, blendMax - blendMin)) *
                                100,
                            )}%`,
                            '--range-color': 'var(--accent)',
                          } as React.CSSProperties}
                        >
                          <input
                            type="range"
                            aria-label="Voice blend"
                            aria-valuetext={`${Math.round(voiceParams.blend * 100)} percent blend`}
                            min={Math.round(blendMin * 100)}
                            max={Math.round(blendMax * 100)}
                            step={Math.max(1, Math.round(blendStep * 100))}
                            value={Math.round(voiceParams.blend * 100)}
                            onChange={(e) =>
                              onParametersChange({
                                ...parameters,
                                voiceBlend: Number((Number(e.target.value) / 100).toFixed(2)),
                              })
                            }
                            className="deck-range-input"
                          />
                        </div>
                        <span className="deck-slider-val is-cyan">
                          {Math.round(voiceParams.blend * 100)}%
                        </span>
                      </div>
                    </Tooltip>

                    <Tooltip
                      title={`Pitch · ${
                        voiceParams.pitch === 'auto'
                          ? 'AUTO'
                          : `${voiceParams.pitch > 0 ? '+' : ''}${voiceParams.pitch} st`
                      }`}
                      description="Auto-match voice pitch range or shift manually in semitones"
                    >
                      <div className="deck-dual-slider-cell">
                        <span className="deck-dual-lbl">PITCH</span>
                        <button
                          type="button"
                          className={`deck-seg-pill ${voiceParams.pitch === 'auto' ? 'on-green' : ''}`}
                          onClick={() =>
                            onParametersChange({
                              ...parameters,
                              voicePitch: voiceParams.pitch === 'auto' ? 0 : 'auto',
                            })
                          }
                        >
                          AUTO
                        </button>
                        <div
                          className="deck-range-wrap"
                          style={{
                            '--range-pct': `${Math.round(
                              (((voiceParams.pitch === 'auto' ? 0 : voiceParams.pitch) -
                                pitchMin) /
                                Math.max(1, pitchMax - pitchMin)) *
                                100,
                            )}%`,
                            '--range-color': 'var(--primary)',
                          } as React.CSSProperties}
                        >
                          <input
                            type="range"
                            aria-label="Vocal pitch shift"
                            min={pitchMin}
                            max={pitchMax}
                            step={pitchStep}
                            value={voiceParams.pitch === 'auto' ? 0 : voiceParams.pitch}
                            onChange={(e) =>
                              onParametersChange({
                                ...parameters,
                                voicePitch: Number(e.target.value),
                              })
                            }
                            className="deck-range-input"
                          />
                        </div>
                        <span className="deck-slider-val is-green">
                          {voiceParams.pitch === 'auto'
                            ? 'AUTO'
                            : `${voiceParams.pitch > 0 ? '+' : ''}${voiceParams.pitch}`}
                        </span>
                      </div>
                    </Tooltip>
                  </div>
                )}

                {isVoiceSwap && (
                  <div className="deck-dual-sliders-row deck-secondary-ctrl">
                    <Tooltip
                      title={`${vibRateLabel} · ${voiceParams.vibratoRate > 0 ? `${voiceParams.vibratoRate.toFixed(1)} Hz` : 'Auto'}`}
                      description="Target vocal vibrato speed in Hz (0 preserves original)"
                    >
                      <div className="deck-dual-slider-cell">
                        <span className="deck-dual-lbl">VIB RATE</span>
                        <div
                          className="deck-range-wrap"
                          style={{
                            '--range-pct': `${Math.round(
                              ((voiceParams.vibratoRate - vibRateMin) /
                                Math.max(0.1, vibRateMax - vibRateMin)) *
                                100,
                            )}%`,
                            '--range-color': 'var(--accent)',
                          } as React.CSSProperties}
                        >
                          <input
                            type="range"
                            aria-label={`${vibRateLabel} Hz`}
                            min={vibRateMin}
                            max={vibRateMax}
                            step={vibRateStep}
                            value={voiceParams.vibratoRate}
                            onChange={(e) =>
                              onParametersChange({
                                ...parameters,
                                vibratoRate: Number(Number(e.target.value).toFixed(1)),
                              })
                            }
                            className="deck-range-input"
                          />
                        </div>
                        <span className="deck-slider-val is-cyan">
                          {voiceParams.vibratoRate > 0 ? `${voiceParams.vibratoRate.toFixed(1)}Hz` : 'AUTO'}
                        </span>
                      </div>
                    </Tooltip>

                    <Tooltip
                      title={`${vibDepthLabel} · ${voiceParams.vibratoDepth > 0 ? `${voiceParams.vibratoDepth} ct` : 'Auto'}`}
                      description="Target vocal vibrato modulation depth in cents"
                    >
                      <div className="deck-dual-slider-cell">
                        <span className="deck-dual-lbl">VIB DEPTH</span>
                        <div
                          className="deck-range-wrap"
                          style={{
                            '--range-pct': `${Math.round(
                              ((voiceParams.vibratoDepth - vibDepthMin) /
                                Math.max(1, vibDepthMax - vibDepthMin)) *
                                100,
                            )}%`,
                            '--range-color': 'var(--primary)',
                          } as React.CSSProperties}
                        >
                          <input
                            type="range"
                            aria-label={`${vibDepthLabel} cents`}
                            min={vibDepthMin}
                            max={vibDepthMax}
                            step={vibDepthStep}
                            value={voiceParams.vibratoDepth}
                            onChange={(e) =>
                              onParametersChange({
                                ...parameters,
                                vibratoDepth: Math.round(Number(e.target.value)),
                              })
                            }
                            className="deck-range-input"
                          />
                        </div>
                        <span className="deck-slider-val is-green">
                          {voiceParams.vibratoDepth > 0 ? `${voiceParams.vibratoDepth}ct` : 'AUTO'}
                        </span>
                      </div>
                    </Tooltip>
                  </div>
                )}

                {isVoiceSwap && (
                  <div className="deck-dual-sliders-row deck-secondary-ctrl">
                    <Tooltip
                      title={`${fryLabel} · ${Math.round(voiceParams.fryCorrection * 100)}%`}
                      description="Smooth vocal fry and low-register breath grit during conversion"
                    >
                      <div className="deck-dual-slider-cell">
                        <span className="deck-dual-lbl">{fryLabel.toUpperCase()}</span>
                        <div
                          className="deck-range-wrap"
                          style={{
                            '--range-pct': `${Math.round(
                              ((voiceParams.fryCorrection - fryMin) /
                                Math.max(0.01, fryMax - fryMin)) *
                                100,
                            )}%`,
                            '--range-color': 'var(--accent)',
                          } as React.CSSProperties}
                        >
                          <input
                            type="range"
                            aria-label={fryLabel}
                            min={Math.round(fryMin * 100)}
                            max={Math.round(fryMax * 100)}
                            step={Math.max(1, Math.round(fryStep * 100))}
                            value={Math.round(voiceParams.fryCorrection * 100)}
                            onChange={(e) =>
                              onParametersChange({
                                ...parameters,
                                fryCorrection: Number((Number(e.target.value) / 100).toFixed(2)),
                              })
                            }
                            className="deck-range-input"
                          />
                        </div>
                        <span className="deck-slider-val is-cyan">
                          {Math.round(voiceParams.fryCorrection * 100)}%
                        </span>
                      </div>
                    </Tooltip>
                  </div>
                )}

                {task !== 'extract' && !isVoiceSwap && qualityTiers.length > 0 && (
                  <div className="deck-param-row">
                    <span className="deck-param-lbl">QUALITY</span>
                    <div className="deck-seg-group">
                      {qualityTiers.map((q) => {
                        const tierCredits = options?.tiers?.[q.id]?.credits;
                        return (
                          <Tooltip
                            key={q.id}
                            title={`Quality: ${q.label}${tierCredits ? ` (${tierCredits} CR/take)` : ''}`}
                            description={qualityDescription(q.id, q.desc)}
                          >
                            <button
                              type="button"
                              className={`deck-seg-pill ${qualityTier === q.id ? 'on-cyan' : ''}`}
                              onClick={() => handleSelectQualityTier(q.id)}
                            >
                              <span>{q.label}</span>
                              {typeof tierCredits === 'number' && (
                                <span className="deck-tier-cr-badge">{tierCredits}CR</span>
                              )}
                            </button>
                          </Tooltip>
                        );
                      })}
                    </div>
                  </div>
                )}

                {task === 'extract' && !isIsolate6Stem && separatorModes.length > 0 && (
                  <>
                    <div className="deck-param-row is-sep-row">
                      <span className="deck-param-lbl">SEPARATOR</span>
                      <div className="deck-seg-group is-wrap">
                        {separatorModes.map((sep) => (
                          <Tooltip key={sep.id} title={sep.label} description={sep.desc}>
                            <button
                              type="button"
                              className={`deck-seg-pill ${separatorMode === sep.id ? 'on-cyan' : ''}`}
                              onClick={() => handleSelectSeparator(sep)}
                            >
                              {sep.label}
                            </button>
                          </Tooltip>
                        ))}
                      </div>
                    </div>
                    <div className="deck-param-row">
                      <span className="deck-param-lbl">PASSES</span>
                      <div className="deck-seg-group">
                        {([
                          { count: 1, hint: 'Fast' },
                          { count: 2, hint: 'Clean' },
                          { count: 3, hint: 'Ultra' },
                        ] as const).map(({ count, hint }) => (
                          <button
                            key={count}
                            type="button"
                            className={`deck-seg-pill ${mimoPasses === count ? 'on-cyan' : ''}`}
                            aria-pressed={mimoPasses === count}
                            onClick={() => onParametersChange({ ...parameters, mimoPasses: count })}
                          >
                            {count} {hint}
                          </button>
                        ))}
                      </div>
                    </div>
                  </>
                )}

                {task !== 'extract' && !isVoiceSwap && (
                  <div className="deck-param-row">
                    <span className="deck-param-lbl">
                      <span className="deck-lbl-full">TAKES / CTX</span>
                      <span className="deck-lbl-short">TAKES</span>
                    </span>
                    <div className="deck-seg-group">
                      {takeCounts.map((count) => (
                        <Tooltip
                          key={count}
                          title={`${count} Take${count > 1 ? 's' : ''}`}
                          description={`Generate ${count} variation${count > 1 ? 's' : ''} into inline Takes`}
                        >
                          <button
                            type="button"
                            className={`deck-seg-pill is-num ${takesCount === count ? 'on-cyan' : ''}`}
                            onClick={() => handleSelectTakes(count)}
                          >
                            {count}×
                          </button>
                        </Tooltip>
                      ))}
                      {(task === 'lego' || task === 'edit') &&
                        visibleContextTracks.map((ctxTrack) => {
                          const active = legoContextTrackIds.includes(ctxTrack.id);
                          return (
                            <Tooltip
                              key={ctxTrack.id}
                              title={`Reference ${ctxTrack.name}`}
                              description="Condition generation rhythm and harmony against this track"
                            >
                              <button
                                type="button"
                                className={`deck-seg-pill deck-ctx-chip ${active ? 'on-green' : ''}`}
                                aria-pressed={active}
                                onClick={() => toggleContextTrack(ctxTrack.id)}
                              >
                                {active ? '✓ ' : '+ '}{ctxTrack.name}
                              </button>
                            </Tooltip>
                          );
                        })}
                      {(task === 'lego' || task === 'edit') && ctxPageCount > 1 && (
                        <Tooltip
                          title={`More Reference Tracks (${safeCtxPage + 1}/${ctxPageCount})`}
                          description="Cycle through all tracks in this arrangement"
                        >
                          <button
                            type="button"
                            className="deck-seg-pill is-num"
                            aria-label={`Next reference tracks (${safeCtxPage + 1}/${ctxPageCount})`}
                            onClick={() => setCtxPage((p) => (p + 1) % ctxPageCount)}
                          >
                            {safeCtxPage + 1}/{ctxPageCount}
                          </button>
                        </Tooltip>
                      )}
                    </div>
                  </div>
                )}

                {task !== 'extract' && !isVoiceSwap && (scoreSectionCount > 0 || midiGuideTracks.length > 0) && (
                  <div className="deck-param-row deck-secondary-ctrl">
                    <span className="deck-param-lbl">GUIDES</span>
                    <div className="deck-seg-group">
                      {scoreSectionCount > 0 && (
                        <Tooltip
                          title="Structure Plan"
                          description="Guide generation using detected song sections and timing boundaries"
                        >
                          <button
                            type="button"
                            className={`deck-seg-pill ${useScoreSections ? 'on-cyan' : ''}`}
                            aria-pressed={useScoreSections}
                            onClick={() =>
                              onParametersChange({
                                ...parameters,
                                useScoreSections: useScoreSections ? 0 : 1,
                              })
                            }
                          >
                            Structure Plan ({scoreSectionCount})
                          </button>
                        </Tooltip>
                      )}
                      {visibleMidiGuideTracks.map((mt) => {
                        const active = selectedMidiGuideId === mt.id;
                        return (
                          <Tooltip
                            key={mt.id}
                            title={`MIDI Guide · ${mt.name}`}
                            description="Condition note timing and pitch contours from this MIDI track"
                          >
                            <button
                              type="button"
                              className={`deck-seg-pill ${active ? 'on-green' : ''}`}
                              aria-pressed={active}
                              onClick={() =>
                                onParametersChange({
                                  ...parameters,
                                  midiGuideTrackId: active ? '' : mt.id,
                                })
                              }
                            >
                              {active ? '✓ ' : ''}MIDI: {mt.name}
                            </button>
                          </Tooltip>
                        );
                      })}
                      {midiGuidePageCount > 1 && (
                        <button
                          type="button"
                          className="deck-seg-pill is-num"
                          aria-label={`Next MIDI guide tracks (${safeMidiGuidePage + 1}/${midiGuidePageCount})`}
                          onClick={() => setMidiGuidePage((p) => (p + 1) % midiGuidePageCount)}
                        >
                          {safeMidiGuidePage + 1}/{midiGuidePageCount}
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {task !== 'extract' && !isVoiceSwap && (
                  <div className="deck-dual-sliders-row deck-secondary-ctrl">
                    {task === 'remix' && (
                      <Tooltip
                        title={`Morph · ${morphPct}%`}
                        description="Controls how smoothly remixed audio blends with the original structure"
                      >
                        <div className="deck-dual-slider-cell">
                          <span className="deck-dual-lbl">MORPH</span>
                          <div
                            className="deck-range-wrap"
                            style={{
                              '--range-pct': `${morphPct}%`,
                              '--range-color': 'var(--accent)',
                            } as React.CSSProperties}
                          >
                            <input
                              type="range"
                              aria-label="Blend morph"
                              min={0}
                              max={100}
                              step={1}
                              value={morphPct}
                              onChange={(e) => handleMorphChange(Number(e.target.value))}
                              className="deck-range-input"
                            />
                          </div>
                          <span className="deck-slider-val is-cyan">{morphPct}%</span>
                        </div>
                      </Tooltip>
                    )}

                    <Tooltip
                      title={`Variance · ${variancePct}%`}
                      description="Controls creative diversity across generated takes"
                    >
                      <div className="deck-dual-slider-cell">
                        <span className="deck-dual-lbl">VARIANCE</span>
                        <div
                          className="deck-range-wrap"
                          style={{
                            '--range-pct': `${variancePct}%`,
                            '--range-color': 'var(--primary)',
                          } as React.CSSProperties}
                        >
                          <input
                            type="range"
                            aria-label="Take variance"
                            min={0}
                            max={100}
                            step={1}
                            value={variancePct}
                            onChange={(e) => handleVarianceChange(Number(e.target.value))}
                            className="deck-range-input"
                          />
                        </div>
                        <span className="deck-slider-val is-green">{variancePct}%</span>
                      </div>
                    </Tooltip>
                  </div>
                )}
              </div>
            </div>
            )}

            {/* Mobile Single Compact Parameter Row: INTENSITY · 50% | PARAMS */}
            <div className="deck-mobile-param-bar">
              {task === 'edit' ? (
                <>
                  <span className="deck-mobile-param-lbl">INTENSITY</span>
                  <Tooltip
                    title={`Edit Intensity · ${effectiveEditPct}%`}
                    description={closestEditPreset?.desc ?? 'Balance between original phrasing and creative variation'}
                  >
                    <div
                      className="deck-range-wrap"
                      style={{
                        '--range-pct': `${effectiveEditPct}%`,
                        '--range-color': 'var(--primary)',
                      } as React.CSSProperties}
                    >
                      <input
                        type="range"
                        aria-label="Edit intensity"
                        min={0}
                        max={100}
                        step={1}
                        value={effectiveEditPct}
                        onChange={(e) => handleEditIntensityChange(Number(e.target.value) / 100)}
                        className="deck-range-input"
                      />
                    </div>
                  </Tooltip>
                  <span className="deck-mobile-param-val">{effectiveEditPct}%</span>
                </>
              ) : task === 'remix' && !isVoiceSwap ? (
                <>
                  <span className="deck-mobile-param-lbl">PRESERVE</span>
                  <Tooltip
                    title={`Source Preservation · ${Math.round(remixStrength * 100)}%`}
                    description={closestRemixPreset.desc || activeRemixMode.desc}
                  >
                    <div
                      className="deck-range-wrap"
                      style={{
                        '--range-pct': `${Math.round(remixStrength * 100)}%`,
                        '--range-color': 'var(--primary)',
                      } as React.CSSProperties}
                    >
                      <input
                        type="range"
                        aria-label="Remix source preservation"
                        min={5}
                        max={100}
                        step={1}
                        value={Math.round(remixStrength * 100)}
                        onChange={(e) => onRemixStrengthChange(Number(e.target.value) / 100)}
                        className="deck-range-input"
                      />
                    </div>
                  </Tooltip>
                  <span className="deck-mobile-param-val">{Math.round(remixStrength * 100)}%</span>
                </>
              ) : (
                <Tooltip title={activeSummary.title} description={activeDescription || 'Tap to customize operation parameters'}>
                  <button
                    type="button"
                    className="deck-mobile-param-summary"
                    onClick={() => setIsParamModalOpen(true)}
                  >
                    <span className="deck-mobile-param-lbl">{activeSummary.tag}</span>
                    <span className="deck-mobile-param-val">{activeSummary.value}</span>
                  </button>
                </Tooltip>
              )}
              <Tooltip title="Operation parameters" description="Configure quality, separator, takes, and fine controls">
                <button
                  type="button"
                  className="deck-mobile-params-btn"
                  onClick={() => setIsParamModalOpen(true)}
                  aria-label="Open operation parameters"
                >
                  <Sliders size={12} aria-hidden="true" />
                  <span>PARAMS</span>
                </button>
              </Tooltip>
            </div>

            {processing && (
              <div className="deck-progress-track">
                <div
                  className="deck-progress-bar"
                  style={{ '--progress-pct': `${progress ?? 18}%` } as React.CSSProperties}
                />
              </div>
            )}

            {/* Pinned Bottom Action Bar: Desktop [1× Balanced] [↑ EDIT] | Mobile [↩] [♪ LYRICS] [↑ EDIT · N CR] */}
            <div className="deck-create-footer">
              <div className="deck-footer-meta deck-desktop-only">
                {task !== 'extract' && !isVoiceSwap ? (
                  <button
                    type="button"
                    className="deck-seed-pill"
                    title="Click to configure quality, takes, and seed"
                    onClick={() => setIsParamModalOpen(true)}
                  >
                    <span>
                      {takesCount}× {qualityTier.charAt(0).toUpperCase() + qualityTier.slice(1)}
                    </span>
                    {seedValue && <span className="deck-seed-tag"> · #{seedValue}</span>}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="deck-seed-pill"
                    title="Open extraction options"
                    onClick={() => setIsParamModalOpen(true)}
                  >
                    {isIsolate6Stem
                      ? separatorMode === 'drum_kit'
                        ? '5-Pc Kit'
                        : separatorMode === 'dereverb'
                          ? 'De-Reverb'
                          : separatorMode === 'debleed'
                            ? 'De-Bleed'
                            : '6 Stems'
                      : isVoiceSwap
                        ? selectedVoice?.name || 'Voice'
                        : activeStemLabel}
                  </button>
                )}
              </div>
              <button
                type="button"
                className="deck-mobile-undo-btn"
                disabled={!canUndo || !onUndo}
                onClick={() => onUndo?.()}
                aria-label="Undo last change"
                title="Undo"
              >
                <Undo2 size={13} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="deck-lyrics-switch-btn"
                onClick={() => setActiveRightTab('lyrics')}
                aria-label="Open Lyrics"
              >
                <Music size={12} aria-hidden="true" />
                <span>LYRICS</span>
              </button>
              {processing && onCancelJob ? (
                <Tooltip title="Cancel Task" description="Abort the currently running task">
                  <button
                    type="button"
                    className="deck-submit-btn is-cancel"
                    onClick={onCancelJob}
                    aria-label="Cancel active task"
                  >
                    <X size={13} aria-hidden="true" />
                    <span>CANCEL</span>
                    {progress !== undefined && (
                      <span className="deck-submit-cr">· {Math.round(progress)}%</span>
                    )}
                  </button>
                </Tooltip>
              ) : (
                <Tooltip
                  title={`Run ${submitOpLabel}`}
                  description={taskOptionById.get(task)?.description}
                >
                  <button
                    type="button"
                    className="deck-submit-btn"
                    disabled={!options || processing}
                    onClick={onExecute}
                  >
                    <ArrowUp size={13} aria-hidden="true" />
                    <span>{submitOpLabel}</span>
                    {dynamicCredits !== null && (
                      <span className="deck-submit-cr">· {dynamicCredits} CR</span>
                    )}
                  </button>
                </Tooltip>
              )}
            </div>
          </div>
        )}

        {activeRightTab === 'lyrics' && (
          <div className="deck-lyrics-pane" role="tabpanel" aria-label="Synced Lyrics">
            <Canvas
              mode="panel"
              languages={languages}
              onExtractLyrics={onExtractLyrics}
              onAlignLyrics={onAlignLyrics}
              onOpenModal={() => setIsLyricsModalOpen(true)}
              onToggleLoop={onToggleLoop}
              onOpenCreate={handleOpenCreateFromLyrics}
              onPagerMeta={setLyricsPagerMeta}
              languageModalOpen={isLangModalOpen}
              onLanguageModalOpenChange={setIsLangModalOpen}
            />
          </div>
        )}

        {activeRightTab === 'assistant' && (
          <div className="deck-assistant-pane" role="tabpanel" aria-label="Mix Assistant">
            <Assistant branchId={activeBranch} onStatusChange={setAssistantStatus} />
          </div>
        )}
      </div>

      {/* Preserved Guide-Owned Modals */}
      <ParamsModal
        isOpen={isParamModalOpen}
        onClose={() => setIsParamModalOpen(false)}
        options={options}
        durationPresets={durationPresets}
        parameters={parameters}
        onParametersChange={onParametersChange}
        task={task}
        onSelectTask={onSelectTask}
        selectedQuality={selectedQuality}
        onQualityChange={onQualityChange}
        editMode={editMode}
        onEditModeChange={onEditModeChange}
        editStrength={editStrength}
        onEditStrengthChange={onEditStrengthChange}
        instrument={instrument}
        onSelectInstrument={handleSelectLayerInstrument}
        remixStrength={remixStrength}
        onRemixStrengthChange={onRemixStrengthChange}
        remixMode={remixMode}
        onRemixModeChange={onRemixModeChange}
        targetDuration={targetDuration}
        onTargetDurationChange={onTargetDurationChange}
        stemType={stemType}
        onStemTypeChange={onStemTypeChange}
        completePreset={activeCompletePreset.id}
        onCompletePresetChange={setCompletePreset}
        songDuration={songDuration}
        contextChipText={contextChipText}
        activeSummary={activeSummary}
        filterDescription={activeDescription}
        voices={voices}
        dynamicCredits={dynamicCredits}
        onOpenVoiceModal={onOpenVoiceModal}
        onApplySpace={handleApplySpace}
        onOpenStage={onOpenStage ? handleOpenStageClick : undefined}
        onExecute={onExecute}
      />

      <PromptModal
        isOpen={isPromptModalOpen}
        onClose={() => setIsPromptModalOpen(false)}
        task={task}
        prompt={prompt}
        onPromptChange={onPromptChange}
        placeholder={promptPlaceholder}
        promptTags={promptQuickTags}
        contextChipText={contextChipText}
        activeSummary={activeSummary}
        filterDescription={activeDescription}
        canExecute={Boolean(options)}
        onOpenParams={() => {
          setIsPromptModalOpen(false);
          setIsParamModalOpen(true);
        }}
        onOpenLyrics={() => {
          setIsPromptModalOpen(false);
          setActiveRightTab('lyrics');
        }}
        onExecute={onExecute}
      />

      <Modal
        guideOwner="ai"
        guideAnchor="editor.lyrics-editor"
        isOpen={isLyricsModalOpen}
        onClose={() => setIsLyricsModalOpen(false)}
        title={`Lyrics · ${taskLabel(task)}`}
        headerMeta={
          <>
            <span className="toolbox-lyrics-selection-badge lyrics-modal-region-badge">
              {selection
                ? `TARGET [${clock(selection.start)} – ${clock(selection.end)}]`
                : `FULL TRACK [${clock(0)} – ${clock(songDuration || 0)}]`}
            </span>
            <LyricsSync
              isTranscribing={isTranscribingLyrics}
              isAligning={isAligningLyrics}
              hasAlignedLines={hasAlignedLines}
              hasLyricsText={hasLyricsText}
              isDirty={isLyricsDirty}
              onExtract={onExtractLyrics}
              onAlign={onAlignLyrics}
              lyrics={lyrics}
              compact={false}
            />
          </>
        }
        size="lg"
      >
        <div className="toolbox-lyrics-overlay-modal">
          <Canvas
            mode="overlay"
            autoEdit={true}
            languages={languages}
            onExtractLyrics={onExtractLyrics}
            onAlignLyrics={onAlignLyrics}
            onClose={() => setIsLyricsModalOpen(false)}
          />
        </div>
      </Modal>
    </section>
  );
};
