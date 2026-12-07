import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  ArrowUp,
  Diamond,
  Layers,
  Maximize2,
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
import { useOptions, type Options } from '@/hooks/use-options';
import { dspHost } from '@/lib/daw/host';
import { useDawStore } from '@/lib/daw/store';
import { taskLabel } from '@/lib/daw/takes';
import type { RightTab } from '@/lib/daw/types';
import { clock, duration as formatShortTime } from '@/lib/format';
import type { Song, Task } from '@/lib/schema';
import { isLyricsAlignmentDirty } from '../lyrics/align';
import { Canvas } from '../lyrics/canvas';
import type { LyricsPagerMeta } from '../lyrics/highlight';
import { LyricsSync } from '../lyrics/sync';
import { Assistant, type AssistantStatus } from './assistant';
import {
  deriveExtendPresets,
  ParamsModal,
  resolveDeckLists,
  resolveEditIntensity,
  resolveQualityOptions,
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
  remixMode: 'style' | 'preserve';
  onRemixModeChange: (mode: 'style' | 'preserve') => void;
  targetDuration: number;
  onTargetDurationChange: (dur: number) => void;
  stemType: string;
  onStemTypeChange: (type: string) => void;
  onExecute: () => void;
  processing: boolean;
  progress?: number;
  selectedTrackId: string;
  onClearSelection: () => void;
  onToggleLoop?: () => void;
  onUndo?: () => void;
  isFocusedMobile?: boolean;
  onFocusMobile?: () => void;
  promptInputRef?: React.RefObject<HTMLTextAreaElement | HTMLInputElement | null>;
  className?: string;
}

type QualityTier = 'fast' | 'studio' | 'master';
type SeparatorMode = 'pro-vocals' | 'hybrid' | 'standard';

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

const QUALITY_TIERS: ReadonlyArray<{ id: QualityTier; label: string }> = [
  { id: 'fast', label: 'FAST' },
  { id: 'studio', label: 'STUDIO' },
  { id: 'master', label: 'MASTER' },
];

const SEPARATOR_MODES: ReadonlyArray<{
  id: SeparatorMode;
  model: 'bs_roformer' | 'hybrid' | 'htdemucs';
  label: string;
}> = [
    { id: 'pro-vocals', model: 'bs_roformer', label: 'PRO VOCALS' },
    { id: 'hybrid', model: 'hybrid', label: 'HYBRID' },
    { id: 'standard', model: 'htdemucs', label: 'STANDARD' },
  ];

function formatMobileClock(sec: number): string {
  const safe = Math.max(0, Number.isFinite(sec) ? sec : 0);
  const m = Math.floor(safe / 60);
  const s = Math.floor(safe % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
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
  onExecute,
  processing,
  progress,
  selectedTrackId,
  onClearSelection,
  onToggleLoop,
  onUndo,
  onFocusMobile,
  promptInputRef,
  className = '',
}) => {
  const songId = useDawStore((s) => s.songId);
  const tracks = useDawStore((s) => s.tracks);
  const selection = useDawStore((s) => s.selection);
  const songDuration = useDawStore((s) => s.duration);
  const bpm = useDawStore((s) => s.bpm);
  const timeSignature = useDawStore((s) => s.timeSignature);
  const takes = useDawStore((s) => s.takes);
  const lyrics = useDawStore((s) => s.lyrics ?? '');
  const vocalLanguage = useDawStore((s) => s.vocalLanguage);
  const hasExistingLyrics = useDawStore((s) => s.hasExistingLyrics);
  const isTranscribingLyrics = useDawStore((s) => s.isTranscribingLyrics);
  const lyricsAlignment = useDawStore((s) => s.lyricsAlignment ?? null);
  const isAligningLyrics = useDawStore((s) => s.isAligningLyrics);
  const activeRightTab = useDawStore((s) => s.activeRightTab);
  const setActiveRightTab = useDawStore((s) => s.setActiveRightTab);
  const canUndo = useDawStore((s) => s.past.length > 0);
  const matchTargetLufs = useDawStore((s) => s.matchTargetLufs);

  const { data: fullOptions } = useOptions();
  const durationPresets = fullOptions?.generation?.durationPresets;

  const [isPromptModalOpen, setIsPromptModalOpen] = useState(false);
  const [isParamModalOpen, setIsParamModalOpen] = useState(false);
  const [isLyricsModalOpen, setIsLyricsModalOpen] = useState(false);
  const [isLangModalOpen, setIsLangModalOpen] = useState(false);
  const [completePreset, setCompletePreset] = useState('');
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
    syncClock(dspHost.getPlayhead() || useDawStore.getState().playhead || 0);
    return dspHost.subscribeTime(syncClock);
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
          description: 'Use SECTION to select the range you want to edit.',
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
    () => deriveExtendPresets(songDuration, options?.duration, durationPresets),
    [songDuration, options?.duration, durationPresets],
  );

  const durationBounds = options?.duration;
  const baseDur = durationBounds
    ? Math.max(durationBounds.min, Math.ceil(songDuration || durationBounds.min))
    : Math.max(1, Math.ceil(songDuration || 1));
  const addedExtendSec = Math.max(0, Math.round(targetDuration - baseDur));

  // Synced Edit Intensity (pills + slider + % badge ALWAYS 100% locked together)
  const effectiveEditVal =
    editMode === 'conservative' ? 0 : editMode === 'aggressive' ? 1 : editStrength;
  const effectiveEditPct = Math.round(effectiveEditVal * 100);
  const editPillList = useMemo(() => editPresets.slice(0, 4), [editPresets]);
  const closestEditPreset = useMemo(() => {
    if (editPresets.length === 0) return null;
    return editPresets.reduce((prev, curr) =>
      Math.abs(curr.strength - effectiveEditVal) < Math.abs(prev.strength - effectiveEditVal)
        ? curr
        : prev,
    );
  }, [editPresets, effectiveEditVal]);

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
      parameters.qualityTier === 'studio' ||
      parameters.qualityTier === 'master'
      ? parameters.qualityTier
      : selectedQuality === 'turbo'
        ? 'fast'
        : 'studio'
  ) as QualityTier;

  const separatorMode = (
    parameters.separatorMode === 'pro-vocals' ||
      parameters.separatorMode === 'hybrid' ||
      parameters.separatorMode === 'standard'
      ? parameters.separatorMode
      : 'pro-vocals'
  ) as SeparatorMode;

  const takesCount = Math.max(1, Math.min(4, Math.round(Number(parameters.batchSize) || 2)));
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

  const handleSelectSeparator = (sep: (typeof SEPARATOR_MODES)[number]) => {
    onParametersChange({
      ...parameters,
      separatorMode: sep.id,
      separatorModel: sep.model,
    });
  };

  const handleSelectTakes = (count: number) => {
    onParametersChange({ ...parameters, batchSize: count });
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
    if (nextInst === 'vocals' || nextInst === 'backing_vocals') {
      setIsParamModalOpen(false);
      setActiveRightTab('lyrics');
    }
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
  const dynamicCredits = useMemo(() => {
    const taskOpt = options?.tasks?.find((t) => t.id === task);
    if (typeof taskOpt?.credits === 'number' && taskOpt.credits > 0) return taskOpt.credits;
    const modeOpt =
      options?.qualities?.find((q) => q.id === selectedQuality) ??
      options?.modes?.find((m) => m.id === selectedQuality);
    if (typeof modeOpt?.credits === 'number' && modeOpt.credits > 0) return modeOpt.credits;
    return null;
  }, [options, task, selectedQuality]);

  const promptPlaceholder =
    task === 'edit'
      ? 'Describe section edit...'
      : task === 'lego'
        ? 'Describe new stem layer...'
        : task === 'extend'
          ? 'Describe continuation...'
          : task === 'remix'
            ? 'Describe remix style...'
            : 'Describe accompaniment...';

  const hasLyricsText = lyrics.trim().length > 0;
  const hasAlignedLines = hasExistingLyrics || (lyricsAlignment?.lines?.length ?? 0) > 0;
  const isLyricsDirty = useMemo(
    () => isLyricsAlignmentDirty(lyrics, lyricsAlignment),
    [lyrics, lyricsAlignment],
  );

  const submitOpLabel = taskLabel(task).toUpperCase();

  const handleUndoClick = () => {
    if (onUndo) {
      onUndo();
    } else {
      useDawStore.getState().undo();
    }
  };

  const handleOpenCreateFromLyrics = useCallback(() => {
    onSelectTask('edit');
    setActiveRightTab('create');
  }, [onSelectTask, setActiveRightTab]);

  return (
    <section
      aria-label="AI Studio & Lyrics Dock"
      className={`deck-workbench ${className}`.trim()}
      data-right-tab={activeRightTab}
      onClick={() => onFocusMobile?.()}
    >
      {/* Top Right-Dock Switcher Bar: + CREATE | ♪ LYRICS | ✦ ASSISTANT */}
      <header className="deck-tabs-bar">
        <div className="deck-tab-group" role="tablist" aria-label="Right Workbench Tabs">
          <button
            type="button"
            role="tab"
            aria-selected={activeRightTab === 'create'}
            className={`deck-tab ${activeRightTab === 'create' ? 'active' : ''}`}
            onClick={() => setActiveRightTab('create')}
          >
            <Sparkles size={11} aria-hidden="true" />
            <span>AI EDITS</span>
          </button>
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
          <button
            type="button"
            role="tab"
            aria-selected={activeRightTab === 'assistant'}
            className={`deck-tab ${activeRightTab === 'assistant' ? 'active' : ''}`}
            onClick={() => setActiveRightTab('assistant')}
          >
            <Diamond size={11} aria-hidden="true" />
            <span>ASSISTANT</span>
          </button>
        </div>

        {/* Right-side contextual status badge */}
        <div className="deck-tab-meta">
          {activeRightTab === 'create' && (
            <span className="deck-ctx-badge">
              <span className="deck-ctx-text">{contextChipText}</span>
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
                  <X size={10} />
                </button>
              )}
            </span>
          )}

          {activeRightTab === 'lyrics' && (
            <>
              <div className="deck-lyrics-meta-desktop">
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
                <Tooltip title="Select vocal language">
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
                    <button
                      type="button"
                      className="deck-mobile-pager-arrow"
                      disabled={lyricsPagerMeta.page <= 1}
                      onClick={lyricsPagerMeta.onPrev}
                      aria-label="Previous lyrics page"
                    >
                      ‹
                    </button>
                    <span>
                      {lyricsPagerMeta.page}/{lyricsPagerMeta.totalPages}
                    </span>
                    <button
                      type="button"
                      className="deck-mobile-pager-arrow"
                      disabled={lyricsPagerMeta.page >= lyricsPagerMeta.totalPages}
                      onClick={lyricsPagerMeta.onNext}
                      aria-label="Next lyrics page"
                    >
                      ›
                    </button>
                    <span className="deck-meta-dot">·</span>
                  </>
                )}
                <span ref={mobileLyricsClockRef}>0:00</span>
              </div>
            </>
          )}

          {activeRightTab === 'assistant' && (
            <span className={`deck-lufs-badge ${assistantStatus.matched ? 'is-matched' : ''}`}>
              <span className="deck-sync-dot" aria-hidden="true" />
              <span className="deck-lufs-text">
                {assistantStatus.matched
                  ? `Δ ${Math.abs(assistantStatus.deltaLufs).toFixed(1)} LUFS`
                  : `${matchTargetLufs.toFixed(0)} LUFS`}
              </span>
            </span>
          )}
        </div>
      </header>

      {/* Body Switcher: CREATE | LYRICS | ASSISTANT */}
      <div className="deck-workbench-body">
        {activeRightTab === 'create' && (
          <div className="deck-create-pane" role="tabpanel" aria-label="Create AI Operations">
            {optionsError && (
              <p role="alert" className="deck-error-alert">
                {optionsError}
              </p>
            )}

            {/* 2×3 6-Op Action Grid */}
            <div
              className="deck-ops-grid"
              role="tablist"
              data-guide="ai.operations"
              aria-label="AI Studio Operations"
            >
              {CANONICAL_OPS.map((op) => {
                const Icon = op.icon;
                const isActive = task === op.id;
                const isDisabled = aiTasks.length > 0 && !availableTaskIds.has(op.id);
                return (
                  <button
                    key={op.id}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    disabled={isDisabled}
                    data-op={op.id}
                    className={`deck-op-btn ${isActive ? 'active' : ''}`}
                    onClick={() => onSelectTask(op.id)}
                  >
                    <Icon size={12} aria-hidden="true" />
                    <span>{op.label}</span>
                  </button>
                );
              })}
            </div>

            {/* Prompt Box + Always-Visible Expander Button (or Stem Picker for Extract) */}
            {task !== 'extract' ? (
              <div className="deck-prompt-section">
                <div className="deck-prompt-box">
                  <div className="deck-prompt-input-row">
                    <textarea
                      ref={promptInputRef as React.RefObject<HTMLTextAreaElement | null>}
                      name="studio-prompt"
                      aria-label="AI Studio Prompt"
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
                    <span className="deck-prompt-target">
                      {spacedRangeText
                        ? `TARGET: SELECTED REGION [${spacedRangeText}]`
                        : `TARGET: ${trackName} · FULL MIX`}
                    </span>
                    <span className="deck-prompt-duration">
                      {targetSec.toFixed(1)}s · {targetBars} BARS
                    </span>
                  </div>
                </div>
              </div>
            ) : (
              <div className="deck-extract-section">
                <div className="deck-extract-head">
                  <span className="deck-param-lbl">ISOLATION TARGET</span>
                  <span className="deck-pct-pill is-cyan">{activeStemLabel.toUpperCase()}</span>
                </div>
                <div className="deck-extract-grid">
                  {stemList.slice(0, 8).map((stem, idx) => (
                    <button
                      key={stem.id}
                      type="button"
                      className={`deck-seg-pill ${idx >= 4 ? 'deck-desktop-only' : ''} ${stemType === stem.id ? 'on-green' : ''}`}
                      onClick={() => onStemTypeChange(stem.id)}
                    >
                      {stem.label}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Desktop Full Synced Parameters + Unlocked GPU Options Card */}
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
                      <Tooltip title="All operation parameters">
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
                    <div className="deck-seg-group is-stretch">
                      {editPillList.map((preset) => {
                        const active = closestEditPreset?.id === preset.id;
                        return (
                          <button
                            key={preset.id}
                            type="button"
                            className={`deck-seg-pill ${active ? 'on-green' : ''}`}
                            onClick={() => handleEditIntensityChange(preset.strength)}
                          >
                            {preset.shortLabel}
                          </button>
                        );
                      })}
                    </div>
                  )}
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
                </div>
              )}

              {task === 'lego' && (
                <div className="deck-intensity-block">
                  <div className="deck-param-row">
                    <span className="deck-param-lbl">INSTRUMENT</span>
                    <div className="deck-intensity-right">
                      <span className="deck-pct-pill">{activeInstrumentLabel.toUpperCase()}</span>
                      <button
                        type="button"
                        className="deck-expand-icon-btn"
                        onClick={() => setIsParamModalOpen(true)}
                        aria-label="More instruments"
                      >
                        <Sliders size={12} />
                      </button>
                    </div>
                  </div>
                  <div className="deck-seg-group is-stretch">
                    {instrumentList.slice(0, 4).map((inst) => (
                      <button
                        key={inst.id}
                        type="button"
                        className={`deck-seg-pill ${instrument === inst.id ? 'on-green' : ''}`}
                        onClick={() => handleSelectLayerInstrument(inst.id)}
                      >
                        {inst.label}
                      </button>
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
                      <button
                        type="button"
                        className="deck-expand-icon-btn"
                        onClick={() => setIsParamModalOpen(true)}
                        aria-label="Open extension parameters"
                      >
                        <Sliders size={12} />
                      </button>
                    </div>
                  </div>
                  <div className="deck-seg-group is-stretch">
                    {extendPresets.slice(0, 4).map((preset) => (
                      <button
                        key={preset.value}
                        type="button"
                        className={`deck-seg-pill ${Math.abs(Math.round(targetDuration) - preset.value) <= 2 ? 'on-green' : ''}`}
                        onClick={() => onTargetDurationChange(preset.value)}
                      >
                        {preset.shortLabel}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {task === 'complete' && (
                <div className="deck-intensity-block">
                  <div className="deck-param-row">
                    <span className="deck-param-lbl">ARRANGEMENT</span>
                    <button
                      type="button"
                      className="deck-expand-icon-btn"
                      onClick={() => setIsParamModalOpen(true)}
                      aria-label="Configure accompaniment tracks"
                    >
                      <Sliders size={12} />
                    </button>
                  </div>
                  <div className="deck-seg-group is-stretch">
                    {completePresets.slice(0, 4).map((preset) => (
                      <button
                        key={preset.id}
                        type="button"
                        className={`deck-seg-pill ${activeCompletePreset.id === preset.id ? 'on-green' : ''}`}
                        onClick={() => {
                          setCompletePreset(preset.id);
                          onParametersChange({ ...parameters, trackClasses: preset.classes });
                        }}
                      >
                        {preset.label.split(' ')[0]}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {task === 'remix' && (
                <div className="deck-intensity-block">
                  <div className="deck-param-row">
                    <div className="deck-intensity-title">
                      <span className="deck-param-lbl">PRESERVE</span>
                      <span className="deck-intensity-name">{closestRemixPreset.shortLabel}</span>
                    </div>
                    <div className="deck-intensity-right">
                      <span className="deck-pct-pill">{Math.round(remixStrength * 100)}%</span>
                      <button
                        type="button"
                        className="deck-expand-icon-btn"
                        onClick={() => setIsParamModalOpen(true)}
                        aria-label="Open remix parameters"
                      >
                        <Sliders size={12} />
                      </button>
                    </div>
                  </div>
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
                </div>
              )}

              {task !== 'extract' && <div className="deck-param-divider" />}

              {/* Desktop Full Unlocked GPU Options */}
              <div className="deck-gpu-rows">
                <div className="deck-param-row">
                  <span className="deck-param-lbl">QUALITY</span>
                  <div className="deck-seg-group">
                    {QUALITY_TIERS.map((q) => (
                      <button
                        key={q.id}
                        type="button"
                        className={`deck-seg-pill ${qualityTier === q.id ? 'on-cyan' : ''}`}
                        onClick={() => handleSelectQualityTier(q.id)}
                      >
                        {q.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="deck-param-row">
                  <span className="deck-param-lbl">SEPARATOR</span>
                  <div className="deck-seg-group">
                    {SEPARATOR_MODES.map((sep) => (
                      <button
                        key={sep.id}
                        type="button"
                        className={`deck-seg-pill ${separatorMode === sep.id ? 'on-cyan' : ''}`}
                        onClick={() => handleSelectSeparator(sep)}
                      >
                        {sep.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="deck-param-row">
                  <span className="deck-param-lbl">TAKES</span>
                  <div className="deck-seg-group">
                    {[1, 2, 3, 4].map((count) => (
                      <button
                        key={count}
                        type="button"
                        className={`deck-seg-pill is-num ${takesCount === count ? 'on-cyan' : ''}`}
                        onClick={() => handleSelectTakes(count)}
                      >
                        {count}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Compact Side-by-Side MORPH + VARIANCE row */}
                <div className="deck-dual-sliders-row">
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
                        aria-label="Flow edit morph"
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
                        aria-label="Retake variance"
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
                </div>
              </div>
            </div>

            {/* Mobile Single Compact Parameter Row: INTENSITY · 50% | PARAMS */}
            <div className="deck-mobile-param-bar">
              {task === 'edit' ? (
                <>
                  <span className="deck-mobile-param-lbl">INTENSITY</span>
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
                  <span className="deck-mobile-param-val">{effectiveEditPct}%</span>
                </>
              ) : task === 'remix' ? (
                <>
                  <span className="deck-mobile-param-lbl">PRESERVE</span>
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
                  <span className="deck-mobile-param-val">{Math.round(remixStrength * 100)}%</span>
                </>
              ) : (
                <button
                  type="button"
                  className="deck-mobile-param-summary"
                  onClick={() => setIsParamModalOpen(true)}
                >
                  <span className="deck-mobile-param-lbl">{activeSummary.tag}</span>
                  <span className="deck-mobile-param-val">{activeSummary.value}</span>
                </button>
              )}
              <button
                type="button"
                className="deck-mobile-params-btn"
                onClick={() => setIsParamModalOpen(true)}
                aria-label="Open operation parameters"
              >
                <Sliders size={12} aria-hidden="true" />
                <span>PARAMS</span>
              </button>
            </div>

            {processing && (
              <div className="deck-progress-track">
                <div
                  className="deck-progress-bar"
                  style={{ '--progress-pct': `${progress ?? 18}%` } as React.CSSProperties}
                />
              </div>
            )}

            {/* Pinned Bottom Action Bar */}
            <div className="deck-create-footer">
              <button
                type="button"
                className="deck-mobile-undo-btn"
                disabled={!canUndo}
                onClick={handleUndoClick}
                aria-label="Undo"
              >
                <Undo2 size={13} />
              </button>
              <button
                type="button"
                className="deck-lyrics-switch-btn"
                onClick={() => setActiveRightTab('lyrics')}
              >
                <Music size={12} aria-hidden="true" />
                <span>LYRICS</span>
              </button>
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
            <Assistant onStatusChange={setAssistantStatus} />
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
        title={`LYRICS CANVAS // ${taskLabel(task).toUpperCase()}`}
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
