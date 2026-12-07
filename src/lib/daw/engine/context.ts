if (typeof window !== 'undefined') {
  (window as any).TONE_SILENCE_LOGGING = true;
}

import * as Tone from 'tone';
import type { DAWTrack, SectionEditRegion, Take } from '../types';
import { masterArrangement } from '../takes';
import { bus } from '../../bus';

export interface SessionState {
  tracks: DAWTrack[];
  takes: Take[];
  duration: number;
  bpm: number;
  originals: { start: number; end: number }[];
  sectionEdits: SectionEditRegion[];
  selectedTrackId: string;
}

export interface Session {
  getState(): SessionState;
  setPlaying(playing: boolean): void;
  setAuditionId(id: string | null): void;
  setSequencerStep(trackId: string, step: number): void;
}

export const EMPTY_SESSION: Session = {
  getState: () => ({
    tracks: [],
    takes: [],
    duration: 60,
    bpm: 120,
    originals: [],
    sectionEdits: [],
    selectedTrackId: 'master',
  }),
  setPlaying: () => {},
  setAuditionId: () => {},
  setSequencerStep: () => {},
};

export interface AuditionBounds {
  auditionTrackId: string | null;
  auditionLayerIds: string[] | null;
  isAuditionLooping: boolean;
  auditionStart: number | null;
  auditionEnd: number | null;
}

export interface TransportHooks {
  init: () => Promise<void>;
  stopAuditionTake: (restoreMixer?: boolean) => void;
  cancelAuditionReady: () => void;
  pauseAuditionTake: (resetTime?: boolean) => void;
  isTakeRunning: () => boolean;
  getTakeTime: () => number | null;
  seekTake: (seconds: number) => void;
  getAuditionBounds: () => AuditionBounds;
  clearAuditionBounds: () => void;
  syncAuditionWithLoop: (loop: boolean, start: number | null, end: number | null) => void;
  onSeekOutsideAudition: (target: number, loopEnabled: boolean) => void;
  onAuditionEndReached: (isTakeRunning: boolean) => void;
  getAudibleLoadingPromises: () => Promise<void>[];
  scheduleAllTracks: () => void;
  updateMasterMixer: () => void;
  syncOriginals: () => void;
  syncSectionEdits: () => void;
  applySectionGateAtTime: (seconds: number) => void;
}

export class EngineContext {
  public isInitialized = false;
  public masterCompressor: Tone.Compressor | null = null;
  public masterLimiter: Tone.Limiter | null = null;
  public commitUnityBus: Tone.Gain | null = null;
  public targetTransportState: 'started' | 'stopped' | 'paused' = 'stopped';
  public onStepCallback: ((step: number) => void) | null = null;
  public onTimeCallback: ((seconds: number) => void) | null = null;
  public timeUpdateTimer: number | null = null;
  public loopEnabled = false;
  public loopStart = 0;
  public loopEnd = 30;
  public pendingSeekSeconds = 0;
  public pendingBpm = 120;
  public transportStartId = 0;
  public project = 0;
  public session: Session;

  constructor(
    public readonly offline = false,
    public readonly commitMode = false,
    session: Session = EMPTY_SESSION,
  ) {
    this.session = session;
  }

  public connectSession(session: Session): void {
    this.session = session;
  }

  public get isToneReady(): boolean {
    if (typeof window === 'undefined' || typeof globalThis.AudioContext === 'undefined') {
      return false;
    }
    return this.isInitialized || this.offline || typeof OfflineAudioContext === 'undefined';
  }

  public ensureMasterBus(): Tone.ToneAudioNode {
    if (this.commitMode) {
      if (!this.commitUnityBus) {
        this.commitUnityBus = new Tone.Gain(1).toDestination();
      }
      return this.commitUnityBus;
    }
    if (!this.masterCompressor) {
      this.masterCompressor = new Tone.Compressor({
        threshold: -12,
        ratio: 3,
        attack: 0.003,
        release: 0.25,
      });
      this.masterLimiter = new Tone.Limiter(-0.5);
      this.masterCompressor.connect(this.masterLimiter);
      this.masterLimiter.toDestination();
    }
    return this.masterCompressor;
  }

  public disposeMasterBus(): void {
    this.masterCompressor?.dispose();
    this.masterLimiter?.dispose();
    this.commitUnityBus?.dispose();
    this.masterCompressor = null;
    this.masterLimiter = null;
    this.commitUnityBus = null;
  }

  public async resumeAudioContext(): Promise<void> {
    if (typeof window === 'undefined') return;
    try {
      const ctx = Tone.getContext();
      if (ctx.state !== 'running') {
        await Tone.start();
        await ctx.resume();
      }
    } catch (err) {
      console.warn('AudioContext resume error:', err);
    }
  }

  public setStepCallback(cb: (step: number) => void): void {
    this.onStepCallback = cb;
  }

  public setTimeCallback(cb: (seconds: number) => void): void {
    this.onTimeCallback = cb;
  }

  public setBpm(bpm: number): void {
    this.pendingBpm = bpm;
    if (!this.isToneReady) return;
    if (Tone.getTransport()?.bpm?.rampTo) {
      Tone.getTransport().bpm.rampTo(bpm, 0.05);
    } else if (Tone.getTransport()?.bpm) {
      Tone.getTransport().bpm.value = bpm;
    }
  }

  public setLoop(loop: boolean, start = 0, end = 30, onLoopSync?: (loop: boolean, start: number | null, end: number | null) => void): void {
    this.loopEnabled = loop;
    this.loopStart = start;
    this.loopEnd = end;
    if (this.isToneReady) {
      Tone.getTransport().loop = loop;
      Tone.getTransport().loopStart = start;
      Tone.getTransport().loopEnd = end;
    }
    onLoopSync?.(loop, loop ? start : null, loop ? end : null);
  }

  public getCurrentTime(takeTime: number | null): number {
    if (takeTime !== null) return takeTime;
    if (!this.isToneReady) return this.pendingSeekSeconds;
    return Tone.getTransport().seconds;
  }

  public computeArrangementEnd(): number {
    const state = this.session.getState();
    const master = state.tracks.find((track) => track.id === 'master');
    const extendClips = state.tracks
      .filter((track) => track.activeTakeId && !track.muted && track.mounted !== false && (state.takes ?? []).some((t) => t.id === track.activeTakeId && t.task === 'extend'))
      .flatMap((track) => track.clips.map((clip) => ({ startTime: clip.startTime, duration: clip.duration })));
    const masterEnd = masterArrangement(state.duration, extendClips, master?.clips).duration;
    return Math.max(
      masterEnd,
      ...state.tracks
        .filter((track) => !track.muted && track.mounted !== false)
        .flatMap((track) => track.clips.map((clip) => clip.startTime + clip.duration)),
    );
  }

  public startTimeTracker(hooks: TransportHooks): void {
    if (this.timeUpdateTimer !== null) clearInterval(this.timeUpdateTimer);

    const trackerStartTime = Date.now();

    this.timeUpdateTimer = window.setInterval(() => {
      const isToneRunning = this.isToneReady && Tone.getTransport().state === 'started';
      const isTakeRunning = hooks.isTakeRunning();

      if (isToneRunning || isTakeRunning) {
        const takeTime = hooks.getTakeTime();
        const sec = isTakeRunning && takeTime !== null
          ? takeTime
          : (this.isToneReady ? Tone.getTransport().seconds : this.pendingSeekSeconds);

        if (this.onTimeCallback) {
          this.onTimeCallback(sec);
        }

        const end = this.computeArrangementEnd();
        const isLooping = this.isToneReady ? Tone.getTransport().loop : this.loopEnabled;
        if (!isTakeRunning && !isLooping && end > 0 && sec >= end) {
          this.stopTransport(hooks);
          return;
        }

        const bounds = hooks.getAuditionBounds();
        if (bounds.auditionEnd !== null && Date.now() - trackerStartTime > 150) {
          if (bounds.auditionStart !== null && sec < bounds.auditionStart - 0.25) {
            return;
          }
          if (sec >= bounds.auditionEnd) {
            hooks.onAuditionEndReached(isTakeRunning);
          }
        }
      }
    }, 25);
  }

  public stopTimeTracker(hooks?: TransportHooks): void {
    hooks?.clearAuditionBounds();
    if (this.timeUpdateTimer !== null) {
      clearInterval(this.timeUpdateTimer);
      this.timeUpdateTimer = null;
    }
  }

  public async startTransport(hooks: TransportHooks, preserveAudition = false): Promise<void> {
    const project = this.project;
    const startId = ++this.transportStartId;
    hooks.stopAuditionTake(!preserveAudition);
    hooks.syncAuditionWithLoop(
      this.loopEnabled,
      this.loopEnabled ? this.loopStart : null,
      this.loopEnabled ? this.loopEnd : null,
    );
    this.targetTransportState = 'started';
    await this.resumeAudioContext();
    await hooks.init();
    if (project !== this.project || startId !== this.transportStartId || this.targetTransportState !== 'started') {
      if (project === this.project && this.isToneReady && Tone.getTransport().state === 'started') {
        this.session.setPlaying(true);
        if (this.timeUpdateTimer === null) this.startTimeTracker(hooks);
      }
      return;
    }

    const transport = Tone.getTransport();
    const loopStartSec = transport.loop
      ? (typeof Tone.Time === 'function' ? Tone.Time(transport.loopStart).toSeconds() : Number(transport.loopStart) || 0)
      : null;
    const loopEndSec = transport.loop
      ? (typeof Tone.Time === 'function' ? Tone.Time(transport.loopEnd).toSeconds() : Number(transport.loopEnd) || 0)
      : null;
    hooks.syncAuditionWithLoop(transport.loop, loopStartSec, loopEndSec);

    const waited = new Set<Promise<void>>();
    let pending = hooks.getAudibleLoadingPromises();
    while (pending.length) {
      pending.forEach((load) => waited.add(load));
      await Promise.all(pending);
      if (project !== this.project || startId !== this.transportStartId || this.targetTransportState !== 'started') {
        if (project === this.project && this.isToneReady && Tone.getTransport().state === 'started') {
          this.session.setPlaying(true);
          if (this.timeUpdateTimer === null) this.startTimeTracker(hooks);
        }
        return;
      }
      pending = hooks.getAudibleLoadingPromises().filter((load) => !waited.has(load));
    }

    bus.request('daw');
    this.session.setPlaying(true);
    hooks.scheduleAllTracks();
    hooks.updateMasterMixer();
    hooks.syncOriginals();
    hooks.syncSectionEdits();

    if (Tone.getTransport().state !== 'started') {
      Tone.getTransport().start();
    } else if (waited.size > 0) {
      Tone.getTransport().seconds = Tone.getTransport().seconds;
    }

    this.startTimeTracker(hooks);
  }

  public pauseTransport(hooks: TransportHooks): void {
    hooks.cancelAuditionReady();
    this.targetTransportState = 'paused';
    if (this.isToneReady && Tone.getTransport().state === 'started') {
      Tone.getTransport().pause();
    }
    hooks.pauseAuditionTake(false);
    this.stopTimeTracker(hooks);
    bus.release('daw');
    this.session.setPlaying(false);
  }

  public stopTransport(hooks: TransportHooks): void {
    hooks.cancelAuditionReady();
    this.targetTransportState = 'stopped';
    this.pendingSeekSeconds = 0;
    if (this.isToneReady) {
      Tone.getTransport().stop();
      Tone.getTransport().seconds = 0;
    }
    hooks.pauseAuditionTake(true);
    this.stopTimeTracker(hooks);
    bus.release('daw');
    this.session.setPlaying(false);
    if (this.onTimeCallback) this.onTimeCallback(0);
  }

  public seek(hooks: TransportHooks, seconds: number): void {
    if (isNaN(seconds)) return;
    const target = Math.max(0, seconds);
    this.pendingSeekSeconds = target;

    hooks.onSeekOutsideAudition(target, this.loopEnabled);

    if (this.isToneReady) {
      Tone.getTransport().seconds = target;
      hooks.syncOriginals();
      hooks.applySectionGateAtTime(target);
    }

    hooks.seekTake(target);

    if (this.onTimeCallback) this.onTimeCallback(target);
  }
}
