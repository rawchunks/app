import { useEffect, useRef, useState } from 'react';
import {
  QWERTY_DRUM_KEYMAP,
  QWERTY_PIANO_KEYMAP,
  semitoneOffsetToPitch,
  setMusicalTypingTargetGlobal,
} from '@/lib/daw/keymap';

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    target.isContentEditable
  );
}

export interface UsePianoMusicalTypingOptions {
  enabled: boolean;
  baseOctave: number;
  setBaseOctave: React.Dispatch<React.SetStateAction<number>>;
  velocity: number;
  setVelocity: React.Dispatch<React.SetStateAction<number>>;
  stepCursor: number;
  setStepCursor: React.Dispatch<React.SetStateAction<number>>;
  maxSteps: number;
  stepSize: number;
  onTriggerPitch: (pitch: string, recordStep: boolean) => void;
  recordEnabled: boolean;
}

export function usePianoMusicalTyping({
  enabled,
  baseOctave,
  setBaseOctave,
  setVelocity,
  setStepCursor,
  maxSteps,
  stepSize,
  onTriggerPitch,
  recordEnabled,
}: UsePianoMusicalTypingOptions) {
  const [heldPitches, setHeldPitches] = useState<Set<string>>(new Set());
  const triggerPitchRef = useRef(onTriggerPitch);
  triggerPitchRef.current = onTriggerPitch;

  useEffect(() => {
    if (!enabled) {
      setHeldPitches((prev) => (prev.size === 0 ? prev : new Set()));
      return;
    }

    setMusicalTypingTargetGlobal('keys');

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || (e.target as HTMLElement)?.closest?.('[data-guide-navigation]')) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (isEditableElement(e.target)) return;

      const lower = e.key.toLowerCase();

      if (lower === 'z') {
        e.preventDefault();
        setBaseOctave((o) => Math.max(1, o - 1));
        return;
      }
      if (lower === 'x') {
        e.preventDefault();
        setBaseOctave((o) => Math.min(6, o + 1));
        return;
      }
      if (lower === 'c') {
        e.preventDefault();
        setVelocity((v) => Math.max(0.1, Number((v - 0.1).toFixed(2))));
        return;
      }
      if (lower === 'v') {
        e.preventDefault();
        setVelocity((v) => Math.min(1.0, Number((v + 0.1).toFixed(2))));
        return;
      }
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setStepCursor((s) => Math.max(0, Math.round(s - stepSize)));
        return;
      }
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        setStepCursor((s) => Math.min(maxSteps - 1, Math.round(s + stepSize)));
        return;
      }

      if (e.repeat) return;

      const mapping = QWERTY_PIANO_KEYMAP.find((m) => m.key === lower);
      if (mapping) {
        e.preventDefault();
        const pitch = semitoneOffsetToPitch(baseOctave, mapping.semitoneOffset);
        setHeldPitches((prev) => {
          if (prev.has(pitch)) return prev;
          const next = new Set(prev);
          next.add(pitch);
          return next;
        });
        triggerPitchRef.current(pitch, recordEnabled);
      }
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      const lower = e.key.toLowerCase();
      const mapping = QWERTY_PIANO_KEYMAP.find((m) => m.key === lower);
      if (mapping) {
        const pitch = semitoneOffsetToPitch(baseOctave, mapping.semitoneOffset);
        setHeldPitches((prev) => {
          if (!prev.has(pitch)) return prev;
          const next = new Set(prev);
          next.delete(pitch);
          return next;
        });
      }
    };

    const handleBlur = () => {
      setHeldPitches((prev) => (prev.size === 0 ? prev : new Set()));
    };

    window.addEventListener('keydown', handleKeyDown, { capture: true });
    window.addEventListener('keyup', handleKeyUp, { capture: true });
    window.addEventListener('blur', handleBlur);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, { capture: true });
      window.removeEventListener('keyup', handleKeyUp, { capture: true });
      window.removeEventListener('blur', handleBlur);
      setMusicalTypingTargetGlobal(null);
    };
  }, [
    enabled,
    baseOctave,
    setBaseOctave,
    setVelocity,
    setStepCursor,
    maxSteps,
    stepSize,
    recordEnabled,
  ]);

  return { heldPitches };
}

export interface UseDrumMusicalTypingOptions {
  enabled: boolean;
  stepCursor: number;
  setStepCursor: React.Dispatch<React.SetStateAction<number>>;
  maxSteps: number;
  recordEnabled: boolean;
  onTriggerVoice: (voiceIdx: number, recordStep: boolean) => void;
}

export function useDrumMusicalTyping({
  enabled,
  setStepCursor,
  maxSteps,
  recordEnabled,
  onTriggerVoice,
}: UseDrumMusicalTypingOptions) {
  const [heldVoices, setHeldVoices] = useState<Set<number>>(new Set());
  const triggerVoiceRef = useRef(onTriggerVoice);
  triggerVoiceRef.current = onTriggerVoice;

  useEffect(() => {
    if (!enabled) {
      setHeldVoices((prev) => (prev.size === 0 ? prev : new Set()));
      return;
    }

    setMusicalTypingTargetGlobal('drums');

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || (e.target as HTMLElement)?.closest?.('[data-guide-navigation]')) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (isEditableElement(e.target)) return;

      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setStepCursor((s) => (s - 1 + maxSteps) % maxSteps);
        return;
      }
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        setStepCursor((s) => (s + 1) % maxSteps);
        return;
      }

      if (e.repeat) return;

      const lower = e.key.toLowerCase();
      const mapping = QWERTY_DRUM_KEYMAP.find((m) => m.keys.includes(lower));
      if (mapping) {
        e.preventDefault();
        setHeldVoices((prev) => {
          if (prev.has(mapping.voiceIdx)) return prev;
          const next = new Set(prev);
          next.add(mapping.voiceIdx);
          return next;
        });
        triggerVoiceRef.current(mapping.voiceIdx, recordEnabled);
      }
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      const lower = e.key.toLowerCase();
      const mapping = QWERTY_DRUM_KEYMAP.find((m) => m.keys.includes(lower));
      if (mapping) {
        setHeldVoices((prev) => {
          if (!prev.has(mapping.voiceIdx)) return prev;
          const next = new Set(prev);
          next.delete(mapping.voiceIdx);
          return next;
        });
      }
    };

    const handleBlur = () => {
      setHeldVoices((prev) => (prev.size === 0 ? prev : new Set()));
    };

    window.addEventListener('keydown', handleKeyDown, { capture: true });
    window.addEventListener('keyup', handleKeyUp, { capture: true });
    window.addEventListener('blur', handleBlur);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, { capture: true });
      window.removeEventListener('keyup', handleKeyUp, { capture: true });
      window.removeEventListener('blur', handleBlur);
      setMusicalTypingTargetGlobal(null);
    };
  }, [enabled, setStepCursor, maxSteps, recordEnabled]);

  return { heldVoices };
}

export const usePianoTyping = usePianoMusicalTyping;
export const useDrumTyping = useDrumMusicalTyping;
