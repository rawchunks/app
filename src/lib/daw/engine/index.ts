import * as Tone from 'tone';
import type { DAWTrack, DSPFxConfig, SectionEditRegion, WaveSculptState } from '../types';
import { computeMakeupGain, resolveOffset } from '../../audio/measure';
import { bus } from '../../bus';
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
import { SynthController } from './synths';
import { ClipController } from './clips';
import { AuditionController } from './audition';
import { RenderController } from './render';

export type { Session, SessionState, AuditionBounds, TrackAudioNodes };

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
  public readonly graph: TrackGraph;
  public readonly sections: SectionController;
  public readonly synths: SynthController;
  public readonly clips: ClipController;
  public readonly audition: AuditionController;
  public readonly renderer: RenderController;
  private readonly transportHooks: TransportHooks;

  constructor(offline = false, commitMode = false, session: Session = EMPTY_SESSION) {
    this.context = new EngineContext(offline, commitMode, session);
    this.graph = new TrackGraph(this.context);
    this.sections = new SectionController(this.context, this.graph);
    this.synths = new SynthController(this.context, {
      getTrackNodes: (id) => this.graph.getTrackNodes(id),
      hasTrackNodes: (id) => this.graph.hasTrackNodes(id),
      getOrCreateTrackNodes: (t) => this.graph.getOrCreateTrackNodes(t),
      syncTrackFxChain: (nodes, fx, force) => this.graph.syncTrackFxChain(nodes as any, fx, force),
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
    };

    if (!offline) {
      bus.registerDaw(() => {
        this.pauseTransport();
      });
    }
  }

  public connectSession(session: Session): void {
    this.context.connectSession(session);
  }

  public async resumeAudioContext(): Promise<void> {
    return this.context.resumeAudioContext();
  }

  public async init(): Promise<void> {
    if (this.context.isInitialized) {
      await this.context.resumeAudioContext();
      return;
    }
    await this.context.resumeAudioContext();
    this.context.ensureMasterBus();
    this.context.isInitialized = true;

    const transport = Tone.getTransport();
    if (this.context.pendingBpm > 0 && transport.bpm) {
      transport.bpm.value = this.context.pendingBpm;
    }
    transport.loop = this.context.loopEnabled;
    transport.loopStart = this.context.loopStart;
    transport.loopEnd = this.context.loopEnd;
    if (this.context.pendingSeekSeconds > 0) {
      transport.seconds = this.context.pendingSeekSeconds;
    }

    const state = this.context.session.getState();
    for (const t of state.tracks) {
      if (t.fx) {
        this.updateTrackFx(t.id, t.fx);
      }
    }
    this.updateTrackMixer('master');
    this.syncSectionEdits(state.sectionEdits);
    this.clips.attachAllDecodedPlayers();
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

  public playNote(pitch: string, duration = '8n', velocity = 0.8, trackId?: string): Promise<void> {
    return this.synths.playNote(pitch, duration, velocity, trackId);
  }

  public triggerNote(trackId: string, pitch: string, duration = '8n', velocity = 0.8): Promise<void> {
    return this.synths.triggerNote(trackId, pitch, duration, velocity);
  }

  public triggerDrumStep(instrument: string, time?: number, velocity = 0.8, trackId?: string): Promise<void> {
    return this.synths.triggerDrumStep(instrument, time, velocity, trackId);
  }

  public triggerDrum(trackIdOrVoice: string, voiceOrVelocity?: string | number, maybeVelocity?: number): void {
    this.synths.triggerDrum(trackIdOrVoice, voiceOrVelocity, maybeVelocity);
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

  public clearTrackSources(trackId: string, transport?: ReturnType<typeof Tone.getTransport>): void {
    this.clips.clearTrackClips(trackId);
    this.synths.clearTrackSchedules(trackId, transport);
  }

  public disposeTrack(trackId: string, transport?: ReturnType<typeof Tone.getTransport>): void {
    this.clearTrackSources(trackId, transport);
    this.clips.clearTrackSigs(trackId);
    this.graph.disposeTrackNodes(trackId, () => this.sections.disposeSectionNodes(transport));
  }

  /**
   * Resets DAW Engine state for a clean project switch or editor re-entry.
   * Disposes all track graphs (including master) so the next project starts from clean unity defaults.
   */
  public resetProject(): void {
    this.context.project++;
    this.pauseTransport();
    this.stopAuditionTake();
    this.sections.disposeSectionNodes();
    this.graph.clearAllReverbTimers();
    this.clips.reset();

    for (const id of [...this.graph.trackNodes.keys()]) {
      this.disposeTrack(id);
    }

    this.context.pendingSeekSeconds = 0;
    if (this.context.isToneReady) {
      const transport = Tone.getTransport?.();
      transport?.stop?.();
      if (transport) transport.seconds = 0;
      if (Tone.getDestination?.()) {
        Tone.getDestination().mute = false;
      }
    }

    this.audition.reset();
    this.setLoop(false);
  }
}

export const dawEngine = new Engine();
