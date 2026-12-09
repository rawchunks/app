import type { DAWTrack } from './types';
import { parseStrudelPattern } from './strudel/parse';

export const BEAT_STEPS = 4;
export const DRUM_STEPS = 16;
export const PIANO_STEPS = 32;

export interface Note {
  id: string;
  label: string;
  row: number;
  start: number;
  duration: number;
  velocity: number;
  muted: boolean;
}

export interface SequenceOptions {
  timeSignature?: [number, number];
  steps?: number;
  bars?: number;
  clipDurationSec?: number;
}

function resolveStepsPerBar(timeSignature?: [number, number]): number {
  const num = Math.max(1, Math.round(timeSignature?.[0] || 4));
  const den = Math.max(1, Math.round(timeSignature?.[1] || 4));
  return Math.max(1, Math.round(num * (4 / den) * BEAT_STEPS));
}

function resolveGridStepCount(
  minSteps: number,
  stepsPerBar: number,
  stepSec: number,
  opts?: SequenceOptions,
): number {
  if (typeof opts?.steps === 'number' && Number.isFinite(opts.steps) && opts.steps > 0) {
    return Math.max(1, Math.round(opts.steps));
  }
  if (typeof opts?.bars === 'number' && Number.isFinite(opts.bars) && opts.bars > 0) {
    return Math.max(1, Math.round(opts.bars) * stepsPerBar);
  }
  const clipSteps =
    typeof opts?.clipDurationSec === 'number' && Number.isFinite(opts.clipDurationSec) && opts.clipDurationSec > 0 && stepSec > 0
      ? Math.round(opts.clipDurationSec / stepSec)
      : 0;
  const target = Math.max(minSteps, clipSteps, stepsPerBar);
  return Math.max(stepsPerBar, Math.ceil(target / stepsPerBar) * stepsPerBar);
}

export function sequence(
  track: Pick<
    DAWTrack,
    'type' | 'instrumentKind' | 'pianoRollNotes' | 'midiNotes' | 'sequencerVoices' | 'drumPattern' | 'strudelCode' | 'patternCode'
  > & { clips?: readonly { duration?: number }[] },
  bpm: number,
  options?: SequenceOptions,
) {
  const safeBpm = Number.isFinite(bpm) && bpm > 0 ? bpm : 120;
  const step = 60 / safeBpm / BEAT_STEPS;
  const stepsPerBar = resolveStepsPerBar(options?.timeSignature);
  const clipDur =
    options?.clipDurationSec ??
    (track.clips && track.clips.length > 0
      ? Math.max(...track.clips.map((c) => (typeof c.duration === 'number' && Number.isFinite(c.duration) ? c.duration : 0)))
      : undefined);
  const gridOpts: SequenceOptions = clipDur && clipDur > 0 ? { ...options, clipDurationSec: clipDur } : (options ?? {});

  if (track.type === 'pianoroll' || track.instrumentKind === 'keys') {
    const notes = track.midiNotes ?? track.pianoRollNotes ?? [];
    const pitches = notes.map(note => note.midi);
    const high = pitches.length ? Math.max(...pitches) : 60;
    const maxNoteStartStep = notes.reduce(
      (acc, note) => Math.max(acc, Math.floor(Math.max(0, note.startTime)) + 1),
      0,
    );
    const totalSteps = resolveGridStepCount(
      Math.max(stepsPerBar * 2, maxNoteStartStep),
      stepsPerBar,
      step,
      gridOpts,
    );
    return {
      duration: totalSteps * step,
      rows: notes.length ? high - Math.min(...pitches) + 1 : 1,
      notes: notes.map(note => ({
        id: note.id, label: note.pitch, row: high - note.midi,
        start: note.startTime * step, duration: note.duration * step,
        velocity: note.velocity, muted: false,
      })),
    };
  }
  if (track.type === 'strudel' || track.instrumentKind === 'pattern') {
    const parsed = parseStrudelPattern(track.patternCode ?? track.strudelCode ?? '');
    const rate = Math.max(0.125, parsed.effectiveBarRate || 1.0);
    const barDuration = (stepsPerBar * step) / rate;
    const patternCycles = parsed.cycles.length > 0 ? parsed.cycles : [parsed.events];
    const numCycles = Math.max(1, patternCycles.length);
    const allCycleEvents = patternCycles.flatMap((cyc, cIdx) =>
      cyc.map((ev) => ({ ...ev, absStart: (cIdx + ev.time) * barDuration, absDuration: Math.max(step * 0.25, ev.duration * barDuration) }))
    );
    const uniqueLabels = Array.from(new Set(allCycleEvents.map(ev => ev.value)));
    return {
      duration: barDuration * numCycles,
      rows: Math.max(1, uniqueLabels.length),
      notes: allCycleEvents.map((ev, index) => ({
        id: `strudel-${index}-${ev.value}`,
        label: ev.value.toUpperCase(),
        row: Math.max(0, uniqueLabels.indexOf(ev.value)),
        start: ev.absStart,
        duration: ev.absDuration,
        velocity: Math.min(1, Math.max(0.1, ev.gain ?? 0.85)),
        muted: false,
      })),
    };
  }
  const voices = track.drumPattern ?? track.sequencerVoices ?? [];
  const maxVoiceSteps = voices.reduce((acc, voice) => Math.max(acc, voice.steps.length), 0);
  const drumSteps = resolveGridStepCount(
    Math.max(stepsPerBar, maxVoiceSteps),
    stepsPerBar,
    step,
    gridOpts,
  );
  return {
    duration: drumSteps * step,
    rows: Math.max(1, voices.length),
    notes: voices.flatMap((voice, row) => voice.steps.flatMap((active, index) => active ? [{
      id: `${row}-${index}`, label: voice.name, row,
      start: index * step, duration: step,
      velocity: voice.velocity[index] ?? 0.8, muted: voice.muted,
    }] : [])),
  };
}
