import * as Tone from 'tone';
import { DEFAULT_FX, isIdentityWaveSculpt, type DAWTrack, type DSPFxConfig } from '../types';
import type { EngineContext, SessionState } from './context';
import { createLazyDrumSynths, createPolySynth, type DrumSynths } from './synths';

export interface FxChainContainer {
  eq: Tone.EQ3;
  filter: Tone.Filter;
  sectionGain?: Tone.Gain;
  distortion?: Tone.Distortion;
  chorus?: Tone.Chorus;
  delay?: Tone.FeedbackDelay;
  reverb?: Tone.Reverb;
  compressor?: Tone.Compressor;
  panner3d?: Tone.Panner3D;
  fxChainSignature?: string;
  spatialState?: DSPFxConfig['spatial'];
  panner: Tone.Panner;
}

export interface TrackAudioNodes extends FxChainContainer {
  input: Tone.Gain;
  source?: Tone.Gain;
  dryGate?: Tone.Gain;
  makeupGain?: Tone.Gain;
  lastSynthSound?: string;
  lastPan?: number;
  lastFilterType?: string;
  lastFilterCutoff?: number;
  lastRoomWet?: number;
  lastDelayWet?: number;
  pendingReverbInit?: boolean;
  volume: Tone.Volume;
  meter: Tone.Meter;
  players: Map<string, Tone.Player>;
  polySynth?: Tone.PolySynth;
  drumSynths?: DrumSynths;
}

export interface AuditionFilter {
  auditionTrackId: string | null;
  auditionLayerIds: string[] | null;
}

export interface MixerOverrides {
  trackId: string;
  volume?: number;
  pan?: number;
  muted?: boolean;
  solo?: boolean;
}

export interface AudibilityResult {
  audibleIds: Set<string>;
  mutedByTrack: Map<string, boolean>;
  masterMutedForOriginals: boolean;
}

export interface MixerSyncCallbacks {
  ensureTrackClipsReady: (track: DAWTrack, nodes: TrackAudioNodes | undefined) => void;
  syncOriginals: () => void;
}

export function hasClipEdits(track: DAWTrack | undefined, totalDuration: number): boolean {
  if (!track || !Array.isArray(track.clips)) return false;
  if (track.clips.length === 0) return Boolean(track.originalUrl);
  if (track.clips.length > 1) return true;
  const only = track.clips[0];
  if (!only) return false;
  if ((only.startTime || 0) > 0.02 || (only.offset || 0) > 0.02) return true;
  if (totalDuration > 0 && only.duration > 0 && only.duration < totalDuration - 0.1) return true;
  return false;
}

/**
 * Single source of truth for track audibility & mute/solo evaluation across
 * mixer updates, audible clip preloading, and master originals gating.
 */
export function resolveAudibleTracks(
  state: Pick<SessionState, 'tracks' | 'duration'>,
  audition: AuditionFilter,
  existingNodeIds: Iterable<string> = [],
  overrides?: MixerOverrides,
): AudibilityResult {
  const storeTracks = state.tracks;
  const overrideId = overrides?.trackId;
  const tracksToEval: Partial<DAWTrack>[] =
    storeTracks.length > 0
      ? storeTracks
      : Array.from(existingNodeIds).map((id) => ({
          id,
          volume: id === overrideId && overrides?.volume !== undefined ? overrides.volume : 1.0,
          pan: id === overrideId && overrides?.pan !== undefined ? overrides.pan : 0,
          muted: id === overrideId && overrides?.muted !== undefined ? overrides.muted : false,
          solo: id === overrideId && overrides?.solo !== undefined ? overrides.solo : false,
          mixer:
            id === overrideId
              ? {
                  volume: overrides?.volume ?? 1.0,
                  pan: overrides?.pan ?? 0,
                  muted: overrides?.muted ?? false,
                  solo: overrides?.solo ?? false,
                }
              : undefined,
        }));

  const hasSolo = tracksToEval.some((t) => {
    const isTrackSolo =
      t.id === overrideId && overrides?.solo !== undefined
        ? overrides.solo
        : (t.mixer?.solo ?? t.solo ?? false);
    return Boolean(isTrackSolo);
  });

  const masterTrackObj = tracksToEval.find((t) => t.id === 'master');
  const masterMuted =
    overrideId === 'master' && overrides?.muted !== undefined
      ? overrides.muted
      : Boolean(masterTrackObj?.mixer?.muted ?? masterTrackObj?.muted ?? false);
  const masterSolo =
    overrideId === 'master' && overrides?.solo !== undefined
      ? overrides.solo
      : Boolean(masterTrackObj?.mixer?.solo ?? masterTrackObj?.solo ?? false);

  const allTrackIds = new Set<string>([
    ...tracksToEval.map((t) => t.id!).filter(Boolean),
    ...Array.from(existingNodeIds),
  ]);

  const mutedByTrack = new Map<string, boolean>();
  const audibleIds = new Set<string>();

  for (const id of allTrackIds) {
    const trackObj = tracksToEval.find((t) => t.id === id) as DAWTrack | undefined;
    const isUnmounted = trackObj?.mounted === false;
    const isMuted =
      (id === overrideId && overrides?.muted !== undefined
        ? overrides.muted
        : Boolean(trackObj?.mixer?.muted ?? trackObj?.muted ?? false)) || isUnmounted;
    const isSoloed =
      id === overrideId && overrides?.solo !== undefined
        ? overrides.solo
        : Boolean(trackObj?.mixer?.solo ?? trackObj?.solo ?? false);

    const isSculpted =
      !isIdentityWaveSculpt(trackObj?.sculpt) ||
      Boolean(trackObj?.clips?.some((c) => !isIdentityWaveSculpt(c.sculpt)));
    const isClipEdited = hasClipEdits(trackObj, state.duration);
    const isUnmodifiedOrgStem =
      id !== 'master' &&
      trackObj?.type === 'stem' &&
      !trackObj?.activeTakeId &&
      !trackObj?.activeVersionId &&
      (!trackObj?.activeVersionTakeId || trackObj?.activeVersionTakeId === 'ORG') &&
      !isSculpted &&
      !isClipEdited;

    const shouldBeMuted = audition.auditionLayerIds
      ? isMuted || !audition.auditionLayerIds.includes(id)
      : audition.auditionTrackId
        ? id !== audition.auditionTrackId
        : (isMuted && !isSoloed) ||
          (hasSolo && !isSoloed) ||
          (!hasSolo && !masterMuted && isUnmodifiedOrgStem);

    mutedByTrack.set(id, shouldBeMuted);
    if (!shouldBeMuted) {
      audibleIds.add(id);
      if (trackObj && trackObj.id === trackObj.activeTakeId) {
        audibleIds.add('master');
      }
    }
  }

  const masterMutedForOriginals = audition.auditionLayerIds
    ? masterMuted || !audition.auditionLayerIds.includes('master')
    : audition.auditionTrackId
      ? audition.auditionTrackId !== 'master'
      : masterMuted || (hasSolo && !masterSolo);

  return { audibleIds, mutedByTrack, masterMutedForOriginals };
}

export class TrackGraph {
  public trackNodes = new Map<string, TrackAudioNodes>();
  public reverbTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private readonly ctx: EngineContext) {}

  public getTrackNodes(trackId: string): TrackAudioNodes | undefined {
    return this.trackNodes.get(trackId);
  }

  public hasTrackNodes(trackId: string): boolean {
    return this.trackNodes.has(trackId);
  }

  public getOrCreateTrackNodes(trackOrId: string | DAWTrack): TrackAudioNodes {
    const trackId = typeof trackOrId === 'string' ? trackOrId : trackOrId.id;
    let nodes = this.trackNodes.get(trackId);

    if (typeof window === 'undefined' || typeof globalThis.AudioContext === 'undefined') {
      throw new Error('Audio playback is unavailable in this browser');
    }

    const track =
      typeof trackOrId === 'string'
        ? this.ctx.session.getState().tracks.find((t) => t.id === trackId)
        : trackOrId;

    if (nodes) {
      const storeTrack = track || this.ctx.session.getState().tracks.find((t) => t.id === trackId);
      const currentType = storeTrack?.type;
      const hasPianoNotes = Boolean(storeTrack?.pianoRollNotes?.length);
      const hasDrumVoices = Boolean(storeTrack?.sequencerVoices?.length);
      if ((currentType === 'pianoroll' || currentType === 'strudel' || hasPianoNotes) && !nodes.polySynth) {
        nodes.polySynth = createPolySynth(nodes.input);
      }
      if ((currentType === 'sequencer' || currentType === 'strudel' || hasDrumVoices) && !nodes.drumSynths) {
        nodes.drumSynths = createLazyDrumSynths(nodes.input);
      }
      return nodes;
    }

    const trackType = track?.type || 'stem';
    const hasPianoNotes = Boolean(track?.pianoRollNotes?.length);
    const hasDrumVoices = Boolean(track?.sequencerVoices?.length);
    const volumeVal = track?.volume ?? 1.0;
    const panVal = track?.pan ?? 0;
    const mutedVal = track?.muted ?? false;
    const fxConfig = track?.fx || DEFAULT_FX;

    const input = new Tone.Gain(1.0);
    const dryGate = trackId === 'master' ? new Tone.Gain(1.0) : undefined;
    const source = trackId === 'master' ? new Tone.Gain(1.0) : undefined;
    if (source && dryGate) {
      source.connect(dryGate);
      dryGate.connect(input);
    }
    const makeupGain = new Tone.Gain(1.0);
    const eq = new Tone.EQ3({
      low: fxConfig.eq.enabled ? fxConfig.eq.low : 0,
      mid: fxConfig.eq.enabled ? fxConfig.eq.mid : 0,
      high: fxConfig.eq.enabled ? fxConfig.eq.high : 0,
    });
    const filter = new Tone.Filter({
      frequency: fxConfig.filter.enabled ? fxConfig.filter.cutoff : 20000,
      type: fxConfig.filter.type,
      Q: fxConfig.filter.resonance,
    });
    const panner = new Tone.Panner(panVal);
    const volume = new Tone.Volume(Tone.gainToDb(Math.max(0.0001, volumeVal)));
    volume.mute = mutedVal;

    const sectionGain = new Tone.Gain(1.0);
    const meter = new Tone.Meter({ smoothing: 0.8 });
    volume.connect(meter);

    const busDest = this.ctx.ensureMasterBus();
    input.chain(makeupGain, eq, filter, sectionGain);
    panner.chain(volume, busDest);

    const players = new Map<string, Tone.Player>();
    let polySynth: Tone.PolySynth | undefined;
    let drumSynths: DrumSynths | undefined;

    if (trackType === 'pianoroll' || trackType === 'strudel' || hasPianoNotes) {
      polySynth = createPolySynth(input);
    }

    if (trackType === 'sequencer' || trackType === 'strudel' || hasDrumVoices) {
      drumSynths = createLazyDrumSynths(input);
    }

    const spatialState = fxConfig.spatial
      ? { ...fxConfig.spatial }
      : { ...DEFAULT_FX.spatial };

    nodes = {
      input,
      source,
      dryGate,
      makeupGain,
      eq,
      filter,
      sectionGain,
      spatialState,
      panner,
      volume,
      meter,
      players,
      polySynth,
      drumSynths,
    };

    this.syncTrackFxChain(nodes, fxConfig);

    if (spatialState.enabled) {
      this.applySpatialParams(nodes, spatialState);
    }

    this.trackNodes.set(trackId, nodes);
    return nodes;
  }

  public syncTrackFxChain(
    nodes: FxChainContainer,
    fxConfig: DSPFxConfig,
    forceEffects?: { reverb?: boolean; delay?: boolean },
  ): void {
    if (fxConfig.distortion.enabled && !nodes.distortion) {
      nodes.distortion = new Tone.Distortion({
        distortion: fxConfig.distortion.drive,
        wet: fxConfig.distortion.wet,
      });
    }
    if (fxConfig.chorus.enabled && !nodes.chorus) {
      nodes.chorus = new Tone.Chorus({
        frequency: fxConfig.chorus.rate,
        depth: fxConfig.chorus.depth,
        wet: fxConfig.chorus.wet,
      });
      try {
        nodes.chorus.start();
      } catch {}
    }
    if ((fxConfig.delay.enabled || forceEffects?.delay) && !nodes.delay) {
      nodes.delay = new Tone.FeedbackDelay({
        delayTime: fxConfig.delay.delayTime,
        feedback: fxConfig.delay.feedback,
        wet: fxConfig.delay.enabled ? fxConfig.delay.wet : 0,
      });
    }
    if ((fxConfig.reverb.enabled || forceEffects?.reverb) && !nodes.reverb) {
      nodes.reverb = new Tone.Reverb({
        decay: Math.max(0.01, fxConfig.reverb.decay),
        wet: fxConfig.reverb.enabled ? fxConfig.reverb.wet : 0,
      });
    }
    if (fxConfig.compressor.enabled && !nodes.compressor) {
      nodes.compressor = new Tone.Compressor({
        threshold: fxConfig.compressor.threshold,
        ratio: fxConfig.compressor.ratio,
        attack: fxConfig.compressor.attack,
        release: fxConfig.compressor.release,
      });
    }
    if (fxConfig.spatial?.enabled && !nodes.panner3d) {
      try {
        const rawCtx = Tone.getContext().rawContext as AudioContext | undefined;
        const probe = rawCtx?.createPanner?.();
        if (probe && 'positionX' in probe) {
          nodes.panner3d = new Tone.Panner3D({
            panningModel: 'HRTF',
            distanceModel: 'inverse',
            refDistance: 1,
            rolloffFactor: 1,
          });
        }
      } catch {}
    }

    const sig = [
      Boolean(nodes.distortion),
      Boolean(nodes.chorus),
      Boolean(nodes.delay),
      Boolean(nodes.reverb),
      Boolean(nodes.compressor),
      Boolean(nodes.panner3d),
    ].join(':');

    if (nodes.fxChainSignature !== sig && nodes.sectionGain) {
      nodes.fxChainSignature = sig;
      for (const node of [
        nodes.sectionGain,
        nodes.distortion,
        nodes.chorus,
        nodes.delay,
        nodes.reverb,
        nodes.compressor,
        nodes.panner3d,
      ]) {
        try {
          node?.disconnect();
        } catch {}
      }
      const activeFxNodes = [
        nodes.distortion,
        nodes.chorus,
        nodes.delay,
        nodes.reverb,
        nodes.compressor,
        nodes.panner3d,
      ].filter(Boolean) as any[];
      nodes.sectionGain.chain(...activeFxNodes, nodes.panner);
    }
  }

  public applySpatialParams(nodes: FxChainContainer, spatial: DSPFxConfig['spatial']): void {
    nodes.spatialState = { ...spatial };
    if (!spatial.enabled) {
      if (nodes.panner3d) {
        nodes.panner3d.positionX.rampTo(0, 0.05);
        nodes.panner3d.positionY.rampTo(0, 0.05);
        nodes.panner3d.positionZ.rampTo(0, 0.05);
      }
      return;
    }
    const azRad = (spatial.azimuth * Math.PI) / 180;
    const elRad = (spatial.elevation * Math.PI) / 180;
    const dist = Math.max(0.1, Math.min(10, spatial.distance));
    const x = dist * Math.cos(elRad) * Math.sin(azRad);
    const y = dist * Math.sin(elRad);
    const z = -dist * Math.cos(elRad) * Math.cos(azRad);
    if (nodes.panner3d) {
      nodes.panner3d.positionX.rampTo(x, 0.05);
      nodes.panner3d.positionY.rampTo(y, 0.05);
      nodes.panner3d.positionZ.rampTo(z, 0.05);
    } else {
      nodes.panner.pan.rampTo(Math.max(-1, Math.min(1, Math.sin(azRad))), 0.05);
    }
  }

  public applyFxParamsToNodes(nodes: FxChainContainer, fx: DSPFxConfig, timerKey: string): void {
    this.syncTrackFxChain(nodes, fx);

    nodes.eq.low.rampTo(fx.eq.enabled ? fx.eq.low : 0, 0.05);
    nodes.eq.mid.rampTo(fx.eq.enabled ? fx.eq.mid : 0, 0.05);
    nodes.eq.high.rampTo(fx.eq.enabled ? fx.eq.high : 0, 0.05);

    nodes.filter.frequency.rampTo(fx.filter.enabled ? fx.filter.cutoff : 20000, 0.05);
    nodes.filter.Q.rampTo(fx.filter.resonance, 0.05);
    nodes.filter.type = fx.filter.type;

    if (nodes.distortion) {
      nodes.distortion.distortion = fx.distortion.drive;
      nodes.distortion.wet.rampTo(fx.distortion.enabled ? fx.distortion.wet : 0, 0.05);
    }

    if (nodes.chorus) {
      if (fx.chorus.enabled) {
        try { nodes.chorus.start(); } catch {}
      }
      nodes.chorus.frequency.rampTo(fx.chorus.rate, 0.05);
      nodes.chorus.depth = fx.chorus.depth;
      nodes.chorus.wet.rampTo(fx.chorus.enabled ? fx.chorus.wet : 0, 0.05);
    }

    if (nodes.delay) {
      nodes.delay.delayTime.rampTo(fx.delay.delayTime, 0.05);
      nodes.delay.feedback.rampTo(fx.delay.feedback, 0.05);
      nodes.delay.wet.rampTo(fx.delay.enabled ? fx.delay.wet : 0, 0.05);
    }

    if (nodes.reverb) {
      if (fx.reverb.enabled) {
        const targetDecay = Math.max(0.01, fx.reverb.decay);
        if (Math.abs(Number(nodes.reverb.decay) - targetDecay) > 0.01) {
          if (this.ctx.offline) {
            nodes.reverb.decay = targetDecay;
          } else {
            const existingTimer = this.reverbTimers.get(timerKey);
            if (existingTimer) clearTimeout(existingTimer);
            this.reverbTimers.set(
              timerKey,
              setTimeout(() => {
                this.reverbTimers.delete(timerKey);
                if (nodes.reverb && Math.abs(Number(nodes.reverb.decay) - targetDecay) > 0.01) {
                  nodes.reverb.decay = targetDecay;
                }
              }, 120),
            );
          }
        }
      }
      nodes.reverb.wet.rampTo(fx.reverb.enabled ? fx.reverb.wet : 0, 0.05);
    }

    if (nodes.compressor) {
      nodes.compressor.threshold.rampTo(fx.compressor.threshold, 0.05);
      nodes.compressor.ratio.rampTo(fx.compressor.enabled ? fx.compressor.ratio : 1, 0.05);
      nodes.compressor.attack.rampTo(fx.compressor.attack, 0.05);
      nodes.compressor.release.rampTo(fx.compressor.release, 0.05);
    }

    if (fx.spatial) {
      this.applySpatialParams(nodes, fx.spatial);
    }
  }

  public updateTrackFx(trackId: string, fxOrKey: any, partial?: any): void {
    if (!this.ctx.isToneReady) return;
    const nodes = this.getOrCreateTrackNodes(trackId);
    const storeTrack = this.ctx.session.getState().tracks.find((t) => t.id === trackId);
    const currentFx = storeTrack?.fx || DEFAULT_FX;

    let fx: DSPFxConfig;
    if (typeof fxOrKey === 'string') {
      const fxKey = fxOrKey as keyof DSPFxConfig;
      fx = {
        ...currentFx,
        [fxKey]: {
          ...currentFx[fxKey],
          ...(partial || {}),
        },
      };
    } else {
      fx = fxOrKey || currentFx;
    }

    this.applyFxParamsToNodes(nodes, fx, trackId);
  }

  public updateTrackMixer(
    trackId: string,
    audition: AuditionFilter,
    callbacks: MixerSyncCallbacks,
    volumeOrMixer?: number | { volume?: number; pan?: number; muted?: boolean; solo?: boolean },
    panArg?: number,
    mutedArg?: boolean,
    soloArg?: boolean,
  ): void {
    if (!this.ctx.isToneReady) return;
    this.getOrCreateTrackNodes(trackId);

    let volumeVal: number | undefined;
    let panVal: number | undefined;
    let mutedVal: boolean | undefined;
    let soloVal: boolean | undefined;

    if (typeof volumeOrMixer === 'object' && volumeOrMixer !== null) {
      volumeVal = volumeOrMixer.volume;
      panVal = volumeOrMixer.pan;
      mutedVal = volumeOrMixer.muted;
      soloVal = volumeOrMixer.solo;
    } else if (typeof volumeOrMixer === 'number') {
      volumeVal = volumeOrMixer;
      panVal = panArg;
      mutedVal = mutedArg;
      soloVal = soloArg;
    }

    const state = this.ctx.session.getState();
    const { mutedByTrack } = resolveAudibleTracks(state, audition, this.trackNodes.keys(), {
      trackId,
      volume: volumeVal,
      pan: panVal,
      muted: mutedVal,
      solo: soloVal,
    });

    for (const [id, shouldBeMuted] of mutedByTrack.entries()) {
      const trackObj = state.tracks.find((t) => t.id === id);
      let nodes = this.trackNodes.get(id);
      if (trackObj && !shouldBeMuted) {
        callbacks.ensureTrackClipsReady(trackObj, nodes);
        nodes = this.trackNodes.get(id);
      }
      if (!nodes) continue;

      const vol =
        id === trackId && volumeVal !== undefined
          ? volumeVal
          : (trackObj?.mixer?.volume ?? trackObj?.volume ?? 1.0);

      const pan =
        id === trackId && panVal !== undefined
          ? panVal
          : (trackObj?.mixer?.pan ?? trackObj?.pan ?? 0);

      // CRITICAL Tone.js invariant: rampTo BEFORE setting mute (Tone.Volume.volume.rampTo clears mute!)
      const targetDb = Tone.gainToDb(Math.max(0.0001, vol));
      nodes.volume.volume.rampTo(targetDb, 0.05);
      nodes.panner.pan.rampTo(pan, 0.05);

      if (id === 'master' && nodes.source) {
        nodes.volume.mute = false;
        continue;
      }

      nodes.volume.mute = shouldBeMuted;
    }
    callbacks.syncOriginals();
  }

  public clearReverbTimer(key: string): void {
    const revTimer = this.reverbTimers.get(key);
    if (revTimer) {
      clearTimeout(revTimer);
      this.reverbTimers.delete(key);
    }
  }

  public clearAllReverbTimers(): void {
    for (const timer of this.reverbTimers.values()) clearTimeout(timer);
    this.reverbTimers.clear();
  }

  public disposeTrackNodes(trackId: string, onDisposeMaster?: () => void): void {
    this.clearReverbTimer(trackId);
    const nodes = this.trackNodes.get(trackId);
    if (!nodes) return;

    nodes.polySynth?.dispose();
    if (nodes.drumSynths) {
      if (nodes.drumSynths.disposeAll) {
        nodes.drumSynths.disposeAll();
      } else {
        nodes.drumSynths.kick.dispose();
        nodes.drumSynths.snare.dispose();
        nodes.drumSynths.hihat.dispose();
        nodes.drumSynths.clap.dispose();
        nodes.drumSynths.tom.dispose();
        nodes.drumSynths.perc.dispose();
        nodes.drumSynths.crash.dispose();
      }
    }
    if (trackId === 'master') {
      onDisposeMaster?.();
    }
    nodes.source?.dispose();
    nodes.dryGate?.dispose();
    nodes.makeupGain?.dispose();
    nodes.input.dispose();
    nodes.sectionGain?.dispose();
    nodes.eq.dispose();
    nodes.filter.dispose();
    nodes.distortion?.dispose();
    nodes.chorus?.dispose();
    nodes.delay?.dispose();
    nodes.reverb?.dispose();
    nodes.compressor?.dispose();
    nodes.panner3d?.dispose();
    nodes.panner.dispose();
    nodes.volume.dispose();
    nodes.meter.dispose();

    this.trackNodes.delete(trackId);
  }
}
