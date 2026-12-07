import React, { useMemo, useRef, useState } from 'react';
import {
  ArrowRightCircle,
  ArrowUp,
  FilePenLine,
  Layers,
  Maximize2,
  Shuffle,
  Sliders,
  Sparkles,
  Split,
  Wand2,
  X,
} from 'lucide-react';
import { prepareViews, useGuideOwner } from '@/components/guide/owners';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { Tooltip } from '@/components/ui/tooltip';
import { useOptions, type Options } from '@/hooks/use-options';
import { useDawStore } from '@/lib/daw/store';
import { taskLabel } from '@/lib/daw/takes';
import { clock, duration as formatDuration } from '@/lib/format';
import type { Task } from '@/lib/schema';
import { isLyricsAlignmentDirty } from '../lyrics/align';
import { Canvas } from '../lyrics/canvas';
import { LyricsSync } from '../lyrics/sync';
import {
  deriveExtendPresets,
  ParamsModal,
  resolveDeckLists,
  resolveEditIntensity,
  resolveQualityOptions,
  type Summary,
} from './params';
import { DeckMicroPreview, OperationMiniGraphic } from './preview';
import { PromptModal } from './prompt';

export interface DeckProps {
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
  isFocusedMobile?: boolean;
  onFocusMobile?: () => void;
  promptInputRef?: React.RefObject<HTMLInputElement | null>;
}

const ACTION_ICONS = {
  edit: Sparkles,
  lego: Layers,
  complete: Wand2,
  extend: ArrowRightCircle,
  remix: Shuffle,
  extract: Split,
} as const;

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
  isFocusedMobile = false,
  onFocusMobile,
  promptInputRef,
}) => {
  const songId = useDawStore((s) => s.songId);
  const tracks = useDawStore((s) => s.tracks);
  const selection = useDawStore((s) => s.selection);
  const songDuration = useDawStore((s) => s.duration);
  const takes = useDawStore((s) => s.takes);
  const lyrics = useDawStore((s) => s.lyrics ?? '');
  const hasExistingLyrics = useDawStore((s) => s.hasExistingLyrics);
  const isTranscribingLyrics = useDawStore((s) => s.isTranscribingLyrics);
  const lyricsAlignment = useDawStore((s) => s.lyricsAlignment ?? null);
  const isAligningLyrics = useDawStore((s) => s.isAligningLyrics);

  const { data: fullOptions } = useOptions();
  const durationPresets = fullOptions?.generation?.durationPresets;

  const [isPromptModalOpen, setIsPromptModalOpen] = useState<boolean>(false);
  const [isParamModalOpen, setIsParamModalOpen] = useState<boolean>(false);
  const [isLyricsModalOpen, setIsLyricsModalOpen] = useState<boolean>(false);
  const [completePreset, setCompletePreset] = useState<string>('');

  const guideView = { isPromptModalOpen, isParamModalOpen, isLyricsModalOpen };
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
      const result = prepareViews(
        guideView,
        () => guideViewRef.current,
        {
          isPromptModalOpen: setIsPromptModalOpen,
          isParamModalOpen: setIsParamModalOpen,
          isLyricsModalOpen: setIsLyricsModalOpen,
        },
        {
          isPromptModalOpen: step.id === 'I1',
          isParamModalOpen: ['I3', 'I4', 'I5', 'I6', 'I7', 'I8'].includes(step.id),
          isLyricsModalOpen: step.id === 'I2',
        },
      );
      return {
        ...result,
        target: ['I3', 'I4', 'I5', 'I6', 'I7', 'I8'].includes(step.id)
          ? `ai.${({ I3: 'edit', I4: 'lego', I5: 'extend', I6: 'complete', I7: 'remix', I8: 'extract' } as const)[step.id as 'I3']}-parameters`
          : undefined,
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
  const masterTrack = tracks.find((t) => t.id === 'master');

  const trackName = selectedTake
    ? `#${selectedTake.take_number} ${taskLabel(selectedTake.task)}`
    : selectedTrackId === 'master'
      ? 'MASTER'
      : selectedTrack?.name || 'MASTER';

  const rangeText = selection ? `${clock(selection.start)}–${clock(selection.end)}` : null;
  const contextChipText = rangeText ? `${trackName} · ${rangeText}` : trackName;

  const selectionRatio = useMemo(() => {
    if (!selection || !songDuration || songDuration <= 0) return null;
    return {
      start: Math.max(0, Math.min(1, selection.start / songDuration)),
      end: Math.max(0, Math.min(1, selection.end / songDuration)),
    };
  }, [selection, songDuration]);

  const previewClip = matchedTrack?.clips?.[0] ?? (!selectedTake ? selectedTrack?.clips?.[0] : undefined) ?? masterTrack?.clips?.[0];
  const previewPeaks = matchedTrack?.clips?.[0]?.peaks ?? (!selectedTake ? previewClip?.peaks : undefined);
  const previewAudioUrl = matchedTrack?.clips?.[0]?.url ?? selectedTake?.url ?? masterTrack?.clips?.[0]?.url;

  const {
    aiTasks,
    editPresets,
    remixPresets,
    remixModes,
    completePresets,
    instrumentList,
    stemList,
  } = useMemo(() => resolveDeckLists(options), [options]);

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
      : {
          id: editMode,
          mode: editMode,
          strength: effectiveEditVal,
          label: `${effectiveEditPct}%`,
          shortLabel: editMode,
          desc: '',
        };

  const handleEditIntensityChange = (val0to1: number) => {
    const next = resolveEditIntensity(val0to1);
    onEditModeChange(next.mode);
    onEditStrengthChange(next.strength);
  };

  const handleSelectLayerInstrument = (nextInst: string) => {
    onInstrumentChange(nextInst);
    if (nextInst === 'vocals' || nextInst === 'backing_vocals') {
      setIsParamModalOpen(false);
      setIsLyricsModalOpen(true);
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
    remixModes[0] ?? {
      id: remixMode,
      label: remixMode,
      desc: '',
    };

  const activeInstrumentLabel =
    instrumentList.find((i) => i.id === instrument)?.label ?? instrument;
  const activeStemLabel = stemList.find((s) => s.id === stemType)?.label ?? stemType;
  const activeCompletePreset =
    completePresets.find((p) => p.id === completePreset) ??
    completePresets[0] ?? {
      id: completePreset,
      label: completePreset,
      classes: String(parameters.trackClasses || ''),
      desc: '',
    };

  const getParamSummary = (actionId: string): Summary => {
    if (actionId === 'edit') {
      return {
        tag: 'INTENSITY',
        value: `${closestEditPreset.shortLabel} · ${effectiveEditPct}%`,
        shortVal: `${effectiveEditPct}%`,
        title: 'Edit Intensity & Crossfade',
      };
    }
    if (actionId === 'lego') {
      const shortInst =
        instrument === 'backing_vocals' ? 'Backing' : activeInstrumentLabel.split(' ')[0];
      return {
        tag: 'STEM',
        value: activeInstrumentLabel,
        shortVal: shortInst,
        title: 'Layer Instrument',
      };
    }
    if (actionId === 'extract') {
      const shortStem = stemType === 'backing_vocals' ? 'Backing' : activeStemLabel.split(' ')[0];
      return {
        tag: 'TARGET',
        value: activeStemLabel,
        shortVal: shortStem,
        title: 'Target Stem to Isolate',
      };
    }
    if (actionId === 'extend') {
      return {
        tag: 'LENGTH',
        value: `+${addedExtendSec}s (${formatDuration(targetDuration)})`,
        shortVal: `+${addedExtendSec}s`,
        title: 'Extension Target Length & Seam',
      };
    }
    if (actionId === 'remix') {
      return {
        tag: 'BLEND',
        value: `${closestRemixPreset.shortLabel} · ${Math.round(remixStrength * 100)}%`,
        shortVal: `${Math.round(remixStrength * 100)}%`,
        title: 'Remix Mode & Source Preservation',
      };
    }
    if (actionId === 'complete') {
      return {
        tag: 'FOCUS',
        value: activeCompletePreset.label,
        shortVal: activeCompletePreset.label.split(' ')[0],
        title: 'Accompaniment Focus & Stems',
      };
    }
    return { tag: 'PARAM', value: 'Configure', shortVal: 'CFG', title: 'Configure Parameters' };
  };

  const getFilterDescription = (actionId: string): string => {
    if (actionId === 'edit') return closestEditPreset.desc;
    if (actionId === 'lego') {
      return instrument === 'vocals' || instrument === 'backing_vocals'
        ? `Adds ${activeInstrumentLabel} stem — opens Lyrics Canvas to write or sync lines`
        : `Layers new ${activeInstrumentLabel} stem locked to your arrangement`;
    }
    if (actionId === 'extract') {
      return `Isolates ${activeStemLabel} into its own dedicated track lane`;
    }
    if (actionId === 'extend') {
      return `Seamlessly extends arrangement to ${formatDuration(targetDuration)} total duration`;
    }
    if (actionId === 'remix') {
      return activeRemixMode.desc
        ? `${activeRemixMode.label} — ${closestRemixPreset.desc}`
        : closestRemixPreset.desc;
    }
    if (actionId === 'complete') return activeCompletePreset.desc;
    return '';
  };

  const promptPlaceholder =
    task === 'edit'
      ? 'Describe section edit (e.g. punchy bass fill, soaring vocal hook)...'
      : task === 'lego'
        ? 'Describe new stem layer (e.g. funk bassline, airy vocal harmony)...'
        : task === 'extend'
          ? 'Describe continuation (e.g. building outro, drum breakdown)...'
          : task === 'remix'
            ? 'Describe remix style (e.g. analog synthwave, acoustic)...'
            : 'Describe accompaniment arrangement...';

  const activeSummary = getParamSummary(task);
  const activeDescription = getFilterDescription(task);
  const visualIntensity =
    task === 'edit' ? effectiveEditVal : task === 'remix' ? remixStrength : 0.65;

  const hasLyricsText = lyrics.trim().length > 0;
  const hasAlignedLines = hasExistingLyrics || (lyricsAlignment?.lines?.length ?? 0) > 0;
  const isLyricsDirty = useMemo(
    () => isLyricsAlignmentDirty(lyrics, lyricsAlignment),
    [lyrics, lyricsAlignment],
  );

  return (
    <section
      aria-label="AI Studio"
      className={`deck-bento-row ${isFocusedMobile ? 'is-mobile-focused' : 'is-mobile-folded'}`}
      onClick={() => {
        if (!isFocusedMobile && onFocusMobile) {
          onFocusMobile();
        }
      }}
    >
      <div
        className="deck-unified-block"
        role="tablist"
        data-guide="ai.operations"
        aria-label="AI Studio Operations"
      >
        {aiTasks
          .filter((action) => action.id in ACTION_ICONS)
          .map((action) => {
            const ActionIcon = ACTION_ICONS[action.id as keyof typeof ACTION_ICONS];
            const isCurrent = task === action.id;
            const shortName = taskLabel(action.id).toUpperCase();
            const summary = getParamSummary(action.id);

            return (
              <div
                key={action.id}
                className={`deck-op-item ${isCurrent ? 'is-open' : 'is-closed'}`}
                data-op={action.id}
              >
                {isCurrent ? (
                  <div
                    className="deck-selected-pane"
                    role="tabpanel"
                    aria-label={`${action.label} workspace`}
                  >
                    {optionsError && (
                      <p role="alert" className="toolbox-error-alert">
                        {optionsError}
                      </p>
                    )}

                    <div className="deck-selected-header">
                      <div className="deck-context-cluster">
                        <span className="deck-active-op-pill" aria-label={action.label}>
                          <ActionIcon size={13} />
                          <span>{shortName}</span>
                        </span>

                        <Tooltip
                          title="Active target track and timeline region"
                          className="deck-target-chip-wrap"
                        >
                          <span className="deck-target-chip">
                            <span className="deck-target-track">{trackName}</span>
                            {rangeText && (
                              <span className="deck-target-range">
                                {rangeText}
                                <Tooltip title="Clear timeline section selection">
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
                                </Tooltip>
                              </span>
                            )}
                          </span>
                        </Tooltip>

                        <Tooltip
                          title={activeSummary.title}
                          description={`${activeDescription} — Click to open granular parameter settings`}
                        >
                          <button
                            type="button"
                            className="deck-param-trigger-btn"
                            onClick={() => setIsParamModalOpen(true)}
                          >
                            <span className="deck-param-tag">{activeSummary.tag}</span>
                            <span className="deck-param-val">{activeSummary.value}</span>
                            <Sliders size={11} />
                          </button>
                        </Tooltip>
                      </div>

                      <div className="deck-header-right">
                        {qualityOptions.length > 1 && (
                          <div
                            className="deck-quality-pills"
                            role="group"
                            aria-label="Generation engine mode"
                          >
                            {qualityOptions.map((q) => (
                              <Tooltip
                                key={q.id}
                                title={q.label}
                                description={`Generation engine mode: ${q.label}`}
                              >
                                <button
                                  type="button"
                                  className={`deck-quality-pill ${selectedQuality === q.id ? 'active' : ''}`}
                                  onClick={() => onQualityChange(q.id)}
                                >
                                  {q.label.toUpperCase()}
                                </button>
                              </Tooltip>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>

                    <div className="deck-open-brief">
                      <div className="deck-open-copy">
                        <p className="deck-open-desc">{action.description}</p>
                        <span className="deck-open-param-desc">{activeDescription}</span>
                      </div>
                      <div className="deck-inline-presets">
                        {task === 'edit' &&
                          editPresets.slice(0, 4).map((preset) => (
                            <button
                              key={preset.id}
                              type="button"
                              className={`deck-inline-chip ${closestEditPreset.id === preset.id ? 'active' : ''}`}
                              onClick={() => handleEditIntensityChange(preset.strength)}
                            >
                              {preset.shortLabel}
                            </button>
                          ))}
                        {task === 'lego' &&
                          instrumentList.slice(0, 5).map((inst) => (
                            <button
                              key={inst.id}
                              type="button"
                              className={`deck-inline-chip ${instrument === inst.id ? 'active' : ''}`}
                              onClick={() => handleSelectLayerInstrument(inst.id)}
                            >
                              {inst.label}
                            </button>
                          ))}
                        {task === 'extend' &&
                          extendPresets.slice(0, 4).map((preset) => (
                            <button
                              key={preset.value}
                              type="button"
                              className={`deck-inline-chip ${Math.abs(Math.round(targetDuration) - preset.value) <= 2 ? 'active' : ''}`}
                              onClick={() => onTargetDurationChange(preset.value)}
                            >
                              {preset.shortLabel}
                            </button>
                          ))}
                        {task === 'remix' &&
                          remixPresets.slice(0, 4).map((preset) => (
                            <button
                              key={preset.value}
                              type="button"
                              className={`deck-inline-chip ${closestRemixPreset.value === preset.value ? 'active' : ''}`}
                              onClick={() => onRemixStrengthChange(preset.value)}
                            >
                              {preset.shortLabel}
                            </button>
                          ))}
                        {task === 'complete' &&
                          completePresets.slice(0, 3).map((preset) => (
                            <button
                              key={preset.id}
                              type="button"
                              className={`deck-inline-chip ${activeCompletePreset.id === preset.id ? 'active' : ''}`}
                              onClick={() => {
                                setCompletePreset(preset.id);
                                onParametersChange({ ...parameters, trackClasses: preset.classes });
                              }}
                            >
                              {preset.label}
                            </button>
                          ))}
                      </div>
                      <div className="deck-open-visual" aria-hidden="true">
                        <DeckMicroPreview
                          task={task}
                          audioUrl={previewAudioUrl}
                          peaks={previewPeaks}
                          selectionRatio={selectionRatio}
                          intensity={visualIntensity}
                        />
                      </div>
                    </div>

                    <div className="deck-selected-main">
                      {task !== 'extract' ? (
                        <div className="toolbox-prompt-box-wrapper deck-prompt-wrapper">
                          <input
                            ref={promptInputRef}
                            type="text"
                            name="studio-prompt"
                            aria-label="AI Studio Prompt"
                            className="toolbox-prompt-input"
                            placeholder={promptPlaceholder}
                            value={prompt}
                            onChange={(e) => onPromptChange(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' && options) {
                                onExecute();
                              }
                            }}
                          />
                          <Tooltip
                            title="Expand Prompt Editor"
                            description="Open full-size prompt editor with style tags"
                          >
                            <button
                              type="button"
                              className="daw-ui-btn toolbox-prompt-expand-btn"
                              onClick={() => setIsPromptModalOpen(true)}
                              aria-label="Expand prompt editor"
                            >
                              <Maximize2 size={12} />
                              <span className="prompt-expand-label">EXPAND</span>
                            </button>
                          </Tooltip>
                        </div>
                      ) : (
                        <div className="deck-extract-banner">
                          <span className="deck-extract-hint">EXTRACT:</span>
                          <div className="deck-extract-chips">
                            {stemList.slice(0, 6).map((stem) => (
                              <button
                                key={stem.id}
                                type="button"
                                className={`deck-extract-chip ${stemType === stem.id ? 'active' : ''}`}
                                onClick={() => onStemTypeChange(stem.id)}
                              >
                                {stem.label}
                              </button>
                            ))}
                            {stemList.length > 6 && (
                              <button
                                type="button"
                                className="deck-extract-chip more"
                                onClick={() => setIsParamModalOpen(true)}
                              >
                                MORE…
                              </button>
                            )}
                          </div>
                        </div>
                      )}

                      <div className="deck-selected-actions">
                        {task !== 'extract' && (
                          <Tooltip
                            title="Lyrics Canvas"
                            description="Write, edit, or sync lyrics for this AI operation"
                          >
                            <button
                              type="button"
                              aria-label="Edit Lyrics"
                              className={`daw-ui-btn toolbox-edit-lyrics-btn ${
                                (task === 'lego' &&
                                  (instrument === 'vocals' || instrument === 'backing_vocals')) ||
                                hasLyricsText
                                  ? 'active'
                                  : ''
                              }`}
                              onClick={() => setIsLyricsModalOpen(true)}
                            >
                              <FilePenLine size={13} />
                              <span className="edit-lyrics-btn-label">LYRICS</span>
                            </button>
                          </Tooltip>
                        )}

                        <Tooltip
                          title={taskLabel(task)}
                          description="Execute AI audio operation (Enter)"
                        >
                          <Button
                            variant="primary"
                            size="sm"
                            className="toolbox-execute-btn"
                            disabled={!options}
                            onClick={onExecute}
                          >
                            <ArrowUp size={13} />
                            <span>{taskLabel(task)}</span>
                          </Button>
                        </Tooltip>
                      </div>
                    </div>

                    {processing && (
                      <div className="toolbox-progress-box">
                        <div className="toolbox-progress-track">
                          <div
                            className="toolbox-progress-bar"
                            style={{ '--progress-pct': `${progress ?? 15}%` } as React.CSSProperties}
                          />
                        </div>
                      </div>
                    )}
                  </div>
                ) : (
                  <Tooltip
                    title={action.label}
                    description={`${action.description} (${summary.tag}: ${summary.value})`}
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={false}
                      className="deck-op-tile"
                      onClick={() => {
                        onSelectTask(action.id as Task);
                        onFocusMobile?.();
                      }}
                    >
                      <div className="deck-op-tile-top">
                        <ActionIcon size={14} className="deck-op-tile-icon" />
                      </div>
                      <OperationMiniGraphic actionId={action.id} isActive={false} />
                      <span className="deck-op-tile-label">{shortName}</span>
                    </button>
                  </Tooltip>
                )}
              </div>
            );
          })}
      </div>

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
          setIsLyricsModalOpen(true);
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
