import {
  DEFAULT_BUS,
  DEFAULT_FX,
  DEFAULT_SPATIAL,
  isIdentityWaveSculpt,
  type AuxReturns,
  type Bus,
  type DAWTrack,
  type Device,
  type DSPFxConfig,
  type FadeCurve,
  type Spatial,
  type WarpMarker,
  type WarpMode,
} from '../types';
import type { ClipPlacement, TrackMixerPayload } from '../host';
import type { EngineContext, SessionState } from './context';

export interface ClipHandle {
  clipId: string;
  url: string;
  loaded: boolean;
  startTime: number;
  offset: number;
  duration?: number;
  fadeIn?: number;
  fadeOut?: number;
  fadeCurve?: FadeCurve;
  gainDb?: number;
  pan?: number;
  warpMode?: WarpMode;
  warpMarkers?: WarpMarker[];
  muted?: boolean;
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
  lastSentMixer?: { volume: number; pan: number; mute: boolean; solo: boolean };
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

export const DIM_SOLO_GAIN = Math.pow(10, -12 / 20);

export interface GroupSoloState {
  hasSolo: boolean;
  directSoloIds: Set<string>;
  effectiveSoloIds: Set<string>;
  ancestorBusOfSoloIds: Set<string>;
  soloedExtraAuxIds: Set<string>;
  auxFeedIds: Set<string>;
}

/**
 * Resolves solo propagation across Group Buses in BOTH directions (cycle-safe), plus
 * backward transitive feed detection for soloed dynamic Aux Buses (`auxBuses[2..15]`):
 * - Upward: soloing a child track keeps its destination group bus(es) open without soloing sibling children.
 * - Downward: soloing a group bus keeps all child tracks routed into it audible.
 * - Aux 3–16 Return Solo: soloing an assigned extra aux bus tracks all non-muted feeding source tracks/groups
 *   so `engine.wasm` executes zero-bleed `aux_feed_buf` routing without muting/skipping dry feeders.
 */
export function resolveGroupSoloState(
  tracks: readonly Partial<DAWTrack>[],
  overrides?: MixerOverrides,
  auxBuses?: Readonly<Record<number, string>>,
): GroupSoloState {
  const overrideId = overrides?.trackId;
  const trackIdSet = new Set<string>();
  const directSoloIds = new Set<string>();
  const outBusByTrack = new Map<string, string>();
  const childrenByBus = new Map<string, string[]>();

  for (const t of tracks) {
    if (!t.id) continue;
    trackIdSet.add(t.id);
    const isTrackSolo =
      t.id === overrideId && overrides?.solo !== undefined
        ? overrides.solo
        : Boolean(t.mixer?.solo ?? t.solo ?? false);
    if (isTrackSolo) {
      directSoloIds.add(t.id);
    }
  }

  for (const t of tracks) {
    if (!t.id) continue;
    const outBus = t.bus?.outBus;
    if (outBus && outBus !== 'master' && outBus !== t.id && trackIdSet.has(outBus)) {
      outBusByTrack.set(t.id, outBus);
      let list = childrenByBus.get(outBus);
      if (!list) {
        list = [];
        childrenByBus.set(outBus, list);
      }
      list.push(t.id);
    }
  }

  const effectiveSoloIds = new Set<string>(directSoloIds);
  const ancestorBusOfSoloIds = new Set<string>();

  // Upward: child solo -> keep destination group bus(es) open
  for (const id of directSoloIds) {
    let cur = outBusByTrack.get(id);
    const seen = new Set<string>([id]);
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      effectiveSoloIds.add(cur);
      ancestorBusOfSoloIds.add(cur);
      cur = outBusByTrack.get(cur);
    }
  }

  // Downward: group bus solo -> keep all routed child tracks (and nested sub-buses) audible
  const queue = Array.from(directSoloIds);
  while (queue.length > 0) {
    const cur = queue.shift()!;
    const children = childrenByBus.get(cur);
    if (!children) continue;
    for (const childId of children) {
      if (!effectiveSoloIds.has(childId)) {
        effectiveSoloIds.add(childId);
        queue.push(childId);
      }
    }
  }

  // Backward transitive Aux 3–16 feed discovery matching `engine.rs` (`aux_feed_buf`)
  const extraAuxIds = new Set<string>();
  const auxIdByIndex = new Map<number, string>();
  if (auxBuses) {
    for (const [idxStr, auxTrackId] of Object.entries(auxBuses)) {
      const auxIdx = Number(idxStr);
      if (!Number.isFinite(auxIdx) || auxIdx < 2 || auxIdx >= 16 || !auxTrackId) continue;
      if (trackIdSet.has(auxTrackId)) {
        extraAuxIds.add(auxTrackId);
        auxIdByIndex.set(Math.round(auxIdx), auxTrackId);
      }
    }
  }

  const soloedExtraAuxIds = new Set<string>();
  for (const id of effectiveSoloIds) {
    if (extraAuxIds.has(id)) {
      soloedExtraAuxIds.add(id);
    }
  }

  const auxFeedIds = new Set<string>();
  if (soloedExtraAuxIds.size > 0) {
    const auxTargetIds = new Set<string>(soloedExtraAuxIds);
    for (let iter = 0; iter < tracks.length; iter++) {
      let changed = false;
      for (const t of tracks) {
        const tid = t.id;
        if (!tid || tid === 'master' || auxFeedIds.has(tid) || t.mounted === false) continue;
        const isMuted =
          tid === overrideId && overrides?.muted !== undefined
            ? overrides.muted
            : Boolean(t.mixer?.muted ?? t.muted ?? false);
        const isExplicitlyMuted = isMuted && !directSoloIds.has(tid) && !ancestorBusOfSoloIds.has(tid);
        if (isExplicitlyMuted) continue;

        let feedsTarget = false;
        const sends = t.bus?.sends;
        if (Array.isArray(sends)) {
          for (const s of sends) {
            if (s.muted || (s.gain ?? 0) <= 1e-4) continue;
            const targetId = auxIdByIndex.get(Math.round(s.auxIdx));
            if (targetId && targetId !== tid && auxTargetIds.has(targetId)) {
              feedsTarget = true;
              break;
            }
          }
        }
        if (!feedsTarget) {
          const dst = outBusByTrack.get(tid);
          if (dst && auxFeedIds.has(dst)) {
            feedsTarget = true;
          }
        }
        if (feedsTarget) {
          auxFeedIds.add(tid);
          if (extraAuxIds.has(tid)) {
            auxTargetIds.add(tid);
          }
          changed = true;
        }
      }
      if (!changed) break;
    }
  }

  return {
    hasSolo: directSoloIds.size > 0,
    directSoloIds,
    effectiveSoloIds,
    ancestorBusOfSoloIds,
    soloedExtraAuxIds,
    auxFeedIds,
  };
}

/**
 * Returns true iff `trackId` routes (directly or transitively) into a non-soloed Group Bus
 * that will carry the single `-12 dB` Dim-Solo attenuation stage into Master/a soloed bus,
 * preventing `-24 dB` double-attenuation across child -> Group Bus -> Master chains.
 */
export function hasDimmedAncestorBus(
  trackId: string,
  tracksById: ReadonlyMap<string, Partial<DAWTrack>>,
  effectiveSoloIds: ReadonlySet<string>,
): boolean {
  const seen = new Set<string>([trackId]);
  let curOut = tracksById.get(trackId)?.bus?.outBus;
  while (curOut && curOut !== 'master' && !seen.has(curOut)) {
    seen.add(curOut);
    const parent = tracksById.get(curOut);
    if (!parent) break;
    if (!effectiveSoloIds.has(curOut)) {
      return true;
    }
    curOut = parent.bus?.outBus;
  }
  return false;
}

export interface AudibilityResult {
  audibleIds: Set<string>;
  mutedByTrack: Map<string, boolean>;
  gainScaleByTrack: Map<string, number>;
  wasmSoloByTrack: Map<string, boolean>;
  auxFeedIds: Set<string>;
  masterMutedForOriginals: boolean;
  masterClipGainScale: number;
  masterBusMuted: boolean;
}

export interface MixerSyncCallbacks {
  ensureTrackClipsReady: (track: DAWTrack, nodes: TrackAudioNodes | undefined) => void;
  syncOriginals: () => void;
  computeMasterPlacements?: () => { changed: boolean; placements: ClipPlacement[] } | null;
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
 * Single source of truth for track audibility & mute/solo/dimSolo/group-bus evaluation across
 * mixer updates, lazy stem clip loading, offline bounce, and master originals gating.
 */
export function resolveAudibleTracks(
  state: Pick<SessionState, 'tracks' | 'duration'> & {
    dimSolo?: boolean;
    auxBuses?: Record<number, string>;
  },
  audition: AuditionFilter,
  existingNodeIds: Iterable<string> = [],
  overrides?: MixerOverrides,
): AudibilityResult {
  const storeTracks = state.tracks;
  const overrideId = overrides?.trackId;
  const dimSolo = Boolean(state.dimSolo);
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

  const {
    hasSolo,
    directSoloIds,
    effectiveSoloIds,
    ancestorBusOfSoloIds,
    soloedExtraAuxIds,
    auxFeedIds,
  } = resolveGroupSoloState(tracksToEval, overrides, state.auxBuses);

  const masterTrackObj = tracksToEval.find((t) => t.id === 'master');
  const masterMuted =
    overrideId === 'master' && overrides?.muted !== undefined
      ? overrides.muted
      : Boolean(masterTrackObj?.muted || masterTrackObj?.mixer?.muted);
  const masterSolo = effectiveSoloIds.has('master');
  const isAuditioning = Boolean(audition.auditionTrackId || audition.auditionLayerIds);
  const hasExtraAuxSolo = !isAuditioning && soloedExtraAuxIds.size > 0;

  const allTrackIds = new Set<string>([
    ...tracksToEval.map((t) => t.id!).filter(Boolean),
    ...Array.from(existingNodeIds),
  ]);

  const mutedByTrack = new Map<string, boolean>();
  const gainScaleByTrack = new Map<string, number>();
  const wasmSoloByTrack = new Map<string, boolean>();
  const audibleIds = new Set<string>();
  const tracksById = new Map<string, Partial<DAWTrack>>();
  const busTargetIds = new Set<string>();
  for (const t of tracksToEval) {
    if (t.id) tracksById.set(t.id, t);
    const out = t.bus?.outBus;
    if (out && out !== 'master' && out !== t.id) {
      busTargetIds.add(out);
    }
  }

  for (const id of allTrackIds) {
    const trackObj = tracksById.get(id) as DAWTrack | undefined;
    const isUnmounted = trackObj?.mounted === false;
    const isMuted =
      (id === overrideId && overrides?.muted !== undefined
        ? overrides.muted
        : Boolean(trackObj?.mixer?.muted ?? trackObj?.muted ?? false)) || isUnmounted;
    const isDirectSolo = directSoloIds.has(id);
    const isEffectiveSolo = effectiveSoloIds.has(id);
    const isExplicitlyMuted = isMuted && !isDirectSolo && !ancestorBusOfSoloIds.has(id);
    const isSoloSafe = Boolean(trackObj?.bus?.soloSafe);
    const isAuxFeed = hasExtraAuxSolo && auxFeedIds.has(id) && !isExplicitlyMuted && !isEffectiveSolo;

    const isSculpted =
      !isIdentityWaveSculpt(trackObj?.sculpt) ||
      Boolean(trackObj?.clips?.some((c) => !isIdentityWaveSculpt(c.sculpt)));
    const isClipEdited = hasClipEdits(trackObj, state.duration);
    const hasActiveDevices = Boolean(trackObj?.devices?.some((d) => d.enabled));
    const isUnmodifiedOrgStem =
      id !== 'master' &&
      !busTargetIds.has(id) &&
      trackObj?.type === 'stem' &&
      !trackObj?.activeTakeId &&
      !trackObj?.activeVersionId &&
      (!trackObj?.activeVersionTakeId || trackObj?.activeVersionTakeId === 'ORG') &&
      !isSculpted &&
      !isClipEdited &&
      !hasActiveDevices;

    let shouldBeMuted = false;
    let gainScale = 1.0;
    const wasmSolo = hasExtraAuxSolo && id !== 'master' && isEffectiveSolo && !isExplicitlyMuted;

    if (audition.auditionLayerIds) {
      shouldBeMuted = isMuted || !audition.auditionLayerIds.includes(id);
    } else if (audition.auditionTrackId) {
      shouldBeMuted = id !== audition.auditionTrackId;
    } else if (isExplicitlyMuted) {
      shouldBeMuted = true;
    } else if (isAuxFeed) {
      shouldBeMuted = false;
      gainScale = 1.0;
    } else if (isSoloSafe) {
      shouldBeMuted = false;
      gainScale = 1.0;
    } else if (!isEffectiveSolo && !masterMuted && isUnmodifiedOrgStem) {
      shouldBeMuted = true;
    } else if (hasSolo && !isEffectiveSolo) {
      if (dimSolo) {
        shouldBeMuted = false;
        gainScale = hasExtraAuxSolo
          ? 1.0
          : hasDimmedAncestorBus(id, tracksById, effectiveSoloIds)
            ? 1.0
            : DIM_SOLO_GAIN;
      } else {
        shouldBeMuted = true;
      }
    }

    mutedByTrack.set(id, shouldBeMuted);
    gainScaleByTrack.set(id, gainScale);
    wasmSoloByTrack.set(id, wasmSolo);
    if (!shouldBeMuted) {
      audibleIds.add(id);
      if (trackObj && trackObj.id === trackObj.activeTakeId) {
        audibleIds.add('master');
      }
    }
  }

  const masterBusMuted = isAuditioning ? false : Boolean(masterMuted && !masterSolo);

  const masterMutedForOriginals = audition.auditionLayerIds
    ? masterMuted || !audition.auditionLayerIds.includes('master')
    : audition.auditionTrackId
      ? audition.auditionTrackId !== 'master'
      : masterMuted || (hasSolo && !masterSolo && !dimSolo);

  const masterClipGainScale =
    !isAuditioning && !masterMuted && hasSolo && !masterSolo && dimSolo
      ? DIM_SOLO_GAIN
      : 1.0;

  return {
    audibleIds,
    mutedByTrack,
    gainScaleByTrack,
    wasmSoloByTrack,
    auxFeedIds,
    masterMutedForOriginals,
    masterClipGainScale,
    masterBusMuted,
  };
}

export function fxConfigToDevices(trackId: string, fx: DSPFxConfig, explicitDevices?: Device[]): Device[] {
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
  if (Array.isArray(explicitDevices) && explicitDevices.length > 0) {
    mapped.push(...explicitDevices);
  }
  return mapped;
}

export class TrackGraph {
  public trackNodes = new Map<string, TrackAudioNodes>();
  private getAuditionFilter: () => AuditionFilter = () => ({
    auditionTrackId: null,
    auditionLayerIds: null,
  });

  constructor(private readonly ctx: EngineContext) {}

  public setAuditionFilterGetter(getter: () => AuditionFilter): void {
    this.getAuditionFilter = getter;
  }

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
    const state = this.ctx.session.getState();
    const audition = this.getAuditionFilter();
    const {
      mutedByTrack,
      gainScaleByTrack,
      wasmSoloByTrack,
      masterClipGainScale,
      masterBusMuted,
    } = resolveAudibleTracks(state, audition, this.trackNodes.keys());
    const effectiveMute = isMaster ? masterBusMuted : (mutedByTrack.get(nodes.id) ?? nodes.muted);
    const gainScale = isMaster ? (masterBusMuted ? 0 : 1.0) : (gainScaleByTrack.get(nodes.id) ?? 1.0);
    // Pass real solo into engine.wasm when dynamic Aux 3–16 return solo is active so native zero-bleed aux_feed_buf runs
    const effectiveSolo = isMaster ? false : Boolean(wasmSoloByTrack.get(nodes.id));
    const effectiveVol = nodes.volumeLinear * gainScale;
    nodes.muted = effectiveMute;
    if (isMaster) {
      nodes.makeupGain = masterClipGainScale;
    }
    nodes.lastSentMixer = {
      volume: effectiveVol,
      pan: nodes.pan,
      mute: effectiveMute,
      solo: effectiveSolo,
    };
    this.ctx.host.setTrackMixer(nodes.id, {
      volume: effectiveVol,
      pan: nodes.pan,
      mute: effectiveMute,
      solo: effectiveSolo,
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
    const storeTrack = state.tracks.find((t) => t.id === nodes.id);
    if (storeTrack && (storeTrack.armed || storeTrack.recordArmed || storeTrack.monitor === 'in')) {
      this.ctx.host.setRecordArm(
        nodes.id,
        Boolean(storeTrack.armed || storeTrack.recordArmed),
        storeTrack.monitor ?? 'auto',
      );
    }
  }

  public syncAuxReturns(auxReturns: AuxReturns): void {
    this.ctx.host.syncAuxReturns(auxReturns);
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
    if (fxOrKey === 'spatial' || (typeof fxOrKey === 'object' && fxOrKey?.spatial)) {
      const nextSpatial = nodes.fx.spatial;
      if (nextSpatial) {
        nodes.spatial = { ...nodes.spatial, ...nextSpatial };
        this.ctx.host.setTrackSpatial(nodes.id, nodes.spatial);
      }
    }
  }

  public updateTrackMixer(
    trackId: string,
    audition: AuditionFilter,
    callbacks: MixerSyncCallbacks,
    volumeOrMixer?: number | { volume?: number; pan?: number; muted?: boolean; solo?: boolean },
    panArg?: number,
    mutedArg?: boolean,
    soloArg?: boolean,
    options?: { seekSec?: number; skipEnsureClips?: boolean; extraUpdates?: Array<{ trackId: string; mixer: TrackMixerPayload }> },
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
    const {
      mutedByTrack,
      gainScaleByTrack,
      wasmSoloByTrack,
      masterClipGainScale,
      masterBusMuted,
    } = resolveAudibleTracks(
      state,
      audition,
      this.trackNodes.keys(),
      {
        trackId,
        volume: volumeVal,
        pan: panVal,
        muted: mutedVal,
        solo: soloVal,
      },
    );

    const updates: Array<{ trackId: string; mixer: TrackMixerPayload }> = [];

    for (const [id, shouldBeMuted] of mutedByTrack.entries()) {
      const trackObj = state.tracks.find((t) => t.id === id);
      let nodes = this.trackNodes.get(id);
      if (trackObj && !shouldBeMuted && !options?.skipEnsureClips) {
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
      nodes.muted = id === 'master' ? masterBusMuted : shouldBeMuted;
      if (id === 'master') {
        nodes.makeupGain = masterClipGainScale;
      }

      const gainScale = id === 'master' ? (masterBusMuted ? 0 : 1.0) : (gainScaleByTrack.get(id) ?? 1.0);
      const nextMixer = {
        volume: vol * gainScale,
        pan,
        mute: nodes.muted,
        solo: id === 'master' ? false : Boolean(wasmSoloByTrack.get(id)),
      };
      const prev = nodes.lastSentMixer;
      const changed =
        id === trackId ||
        !prev ||
        prev.volume !== nextMixer.volume ||
        prev.pan !== nextMixer.pan ||
        prev.mute !== nextMixer.mute ||
        prev.solo !== nextMixer.solo;
      if (changed) {
        nodes.lastSentMixer = nextMixer;
        updates.push({ trackId: id, mixer: nextMixer });
      }
    }

    if (options?.extraUpdates?.length) {
      updates.push(...options.extraUpdates);
    }

    const masterPlan = callbacks.computeMasterPlacements?.();
    if (masterPlan) {
      this.ctx.host.batchTrackMixers(updates, {
        ...(masterPlan.changed ? { placements: [{ trackId: 'master', placements: masterPlan.placements }] } : {}),
        ...(options?.seekSec !== undefined ? { seekSec: options.seekSec } : {}),
      });
    } else {
      this.ctx.host.batchTrackMixers(
        updates,
        options?.seekSec !== undefined ? { seekSec: options.seekSec } : undefined,
      );
      callbacks.syncOriginals();
    }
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
