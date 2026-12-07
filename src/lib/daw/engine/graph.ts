import {
  DEFAULT_BUS,
  DEFAULT_FX,
  DEFAULT_SPATIAL,
  isIdentityWaveSculpt,
  type Bus,
  type DAWTrack,
  type Device,
  type DSPFxConfig,
  type Spatial,
} from '../types';
import type { EngineContext, SessionState } from './context';

export interface ClipHandle {
  clipId: string;
  url: string;
  loaded: boolean;
  startTime: number;
  offset: number;
  duration?: number;
  disposed: boolean;
}

export interface TrackAudioNodes {
  id: string;
  numericId: number;
  volumeLinear: number;
  volumeDb: number;
  pan: number;
  muted: boolean;
  solo: boolean;
  sourceGain: number;
  dryGateGain: number;
  makeupGain: number;
  fx: DSPFxConfig;
  devices: Device[];
  bus: Bus;
  spatial: Spatial;
  players: Map<string, ClipHandle>;
  disposed: boolean;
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

export function gainToDb(gain: number): number {
  return 20 * Math.log10(Math.max(0.0001, gain));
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
 * mixer updates, lazy stem clip loading, and master originals gating.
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
    const hasActiveDevices = Boolean(trackObj?.devices?.some((d) => d.enabled));
    const isUnmodifiedOrgStem =
      id !== 'master' &&
      trackObj?.type === 'stem' &&
      !trackObj?.activeTakeId &&
      !trackObj?.activeVersionId &&
      (!trackObj?.activeVersionTakeId || trackObj?.activeVersionTakeId === 'ORG') &&
      !isSculpted &&
      !isClipEdited &&
      !hasActiveDevices;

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

function fxConfigToDevices(trackId: string, fx: DSPFxConfig, explicitDevices?: Device[]): Device[] {
  const mapped: Device[] = [];
  if (fx.eq.enabled && (Math.abs(fx.eq.low) > 0.01 || Math.abs(fx.eq.mid) > 0.01 || Math.abs(fx.eq.high) > 0.01)) {
    mapped.push({
      id: `__fx_eq_${trackId}`,
      kind: 'eq',
      name: 'Channel EQ',
      enabled: true,
      params: { low: fx.eq.low, mid: fx.eq.mid, high: fx.eq.high },
    });
  }
  if (fx.filter.enabled) {
    mapped.push({
      id: `__fx_filter_${trackId}`,
      kind: 'filter',
      name: 'Filter',
      enabled: true,
      params: { cutoff: fx.filter.cutoff, resonance: fx.filter.resonance, mode: fx.filter.type },
    });
  }
  if (fx.distortion.enabled) {
    mapped.push({
      id: `__fx_sat_${trackId}`,
      kind: 'saturator',
      name: 'Saturator',
      enabled: true,
      params: { drive: fx.distortion.drive, wet: fx.distortion.wet },
    });
  }
  if (fx.chorus.enabled) {
    mapped.push({
      id: `__fx_mod_${trackId}`,
      kind: 'modulator',
      name: 'Chorus',
      enabled: true,
      params: { rateHz: fx.chorus.rate, depth: fx.chorus.depth, wet: fx.chorus.wet },
    });
  }
  if (fx.delay.enabled) {
    mapped.push({
      id: `__fx_dly_${trackId}`,
      kind: 'delay',
      name: 'Delay',
      enabled: true,
      params: { timeMs: fx.delay.delayTime * 1000, feedback: fx.delay.feedback, wet: fx.delay.wet },
    });
  }
  if (fx.reverb.enabled) {
    mapped.push({
      id: `__fx_rev_${trackId}`,
      kind: 'reverb',
      name: 'Reverb',
      enabled: true,
      params: { decay: fx.reverb.decay, wet: fx.reverb.wet },
    });
  }
  if (fx.compressor.enabled) {
    mapped.push({
      id: `__fx_comp_${trackId}`,
      kind: 'comp',
      name: 'Compressor',
      enabled: true,
      params: {
        threshold: fx.compressor.threshold,
        ratio: fx.compressor.ratio,
        attackMs: fx.compressor.attack * 1000,
        releaseMs: fx.compressor.release * 1000,
      },
    });
  }
  if (fx.spatial?.enabled) {
    mapped.push({
      id: `__fx_spatial_${trackId}`,
      kind: 'spatial',
      name: '3D Spatial',
      enabled: true,
      params: {
        azimuth: fx.spatial.azimuth,
        elevation: fx.spatial.elevation,
        distance: fx.spatial.distance,
      },
    });
  }
  if (Array.isArray(explicitDevices) && explicitDevices.length > 0) {
    mapped.push(...explicitDevices);
  }
  return mapped;
}

export class TrackGraph {
  public trackNodes = new Map<string, TrackAudioNodes>();

  constructor(private readonly ctx: EngineContext) {}

  public getTrackNodes(trackId: string): TrackAudioNodes | undefined {
    return this.trackNodes.get(trackId);
  }

  public hasTrackNodes(trackId: string): boolean {
    return this.trackNodes.has(trackId);
  }

  public getOrCreateTrackNodes(trackOrId: string | DAWTrack): TrackAudioNodes {
    const trackId = typeof trackOrId === 'string' ? trackOrId : trackOrId.id;
    const existing = this.trackNodes.get(trackId);
    if (existing && !existing.disposed) return existing;

    const track =
      typeof trackOrId === 'string'
        ? this.ctx.session.getState().tracks.find((t) => t.id === trackId)
        : trackOrId;

    const numericId = this.ctx.host.getNumericTrackId(trackId);
    const volumeLinear = track?.mixer?.volume ?? track?.volume ?? 1.0;
    const pan = track?.mixer?.pan ?? track?.pan ?? 0;
    const muted = Boolean(track?.mixer?.muted ?? track?.muted ?? false);
    const solo = Boolean(track?.mixer?.solo ?? track?.solo ?? false);
    const fx = track?.fx ? structuredClone(track.fx) : structuredClone(DEFAULT_FX);
    const devices = Array.isArray(track?.devices) ? structuredClone(track.devices) : [];
    const bus: Bus = track?.bus ? { ...DEFAULT_BUS, ...track.bus } : { ...DEFAULT_BUS };
    const spatial: Spatial = track?.spatial
      ? { ...DEFAULT_SPATIAL, ...track.spatial }
      : { ...DEFAULT_SPATIAL, ...fx.spatial };

    const nodes: TrackAudioNodes = {
      id: trackId,
      numericId,
      volumeLinear,
      volumeDb: gainToDb(volumeLinear),
      pan,
      muted,
      solo,
      sourceGain: 1,
      dryGateGain: 1,
      makeupGain: 1,
      fx,
      devices,
      bus,
      spatial,
      players: new Map(),
      disposed: false,
    };

    this.trackNodes.set(trackId, nodes);
    this.pushTrackConfigToHost(nodes);
    return nodes;
  }

  private pushTrackConfigToHost(nodes: TrackAudioNodes): void {
    const isMaster = nodes.id === 'master';
    this.ctx.host.setTrackMixer(nodes.id, {
      // Master bus (trackId 0) is the summing output stage: NEVER gate master bus fader by sourceGain
      // (master clip gating is applied via master clip placements in syncOriginals() so soloed/auditioned child tracks stay audible!)
      volume: nodes.volumeLinear * nodes.makeupGain,
      pan: nodes.pan,
      mute: isMaster ? false : nodes.muted,
      solo: isMaster ? false : (!nodes.muted && nodes.solo),
      trimDb: nodes.bus.trimDb,
      hpfHz: nodes.bus.hpfHz,
      width: nodes.bus.width,
      polarity: nodes.bus.polarity,
      mono: nodes.bus.mono,
      sendA: nodes.bus.sendA,
      sendB: nodes.bus.sendB,
      outBus: nodes.bus.outBus,
      sidechainSource: nodes.bus.sidechainSource,
      dim: nodes.bus.dim,
    });
    const combinedDevices = fxConfigToDevices(nodes.id, nodes.fx, nodes.devices);
    this.ctx.host.syncTrackDevices(nodes.id, combinedDevices);
    if (nodes.spatial.enabled) {
      this.ctx.host.setTrackSpatial(nodes.id, nodes.spatial);
    }
  }

  public updateTrackDevices(trackId: string, devices: Device[]): void {
    const nodes = this.getOrCreateTrackNodes(trackId);
    nodes.devices = structuredClone(devices);
    const combined = fxConfigToDevices(nodes.id, nodes.fx, nodes.devices);
    this.ctx.host.syncTrackDevices(nodes.id, combined);
  }

  public updateTrackBus(trackId: string, partial: Partial<Bus>): void {
    const nodes = this.getOrCreateTrackNodes(trackId);
    nodes.bus = { ...nodes.bus, ...partial };
    this.ctx.host.setTrackBus(trackId, nodes.bus);
  }

  public updateTrackSpatial(trackId: string, partial: Partial<Spatial>): void {
    const nodes = this.getOrCreateTrackNodes(trackId);
    nodes.spatial = { ...nodes.spatial, ...partial };
    this.ctx.host.setTrackSpatial(trackId, nodes.spatial);
  }

  public updateTrackFx(trackId: string, fxOrKey: any, partial?: any): void {
    const nodes = this.getOrCreateTrackNodes(trackId);
    const storeTrack = this.ctx.session.getState().tracks.find((t) => t.id === trackId);
    const baseFx = storeTrack?.fx || nodes.fx || DEFAULT_FX;

    if (typeof fxOrKey === 'string') {
      const fxKey = fxOrKey as keyof DSPFxConfig;
      nodes.fx = {
        ...baseFx,
        [fxKey]: {
          ...baseFx[fxKey],
          ...(partial || {}),
        },
      };
    } else {
      nodes.fx = structuredClone(fxOrKey || baseFx);
    }

    const combined = fxConfigToDevices(nodes.id, nodes.fx, storeTrack?.devices ?? nodes.devices);
    this.ctx.host.syncTrackDevices(nodes.id, combined);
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

    const isAuditioning = Boolean(audition.auditionTrackId || audition.auditionLayerIds);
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
          : (trackObj?.mixer?.volume ?? trackObj?.volume ?? nodes.volumeLinear);
      const pan =
        id === trackId && panVal !== undefined
          ? panVal
          : (trackObj?.mixer?.pan ?? trackObj?.pan ?? nodes.pan);
      const solo =
        id === trackId && soloVal !== undefined
          ? soloVal
          : Boolean(trackObj?.mixer?.solo ?? trackObj?.solo ?? false);

      nodes.volumeLinear = vol;
      nodes.volumeDb = gainToDb(vol);
      nodes.pan = pan;
      nodes.solo = solo;
      nodes.muted = id === 'master' ? false : shouldBeMuted;

      this.ctx.host.setTrackMixer(id, {
        volume: vol * nodes.makeupGain,
        pan,
        mute: nodes.muted,
        solo: id === 'master' || isAuditioning ? false : (!nodes.muted && solo),
      });
    }

    callbacks.syncOriginals();
  }

  public disposeTrackNodes(trackId: string, onDisposeMaster?: () => void): void {
    const nodes = this.trackNodes.get(trackId);
    if (!nodes) return;
    if (trackId === 'master') {
      onDisposeMaster?.();
    }
    for (const handle of nodes.players.values()) {
      handle.disposed = true;
    }
    nodes.players.clear();
    nodes.disposed = true;
    this.trackNodes.delete(trackId);
    this.ctx.host.removeTrack(trackId);
  }
}
