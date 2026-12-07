export type LyricCategory = 'structure' | 'intensity' | 'solo' | 'vocal';

export interface StructuredTag {
  token: string;
  category: LyricCategory;
  description: string;
  alias?: string;
}

export const CATEGORY_METADATA: Record<
  LyricCategory,
  { label: string; color: string; bg: string; border: string }
> = {
  structure: {
    label: 'SONG STRUCTURE',
    color: '#00ccff',
    bg: 'rgba(0, 204, 255, 0.12)',
    border: 'rgba(0, 204, 255, 0.45)',
  },
  intensity: {
    label: 'INTENSITY',
    color: '#ff00a0',
    bg: 'rgba(255, 0, 160, 0.12)',
    border: 'rgba(255, 0, 160, 0.45)',
  },
  solo: {
    label: 'SOLO / INSTRUMENTAL',
    color: '#00ff41',
    bg: 'rgba(0, 255, 65, 0.12)',
    border: 'rgba(0, 255, 65, 0.45)',
  },
  vocal: {
    label: 'VOCAL STYLE',
    color: '#ffb700',
    bg: 'rgba(255, 183, 0, 0.12)',
    border: 'rgba(255, 183, 0, 0.45)',
  },
};

export const STRUCTURED_TAGS: StructuredTag[] = [
  // 1. Song Structure
  {
    token: '[Intro]',
    category: 'structure',
    description: 'Establishes the opening atmosphere, typically utilizing light instrumentation or minimal vocals.',
  },
  {
    token: '[Verse]',
    category: 'structure',
    description: 'Main storytelling sections featuring narrative progression and moderate energy levels.',
  },
  {
    token: '[Verse 1]',
    category: 'structure',
    description: 'First storytelling section featuring narrative progression.',
  },
  {
    token: '[Verse 2]',
    category: 'structure',
    description: 'Second storytelling section featuring narrative progression.',
  },
  {
    token: '[Pre-Chorus]',
    category: 'structure',
    description: 'Purposefully builds tension and musical momentum to transition toward the hook.',
  },
  {
    token: '[Chorus]',
    category: 'structure',
    description: 'The main hook and emotional core; triggers the peak energy and dense arrangements.',
  },
  {
    token: '[Bridge]',
    category: 'structure',
    description: 'A contrasting melodic or harmonic shift that breaks up repetition.',
  },
  {
    token: '[Outro]',
    category: 'structure',
    description: 'Winding-down section to conclude the theme or prepare for a fade.',
  },
  {
    token: '[End]',
    category: 'structure',
    description: 'Signals a hard, definitive stop or a dramatic final resolution.',
  },

  // 2. Intensity
  {
    token: '[Build]',
    category: 'intensity',
    description: 'Gradually elevates production energy, rising step-by-step.',
  },
  {
    token: '[Drop]',
    category: 'intensity',
    description: 'Forces an intense electronic or rhythmic release of built-up energy.',
  },
  {
    token: '[Breakdown]',
    category: 'intensity',
    description: 'Strips back the heavy instrumentation to create an open, quiet space.',
  },
  {
    token: '[Silence]',
    category: 'intensity',
    description: 'Temporarily drops out all audio signals.',
  },

  // 3. Solo (Instrumental)
  {
    token: '[Instrumental]',
    category: 'solo',
    description: 'General purely instrumental block with no vocal layers.',
  },
  {
    token: '[inst]',
    category: 'solo',
    description: 'Shortcode instrumental block with no vocal layers.',
  },
  {
    token: '[Guitar Solo]',
    category: 'solo',
    description: 'Generates a guitar lead performance.',
  },
  {
    token: '[Piano Interlude]',
    category: 'solo',
    description: 'Triggers a transitional melodic piano sequence.',
  },
  {
    token: '[Drum Break]',
    category: 'solo',
    description: 'Isolates the percussion or rhythmic sections.',
  },

  // 4. Vocal Style
  {
    token: '[whispered]',
    category: 'vocal',
    description: 'Commands a soft, breathy vocal delivery.',
  },
  {
    token: '[raspy vocal]',
    category: 'vocal',
    description: 'Adds gritty or gravelly textures to the vocal performance.',
  },
  {
    token: '[building energy]',
    category: 'vocal',
    description: 'Tells the vocalist to steadily intensify their delivery power.',
  },
];

export function ensureTagBrackets(tag: string): string {
  const trimmed = tag.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed;
  }
  return `[${trimmed}]`;
}

export function getTagCategory(tag: string): LyricCategory | 'custom' {
  const normalized = ensureTagBrackets(tag).toLowerCase();
  const found = STRUCTURED_TAGS.find((t) => t.token.toLowerCase() === normalized);
  return found ? found.category : 'custom';
}

export function getTagDescription(tag: string): string {
  const normalized = ensureTagBrackets(tag).toLowerCase();
  const found = STRUCTURED_TAGS.find((t) => t.token.toLowerCase() === normalized);
  return found?.description || 'Custom structured section tag';
}
