import type {
  AutomationLane,
  AuxReturns,
  ClipCasManifest,
  ControlRoomState,
  DAWClip,
  DAWTrack,
  GlobalModRoute,
  GlobalModSource,
  Marker,
  MeterNode,
  ModRoute,
  SectionEditRegion,
  Take,
  TempoNode,
  VcaStrip,
} from '../types';
import { masterArrangement } from '../takes';
import { bus } from '../../bus';
import { DspHost, dspHost } from '../host';

export interface SessionState {
  songId?: string;
  tracks: DAWTrack[];
  takes: Take[];
  duration: number;
  bpm: number;
  timeSignature?: [number, number];
  originals: { start: number; end: number }[];
  sectionEdits: SectionEditRegion[];
  selectedTrackId: string;
  automationLanes?: AutomationLane[];
  modRoutes?: ModRoute[];
  auxReturns?: AuxReturns;
  auxBuses?: Record<number, string>;
  tempoMap?: TempoNode[];
  meterMap?: MeterNode[];
  markers?: Marker[];
  vcaGroups?: VcaStrip[];
  modMacros?: [number, number, number, number];
  modSources?: GlobalModSource[];
  globalModRoutes?: GlobalModRoute[];
  abCompareOriginal?: boolean;
  metronomeEnabled?: boolean;
  dimSolo?: boolean;
  monoMaster?: boolean;
  controlRoom?: ControlRoomState;
}

/**
 * Feature-detects Chrome 153+ `AudioContext({ renderSizeHint })` support and returns
 * low-latency options (`renderSizeHint: 64`) when armed for live recording.
 */
export function buildAudioContextOptions(armedForLiveRecording: boolean): AudioContextOptions & {
  renderSizeHint?: number | string;
} {
  const opts: AudioContextOptions & { renderSizeHint?: number | string } = {
    latencyHint: 'interactive',
  };
  if (armedForLiveRecording) {
    opts.renderSizeHint = 64;
  }
  return opts;
}

export interface Session {
  getState(): SessionState;
  setPlaying(playing: boolean): void;
  setAuditionId(id: string | null): void;
  setSequencerStep(trackId: string, step: number): void;
  commitRecordedClip?: (
    trackId: string,
    clip: DAWClip,
    opts?: { overdub?: boolean },
  ) => { overdubLaneId?: string } | void;
  attachClipCasManifest?: (
    trackId: string,
    clipId: string,
    manifest: ClipCasManifest,
  ) => void;
  armTrack?: (trackId: string, armed: boolean) => void;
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
  getAuditionBounds: () => AuditionBounds;
  clearAuditionBounds: () => void;
  syncAuditionWithLoop: (loop: boolean, start: number | null, end: number | null) => void;
  onSeekOutsideAudition: (target: number, loopEnabled: boolean) => void;
  onAuditionEndReached: (isTakeRunning: boolean) => void;
  getAudibleLoadingPromises: () => Promise<void>[];
  reuploadAudibleClips?: () => void;
  stopAuditionPattern?: () => void;
  scheduleAllTracks: () => void;
  updateMasterMixer: () => void;
  syncOriginals: () => void;
  syncSectionEdits: () => void;
  applySectionGateAtTime: (seconds: number) => void;
  onTransportTick?: (seconds: number) => void;
}

export class EngineContext {
  public isInitialized = false;
  public readonly host: DspHost;
  public targetTransportState: 'started' | 'stopped' | 'paused' = 'stopped';
  public onStepCallback: ((step: number) => void) | null = null;
  public onTimeCallback: ((seconds: number) => void) | null = null;
  public timeUpdateTimer: ReturnType<typeof setInterval> | null = null;
  public loopEnabled = false;
  public loopStart = 0;
  public loopEnd = 30;
  public pendingSeekSeconds = 0;
  public hasExplicitSeek = false;
  public pendingBpm = 120;
  public transportOpSeq = 0;
  public project = 0;
  public session: Session;
  private cachedEndTracks: DAWTrack[] | null = null;
  private cachedEndTakes: Take[] | null = null;
  private cachedEndDuration = -1;
  private cachedArrangementEnd = 0;

  constructor(
    public readonly offline = false,
    public readonly commitMode = false,
    session: Session = EMPTY_SESSION,
    host?: DspHost,
  ) {
    this.session = session;
    this.host = host ?? (offline ? new DspHost() : dspHost);
  }

  public connectSession(session: Session): void {
    this.session = session;
  }

  public get isEngineReady(): boolean {
    return this.isInitialized || this.offline || this.host.isReady;
  }

  public async resumeAudioContext(): Promise<void> {
    if (this.offline) return;
    await this.host.resumeAudio();
  }

  public async suspendAudioContext(): Promise<void> {
    if (this.offline) return;
    await this.host.suspendAudio();
  }

  /**
   * Requests Chrome 153+ `renderSizeHint: 64` low-latency audio rendering when any track
   * is armed for live recording (safely ignored on browsers without `renderSizeHint`).
   */
  public setLiveRecordingArmed(armed: boolean): void {
    if (this.offline) return;
    const opts = buildAudioContextOptions(armed);
    this.host.setLowLatencyHint(Boolean(opts.renderSizeHint === 64));
  }

  public setStepCallback(cb: (step: number) => void): void {
    this.onStepCallback = cb;
  }

  public setTimeCallback(cb: (seconds: number) => void): void {
    this.onTimeCallback = cb;
  }

  public setBpm(bpm: number): void {
    const safe = Math.max(20, Math.min(360, Number.isFinite(bpm) ? bpm : 120));
    this.pendingBpm = safe;
    this.host.setBpm(safe);
  }

  public setLoop(
    loop: boolean,
    start = 0,
    end = 30,
    onLoopSync?: (loop: boolean, start: number | null, end: number | null) => void,
  ): void {
    this.loopEnabled = loop;
    this.loopStart = Math.max(0, start);
    this.loopEnd = Math.max(this.loopStart, end);
    this.host.setLoop(this.loopEnabled, this.loopStart, this.loopEnd);
    onLoopSync?.(loop, loop ? this.loopStart : null, loop ? this.loopEnd : null);
  }

  public getCurrentTime(): number {
    if (!this.isInitialized && !this.host.isPlaying()) return this.pendingSeekSeconds;
    return this.host.getPlayhead();
  }

  public computeArrangementEnd(): number {
    const state = this.session.getState();
    if (
      state.tracks === this.cachedEndTracks &&
      state.takes === this.cachedEndTakes &&
      state.duration === this.cachedEndDuration
    ) {
      return this.cachedArrangementEnd;
    }
    const master = state.tracks.find((track) => track.id === 'master');
    const extendClips = state.tracks
      .filter(
        (track) =>
          track.activeTakeId &&
          !track.muted &&
          track.mounted !== false &&
          (state.takes ?? []).some((t) => t.id === track.activeTakeId && t.task === 'extend'),
      )
      .flatMap((track) => track.clips.map((clip) => ({ startTime: clip.startTime, duration: clip.duration })));
    const masterEnd = masterArrangement(state.duration, extendClips, master?.clips).duration;
    let maxEnd = masterEnd;
    for (const track of state.tracks) {
      if (track.muted || track.mounted === false) continue;
      for (const clip of track.clips) {
        const end = clip.startTime + clip.duration;
        if (end > maxEnd) maxEnd = end;
      }
    }
    this.cachedEndTracks = state.tracks;
    this.cachedEndTakes = state.takes;
    this.cachedEndDuration = state.duration;
    this.cachedArrangementEnd = maxEnd;
    return maxEnd;
  }

  public startTimeTracker(hooks: TransportHooks): void {
    if (this.timeUpdateTimer !== null) clearInterval(this.timeUpdateTimer);

    const trackerStartTime = Date.now();
    const intervalFn =
      typeof window !== 'undefined' && typeof window.setInterval === 'function'
        ? window.setInterval.bind(window)
        : setInterval;

    this.timeUpdateTimer = intervalFn(() => {
      const isEngineRunning = this.host.isPlaying();
      const isTakeRunning = hooks.isTakeRunning();

      if (isEngineRunning || isTakeRunning) {
        const sec = this.host.getPlayhead();
        this.pendingSeekSeconds = sec;

        if (this.onTimeCallback) {
          this.onTimeCallback(sec);
        }
        hooks.onTransportTick?.(sec);

        const bounds = hooks.getAuditionBounds();
        if (bounds.auditionEnd !== null && Date.now() - trackerStartTime > 150) {
          if (bounds.auditionStart !== null && sec < bounds.auditionStart - 0.25) {
            return;
          }
          if (sec >= bounds.auditionEnd) {
            hooks.onAuditionEndReached(isTakeRunning);
            return;
          }
        }

        const end = this.computeArrangementEnd();
        if (!isTakeRunning && !this.loopEnabled && !bounds.isAuditionLooping && end > 0 && sec >= end) {
          this.stopTransport(hooks);
          return;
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
    const opSeq = ++this.transportOpSeq;
    hooks.stopAuditionTake(!preserveAudition);
    const syncBoundsWithLoop = () => {
      const current = hooks.getAuditionBounds();
      if (!preserveAudition) {
        hooks.syncAuditionWithLoop(
          this.loopEnabled,
          this.loopEnabled ? this.loopStart : null,
          this.loopEnabled ? this.loopEnd : null,
        );
      } else if (this.loopEnabled && current.auditionEnd === null) {
        hooks.syncAuditionWithLoop(true, this.loopStart, this.loopEnd);
      }
    };
    syncBoundsWithLoop();
    this.targetTransportState = 'started';
    await hooks.init();
    await this.resumeAudioContext();
    if (project !== this.project || opSeq !== this.transportOpSeq || this.targetTransportState !== 'started') {
      if (project === this.project && this.host.isPlaying()) {
        this.session.setPlaying(true);
        if (this.timeUpdateTimer === null) this.startTimeTracker(hooks);
      }
      return;
    }

    syncBoundsWithLoop();

    const waited = new Set<Promise<void>>();
    let pending = hooks.getAudibleLoadingPromises();
    while (pending.length) {
      pending.forEach((load) => waited.add(load));
      await Promise.all(pending);
      if (project !== this.project || opSeq !== this.transportOpSeq || this.targetTransportState !== 'started') {
        if (project === this.project && this.host.isPlaying()) {
          this.session.setPlaying(true);
          if (this.timeUpdateTimer === null) this.startTimeTracker(hooks);
        }
        return;
      }
      pending = hooks.getAudibleLoadingPromises().filter((load) => !waited.has(load));
    }

    hooks.reuploadAudibleClips?.();

    bus.request('daw');
    this.session.setPlaying(true);
    hooks.scheduleAllTracks();
    hooks.updateMasterMixer();
    hooks.syncOriginals();
    hooks.syncSectionEdits();

    this.host.setBpm(this.pendingBpm);
    const activeBounds = hooks.getAuditionBounds();
    const hasExplicitBounds = preserveAudition && activeBounds.auditionEnd !== null;
    const effectiveLoop = hasExplicitBounds ? activeBounds.isAuditionLooping : this.loopEnabled;
    const effectiveLoopStart =
      hasExplicitBounds && activeBounds.auditionStart !== null
        ? activeBounds.auditionStart
        : this.loopStart;
    const effectiveLoopEnd =
      hasExplicitBounds && activeBounds.auditionEnd !== null
        ? activeBounds.auditionEnd
        : this.loopEnd;
    this.host.setLoop(effectiveLoop, effectiveLoopStart, effectiveLoopEnd);
    const alreadyPlaying = this.host.isPlaying();
    if (alreadyPlaying && !this.hasExplicitSeek) {
      // Preserve live advancing WASM playhead instead of snapping backwards to stale pendingSeekSeconds
      this.host.setTransport('play');
    } else {
      this.hasExplicitSeek = false;
      this.host.setTransport('play', this.pendingSeekSeconds);
    }
    this.startTimeTracker(hooks);
  }

  public pauseTransport(hooks: TransportHooks): void {
    this.transportOpSeq += 1;
    hooks.cancelAuditionReady();
    hooks.stopAuditionPattern?.();
    this.targetTransportState = 'paused';
    const currentPos = this.host.getPlayhead();
    this.pendingSeekSeconds = currentPos;
    this.hasExplicitSeek = false;
    this.host.setTransport('pause', currentPos);
    hooks.pauseAuditionTake(false);
    this.stopTimeTracker(hooks);
    bus.release('daw');
    this.session.setPlaying(false);
  }

  public stopTransport(hooks: TransportHooks): void {
    this.transportOpSeq += 1;
    hooks.cancelAuditionReady();
    hooks.stopAuditionPattern?.();
    this.targetTransportState = 'stopped';
    this.pendingSeekSeconds = 0;
    this.hasExplicitSeek = false;
    this.host.setTransport('stop', 0);
    hooks.pauseAuditionTake(true);
    this.stopTimeTracker(hooks);
    bus.release('daw');
    this.session.setPlaying(false);
    if (this.onTimeCallback) this.onTimeCallback(0);
  }

  public seek(hooks: TransportHooks, seconds: number): void {
    if (!Number.isFinite(seconds)) return;
    const target = Math.max(0, seconds);
    this.pendingSeekSeconds = target;
    this.hasExplicitSeek = true;

    hooks.onSeekOutsideAudition(target, this.loopEnabled);

    this.host.setTransport('seek', target);
    hooks.syncOriginals();
    hooks.applySectionGateAtTime(target);

    if (this.onTimeCallback) this.onTimeCallback(target);
  }
}
