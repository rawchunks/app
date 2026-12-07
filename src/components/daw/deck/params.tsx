import React, { useMemo } from 'react';
import { ArrowUp } from 'lucide-react';
import {
  useOptions,
  type Choice,
  type DurationPresetOption,
  type Options,
} from '@/hooks/use-options';
import { Modal } from '@/components/ui/modal';
import { Button } from '@/components/ui/button';
import { Slider } from '@/components/ui/slider';
import { Tooltip } from '@/components/ui/tooltip';
import { taskLabel } from '@/lib/daw/takes';
import { duration as formatDuration } from '@/lib/format';
import type { Task } from '@/lib/schema';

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
): ExtendPreset[] {
  if (!bounds) return [];
  const baseDur = Math.max(bounds.min, Math.ceil(currentDuration || bounds.min));
  const maxDur = bounds.max;
  if (baseDur >= maxDur) return [];

  const deltas = [15, 30, 45, 60, 120];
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
  const stemList = instrumentList.length > 0 ? instrumentList : (options?.stems ?? []);
  return {
    aiTasks,
    editPresets,
    remixPresets,
    remixModes,
    completePresets,
    instrumentList,
    trackClassesOptions,
    stemList,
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
  remixMode: 'style' | 'preserve';
  onRemixModeChange: (mode: 'style' | 'preserve') => void;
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
  onExecute,
}) => {
  const { data: queryOptions } = useOptions();
  const options = optionsProp ?? queryOptions?.editing;
  const durationPresets = durationPresetsProp ?? queryOptions?.generation?.durationPresets;

  const {
    editPresets,
    remixPresets,
    remixModes,
    completePresets,
    instrumentList,
    trackClassesOptions,
    stemList,
  } = useMemo(() => resolveDeckLists(options), [options]);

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
  const activeStemLabel = stemList.find((s) => s.id === stemType)?.label ?? stemType;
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
    parameters.qualityTier === 'studio' ||
    parameters.qualityTier === 'master'
      ? parameters.qualityTier
      : selectedQuality === 'turbo'
        ? 'fast'
        : 'studio'
  ) as 'fast' | 'studio' | 'master';
  const separatorMode = String(parameters.separatorMode || 'pro-vocals');
  const batchSize = Math.max(1, Math.min(4, Math.round(Number(parameters.batchSize) || 2)));
  const morphVal = Number.isFinite(Number(parameters.flowEditNMax))
    ? Math.max(0, Math.min(1, Number(parameters.flowEditNMax)))
    : 0.25;
  const varianceVal = Number.isFinite(Number(parameters.retakeVariance))
    ? Math.max(0, Math.min(1, Number(parameters.retakeVariance)))
    : 0.5;

  const handleSelectQualityTier = (tier: 'fast' | 'studio' | 'master') => {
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
      title={`AI STUDIO PARAMETERS // ${taskLabel(task).toUpperCase()}`}
      size="md"
    >
      <div className="toolbox-param-modal">
        <div className="toolbox-param-modal-header">
          <div className="toolbox-param-modal-badges">
            <span className="toolbox-prompt-modal-badge">{contextChipText}</span>
            <span className="toolbox-param-modal-current">
              {activeSummary.tag}: {activeSummary.value}
            </span>
          </div>
          {filterDescription && <p className="toolbox-param-modal-desc">{filterDescription}</p>}
        </div>

        {task === 'edit' && (
          <>
            {editPresets.length > 0 && (
              <div className="toolbox-param-section">
                <div className="toolbox-param-section-head">
                  <span className="daw-field-label">PRESELECT INTENSITY PROFILES</span>
                  <span className="toolbox-param-readout-tag">
                    {(closestEditPreset?.label ?? `${effectiveEditPct}%`).toUpperCase()}
                  </span>
                </div>
                <div className="toolbox-param-presets-grid cols-5">
                  {editPresets.map((preset) => {
                    const isSelected = closestEditPreset?.id === preset.id;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        className={`toolbox-param-preset-btn ${isSelected ? 'active' : ''}`}
                        onClick={() => handleEditIntensityChange(preset.strength)}
                      >
                        <span className="preset-btn-title">{preset.shortLabel}</span>
                        <span className="preset-btn-val">{Math.round(preset.strength * 100)}%</span>
                        <span className="preset-btn-sub">{preset.desc}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="toolbox-param-section">
              <div className="toolbox-param-section-head">
                <span className="daw-field-label">GRANULAR EDIT INTENSITY</span>
                <span className="toolbox-param-readout-val">{effectiveEditPct}%</span>
              </div>
              <div className="toolbox-param-slider-row">
                <button
                  type="button"
                  className="toolbox-param-step-btn"
                  onClick={() => handleEditIntensityChange(effectiveEditVal - 0.05)}
                >
                  -5%
                </button>
                <Slider
                  min={0}
                  max={1}
                  step={0.01}
                  value={effectiveEditVal}
                  defaultValue={editPresets[Math.floor(editPresets.length / 2)]?.strength}
                  onChange={handleEditIntensityChange}
                />
                <button
                  type="button"
                  className="toolbox-param-step-btn"
                  onClick={() => handleEditIntensityChange(effectiveEditVal + 0.05)}
                >
                  +5%
                </button>
              </div>
              {editPresets.length >= 3 && (
                <div className="toolbox-param-scale-labels">
                  <span>
                    {Math.round(editPresets[0].strength * 100)}% ({editPresets[0].shortLabel})
                  </span>
                  <span>
                    {Math.round(editPresets[Math.floor(editPresets.length / 2)].strength * 100)}% (
                    {editPresets[Math.floor(editPresets.length / 2)].shortLabel})
                  </span>
                  <span>
                    {Math.round(editPresets[editPresets.length - 1].strength * 100)}% (
                    {editPresets[editPresets.length - 1].shortLabel})
                  </span>
                </div>
              )}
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
                </div>
              </div>
            )}
          </>
        )}

        {task === 'lego' && (
          <div className="toolbox-param-section">
            <div className="toolbox-param-section-head">
              <span className="daw-field-label">PRESELECT INSTRUMENT LAYER</span>
              <span className="toolbox-param-readout-tag">{activeInstrumentLabel.toUpperCase()}</span>
            </div>
            <div className="toolbox-param-presets-grid cols-4">
              {instrumentList.map((inst) => {
                const isSelected = instrument === inst.id;
                return (
                  <button
                    key={inst.id}
                    type="button"
                    className={`toolbox-param-preset-btn compact ${isSelected ? 'active' : ''}`}
                    onClick={() => onSelectInstrument(inst.id)}
                  >
                    <span className="preset-btn-title">{inst.label}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {task === 'extend' && (
          <>
            {extendPresets.length > 0 && (
              <div className="toolbox-param-section">
                <div className="toolbox-param-section-head">
                  <span className="daw-field-label">PRESELECT EXTENSION LENGTH</span>
                  <span className="toolbox-param-readout-tag">
                    +{addedExtendSec}S ({formatDuration(targetDuration)})
                  </span>
                </div>
                <div className="toolbox-param-presets-grid cols-3">
                  {extendPresets.map((preset) => {
                    const isSelected = Math.abs(Math.round(targetDuration) - preset.value) <= 2;
                    return (
                      <button
                        key={preset.value}
                        type="button"
                        className={`toolbox-param-preset-btn ${isSelected ? 'active' : ''}`}
                        onClick={() => onTargetDurationChange(preset.value)}
                      >
                        <span className="preset-btn-title">{preset.shortLabel}</span>
                        <span className="preset-btn-val">{formatDuration(preset.value)}</span>
                        <span className="preset-btn-sub">{preset.label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="toolbox-param-section">
              <div className="toolbox-param-section-head">
                <span className="daw-field-label">GRANULAR TARGET DURATION</span>
                <span className="toolbox-param-readout-val">
                  {formatDuration(targetDuration)} (+{addedExtendSec}s)
                </span>
              </div>
              <div className="toolbox-param-slider-row">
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
                <Slider
                  min={minExtendDur}
                  max={maxExtendDur}
                  step={1}
                  value={Math.max(minExtendDur, Math.min(maxExtendDur, Math.round(targetDuration)))}
                  onChange={(val) => onTargetDurationChange(Math.round(val))}
                />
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
              </div>
              <div className="toolbox-param-scale-labels">
                <span>Min: {formatDuration(minExtendDur)}</span>
                <span>Source: {formatDuration(baseDur)}</span>
                <span>Max: {formatDuration(maxExtendDur)}</span>
              </div>
            </div>
          </>
        )}

        {task === 'complete' && (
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
                      <button
                        key={preset.id}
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
                    <button
                      key={inst.id}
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
                  );
                })}
              </div>
            </div>
          </>
        )}

        {task === 'remix' && (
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

            {remixPresets.length > 0 && (
              <div className="toolbox-param-section">
                <div className="toolbox-param-section-head">
                  <span className="daw-field-label">PRESELECT REMIX PROFILES</span>
                  <span className="toolbox-param-readout-tag">
                    {(closestRemixPreset?.label ?? `${Math.round(remixStrength * 100)}%`).toUpperCase()}
                  </span>
                </div>
                <div className="toolbox-param-presets-grid cols-4">
                  {remixPresets.map((preset) => {
                    const isSelected = closestRemixPreset?.value === preset.value;
                    return (
                      <button
                        key={preset.value}
                        type="button"
                        className={`toolbox-param-preset-btn ${isSelected ? 'active' : ''}`}
                        onClick={() => onRemixStrengthChange(preset.value)}
                      >
                        <span className="preset-btn-title">{preset.shortLabel}</span>
                        <span className="preset-btn-val">{Math.round(preset.value * 100)}%</span>
                        <span className="preset-btn-sub">{preset.desc}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="toolbox-param-section">
              <div className="toolbox-param-section-head">
                <span className="daw-field-label">
                  {(remixParam?.label ?? 'Source preservation').toUpperCase()}
                </span>
                <span className="toolbox-param-readout-val">
                  {Math.round(remixStrength * 100)}%
                </span>
              </div>
              <div className="toolbox-param-slider-row">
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
                <Slider
                  min={remixMin}
                  max={remixMax}
                  step={0.01}
                  value={Math.max(remixMin, Math.min(remixMax, remixStrength))}
                  defaultValue={sortedRemixPresets[Math.floor(sortedRemixPresets.length / 2)]?.value}
                  onChange={(val) => onRemixStrengthChange(Number(val.toFixed(2)))}
                />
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
              </div>
              {sortedRemixPresets.length >= 2 && (
                <div className="toolbox-param-scale-labels">
                  <span>
                    {Math.round(sortedRemixPresets[0].value * 100)}% (
                    {sortedRemixPresets[0].shortLabel})
                  </span>
                  <span>
                    {Math.round(
                      sortedRemixPresets[Math.floor(sortedRemixPresets.length / 2)].value * 100,
                    )}
                    % ({sortedRemixPresets[Math.floor(sortedRemixPresets.length / 2)].shortLabel})
                  </span>
                  <span>{Math.round(remixMax * 100)}% (Keep Original)</span>
                </div>
              )}
            </div>
          </>
        )}

        {task === 'extract' && (
          <div className="toolbox-param-section">
            <div className="toolbox-param-section-head">
              <span className="daw-field-label">PRESELECT ISOLATION TARGET</span>
              <span className="toolbox-param-readout-tag">{activeStemLabel.toUpperCase()}</span>
            </div>
            <div className="toolbox-param-presets-grid cols-3">
              {stemList.map((stem) => {
                const isSelected = stemType === stem.id;
                return (
                  <button
                    key={stem.id}
                    type="button"
                    className={`toolbox-param-preset-btn compact ${isSelected ? 'active' : ''}`}
                    onClick={() => onStemTypeChange(stem.id)}
                  >
                    <span className="preset-btn-title">{stem.label}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <div className="toolbox-param-section">
          <div className="toolbox-param-section-head">
            <span className="daw-field-label">QUALITY &amp; SEPARATOR</span>
            <span className="toolbox-param-readout-tag">
              {qualityTier.toUpperCase()} · {batchSize} TAKE{batchSize > 1 ? 'S' : ''}
            </span>
          </div>
          <div className="toolbox-param-chip-list">
            {(
              [
                { id: 'fast', label: 'FAST' },
                { id: 'studio', label: 'STUDIO' },
                { id: 'master', label: 'MASTER' },
              ] as const
            ).map((tier) => (
              <button
                key={tier.id}
                type="button"
                className={`toolbox-param-chip ${qualityTier === tier.id ? 'active' : ''}`}
                onClick={() => handleSelectQualityTier(tier.id)}
              >
                {tier.label}
              </button>
            ))}
          </div>
          <div className="toolbox-param-chip-list">
            {(
              [
                { id: 'pro-vocals', model: 'bs_roformer', label: 'PRO VOCALS' },
                { id: 'hybrid', model: 'hybrid', label: 'HYBRID' },
                { id: 'standard', model: 'htdemucs', label: 'STANDARD' },
              ] as const
            ).map((sep) => (
              <button
                key={sep.id}
                type="button"
                className={`toolbox-param-chip ${separatorMode === sep.id ? 'active' : ''}`}
                onClick={() =>
                  onParametersChange({
                    ...parameters,
                    separatorMode: sep.id,
                    separatorModel: sep.model,
                  })
                }
              >
                {sep.label}
              </button>
            ))}
            {[1, 2, 3, 4].map((n) => (
              <button
                key={n}
                type="button"
                className={`toolbox-param-chip ${batchSize === n ? 'active' : ''}`}
                onClick={() => onParametersChange({ ...parameters, batchSize: n })}
              >
                {n} TAKE{n > 1 ? 'S' : ''}
              </button>
            ))}
          </div>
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
        </div>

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
            <span>{taskLabel(task).toUpperCase()}</span>
          </Button>
        </div>
      </div>
    </Modal>
  );
};
