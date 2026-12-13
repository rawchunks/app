import { getDecodedAudioBuffer, setCachedDecodedAudioBuffer } from '../../audio/fetch';
import { resolveOffset } from '../../audio/measure';
import type { TrackMixerPayload } from '../host';
import type { DAWTrack } from '../types';
import type { AuditionBounds, EngineContext } from './context';
import type { AuditionFilter, TrackGraph } from './graph';

export const AUDITION_TAKE_TRACK_ID = '__audition_take__';
export const AUDITION_TAKE_CLIP_KEY = '__audition_take__:clip';

export interface AuditionHooks {
  init: () => Promise<void>;
  startTransport: (preserveAudition?: boolean) => Promise<void>;
  pauseTransport: () => void;
  seek: (seconds: number) => void;
  setLoop: (loop: boolean, start?: number, end?: number) => void;
  startTimeTracker: () => void;
  stopTimeTracker: () => void;
  updateTrackMixer: (
    trackId: string,
    options?: {
      seekSec?: number;
      skipEnsureClips?: boolean;
      extraUpdates?: Array<{ trackId: string; mixer: TrackMixerPayload }>;
    },
  ) => void;
  syncOriginals: () => void;
  loadClip: (
    trackId: string,
    clipId: string,
    url: string,
    startTime: number,
    offset?: number,
    duration?: number,
  ) => Promise<void>;
  isClipLoading: (key: string) => boolean;
  areTrackClipsResident: (trackId: string) => boolean;
  areAudibleClipsResident: () => boolean;
  ensureTrackClipsReady: (track: DAWTrack) => void;
  ensureAudibleClipsAttached: () => void;
  flushDecodedClipToHost?: (trackId: string, clipId: string) => boolean;
}

export class AuditionController {
  private auditionTakeActive = false;
  private auditionTakeSeq = 0;
  public auditionTrackId: string | null = null;
  public auditionLayerIds: string[] | null = null;
  public isAuditionLooping = false;
  public auditionStart: number | null = null;
  public auditionEnd: number | null = null;

  constructor(
    private readonly ctx: EngineContext,
    private readonly graph: TrackGraph,
    private readonly hooks: AuditionHooks,
  ) {}

  public getFilter(): AuditionFilter {
    return {
      auditionTrackId: this.auditionTrackId,
      auditionLayerIds: this.auditionLayerIds,
    };
  }

  public getBounds(): AuditionBounds {
    return {
      auditionTrackId: this.auditionTrackId,
      auditionLayerIds: this.auditionLayerIds,
      isAuditionLooping: this.isAuditionLooping,
      auditionStart: this.auditionStart,
      auditionEnd: this.auditionEnd,
    };
  }

  public syncWithLoop(loop: boolean, start: number | null, end: number | null): void {
    this.isAuditionLooping = loop;
    this.auditionStart = start;
    this.auditionEnd = end;
  }

  public isTakeRunning(): boolean {
    return this.auditionTakeActive && this.ctx.host.isPlaying();
  }

  public pauseTake(resetTime = false): void {
    if (!this.auditionTakeActive) return;
    this.auditionTakeSeq += 1;
    if (resetTime) {
      this.cleanupWasmTakeTrack();
    }
  }

  public cancelAuditionReady(): void {
    this.auditionTakeSeq += 1;
  }

  private cleanupWasmTakeTrack(): void {
    if (!this.auditionTakeActive) return;
    this.auditionTakeActive = false;
    this.ctx.host.setTrackPlacements(AUDITION_TAKE_TRACK_ID, []);
    this.ctx.host.setTrackMixer(AUDITION_TAKE_TRACK_ID, { mute: true, volume: 0 });
    this.ctx.host.removeClip(AUDITION_TAKE_CLIP_KEY);
    if (this.auditionTrackId === AUDITION_TAKE_TRACK_ID) {
      this.auditionTrackId = null;
    }
  }

  public onSeekOutsideAudition(target: number, loopEnabled: boolean): void {
    if (
      !loopEnabled &&
      this.auditionEnd !== null &&
      (target < (this.auditionStart ?? 0) - 0.05 || target >= this.auditionEnd - 0.05)
    ) {
      const hadFilter = Boolean(this.auditionLayerIds || this.auditionTrackId || this.auditionTakeActive);
      this.cleanupWasmTakeTrack();
      this.auditionStart = null;
      this.auditionEnd = null;
      this.auditionLayerIds = null;
      this.auditionTrackId = null;
      this.isAuditionLooping = false;
      if (hadFilter) {
        this.hooks.updateTrackMixer('master');
      }
    }
  }

  public onAuditionEndReached(_isTakeRunning: boolean): void {
    const restartPos = this.auditionStart ?? 0;
    if (this.isAuditionLooping) {
      this.hooks.seek(restartPos);
    } else {
      const hadFilter = Boolean(this.auditionLayerIds || this.auditionTrackId || this.auditionTakeActive);
      this.cleanupWasmTakeTrack();
      this.auditionLayerIds = null;
      this.auditionTrackId = null;
      this.auditionStart = null;
      this.auditionEnd = null;
      this.hooks.pauseTransport();
      if (hadFilter) {
        this.ctx.session.setAuditionId(null);
        this.hooks.updateTrackMixer('master');
      }
      this.hooks.seek(restartPos);
    }
  }

  /**
   * Routes standalone take/sample audition directly through the unified WASM engine track
   * instead of a detached `HTMLAudioElement` (single sample-exact clock for playhead & lyrics).
   */
  public auditionTake(
    url: string,
    startSec = 0,
    endSec?: number,
    timelineStart = startSec,
    _targetTrackId?: string,
  ): void {
    if (typeof window === 'undefined' || !url) return;
    const seq = ++this.auditionTakeSeq;
    const project = this.ctx.project;
    const safeStart = Math.max(0, Number.isFinite(startSec) ? startSec : 0);
    const safeTimelineStart = Math.max(0, Number.isFinite(timelineStart) ? timelineStart : safeStart);
    const requestedDur =
      endSec !== undefined && Number.isFinite(endSec) ? Math.max(0.05, endSec - safeStart) : undefined;

    void (async () => {
      try {
        await this.hooks.init();
        if (seq !== this.auditionTakeSeq || project !== this.ctx.project) return;

        const audioBuffer = await getDecodedAudioBuffer(url, 'high');
        if (seq !== this.auditionTakeSeq || project !== this.ctx.project) return;
        setCachedDecodedAudioBuffer(url, audioBuffer);

        const effectiveStart = resolveOffset(audioBuffer.duration, safeStart);
        const maxRemaining = Math.max(0.05, audioBuffer.duration - effectiveStart);
        const clipDur = requestedDur !== undefined ? Math.min(requestedDur, maxRemaining) : maxRemaining;

        this.ctx.host.uploadClip(AUDITION_TAKE_CLIP_KEY, url, audioBuffer);
        if (seq !== this.auditionTakeSeq || project !== this.ctx.project) return;

        this.auditionTakeActive = true;
        this.auditionTrackId = AUDITION_TAKE_TRACK_ID;
        this.auditionLayerIds = null;
        this.auditionStart = safeTimelineStart;
        this.auditionEnd = safeTimelineStart + clipDur;
        this.isAuditionLooping = false;
        this.ctx.session.setAuditionId(null);

        this.ctx.host.setTrackPlacements(AUDITION_TAKE_TRACK_ID, [
          {
            clipKey: AUDITION_TAKE_CLIP_KEY,
            startSec: safeTimelineStart,
            offsetSec: effectiveStart,
            durationSec: clipDur,
            gain: 1.0,
          },
        ]);

        // Atomically mute all project tracks + master placements and open __audition_take__
        this.hooks.updateTrackMixer('master', {
          skipEnsureClips: true,
          extraUpdates: [
            {
              trackId: AUDITION_TAKE_TRACK_ID,
              mixer: { volume: 1.0, pan: 0, mute: false, solo: false },
            },
          ],
        });

        this.ctx.pendingSeekSeconds = safeTimelineStart;
        this.ctx.hasExplicitSeek = false;
        this.ctx.targetTransportState = 'started';
        this.ctx.host.setLoop(false, safeTimelineStart, safeTimelineStart + clipDur);
        this.ctx.host.setTransport('play', safeTimelineStart);
        this.ctx.session.setPlaying(true);
        this.hooks.startTimeTracker();
      } catch {
        if (seq === this.auditionTakeSeq) {
          this.cleanupWasmTakeTrack();
        }
      }
    })();
  }

  public stopAuditionTake(restoreMixer = true): void {
    this.auditionTakeSeq += 1;
    const wasTakeActive = this.auditionTakeActive;
    if (wasTakeActive) {
      this.cleanupWasmTakeTrack();
      if (restoreMixer) {
        if (!this.ctx.loopEnabled) {
          this.auditionStart = null;
          this.auditionEnd = null;
          this.isAuditionLooping = false;
        }
        this.ctx.host.setTransport('pause');
        this.hooks.stopTimeTracker();
        this.hooks.updateTrackMixer('master');
        this.ctx.session.setAuditionId(null);
        this.ctx.session.setPlaying(false);
        return;
      }
    }

    const transportRunning = this.ctx.host.isPlaying();
    if (restoreMixer && (this.auditionTrackId || this.auditionLayerIds)) {
      this.auditionTrackId = null;
      this.auditionLayerIds = null;
      if (!this.ctx.loopEnabled) {
        this.auditionStart = null;
        this.auditionEnd = null;
        this.isAuditionLooping = false;
      }
      this.hooks.updateTrackMixer('master');
    }
    if (restoreMixer) {
      this.ctx.session.setAuditionId(null);
    }
    if (transportRunning && !wasTakeActive) {
      this.ctx.session.setPlaying(true);
      if (this.ctx.timeUpdateTimer === null) {
        this.hooks.startTimeTracker();
      }
    } else if (!wasTakeActive) {
      if (restoreMixer) {
        this.hooks.stopTimeTracker();
      } else if (this.ctx.timeUpdateTimer !== null) {
        clearInterval(this.ctx.timeUpdateTimer);
        this.ctx.timeUpdateTimer = null;
      }
      this.ctx.session.setPlaying(false);
    }
  }

  public clearAuditionFilter(): void {
    this.auditionTakeSeq += 1;
    const hadFilter = Boolean(
      this.auditionTakeActive ||
        this.auditionTrackId ||
        this.auditionLayerIds ||
        this.auditionStart !== null ||
        this.auditionEnd !== null,
    );
    const wasTakeActive = this.auditionTakeActive;
    this.cleanupWasmTakeTrack();
    this.auditionTrackId = null;
    this.auditionLayerIds = null;
    if (!this.ctx.loopEnabled) {
      this.auditionStart = null;
      this.auditionEnd = null;
      this.isAuditionLooping = false;
    }
    this.ctx.session.setAuditionId(null);
    if (hadFilter) {
      this.hooks.updateTrackMixer('master');
    }
    if (wasTakeActive) {
      this.ctx.host.setTransport('pause');
      this.hooks.stopTimeTracker();
      this.ctx.session.setPlaying(false);
    } else if (this.ctx.host.isPlaying()) {
      this.ctx.session.setPlaying(true);
      if (this.ctx.timeUpdateTimer === null) {
        this.hooks.startTimeTracker();
      }
    }
  }

  public clearBounds(): void {
    this.auditionStart = null;
    this.auditionEnd = null;
  }

  public updateAuditionLayers(ids: string[]): void {
    if (this.auditionLayerIds !== null) {
      this.auditionLayerIds = [...ids];
      const tracks = this.ctx.session.getState().tracks;
      for (const id of ids) {
        const track = tracks.find((t) => t.id === id);
        if (!track || !Array.isArray(track.clips)) continue;
        this.flushTrackDecodedClips(track);
      }
    }
    // Single atomic mixer + master-placements batch (<= 2.67ms A/B switch)
    this.hooks.updateTrackMixer('master', { skipEnsureClips: true });
    if (this.ctx.host.isPlaying() && this.ctx.timeUpdateTimer === null) {
      this.hooks.startTimeTracker();
    }
  }

  private flushTrackDecodedClips(track: DAWTrack): void {
    if (!this.ctx.isInitialized || !this.ctx.host.isReady) return;
    if (this.hooks.flushDecodedClipToHost && Array.isArray(track.clips)) {
      for (const clip of track.clips) {
        if (clip.url) {
          this.hooks.flushDecodedClipToHost(track.id, clip.id);
        }
      }
    }
    this.hooks.ensureTrackClipsReady(track);
  }

  private flushAudibleDecodedClips(): void {
    if (!this.ctx.isInitialized || !this.ctx.host.isReady) return;
    if (this.hooks.flushDecodedClipToHost) {
      const state = this.ctx.session.getState();
      for (const track of state.tracks) {
        if (track.mounted === false || !Array.isArray(track.clips)) continue;
        const isMuted = Boolean(track.mixer?.muted ?? track.muted);
        const isSolo = Boolean(track.mixer?.solo ?? track.solo);
        if (track.id !== 'master' && isMuted && !isSolo) continue;
        for (const clip of track.clips) {
          if (clip.url) {
            this.hooks.flushDecodedClipToHost(track.id, clip.id);
          }
        }
      }
    }
    this.hooks.ensureAudibleClipsAttached();
  }

  private ensureClipsLoading(track: DAWTrack): void {
    if (!Array.isArray(track.clips)) return;
    for (const clip of track.clips) {
      if (!clip.url) continue;
      const key = `${track.id}:${clip.id}`;
      const loaded = this.graph.getTrackNodes(track.id)?.players.get(clip.id)?.loaded;
      if (!loaded && !this.hooks.isClipLoading(key)) {
        void this.hooks.loadClip(
          track.id,
          clip.id,
          clip.url,
          clip.startTime,
          clip.offset,
          clip.duration,
        );
      }
    }
  }

  /**
   * Switches playback to the Master mix.
   * Hot-switch fast path (<= 2.67ms): if already playing & audible clips are resident in WASM,
   * emits 1 atomic `batch` (mixers + master placements + optional seek ONLY if `startSec !== undefined`)
   * without calling `startTransport()`, `reuploadAllClipsToHost()`, or seeking backwards.
   */
  public async switchToMaster(startSec?: number): Promise<void> {
    const safeStart =
      startSec !== undefined && Number.isFinite(startSec) ? Math.max(0, startSec) : undefined;
    const wasTakeActive = this.auditionTakeActive;
    this.auditionTakeSeq += 1;
    this.cleanupWasmTakeTrack();

    this.auditionTrackId = null;
    this.auditionLayerIds = null;
    if (!this.ctx.loopEnabled) {
      this.auditionStart = null;
      this.auditionEnd = null;
      this.isAuditionLooping = false;
    }
    this.ctx.session.setAuditionId(null);

    if (this.ctx.isInitialized && this.ctx.host.isReady) {
      this.flushAudibleDecodedClips();
    }

    if (
      this.ctx.isInitialized &&
      this.ctx.host.isReady &&
      this.ctx.host.isPlaying() &&
      !wasTakeActive &&
      this.hooks.areAudibleClipsResident()
    ) {
      this.hooks.updateTrackMixer('master', { seekSec: safeStart, skipEnsureClips: true });
      if (safeStart !== undefined) {
        this.ctx.pendingSeekSeconds = safeStart;
        this.ctx.hasExplicitSeek = false;
      }
      this.ctx.session.setPlaying(true);
      if (this.ctx.timeUpdateTimer === null) {
        this.hooks.startTimeTracker();
      }
      return;
    }

    if (safeStart !== undefined) {
      this.hooks.seek(safeStart);
    }
    this.hooks.updateTrackMixer('master');
    await this.hooks.startTransport(false);
  }

  public async auditionSelection(
    startSec: number,
    endSec: number,
    trackId?: string,
    loop = false,
    preservePlayheadIfInside = false,
  ): Promise<void> {
    const safeStart = Math.max(0, startSec);
    const safeEnd = Math.max(safeStart + 0.1, endSec);

    const state = this.ctx.session.getState();
    const targetId = trackId ?? state.selectedTrackId ?? 'master';
    const targetTrack =
      targetId !== 'master'
        ? state.tracks.find((t) => t.id === targetId && !t.activeTakeId)
        : undefined;

    const wasTakeActive = this.auditionTakeActive;
    this.auditionTakeSeq += 1;
    this.cleanupWasmTakeTrack();

    // Clear stale bounds before seek so onSeekOutsideAudition never clears the new filter
    this.auditionStart = null;
    this.auditionEnd = null;
    this.isAuditionLooping = false;

    const cur = this.ctx.host.getPlayhead();
    const keepPlayhead =
      preservePlayheadIfInside && cur >= safeStart - 0.05 && cur < safeEnd - 0.1;
    const seekTarget = keepPlayhead ? undefined : safeStart;

    if (targetTrack) {
      this.auditionLayerIds = null;
      this.auditionTrackId = targetTrack.id;
      this.ctx.session.setAuditionId(targetTrack.id);
      if (this.ctx.isInitialized && this.ctx.host.isReady) {
        this.flushTrackDecodedClips(targetTrack);
      }
    } else {
      this.auditionTrackId = null;
      this.auditionLayerIds = null;
      this.ctx.session.setAuditionId(null);
      if (this.ctx.isInitialized && this.ctx.host.isReady) {
        this.flushAudibleDecodedClips();
      }
    }

    const canHotSwitch =
      this.ctx.isInitialized &&
      this.ctx.host.isReady &&
      this.ctx.host.isPlaying() &&
      !wasTakeActive &&
      (targetTrack ? this.hooks.areTrackClipsResident(targetTrack.id) : this.hooks.areAudibleClipsResident());

    if (canHotSwitch) {
      this.auditionStart = safeStart;
      this.auditionEnd = safeEnd;
      this.isAuditionLooping = loop;
      if (loop && this.ctx.loopEnabled) {
        this.hooks.setLoop(true, safeStart, safeEnd);
      }
      this.hooks.updateTrackMixer(targetTrack ? targetTrack.id : 'master', {
        seekSec: seekTarget,
        skipEnsureClips: true,
      });
      if (seekTarget !== undefined) {
        this.ctx.pendingSeekSeconds = seekTarget;
        this.ctx.hasExplicitSeek = false;
      }
      this.ctx.session.setPlaying(true);
      if (this.ctx.timeUpdateTimer === null) {
        this.hooks.startTimeTracker();
      }
      return;
    }

    if (targetTrack) {
      this.ensureClipsLoading(targetTrack);
      this.hooks.updateTrackMixer(targetTrack.id);
    } else {
      this.hooks.updateTrackMixer('master');
    }

    if (seekTarget !== undefined) {
      this.hooks.seek(seekTarget);
    }

    this.auditionStart = safeStart;
    this.auditionEnd = safeEnd;
    this.isAuditionLooping = loop;
    if (loop && this.ctx.loopEnabled) {
      this.hooks.setLoop(true, safeStart, safeEnd);
    }

    await this.hooks.startTransport(true);
    this.auditionStart = safeStart;
    this.auditionEnd = safeEnd;
    this.isAuditionLooping = loop;
  }

  public async auditionSection(start: number, end: number, loop = false): Promise<void> {
    return this.auditionSelection(start, end, undefined, loop, false);
  }

  public async auditionLayer(ids: string[], start: number, end: number): Promise<void> {
    if (!ids.length) throw new Error('Select original or take audio to play');
    const wasTakeActive = this.auditionTakeActive;
    this.auditionTakeSeq += 1;
    this.cleanupWasmTakeTrack();

    this.auditionTrackId = null;
    this.auditionLayerIds = [...ids];
    this.auditionStart = null;
    this.auditionEnd = null;
    this.isAuditionLooping = false;

    const tracks = this.ctx.session.getState().tracks;
    if (this.ctx.isInitialized && this.ctx.host.isReady) {
      for (const id of ids) {
        const track = tracks.find((t) => t.id === id);
        if (track) this.flushTrackDecodedClips(track);
      }
    }

    const allResident = ids.every((id) => this.hooks.areTrackClipsResident(id));
    if (
      this.ctx.isInitialized &&
      this.ctx.host.isReady &&
      this.ctx.host.isPlaying() &&
      !wasTakeActive &&
      allResident
    ) {
      this.auditionStart = start;
      this.auditionEnd = end;
      this.isAuditionLooping = false;
      this.hooks.updateTrackMixer('master', { seekSec: start, skipEnsureClips: true });
      this.ctx.pendingSeekSeconds = start;
      this.ctx.hasExplicitSeek = false;
      this.ctx.session.setPlaying(true);
      if (this.ctx.timeUpdateTimer === null) {
        this.hooks.startTimeTracker();
      }
      return;
    }

    this.hooks.seek(start);
    this.auditionStart = start;
    this.auditionEnd = end;
    this.isAuditionLooping = false;
    await this.hooks.startTransport(true);
    this.auditionStart = start;
    this.auditionEnd = end;
    this.isAuditionLooping = false;
  }

  /**
   * Switches playback to a single track (stem/layer/synth).
   * Hot-switch fast path (<= 2.67ms): if already playing & target clips are resident in WASM,
   * emits 1 atomic `batch` (all track mixers + master placements + optional seek ONLY if `startSec !== undefined`)
   * without calling `startTransport()`, `reuploadAllClipsToHost()`, or seeking backwards.
   */
  public async auditionTrack(
    trackId: string,
    startSec?: number,
    endSec?: number,
    loop?: boolean,
  ): Promise<void> {
    const hasBounds =
      startSec !== undefined &&
      endSec !== undefined &&
      Number.isFinite(startSec) &&
      Number.isFinite(endSec) &&
      endSec > startSec + 0.05;
    const safeStart =
      startSec !== undefined && Number.isFinite(startSec) ? Math.max(0, startSec) : undefined;
    const safeEnd = hasBounds ? Math.max((safeStart ?? 0) + 0.05, endSec!) : undefined;

    if (trackId === 'master' && !hasBounds) {
      return this.switchToMaster(safeStart);
    }

    const tracks = this.ctx.session.getState().tracks;
    const track = tracks.find((t) => t.id === trackId);
    if (!track) return;

    const wasTakeActive = this.auditionTakeActive;
    this.auditionTakeSeq += 1;
    this.cleanupWasmTakeTrack();

    this.auditionLayerIds = null;
    this.auditionTrackId = trackId;
    // Clear stale bounds before seeking so onSeekOutsideAudition never wipes auditionTrackId
    this.auditionStart = null;
    this.auditionEnd = null;
    this.isAuditionLooping = false;
    this.ctx.session.setAuditionId(trackId);

    if (this.ctx.isInitialized && this.ctx.host.isReady) {
      this.flushTrackDecodedClips(track);
    }

    // 1-quantum atomic hot-switch fast path when already playing & clips resident in WASM
    if (
      this.ctx.isInitialized &&
      this.ctx.host.isReady &&
      this.ctx.host.isPlaying() &&
      !wasTakeActive &&
      this.hooks.areTrackClipsResident(trackId)
    ) {
      if (hasBounds && safeStart !== undefined && safeEnd !== undefined) {
        const shouldLoop = loop ?? this.ctx.loopEnabled;
        this.auditionStart = safeStart;
        this.auditionEnd = safeEnd;
        this.isAuditionLooping = shouldLoop;
        if (this.ctx.loopEnabled) {
          this.hooks.setLoop(true, safeStart, safeEnd);
        }
      }
      this.hooks.updateTrackMixer(trackId, { seekSec: safeStart, skipEnsureClips: true });
      if (safeStart !== undefined) {
        this.ctx.pendingSeekSeconds = safeStart;
        this.ctx.hasExplicitSeek = false;
      }
      this.ctx.session.setPlaying(true);
      if (this.ctx.timeUpdateTimer === null) {
        this.hooks.startTimeTracker();
      }
      return;
    }

    this.ensureClipsLoading(track);
    this.hooks.updateTrackMixer(trackId);

    if (hasBounds && safeStart !== undefined && safeEnd !== undefined) {
      this.hooks.seek(safeStart);
      const shouldLoop = loop ?? this.ctx.loopEnabled;
      this.auditionStart = safeStart;
      this.auditionEnd = safeEnd;
      this.isAuditionLooping = shouldLoop;
      if (this.ctx.loopEnabled) {
        this.hooks.setLoop(true, safeStart, safeEnd);
      }
    } else if (safeStart !== undefined) {
      this.hooks.seek(safeStart);
    }

    await this.hooks.startTransport(true);
  }

  public reset(): void {
    this.auditionTakeSeq += 1;
    this.auditionTakeActive = false;
    this.auditionTrackId = null;
    this.auditionLayerIds = null;
    this.isAuditionLooping = false;
    this.auditionStart = null;
    this.auditionEnd = null;
  }
}
