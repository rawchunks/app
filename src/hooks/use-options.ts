import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api/client';
import { readTimed, writeTimed } from '../lib/storage/quota';
import type { RemixMode, Scope, SpacePreset, Task } from '../lib/schema';

export interface Choice {
  id: string;
  label: string;
  credits?: number;
  eta?: string;
  description?: string;
  model?: string;
}
export type QualityTier = 'fast' | 'balanced' | 'master';
export interface QualityTierOption {
  id: QualityTier;
  label: string;
  desc: string;
}
export interface SeparatorModeOption {
  id: '6stem' | 'drum_kit' | 'dereverb' | 'debleed';
  label: string;
  desc: string;
  credits?: number;
}
export interface TagItem {
  id: string;
  label: string;
  desc: string;
}
export interface TagCategory {
  id: string;
  label: string;
  desc: string;
  max?: number;
  tags: TagItem[];
}
export interface ScaleOption {
  id: string;
  label: string;
  desc: string;
}
export interface TimeSignatureOption {
  id: '2' | '3' | '4' | '6';
  label: string;
  desc: string;
}
export interface TempoPresetOption {
  val: number;
  label: string;
  desc: string;
}
export interface DurationPresetOption {
  val: number;
  label: string;
  desc: string;
}
export interface EditPreset {
  id: string;
  mode: 'conservative' | 'balanced' | 'aggressive';
  strength: number;
  label: string;
  shortLabel: string;
  desc: string;
}
export interface RemixPreset {
  id: string;
  value: number;
  strength?: number;
  label: string;
  shortLabel: string;
  desc: string;
}
export interface RemixModeOption {
  id: RemixMode;
  label: string;
  desc: string;
}
export interface CompletePreset {
  id: string;
  label: string;
  classes: string;
  trackClasses?: string[];
  desc: string;
}
export interface SculptModeOption {
  id: string;
  label: string;
  axis: string;
  description: string;
}
export interface Parameter {
  label: string;
  type: 'number' | 'select' | 'text' | 'multiselect' | 'boolean';
  min?: number;
  max?: number;
  step?: number;
  default?: number | boolean | string;
  auto?: boolean;
  options?: Choice[];
  tasks?: Task[];
}
export interface VoiceRangeParameter {
  label: string;
  type: 'number';
  min: number;
  max: number;
  step: number;
  default: number;
  auto?: boolean;
}
export interface VoiceOptions {
  minActiveSec: number;
  maxAttempts: number;
  challengeTtlSec: number;
  policyVersion: string;
  modes?: Choice[];
  instant?: {
    credits: number;
    isolateCredits?: number;
    minSec: number;
    maxSec: number;
    maxBytesMb: number;
  };
  train?: {
    credits: number;
    minSec: number;
    recommendedSec: number;
    maxSec: number;
    maxClips: number;
    maxBytesMb: number;
  };
  parameters?: {
    resemblance?: VoiceRangeParameter;
    pitch?: VoiceRangeParameter;
    harmony?: { label: string; type: 'boolean'; default: boolean };
    blend?: VoiceRangeParameter;
    vibratoRate?: VoiceRangeParameter;
    vibratoDepth?: VoiceRangeParameter;
    fryRepair?: VoiceRangeParameter;
    spacePresets?: Array<{ id: SpacePreset; label: string }>;
  };
}
export interface Options {
  generation: {
    variations?: number;
    modes: Choice[];
    languages: Choice[];
    limits?: {
      genres: number;
      production: number;
      mood: number;
      vocal: number;
      instruments?: number;
      voiceNameMax: number;
    };
    genres?: TagCategory[];
    production?: TagCategory[];
    styles?: TagCategory[];
    moods?: TagCategory[];
    vocals?: TagCategory[];
    instruments?: TagCategory[];
    tags?: string[];
    moodTags?: string[];
    vocalTags?: string[];
    instrumentTags?: string[];
    roots?: string[];
    scales?: ScaleOption[];
    timeSignatures?: TimeSignatureOption[];
    tempoPresets?: TempoPresetOption[];
    durationPresets?: DurationPresetOption[];
    duration: { min: number; max: number; default?: number };
    parameters: Record<string, Parameter>;
  };
  editing: {
    modes: Choice[];
    tasks: (Choice & { modes: string[]; description: string })[];
    tiers?: Partial<Record<QualityTier, { model: string; steps: number; credits: number }>>;
    composer?: { credits: number };
    voice?: {
      swapCredits: number;
      captureCredits: number;
      captureIsolateCredits: number;
      trainCredits: number;
    };
    editModes: Choice[];
    stems: Choice[];
    tracks?: Choice[];
    qualities?: Choice[];
    qualityTiers?: QualityTierOption[];
    separatorModes?: SeparatorModeOption[];
    takes?: { min: number; max: number; default: number };
    extendDeltas?: number[];
    editPresets?: EditPreset[];
    remixPresets?: RemixPreset[];
    remixModes?: RemixModeOption[];
    completePresets?: CompletePreset[];
    promptTags?: string[];
    sculptModes?: SculptModeOption[];
    duration: { min: number; max: number };
    parameters: Record<string, Parameter>;
  };
  checks?: {
    enabled: boolean;
    scopes: Array<{
      id: Scope;
      label: string;
      credits: number;
      atomics: string;
      description: string;
    }>;
    thresholds: {
      caution: number;
      match: number;
    };
  };
  voices?: VoiceOptions;
  samples?: {
    minScanSec: number;
    tileTargetSec: number;
    thresholds: {
      caution: number;
      match: number;
    };
  };
  video?: {
    defaultStyle: string;
    styles: TagCategory[];
  };
}

export function useOptions() {
  const cached = useMemo(() => readTimed<Options>('music:options'), []);
  return useQuery({
    queryKey: ['music-options'],
    initialData: () => cached?.data,
    initialDataUpdatedAt: cached?.updatedAt ?? 0,
    queryFn: async ({ signal }): Promise<Options> => {
      const response = await api.fetch('/api/options', { signal });
      if (!response.ok) throw new Error('AI options are unavailable, try again in a minute.');
      const data = (await response.json()) as Options;
      writeTimed('music:options', data);
      return data;
    },
    staleTime: 5 * 60_000,
  });
}
