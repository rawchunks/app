import { bus } from '../bus';
import type { Status, Transition } from './types';

export interface TimelineSlot {
  id: string;
  sectionId: string;
  startSec: number;
  endSec: number;
  clipUrl: string | null;
  trimInSec: number;
  syncNudgeMs?: number;
  startFrameUrl: string | null;
  status: Status;
  transition?: Transition;
  chainedFromPrev?: boolean;
  lipSync?: boolean;
}

export interface DeckSource {
  mode: 'master' | 'timeline';
  masterUrl?: string | null;
  timeline: TimelineSlot[];
  lockedShotId?: string | null;
}

export interface DeckVisualState {
  activeShotId: string | null;
  activeSectionId: string | null;
  hasVideo: boolean;
}

/**
 * Isolated workstation double-buffered audio/video timeline synchronizer.
 * Completely independent of global player `store` queue-append & 0.38s auto-crossfade.
 * Supports both single assembled master MP4 playback and live progressive multi-shot
 * playback across ready clips while remaining shots render in the background.
 */
const HARD_SEEK_COOLDOWN_MS = 650;
const RATE_LOCK_MIN_DRIFT_SEC = 0.08;
const HARD_SEEK_MIN_DRIFT_SEC = 0.65;
const STANDBY_FORCE_DRIFT_SEC = 0.12;
const MAX_SLOT_ERROR_RETRIES = 1;

export class Deck {
  private audio: HTMLAudioElement;
  private slots: [HTMLVideoElement | null, HTMLVideoElement | null] = [null, null];
  private activeSlot: 0 | 1 = 0;
  private slotUrl: [string | null, string | null] = [null, null];
  private slotCleanups: [(() => void) | null, (() => void) | null] = [null, null];
  private pendingSlotSeek: [number | null, number | null] = [null, null];
  private slotLastHardSeekAt: [number, number] = [0, 0];
  private slotBuffering: [boolean, boolean] = [false, false];
  private slotRetries: [number, number] = [0, 0];
  private slotFailed: [boolean, boolean] = [false, false];
  private pendingAudioSeek: number | null = null;
  private audioBuffering = false;
  private audioCleanups: (() => void)[] = [];
  private source: DeckSource = { mode: 'timeline', masterUrl: null, timeline: [], lockedShotId: null };
  private loop = false;
  private rafId: number | null = null;
  private onTick: (timeSec: number, playing: boolean) => void;
  private onVisual?: (state: DeckVisualState) => void;
  private lastVisual: DeckVisualState = { activeShotId: null, activeSectionId: null, hasVideo: false };
  private disposed = false;

  constructor(
    audioUrl: string,
    onTick: (timeSec: number, playing: boolean) => void,
    onVisual?: (state: DeckVisualState) => void,
  ) {
    this.onTick = onTick;
    this.onVisual = onVisual;
    this.audio = new Audio();
    this.audio.crossOrigin = 'anonymous';
    this.audio.preload = 'auto';
    this.audio.src = audioUrl;

    const onAudioLoadedMeta = () => {
      if (this.disposed) return;
      if (this.pendingAudioSeek !== null && this.audio.readyState >= 1) {
        const target = this.pendingAudioSeek;
        this.pendingAudioSeek = null;
        const dur = this.getDuration(target);
        const clamped = Math.max(0, Math.min(dur > 0 ? dur : target, target));
        try {
          this.audio.currentTime = clamped;
        } catch (err) {
          console.warn('[video/deck] Failed to apply pending audio seek:', err);
        }
        this.syncVideo(true);
        this.onTick(this.getTime(), this.isPlaying());
      }
    };

    const onAudioWaiting = () => {
      if (this.disposed) return;
      if (this.audio.readyState >= 3 && !this.audio.paused) return;
      this.audioBuffering = true;
      this.slots[0]?.pause();
      this.slots[1]?.pause();
    };

    const onAudioPlaying = () => {
      if (this.disposed) return;
      if (!this.audioBuffering) return;
      this.audioBuffering = false;
      this.syncVideo(false);
    };

    const onAudioTimeUpdate = () => {
      if (this.disposed || !this.audioBuffering) return;
      if (!this.audio.paused && this.audio.readyState >= 3) {
        this.audioBuffering = false;
        this.syncVideo(false);
      }
    };

    const onAudioPause = () => {
      if (this.disposed) return;
      this.audioBuffering = false;
    };

    const onAudioEnded = () => {
      this.audioBuffering = false;
      this.pendingAudioSeek = null;
      if (this.loop) {
        const locked = this.getLockedShot();
        this.seek(locked ? locked.startSec : 0);
        void this.play();
        return;
      }
      this.pause();
      this.onTick(this.audio.duration || 0, false);
    };

    this.audio.addEventListener('loadedmetadata', onAudioLoadedMeta);
    this.audio.addEventListener('waiting', onAudioWaiting);
    this.audio.addEventListener('stalled', onAudioWaiting);
    this.audio.addEventListener('playing', onAudioPlaying);
    this.audio.addEventListener('canplay', onAudioPlaying);
    this.audio.addEventListener('timeupdate', onAudioTimeUpdate);
    this.audio.addEventListener('pause', onAudioPause);
    this.audio.addEventListener('ended', onAudioEnded);
    this.audioCleanups = [
      () => this.audio.removeEventListener?.('loadedmetadata', onAudioLoadedMeta),
      () => this.audio.removeEventListener?.('waiting', onAudioWaiting),
      () => this.audio.removeEventListener?.('stalled', onAudioWaiting),
      () => this.audio.removeEventListener?.('playing', onAudioPlaying),
      () => this.audio.removeEventListener?.('canplay', onAudioPlaying),
      () => this.audio.removeEventListener?.('timeupdate', onAudioTimeUpdate),
      () => this.audio.removeEventListener?.('pause', onAudioPause),
      () => this.audio.removeEventListener?.('ended', onAudioEnded),
    ];

    bus.registerVideo(() => {
      this.pause();
    });
  }

  private getLockedShot(): TimelineSlot | null {
    if (!this.source.lockedShotId) return null;
    return this.source.timeline.find((s) => s.id === this.source.lockedShotId) ?? null;
  }

  private findShotAt(timeSec: number): TimelineSlot | null {
    const list = this.source.timeline;
    if (list.length === 0) return null;
    for (let i = 0; i < list.length; i++) {
      const s = list[i];
      if (timeSec >= s.startSec - 0.005 && timeSec < s.endSec) return s;
    }
    const last = list[list.length - 1];
    if (timeSec >= last.startSec - 0.005) return last;
    return list[0];
  }

  private isSlotReady(idx: 0 | 1): boolean {
    if (this.slotFailed[idx]) return false;
    const el = this.slots[idx];
    return Boolean(el && (el.readyState >= 2 || el.videoWidth > 0));
  }

  private prewarmNext(slotIdx: 0 | 1, afterSec: number, excludeUrl?: string): void {
    const nextReady = this.source.timeline.find((s) => s.startSec >= afterSec - 0.02 && Boolean(s.clipUrl));
    if (nextReady?.clipUrl && nextReady.clipUrl !== excludeUrl) {
      this.loadIntoSlot(
        slotIdx,
        nextReady.clipUrl,
        Math.max(0, nextReady.trimInSec + (nextReady.syncNudgeMs ?? 0) / 1000),
        false,
      );
    }
  }

  private emitVisual(next: DeckVisualState): void {
    if (
      next.activeShotId === this.lastVisual.activeShotId &&
      next.activeSectionId === this.lastVisual.activeSectionId &&
      next.hasVideo === this.lastVisual.hasVideo
    ) {
      return;
    }
    this.lastVisual = next;
    this.onVisual?.(next);
  }

  private setSlotVisibility(idx: 0 | 1, visible: boolean, smooth = false): void {
    const el = this.slots[idx];
    if (!el) return;
    el.dataset.fade = smooth ? 'true' : 'false';
    el.dataset.active = visible ? 'true' : 'false';
  }

  private clearSlotListener(idx: 0 | 1): void {
    const fn = this.slotCleanups[idx];
    if (fn) {
      fn();
      this.slotCleanups[idx] = null;
    }
  }

  private resolveFreshSlotTarget(idx: 0 | 1, url: string, fallbackSec: number): number {
    const pending = this.pendingSlotSeek[idx];
    if (pending !== null) {
      this.pendingSlotSeek[idx] = null;
      return Math.max(0, pending);
    }
    const songT = this.getTime();
    const locked = this.getLockedShot();
    if (this.activeSlot === idx) {
      if (this.source.mode === 'master' && this.source.masterUrl === url && !locked) {
        return Math.max(0, songT);
      }
      const shot = locked ?? this.findShotAt(songT);
      if (shot && shot.clipUrl === url) {
        return Math.max(0, songT - shot.startSec + shot.trimInSec + (shot.syncNudgeMs ?? 0) / 1000);
      }
    } else {
      const upcoming = this.source.timeline.find(
        (s) => s.clipUrl === url && s.endSec >= songT - 0.02,
      );
      if (upcoming) {
        return Math.max(0, upcoming.trimInSec + (upcoming.syncNudgeMs ?? 0) / 1000);
      }
    }
    return Math.max(0, fallbackSec);
  }

  private releaseSlot(idx: 0 | 1): void {
    this.clearSlotListener(idx);
    const el = this.slots[idx];
    this.slotUrl[idx] = null;
    this.pendingSlotSeek[idx] = null;
    this.slotLastHardSeekAt[idx] = 0;
    this.slotBuffering[idx] = false;
    this.slotRetries[idx] = 0;
    this.slotFailed[idx] = false;
    if (!el) return;
    el.pause();
    el.playbackRate = 1;
    el.dataset.active = 'false';
    el.removeAttribute('src');
    try {
      el.load();
    } catch {
      // Ignore decoder reset errors during teardown
    }
  }

  private loadIntoSlot(idx: 0 | 1, url: string, desiredStartSec: number, isActiveTarget: boolean, retryAttempt = 0): void {
    const el = this.slots[idx];
    if (!el) return;
    if (retryAttempt === 0 && this.slotUrl[idx] === url) return;

    this.clearSlotListener(idx);
    this.pendingSlotSeek[idx] = null;
    this.slotLastHardSeekAt[idx] = 0;
    this.slotBuffering[idx] = false;
    this.slotRetries[idx] = retryAttempt;
    this.slotFailed[idx] = false;
    el.pause();
    el.playbackRate = 1;
    el.muted = true;
    el.playsInline = true;
    el.preload = 'auto';
    this.slotUrl[idx] = url;

    const onLoadedMeta = () => {
      if (this.disposed || this.slotUrl[idx] !== url) return;
      if (!Number.isFinite(el.duration) || el.duration <= 0) return;
      const maxT = Math.max(0, el.duration - 0.08);
      const freshTarget = this.resolveFreshSlotTarget(idx, url, desiredStartSec);
      const clamped = Math.max(0, Math.min(maxT, freshTarget));
      if (Math.abs(el.currentTime - clamped) > 0.04) {
        this.slotLastHardSeekAt[idx] = performance.now();
        try {
          el.currentTime = clamped;
        } catch (err) {
          console.warn('[video/deck] Failed to seek slot on loadedmetadata:', err);
        }
      }
      if (this.activeSlot === idx) {
        this.syncVideo(false);
      }
    };

    const onCanPlay = () => {
      if (this.disposed || this.slotUrl[idx] !== url) return;
      this.slotBuffering[idx] = false;
      this.slotFailed[idx] = false;
      if ((isActiveTarget || this.activeSlot === idx) && this.activeSlot === idx) {
        this.syncVideo(false);
      }
    };

    const onPlaying = () => {
      if (this.disposed || this.slotUrl[idx] !== url) return;
      this.slotBuffering[idx] = false;
      this.slotFailed[idx] = false;
      this.slotRetries[idx] = 0;
    };

    const onBuffering = () => {
      if (this.disposed || this.slotUrl[idx] !== url) return;
      if (el.readyState < 3) {
        this.slotBuffering[idx] = true;
      }
    };

    const onSeeked = () => {
      if (this.disposed || this.slotUrl[idx] !== url) return;
      this.slotBuffering[idx] = false;
      const pending = this.pendingSlotSeek[idx];
      if (pending !== null && Number.isFinite(el.duration) && el.duration > 0) {
        this.pendingSlotSeek[idx] = null;
        const maxT = Math.max(0, el.duration - 0.08);
        const clamped = Math.max(0, Math.min(maxT, pending));
        if (Math.abs(el.currentTime - clamped) > 0.08) {
          this.slotLastHardSeekAt[idx] = performance.now();
          try {
            el.currentTime = clamped;
          } catch (err) {
            console.warn('[video/deck] Failed to apply pending slot seek on seeked:', err);
          }
          return;
        }
      }
      el.playbackRate = 1;
      if (this.activeSlot === idx) {
        this.setSlotVisibility(idx, true);
        if (this.isPlaying() && !this.audioBuffering && el.paused && el.readyState >= 2) {
          void el.play().catch((err) => {
            if (!(err instanceof DOMException && err.name === 'AbortError')) {
              console.warn('[video/deck] Video slot resume after seek rejected:', err);
            }
          });
        }
      }
    };

    const onError = () => {
      if (this.disposed || this.slotUrl[idx] !== url) return;
      this.slotBuffering[idx] = false;
      if (this.slotRetries[idx] < MAX_SLOT_ERROR_RETRIES) {
        const nextAttempt = this.slotRetries[idx] + 1;
        const resumeTarget = this.resolveFreshSlotTarget(idx, url, desiredStartSec);
        console.warn(`[video/deck] Slot ${idx} media error, retrying (${nextAttempt}/${MAX_SLOT_ERROR_RETRIES})`);
        this.loadIntoSlot(idx, url, resumeTarget, this.activeSlot === idx, nextAttempt);
        return;
      }
      this.slotFailed[idx] = true;
      this.setSlotVisibility(idx, false);
      console.warn('[video/deck] Video slot failed to load media:', url);
    };

    el.addEventListener('loadedmetadata', onLoadedMeta, { once: true });
    el.addEventListener('canplay', onCanPlay);
    el.addEventListener('playing', onPlaying);
    el.addEventListener('waiting', onBuffering);
    el.addEventListener('stalled', onBuffering);
    el.addEventListener('seeked', onSeeked);
    el.addEventListener('error', onError);
    this.slotCleanups[idx] = () => {
      el.removeEventListener('loadedmetadata', onLoadedMeta);
      el.removeEventListener('canplay', onCanPlay);
      el.removeEventListener('playing', onPlaying);
      el.removeEventListener('waiting', onBuffering);
      el.removeEventListener('stalled', onBuffering);
      el.removeEventListener('seeked', onSeeked);
      el.removeEventListener('error', onError);
    };

    const loadUrl =
      retryAttempt > 0
        ? `${url}${url.includes('?') ? '&' : '?'}retry=${retryAttempt}`
        : url;
    el.src = loadUrl;
    el.load();
  }

  private syncElement(idx: 0 | 1, el: HTMLVideoElement | null, localT: number, force: boolean): void {
    if (!el || this.slotFailed[idx]) return;
    if (el.readyState < 1 || !Number.isFinite(el.duration) || el.duration <= 0) {
      if (force && Number.isFinite(localT) && localT >= 0) {
        this.pendingSlotSeek[idx] = localT;
      }
      return;
    }
    const maxT = Math.max(0, el.duration - 0.08);
    const clampedT = Math.max(0, Math.min(maxT, localT));

    // Strict boundary guard: hold paused at end of clip so browser never resets to 0.00s in a 60fps loop
    if (localT >= maxT) {
      if (el.playbackRate !== 1) el.playbackRate = 1;
      if (!el.paused) el.pause();
      if (el.seeking) {
        if (force) this.pendingSlotSeek[idx] = maxT;
      } else if (Math.abs(el.currentTime - maxT) > 0.12) {
        this.pendingSlotSeek[idx] = null;
        this.slotLastHardSeekAt[idx] = performance.now();
        try {
          el.currentTime = maxT;
        } catch (err) {
          console.warn('[video/deck] Failed to clamp slot at clip end:', err);
        }
      }
      return;
    }

    const shouldPlay = this.isPlaying() && !this.audioBuffering;

    if (force) {
      if (el.playbackRate !== 1) el.playbackRate = 1;
      if (el.seeking) {
        this.pendingSlotSeek[idx] = clampedT;
      } else if (Math.abs(el.currentTime - clampedT) > 0.04) {
        this.pendingSlotSeek[idx] = null;
        this.slotLastHardSeekAt[idx] = performance.now();
        try {
          el.currentTime = clampedT;
        } catch (err) {
          console.warn('[video/deck] Failed to seek video slot:', err);
        }
      }
    } else if (!el.seeking) {
      // Continuous 60fps playback: use gentle playbackRate lock for small drift (0.08-0.65s)
      // instead of aborting Chrome's active HTTP 206 Range buffer with keyframe seeks.
      const drift = clampedT - el.currentTime;
      const absDrift = Math.abs(drift);
      if (!shouldPlay) {
        if (el.playbackRate !== 1) el.playbackRate = 1;
      } else if (absDrift < RATE_LOCK_MIN_DRIFT_SEC) {
        if (el.playbackRate !== 1) el.playbackRate = 1;
      } else if (absDrift <= HARD_SEEK_MIN_DRIFT_SEC) {
        const nextRate = Math.max(0.94, Math.min(1.06, 1 + drift * 0.25));
        if (Math.abs(el.playbackRate - nextRate) > 0.005) {
          el.playbackRate = nextRate;
        }
      } else {
        const now = performance.now();
        const isActivelyBuffering = this.slotBuffering[idx] && el.readyState < 3;
        const canHardSeek =
          !isActivelyBuffering &&
          el.readyState >= 2 &&
          (this.slotLastHardSeekAt[idx] === 0 || now - this.slotLastHardSeekAt[idx] >= HARD_SEEK_COOLDOWN_MS);
        if (canHardSeek) {
          if (el.playbackRate !== 1) el.playbackRate = 1;
          this.pendingSlotSeek[idx] = null;
          this.slotLastHardSeekAt[idx] = now;
          try {
            el.currentTime = clampedT;
          } catch (err) {
            console.warn('[video/deck] Failed to resync drifted video slot:', err);
          }
        }
      }
    }

    if (shouldPlay && el.paused && el.readyState >= 2 && !el.seeking) {
      void el.play().catch((err) => {
        if (!(err instanceof DOMException && err.name === 'AbortError')) {
          console.warn('[video/deck] Video slot play rejected:', err);
        }
      });
    } else if (!shouldPlay && !el.paused) {
      el.pause();
    }
  }

  private getDuration(fallback = 0): number {
    return Number.isFinite(this.audio.duration) && this.audio.duration > 0 ? this.audio.duration : fallback;
  }

  public setLoop(enabled: boolean): void {
    this.loop = enabled;
    this.audio.loop = enabled && !this.source.lockedShotId;
  }

  public stop(): void {
    this.pause();
    const locked = this.getLockedShot();
    this.seek(locked ? locked.startSec : 0);
  }

  public bindSlots(slotA: HTMLVideoElement | null, slotB: HTMLVideoElement | null): void {
    if (this.slots[0] === slotA && this.slots[1] === slotB) return;

    this.releaseSlot(0);
    this.releaseSlot(1);

    this.slots = [slotA, slotB];
    this.activeSlot = 0;

    for (const idx of [0, 1] as const) {
      const el = this.slots[idx];
      if (el) {
        el.muted = true;
        el.playsInline = true;
        el.playbackRate = 1;
        el.dataset.active = 'false';
      }
    }

    this.syncVideo(true);
  }

  public setSource(next: DeckSource): void {
    this.source = next;
    this.audio.loop = this.loop && !next.lockedShotId;
    this.syncVideo(false);
  }

  public getTime(): number {
    if (this.pendingAudioSeek !== null) return this.pendingAudioSeek;
    return this.audio.currentTime || 0;
  }

  public isPlaying(): boolean {
    return !this.audio.paused && !this.audio.ended;
  }

  public async play(): Promise<void> {
    if (this.disposed) return;
    const locked = this.getLockedShot();
    if (locked) {
      const t = this.getTime();
      if (t < locked.startSec - 0.05 || t >= locked.endSec - 0.05) {
        if (this.audio.readyState >= 1) {
          this.pendingAudioSeek = null;
          this.audio.currentTime = locked.startSec;
        } else {
          this.pendingAudioSeek = locked.startSec;
        }
      }
    } else if (this.pendingAudioSeek !== null && this.audio.readyState >= 1) {
      const target = this.pendingAudioSeek;
      this.pendingAudioSeek = null;
      this.audio.currentTime = target;
    }
    bus.request('video');
    try {
      await this.audio.play();
    } catch (err) {
      console.warn('[video/deck] Audio play rejected:', err);
      return;
    }
    if (this.disposed) return;
    this.syncVideo(true);
    this.startLoop();
    this.onTick(this.getTime(), true);
  }

  public pause(): void {
    this.audioBuffering = false;
    this.audio.pause();
    this.slots[0]?.pause();
    this.slots[1]?.pause();
    this.stopLoop();
    bus.release('video');
    this.onTick(this.getTime(), false);
  }

  public seek(sec: number): void {
    const dur = this.getDuration(sec);
    const clamped = Math.max(0, Math.min(dur > 0 ? dur : sec, sec));
    if (this.audio.readyState >= 1) {
      this.pendingAudioSeek = null;
      try {
        this.audio.currentTime = clamped;
      } catch (err) {
        console.warn('[video/deck] Failed to seek audio:', err);
      }
    } else {
      this.pendingAudioSeek = clamped;
    }
    this.syncVideo(true);
    this.onTick(clamped, this.isPlaying());
  }

  private syncVideo(force = false): void {
    const songT = this.getTime();
    const locked = this.getLockedShot();

    // Enforce single-shot playback end cleanly (respecting loop setting)
    if (locked && this.isPlaying() && songT >= locked.endSec - 0.03) {
      if (this.loop) {
        this.audio.currentTime = locked.startSec;
        this.syncVideo(true);
        return;
      }
      this.pause();
      this.onTick(locked.endSec, false);
      return;
    }

    const shotAtTime = locked ?? this.findShotAt(songT);

    // Mode 1: Complete assembled master video
    if (this.source.mode === 'master' && this.source.masterUrl && !locked) {
      const standbyIdx: 0 | 1 = this.activeSlot === 0 ? 1 : 0;
      this.slots[standbyIdx]?.pause();
      this.setSlotVisibility(standbyIdx, false);

      this.loadIntoSlot(this.activeSlot, this.source.masterUrl, songT, true);
      const activeEl = this.slots[this.activeSlot];
      const masterReady = this.isSlotReady(this.activeSlot);
      this.setSlotVisibility(this.activeSlot, masterReady);
      this.syncElement(this.activeSlot, activeEl, songT, force);
      this.emitVisual({
        activeShotId: shotAtTime?.id ?? null,
        activeSectionId: shotAtTime?.sectionId ?? null,
        hasVideo: masterReady,
      });
      return;
    }

    // Mode 2: Live Progressive Multi-Shot Sequencer (or isolated Single Shot)
    if (shotAtTime && shotAtTime.clipUrl) {
      const clipUrl = shotAtTime.clipUrl;
      const nudgeSec = (shotAtTime.syncNudgeMs ?? 0) / 1000;
      const localT = Math.max(0, songT - shotAtTime.startSec + shotAtTime.trimInSec + nudgeSec);
      const standbyIdx: 0 | 1 = this.activeSlot === 0 ? 1 : 0;

      if (this.slotUrl[this.activeSlot] === clipUrl) {
        this.slots[standbyIdx]?.pause();
        this.setSlotVisibility(standbyIdx, false);
        const el = this.slots[this.activeSlot];
        this.setSlotVisibility(this.activeSlot, this.isSlotReady(this.activeSlot));
        this.syncElement(this.activeSlot, el, localT, force);
      } else if (this.slotUrl[standbyIdx] === clipUrl) {
        // Instant zero-flicker swap (or 250ms crossfade on dissolve/fade) to pre-buffered standby slot
        const smooth =
          !shotAtTime.chainedFromPrev &&
          !shotAtTime.lipSync &&
          (shotAtTime.transition === 'dissolve' || shotAtTime.transition === 'fade');
        const oldActive = this.activeSlot;
        this.slots[oldActive]?.pause();
        this.setSlotVisibility(oldActive, false, smooth);
        this.activeSlot = standbyIdx;
        const el = this.slots[this.activeSlot];
        this.setSlotVisibility(this.activeSlot, this.isSlotReady(this.activeSlot), smooth);
        const needsSeek = !el || el.readyState < 1 || Math.abs(el.currentTime - localT) > STANDBY_FORCE_DRIFT_SEC;
        this.syncElement(this.activeSlot, el, localT, needsSeek);
      } else {
        this.slots[standbyIdx]?.pause();
        this.setSlotVisibility(standbyIdx, false);
        this.setSlotVisibility(this.activeSlot, false);
        this.loadIntoSlot(this.activeSlot, clipUrl, localT, true);
        const el = this.slots[this.activeSlot];
        this.setSlotVisibility(this.activeSlot, this.isSlotReady(this.activeSlot));
        this.syncElement(this.activeSlot, el, localT, true);
      }

      // Lookahead pre-load next upcoming ready clip into standby slot
      if (!locked) {
        const nextStandby: 0 | 1 = this.activeSlot === 0 ? 1 : 0;
        this.prewarmNext(nextStandby, shotAtTime.endSec, clipUrl);
      }

      const activeReady = this.isSlotReady(this.activeSlot);
      this.emitVisual({
        activeShotId: shotAtTime.id,
        activeSectionId: shotAtTime.sectionId,
        hasVideo: activeReady,
      });
      return;
    }

    // Playhead is over an unrendered / rendering / failed slot: hide video cleanly so sketch/cover shows without stopping audio
    this.slots[0]?.pause();
    this.slots[1]?.pause();
    this.setSlotVisibility(0, false);
    this.setSlotVisibility(1, false);

    // Pre-warm Slot 0 with the next upcoming ready clip so video resumes seamlessly at the next cut
    if (!locked) {
      this.prewarmNext(0, songT);
    }

    this.emitVisual({
      activeShotId: shotAtTime?.id ?? null,
      activeSectionId: shotAtTime?.sectionId ?? null,
      hasVideo: false,
    });
  }

  private startLoop(): void {
    if (this.rafId !== null) return;
    const step = () => {
      if (this.disposed || !this.isPlaying()) {
        this.rafId = null;
        return;
      }
      this.syncVideo(false);
      if (this.disposed || !this.isPlaying()) {
        this.rafId = null;
        return;
      }
      this.onTick(this.getTime(), true);
      this.rafId = requestAnimationFrame(step);
    };
    this.rafId = requestAnimationFrame(step);
  }

  private stopLoop(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  public dispose(): void {
    this.disposed = true;
    this.audioBuffering = false;
    this.pendingAudioSeek = null;
    this.stopLoop();
    for (const cleanup of this.audioCleanups) cleanup();
    this.audioCleanups = [];
    this.releaseSlot(0);
    this.releaseSlot(1);
    this.slots = [null, null];
    this.audio.pause();
    this.audio.removeAttribute?.('src');
    this.audio.src = '';
    try {
      this.audio.load?.();
    } catch {
      // Ignore audio reset errors during teardown
    }
    bus.release('video');
  }
}
