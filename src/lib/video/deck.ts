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
export class Deck {
  private audio: HTMLAudioElement;
  private slots: [HTMLVideoElement | null, HTMLVideoElement | null] = [null, null];
  private activeSlot: 0 | 1 = 0;
  private slotUrl: [string | null, string | null] = [null, null];
  private slotCleanups: [(() => void) | null, (() => void) | null] = [null, null];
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

    this.audio.addEventListener('ended', () => {
      if (this.loop) {
        const locked = this.getLockedShot();
        this.seek(locked ? locked.startSec : 0);
        void this.play();
        return;
      }
      this.pause();
      this.onTick(this.audio.duration || 0, false);
    });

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

  private isSlotReady(el: HTMLVideoElement | null): boolean {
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

  private loadIntoSlot(idx: 0 | 1, url: string, desiredStartSec: number, isActiveTarget: boolean): void {
    const el = this.slots[idx];
    if (!el) return;
    if (this.slotUrl[idx] === url) return;

    this.clearSlotListener(idx);
    el.pause();
    el.muted = true;
    el.playsInline = true;
    el.preload = 'auto';
    this.slotUrl[idx] = url;

    const onLoadedMeta = () => {
      if (this.disposed || this.slotUrl[idx] !== url) return;
      if (!Number.isFinite(el.duration) || el.duration <= 0) return;
      const maxT = Math.max(0, el.duration - 0.08);
      const clamped = Math.max(0, Math.min(maxT, desiredStartSec));
      try {
        el.currentTime = clamped;
      } catch {
        // ignore unbuffered seek
      }
      if (isActiveTarget && this.activeSlot === idx) {
        this.syncVideo(true);
      }
    };

    const onCanPlay = () => {
      if (this.disposed || this.slotUrl[idx] !== url) return;
      if (isActiveTarget && this.activeSlot === idx) {
        this.syncVideo(false);
      }
    };

    const onSeeked = () => {
      if (this.disposed || this.slotUrl[idx] !== url) return;
      if (this.activeSlot === idx) {
        this.setSlotVisibility(idx, true);
        if (this.isPlaying() && el.paused && el.readyState >= 2) {
          void el.play().catch(() => {});
        }
      }
    };

    el.addEventListener('loadedmetadata', onLoadedMeta, { once: true });
    el.addEventListener('canplay', onCanPlay);
    el.addEventListener('seeked', onSeeked);
    this.slotCleanups[idx] = () => {
      el.removeEventListener('loadedmetadata', onLoadedMeta);
      el.removeEventListener('canplay', onCanPlay);
      el.removeEventListener('seeked', onSeeked);
    };

    el.src = url;
    el.load();
  }

  private syncElement(el: HTMLVideoElement | null, localT: number, force: boolean): void {
    if (!el || el.readyState < 1 || !Number.isFinite(el.duration) || el.duration <= 0) return;
    const maxT = Math.max(0, el.duration - 0.08);
    const clampedT = Math.max(0, Math.min(maxT, localT));

    // Strict boundary guard: hold paused at end of clip so browser never resets to 0.00s in a 60fps loop
    if (localT >= maxT) {
      if (!el.paused) el.pause();
      if (!el.seeking && Math.abs(el.currentTime - maxT) > 0.12) {
        try {
          el.currentTime = maxT;
        } catch {
          // ignore
        }
      }
      return;
    }

    if (!el.seeking && (force || Math.abs(el.currentTime - clampedT) > 0.06)) {
      try {
        el.currentTime = clampedT;
      } catch {
        // ignore unbuffered seek
      }
    }

    if (this.isPlaying() && el.paused && el.readyState >= 2) {
      void el.play().catch(() => {});
    } else if (!this.isPlaying() && !el.paused) {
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

    this.clearSlotListener(0);
    this.clearSlotListener(1);
    this.slots[0]?.pause();
    this.slots[1]?.pause();

    this.slots = [slotA, slotB];
    this.slotUrl = [null, null];
    this.activeSlot = 0;

    for (const idx of [0, 1] as const) {
      const el = this.slots[idx];
      if (el) {
        el.muted = true;
        el.playsInline = true;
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
        this.audio.currentTime = locked.startSec;
      }
    }
    bus.request('video');
    try {
      await this.audio.play();
    } catch {
      return;
    }
    this.syncVideo(true);
    this.startLoop();
    this.onTick(this.getTime(), true);
  }

  public pause(): void {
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
    this.audio.currentTime = clamped;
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
      const masterReady = this.isSlotReady(activeEl);
      this.setSlotVisibility(this.activeSlot, masterReady);
      this.syncElement(activeEl, songT, force);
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
        this.setSlotVisibility(this.activeSlot, this.isSlotReady(el));
        this.syncElement(el, localT, force);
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
        this.setSlotVisibility(this.activeSlot, this.isSlotReady(el), smooth);
        this.syncElement(el, localT, true);
      } else {
        this.slots[standbyIdx]?.pause();
        this.setSlotVisibility(standbyIdx, false);
        this.setSlotVisibility(this.activeSlot, false);
        this.loadIntoSlot(this.activeSlot, clipUrl, localT, true);
        const el = this.slots[this.activeSlot];
        this.setSlotVisibility(this.activeSlot, this.isSlotReady(el));
        this.syncElement(el, localT, true);
      }

      // Lookahead pre-load next upcoming ready clip into standby slot
      if (!locked) {
        const nextStandby: 0 | 1 = this.activeSlot === 0 ? 1 : 0;
        this.prewarmNext(nextStandby, shotAtTime.endSec, clipUrl);
      }

      const activeReady = this.isSlotReady(this.slots[this.activeSlot]);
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
    this.stopLoop();
    this.clearSlotListener(0);
    this.clearSlotListener(1);
    this.slots[0]?.pause();
    this.slots[1]?.pause();
    this.audio.pause();
    this.audio.src = '';
    bus.release('video');
  }
}
