import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { readTimedCache, writeTimedCache } from '../lib/cache';
import type { Scope, Task } from '../lib/schema';

export interface Choice {
  id: string;
  label: string;
  credits?: number;
  eta?: string;
  description?: string;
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
  id: 'style' | 'preserve';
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
  type: 'number' | 'select' | 'text' | 'multiselect';
  min?: number;
  max?: number;
  step?: number;
  options?: Choice[];
  tasks?: Task[];
}
export interface Options {
  generation: {
    variations?: number;
    modes: Choice[];
    languages: Choice[];
    genres?: TagCategory[];
    production?: TagCategory[];
    styles?: TagCategory[];
    moods?: TagCategory[];
    vocals?: TagCategory[];
    tags?: string[];
    moodTags?: string[];
    vocalTags?: string[];
    roots?: string[];
    scales?: ScaleOption[];
    timeSignatures?: TimeSignatureOption[];
    tempoPresets?: TempoPresetOption[];
    durationPresets?: DurationPresetOption[];
    duration: { min: number; max: number };
    parameters: Record<string, Parameter>;
  };
  editing: {
    modes: Choice[];
    tasks: (Choice & { modes: string[]; description: string })[];
    editModes: Choice[];
    stems: Choice[];
    tracks?: Choice[];
    qualities?: Choice[];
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
}

export function useOptions() {
  return useQuery({
    queryKey: ['music-options'],
    initialData: () => readTimedCache<Options>('music:options')?.data,
    initialDataUpdatedAt: 0,
    queryFn: async (): Promise<Options> => {
      const response = await api.fetch('/api/options', { cache: 'no-store' });
      if (!response.ok) throw new Error('AI options are unavailable, try again in a minute.');
      const data = (await response.json()) as Options;
      writeTimedCache('music:options', data);
      return data;
    },
    staleTime: 60_000,
  });
}
