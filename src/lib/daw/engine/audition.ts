import { resolveOffset } from '../../audio/measure';
import type { DAWTrack } from '../types';
import type { AuditionBounds, EngineContext } from './context';
import type { AuditionFilter, TrackGraph } from './graph';

export interface AuditionHooks {
  startTransport: (preserveAudition?: boolean) => Promise<void>;
  pauseTransport: () => void;
  seek: (seconds: number) => void;
  setLoop: (loop: boolean, start?: number, end?: number) => void;
  startTimeTracker: () => void;
  stopTimeTracker: () => void;
  updateTrackMixer: (trackId: string) => void;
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
}

export class AuditionController {
  public auditionTakeAudio: HTMLAudioElement | null = null;
  public auditionReadyHandler: (() => void) | null = null;
  public auditionOffset = 0;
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
    return Boolean(this.auditionTakeAudio && !this.auditionTakeAudio.paused);
  }

  public getTakeTime(): number | null {
    if (this.auditionTakeAudio && !this.auditionTakeAudio.paused) {
      return this.auditionTakeAudio.currentTime + this.auditionOffset;
    }
    return null;
  }

  public seekTake(target: number): void {
    if (this.auditionTakeAudio && this.auditionTakeAudio.readyState >= 1) {
      try {
        this.auditionTakeAudio.currentTime = Math.max(0, target - this.auditionOffset);
      } catch {}
    }
  }

  public pauseTake(resetTime = false): void {
    if (this.auditionTakeAudio) {
      this.auditionTakeAudio.pause();
      if (resetTime) {
        this.auditionTakeAudio.currentTime = 0;
      }
    }
  }

  public cancelAuditionReady(): void {
    if (this.auditionReadyHandler) {
      this.auditionTakeAudio?.removeEventListener('canplay', this.auditionReadyHandler);
      this.auditionReadyHandler = null;
    }
  }

  public onSeekOutsideAudition(target: number, loopEnabled: boolean): void {
    if (
      !loopEnabled &&
      this.auditionEnd !== null &&
      (target < (this.auditionStart ?? 0) - 0.05 || target >= this.auditionEnd - 0.05)
    ) {
      const hadFilter = Boolean(this.auditionLayerIds || this.auditionTrackId);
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

  public onAuditionEndReached(isTakeRunning: boolean): void {
    const restartPos = this.auditionStart ?? 0;
    if (this.isAuditionLooping) {
      this.hooks.seek(restartPos);
      if (isTakeRunning && this.auditionTakeAudio && this.auditionTakeAudio.paused) {
        this.auditionTakeAudio.play().catch(() => {});
      }
    } else {
      const hadFilter = Boolean(this.auditionLayerIds || this.auditionTrackId);
      this.auditionLayerIds = null;
      this.auditionTrackId = null;
      this.auditionStart = null;
      this.auditionEnd = null;
      this.hooks.pauseTransport();
      if (hadFilter) {
        this.ctx.session.setAuditionId(null);
        this.hooks.updateTrackMixer('master');
        this.hooks.syncOriginals();
      }
      this.hooks.seek(restartPos);
    }
  }

  public auditionTake(
    url: string,
    startSec = 0,
    endSec?: number,
    timelineStart = startSec,
    _targetTrackId?: string,
  ): void {
    if (typeof window === 'undefined' || !url) return;
    if (this.auditionTrackId || this.auditionLayerIds) {
      this.auditionTrackId = null;
      this.auditionLayerIds = null;
      this.hooks.updateTrackMixer('master');
    }
    this.hooks.pauseTransport();
    if (!this.auditionTakeAudio) {
      this.auditionTakeAudio = new Audio();
      this.auditionTakeAudio.crossOrigin = 'anonymous';
      this.auditionTakeAudio.preload = 'auto';
      this.auditionTakeAudio.addEventListener('ended', () => {
        this.hooks.stopTimeTracker();
        this.ctx.session.setPlaying(false);
      });
    }

    const safeStart = Math.max(0, startSec);
    const clipDur = endSec !== undefined ? Math.max(0.1, endSec - safeStart) : undefined;
    this.auditionOffset = timelineStart - safeStart;
    this.auditionStart = timelineStart;
    this.auditionEnd = clipDur !== undefined ? timelineStart + clipDur : null;
    this.isAuditionLooping = false;

    const playTake = () => {
      if (!this.auditionTakeAudio) return;
      const audioDur = Number.isFinite(this.auditionTakeAudio.duration) ? this.auditionTakeAudio.duration : 0;
      const effectiveStart = resolveOffset(audioDur, safeStart);
      this.auditionOffset = timelineStart - effectiveStart;
      this.auditionStart = timelineStart;
      this.auditionEnd = clipDur !== undefined ? timelineStart + clipDur : null;
      try {
        this.auditionTakeAudio.currentTime = effectiveStart;
      } catch {}
      this.hooks.seek(timelineStart);
      this.auditionTakeAudio.play().catch(() => {});
      this.ctx.session.setPlaying(true);
      this.hooks.startTimeTracker();
    };

    if (this.auditionTakeAudio.src !== url) {
      this.auditionTakeAudio.src = url;
      this.auditionTakeAudio.load();
      if (this.auditionTakeAudio.readyState >= 1) {
        playTake();
      } else {
        const onCanPlay = () => {
          this.cancelAuditionReady();
          playTake();
        };
        this.auditionReadyHandler = onCanPlay;
        this.auditionTakeAudio.addEventListener('canplay', onCanPlay, { once: true });
      }
    } else {
      playTake();
    }
  }

  public stopAuditionTake(restoreMixer = true): void {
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
      this.hooks.syncOriginals();
    }
    this.cancelAuditionReady();
    this.pauseTake(true);
    if (restoreMixer) {
      this.ctx.session.setAuditionId(null);
    }
    if (transportRunning) {
      this.ctx.session.setPlaying(true);
      if (this.ctx.timeUpdateTimer === null) {
        this.hooks.startTimeTracker();
      }
    } else {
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
    const hadFilter = Boolean(
      this.auditionTrackId ||
        this.auditionLayerIds ||
        this.auditionStart !== null ||
        this.auditionEnd !== null,
    );
    this.auditionTrackId = null;
    this.auditionLayerIds = null;
    if (!this.ctx.loopEnabled) {
      this.auditionStart = null;
      this.auditionEnd = null;
      this.isAuditionLooping = false;
    }
    this.cancelAuditionReady();
    this.pauseTake(true);
    this.ctx.session.setAuditionId(null);
    if (hadFilter) {
      this.hooks.updateTrackMixer('master');
      this.hooks.syncOriginals();
    }
    if (this.ctx.host.isPlaying()) {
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
        for (const clip of track.clips) {
          if (!clip.url) continue;
          const key = `${id}:${clip.id}`;
          const loaded = this.graph.getTrackNodes(id)?.players.get(clip.id)?.loaded;
          if (!loaded && !this.hooks.isClipLoading(key)) {
            void this.hooks.loadClip(id, clip.id, clip.url, clip.startTime, clip.offset, clip.duration);
          }
        }
      }
    }
    this.hooks.updateTrackMixer('master');
    this.hooks.syncOriginals();
    if (this.ctx.host.isPlaying() && this.ctx.timeUpdateTimer === null) {
      this.hooks.startTimeTracker();
    }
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

    // Clear stale bounds before seek so onSeekOutsideAudition never clears the new filter
    this.auditionStart = null;
    this.auditionEnd = null;
    this.isAuditionLooping = false;

    if (targetTrack) {
      this.auditionLayerIds = null;
      this.auditionTrackId = targetTrack.id;
      this.ensureClipsLoading(targetTrack);
      this.hooks.updateTrackMixer(targetTrack.id);
      this.ctx.session.setAuditionId(targetTrack.id);
    } else {
      const hadFilter = Boolean(this.auditionTrackId || this.auditionLayerIds);
      this.auditionTrackId = null;
      this.auditionLayerIds = null;
      this.ctx.session.setAuditionId(null);
      if (hadFilter) {
        this.hooks.updateTrackMixer('master');
        this.hooks.syncOriginals();
      }
    }

    const cur = this.ctx.host.getPlayhead();
    const keepPlayhead =
      preservePlayheadIfInside && cur >= safeStart - 0.05 && cur < safeEnd - 0.1;
    if (!keepPlayhead) {
      this.hooks.seek(safeStart);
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
    this.auditionTrackId = null;
    this.auditionLayerIds = [...ids];
    this.auditionStart = null;
    this.auditionEnd = null;
    this.isAuditionLooping = false;
    this.hooks.seek(start);
    this.auditionStart = start;
    this.auditionEnd = end;
    this.isAuditionLooping = false;
    await this.hooks.startTransport(true);
    this.auditionStart = start;
    this.auditionEnd = end;
    this.isAuditionLooping = false;
  }

  public auditionTrack(trackId: string, startSec?: number, endSec?: number, loop?: boolean): void {
    const tracks = this.ctx.session.getState().tracks;
    const track = tracks.find((t) => t.id === trackId);
    if (!track) return;

    const hasBounds =
      startSec !== undefined &&
      endSec !== undefined &&
      Number.isFinite(startSec) &&
      Number.isFinite(endSec) &&
      endSec > startSec + 0.05;
    const safeStart =
      startSec !== undefined && Number.isFinite(startSec) ? Math.max(0, startSec) : undefined;
    const safeEnd = hasBounds ? Math.max((safeStart ?? 0) + 0.05, endSec!) : undefined;

    this.auditionLayerIds = null;
    this.auditionTrackId = trackId;
    // Clear stale bounds before seeking so onSeekOutsideAudition never wipes auditionTrackId
    this.auditionStart = null;
    this.auditionEnd = null;
    this.isAuditionLooping = false;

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

    this.ctx.session.setAuditionId(trackId);
    void this.hooks.startTransport(true);
  }

  public reset(): void {
    this.auditionTrackId = null;
    this.auditionLayerIds = null;
    this.isAuditionLooping = false;
    this.auditionStart = null;
    this.auditionEnd = null;
  }
}
