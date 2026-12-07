import { type DAWTrack } from '../types';
import { BEAT_STEPS, DRUM_STEPS } from '../notes';
import { parseStrudelPattern } from '../strudel/parse';
import { getDecodedAudioBuffer } from '../../audio/fetch';
import type { DrumHitTrigger, SynthNoteTrigger } from '../host';
import type { EngineContext } from './context';

export interface SamplerAuditionOptions {
  midi?: number;
  velocity?: number;
  startSec?: number;
  endSec?: number;
  pan?: number;
  trackId?: string;
  clipKey?: string;
  url?: string;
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
  const m = pitch.trim().toUpperCase().match(/^([A-G][#B]?)(-?\d)$/);
  if (!m) return 60;
  const semi = NOTE_BASE[m[1]] ?? 0;
  const oct = parseInt(m[2], 10);
  return Math.max(0, Math.min(127, (oct + 1) * 12 + semi));
}

function durationTokenToSeconds(duration: string | number, bpm: number): number {
  if (typeof duration === 'number' && Number.isFinite(duration)) return Math.max(0.02, duration);
  const spb = 60 / Math.max(20, bpm || 120);
  const token = String(duration || '8n').trim().toLowerCase();
  if (token === '1m' || token === '1n') return spb * 4;
  if (token === '2n') return spb * 2;
  if (token === '4n') return spb;
  if (token === '8n') return spb * 0.5;
  if (token === '16n') return spb * 0.25;
  if (token === '32n') return spb * 0.125;
  const numeric = Number(token);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : spb * 0.5;
}

export class SynthController {
  public sequencerScheduleIds = new Map<string, number>();
  public strudelScheduleIds = new Map<string, number>();
  public strudelScheduledKeys = new Map<string, string>();
  public pianoScheduleIds = new Map<string, number[]>();
  private scheduleSeq = 1;
  private activeSequencerTracks = new Map<string, DAWTrack>();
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

  public async playNote(
    pitch: string,
    duration: string | number = '8n',
    velocity = 0.8,
    trackId?: string,
    wave?: string,
  ): Promise<void> {
    await this.graph.init();
    await this.ctx.resumeAudioContext();
    const targetTrackId = this.resolveLiveAuditionTrackId(trackId);
    if (targetTrackId !== 'master') {
      this.graph.getOrCreateTrackNodes(targetTrackId);
    }
    const bpm = this.ctx.pendingBpm || this.ctx.session.getState().bpm || 120;
    const safeVel = Number.isFinite(velocity) ? Math.max(0.01, Math.min(1, velocity)) : 0.8;
    this.ctx.host.triggerSynthNote(targetTrackId, {
      midi: pitchToMidi(pitch),
      velocity: safeVel,
      durationSec: durationTokenToSeconds(duration, bpm),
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

    let clipId: number | undefined;
    if (typeof source === 'string') {
      const existingMeta = this.ctx.host.uploadedClipMeta.get(opts?.clipKey ?? source);
      if (existingMeta) {
        clipId = existingMeta.clipId;
      } else {
        const buffer = await getDecodedAudioBuffer(source, 'high');
        const clipKey = opts?.clipKey ?? `preview:sampler:${source}`;
        clipId = this.ctx.host.uploadClip(clipKey, source, buffer).clipId;
      }
    } else {
      const url = opts?.url ?? 'preview://sampler';
      const clipKey = opts?.clipKey ?? `preview:sampler:${source.length}:${source.sampleRate}`;
      clipId = this.ctx.host.uploadClip(clipKey, url, source).clipId;
    }

    const targetTrackId = this.resolveLiveAuditionTrackId(opts?.trackId);
    if (targetTrackId !== 'master') {
      this.graph.getOrCreateTrackNodes(targetTrackId);
    }
    this.ctx.host.setSamplerZones(targetTrackId, [
      {
        clipId,
        lowNote: 0,
        highNote: 127,
        rootNote: 60,
        lowVel: 0,
        highVel: 1,
        startSec: Math.max(0, opts?.startSec ?? 0),
        endSec: Math.max(0, opts?.endSec ?? 0),
        loopMode: false,
        gainDb: 0,
        pan: opts?.pan ?? 0,
      },
    ]);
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

    const effectiveBpm = Math.max(20, Math.min(360, bpm && bpm > 0 ? bpm : this.ctx.pendingBpm || 120));
    const baseCycleSeconds = (60 / effectiveBpm) * 4;
    const effectiveRate = Math.max(0.1, parsed.effectiveBarRate || 1.0);
    const cycleDurationSeconds = baseCycleSeconds / effectiveRate;
    const targetTrackId = this.resolveLiveAuditionTrackId(trackId);
    if (targetTrackId !== 'master') {
      this.graph.getOrCreateTrackNodes(targetTrackId);
    }

    const seq = this.auditionPatternSeq;
    const fireEvent = (ev: (typeof cycleEvents)[number]) => {
      if (seq !== this.auditionPatternSeq) return;
      const velocity = Math.max(0.05, Math.min(1, ev.gain ?? 0.8));
      if (ev.type === 'sound') {
        this.ctx.host.triggerDrum(targetTrackId, {
          voice: ev.value,
          velocity,
          ...(ev.pan !== undefined ? { pan: Math.max(-1, Math.min(1, ev.pan)) } : {}),
        });
      } else {
        this.ctx.host.triggerSynthNote(targetTrackId, {
          midi: pitchToMidi(ev.value),
          velocity,
          durationSec: Math.max(0.05, ev.duration * cycleDurationSeconds),
          wave: ev.synthSound || 'triangle',
          ...(ev.lpf !== undefined ? { lpfHz: Math.max(40, Math.min(20000, ev.lpf)) } : {}),
          ...(ev.hpf !== undefined ? { hpfHz: Math.max(20, Math.min(18000, ev.hpf)) } : {}),
          ...(ev.pan !== undefined ? { pan: Math.max(-1, Math.min(1, ev.pan)) } : {}),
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
    if (this.activeSequencerTracks.size === 0) return;
    const bpm = this.ctx.pendingBpm || this.ctx.session.getState().bpm || 120;
    const stepDur = 60 / Math.max(20, bpm) / BEAT_STEPS;
    const step = Math.floor(Math.max(0, seconds) / stepDur) % DRUM_STEPS;
    for (const trackId of this.activeSequencerTracks.keys()) {
      if (this.lastReportedStep.get(trackId) !== step) {
        this.lastReportedStep.set(trackId, step);
        this.ctx.onStepCallback?.(step);
        this.ctx.session.setSequencerStep(trackId, step);
      }
    }
  }

  public scheduleSequencer(track: DAWTrack): void {
    this.sequencerScheduleIds.delete(track.id);
    this.activeSequencerTracks.delete(track.id);

    const isSequencerActive = track.type === 'sequencer' || Boolean(track.activeVersionId);
    if (!isSequencerActive || !track.sequencerVoices?.length) {
      this.ctx.host.scheduleDrumHits(track.id, [], true);
      return;
    }

    this.graph.getOrCreateTrackNodes(track);
    const bpm = this.ctx.pendingBpm || this.ctx.session.getState().bpm || 120;
    const stepDur = 60 / Math.max(20, bpm) / BEAT_STEPS;
    const totalDur = Math.max(4, this.ctx.session.getState().duration || 60);
    const loopLen = DRUM_STEPS * stepDur;
    const repeats = Math.min(256, Math.max(1, Math.ceil(totalDur / loopLen)));

    const hits: DrumHitTrigger[] = [];
    for (let rep = 0; rep < repeats; rep++) {
      const barBase = rep * loopLen;
      for (const voice of track.sequencerVoices) {
        if (voice.muted) continue;
        const name = voice.name.toLowerCase();
        for (let step = 0; step < voice.steps.length; step++) {
          if (!voice.steps[step]) continue;
          hits.push({
            voice: name,
            velocity: Math.max(0.05, Math.min(1, voice.velocity[step] ?? 0.8)),
            startSec: barBase + step * stepDur,
          });
        }
      }
    }

    this.ctx.host.scheduleDrumHits(track.id, hits, true);
    this.sequencerScheduleIds.set(track.id, this.scheduleSeq++);
    this.activeSequencerTracks.set(track.id, track);
  }

  /**
   * Schedules clean-room MIT pattern events with FULL per-voice filter/panner isolation in `stack()`
   * directly into the 64-bit WASM synth/drum engine.
   */
  public scheduleStrudel(trackId: string, patternCode: string, bpm?: number): void {
    if (bpm && bpm > 0) {
      this.ctx.setBpm(bpm);
    }
    const trimmedCode = patternCode ? patternCode.trim() : '';
    const effectiveBpm = Math.round((bpm && bpm > 0 ? bpm : this.ctx.pendingBpm || 120) * 100) / 100;
    const scheduleKey = `${trimmedCode}@${effectiveBpm}`;

    if (trimmedCode && this.strudelScheduledKeys.get(trackId) === scheduleKey && this.strudelScheduleIds.has(trackId)) {
      return;
    }

    this.strudelScheduleIds.delete(trackId);
    this.strudelScheduledKeys.delete(trackId);

    if (!trimmedCode) {
      this.ctx.host.scheduleSynthNotes(trackId, [], true);
      this.ctx.host.scheduleDrumHits(trackId, [], true);
      return;
    }

    const parsed = parseStrudelPattern(patternCode);
    const patternCycles = parsed.cycles.length > 0 ? parsed.cycles : [parsed.events];
    const allEvents = patternCycles.flat();
    if (!allEvents.length) return;

    const track = this.ctx.session.getState().tracks.find((t) => t.id === trackId);
    this.graph.getOrCreateTrackNodes(track ?? trackId);

    const baseCycleSeconds = (60 / effectiveBpm) * 4;
    const effectiveRate = Math.max(0.1, parsed.effectiveBarRate || 1.0);
    const cycleDurationSeconds = baseCycleSeconds / effectiveRate;
    const totalDur = Math.max(cycleDurationSeconds * patternCycles.length, this.ctx.session.getState().duration || 60);
    const totalCyclesToEmit = Math.min(128, Math.max(patternCycles.length, Math.ceil(totalDur / cycleDurationSeconds)));

    const synthNotes: SynthNoteTrigger[] = [];
    const drumHits: DrumHitTrigger[] = [];

    for (let cyc = 0; cyc < totalCyclesToEmit; cyc++) {
      const cycleEvents = patternCycles[cyc % patternCycles.length];
      const cycStart = cyc * cycleDurationSeconds;
      for (const ev of cycleEvents) {
        const startSec = cycStart + ev.time * cycleDurationSeconds;
        const durSec = Math.max(0.05, ev.duration * cycleDurationSeconds);
        const velocity = Math.max(0.05, Math.min(1, ev.gain ?? 0.8));

        if (ev.type === 'sound') {
          drumHits.push({
            voice: ev.value,
            velocity,
            startSec,
            ...(ev.pan !== undefined ? { pan: Math.max(-1, Math.min(1, ev.pan)) } : {}),
          });
        } else {
          // Strict per-voice isolation: wave, lpfHz, hpfHz, pan, gain travel per note event!
          synthNotes.push({
            midi: pitchToMidi(ev.value),
            velocity,
            startSec,
            durationSec: durSec,
            wave: ev.synthSound || 'triangle',
            ...(ev.lpf !== undefined ? { lpfHz: Math.max(40, Math.min(20000, ev.lpf)) } : {}),
            ...(ev.hpf !== undefined ? { hpfHz: Math.max(20, Math.min(18000, ev.hpf)) } : {}),
            ...(ev.pan !== undefined ? { pan: Math.max(-1, Math.min(1, ev.pan)) } : {}),
            gain: velocity,
          });
        }
      }
    }

    this.ctx.host.scheduleSynthNotes(trackId, synthNotes, true);
    this.ctx.host.scheduleDrumHits(trackId, drumHits, true);
    this.strudelScheduleIds.set(trackId, this.scheduleSeq++);
    this.strudelScheduledKeys.set(trackId, scheduleKey);
  }

  public schedulePiano(track: DAWTrack): void {
    this.pianoScheduleIds.delete(track.id);
    if (!track.pianoRollNotes?.length) {
      this.ctx.host.scheduleSynthNotes(track.id, [], true);
      return;
    }

    this.graph.getOrCreateTrackNodes(track);
    const bpm = this.ctx.pendingBpm || this.ctx.session.getState().bpm || 120;
    const stepSec = 60 / Math.max(20, bpm) / BEAT_STEPS;
    const maxStep = Math.max(32, ...track.pianoRollNotes.map((n) => Math.ceil(n.startTime + n.duration)));
    const loopSteps = Math.max(32, Math.ceil(maxStep / 16) * 16);
    const loopDur = loopSteps * stepSec;
    const totalDur = Math.max(loopDur, this.ctx.session.getState().duration || 60);
    const repeats = Math.min(64, Math.max(1, Math.ceil(totalDur / loopDur)));

    const notes: SynthNoteTrigger[] = [];
    for (let rep = 0; rep < repeats; rep++) {
      const base = rep * loopDur;
      for (const n of track.pianoRollNotes) {
        notes.push({
          midi: Number.isFinite(n.midi) ? n.midi : pitchToMidi(n.pitch),
          velocity: Math.max(0.05, Math.min(1, n.velocity ?? 0.8)),
          startSec: base + n.startTime * stepSec,
          durationSec: Math.max(0.05, n.duration * stepSec),
        });
      }
    }

    this.ctx.host.scheduleSynthNotes(track.id, notes, true);
    this.pianoScheduleIds.set(track.id, [this.scheduleSeq++]);
  }

  public scheduleTrack(track: DAWTrack): void {
    if (track.type === 'sequencer' || (Boolean(track.activeVersionId) && track.sequencerVoices !== undefined)) {
      this.scheduleSequencer(track);
    }
    if (track.type === 'pianoroll' || (Boolean(track.activeVersionId) && track.pianoRollNotes !== undefined)) {
      this.schedulePiano(track);
    }
    if (track.type === 'strudel' || Boolean(track.strudelCode?.trim())) {
      this.scheduleStrudel(track.id, track.strudelCode ?? '');
    }
  }

  public clearTrackSchedules(trackId: string): void {
    this.sequencerScheduleIds.delete(trackId);
    this.activeSequencerTracks.delete(trackId);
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
    this.lastReportedStep.clear();
    this.strudelScheduleIds.clear();
    this.strudelScheduledKeys.clear();
    this.pianoScheduleIds.clear();
  }
}
