import { isSynthPluginDevice, type DAWTrack, type MeterNode, type TempoNode } from '../types';
import { BEAT_STEPS, DRUM_STEPS } from '../notes';
import { beatToSeconds, secondsPerBar } from '../snap';
import { parseStrudelPattern } from '../strudel/parse';
import { getDecodedAudioBuffer } from '../../audio/fetch';
import { encodeDrumVoice, type DrumHitTrigger, type SynthNoteTrigger } from '../host';
import type { EngineContext } from './context';

export interface StrudelTimingOptions {
  timeSignature?: [number, number];
  meterMap?: readonly MeterNode[];
  tempoMap?: readonly TempoNode[];
}

export interface SamplerAuditionOptions {
  midi?: number;
  velocity?: number;
  startSec?: number;
  endSec?: number;
  pan?: number;
  trackId?: string;
  clipKey?: string;
  url?: string;
  reversed?: boolean;
}

export interface SynthGraphHooks {
  getTrackNodes: (trackId: string) => { id: string } | undefined;
  hasTrackNodes: (trackId: string) => boolean;
  getOrCreateTrackNodes: (trackOrId: string | DAWTrack) => { id: string };
  init: () => Promise<void>;
}

const NOTE_BASE: Record<string, number> = {
  C: 0, 'C#': 1, DB: 1, D: 2, 'D#': 3, EB: 3, E: 4, F: 5,
  'F#': 6, GB: 6, G: 7, 'G#': 8, AB: 8, A: 9, 'A#': 10, BB: 10, B: 11,
};

export function pitchToMidi(pitch: string): number {
  const s = pitch.trim().toUpperCase();
  if (s.length < 2 || s.length > 4) return 60;
  const c0 = s.charCodeAt(0);
  if (c0 < 65 || c0 > 71) return 60; // 'A'..'G'
  let idx = 1;
  if (idx < s.length && (s[idx] === '#' || s[idx] === 'B')) {
    idx += 1;
  }
  const noteName = s.slice(0, idx);
  const octStr = s.slice(idx);
  if (octStr.length === 0) return 60;
  let octStart = 0;
  if (octStr[0] === '-') {
    if (octStr.length < 2) return 60;
    octStart = 1;
  }
  for (let i = octStart; i < octStr.length; i++) {
    const ch = octStr.charCodeAt(i);
    if (ch < 48 || ch > 57) return 60;
  }
  const semi = NOTE_BASE[noteName];
  if (semi === undefined) return 60;
  const oct = parseInt(octStr, 10);
  return Math.max(0, Math.min(127, (oct + 1) * 12 + semi));
}

function durationTokenToSeconds(
  duration: string | number,
  bpm: number,
  timeSignature: [number, number] = [4, 4],
): number {
  if (typeof duration === 'number' && Number.isFinite(duration)) return Math.max(0.02, duration);
  const spb = 60 / Math.max(20, bpm || 120);
  const token = String(duration || '8n').trim().toLowerCase();
  if (token === '1m') return secondsPerBar(bpm || 120, timeSignature);
  if (token === '1n') return spb * 4;
  if (token === '2n') return spb * 2;
  if (token === '4n') return spb;
  if (token === '8n') return spb * 0.5;
  if (token === '16n') return spb * 0.25;
  if (token === '32n') return spb * 0.125;
  const numeric = Number(token);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : spb * 0.5;
}

const MAX_STEP_OFFSET_MS = 40;

function parseDrumRateFactor(rate: unknown): number {
  if (rate === 'half' || rate === 0.5) return 0.5;
  if (rate === 'trip' || rate === 0.75) return 0.75;
  if (rate === '2x' || rate === 2) return 2;
  if (rate === '1x' || rate === 1 || rate === undefined || rate === null) return 1;
  if (typeof rate === 'number' && Number.isFinite(rate) && rate > 0) {
    return Math.max(0.25, Math.min(4, rate));
  }
  return 1;
}

function parseChokeGroupsParam(raw: unknown): number[] | null {
  if (Array.isArray(raw)) {
    const out = raw.map((v) => Math.max(0, Math.min(7, Math.round(Number(v) || 0))));
    return out.length > 0 ? out : null;
  }
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const parts = raw.split(',').map((s) => Number(s.trim()));
  if (parts.length === 0 || parts.some((n) => !Number.isFinite(n))) return null;
  return parts.map((n) => Math.max(0, Math.min(7, Math.round(n))));
}

function clampChoke(val: unknown, fallback = 0): number {
  const n = typeof val === 'number' && Number.isFinite(val) ? Math.round(val) : fallback;
  return Math.max(0, Math.min(7, n));
}

/**
 * Resolves the canonical 16-voice drum choke group table (`0 = none`, `1..7 = mutual-exclusion groups`)
 * for `engine.wasm` (`drums.rs`), combining defaults (Closed HH = 2 & Open HH = 3 in group 1),
 * device `params.chokeGroups` / `choke0..choke15`, and per-voice `voice.chokeGroup` overrides.
 */
export function resolveDrumChokeGroups(track: DAWTrack): number[] {
  const groups = new Array<number>(16).fill(0);
  groups[2] = 1; // Closed Hi-Hat
  groups[3] = 1; // Open Hi-Hat

  const drumsDev = (track.devices ?? []).find((d) => d.kind === 'drums');
  const fromParam = parseChokeGroupsParam(drumsDev?.params?.chokeGroups);
  if (fromParam) {
    for (let i = 0; i < Math.min(16, fromParam.length); i++) {
      groups[i] = fromParam[i];
    }
  }
  if (drumsDev?.params) {
    for (let i = 0; i < 16; i++) {
      const v = drumsDev.params[`choke${i}`];
      if (v !== undefined) {
        groups[i] = clampChoke(Number(v), groups[i]);
      }
    }
  }

  const voices = track.drumPattern ?? track.sequencerVoices ?? [];
  for (let i = 0; i < voices.length; i++) {
    const voice = voices[i];
    if (typeof voice.chokeGroup !== 'number') continue;
    const voiceIdx =
      typeof voice.voiceId === 'number' && voice.voiceId >= 0 && voice.voiceId <= 15
        ? Math.round(voice.voiceId)
        : encodeDrumVoice(voice.name);
    groups[voiceIdx] = clampChoke(voice.chokeGroup, groups[voiceIdx]);
  }
  return groups;
}

function clampOffsetMs(val: unknown): number {
  const n = typeof val === 'number' && Number.isFinite(val) ? val : 0;
  return Math.max(-MAX_STEP_OFFSET_MS, Math.min(MAX_STEP_OFFSET_MS, n));
}

function resolveSlideLpfHz(slide: number): number {
  const clamped = Math.max(0, Math.min(1, slide));
  return Math.round(250 * Math.pow(18000 / 250, clamped));
}

function readTrackMpeMap(track: DAWTrack): Record<string, { slide?: number; pitch?: number; pressure?: number }> {
  const synthDev = (track.devices ?? []).find((d) => isSynthPluginDevice(d));
  const rawMap = synthDev?.params?.mpeMap;
  if (typeof rawMap !== 'string' || !rawMap.trim().startsWith('{')) return {};
  try {
    const parsed = JSON.parse(rawMap);
    return parsed && typeof parsed === 'object'
      ? (parsed as Record<string, { slide?: number; pitch?: number; pressure?: number }>)
      : {};
  } catch (err) {
    console.warn('[synths] failed to parse MPE note expression map:', err);
    return {};
  }
}

/**
 * Canonical single-source drum sequencer hit builder used identically by BOTH live
 * `scheduleSequencer` and offline `engine/render.ts` bounces.
 * Honors groove `swing` (0..75%), per-step micro-timing `stepOffsetsMs` (-40..+40 ms),
 * per-voice poly-rate (`'half' | 'trip' | '1x' | '2x'` / `0.5 | 0.75 | 1 | 2`), and deterministic
 * choke-group truncation across voices sharing `chokeGroup` `1..7`.
 */
export function buildSequencerHits(
  track: DAWTrack,
  bpm: number,
  duration: number,
  options?: { swing?: number },
): DrumHitTrigger[] {
  const voices = track.drumPattern ?? track.sequencerVoices;
  const isSequencerActive =
    track.type === 'sequencer' ||
    track.instrumentKind === 'drums' ||
    Boolean(track.activeVersionId);
  if (!isSequencerActive || !voices?.length) return [];

  const safeBpm = Math.max(20, Math.min(360, Number.isFinite(bpm) && bpm > 0 ? bpm : 120));
  const baseStepDur = 60 / safeBpm / BEAT_STEPS;
  const totalDur = Math.max(4, Number.isFinite(duration) && duration > 0 ? duration : 60);

  const drumsDev = (track.devices ?? []).find((d) => d.kind === 'drums');
  const rawSwing =
    options?.swing !== undefined
      ? options.swing
      : typeof drumsDev?.params?.swing === 'number'
        ? drumsDev.params.swing
        : 0;
  const clampedSwing = Math.max(0, Math.min(0.75, Number.isFinite(rawSwing) ? rawSwing : 0));

  const hits: DrumHitTrigger[] = [];

  for (let idx = 0; idx < voices.length; idx++) {
    const voice = voices[idx];
    if (voice.muted) continue;
    const voiceVol =
      typeof voice.volume === 'number' && Number.isFinite(voice.volume)
        ? Math.max(0, Math.min(1.5, voice.volume))
        : 1;
    if (voiceVol <= 0.001) continue;

    const rateFactor = parseDrumRateFactor(voice.rate);
    const laneStepDur = baseStepDur / rateFactor;
    const stepCount = Math.max(DRUM_STEPS, voice.steps.length);
    const laneLoopLen = stepCount * laneStepDur;
    const repeats = Math.min(512, Math.max(1, Math.ceil(totalDur / laneLoopLen)));
    const voiceKey = voice.name.toLowerCase();

    for (let rep = 0; rep < repeats; rep++) {
      const loopBase = rep * laneLoopLen;
      if (loopBase >= totalDur) break;
      for (let step = 0; step < voice.steps.length; step++) {
        if (!voice.steps[step]) continue;
        const swingSec = (step & 1) === 1 ? laneStepDur * clampedSwing : 0;
        const microSec = clampOffsetMs(voice.stepOffsetsMs?.[step]) / 1000;
        const startSec = Math.max(0, loopBase + step * laneStepDur + swingSec + microSec);
        if (startSec >= totalDur) continue;
        hits.push({
          voice: voiceKey,
          velocity: Math.max(0.01, Math.min(1, (voice.velocity[step] ?? 0.8) * voiceVol)),
          startSec,
        });
      }
    }
  }

  hits.sort((a, b) => (a.startSec ?? 0) - (b.startSec ?? 0));
  return hits;
}

/**
 * Canonical piano-roll / MIDI note builder used identically by BOTH live `schedulePiano`
 * and offline `engine/render.ts` bounces. Forwards per-note MPE `pitchBend`, `slide`,
 * and `pressure` (from note objects and persisted synth `mpeMap`).
 */
export function buildPianoNotes(track: DAWTrack, bpm: number, duration: number): SynthNoteTrigger[] {
  const sourceNotes = track.midiNotes ?? track.pianoRollNotes;
  if (!sourceNotes?.length) return [];
  const stepSec = 60 / Math.max(20, bpm || 120) / BEAT_STEPS;
  const maxStep = Math.max(32, ...sourceNotes.map((n) => Math.ceil(n.startTime + n.duration)));
  const loopSteps = Math.max(32, Math.ceil(maxStep / 16) * 16);
  const loopDur = loopSteps * stepSec;
  const totalDur = Math.max(loopDur, duration || 60);
  const repeats = Math.min(64, Math.max(1, Math.ceil(totalDur / loopDur)));
  const mpeMap = readTrackMpeMap(track);

  const notes: SynthNoteTrigger[] = [];
  for (let rep = 0; rep < repeats; rep++) {
    const base = rep * loopDur;
    for (const n of sourceNotes) {
      const mapped = mpeMap[n.id];
      const rawBend =
        typeof n.pitchBend === 'number' && Number.isFinite(n.pitchBend)
          ? n.pitchBend
          : typeof mapped?.pitch === 'number' && Number.isFinite(mapped.pitch)
            ? mapped.pitch
            : undefined;
      const rawSlide =
        typeof n.slide === 'number' && Number.isFinite(n.slide)
          ? n.slide
          : typeof mapped?.slide === 'number' && Number.isFinite(mapped.slide)
            ? mapped.slide
            : undefined;
      const rawPressure =
        typeof n.pressure === 'number' && Number.isFinite(n.pressure)
          ? n.pressure
          : typeof mapped?.pressure === 'number' && Number.isFinite(mapped.pressure)
            ? mapped.pressure
            : undefined;

      const pitchBend =
        rawBend !== undefined ? Math.max(-48, Math.min(48, rawBend)) : undefined;
      const slide =
        rawSlide !== undefined ? Math.max(0, Math.min(1, rawSlide)) : undefined;
      const pressure =
        rawPressure !== undefined ? Math.max(0, Math.min(1, rawPressure)) : undefined;
      const slideLpf =
        slide !== undefined && Math.abs(slide - 0.5) > 0.005 ? resolveSlideLpfHz(slide) : undefined;

      notes.push({
        midi: Number.isFinite(n.midi) ? n.midi : pitchToMidi(n.pitch),
        velocity: Math.max(0.05, Math.min(1, n.velocity ?? 0.8)),
        startSec: base + n.startTime * stepSec,
        durationSec: Math.max(0.05, n.duration * stepSec),
        ...(pitchBend !== undefined ? { pitchBend } : {}),
        ...(slide !== undefined ? { slide } : {}),
        ...(pressure !== undefined ? { pressure } : {}),
        ...(slideLpf !== undefined ? { lpfHz: slideLpf } : {}),
      });
    }
  }
  return notes;
}

export function buildStrudelEvents(
  patternCode: string,
  bpm: number,
  duration: number,
  timing?: StrudelTimingOptions,
): { synthNotes: SynthNoteTrigger[]; drumHits: DrumHitTrigger[]; maxRoom: number; maxDelay: number } {
  const trimmedCode = patternCode ? patternCode.trim() : '';
  if (!trimmedCode) return { synthNotes: [], drumHits: [], maxRoom: 0, maxDelay: 0 };
  const parsed = parseStrudelPattern(patternCode);
  const patternCycles = parsed.cycles.length > 0 ? parsed.cycles : [parsed.events];
  if (!patternCycles.flat().length) return { synthNotes: [], drumHits: [], maxRoom: 0, maxDelay: 0 };

  const effectiveBpm = Math.max(20, Math.min(360, bpm || 120));
  const effectiveRate = Math.max(0.1, parsed.effectiveBarRate || 1.0);
  const fallbackSig: [number, number] =
    Array.isArray(timing?.timeSignature) && timing.timeSignature.length === 2
      ? timing.timeSignature
      : timing?.meterMap?.[0]
        ? [timing.meterMap[0].num, timing.meterMap[0].den]
        : [4, 4];

  const sortedMeters: Array<{ bar: number; num: number; den: number }> =
    timing?.meterMap && timing.meterMap.length > 0
      ? [...timing.meterMap]
          .map((m) => ({
            bar: Math.max(0, Math.round(m.bar || 0)),
            num: Math.max(1, Math.round(m.num || 4)),
            den: Math.max(1, Math.round(m.den || 4)),
          }))
          .sort((a, b) => a.bar - b.bar)
      : [
          {
            bar: 0,
            num: Math.max(1, Math.round(fallbackSig[0] || 4)),
            den: Math.max(1, Math.round(fallbackSig[1] || 4)),
          },
        ];
  if (sortedMeters[0].bar > 0) {
    sortedMeters.unshift({
      bar: 0,
      num: Math.max(1, Math.round(fallbackSig[0] || 4)),
      den: Math.max(1, Math.round(fallbackSig[1] || 4)),
    });
  }
  const hasTempoMap = Boolean(timing?.tempoMap && timing.tempoMap.length > 0);
  const barBeatsAt = (barIdx: number): number => {
    let cur = sortedMeters[0];
    for (let i = 1; i < sortedMeters.length; i++) {
      if (sortedMeters[i].bar <= barIdx) cur = sortedMeters[i];
      else break;
    }
    return cur.num * (4 / cur.den);
  };
  const barStartBeatCache: number[] = [0];
  const barStartBeat = (barIdx: number): number => {
    while (barStartBeatCache.length <= barIdx) {
      const prevBar = barStartBeatCache.length - 1;
      barStartBeatCache.push(barStartBeatCache[prevBar] + barBeatsAt(prevBar));
    }
    return barStartBeatCache[barIdx];
  };
  const secAtBarPos = (barPos: number): number => {
    const safeBar = Math.max(0, barPos);
    const bInt = Math.floor(safeBar);
    const bFrac = safeBar - bInt;
    const beat = barStartBeat(bInt) + bFrac * barBeatsAt(bInt);
    return hasTempoMap
      ? beatToSeconds(beat, timing?.tempoMap, effectiveBpm)
      : (beat * 60) / effectiveBpm;
  };

  const baseCycleSeconds = secondsPerBar(effectiveBpm, fallbackSig) / effectiveRate;
  const minPatternDur = Math.max(baseCycleSeconds * patternCycles.length, secAtBarPos(patternCycles.length / effectiveRate));
  const totalDur = Math.max(minPatternDur, duration || 60);

  const synthNotes: SynthNoteTrigger[] = [];
  const drumHits: DrumHitTrigger[] = [];
  let maxRoom = 0;
  let maxDelay = 0;

  for (let cyc = 0; cyc < 128; cyc++) {
    const cycStartSec = secAtBarPos(cyc / effectiveRate);
    if (cyc >= patternCycles.length && cycStartSec >= totalDur - 1e-6) break;
    const cycleEvents = patternCycles[cyc % patternCycles.length];
    for (const ev of cycleEvents) {
      const isReversed = Boolean(ev.reversed || (ev.speed !== undefined && ev.speed < 0));
      const normTime = ev.time;
      const startSec = secAtBarPos((cyc + normTime) / effectiveRate);
      const endSec = secAtBarPos((cyc + normTime + ev.duration) / effectiveRate);
      const durSec = Math.max(0.05, endSec - startSec);
      const velocity = Math.max(0.05, Math.min(1, ev.gain ?? 0.8));
      const speedVal =
        ev.speed !== undefined && Number.isFinite(ev.speed) && ev.speed !== 0
          ? Math.abs(ev.speed)
          : 1;
      const speedSemi = speedVal !== 1 ? 12 * Math.log2(speedVal) : 0;
      if (ev.room !== undefined && ev.room > maxRoom) maxRoom = Math.min(1, ev.room);
      if (ev.delay !== undefined && ev.delay > maxDelay) maxDelay = Math.min(1, ev.delay);

      if (ev.type === 'sound') {
        drumHits.push({
          voice: ev.value,
          velocity,
          startSec,
          durationSec: durSec,
          ...(ev.pan !== undefined ? { pan: Math.max(-1, Math.min(1, ev.pan)) } : {}),
          ...(Math.abs(speedSemi) > 0.01 ? { tuneSemi: Math.max(-24, Math.min(24, speedSemi)) } : {}),
          ...(isReversed ? { reversed: true } : {}),
        });
      } else {
        const baseMidi = pitchToMidi(ev.value);
        const exactMidi = Math.max(0, Math.min(127, baseMidi + speedSemi));
        const shiftedMidi = Math.round(exactMidi);
        const fracBend = exactMidi - shiftedMidi;
        synthNotes.push({
          midi: shiftedMidi,
          velocity,
          startSec,
          durationSec: durSec,
          wave: ev.synthSound || 'triangle',
          ...(Math.abs(fracBend) > 1e-4 ? { pitchBend: fracBend } : {}),
          ...(ev.lpf !== undefined ? { lpfHz: Math.max(40, Math.min(20000, ev.lpf)) } : {}),
          ...(ev.hpf !== undefined ? { hpfHz: Math.max(20, Math.min(18000, ev.hpf)) } : {}),
          ...(ev.pan !== undefined ? { pan: Math.max(-1, Math.min(1, ev.pan)) } : {}),
          ...(isReversed ? { reversed: true } : {}),
          gain: velocity,
        });
      }
    }
  }

  synthNotes.sort((a, b) => (a.startSec ?? 0) - (b.startSec ?? 0));
  drumHits.sort((a, b) => (a.startSec ?? 0) - (b.startSec ?? 0));

  return { synthNotes, drumHits, maxRoom, maxDelay };
}

export class SynthController {
  public sequencerScheduleIds = new Map<string, number>();
  public strudelScheduleIds = new Map<string, number>();
  public strudelScheduledKeys = new Map<string, string>();
  public pianoScheduleIds = new Map<string, number[]>();
  private scheduleSeq = 1;
  private activeSequencerTracks = new Map<string, DAWTrack>();
  private activePianoMpeCues = new Map<
    string,
    Array<{ startSec: number; midi: number; pitchBend: number; slide: number; pressure: number }>
  >();
  private lastMpeTickSec = -1;
  private lastReportedStep = new Map<string, number>();
  private auditionTimers: Array<ReturnType<typeof setTimeout>> = [];
  private auditionPatternSeq = 0;

  constructor(
    private readonly ctx: EngineContext,
    private readonly graph: SynthGraphHooks,
  ) {}

  /**
   * Resolves an always-audible target track for live audition/preview WITHOUT mutating store tracks.
   * Uses the requested track if it exists and is currently audible (preserving its FX chain),
   * otherwise routes cleanly to the always-open `'master'` bus so previews never play silently.
   */
  private resolveLiveAuditionTrackId(requestedTrackId?: string): string {
    const state = this.ctx.session.getState();
    const candidate = requestedTrackId || state.selectedTrackId || 'master';
    if (candidate === 'master') return 'master';
    const track = state.tracks.find((t) => t.id === candidate);
    if (!track) return 'master';
    const isMuted = Boolean(track.mixer?.muted ?? track.muted) || track.mounted === false;
    const isSolo = Boolean(track.mixer?.solo ?? track.solo);
    const hasSolo = state.tracks.some((t) => Boolean(t.mixer?.solo ?? t.solo));
    if ((isMuted && !isSolo) || (hasSolo && !isSolo)) {
      return 'master';
    }
    return candidate;
  }

  private resolveSynthAuditionTrackId(requestedTrackId?: string): string {
    const resolved = this.resolveLiveAuditionTrackId(requestedTrackId);
    if (resolved === 'master') {
      this.ctx.host.setTrackMixer('__audition_synth__', { volume: 1, pan: 0, mute: false, solo: false });
      return '__audition_synth__';
    }
    const track = this.ctx.session.getState().tracks.find((t) => t.id === resolved);
    if (track && (track.clips.length > 0 || track.type === 'sequencer' || track.instrumentKind === 'drums' || track.instrumentKind === 'sampler')) {
      this.ctx.host.setTrackMixer('__audition_synth__', { volume: 1, pan: 0, mute: false, solo: false });
      return '__audition_synth__';
    }
    return resolved;
  }

  public async playNote(
    pitch: string,
    duration: string | number = '8n',
    velocity = 0.8,
    trackId?: string,
    wave?: string,
  ): Promise<void> {
    await this.graph.init();
    await this.ctx.resumeAudioContext();
    const targetTrackId = this.resolveSynthAuditionTrackId(trackId);
    if (targetTrackId !== 'master' && targetTrackId !== '__audition_synth__') {
      this.graph.getOrCreateTrackNodes(targetTrackId);
    }
    await this.ctx.host.ensureSynthPlugin(targetTrackId, wave);
    const state = this.ctx.session.getState();
    const bpm = this.ctx.pendingBpm || state.bpm || 120;
    const safeVel = Number.isFinite(velocity) ? Math.max(0.01, Math.min(1, velocity)) : 0.8;
    this.ctx.host.triggerSynthNote(targetTrackId, {
      midi: pitchToMidi(pitch),
      velocity: safeVel,
      durationSec: durationTokenToSeconds(duration, bpm, state.timeSignature ?? [4, 4]),
      ...(wave ? { wave } : {}),
    });
  }

  public playPianoNote(
    pitch: string,
    duration: string | number = '8n',
    velocity = 0.8,
    trackId?: string,
    wave?: string,
  ): Promise<void> {
    return this.playNote(pitch, duration, velocity, trackId, wave);
  }

  public triggerNote(
    trackId: string,
    pitch: string,
    duration: string | number = '8n',
    velocity = 0.8,
    wave?: string,
  ): Promise<void> {
    return this.playNote(pitch, duration, velocity, trackId, wave);
  }

  public async triggerDrumStep(
    instrument: string,
    _time?: number,
    velocity = 0.8,
    trackId?: string,
  ): Promise<void> {
    await this.graph.init();
    await this.ctx.resumeAudioContext();
    const targetTrackId = this.resolveLiveAuditionTrackId(trackId);
    if (targetTrackId !== 'master') {
      this.graph.getOrCreateTrackNodes(targetTrackId);
    }
    const voice = String(instrument || 'kick').toLowerCase().split(':')[0];
    this.ctx.host.triggerDrum(targetTrackId, {
      voice,
      velocity: Math.max(0.01, Math.min(1, Number.isFinite(velocity) ? velocity : 0.8)),
    });
  }

  public triggerDrum(
    trackIdOrVoice: string,
    voiceOrVelocity?: string | number,
    maybeVelocity?: number,
  ): Promise<void> {
    if (typeof voiceOrVelocity === 'number' || voiceOrVelocity === undefined) {
      return this.triggerDrumStep(trackIdOrVoice, undefined, (voiceOrVelocity as number) || 0.8);
    }
    return this.triggerDrumStep(voiceOrVelocity, undefined, maybeVelocity || 0.8, trackIdOrVoice);
  }

  public async triggerSampler(
    source: AudioBuffer | string,
    opts?: SamplerAuditionOptions,
  ): Promise<void> {
    await this.graph.init();
    await this.ctx.resumeAudioContext();

    let clipId: number;
    let sampleRate = this.ctx.host.sampleRate || 48000;
    let totalFrames = 0;
    const isReversed = Boolean(opts?.reversed);

    if (typeof source === 'string') {
      const targetKey = opts?.clipKey ?? `preview:sampler:${source}`;
      const existingMeta =
        this.ctx.host.uploadedClipMeta.get(targetKey) ??
        this.ctx.host.uploadedClipMeta.get(source);
      if (existingMeta) {
        clipId = existingMeta.clipId;
        sampleRate = existingMeta.sampleRate || sampleRate;
        totalFrames = existingMeta.frames;
      } else {
        const rawBuf = await getDecodedAudioBuffer(source, 'high');
        sampleRate = rawBuf.sampleRate || sampleRate;
        totalFrames = rawBuf.length;
        clipId = this.ctx.host.uploadClip(targetKey, source, rawBuf).clipId;
      }
    } else {
      const url = opts?.url ?? 'preview://sampler';
      const clipKey = opts?.clipKey ?? `preview:sampler:${source.length}:${source.sampleRate}`;
      sampleRate = source.sampleRate || sampleRate;
      totalFrames = source.length;
      const existingMeta = this.ctx.host.uploadedClipMeta.get(clipKey);
      if (existingMeta) {
        clipId = existingMeta.clipId;
      } else {
        clipId = this.ctx.host.uploadClip(clipKey, url, source).clipId;
      }
    }

    const startSample = Math.max(0, Math.round((opts?.startSec ?? 0) * sampleRate));
    const endSample =
      opts?.endSec && opts.endSec > 0
        ? Math.max(startSample, Math.min(totalFrames || Math.round(opts.endSec * sampleRate), Math.round(opts.endSec * sampleRate)))
        : totalFrames;

    const targetTrackId = this.resolveLiveAuditionTrackId(opts?.trackId);
    if (targetTrackId !== 'master') {
      this.graph.getOrCreateTrackNodes(targetTrackId);
    }
    this.ctx.host.clearSamplerZones(targetTrackId);
    this.ctx.host.setSamplerZone(targetTrackId, 0, {
      clipId,
      startSample,
      endSample,
      rootNote: 60,
      lowKey: 0,
      highKey: 127,
      lowVel: 0,
      highVel: 1,
      gainDb: 0,
      pan: opts?.pan ?? 0,
      loopMode: 'off',
      reversed: isReversed,
    });
    this.ctx.host.triggerSamplerNote(
      targetTrackId,
      opts?.midi ?? 60,
      opts?.velocity ?? 0.9,
      opts?.pan ?? 0,
    );
  }

  public stopAuditionPattern(): void {
    this.auditionPatternSeq += 1;
    for (const timer of this.auditionTimers) {
      clearTimeout(timer);
    }
    this.auditionTimers = [];
  }

  public async auditionPattern(
    patternCode: string,
    bpm?: number,
    trackId?: string,
  ): Promise<void> {
    await this.graph.init();
    await this.ctx.resumeAudioContext();
    this.stopAuditionPattern();

    const trimmed = patternCode ? patternCode.trim() : '';
    if (!trimmed) return;

    const parsed = parseStrudelPattern(trimmed);
    const cycleEvents = parsed.cycles.length > 0 ? parsed.cycles[0] : parsed.events;
    if (!cycleEvents.length) return;

    const state = this.ctx.session.getState();
    const effectiveBpm = Math.max(20, Math.min(360, bpm && bpm > 0 ? bpm : this.ctx.pendingBpm || state.bpm || 120));
    const baseCycleSeconds = secondsPerBar(effectiveBpm, state.timeSignature ?? [4, 4]);
    const effectiveRate = Math.max(0.1, parsed.effectiveBarRate || 1.0);
    const cycleDurationSeconds = baseCycleSeconds / effectiveRate;
    const targetTrackId = this.resolveLiveAuditionTrackId(trackId);
    if (targetTrackId !== 'master') {
      this.graph.getOrCreateTrackNodes(targetTrackId);
    }
    const synthTargetId = this.resolveSynthAuditionTrackId(trackId);
    const firstNoteEv = cycleEvents.find((ev) => ev.type !== 'sound');
    if (firstNoteEv) {
      await this.ctx.host.ensureSynthPlugin(synthTargetId, firstNoteEv.synthSound);
    }

    const seq = this.auditionPatternSeq;
    const fireEvent = (ev: (typeof cycleEvents)[number]) => {
      if (seq !== this.auditionPatternSeq) return;
      const velocity = Math.max(0.05, Math.min(1, ev.gain ?? 0.8));
      const isReversed = Boolean(ev.reversed || (ev.speed !== undefined && ev.speed < 0));
      const speedVal =
        ev.speed !== undefined && Number.isFinite(ev.speed) && ev.speed !== 0
          ? Math.abs(ev.speed)
          : 1;
      const speedSemi = speedVal !== 1 ? 12 * Math.log2(speedVal) : 0;
      const durSec = Math.max(0.05, ev.duration * cycleDurationSeconds);
      if (ev.type === 'sound') {
        this.ctx.host.triggerDrum(targetTrackId, {
          voice: ev.value,
          velocity,
          durationSec: durSec,
          ...(ev.pan !== undefined ? { pan: Math.max(-1, Math.min(1, ev.pan)) } : {}),
          ...(Math.abs(speedSemi) > 0.01 ? { tuneSemi: Math.max(-24, Math.min(24, speedSemi)) } : {}),
          ...(isReversed ? { reversed: true } : {}),
        });
      } else {
        const baseMidi = pitchToMidi(ev.value);
        const exactMidi = Math.max(0, Math.min(127, baseMidi + speedSemi));
        const shiftedMidi = Math.round(exactMidi);
        const fracBend = exactMidi - shiftedMidi;
        this.ctx.host.triggerSynthNote(synthTargetId, {
          midi: shiftedMidi,
          velocity,
          durationSec: durSec,
          wave: ev.synthSound || 'triangle',
          ...(Math.abs(fracBend) > 1e-4 ? { pitchBend: fracBend } : {}),
          ...(ev.lpf !== undefined ? { lpfHz: Math.max(40, Math.min(20000, ev.lpf)) } : {}),
          ...(ev.hpf !== undefined ? { hpfHz: Math.max(20, Math.min(18000, ev.hpf)) } : {}),
          ...(ev.pan !== undefined ? { pan: Math.max(-1, Math.min(1, ev.pan)) } : {}),
          ...(isReversed ? { reversed: true } : {}),
          gain: velocity,
        });
      }
    };

    for (const ev of cycleEvents) {
      const delayMs = Math.max(0, Math.round(ev.time * cycleDurationSeconds * 1000));
      if (delayMs === 0) {
        fireEvent(ev);
      } else {
        const timer = setTimeout(() => fireEvent(ev), delayMs);
        this.auditionTimers.push(timer);
      }
    }
  }

  public onTransportTick(seconds: number): void {
    const safeSec = Math.max(0, seconds);
    if (this.activeSequencerTracks.size > 0) {
      const bpm = this.ctx.pendingBpm || this.ctx.session.getState().bpm || 120;
      const stepDur = 60 / Math.max(20, bpm) / BEAT_STEPS;
      const step = Math.floor(safeSec / stepDur) % DRUM_STEPS;
      for (const trackId of this.activeSequencerTracks.keys()) {
        if (this.lastReportedStep.get(trackId) !== step) {
          this.lastReportedStep.set(trackId, step);
          this.ctx.onStepCallback?.(step);
          this.ctx.session.setSequencerStep(trackId, step);
        }
      }
    }

    if (this.activePianoMpeCues.size > 0) {
      const prevSec = this.lastMpeTickSec;
      const wrapped = prevSec < 0 || safeSec < prevSec - 0.05;
      const winStart = wrapped ? Math.max(0, safeSec - 0.025) : prevSec;
      const winEnd = safeSec + 0.015;
      for (const [trackId, cues] of this.activePianoMpeCues.entries()) {
        for (let i = 0; i < cues.length; i++) {
          const cue = cues[i];
          if (cue.startSec > winEnd) break;
          if (cue.startSec >= winStart && cue.startSec <= winEnd) {
            this.ctx.host.pushNote(trackId, {
              pitch: cue.midi,
              isOn: 2,
              pitchBend: cue.pitchBend,
              slide: cue.slide,
              pressure: cue.pressure,
              kind: 'synth',
            });
          }
        }
      }
    }
    this.lastMpeTickSec = safeSec;
  }

  public scheduleSequencer(track: DAWTrack): void {
    this.sequencerScheduleIds.delete(track.id);
    this.activeSequencerTracks.delete(track.id);
    if (track.frozen) {
      this.ctx.host.scheduleDrumHits(track.id, [], true);
      return;
    }

    const voices = track.drumPattern ?? track.sequencerVoices;
    const isSequencerActive =
      track.type === 'sequencer' ||
      track.instrumentKind === 'drums' ||
      Boolean(track.activeVersionId);
    if (!isSequencerActive || !voices?.length) {
      this.ctx.host.scheduleDrumHits(track.id, [], true);
      return;
    }

    this.graph.getOrCreateTrackNodes(track);
    const bpm = this.ctx.pendingBpm || this.ctx.session.getState().bpm || 120;
    const totalDur = Math.max(4, this.ctx.session.getState().duration || 60);
    const hits = buildSequencerHits(track, bpm, totalDur);
    this.ctx.host.setDrumChokeGroups(track.id, resolveDrumChokeGroups(track));
    this.ctx.host.scheduleDrumHits(track.id, hits, true);
    this.sequencerScheduleIds.set(track.id, this.scheduleSeq++);
    this.activeSequencerTracks.set(track.id, track);
  }

  /**
   * Schedules clean-room MIT pattern events with FULL per-voice filter/panner/room/delay/speed isolation
   * directly into the 64-bit WASM synth/drum engine.
   */
  public scheduleStrudel(trackId: string, patternCode: string, bpm?: number): void {
    const state = this.ctx.session.getState();
    const track = state.tracks.find((t) => t.id === trackId);
    if (track?.frozen) {
      this.strudelScheduleIds.delete(trackId);
      this.strudelScheduledKeys.delete(trackId);
      this.activePianoMpeCues.delete(trackId);
      this.ctx.host.scheduleSynthNotes(trackId, [], true);
      this.ctx.host.scheduleDrumHits(trackId, [], true);
      return;
    }

    if (bpm && bpm > 0) {
      this.ctx.setBpm(bpm);
    }
    const trimmedCode = patternCode ? patternCode.trim() : '';
    const effectiveBpm = Math.round((bpm && bpm > 0 ? bpm : this.ctx.pendingBpm || state.bpm || 120) * 100) / 100;
    const timeSig = state.timeSignature ?? [4, 4];
    const meterSig = (state.meterMap ?? []).map((m) => `${m.bar}:${m.num}/${m.den}`).join(',');
    const tempoSig = (state.tempoMap ?? []).map((n) => `${n.beat}:${n.bpm}:${n.curve ?? 0}`).join(',');
    const scheduleKey = `${trimmedCode}@${effectiveBpm}|${timeSig[0]}/${timeSig[1]}|${meterSig}|${tempoSig}`;

    if (trimmedCode && this.strudelScheduledKeys.get(trackId) === scheduleKey && this.strudelScheduleIds.has(trackId)) {
      return;
    }

    this.strudelScheduleIds.delete(trackId);
    this.strudelScheduledKeys.delete(trackId);
    this.activePianoMpeCues.delete(trackId);

    if (!trimmedCode) {
      this.ctx.host.scheduleSynthNotes(trackId, [], true);
      this.ctx.host.scheduleDrumHits(trackId, [], true);
      return;
    }

    const { synthNotes, drumHits, maxRoom, maxDelay } = buildStrudelEvents(
      patternCode,
      effectiveBpm,
      state.duration || 60,
      {
        timeSignature: timeSig,
        meterMap: state.meterMap,
        tempoMap: state.tempoMap,
      },
    );
    if (!synthNotes.length && !drumHits.length) return;

    this.graph.getOrCreateTrackNodes(track ?? trackId);

    if (maxRoom > 0 || maxDelay > 0) {
      this.ctx.host.setTrackMixer(trackId, {
        ...(maxRoom > 0 ? { sendA: maxRoom } : {}),
        ...(maxDelay > 0 ? { sendB: maxDelay } : {}),
      });
    }

    if (synthNotes.length > 0) {
      const hasTrackInst = (track?.devices ?? []).some(
        (d) => d.enabled && !d.bypassed && (d.kind === 'sampler' || isSynthPluginDevice(d)),
      );
      if (!hasTrackInst) {
        void this.ctx.host.ensureSynthPlugin(trackId, synthNotes[0]?.wave);
      }
      const mpeCues: Array<{ startSec: number; midi: number; pitchBend: number; slide: number; pressure: number }> = [];
      for (const n of synthNotes) {
        const bend = typeof n.pitchBend === 'number' && Number.isFinite(n.pitchBend) ? n.pitchBend : 0;
        const fracBend = bend - Math.trunc(bend);
        if (Math.abs(fracBend) > 1e-4) {
          mpeCues.push({
            startSec: n.startSec ?? 0,
            midi: Math.max(0, Math.min(127, Math.round(n.midi + Math.trunc(bend)))),
            pitchBend: fracBend,
            slide: 0.5,
            pressure: 0,
          });
        }
      }
      if (mpeCues.length > 0) {
        mpeCues.sort((a, b) => a.startSec - b.startSec);
        this.activePianoMpeCues.set(trackId, mpeCues);
      }
    }
    this.ctx.host.scheduleSynthNotes(trackId, synthNotes, true);
    this.ctx.host.scheduleDrumHits(trackId, drumHits, true);
    this.strudelScheduleIds.set(trackId, this.scheduleSeq++);
    this.strudelScheduledKeys.set(trackId, scheduleKey);
  }

  public schedulePiano(track: DAWTrack): void {
    this.pianoScheduleIds.delete(track.id);
    this.activePianoMpeCues.delete(track.id);
    if (track.frozen) {
      this.ctx.host.scheduleSynthNotes(track.id, [], true);
      return;
    }
    const bpm = this.ctx.pendingBpm || this.ctx.session.getState().bpm || 120;
    const notes = buildPianoNotes(track, bpm, this.ctx.session.getState().duration || 60);
    if (!notes.length) {
      this.ctx.host.scheduleSynthNotes(track.id, [], true);
      return;
    }

    this.graph.getOrCreateTrackNodes(track);
    const hasTrackInst = (track.devices ?? []).some(
      (d) => d.enabled && !d.bypassed && (d.kind === 'sampler' || isSynthPluginDevice(d)),
    );
    if (!hasTrackInst) {
      void this.ctx.host.ensureSynthPlugin(track.id);
    }
    this.ctx.host.scheduleSynthNotes(track.id, notes, true);

    const mpeCues: Array<{ startSec: number; midi: number; pitchBend: number; slide: number; pressure: number }> = [];
    for (const n of notes) {
      const bend = typeof n.pitchBend === 'number' && Number.isFinite(n.pitchBend) ? n.pitchBend : 0;
      const slide = typeof n.slide === 'number' && Number.isFinite(n.slide) ? n.slide : 0.5;
      const pressure = typeof n.pressure === 'number' && Number.isFinite(n.pressure) ? n.pressure : 0;
      const intShift = Math.trunc(bend);
      const fracBend = bend - intShift;
      if (Math.abs(fracBend) > 1e-4 || Math.abs(slide - 0.5) > 0.005 || pressure > 1e-4) {
        const shiftedMidi = Math.max(0, Math.min(127, Math.round(n.midi + intShift)));
        mpeCues.push({
          startSec: n.startSec ?? 0,
          midi: shiftedMidi,
          pitchBend: fracBend,
          slide,
          pressure,
        });
      }
    }
    if (mpeCues.length > 0) {
      mpeCues.sort((a, b) => a.startSec - b.startSec);
      this.activePianoMpeCues.set(track.id, mpeCues);
    }

    this.pianoScheduleIds.set(track.id, [this.scheduleSeq++]);
  }

  public scheduleSamplerZones(track: DAWTrack): void {
    if (track.frozen) return;
    const allSamplerDevs = (track.devices ?? []).filter((d) => d.kind === 'sampler');
    const activeSamplerDev = allSamplerDevs.find((d) => d.enabled && !d.bypassed);
    if (allSamplerDevs.length > 0 && !activeSamplerDev) return;
    const devId = activeSamplerDev?.id ?? '__inst_sampler__';
    if (!Array.isArray(track.samplerZones) || track.samplerZones.length === 0) {
      if (activeSamplerDev || track.instrumentKind === 'sampler') {
        this.ctx.host.clearSamplerZones(track.id, activeSamplerDev?.id);
      }
      return;
    }
    this.graph.getOrCreateTrackNodes(track);
    this.ctx.host.clearSamplerZones(track.id, activeSamplerDev?.id);
    track.samplerZones.slice(0, 64).forEach((zone, idx) => {
      this.ctx.host.setSamplerZone(track.id, idx, zone, activeSamplerDev?.id);
      if (zone.rrGroup !== undefined || zone.rrIndex !== undefined) {
        this.ctx.host.setSamplerZoneRoundRobin(
          track.id,
          devId,
          idx,
          Math.max(0, Math.min(16, Math.round(zone.rrGroup ?? 0))),
          Math.max(0, Math.min(255, Math.round(zone.rrIndex ?? 0))),
        );
      }
    });
  }

  public scheduleTrack(track: DAWTrack): void {
    if (track.frozen) {
      this.clearTrackSchedules(track.id);
      return;
    }
    if (
      track.type === 'sequencer' ||
      track.instrumentKind === 'drums' ||
      (Boolean(track.activeVersionId) && (track.drumPattern !== undefined || track.sequencerVoices !== undefined))
    ) {
      this.scheduleSequencer(track);
    }
    if (
      track.type === 'pianoroll' ||
      track.instrumentKind === 'keys' ||
      (Boolean(track.activeVersionId) && (track.midiNotes !== undefined || track.pianoRollNotes !== undefined))
    ) {
      this.schedulePiano(track);
    }
    const code = track.patternCode ?? track.strudelCode ?? '';
    if (track.type === 'strudel' || track.instrumentKind === 'pattern' || Boolean(code.trim())) {
      this.scheduleStrudel(track.id, code);
    }
    if (track.instrumentKind === 'sampler' || (track.samplerZones && track.samplerZones.length > 0)) {
      this.scheduleSamplerZones(track);
    }
  }

  public clearTrackSchedules(trackId: string): void {
    this.sequencerScheduleIds.delete(trackId);
    this.activeSequencerTracks.delete(trackId);
    this.activePianoMpeCues.delete(trackId);
    this.lastReportedStep.delete(trackId);
    this.strudelScheduleIds.delete(trackId);
    this.strudelScheduledKeys.delete(trackId);
    this.pianoScheduleIds.delete(trackId);
    this.ctx.host.scheduleSynthNotes(trackId, [], true);
    this.ctx.host.scheduleDrumHits(trackId, [], true);
  }

  public reset(): void {
    this.stopAuditionPattern();
    this.sequencerScheduleIds.clear();
    this.activeSequencerTracks.clear();
    this.activePianoMpeCues.clear();
    this.lastMpeTickSec = -1;
    this.lastReportedStep.clear();
    this.strudelScheduleIds.clear();
    this.strudelScheduledKeys.clear();
    this.pianoScheduleIds.clear();
  }
}
