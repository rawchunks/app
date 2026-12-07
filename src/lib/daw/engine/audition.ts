import * as Tone from 'tone';
import { resolveOffset } from '../../audio/measure';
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
  loadClip: (trackId: string, clipId: string, url: string, startTime: number, offset?: number, duration?: number) => Promise<void>;
  isClipLoading: (key: string) => boolean;
}

export class AuditionController {
  public auditionTakeAudio: HTMLAudioElement | null = null;
  public auditionMediaSource: MediaElementAudioSourceNode | null = null;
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
      } catch (err) {
        console.warn('Take seek warning:', err);
      }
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
      if (hadFilter && this.ctx.isToneReady) {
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
      if (hadFilter && this.ctx.isToneReady) {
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
    targetTrackId?: string,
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

    try {
      void this.ctx.resumeAudioContext();
      const rawCtx = Tone.getContext().rawContext as AudioContext | undefined;
      if (rawCtx && typeof rawCtx.createMediaElementSource === 'function') {
        if (!this.auditionMediaSource) {
          this.auditionMediaSource = rawCtx.createMediaElementSource(this.auditionTakeAudio);
        }
        const state = this.ctx.session.getState();
        const destId = targetTrackId || state.selectedTrackId || 'master';
        const nodes = this.graph.getOrCreateTrackNodes(destId);
        const destTrack = state.tracks.find((t) => t.id === destId);
        if (destTrack) {
          this.graph.updateTrackFx(destId, destTrack.fx);
        }
        this.auditionMediaSource.disconnect();
        Tone.connect(this.auditionMediaSource, nodes.input);
        nodes.volume.mute = false;
        const masterNodes = this.graph.getTrackNodes('master');
        if (masterNodes) {
          masterNodes.volume.mute = false;
        }
      }
    } catch {
      // Fallback gracefully if MediaElementAudioSourceNode is unsupported in test env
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
      } catch (err) {
        console.warn('Take seek deferred:', err);
      }
      this.hooks.seek(timelineStart);
      this.auditionTakeAudio.play().catch((e) => console.warn('Take audition error:', e));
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
    const transportRunning = this.ctx.isToneReady && Tone.getTransport().state === 'started';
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
      this.hooks.stopTimeTracker();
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
    if (hadFilter && this.ctx.isToneReady) {
      this.hooks.updateTrackMixer('master');
      this.hooks.syncOriginals();
    }
    if (this.ctx.isToneReady && Tone.getTransport().state === 'started') {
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
    if (this.ctx.isToneReady) {
      this.hooks.updateTrackMixer('master');
      this.hooks.syncOriginals();
      if (Tone.getTransport().state === 'started' && this.ctx.timeUpdateTimer === null) {
        this.hooks.startTimeTracker();
      }
    }
  }

  public async auditionSection(start: number, end: number, loop = false): Promise<void> {
    const safeStart = Math.max(0, start);
    const safeEnd = Math.max(safeStart + 0.1, end);

    const state = this.ctx.session.getState();
    const selectedId = state.selectedTrackId;
    const isLaneSelected = Boolean(
      selectedId &&
        selectedId !== 'master' &&
        state.tracks.some((t) => t.id === selectedId && !t.activeTakeId),
    );
    if (isLaneSelected && selectedId) {
      this.auditionLayerIds = null;
      this.auditionTrackId = selectedId;
      this.hooks.updateTrackMixer(selectedId);
      this.ctx.session.setAuditionId(selectedId);
    }

    this.auditionStart = null;
    this.auditionEnd = null;
    this.hooks.seek(safeStart);
    await this.hooks.startTransport(isLaneSelected || Boolean(this.auditionTrackId || this.auditionLayerIds));
    this.auditionStart = safeStart;
    this.auditionEnd = safeEnd;
    this.isAuditionLooping = loop;
  }

  public async auditionLayer(ids: string[], start: number, end: number): Promise<void> {
    if (!ids.length) throw new Error('Select original or take audio to play');
    this.auditionTrackId = null;
    this.auditionLayerIds = [...ids];
    this.auditionStart = null;
    this.auditionEnd = null;
    this.isAuditionLooping = false;
    this.hooks.seek(start);
    await this.hooks.startTransport(true);
    this.auditionStart = start;
    this.auditionEnd = end;
    this.isAuditionLooping = false;
  }

  public auditionTrack(trackId: string, startSec?: number, endSec?: number): void {
    const tracks = this.ctx.session.getState().tracks;
    if (!tracks.some((track) => track.id === trackId)) return;
    this.auditionLayerIds = null;
    this.auditionTrackId = trackId;
    this.auditionStart = null;
    this.auditionEnd = null;
    this.isAuditionLooping = false;
    this.hooks.updateTrackMixer(trackId);

    if (startSec !== undefined && startSec >= 0) {
      this.hooks.seek(startSec);
    }

    if (endSec !== undefined && endSec > (startSec ?? 0)) {
      this.hooks.setLoop(true, startSec ?? 0, endSec);
    }

    void this.hooks.startTransport(true);
    this.ctx.session.setAuditionId(trackId);
  }

  public reset(): void {
    this.auditionTrackId = null;
    this.auditionLayerIds = null;
    this.isAuditionLooping = false;
    this.auditionStart = null;
    this.auditionEnd = null;
  }
}
