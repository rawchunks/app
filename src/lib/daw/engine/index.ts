import {
  createDefaultControlRoomState,
  type AutomationLane,
  AuxReturns,
  Bus,
  ClipAnchor,
  ClipGainPoint,
  ControlRoomState,
  DAWTrack,
  Device,
  DeviceKind,
  DSPFxConfig,
  GlobalModRoute,
  GlobalModSource,
  MeterNode,
  ModRoute,
  PitchBlob,
  SectionEditRegion,
  SendSlot,
  Spatial,
  Telemetry,
  TempoNode,
  TrackMonitorMode,
  VcaStrip,
  WarpMode,
  WaveSculptState,
} from '../types';
import { getCachedDecodedAudioBuffer, getDecodedAudioBuffer } from '../../audio/fetch';
import { computeMakeupGain, resolveOffset } from '../../audio/measure';
import { clearPeakMemoryCaches } from '../../audio/peaks';
import { audioLogger, createStereoAudioBuffer } from '../logger';
import {
  CAS_CHUNK_BYTES,
  checkCasChunks,
  fetchCasChunk,
  uploadChunkedAsset,
  uploadOpfsAssetToCas,
  type CasAssetManifest,
} from '../cas';
import { opfsStore } from '../worker/pool';
import { clearWavePyramids } from '../render/wave';
import { bus } from '../../bus';
import type { DspHost, TrackMixerPayload } from '../host';
import { wclapHost } from '../wclap';
import {
  computePhaseNullMetrics,
  type AudibleDiffSegment,
  type BranchStateSnapshot,
  type DawBranchState,
} from '../doc/diff';
import {
  EMPTY_SESSION,
  EngineContext,
  type AuditionBounds,
  type Session,
  type SessionState,
  type TransportHooks,
} from './context';
import { TrackGraph, resolveAudibleTracks, type TrackAudioNodes } from './graph';
import { SectionController } from './sections';
import { SynthController, type SamplerAuditionOptions } from './synths';
import { ClipController } from './clips';
import { AuditionController } from './audition';
import {
  RenderController,
  measureLoudness,
  normalizeBounceAudio,
  type BounceNormMode,
  type LoudnessMetrics,
  type NormalizedBounceResult,
  type RenderOptions,
  type RenderedPcmResult,
} from './render';

export interface PhaseNullDeltaResult {
  audioA: AudioBuffer;
  audioB: AudioBuffer;
  deltaNull: AudioBuffer;
  sampleRate: number;
  startSec: number;
  endSec: number;
  rmsDeltaDb: number;
  peakDeltaDb: number;
  lufsDelta: number;
  nullCorrelation: number;
  audibleDiffSegments: AudibleDiffSegment[];
}

export { measureLoudness, normalizeBounceAudio };
export type {
  Session,
  SessionState,
  AuditionBounds,
  TrackAudioNodes,
  SamplerAuditionOptions,
  RenderOptions,
  RenderedPcmResult,
  LoudnessMetrics,
  BounceNormMode,
  NormalizedBounceResult,
  BranchStateSnapshot,
  DawBranchState,
};

export function resolveClipOffset(bufferDuration: number, offset = 0): number {
  return resolveOffset(bufferDuration, offset);
}

export function computeTakeMakeupGain(
  takeBuf: AudioBuffer | undefined,
  masterBuf: AudioBuffer | undefined,
  clipStart: number,
  clipOffset: number,
  clipDuration?: number,
): number {
  return computeMakeupGain(takeBuf, masterBuf, clipStart, clipOffset, clipDuration);
}

export interface RecordedTake {
  trackId: string;
  clipId: string;
  url: string;
  startTime: number;
  duration: number;
  trimmedRtlSamples: number;
  overdubLaneId?: string;
  buffer: AudioBuffer;
}

interface TrackRecordingEntry {
  trackId: string;
  startTime: number;
  inputChannel: 'stereo' | 'left' | 'right';
  leftChunks: Float32Array[];
  rightChunks: Float32Array[];
  totalFrames: number;
  sampleRate: number;
}

/**
 * Computes exact round-trip latency (RTL) in samples from AudioContext hardware latencies
 * plus one active render quantum (`renderQuantumSize / sampleRate`).
 */
export function computeRoundTripLatencySamples(
  sampleRate: number,
  baseLatency = 0,
  outputLatency = 0,
  quantumSize = 128,
): number {
  const sr = Math.max(8000, Number.isFinite(sampleRate) ? sampleRate : 48000);
  const base = Number.isFinite(baseLatency) && baseLatency > 0 ? baseLatency : 0;
  const out = Number.isFinite(outputLatency) && outputLatency > 0 ? outputLatency : 0;
  const q = Number.isFinite(quantumSize) && quantumSize > 0 ? quantumSize : 128;
  return Math.max(0, Math.round((base + out + q / sr) * sr));
}

export class Engine {
  public readonly context: EngineContext;
  public readonly host: DspHost;
  public readonly graph: TrackGraph;
  public readonly sections: SectionController;
  public readonly synths: SynthController;
  public readonly clips: ClipController;
  public readonly audition: AuditionController;
  public readonly renderer: RenderController;
  private readonly transportHooks: TransportHooks;
  private initInFlight: Promise<void> | null = null;
  private recordings = new Map<string, TrackRecordingEntry>();
  private recordingShared: {
    unsubscribe: () => void;
    countInTimer: ReturnType<typeof setTimeout> | null;
    startedTransport: boolean;
    restoreMetronome: boolean;
  } | null = null;
  private auditionSourceNode: AudioBufferSourceNode | null = null;
  private auditionBufferActive = false;

  constructor(offline = false, commitMode = false, session: Session = EMPTY_SESSION, host?: DspHost) {
    this.context = new EngineContext(offline, commitMode, session, host);
    this.host = this.context.host;
    this.graph = new TrackGraph(this.context);
    this.sections = new SectionController(this.context, this.graph);
    this.synths = new SynthController(this.context, {
      getTrackNodes: (id) => this.graph.getTrackNodes(id),
      hasTrackNodes: (id) => this.graph.hasTrackNodes(id),
      getOrCreateTrackNodes: (t) => this.graph.getOrCreateTrackNodes(t),
      init: () => this.init(),
    });
    this.clips = new ClipController(this.context, this.graph, {
      init: () => this.init(),
      loadClip: (trackId, clipId, url, startTime, offset, duration) =>
        this.loadClip(trackId, clipId, url, startTime, offset, duration),
      getAuditionFilter: () => this.audition.getFilter(),
      updateTrackMixer: (trackId, mixer) => this.updateTrackMixer(trackId, mixer),
      updateTrackFx: (trackId, fx) => this.updateTrackFx(trackId, fx),
      scheduleTrack: (track) => this.scheduleTrack(track),
      disposeTrack: (trackId) => this.disposeTrack(trackId),
    });
    this.audition = new AuditionController(this.context, this.graph, {
      init: () => this.init(),
      startTransport: (preserve) => this.startTransport(preserve),
      pauseTransport: () => this.pauseTransport(),
      seek: (sec) => this.seek(sec),
      setLoop: (loop, start, end) => this.setLoop(loop, start, end),
      startTimeTracker: () => this.context.startTimeTracker(this.transportHooks),
      stopTimeTracker: () => this.context.stopTimeTracker(this.transportHooks),
      updateTrackMixer: (trackId, options) => this.updateTrackMixerAtomic(trackId, options),
      syncOriginals: () => this.syncOriginals(),
      loadClip: (trackId, clipId, url, startTime, offset, duration) =>
        this.loadClip(trackId, clipId, url, startTime, offset, duration),
      isClipLoading: (key) => this.clips.loading.has(key),
      areTrackClipsResident: (trackId) => this.clips.areTrackClipsResident(trackId),
      areAudibleClipsResident: () => this.clips.areAudibleClipsResident(),
      ensureTrackClipsReady: (track) =>
        this.clips.ensureTrackClipsReady(track, this.graph.getTrackNodes(track.id)),
      ensureAudibleClipsAttached: () => this.clips.ensureAudibleClipsAttached(),
      flushDecodedClipToHost: (trackId, clipId) => this.clips.flushDecodedClipToHost(trackId, clipId),
    });
    this.graph.setAuditionFilterGetter(() => this.audition.getFilter());
    this.renderer = new RenderController(this.context, () => this.pauseTransport());

    this.transportHooks = {
      init: () => this.init(),
      stopAuditionTake: (restoreMixer) => this.audition.stopAuditionTake(restoreMixer),
      cancelAuditionReady: () => this.audition.cancelAuditionReady(),
      pauseAuditionTake: (resetTime) => this.audition.pauseTake(resetTime),
      isTakeRunning: () => this.audition.isTakeRunning(),
      getAuditionBounds: () => this.audition.getBounds(),
      clearAuditionBounds: () => this.audition.clearBounds(),
      syncAuditionWithLoop: (loop, start, end) => this.audition.syncWithLoop(loop, start, end),
      onSeekOutsideAudition: (target, loopEnabled) => this.audition.onSeekOutsideAudition(target, loopEnabled),
      onAuditionEndReached: (isTakeRunning) => this.audition.onAuditionEndReached(isTakeRunning),
      getAudibleLoadingPromises: () => this.clips.getAudibleLoadingPromises(),
      reuploadAudibleClips: () => this.clips.reuploadAllClipsToHost(),
      stopAuditionPattern: () => this.synths.stopAuditionPattern(),
      scheduleAllTracks: () => {
        for (const track of this.context.session.getState().tracks) {
          this.scheduleTrack(track);
        }
      },
      updateMasterMixer: () => this.updateTrackMixer('master'),
      syncOriginals: () => this.syncOriginals(),
      syncSectionEdits: () => this.syncSectionEdits(this.context.session.getState().sectionEdits),
      applySectionGateAtTime: (sec) =>
        this.sections.applySectionGateAtTime(sec, this.context.session.getState().sectionEdits),
      onTransportTick: (sec) => this.synths.onTransportTick(sec),
    };

    if (!offline) {
      bus.registerDaw(() => {
        this.pauseTransport();
        void this.host.suspendAudio();
      });
      this.host.registerRebuildHooks({
        beforeRebuild: () => {
          wclapHost.destroyAll({ skipHostRemove: true });
        },
        afterRebuild: () => this.rehydrateEngineGraph(),
      });
    }
  }

  public connectSession(session: Session): void {
    this.context.connectSession(session);
  }

  public async resumeAudioContext(): Promise<void> {
    return this.context.resumeAudioContext();
  }

  public async suspendAudioContext(): Promise<void> {
    return this.context.suspendAudioContext();
  }

  public async init(): Promise<void> {
    if (this.context.isInitialized) {
      await this.context.resumeAudioContext();
      return;
    }
    if (this.initInFlight) {
      return this.initInFlight;
    }

    this.initInFlight = (async () => {
      await this.host.init();
      await this.context.resumeAudioContext();
      this.context.isInitialized = true;
      await this.rehydrateEngineGraph();
    })().finally(() => {
      this.initInFlight = null;
    });

    return this.initInFlight;
  }

  /**
   * Re-synchronizes the entire live session graph (transport, tempo/meter maps, tracks, clips,
   * stock devices, WCLAPs, aux returns/buses, spatial, automation, mod routes, control room,
   * and mic arming) into the AudioWorklet WASM engine after cold init or low-latency rebuild.
   */
  public async rehydrateEngineGraph(): Promise<void> {
    const state = this.context.session.getState();
    const bpm = this.context.pendingBpm || state.bpm || 120;
    this.host.setBpm(bpm);
    if (Array.isArray(state.timeSignature) && state.timeSignature.length === 2) {
      this.host.setTimeSignature(state.timeSignature[0], state.timeSignature[1]);
    }
    this.host.setLoop(this.context.loopEnabled, this.context.loopStart, this.context.loopEnd);
    const restoreSec = Math.max(this.context.pendingSeekSeconds, this.host.getPlayhead());
    if (restoreSec > 0) {
      this.host.setTransport('seek', restoreSec);
    }

    if (Array.isArray(state.tempoMap) && state.tempoMap.length > 0) {
      this.host.setTempoMap(state.tempoMap);
    }
    if (Array.isArray(state.meterMap) && state.meterMap.length > 0) {
      this.host.setMeterMap(state.meterMap);
    }
    if (Array.isArray(state.vcaGroups) && state.vcaGroups.length > 0) {
      this.syncVcaGroups(state.vcaGroups);
    }
    if (state.dimSolo !== undefined) {
      this.host.setDimSolo(Boolean(state.dimSolo));
    }

    this.clips.lastSyncedMixerSig.clear();
    this.clips.lastSyncedFxSig.clear();
    this.clips.lastSyncedSculptSig.clear();

    let hasArmedTrack = false;
    for (const t of state.tracks) {
      this.graph.getOrCreateTrackNodes(t);
      if (t.fx) this.updateTrackFx(t.id, t.fx);
      this.graph.updateTrackDevices(t.id, t.devices ?? []);
      const initBlobs =
        t.clips.find((c) => Array.isArray(c.pitchBlobs) && c.pitchBlobs.length > 0)?.pitchBlobs ??
        t.pitchBlobs;
      const initPitchDev = (t.devices ?? []).find((d) => d.kind === 'pitch');
      if (initPitchDev && initBlobs && initBlobs.length > 0) {
        void this.host.setPitchBlobs(t.id, initPitchDev.id, initBlobs);
      }
      if (t.bus) this.updateTrackBus(t.id, t.bus);
      if (t.spatial) this.updateTrackSpatial(t.id, t.spatial);
      if (t.armed || t.recordArmed) {
        hasArmedTrack = true;
        this.host.setRecordArm(t.id, true, t.monitor ?? 'auto');
      }
      if (
        t.type === 'pianoroll' ||
        t.type === 'sequencer' ||
        t.type === 'strudel' ||
        Boolean(t.instrumentKind) ||
        (Array.isArray(t.samplerZones) && t.samplerZones.length > 0) ||
        (Boolean(t.activeVersionId) && t.sequencerVoices !== undefined)
      ) {
        this.scheduleTrack(t);
      }
    }
    if (hasArmedTrack) {
      void this.host.ensureMicInputConnected();
    }
    if (state.auxReturns) {
      this.graph.syncAuxReturns(state.auxReturns);
    }
    if (state.auxBuses && Object.keys(state.auxBuses).length > 0) {
      this.syncAuxBuses(state.auxBuses);
    }
    if (state.metronomeEnabled !== undefined) {
      this.host.setMetronome(Boolean(state.metronomeEnabled));
    }
    if (Array.isArray(state.automationLanes)) {
      for (const lane of state.automationLanes) {
        this.setAutomationLane(lane);
      }
    }
    if (Array.isArray(state.modRoutes) && state.modRoutes.length > 0) {
      this.host.syncModRoutes(state.modRoutes, state.tracks);
    }
    if (
      (Array.isArray(state.modMacros) && state.modMacros.length > 0) ||
      (Array.isArray(state.modSources) && state.modSources.length > 0) ||
      (Array.isArray(state.globalModRoutes) && state.globalModRoutes.length > 0)
    ) {
      this.syncGlobalMods(
        state.modMacros ?? [],
        state.modSources ?? [],
        state.globalModRoutes ?? [],
        state.tracks,
      );
    }
    if (state.controlRoom) {
      this.host.setMonitorState(state.controlRoom);
    } else if (state.monoMaster !== undefined) {
      this.host.setMonitorState({
        ...createDefaultControlRoomState(),
        checkMode: state.monoMaster ? 'mono' : 'stereo',
      });
    }
    if (state.abCompareOriginal) {
      this.host.setAbCompare(true);
    }
    void wclapHost.hydrateTracks(state.tracks, state.auxReturns, state.auxBuses);
    this.clips.reuploadAllClipsToHost();
    this.updateTrackMixer('master');
    this.syncSectionEdits(state.sectionEdits);
  }

  public subscribeTelemetry(listener: (frame: Telemetry) => void): () => void {
    return this.host.subscribeTelemetry(listener);
  }

  public getTelemetry(): Telemetry {
    return this.host.getTelemetry();
  }

  public subscribeTime(listener: (seconds: number) => void): () => void {
    return this.host.subscribeTime(listener);
  }

  public matchLufs(targetLufs: number): Promise<{ targetLufs: number; gainDb: number }> {
    return this.host.matchLufs(targetLufs);
  }

  public setStepCallback(cb: (step: number) => void): void {
    this.context.setStepCallback(cb);
  }

  public setTimeCallback(cb: (seconds: number) => void): void {
    this.context.setTimeCallback(cb);
  }

  public startTransport(preserveAudition = false): Promise<void> {
    return this.context.startTransport(this.transportHooks, preserveAudition);
  }

  public pauseTransport(): void {
    this.context.pauseTransport(this.transportHooks);
  }

  public stopTransport(): void {
    this.context.stopTransport(this.transportHooks);
  }

  public seek(seconds: number): void {
    this.context.seek(this.transportHooks, seconds);
  }

  public setBpm(bpm: number): void {
    this.context.setBpm(bpm);
  }

  private rescheduleTimedTracks(): void {
    const state = this.context.session.getState();
    for (const track of state.tracks) {
      if (track.frozen) continue;
      const code = track.patternCode ?? track.strudelCode ?? '';
      const hasStrudel =
        track.type === 'strudel' || track.instrumentKind === 'pattern' || Boolean(code.trim());
      const hasSequencer =
        track.type === 'sequencer' ||
        track.instrumentKind === 'drums' ||
        (Boolean(track.activeVersionId) &&
          (track.drumPattern !== undefined || track.sequencerVoices !== undefined));
      const hasPiano =
        track.type === 'pianoroll' ||
        track.instrumentKind === 'keys' ||
        (Boolean(track.activeVersionId) &&
          (track.midiNotes !== undefined || track.pianoRollNotes !== undefined));
      if (hasStrudel || hasSequencer || hasPiano) {
        this.scheduleTrack(track);
      }
    }
  }

  public setTimeSignature(num: number, den: number): void {
    this.host.setTimeSignature(num, den);
    this.rescheduleTimedTracks();
  }

  public setLoop(loop: boolean, start = 0, end = 30): void {
    this.context.setLoop(loop, start, end, (l, s, e) => this.audition.syncWithLoop(l, s, e));
  }

  public getCurrentTime(): number {
    return this.context.getCurrentTime();
  }

  public preloadStems(): Promise<void> {
    return this.clips.startBackgroundStemPreload();
  }

  public getClipAudioBuffer(trackId: string, clipId: string): AudioBuffer | undefined {
    return this.clips.getClipAudioBuffer(trackId, clipId);
  }

  public getEffectiveClipSculpt(trackId: string, clipId: string): WaveSculptState | undefined {
    return this.clips.getEffectiveClipSculpt(trackId, clipId);
  }

  public getOrCreateTrackNodes(trackOrId: string | DAWTrack): TrackAudioNodes {
    return this.graph.getOrCreateTrackNodes(trackOrId);
  }

  private updateTrackMixerAtomic(
    trackId: string,
    options?: {
      seekSec?: number;
      skipEnsureClips?: boolean;
      extraUpdates?: Array<{ trackId: string; mixer: TrackMixerPayload }>;
    },
  ): void {
    this.clips.lastSyncedMixerSig.delete(trackId);
    this.graph.updateTrackMixer(
      trackId,
      this.audition.getFilter(),
      {
        ensureTrackClipsReady: (track, nodes) => this.clips.ensureTrackClipsReady(track, nodes),
        syncOriginals: () => this.syncOriginals(),
        computeMasterPlacements: () => this.clips.computeMasterOriginalsPlacements(),
      },
      undefined,
      undefined,
      undefined,
      undefined,
      options,
    );
  }

  public updateTrackMixer(
    trackId: string,
    volumeOrMixer?: number | { volume?: number; pan?: number; muted?: boolean; solo?: boolean },
    panArg?: number,
    mutedArg?: boolean,
    soloArg?: boolean,
  ): void {
    this.clips.lastSyncedMixerSig.delete(trackId);
    this.graph.updateTrackMixer(
      trackId,
      this.audition.getFilter(),
      {
        ensureTrackClipsReady: (track, nodes) => this.clips.ensureTrackClipsReady(track, nodes),
        syncOriginals: () => this.syncOriginals(),
        computeMasterPlacements: () => this.clips.computeMasterOriginalsPlacements(),
      },
      volumeOrMixer,
      panArg,
      mutedArg,
      soloArg,
    );
  }

  public updateTrackFx(trackId: string, fx: DSPFxConfig): void;
  public updateTrackFx<K extends keyof DSPFxConfig>(
    trackId: string,
    fxKey: K,
    partial: Partial<DSPFxConfig[K]>,
  ): void;
  public updateTrackFx(trackId: string, fxOrKey: any, partial?: any): void {
    this.clips.lastSyncedFxSig.delete(trackId);
    this.graph.updateTrackFx(trackId, fxOrKey, partial);
  }

  public updateTrackDevices(trackId: string, devices: Device[]): void {
    this.graph.updateTrackDevices(trackId, devices);
    if (
      !this.initInFlight &&
      this.host.isReady &&
      devices.some((d) => {
        if (d.kind !== 'wclap' || !d.pluginId) return false;
        const inst = wclapHost.getInstance(d.id);
        return !inst || inst.manifest.id !== d.pluginId;
      })
    ) {
      const state = this.context.session.getState();
      void wclapHost.hydrateTracks(state.tracks, state.auxReturns, state.auxBuses);
    }
  }

  public updateTrackBus(trackId: string, partial: Partial<Bus>): void {
    this.graph.updateTrackBus(trackId, partial);
    if ('outBus' in partial) {
      this.syncGraph();
    }
  }

  /**
   * Re-evaluates audibility, DIM SOLO (-12 dB), bidirectional Group Bus Solo, and Master Mute
   * across all live tracks and pushes changed mixer/placement updates atomically to WASM.
   */
  public syncGraph(): void {
    this.clips.lastSyncedMixerSig.clear();
    this.updateTrackMixer('master');
  }

  public updateTrackSpatial(trackId: string, partial: Partial<Spatial>): void {
    this.graph.updateTrackSpatial(trackId, partial);
  }

  public syncAuxReturns(auxReturns: AuxReturns): void {
    this.graph.syncAuxReturns(auxReturns);
  }

  public setMetronome(enabled: boolean, gain = 0.7): void {
    this.host.setMetronome(enabled, gain);
  }

  public setRecordArm(
    trackId: string,
    armed: boolean,
    monitorMode: TrackMonitorMode | 0 | 1 | 2 = 'auto',
  ): void {
    this.host.setRecordArm(trackId, armed, monitorMode);
  }

  public setRetrospectiveCaptureArmed(armed: boolean): void {
    this.host.setRetrospectiveCaptureArmed(armed);
  }

  public isRetrospectiveCaptureArmed(): boolean {
    return this.host.isRetrospectiveCaptureArmed();
  }

  public setAbCompare(bypassAllFx: boolean): void {
    this.host.setAbCompare(bypassAllFx);
    this.clips.refreshSculptForAbCompare();
  }

  public syncModRoutes(routes: readonly ModRoute[], tracks?: readonly DAWTrack[]): void {
    this.host.syncModRoutes(routes, tracks ?? this.context.session.getState().tracks);
  }

  public setAutomationLane(
    lane: AutomationLane,
    deviceKind?: DeviceKind,
    pluginId?: string,
  ): void {
    let resolvedKind = deviceKind;
    let resolvedPluginId = pluginId;
    if ((!resolvedKind || !resolvedPluginId) && (lane.deviceId || lane.param.startsWith('device:'))) {
      const devId = lane.deviceId || lane.param.split(':')[1] || '';
      const dev = this.context.session
        .getState()
        .tracks.find((t) => t.id === lane.trackId)
        ?.devices?.find((d) => d.id === devId);
      if (dev) {
        resolvedKind ??= dev.kind;
        resolvedPluginId ??= dev.pluginId;
      }
    }
    this.host.setAutomationLane(lane, resolvedKind, resolvedPluginId);
  }

  public clearAutomation(trackId: string, target?: string): void {
    this.host.clearAutomation(trackId, target);
  }

  public syncSectionEdits(sectionEdits: SectionEditRegion[] = []): void {
    this.sections.syncSectionEdits(sectionEdits);
  }

  public syncOriginals(): void {
    this.clips.syncOriginals();
  }

  public loadClip(
    trackId: string,
    clipId: string,
    url: string,
    startTime: number,
    offset = 0,
    duration?: number,
  ): Promise<void> {
    return this.clips.loadClip(trackId, clipId, url, startTime, offset, duration);
  }

  public updateClipTransport(
    trackId: string,
    clipId: string,
    startTime: number,
    offset = 0,
    duration?: number,
  ): void {
    this.clips.updateClipTransport(trackId, clipId, startTime, offset, duration);
  }

  public syncTrackClips(track: DAWTrack, skipOriginals = false): void {
    this.clips.syncTrackClips(track, skipOriginals);
  }

  public syncAllTracks(tracks: DAWTrack[], bpm: number): void {
    this.clips.syncAllTracks(tracks, bpm);
  }

  public applyTrackSculpt(trackId: string, clipId?: string, dirtyRange?: [number, number]): void {
    this.clips.lastSyncedSculptSig.delete(trackId);
    this.clips.applyTrackSculpt(trackId, clipId, dirtyRange);
  }

  public applyTrackTimeStretch(trackId: string, timeRatio: number): Promise<void> {
    return this.clips.applyTrackTimeStretch(trackId, timeRatio);
  }

  /**
   * Commits a newly edited, captured, or frozen `AudioBuffer` directly onto a clip,
   * updates WASM PCM immediately, and returns the new blob URL & duration.
   */
  public applyAudioBufferToClip(
    trackId: string,
    clipId: string,
    buffer: AudioBuffer,
    explicitStartTime?: number,
  ): Promise<{ url: string; duration: number; clipId: string; wavBlob: Blob }> {
    return this.clips.applyAudioBufferToClip(trackId, clipId, buffer, explicitStartTime);
  }

  public isRecording(): boolean {
    return this.recordings.size > 0;
  }

  public getRecordingTrackIds(): string[] {
    return Array.from(this.recordings.keys());
  }

  /**
   * Starts simultaneous multitrack live audio recording across ALL armed tracks
   * (or explicit `options.trackIds`; falls back to auto-arming the selected track if none armed).
   */
  public async startRecording(
    options?: {
      trackIds?: string[];
      countInBars?: number;
      inputChannels?: Record<string, 'stereo' | 'left' | 'right'>;
    },
  ): Promise<string[]> {
    if (this.recordings.size > 0) {
      await this.stopRecording();
    }
    this.context.setLiveRecordingArmed(true);
    await this.init();
    await this.context.resumeAudioContext();

    const state = this.context.session.getState();
    let targetIds: string[] = [];
    if (options?.trackIds && options.trackIds.length > 0) {
      targetIds = Array.from(new Set(options.trackIds.filter(Boolean)));
    } else {
      targetIds = state.tracks
        .filter((t) => Boolean(t.armed ?? t.recordArmed))
        .map((t) => t.id);
    }

    if (targetIds.length === 0) {
      const fallback =
        state.tracks.find((t) => t.id === state.selectedTrackId && t.id !== 'master') ??
        state.tracks.find((t) => t.id !== 'master') ??
        state.tracks[0];
      if (!fallback) return [];
      targetIds = [fallback.id];
      this.context.session.armTrack?.(fallback.id, true);
    }

    for (const tid of targetIds) {
      const track = state.tracks.find((t) => t.id === tid);
      this.graph.getOrCreateTrackNodes(track ?? tid);
      this.host.setRecordArm(tid, true, track?.monitor ?? 'auto');
    }
    await this.host.ensureMicInputConnected();

    const bpm = this.context.pendingBpm || state.bpm || 120;
    const [tsigNum, tsigDen] = state.timeSignature ?? [4, 4];
    const beatsPerBar = Math.max(1, tsigNum * (4 / Math.max(1, tsigDen)));
    const countInBars = Math.max(0, Math.min(4, Math.round(options?.countInBars ?? 0)));
    const countInMs =
      countInBars > 0 ? Math.round((countInBars * beatsPerBar * 60000) / Math.max(20, bpm)) : 0;

    const initialStart = this.getCurrentTime();
    const sr = this.host.sampleRate || 48000;
    for (const tid of targetIds) {
      const track = state.tracks.find((t) => t.id === tid);
      const inputChannel = options?.inputChannels?.[tid] ?? track?.inputChannel ?? 'stereo';
      this.recordings.set(tid, {
        trackId: tid,
        startTime: initialStart,
        inputChannel,
        leftChunks: [],
        rightChunks: [],
        totalFrames: 0,
        sampleRate: sr,
      });
    }

    let captureActive = countInMs === 0;
    const unsubscribe = this.host.subscribeCaptureChunks((left, right) => {
      if (!captureActive || this.recordings.size === 0) return;
      const frames = Math.min(left.length, right.length);
      if (frames <= 0) return;
      for (const entry of this.recordings.values()) {
        if (entry.inputChannel === 'left') {
          const mono = new Float32Array(left.subarray(0, frames));
          entry.leftChunks.push(mono);
          entry.rightChunks.push(mono.slice());
        } else if (entry.inputChannel === 'right') {
          const mono = new Float32Array(right.subarray(0, frames));
          entry.leftChunks.push(mono);
          entry.rightChunks.push(mono.slice());
        } else {
          entry.leftChunks.push(new Float32Array(left.subarray(0, frames)));
          entry.rightChunks.push(new Float32Array(right.subarray(0, frames)));
        }
        entry.totalFrames += frames;
      }
    });

    const prevMetronome = Boolean(state.metronomeEnabled);
    if (countInBars > 0 && !prevMetronome) {
      this.host.setMetronome(true);
    }

    const wasPlaying = this.host.isPlaying();
    const beginCapture = () => {
      captureActive = true;
      const nowSec = this.getCurrentTime();
      for (const entry of this.recordings.values()) {
        entry.startTime = nowSec;
      }
      this.host.setCaptureActive(true);
      if (!this.host.isPlaying()) {
        void this.startTransport(false);
      }
    };

    this.recordingShared = {
      unsubscribe,
      countInTimer: null,
      startedTransport: !wasPlaying,
      restoreMetronome: countInBars > 0 && !prevMetronome,
    };

    if (countInMs > 0) {
      if (!wasPlaying) {
        void this.startTransport(false);
      }
      this.recordingShared.countInTimer = setTimeout(() => {
        if (this.recordingShared) {
          this.recordingShared.countInTimer = null;
          beginCapture();
        }
      }, countInMs);
    } else {
      beginCapture();
    }

    return targetIds;
  }

  /**
   * Stops all active track recordings, trims measured hardware+quantum round-trip latency (RTL),
   * places each clip at its exact `rec.startTime`, persists PCM to OPFS + `useDawStore` (overdubbing
   * into TakeLanes when clips overlap), and returns every committed take.
   */
  public async stopRecording(): Promise<RecordedTake[]> {
    const shared = this.recordingShared;
    const entries = Array.from(this.recordings.values());
    this.recordings.clear();
    this.recordingShared = null;

    if (shared) {
      if (shared.countInTimer !== null) clearTimeout(shared.countInTimer);
      shared.unsubscribe();
      this.host.setCaptureActive(false);
      if (shared.restoreMetronome) {
        this.host.setMetronome(false);
      }
      if (shared.startedTransport && this.host.isPlaying()) {
        this.pauseTransport();
      }
    }

    if (entries.length === 0) return [];

    const ctx = this.host.getAudioContext();
    const quantumSize = this.host.getRenderQuantumSize();
    const results: RecordedTake[] = [];

    for (const rec of entries) {
      if (rec.totalFrames === 0) continue;
      const mergedL = new Float32Array(rec.totalFrames);
      const mergedR = new Float32Array(rec.totalFrames);
      let offset = 0;
      for (let i = 0; i < rec.leftChunks.length; i++) {
        const l = rec.leftChunks[i];
        const r = rec.rightChunks[i];
        const n = Math.min(l.length, r.length, rec.totalFrames - offset);
        if (n <= 0) break;
        mergedL.set(l.subarray(0, n), offset);
        mergedR.set(r.subarray(0, n), offset);
        offset += n;
      }

      const rawRtl = computeRoundTripLatencySamples(
        rec.sampleRate,
        ctx?.baseLatency ?? 0,
        (ctx as (AudioContext & { outputLatency?: number }) | null)?.outputLatency ?? 0,
        quantumSize,
      );
      const trimSamples = Math.min(rawRtl, Math.max(0, rec.totalFrames - 64));
      const trimmedL = trimSamples > 0 ? mergedL.subarray(trimSamples) : mergedL;
      const trimmedR = trimSamples > 0 ? mergedR.subarray(trimSamples) : mergedR;

      const buffer = createStereoAudioBuffer(trimmedL, trimmedR, rec.sampleRate);
      const clipId = `rec-${rec.trackId}-${Date.now().toString(36)}`;
      const applied = await this.applyAudioBufferToClip(rec.trackId, clipId, buffer, rec.startTime);

      // Persist recorded PCM WAV durably into OPFS packfiles before committing so reload restores exact PCM
      let opfsKey: string | undefined;
      if (typeof applied.wavBlob?.arrayBuffer === 'function') {
        const candidateKey = `rec:${applied.clipId}`;
        try {
          const ab = await applied.wavBlob.arrayBuffer();
          await opfsStore.put(candidateKey, ab, 'audio/wav');
          opfsKey = candidateKey;
          const activeSongId = this.context.session.getState().songId?.trim() || '';
          if (ab.byteLength > CAS_CHUNK_BYTES && activeSongId) {
            const targetTrackId = rec.trackId;
            const targetClipId = applied.clipId;
            void uploadOpfsAssetToCas(activeSongId, candidateKey, 'audio/wav')
              .then((manifest) => {
                this.context.session.attachClipCasManifest?.(targetTrackId, targetClipId, {
                  hash: manifest.hash,
                  totalBytes: manifest.totalBytes,
                  contentType: manifest.contentType,
                  chunkSize: manifest.chunkSize,
                  chunkHashes: manifest.chunks.map((chunk) => chunk.hash),
                });
              })
              .catch((casErr) => {
                console.warn('[dawEngine] background CAS sync skipped for large recording:', casErr);
              });
          }
        } catch (err) {
          console.error('[dawEngine] failed to persist recorded clip to OPFS', err);
        }
      }

      const commitMeta = this.context.session.commitRecordedClip?.(
        rec.trackId,
        {
          id: applied.clipId,
          name: `Rec ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`,
          url: applied.url,
          ...(opfsKey ? { opfsKey } : {}),
          startTime: Number(Math.max(0, rec.startTime).toFixed(4)),
          offset: 0,
          duration: applied.duration,
          buffer,
        },
        { overdub: true },
      );

      results.push({
        trackId: rec.trackId,
        clipId: applied.clipId,
        url: applied.url,
        startTime: Number(Math.max(0, rec.startTime).toFixed(4)),
        duration: applied.duration,
        trimmedRtlSamples: trimSamples,
        ...(commitMeta?.overdubLaneId ? { overdubLaneId: commitMeta.overdubLaneId } : {}),
        buffer,
      });
    }

    return results;
  }

  /**
   * Single-track convenience wrapper delegating to `startRecording()`.
   */
  public async startTrackRecording(
    trackId: string,
    options?: { countInBars?: number },
  ): Promise<void> {
    await this.startRecording({ trackIds: [trackId], countInBars: options?.countInBars });
  }

  /**
   * Single-track convenience wrapper delegating to `stopRecording()`.
   */
  public async stopTrackRecording(): Promise<RecordedTake | null> {
    const res = await this.stopRecording();
    return res[0] ?? null;
  }

  /**
   * Captures up to `seconds` (default 60s) from the always-warm retrospective `audioLogger` ring,
   * inserts it onto `trackId` (or selected track) at the current playhead, and persists to store + OPFS.
   */
  public async commitRetrospectiveAudio(
    trackId?: string,
    seconds = 60,
  ): Promise<RecordedTake | null> {
    const buffer = audioLogger.captureLast(seconds);
    if (!buffer || buffer.length === 0) return null;

    const state = this.context.session.getState();
    const targetTrack =
      (trackId ? state.tracks.find((t) => t.id === trackId) : undefined) ??
      state.tracks.find((t) => t.id === state.selectedTrackId && t.id !== 'master') ??
      state.tracks.find((t) => t.id !== 'master') ??
      state.tracks[0];
    if (!targetTrack) return null;

    const insertAt = Math.max(0, Number(this.getCurrentTime().toFixed(4)));
    const clipId = `retro-${targetTrack.id}-${Date.now().toString(36)}`;
    const applied = await this.applyAudioBufferToClip(targetTrack.id, clipId, buffer, insertAt);

    let opfsKey: string | undefined;
    if (typeof applied.wavBlob?.arrayBuffer === 'function') {
      const candidateKey = `retro:${applied.clipId}`;
      try {
        const ab = await applied.wavBlob.arrayBuffer();
        await opfsStore.put(candidateKey, ab, 'audio/wav');
        opfsKey = candidateKey;
        const activeSongId = state.songId?.trim() || '';
        if (ab.byteLength > CAS_CHUNK_BYTES && activeSongId) {
          const targetTrackId = targetTrack.id;
          const targetClipId = applied.clipId;
          void uploadOpfsAssetToCas(activeSongId, candidateKey, 'audio/wav')
            .then((manifest) => {
              this.context.session.attachClipCasManifest?.(targetTrackId, targetClipId, {
                hash: manifest.hash,
                totalBytes: manifest.totalBytes,
                contentType: manifest.contentType,
                chunkSize: manifest.chunkSize,
                chunkHashes: manifest.chunks.map((chunk) => chunk.hash),
              });
            })
            .catch((casErr) => {
              console.warn('[dawEngine] background CAS sync skipped for large capture:', casErr);
            });
        }
      } catch (err) {
        console.error('[dawEngine] failed to persist retrospective clip to OPFS', err);
      }
    }

    const commitMeta = this.context.session.commitRecordedClip?.(
      targetTrack.id,
      {
        id: applied.clipId,
        name: `Capture ${applied.duration.toFixed(1)}s`,
        url: applied.url,
        ...(opfsKey ? { opfsKey } : {}),
        startTime: insertAt,
        offset: 0,
        duration: applied.duration,
        buffer,
      },
      { overdub: true },
    );

    return {
      trackId: targetTrack.id,
      clipId: applied.clipId,
      url: applied.url,
      startTime: insertAt,
      duration: applied.duration,
      trimmedRtlSamples: 0,
      ...(commitMeta?.overdubLaneId ? { overdubLaneId: commitMeta.overdubLaneId } : {}),
      buffer,
    };
  }

  /**
   * Auditions an arbitrary `AudioBuffer` or stereo `Float32Array[]` (e.g. spectral Δ residual)
   * immediately without disturbing the arrangement playhead or track mixers.
   */
  public async auditionBuffer(
    buffer: AudioBuffer | Float32Array[],
    sampleRate?: number,
  ): Promise<void> {
    this.stopAuditionBuffer();
    const state = this.context.session.getState();
    const { masterBusMuted } = resolveAudibleTracks(
      state,
      this.audition.getFilter(),
      this.graph.trackNodes.keys(),
    );
    if (masterBusMuted) {
      return;
    }

    const audioBuf = Array.isArray(buffer)
      ? createStereoAudioBuffer(
          buffer[0] ?? new Float32Array(0),
          buffer[1] ?? buffer[0] ?? new Float32Array(0),
          sampleRate ?? this.host.sampleRate ?? 48000,
        )
      : buffer;

    this.auditionBufferActive = true;
    await this.init();
    await this.context.resumeAudioContext();
    const ctx = this.host.getAudioContext();
    if (!ctx || typeof ctx.createBufferSource !== 'function') return;

    try {
      const playable =
        typeof AudioBuffer !== 'undefined' && audioBuf instanceof AudioBuffer
          ? audioBuf
          : (() => {
              const b = ctx.createBuffer(
                Math.max(1, Math.min(2, audioBuf.numberOfChannels || 1)),
                Math.max(1, audioBuf.length),
                audioBuf.sampleRate || ctx.sampleRate,
              );
              for (let c = 0; c < b.numberOfChannels; c++) {
                b.getChannelData(c).set(audioBuf.getChannelData(c));
              }
              return b;
            })();
      const src = ctx.createBufferSource();
      src.buffer = playable;
      const masterTrack = state.tracks.find((t) => t.id === 'master');
      const masterVol = Math.max(0, Math.min(1.5, masterTrack?.mixer?.volume ?? masterTrack?.volume ?? 1.0));
      const dimScale = masterTrack?.bus?.dim ? Math.pow(10, -12 / 20) : 1.0;
      if (typeof ctx.createGain === 'function') {
        const gainNode = ctx.createGain();
        gainNode.gain.value = masterVol * dimScale;
        src.connect(gainNode);
        gainNode.connect(ctx.destination);
      } else {
        src.connect(ctx.destination);
      }
      src.onended = () => {
        if (this.auditionSourceNode === src) {
          this.auditionSourceNode = null;
          this.auditionBufferActive = false;
        }
      };
      this.auditionSourceNode = src;
      src.start(0);
    } catch (err) {
      console.warn('[dawEngine] audition buffer playback failed:', err);
      this.auditionBufferActive = false;
    }
  }

  public stopAuditionBuffer(): void {
    this.auditionBufferActive = false;
    if (this.auditionSourceNode) {
      try {
        this.auditionSourceNode.stop();
        this.auditionSourceNode.disconnect();
      } catch (err) {
        console.warn('[daw-engine] failed to stop audition source node:', err);
      }
      this.auditionSourceNode = null;
    }
  }

  public isAuditioningBuffer(): boolean {
    return this.auditionBufferActive;
  }

  public playNote(
    pitch: string,
    duration: string | number = '8n',
    velocity = 0.8,
    trackId?: string,
    wave?: string,
  ): Promise<void> {
    return this.synths.playNote(pitch, duration, velocity, trackId, wave);
  }

  public playPianoNote(
    pitch: string,
    duration: string | number = '8n',
    velocity = 0.8,
    trackId?: string,
    wave?: string,
  ): Promise<void> {
    return this.synths.playPianoNote(pitch, duration, velocity, trackId, wave);
  }

  public triggerNote(
    trackId: string,
    pitch: string,
    duration: string | number = '8n',
    velocity = 0.8,
    wave?: string,
  ): Promise<void> {
    return this.synths.triggerNote(trackId, pitch, duration, velocity, wave);
  }

  public triggerDrumStep(instrument: string, time?: number, velocity = 0.8, trackId?: string): Promise<void> {
    return this.synths.triggerDrumStep(instrument, time, velocity, trackId);
  }

  public triggerDrum(
    trackIdOrVoice: string,
    voiceOrVelocity?: string | number,
    maybeVelocity?: number,
  ): Promise<void> {
    return this.synths.triggerDrum(trackIdOrVoice, voiceOrVelocity, maybeVelocity);
  }

  public triggerSampler(source: AudioBuffer | string, opts?: SamplerAuditionOptions): Promise<void> {
    return this.synths.triggerSampler(source, opts);
  }

  public auditionPattern(patternCode: string, bpm?: number, trackId?: string): Promise<void> {
    return this.synths.auditionPattern(patternCode, bpm, trackId);
  }

  public stopAuditionPattern(): void {
    this.synths.stopAuditionPattern();
  }

  public scheduleSequencer(track: DAWTrack): void {
    this.synths.scheduleSequencer(track);
  }

  public scheduleStrudel(trackId: string, patternCode: string, bpm?: number): void {
    this.synths.scheduleStrudel(trackId, patternCode, bpm);
  }

  public schedulePiano(track: DAWTrack): void {
    this.synths.schedulePiano(track);
  }

  public scheduleTrack(track: DAWTrack): void {
    this.synths.scheduleTrack(track);
  }

  public auditionTake(
    url: string,
    startSec = 0,
    endSec?: number,
    timelineStart = startSec,
    targetTrackId?: string,
  ): void {
    this.audition.auditionTake(url, startSec, endSec, timelineStart, targetTrackId);
  }

  public stopAuditionTake(restoreMixer = true): void {
    this.audition.stopAuditionTake(restoreMixer);
  }

  public clearAuditionFilter(): void {
    this.audition.clearAuditionFilter();
  }

  public updateAuditionLayers(ids: string[]): void {
    this.audition.updateAuditionLayers(ids);
  }

  public auditionSection(start: number, end: number, loop = false): Promise<void> {
    return this.audition.auditionSection(start, end, loop);
  }

  public auditionLayer(ids: string[], start: number, end: number): Promise<void> {
    return this.audition.auditionLayer(ids, start, end);
  }

  public auditionTrack(
    trackId: string,
    startSec?: number,
    endSec?: number,
    loop?: boolean,
  ): Promise<void> {
    return this.audition.auditionTrack(trackId, startSec, endSec, loop);
  }

  public switchToMaster(startSec?: number): Promise<void> {
    return this.audition.switchToMaster(startSec);
  }

  public level(trackId: string): number {
    return this.sections.level(trackId, this.getCurrentTime());
  }

  public render(
    trackIds: string[],
    duration: number,
    commit = false,
    startTime = 0,
    options?: RenderOptions,
  ): Promise<Blob> {
    return this.renderer.render(trackIds, duration, commit, startTime, options);
  }

  public renderPcm(
    trackIds: string[],
    duration: number,
    startTime = 0,
    options?: RenderOptions,
  ): Promise<RenderedPcmResult> {
    return this.renderer.renderPcm(trackIds, duration, startTime, options);
  }

  private resolveBranchRenderWindow(
    state: BranchStateSnapshot,
    range?: { start: number; end: number },
    maxSec?: number,
  ): { startSec: number; endSec: number; stateDuration: number } {
    const liveDuration = this.context.session.getState().duration || 0;
    const maxClipEnd = (state.tracks ?? []).reduce((acc, t) => {
      const end = (t.clips ?? []).reduce(
        (cMax, c) => Math.max(cMax, (c.startTime || 0) + (c.duration || 0)),
        0,
      );
      return Math.max(acc, end);
    }, 0);
    const stateDuration = Math.max(0.25, state.duration || maxClipEnd || liveDuration || 8);
    if (range && Number.isFinite(range.start) && Number.isFinite(range.end) && range.end > range.start) {
      const startSec = Math.max(0, range.start);
      const endSec = Math.max(startSec + 0.05, range.end);
      return { startSec, endSec, stateDuration: Math.max(stateDuration, endSec) };
    }
    const cap = maxSec && Number.isFinite(maxSec) && maxSec > 0 ? maxSec : 15;
    return {
      startSec: 0,
      endSec: Math.max(0.1, Math.min(cap, stateDuration)),
      stateDuration,
    };
  }

  /**
   * Renders an arbitrary branch/plan snapshot (`DawBranchState`) through the FULL 64-bit WASM
   * offline `executeRender` pipeline (hydrating clip buffers from live cache / `getDecodedAudioBuffer`,
   * preserving mixer, EQ, FX, WCLAP, master chain, synths, drums, patterns, sampler,
   * group buses, automation, modRoutes, auxReturns, solo/dimSolo/mute, tempo/meter, VCA, global mods & aux 3-16).
   */
  public async renderBranchState(
    state: DawBranchState,
    range?: { start: number; end: number },
    options?: { sampleRate?: number; maxSec?: number; dry?: boolean },
  ): Promise<AudioBuffer> {
    const live = this.context.session.getState();
    const tracks = Array.isArray(state.tracks) ? state.tracks : live.tracks;
    const { startSec, endSec, stateDuration } = this.resolveBranchRenderWindow(
      state,
      range,
      options?.maxSec,
    );

    const sessionOverride: SessionState = {
      tracks,
      takes: live.takes,
      duration: stateDuration,
      bpm: state.bpm ?? live.bpm ?? 120,
      timeSignature: state.timeSignature ?? live.timeSignature ?? [4, 4],
      originals: state.originals ?? live.originals ?? [],
      sectionEdits: state.sectionEdits ?? live.sectionEdits ?? [],
      selectedTrackId: live.selectedTrackId || 'master',
      automationLanes: state.automationLanes ?? live.automationLanes ?? [],
      modRoutes: state.modRoutes ?? live.modRoutes ?? [],
      auxReturns: state.auxReturns ?? live.auxReturns,
      auxBuses: state.auxBuses ?? live.auxBuses,
      tempoMap: state.tempoMap ?? live.tempoMap,
      meterMap: state.meterMap ?? live.meterMap,
      vcaGroups: state.vcaGroups ?? live.vcaGroups,
      modMacros: state.modMacros ?? live.modMacros,
      modSources: state.modSources ?? live.modSources,
      globalModRoutes: state.globalModRoutes ?? live.globalModRoutes,
      abCompareOriginal: false,
      metronomeEnabled: false,
      dimSolo: state.dimSolo ?? live.dimSolo ?? false,
      monoMaster: state.monoMaster ?? live.monoMaster ?? false,
    };

    const targetSr = options?.sampleRate || this.host.sampleRate || 48000;
    if (tracks.length === 0) {
      const frames = Math.max(1, Math.round(targetSr * (endSec - startSec)));
      return createStereoAudioBuffer(new Float32Array(frames), new Float32Array(frames), targetSr);
    }

    // Hydrate clip audio buffers from clip.buffer, live clip cache, decoded cache, or fetch
    const hydratedBuffers = new Map<string, AudioBuffer>();
    for (const track of tracks) {
      for (const clip of track.clips ?? []) {
        if (clip.muted) continue;
        const key = clip.url || `${track.id}:${clip.id}`;
        if (clip.buffer) {
          hydratedBuffers.set(key, clip.buffer);
          continue;
        }
        const liveBuf = this.clips.getClipAudioBuffer(track.id, clip.id);
        if (liveBuf) {
          hydratedBuffers.set(key, liveBuf);
          continue;
        }
        if (clip.url) {
          if (hydratedBuffers.has(clip.url)) continue;
          const cached = getCachedDecodedAudioBuffer(clip.url);
          if (cached) {
            hydratedBuffers.set(clip.url, cached);
          } else {
            try {
              hydratedBuffers.set(
                clip.url,
                await getDecodedAudioBuffer(clip.url, 'high', { songId: state.songId }),
              );
            } catch (err) {
              console.warn(`[daw-engine] skipped unreachable clip URL during diff render (${clip.url}):`, err);
            }
          }
        }
      }
    }

    // Use resolveAudibleTracks so unmodified ORG stems never double up with unmuted Master,
    // while keeping 'master' included whenever present so Master EQ / Limiter / Mute apply identically to live!
    const { audibleIds } = resolveAudibleTracks(
      sessionOverride,
      { auditionTrackId: null, auditionLayerIds: null },
    );
    const renderTrackIds = tracks
      .filter((t) => t.id === 'master' || audibleIds.has(t.id))
      .map((t) => t.id);

    if (renderTrackIds.length === 0) {
      const frames = Math.max(1, Math.round(targetSr * (endSec - startSec)));
      return createStereoAudioBuffer(new Float32Array(frames), new Float32Array(frames), targetSr);
    }

    const pcm = await this.renderer.renderStatePcm(
      sessionOverride,
      renderTrackIds,
      endSec,
      startSec,
      {
        dry: options?.dry,
        allowSilence: true,
        sampleRate: options?.sampleRate,
        hydratedBuffers,
      },
    );
    return createStereoAudioBuffer(
      pcm.channels[0] ?? new Float32Array(0),
      pcm.channels[1] ?? pcm.channels[0] ?? new Float32Array(0),
      pcm.sampleRate || targetSr,
    );
  }

  /**
   * Renders both `stateA` and `stateB` concurrently through the full 64-bit WASM offline pipeline
   * over the exact same time window and returns sample-accurate `B - A` phase-null delta audio + metrics.
   */
  public async renderPhaseNullDelta(
    stateA: DawBranchState,
    stateB: DawBranchState,
    range?: { start: number; end: number },
    options?: { sampleRate?: number; maxSec?: number },
  ): Promise<PhaseNullDeltaResult> {
    const winA = this.resolveBranchRenderWindow(stateA, range, options?.maxSec);
    const winB = this.resolveBranchRenderWindow(stateB, range, options?.maxSec);
    const sharedRange = range
      ? { start: Math.max(0, range.start), end: Math.max(Math.max(0, range.start) + 0.05, range.end) }
      : {
          start: 0,
          end: Math.max(winA.endSec, winB.endSec),
        };

    const [audioA, audioB] = await Promise.all([
      this.renderBranchState(stateA, sharedRange, options),
      this.renderBranchState(stateB, sharedRange, options),
    ]);

    const sr = audioA.sampleRate || audioB.sampleRate || options?.sampleRate || this.host.sampleRate || 48000;
    const chA = [
      audioA.getChannelData(0),
      audioA.numberOfChannels > 1 ? audioA.getChannelData(1) : audioA.getChannelData(0),
    ];
    const chB = [
      audioB.getChannelData(0),
      audioB.numberOfChannels > 1 ? audioB.getChannelData(1) : audioB.getChannelData(0),
    ];
    const metrics = computePhaseNullMetrics(chA, chB, sr);
    const deltaNull = createStereoAudioBuffer(
      metrics.deltaNull[0],
      metrics.deltaNull[1],
      sr,
    );

    return {
      audioA,
      audioB,
      deltaNull,
      sampleRate: sr,
      startSec: sharedRange.start,
      endSec: sharedRange.end,
      rmsDeltaDb: metrics.rmsDeltaDb,
      peakDeltaDb: metrics.peakDeltaDb,
      lufsDelta: metrics.lufsDelta,
      nullCorrelation: metrics.nullCorrelation,
      audibleDiffSegments: metrics.audibleDiffSegments,
    };
  }

  public extractAudioSection(
    audioUrl: string,
    startTime: number,
    endTime: number,
  ): Promise<{ blobUrl: string; duration: number }> {
    return this.renderer.extractAudioSection(audioUrl, startTime, endTime);
  }

  public encodeWavBlob(
    channels: Float32Array[],
    sampleRate: number,
    numSamples: number,
    floating = false,
  ): Blob {
    return this.renderer.encodeWavBlob(channels, sampleRate, numSamples, floating);
  }

  public setDimSolo(enabled: boolean): void {
    this.host.setDimSolo(enabled);
    this.syncGraph();
  }

  public setRenderQuality(offline: boolean): void {
    this.host.setRenderQuality(offline);
  }

  public setDrumChokeGroup(trackId: string, voice: number, group: number): void {
    this.host.setDrumChokeGroup(trackId, voice, group);
  }

  public setDrumChokeGroups(trackId: string, groups: readonly number[]): void {
    this.host.setDrumChokeGroups(trackId, groups);
  }

  public setTempoMap(nodes: readonly TempoNode[]): void {
    this.host.setTempoMap(nodes);
    this.rescheduleTimedTracks();
  }

  public setMeterMap(nodes: readonly MeterNode[]): void {
    if (nodes.length > 0) {
      this.host.setTimeSignature(nodes[0].num, nodes[0].den);
    }
    this.host.setMeterMap(nodes);
    this.rescheduleTimedTracks();
  }

  public setPlacementGainEnvelope(
    trackId: string,
    clipId: string,
    points: readonly ClipGainPoint[],
  ): void {
    this.host.setPlacementGainEnvelope(trackId, clipId, points);
  }

  public addPlacementFx(trackId: string, clipId: string, slotId: number, kind: DeviceKind): void {
    this.host.addPlacementFx(trackId, clipId, slotId, kind);
  }

  public removePlacementFx(trackId: string, clipId: string, slotId: number): void {
    this.host.removePlacementFx(trackId, clipId, slotId);
  }

  public setPlacementFxParam(
    trackId: string,
    clipId: string,
    slotId: number,
    paramId: number,
    value: number,
  ): void {
    this.host.setPlacementFxParam(trackId, clipId, slotId, paramId, value);
  }

  public clearSamplerZones(trackId: string, deviceId?: string): void {
    this.host.clearSamplerZones(trackId, deviceId);
  }

  public setSamplerZoneRoundRobin(
    trackId: string,
    deviceId: string,
    zoneIdx: number,
    rrGroup: number,
    rrIndex: number,
  ): void {
    this.host.setSamplerZoneRoundRobin(trackId, deviceId, zoneIdx, rrGroup, rrIndex);
  }

  public setSamplerZoneOps(
    trackId: string,
    deviceId: string | undefined,
    zoneIdx: number,
    chokeGroup: number,
    sliceOp: number,
  ): void {
    this.host.setSamplerZoneOps(trackId, deviceId, zoneIdx, chokeGroup, sliceOp);
  }

  public setTrackAbMatch(trackId: string, enabled: boolean): void {
    this.host.setTrackAbMatch(trackId, enabled);
  }

  public pushWclapNoteMod(
    trackId: string,
    deviceId: string,
    paramId: number,
    amount: number,
    opts?: {
      sampleOffset?: number;
      noteId?: number;
      port?: number;
      channel?: number;
      key?: number;
    },
  ): void {
    this.host.pushWclapNoteMod(trackId, deviceId, paramId, amount, opts);
  }

  public editReverbIr(
    trackId: string,
    deviceId: string,
    opts: {
      trimStart?: number;
      trimEnd?: number;
      fadeInMs?: number;
      fadeOutMs?: number;
      reverse?: boolean;
      hpfHz?: number;
      lpfHz?: number;
    },
  ): void {
    this.host.editReverbIr(trackId, deviceId, opts);
  }

  public feedModGesture(id: number, value: number): void {
    this.host.feedModGesture(id, value);
  }

  public addPlacementAnchor(trackId: string, clipId: string, anchor: ClipAnchor): void {
    this.host.addPlacementAnchor(trackId, clipId, anchor);
  }

  public setPlacementAnchors(trackId: string, clipId: string, anchors: readonly ClipAnchor[]): void {
    this.host.setPlacementAnchors(trackId, clipId, anchors);
  }

  public setClipWarpMarkers(
    trackId: string,
    clipId: string,
    markers: ReadonlyArray<{ timelineSec: number; sourceSec: number }>,
    warpMode?: WarpMode | number,
  ): void {
    this.host.setClipWarpMarkers(trackId, clipId, markers, warpMode);
  }

  public setClipWarpMode(
    trackId: string,
    clipId: string,
    warpMode: WarpMode | number,
  ): void {
    this.host.setClipWarpMode(trackId, clipId, warpMode);
  }

  public getScopeSamples(): {
    left: Float32Array;
    right: Float32Array;
    interleaved: Float32Array;
    offset: number;
  } {
    return this.host.getScopeSamples();
  }

  public streamOpfsClipToHost(
    trackId: string,
    clipId: string,
    opfsKey: string,
    chunkBytes?: number,
  ): Promise<AudioBuffer | null> {
    return this.clips.streamOpfsClipToHost(trackId, clipId, opfsKey, chunkBytes);
  }

  public async persistAssetToCas(
    songId: string,
    source: string | Uint8Array | ArrayBuffer,
    contentType = 'audio/wav',
    chunkSize = CAS_CHUNK_BYTES,
  ): Promise<CasAssetManifest> {
    if (typeof source === 'string') {
      return uploadOpfsAssetToCas(songId, source, contentType, chunkSize);
    }
    return uploadChunkedAsset(songId, source, contentType, chunkSize);
  }

  public checkStoredCasChunks(hashes: readonly string[], songId?: string): Promise<Record<string, boolean>> {
    return checkCasChunks(hashes, songId);
  }

  public hydrateAssetFromCas(hash: string, songId?: string): Promise<ArrayBuffer> {
    return fetchCasChunk(hash, songId);
  }

  public setAuxBus(auxIdx: number, trackId: string | null): void {
    this.host.setAuxBus(auxIdx, trackId);
  }

  public syncAuxBuses(auxBuses: Readonly<Record<number, string>>): void {
    for (let idx = 2; idx < 16; idx++) {
      const targetId = auxBuses[idx] ?? null;
      this.host.setAuxBus(idx, targetId);
    }
  }

  public setTrackSend(trackId: string, send: SendSlot): void {
    this.host.setTrackSend(trackId, send);
  }

  public setTrackVca(trackId: string, vcaIdx: number | null): void {
    this.host.setTrackVca(trackId, vcaIdx);
  }

  public setVcaGain(vcaIdx: number, gain: number): void {
    this.host.setVcaGain(vcaIdx, gain);
  }

  public setVcaMute(vcaIdx: number, muted: boolean): void {
    this.host.setVcaMute(vcaIdx, muted);
  }

  public setVcaSolo(vcaIdx: number, solo: boolean): void {
    this.host.setVcaSolo(vcaIdx, solo);
  }

  public syncVcaGroups(groups: readonly VcaStrip[]): void {
    for (const g of groups) {
      this.host.setVcaGain(g.index, g.gain);
      this.host.setVcaMute(g.index, Boolean(g.muted));
      this.host.setVcaSolo(g.index, Boolean(g.solo));
    }
  }

  public loadReverbIr(
    trackId: string,
    deviceId: string,
    buffer: AudioBuffer | Float32Array[],
    sampleRate?: number,
  ): void {
    this.host.loadReverbIr(trackId, deviceId, buffer, sampleRate);
  }

  public clearReverbIr(trackId: string, deviceId: string): void {
    this.host.clearReverbIr(trackId, deviceId);
  }

  public setTrackSoloSafe(trackId: string, enabled: boolean): void {
    this.host.setTrackSoloSafe(trackId, enabled);
  }

  public setMonitorState(state: Partial<ControlRoomState>): void {
    this.host.setMonitorState(state);
  }

  public setMonitorCalBand(band: number, freq: number, gainDb: number, q: number): void {
    this.host.setMonitorCalBand(band, freq, gainDb, q);
  }

  public setMonitorTalkbackDim(enabled: boolean): void {
    this.host.setMonitorTalkbackDim(enabled);
  }

  public setMonitorMute(muted: boolean): void {
    this.host.setMonitorMute(muted);
  }

  public clearGlobalMods(): void {
    this.host.clearGlobalMods();
  }

  public setGlobalModSource(src: GlobalModSource): void {
    this.host.setGlobalModSource(src);
  }

  public addGlobalModRoute(route: GlobalModRoute, deviceKind?: DeviceKind): void {
    this.host.addGlobalModRoute(route, deviceKind);
  }

  public setModMacro(id: number, value: number): void {
    this.host.setModMacro(id, value);
  }

  public syncGlobalMods(
    macros: readonly number[],
    sources: readonly GlobalModSource[],
    routes: readonly GlobalModRoute[],
    tracks?: readonly DAWTrack[],
  ): void {
    this.host.clearGlobalMods();
    for (let i = 0; i < Math.min(4, macros.length); i++) {
      this.host.setModMacro(i, macros[i]);
    }
    for (const src of sources) {
      if (src.kind === 'macro') {
        this.host.setModMacro(src.id, src.p0);
      } else {
        this.host.setGlobalModSource(src);
      }
    }
    const allTracks = tracks ?? this.context.session.getState().tracks;
    for (const route of routes) {
      const targetTrack = allTracks.find((t) => t.id === route.targetTrackId);
      const targetDev = (targetTrack?.devices ?? []).find((d) => d.id === route.targetDeviceId);
      this.host.addGlobalModRoute(route, route.deviceKind ?? targetDev?.kind);
    }
  }

  public setBounceDither(
    bitDepth: 0 | 16 | 24,
    shape: 'tpdf' | 'shaped' | 'none' = 'tpdf',
    maxTailSec = 0,
  ): void {
    this.host.setBounceDither(bitDepth, shape, maxTailSec);
  }

  public analyzePitchBlobs(clipKey: string): Promise<PitchBlob[]> {
    return this.host.analyzePitchBlobs(clipKey);
  }

  public setPitchBlobs(
    trackId: string,
    deviceId: string,
    blobs: readonly PitchBlob[],
  ): Promise<boolean> {
    return this.host.setPitchBlobs(trackId, deviceId, blobs);
  }

  public resynthPitchBlobs(
    srcClipKey: string,
    dstClipKey: string,
    blobs: readonly PitchBlob[],
  ): Promise<boolean> {
    return this.host.resynthPitchBlobs(srcClipKey, dstClipKey, blobs);
  }

  public alignPhase(
    refClipKey: string,
    tgtClipKey: string,
    maxLagSec = 0.05,
  ): Promise<{ delaySamples: number; correlation: number; invertPolarity: boolean }> {
    return this.host.alignPhase(refClipKey, tgtClipKey, maxLagSec);
  }

  public alignVocalDtw(
    refClipKey: string,
    tgtClipKey: string,
    opts?: { tightness?: number; applyTrackId?: string; applyClipId?: string },
  ): Promise<Array<{ sourceSec: number; targetSec: number }>> {
    return this.host.alignVocalDtw(refClipKey, tgtClipKey, opts);
  }

  public applyVocalAlign(trackId: string, clipId: string): void {
    this.host.applyVocalAlign(trackId, clipId);
  }

  public clearTrackSources(trackId: string): void {
    this.clips.clearTrackClips(trackId);
    this.synths.clearTrackSchedules(trackId);
  }

  public disposeTrack(trackId: string): void {
    wclapHost.destroyTrack(trackId);
    this.clearTrackSources(trackId);
    this.clips.clearTrackSigs(trackId);
    this.graph.disposeTrackNodes(trackId, () => this.sections.disposeSectionNodes());
  }

  /**
   * Zero-leak teardown: stops playback, resets WASM linear memory and init state,
   * suspends AudioContext, and releases the unified audio bus.
   * Preserves bounded immutable URL-keyed audio/peak/pyramid caches across same-song remounts
   * unless `clearImmutableCaches` is explicitly requested.
   */
  public resetProject(clearImmutableCaches = false): void {
    this.context.project++;
    this.context.isInitialized = false;
    this.pauseTransport();
    this.stopAuditionTake();
    this.stopAuditionBuffer();
    if (this.recordingShared) {
      if (this.recordingShared.countInTimer !== null) {
        clearTimeout(this.recordingShared.countInTimer);
      }
      this.recordingShared.unsubscribe();
      this.recordingShared = null;
      this.recordings.clear();
      this.host.setCaptureActive(false);
    } else if (this.recordings.size > 0) {
      this.recordings.clear();
      this.host.setCaptureActive(false);
    }
    this.sections.disposeSectionNodes();
    this.clips.reset(clearImmutableCaches);
    this.synths.reset();
    if (clearImmutableCaches) {
      clearPeakMemoryCaches();
      clearWavePyramids();
    }

    for (const id of [...this.graph.trackNodes.keys()]) {
      this.disposeTrack(id);
    }
    wclapHost.destroyAll();

    this.context.pendingSeekSeconds = 0;
    this.context.hasExplicitSeek = false;
    this.audition.reset();
    this.setLoop(false);
    this.host.reset();
    void this.host.suspendAudio();
    bus.release('daw');
  }
}

export const dawEngine = new Engine();

export function commitRetrospectiveAudio(
  trackId?: string,
  seconds = 60,
): Promise<RecordedTake | null> {
  return dawEngine.commitRetrospectiveAudio(trackId, seconds);
}
