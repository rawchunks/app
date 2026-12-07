import type {
  AutomationLane,
  Bus,
  DAWTrack,
  Device,
  DSPFxConfig,
  MasterEq,
  SectionEditRegion,
  Spatial,
  Telemetry,
  WaveSculptState,
} from '../types';
import { computeMakeupGain, resolveOffset } from '../../audio/measure';
import { clearPeakMemoryCaches } from '../../audio/peaks';
import { clearWavePyramids } from '../render/wave';
import { bus } from '../../bus';
import type { DspHost } from '../host';
import {
  EMPTY_SESSION,
  EngineContext,
  type AuditionBounds,
  type Session,
  type SessionState,
  type TransportHooks,
} from './context';
import { TrackGraph, type TrackAudioNodes } from './graph';
import { SectionController } from './sections';
import { SynthController, type SamplerAuditionOptions } from './synths';
import { ClipController } from './clips';
import { AuditionController } from './audition';
import { RenderController } from './render';

export type { Session, SessionState, AuditionBounds, TrackAudioNodes, SamplerAuditionOptions };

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
      startTransport: (preserve) => this.startTransport(preserve),
      pauseTransport: () => this.pauseTransport(),
      seek: (sec) => this.seek(sec),
      setLoop: (loop, start, end) => this.setLoop(loop, start, end),
      startTimeTracker: () => this.context.startTimeTracker(this.transportHooks),
      stopTimeTracker: () => this.context.stopTimeTracker(this.transportHooks),
      updateTrackMixer: (trackId) => this.updateTrackMixer(trackId),
      syncOriginals: () => this.syncOriginals(),
      loadClip: (trackId, clipId, url, startTime, offset, duration) =>
        this.loadClip(trackId, clipId, url, startTime, offset, duration),
      isClipLoading: (key) => this.clips.loading.has(key),
    });
    this.renderer = new RenderController(this.context, () => this.pauseTransport());

    this.transportHooks = {
      init: () => this.init(),
      stopAuditionTake: (restoreMixer) => this.audition.stopAuditionTake(restoreMixer),
      cancelAuditionReady: () => this.audition.cancelAuditionReady(),
      pauseAuditionTake: (resetTime) => this.audition.pauseTake(resetTime),
      isTakeRunning: () => this.audition.isTakeRunning(),
      getTakeTime: () => this.audition.getTakeTime(),
      seekTake: (sec) => this.audition.seekTake(sec),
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
      this.clips.reuploadAllClipsToHost();
      return;
    }
    if (this.initInFlight) {
      return this.initInFlight;
    }

    this.initInFlight = (async () => {
      await this.host.init();
      await this.context.resumeAudioContext();
      this.context.isInitialized = true;

      this.host.setBpm(this.context.pendingBpm);
      this.host.setLoop(this.context.loopEnabled, this.context.loopStart, this.context.loopEnd);
      if (this.context.pendingSeekSeconds > 0) {
        this.host.setTransport('seek', this.context.pendingSeekSeconds);
      }

      const state = this.context.session.getState();
      for (const t of state.tracks) {
        this.graph.getOrCreateTrackNodes(t);
        if (t.fx) this.updateTrackFx(t.id, t.fx);
        this.updateTrackDevices(t.id, t.devices ?? []);
        if (t.bus) this.updateTrackBus(t.id, t.bus);
        if (t.spatial) this.updateTrackSpatial(t.id, t.spatial);
        this.updateTrackMixer(
          t.id,
          t.mixer ?? { volume: t.volume, pan: t.pan, muted: t.muted, solo: t.solo },
        );
        if (
          t.type === 'pianoroll' ||
          t.type === 'sequencer' ||
          t.type === 'strudel' ||
          (Boolean(t.activeVersionId) && t.sequencerVoices !== undefined)
        ) {
          this.scheduleTrack(t);
        }
      }
      if (state.masterEq) {
        this.host.setMasterEq(state.masterEq);
      }
      if (Array.isArray(state.automationLanes)) {
        for (const lane of state.automationLanes) {
          this.host.setAutomationLane(lane);
        }
      }
      this.updateTrackMixer('master');
      this.syncSectionEdits(state.sectionEdits);
      this.clips.reuploadAllClipsToHost();
    })().finally(() => {
      this.initInFlight = null;
    });

    return this.initInFlight;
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

  public setTimeSignature(num: number, den: number): void {
    this.host.setTimeSignature(num, den);
  }

  public setLoop(loop: boolean, start = 0, end = 30): void {
    this.context.setLoop(loop, start, end, (l, s, e) => this.audition.syncWithLoop(l, s, e));
  }

  public getCurrentTime(): number {
    return this.context.getCurrentTime(this.audition.getTakeTime());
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
  }

  public updateTrackBus(trackId: string, partial: Partial<Bus>): void {
    this.graph.updateTrackBus(trackId, partial);
  }

  public updateTrackSpatial(trackId: string, partial: Partial<Spatial>): void {
    this.graph.updateTrackSpatial(trackId, partial);
  }

  public setMasterEq(eq: MasterEq): void {
    this.host.setMasterEq(eq);
  }

  public setAutomationLane(lane: AutomationLane): void {
    this.host.setAutomationLane(lane);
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

  public auditionTrack(trackId: string, startSec?: number, endSec?: number): void {
    this.audition.auditionTrack(trackId, startSec, endSec);
  }

  public level(trackId: string): number {
    return this.sections.level(trackId, this.getCurrentTime());
  }

  public render(trackIds: string[], duration: number, commit = false, startTime = 0): Promise<Blob> {
    return this.renderer.render(trackIds, duration, commit, startTime);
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

  public clearTrackSources(trackId: string): void {
    this.clips.clearTrackClips(trackId);
    this.synths.clearTrackSchedules(trackId);
  }

  public disposeTrack(trackId: string): void {
    this.clearTrackSources(trackId);
    this.clips.clearTrackSigs(trackId);
    this.graph.disposeTrackNodes(trackId, () => this.sections.disposeSectionNodes());
  }

  /**
   * Zero-leak teardown: stops playback, clears audio/peak/pyramid caches, resets WASM linear memory,
   * suspends AudioContext, and releases the unified audio bus.
   */
  public resetProject(): void {
    this.context.project++;
    this.pauseTransport();
    this.stopAuditionTake();
    this.sections.disposeSectionNodes();
    this.clips.reset();
    this.synths.reset();
    clearPeakMemoryCaches();
    clearWavePyramids();

    for (const id of [...this.graph.trackNodes.keys()]) {
      this.disposeTrack(id);
    }

    this.context.pendingSeekSeconds = 0;
    this.audition.reset();
    this.setLoop(false);
    this.host.reset();
    void this.host.suspendAudio();
    bus.release('daw');
  }
}

export const dawEngine = new Engine();
