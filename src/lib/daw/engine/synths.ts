import * as Tone from 'tone';
import { DEFAULT_FX, type DAWTrack, type DSPFxConfig } from '../types';
import { BEAT_STEPS, DRUM_STEPS } from '../notes';
import { parseStrudelPattern } from '../strudel/parse';
import type { EngineContext } from './context';

export interface DrumSynths {
  kick: Tone.MembraneSynth;
  snare: Tone.NoiseSynth;
  hihat: Tone.MetalSynth;
  clap: Tone.NoiseSynth;
  tom: Tone.MembraneSynth;
  perc: Tone.MembraneSynth;
  crash: Tone.MetalSynth;
  disposeAll?: () => void;
}

export interface SynthTrackHost {
  input: Tone.Gain;
  panner: Tone.Panner;
  filter: Tone.Filter;
  reverb?: Tone.Reverb;
  delay?: Tone.FeedbackDelay;
  polySynth?: Tone.PolySynth;
  drumSynths?: DrumSynths;
  lastSynthSound?: string;
  lastPan?: number;
  lastFilterType?: string;
  lastFilterCutoff?: number;
  lastRoomWet?: number;
  lastDelayWet?: number;
  pendingReverbInit?: boolean;
}

export interface SynthGraphHooks {
  getTrackNodes: (trackId: string) => SynthTrackHost | undefined;
  hasTrackNodes: (trackId: string) => boolean;
  getOrCreateTrackNodes: (trackOrId: string | DAWTrack) => SynthTrackHost;
  syncTrackFxChain: (
    nodes: SynthTrackHost,
    fxConfig: DSPFxConfig,
    forceEffects?: { reverb?: boolean; delay?: boolean },
  ) => void;
  init: () => Promise<void>;
}

/**
 * Single factory for DAW polyphonic synth voices (used across track creation, lazy upgrades, and live previews).
 */
export function createPolySynth(input: Tone.Gain): Tone.PolySynth {
  const synth = new Tone.PolySynth({
    maxPolyphony: 12,
    voice: Tone.Synth,
    options: {
      oscillator: { type: 'triangle' },
      envelope: { attack: 0.02, decay: 0.1, sustain: 0.3, release: 0.8 },
    },
  });
  synth.connect(input);
  return synth;
}

/**
 * Lazy 7-voice drum synth proxy that instantiates each voice only when triggered.
 */
export function createLazyDrumSynths(input: Tone.Gain): DrumSynths {
  let _kick: Tone.MembraneSynth | undefined;
  let _snare: Tone.NoiseSynth | undefined;
  let _hihat: Tone.MetalSynth | undefined;
  let _clap: Tone.NoiseSynth | undefined;
  let _tom: Tone.MembraneSynth | undefined;
  let _perc: Tone.MembraneSynth | undefined;
  let _crash: Tone.MetalSynth | undefined;

  return {
    get kick() {
      if (!_kick) {
        _kick = new Tone.MembraneSynth({
          pitchDecay: 0.05,
          octaves: 8,
          oscillator: { type: 'sine' },
          envelope: { attack: 0.001, decay: 0.4, sustain: 0.01, release: 0.4 },
        });
        _kick.connect(input);
      }
      return _kick;
    },
    get snare() {
      if (!_snare) {
        _snare = new Tone.NoiseSynth({
          noise: { type: 'white' },
          envelope: { attack: 0.001, decay: 0.2, sustain: 0 },
        });
        _snare.connect(input);
      }
      return _snare;
    },
    get hihat() {
      if (!_hihat) {
        _hihat = new Tone.MetalSynth({
          envelope: { attack: 0.001, decay: 0.05, release: 0.05 },
          harmonicity: 5.1,
          modulationIndex: 32,
          resonance: 4000,
          octaves: 1.5,
        });
        _hihat.connect(input);
      }
      return _hihat;
    },
    get clap() {
      if (!_clap) {
        _clap = new Tone.NoiseSynth({
          noise: { type: 'pink' },
          envelope: { attack: 0.005, decay: 0.15, sustain: 0 },
        });
        _clap.connect(input);
      }
      return _clap;
    },
    get tom() {
      if (!_tom) {
        _tom = new Tone.MembraneSynth({
          pitchDecay: 0.03,
          octaves: 4,
          oscillator: { type: 'sine' },
          envelope: { attack: 0.001, decay: 0.3, sustain: 0.01, release: 0.3 },
        });
        _tom.connect(input);
      }
      return _tom;
    },
    get perc() {
      if (!_perc) {
        _perc = new Tone.MembraneSynth({
          pitchDecay: 0.02,
          octaves: 4,
          oscillator: { type: 'triangle' },
          envelope: { attack: 0.001, decay: 0.15, sustain: 0.01, release: 0.2 },
        });
        _perc.connect(input);
      }
      return _perc;
    },
    get crash() {
      if (!_crash) {
        _crash = new Tone.MetalSynth({
          envelope: { attack: 0.001, decay: 0.8, release: 0.8 },
          harmonicity: 3.2,
          modulationIndex: 64,
          resonance: 2000,
          octaves: 2.0,
        });
        _crash.connect(input);
      }
      return _crash;
    },
    disposeAll() {
      _kick?.dispose();
      _snare?.dispose();
      _hihat?.dispose();
      _clap?.dispose();
      _tom?.dispose();
      _perc?.dispose();
      _crash?.dispose();
    },
  };
}

export function playDrum(
  trackNode: Pick<SynthTrackHost, 'drumSynths'>,
  instrument: string,
  triggerTime: number,
  velocity: number,
): void {
  if (!trackNode.drumSynths) throw new Error('Drum instrument is unavailable');
  const inst = instrument.toLowerCase().split(':')[0];

  if (inst === 'kick' || inst === 'bd') {
    trackNode.drumSynths.kick.triggerAttackRelease('C1', '8n', triggerTime, velocity);
  } else if (inst === 'snare' || inst === 'sd') {
    trackNode.drumSynths.snare.triggerAttackRelease('8n', triggerTime, velocity);
  } else if (inst === 'hihat' || inst === 'hi-hat' || inst === 'hh' || inst === 'ch') {
    trackNode.drumSynths.hihat.triggerAttackRelease('16n', triggerTime, velocity);
  } else if (inst === 'oh' || inst === 'openhat') {
    trackNode.drumSynths.hihat.triggerAttackRelease('8n', triggerTime, Math.min(1, velocity * 0.95));
  } else if (inst === 'clap' || inst === 'cp') {
    trackNode.drumSynths.clap.triggerAttackRelease('16n', triggerTime, velocity);
  } else if (inst === 'tom' || inst === 'mt') {
    trackNode.drumSynths.tom.triggerAttackRelease('D2', '8n', triggerTime, velocity);
  } else if (inst === 'ht') {
    trackNode.drumSynths.tom.triggerAttackRelease('G2', '8n', triggerTime, velocity);
  } else if (inst === 'lt') {
    trackNode.drumSynths.tom.triggerAttackRelease('G1', '8n', triggerTime, velocity);
  } else if (inst === 'perc' || inst === 'rim' || inst === 'cb' || inst === 'shaker') {
    trackNode.drumSynths.perc.triggerAttackRelease('G2', '16n', triggerTime, velocity);
  } else if (inst === 'crash' || inst === 'cymbal' || inst === 'cr') {
    trackNode.drumSynths.crash.triggerAttackRelease('8n', triggerTime, velocity);
  } else if (inst === 'ride') {
    trackNode.drumSynths.crash.triggerAttackRelease('16n', triggerTime, Math.min(1, velocity * 0.7));
  }
}

export class SynthController {
  public sequencerScheduleIds = new Map<string, number>();
  public strudelScheduleIds = new Map<string, number>();
  public strudelScheduledKeys = new Map<string, string>();
  public pianoScheduleIds = new Map<string, number[]>();

  constructor(
    private readonly ctx: EngineContext,
    private readonly graph: SynthGraphHooks,
  ) {}

  public async playNote(pitch: string, duration = '8n', velocity = 0.8, trackId?: string): Promise<void> {
    await this.ctx.resumeAudioContext();
    await this.graph.init();
    const targetTrackId = trackId || this.ctx.session.getState().selectedTrackId || 'master';
    const trackNode = this.graph.getOrCreateTrackNodes(targetTrackId);
    if (!trackNode.polySynth) {
      trackNode.polySynth = createPolySynth(trackNode.input);
    }
    trackNode.polySynth.triggerAttackRelease(pitch, duration, undefined, velocity);
  }

  public triggerNote(trackId: string, pitch: string, duration = '8n', velocity = 0.8): Promise<void> {
    return this.playNote(pitch, duration, velocity, trackId);
  }

  public async triggerDrumStep(instrument: string, time?: number, velocity = 0.8, trackId?: string): Promise<void> {
    if (typeof window === 'undefined' || typeof globalThis.AudioContext === 'undefined') return;
    await this.ctx.resumeAudioContext();
    await this.graph.init();
    const targetTrackId = trackId || this.ctx.session.getState().selectedTrackId || 'master';
    const trackNode = this.graph.getOrCreateTrackNodes(targetTrackId);
    if (!trackNode.drumSynths) {
      trackNode.drumSynths = createLazyDrumSynths(trackNode.input);
    }
    playDrum(trackNode, instrument, time ?? Tone.now(), velocity);
  }

  public triggerDrum(trackIdOrVoice: string, voiceOrVelocity?: string | number, maybeVelocity?: number): void {
    if (typeof voiceOrVelocity === 'number' || voiceOrVelocity === undefined) {
      void this.triggerDrumStep(trackIdOrVoice, undefined, (voiceOrVelocity as number) || 0.8);
    } else {
      void this.triggerDrumStep(voiceOrVelocity, undefined, maybeVelocity || 0.8, trackIdOrVoice);
    }
  }

  public scheduleSequencer(track: DAWTrack): void {
    if (!this.ctx.isToneReady) return;
    const transport = Tone.getTransport();
    const existingScheduleId = this.sequencerScheduleIds.get(track.id);
    if (existingScheduleId !== undefined) {
      transport.clear(existingScheduleId);
      this.sequencerScheduleIds.delete(track.id);
    }

    const isSequencerActive = track.type === 'sequencer' || Boolean(track.activeVersionId);
    if (!isSequencerActive || !track.sequencerVoices?.length) return;

    const voices = track.sequencerVoices;
    const trackNode = this.graph.getOrCreateTrackNodes(track);

    const scheduleId = transport.scheduleRepeat((time) => {
      const ticks = transport.getTicksAtTime(time);
      const step = Math.floor(ticks / (transport.PPQ / BEAT_STEPS)) % DRUM_STEPS;
      if (!this.ctx.offline) {
        Tone.getDraw().schedule(() => {
          if (this.ctx.onStepCallback) {
            this.ctx.onStepCallback(step);
          }
          this.ctx.session.setSequencerStep(track.id, step);
        }, time);
      }

      if (trackNode.drumSynths) {
        voices.forEach((voice) => {
          if (voice.steps[step] && !voice.muted) {
            playDrum(trackNode, voice.name, time, voice.velocity[step] ?? 0.8);
          }
        });
      }
    }, '16n');

    this.sequencerScheduleIds.set(track.id, scheduleId);
  }

  public scheduleStrudel(trackId: string, patternCode: string, bpm?: number): void {
    if (bpm && bpm > 0) {
      this.ctx.setBpm(bpm);
    }
    if (!this.ctx.isToneReady) return;
    const trimmedCode = patternCode ? patternCode.trim() : '';
    const effectiveBpm = Math.round((Number(Tone.getTransport()?.bpm?.value) || this.ctx.pendingBpm || 120) * 100) / 100;
    const scheduleKey = `${trimmedCode}@${effectiveBpm}`;
    const existingNodes = this.graph.getTrackNodes(trackId);
    if (
      trimmedCode &&
      this.strudelScheduleIds.has(trackId) &&
      this.strudelScheduledKeys.get(trackId) === scheduleKey &&
      existingNodes?.polySynth &&
      existingNodes?.drumSynths
    ) {
      return;
    }

    const existingScheduleId = this.strudelScheduleIds.get(trackId);
    if (existingScheduleId !== undefined) {
      Tone.getTransport().clear(existingScheduleId);
      this.strudelScheduleIds.delete(trackId);
    }
    this.strudelScheduledKeys.delete(trackId);

    if (!trimmedCode) return;

    const parsed = parseStrudelPattern(patternCode);
    const patternCycles = parsed.cycles.length > 0 ? parsed.cycles : [parsed.events];
    const allEvents = patternCycles.flat();
    if (!allEvents.length) return;
    const track = this.ctx.session.getState().tracks.find((t) => t.id === trackId);
    const nodes = this.graph.getOrCreateTrackNodes(track ?? trackId);
    const fxConfig = track?.fx || DEFAULT_FX;
    const needsRoom = allEvents.some((event) => event.room !== undefined);
    const needsDelay = allEvents.some((event) => event.delay !== undefined);

    if (needsDelay) {
      this.graph.syncTrackFxChain(nodes, fxConfig, { reverb: Boolean(nodes.reverb), delay: true });
    }
    if (needsRoom) {
      if (nodes.reverb || this.ctx.offline || fxConfig.reverb.enabled) {
        this.graph.syncTrackFxChain(nodes, fxConfig, { reverb: true, delay: needsDelay });
      } else if (!nodes.pendingReverbInit) {
        nodes.pendingReverbInit = true;
        setTimeout(() => {
          if (!this.graph.hasTrackNodes(trackId)) return;
          try {
            const rev = new Tone.Reverb({
              decay: Math.max(0.1, fxConfig.reverb.enabled ? fxConfig.reverb.decay : 1.1),
              wet: nodes.lastRoomWet ?? 0,
            });
            void rev.ready.then(() => {
              nodes.pendingReverbInit = false;
              if (!this.graph.hasTrackNodes(trackId)) {
                rev.dispose();
                return;
              }
              nodes.reverb = rev;
              if (nodes.lastRoomWet !== undefined) {
                nodes.reverb.wet.value = nodes.lastRoomWet;
              }
              const latestTrack = this.ctx.session.getState().tracks.find((t) => t.id === trackId);
              this.graph.syncTrackFxChain(nodes, latestTrack?.fx || DEFAULT_FX, {
                reverb: true,
                delay: Boolean(nodes.delay),
              });
            });
          } catch {
            nodes.pendingReverbInit = false;
          }
        }, 45);
      }
    }
    if (!needsRoom && nodes.reverb && !fxConfig.reverb?.enabled && nodes.lastRoomWet !== 0) {
      nodes.lastRoomWet = 0;
      nodes.reverb.wet.rampTo(0, 0.03);
    }
    if (!needsDelay && nodes.delay && !fxConfig.delay?.enabled && nodes.lastDelayWet !== 0) {
      nodes.lastDelayWet = 0;
      nodes.delay.wet.rampTo(0, 0.03);
    }

    const currentBpm = bpm && bpm > 0 ? bpm : (Tone.getTransport()?.bpm?.value || 120);
    const baseCycleSeconds = (60 / currentBpm) * 4;
    const effectiveRate = Math.max(0.1, parsed.effectiveBarRate || 1.0);
    const cycleDurationSeconds = baseCycleSeconds / effectiveRate;
    const SLICES_PER_CYCLE = 16;
    const sliceDurationSeconds = cycleDurationSeconds / SLICES_PER_CYCLE;

    const bucketedCycles = patternCycles.map((cycleEvents) => {
      const buckets: (typeof cycleEvents)[] = Array.from({ length: SLICES_PER_CYCLE }, () => []);
      for (const ev of cycleEvents) {
        const idx = Math.min(SLICES_PER_CYCLE - 1, Math.max(0, Math.floor(ev.time * SLICES_PER_CYCLE)));
        buckets[idx].push(ev);
      }
      return buckets;
    });

    if (Tone.getTransport()?.scheduleRepeat) {
      let tickCounter = 0;
      let filterModifiedInCycle = false;
      const scheduleId = Tone.getTransport().scheduleRepeat((time) => {
        const cycleIdx = Math.floor(tickCounter / SLICES_PER_CYCLE) % bucketedCycles.length;
        const sliceIdx = tickCounter % SLICES_PER_CYCLE;
        tickCounter++;
        const sliceEvents = bucketedCycles[cycleIdx]?.[sliceIdx];
        if (!sliceEvents || sliceEvents.length === 0) return;

        const sliceStartFraction = sliceIdx / SLICES_PER_CYCLE;

        for (const event of sliceEvents) {
          const offsetSeconds = Math.max(0, (event.time - sliceStartFraction) * cycleDurationSeconds);
          const eventTime = time + offsetSeconds;
          const eventDuration = Math.max(0.05, event.duration * cycleDurationSeconds);
          const vel = Math.max(0.05, Math.min(1, event.gain ?? 0.8));

          if (event.pan !== undefined) {
            const targetPan = Math.max(-1, Math.min(1, event.pan));
            if (nodes.lastPan !== targetPan) {
              nodes.lastPan = targetPan;
              nodes.panner.pan.rampTo(targetPan, 0.02);
            }
          }
          if (event.lpf !== undefined) {
            const targetCutoff = Math.max(40, Math.min(20000, event.lpf));
            if (nodes.lastFilterType !== 'lowpass') {
              nodes.lastFilterType = 'lowpass';
              nodes.filter.type = 'lowpass';
            }
            if (nodes.lastFilterCutoff !== targetCutoff) {
              nodes.lastFilterCutoff = targetCutoff;
              nodes.filter.frequency.rampTo(targetCutoff, 0.02);
            }
            filterModifiedInCycle = true;
          } else if (event.hpf !== undefined) {
            const targetCutoff = Math.max(20, Math.min(18000, event.hpf));
            if (nodes.lastFilterType !== 'highpass') {
              nodes.lastFilterType = 'highpass';
              nodes.filter.type = 'highpass';
            }
            if (nodes.lastFilterCutoff !== targetCutoff) {
              nodes.lastFilterCutoff = targetCutoff;
              nodes.filter.frequency.rampTo(targetCutoff, 0.02);
            }
            filterModifiedInCycle = true;
          } else if (filterModifiedInCycle) {
            const defaultFilter = track?.fx?.filter;
            const targetType = defaultFilter?.enabled ? defaultFilter.type : 'lowpass';
            const targetCutoff = defaultFilter?.enabled ? defaultFilter.cutoff : 20000;
            if (nodes.lastFilterType !== targetType) {
              nodes.lastFilterType = targetType;
              nodes.filter.type = targetType;
            }
            if (nodes.lastFilterCutoff !== targetCutoff) {
              nodes.lastFilterCutoff = targetCutoff;
              nodes.filter.frequency.rampTo(targetCutoff, 0.02);
            }
            filterModifiedInCycle = false;
          }
          if (event.room !== undefined) {
            const targetRoom = Math.max(0, Math.min(1, event.room));
            if (nodes.lastRoomWet !== targetRoom) {
              nodes.lastRoomWet = targetRoom;
              nodes.reverb?.wet.rampTo(targetRoom, 0.03);
            }
          }
          if (event.delay !== undefined) {
            const targetDelay = Math.max(0, Math.min(1, event.delay));
            if (nodes.lastDelayWet !== targetDelay) {
              nodes.lastDelayWet = targetDelay;
              nodes.delay?.wet.rampTo(targetDelay, 0.03);
            }
          }

          if (event.type === 'sound') {
            playDrum(nodes, event.value, eventTime, vel);
          } else if (event.type === 'note') {
            const targetSynthSound = event.synthSound || 'triangle';
            if (nodes.lastSynthSound !== targetSynthSound && (nodes.polySynth as any)?.set) {
              nodes.lastSynthSound = targetSynthSound;
              try {
                (nodes.polySynth as any).set({ oscillator: { type: targetSynthSound } });
              } catch {}
            }
            nodes.polySynth?.triggerAttackRelease(event.value, eventDuration, eventTime, vel);
          }
        }
      }, sliceDurationSeconds);

      this.strudelScheduleIds.set(trackId, scheduleId);
      this.strudelScheduledKeys.set(trackId, scheduleKey);
    }
  }

  public schedulePiano(track: DAWTrack): void {
    if (!this.ctx.isToneReady) return;
    const transport = Tone.getTransport();
    for (const id of this.pianoScheduleIds.get(track.id) ?? []) transport.clear(id);
    this.pianoScheduleIds.delete(track.id);
    if (!track.pianoRollNotes?.length) return;
    const nodes = this.graph.getOrCreateTrackNodes(track);
    const ppq = transport.PPQ;
    const schedules = track.pianoRollNotes.map((note) =>
      transport.scheduleRepeat(
        (time) => {
          const durSec = ((note.duration * ppq) / BEAT_STEPS / ppq) * (60 / (Number(transport.bpm?.value) || 120));
          nodes.polySynth?.triggerAttackRelease(note.pitch, Math.max(0.05, durSec), time, note.velocity);
        },
        '2m',
        `${(note.startTime * ppq) / BEAT_STEPS}i`,
      ),
    );
    this.pianoScheduleIds.set(track.id, schedules);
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

  public clearTrackSchedules(trackId: string, transport?: ReturnType<typeof Tone.getTransport>): void {
    const activeTransport = transport ?? (this.ctx.isToneReady ? Tone.getTransport() : undefined);
    const seqId = this.sequencerScheduleIds.get(trackId);
    if (seqId !== undefined) {
      activeTransport?.clear(seqId);
      this.sequencerScheduleIds.delete(trackId);
    }
    const strudelId = this.strudelScheduleIds.get(trackId);
    if (strudelId !== undefined) {
      activeTransport?.clear(strudelId);
      this.strudelScheduleIds.delete(trackId);
    }
    this.strudelScheduledKeys.delete(trackId);
    for (const id of this.pianoScheduleIds.get(trackId) ?? []) activeTransport?.clear(id);
    this.pianoScheduleIds.delete(trackId);
  }
}
