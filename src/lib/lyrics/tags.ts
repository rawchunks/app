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
  { token: '[Intro]', category: 'structure', description: 'Opening section' },
  { token: '[Verse]', category: 'structure', description: 'Verse section' },
  { token: '[Verse 1]', category: 'structure', description: 'First verse' },
  { token: '[Verse 2]', category: 'structure', description: 'Second verse' },
  { token: '[Pre-Chorus]', category: 'structure', description: 'Lift into chorus' },
  { token: '[Chorus]', category: 'structure', description: 'Main hook' },
  { token: '[Bridge]', category: 'structure', description: 'Contrasting section' },
  { token: '[Outro]', category: 'structure', description: 'Closing section' },
  { token: '[End]', category: 'structure', description: 'Final stop' },

  // 2. Intensity
  { token: '[Build]', category: 'intensity', description: 'Rising energy' },
  { token: '[Drop]', category: 'intensity', description: 'Peak release' },
  { token: '[Breakdown]', category: 'intensity', description: 'Stripped-back section' },
  { token: '[Silence]', category: 'intensity', description: 'Brief pause' },

  // 3. Solo (Instrumental)
  { token: '[Instrumental]', category: 'solo', description: 'Instrumental break' },
  { token: '[inst]', category: 'solo', description: 'Short instrumental break' },
  { token: '[Guitar Solo]', category: 'solo', description: 'Guitar lead solo' },
  { token: '[Piano Interlude]', category: 'solo', description: 'Piano interlude' },
  { token: '[Drum Break]', category: 'solo', description: 'Percussion break' },

  // 4. Vocal Style
  { token: '[whispered]', category: 'vocal', description: 'Soft, breathy vocal' },
  { token: '[raspy vocal]', category: 'vocal', description: 'Gritty vocal texture' },
  { token: '[building energy]', category: 'vocal', description: 'Intensifying vocal delivery' },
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
