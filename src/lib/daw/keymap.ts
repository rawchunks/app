import { SHARP_NOTES as CHROMATIC_NOTES } from '../audio/theory';
import type { TypingTarget } from './types';

let activeMusicalTypingTarget: TypingTarget = null;
const typingListeners = new Set<(target: TypingTarget) => void>();

export function getMusicalTypingTarget(): TypingTarget {
  return activeMusicalTypingTarget;
}

export function setMusicalTypingTargetGlobal(target: TypingTarget): void {
  if (activeMusicalTypingTarget === target) return;
  activeMusicalTypingTarget = target;
  for (const listener of typingListeners) {
    try {
      listener(target);
    } catch {}
  }
}

export function onMusicalTypingTargetChange(listener: (target: TypingTarget) => void): () => void {
  typingListeners.add(listener);
  return () => {
    typingListeners.delete(listener);
  };
}

/**
 * Keys owned by musical typing when active so global shortcuts never hijack them.
 */
export function isMusicalTypingReservedKey(key: string, target: TypingTarget): boolean {
  if (!target) return false;
  if (key === 'ArrowLeft' || key === 'ArrowRight') return true;
  const lower = key.toLowerCase();
  if (target === 'keys') {
    if (lower === 'z' || lower === 'x' || lower === 'c' || lower === 'v') return true;
    return QWERTY_PIANO_KEYMAP.some((m) => m.key === lower);
  }
  if (target === 'drums') {
    return QWERTY_DRUM_KEYMAP.some((m) => m.keys.includes(lower));
  }
  return false;
}

/**
 * Standard Ableton Live / Logic Pro Chromatic Computer Keyboard Layout (18 semitones)
 * Home row = White keys (C, D, E, F, G, A, B, C+1, D+1, E+1, F+1)
 * Top row  = Black keys (C#, D#, F#, G#, A#, C#+1, D#+1)
 */
export const QWERTY_PIANO_KEYMAP: { key: string; label: string; semitoneOffset: number }[] = [
  { key: 'a', label: 'A', semitoneOffset: 0 },   // C
  { key: 'w', label: 'W', semitoneOffset: 1 },   // C#
  { key: 's', label: 'S', semitoneOffset: 2 },   // D
  { key: 'e', label: 'E', semitoneOffset: 3 },   // D#
  { key: 'd', label: 'D', semitoneOffset: 4 },   // E
  { key: 'f', label: 'F', semitoneOffset: 5 },   // F
  { key: 't', label: 'T', semitoneOffset: 6 },   // F#
  { key: 'g', label: 'G', semitoneOffset: 7 },   // G
  { key: 'y', label: 'Y', semitoneOffset: 8 },   // G#
  { key: 'h', label: 'H', semitoneOffset: 9 },   // A
  { key: 'u', label: 'U', semitoneOffset: 10 },  // A#
  { key: 'j', label: 'J', semitoneOffset: 11 },  // B
  { key: 'k', label: 'K', semitoneOffset: 12 },  // C (+1 oct)
  { key: 'o', label: 'O', semitoneOffset: 13 },  // C# (+1 oct)
  { key: 'l', label: 'L', semitoneOffset: 14 },  // D (+1 oct)
  { key: 'p', label: 'P', semitoneOffset: 15 },  // D# (+1 oct)
  { key: ';', label: ';', semitoneOffset: 16 },  // E (+1 oct)
  { key: "'", label: "'", semitoneOffset: 17 },  // F (+1 oct)
];

export const QWERTY_DRUM_KEYMAP: { keys: string[]; label: string; voiceIdx: number }[] = [
  { keys: ['1'], label: '1', voiceIdx: 0 },   // KICK
  { keys: ['2'], label: '2', voiceIdx: 1 },   // SNARE
  { keys: ['3'], label: '3', voiceIdx: 2 },   // CLOSED HH
  { keys: ['4'], label: '4', voiceIdx: 3 },   // OPEN HH
  { keys: ['q'], label: 'Q', voiceIdx: 4 },   // CLAP
  { keys: ['w'], label: 'W', voiceIdx: 5 },   // RIM
  { keys: ['e'], label: 'E', voiceIdx: 6 },   // LOW TOM
  { keys: ['r'], label: 'R', voiceIdx: 7 },   // MID TOM
  { keys: ['a'], label: 'A', voiceIdx: 8 },   // HIGH TOM
  { keys: ['s'], label: 'S', voiceIdx: 9 },   // RIDE
  { keys: ['d'], label: 'D', voiceIdx: 10 },  // CRASH
  { keys: ['f'], label: 'F', voiceIdx: 11 },  // COWBELL
  { keys: ['z'], label: 'Z', voiceIdx: 12 },  // CLAVE
  { keys: ['x'], label: 'X', voiceIdx: 13 },  // SHAKER
  { keys: ['c'], label: 'C', voiceIdx: 14 },  // PERC
  { keys: ['v'], label: 'V', voiceIdx: 15 },  // SUB 808
];

export function semitoneOffsetToPitch(baseOctave: number, semitoneOffset: number): string {
  const octaveOffset = Math.floor(semitoneOffset / 12);
  const noteIdx = ((semitoneOffset % 12) + 12) % 12;
  return `${CHROMATIC_NOTES[noteIdx]}${baseOctave + octaveOffset}`;
}

export function getKeycapForPitch(pitch: string, baseOctave: number): string | null {
  for (const mapping of QWERTY_PIANO_KEYMAP) {
    if (semitoneOffsetToPitch(baseOctave, mapping.semitoneOffset) === pitch) {
      return mapping.label;
    }
  }
  return null;
}

export function getDrumKeycap(voiceIdx: number): string | null {
  const found = QWERTY_DRUM_KEYMAP.find((m) => m.voiceIdx === voiceIdx);
  return found ? found.label : null;
}
