function createAudioElement(): HTMLAudioElement {
  const el =
    typeof Audio !== 'undefined'
      ? new Audio()
      : ({
          crossOrigin: '',
          preload: '',
          currentTime: 0,
          duration: 0,
          readyState: 0,
          volume: 1,
          paused: true,
          seeking: false,
          src: '',
          getAttribute: () => '',
          setAttribute: () => {},
          addEventListener: () => {},
          removeAttribute: () => {},
          load: () => {},
          pause: () => {},
          play: async () => {},
        } as unknown as HTMLAudioElement);
  el.crossOrigin = 'anonymous';
  el.preload = 'auto';
  return el;
}

function resolveUrl(url: string): string {
  if (!url) return '';
  try {
    return typeof window !== 'undefined' ? new URL(url, window.location.href).href : url;
  } catch (err) {
    console.warn('[audio/deck] Failed to resolve audio URL:', err);
    return url;
  }
}

function clampUnit(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function isDocumentHidden(): boolean {
  return typeof document !== 'undefined' && document.hidden === true;
}

function activatePlaybackAudioSession(): void {
  if (typeof navigator === 'undefined') return;
  try {
    const nav = navigator as Navigator & { audioSession?: { type: string } };
    if (nav.audioSession && nav.audioSession.type !== 'playback') {
      nav.audioSession.type = 'playback';
    }
  } catch {
    // Browser does not expose mutable audioSession
  }
}

function buildRetryUrl(baseUrl: string, attempt: number): string {
  if (!baseUrl || attempt < 2) return baseUrl;
  try {
    const parsed = new URL(
      baseUrl,
      typeof window !== 'undefined' ? window.location.href : 'https://app.rawchunks.space',
    );
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return baseUrl;
    if (parsed.searchParams.has('X-Amz-Signature') || parsed.searchParams.has('Signature')) {
      return baseUrl;
    }
    parsed.searchParams.set('_r', String(attempt));
    return parsed.toString();
  } catch {
    return baseUrl;
  }
}

function stopDeckSilent(deck: HTMLAudioElement): void {
  try {
    deck.pause();
    deck.currentTime = 0;
    deck.volume = 0;
  } catch (err) {
    console.warn('[audio/deck] Failed to reset media element:', err);
  }
}

const MAX_RECOVERY_ATTEMPTS = 4;
const RECOVERY_BACKOFF_MS = [400, 1000, 2200, 4000] as const;
const STALL_WATCHDOG_MS = 6000;

export class AudioDeck {
  private deckA: HTMLAudioElement;
  private deckB: HTMLAudioElement;
  private activeDeck: HTMLAudioElement;
  private standbyDeck: HTMLAudioElement;

  private isPlaying = false;
  private duration = 0;
  private masterVolume = 1;
  private pendingSeek: number | null = null;
  private lastSeekTarget: number | null = null;
  private pendingPlay = false;
  private buffering = false;
  private resetting = false;
  private trackSwitchId = 0;
  private retryCount = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private stallTimer: ReturnType<typeof setTimeout> | null = null;
  private lastProgressTime = 0;
  private recoveryProgressAnchor = 0;
  private baseSourceUrl = '';
  private standbyBaseUrl = '';
  private pendingPreloadUrl: string | null = null;
  private fadeRafId: number | null = null;
  private fadeTimerId: ReturnType<typeof setTimeout> | null = null;
  private fadeComplete: (() => void) | null = null;
  private fadeMode: 'in' | 'out' | null = null;
  private fadeOutDeck: HTMLAudioElement | null = null;
  private isAutoOverlap = false;

  private onTimeUpdateCallback: ((time: number) => void) | null = null;
  private onDurationCallback: ((duration: number) => void) | null = null;
  private onEndCallback: (() => void) | null = null;
  private onBufferingCallback: ((buffering: boolean) => void) | null = null;
  private onErrorCallback: ((err: Event) => void) | null = null;
  private onExternalPauseCallback: (() => void) | null = null;

  constructor() {
    this.deckA = createAudioElement();
    this.deckB = createAudioElement();
    this.activeDeck = this.deckA;
    this.standbyDeck = this.deckB;

    this.attachDeckListeners(this.deckA);
    this.attachDeckListeners(this.deckB);

    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', () => {
        if (document.hidden) {
          if (this.fadeComplete) {
            this.finalizeActiveFade();
          }
        }
        this.reconcileVolume();
      });
    }
  }

  private cancelFadeFrame(): void {
    if (this.fadeRafId !== null && typeof cancelAnimationFrame !== 'undefined') {
      cancelAnimationFrame(this.fadeRafId);
      this.fadeRafId = null;
    }
    if (this.fadeTimerId !== null) {
      clearTimeout(this.fadeTimerId);
      this.fadeTimerId = null;
    }
    this.fadeComplete = null;
    this.fadeMode = null;
  }

  private finalizeActiveFade(): void {
    const finish = this.fadeComplete;
    if (!finish) return;
    finish();
  }

  private reconcileVolume(): void {
    if (!this.isPlaying || this.fadeComplete !== null || this.resetting) return;
    try {
      if (Math.abs(this.activeDeck.volume - this.masterVolume) > 0.001) {
        this.activeDeck.volume = this.masterVolume;
      }
    } catch {
      // Ignore read-only hardware volume environments (e.g. iOS Safari)
    }
  }

  private ramp(
    durationMs: number,
    mode: 'in' | 'out',
    onStep: (progress: number) => boolean,
    onComplete: () => void,
  ): void {
    this.cancelFadeFrame();
    if (
      isDocumentHidden() ||
      typeof requestAnimationFrame === 'undefined' ||
      typeof performance === 'undefined'
    ) {
      onComplete();
      return;
    }
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      this.cancelFadeFrame();
      onComplete();
    };
    this.fadeComplete = finish;
    this.fadeMode = mode;
    this.fadeTimerId = setTimeout(finish, Math.max(durationMs + 40, 60));

    const startTime = performance.now();
    const tick = (now: number) => {
      if (finished) return;
      if (isDocumentHidden()) {
        finish();
        return;
      }
      const t = clampUnit((now - startTime) / durationMs);
      if (onStep(t) === false) {
        this.cancelFadeFrame();
        return;
      }
      if (t < 1) {
        this.fadeRafId = requestAnimationFrame(tick);
      } else {
        finish();
      }
    };
    this.fadeRafId = requestAnimationFrame(tick);
  }

  private clearRetryTimer(): void {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private clearStallWatchdog(): void {
    if (this.stallTimer !== null) {
      clearTimeout(this.stallTimer);
      this.stallTimer = null;
    }
  }

  private armStallWatchdog(deck: HTMLAudioElement): void {
    this.clearStallWatchdog();
    if (deck !== this.activeDeck || this.resetting || !this.isPlaying) return;
    const watchSwitchId = this.trackSwitchId;
    const anchorTime = Number.isFinite(deck.currentTime) ? deck.currentTime : this.lastProgressTime;
    this.stallTimer = setTimeout(() => {
      this.stallTimer = null;
      if (watchSwitchId !== this.trackSwitchId || deck !== this.activeDeck || !this.isPlaying || this.resetting) {
        return;
      }
      if (Number.isFinite(deck.currentTime) && deck.currentTime > anchorTime + 0.05 && !deck.paused) {
        this.lastProgressTime = deck.currentTime;
        this.setBuffering(false);
        return;
      }
      const resumePos =
        this.pendingSeek ??
        this.lastSeekTarget ??
        (Number.isFinite(deck.currentTime) && deck.currentTime > 0 ? deck.currentTime : 0);
      if (this.scheduleRecovery(deck, resumePos, 'stalled')) {
        return;
      }
      console.error('[audio/deck] Playback stalled past recovery budget');
      this.clearRetryTimer();
      this.isPlaying = false;
      this.pendingPlay = false;
      this.lastSeekTarget = null;
      this.setBuffering(false);
      this.onErrorCallback?.(new Event('stalled'));
    }, STALL_WATCHDOG_MS);
  }

  private scheduleRecovery(deck: HTMLAudioElement, resumePos: number, reason: string): boolean {
    const baseSrc = this.baseSourceUrl || deck.getAttribute('src') || deck.src;
    const hadPlayIntent = this.isPlaying || this.pendingPlay;
    if (
      deck !== this.activeDeck ||
      this.resetting ||
      !hadPlayIntent ||
      !baseSrc ||
      this.retryCount >= MAX_RECOVERY_ATTEMPTS
    ) {
      return false;
    }
    this.retryCount += 1;
    const attempt = this.retryCount;
    const delayMs = RECOVERY_BACKOFF_MS[Math.min(attempt - 1, RECOVERY_BACKOFF_MS.length - 1)] ?? 400;
    const retrySwitchId = this.trackSwitchId;
    const safeResume = Number.isFinite(resumePos) && resumePos > 0 ? resumePos : 0;
    this.setBuffering(true);
    this.clearRetryTimer();
    this.clearStallWatchdog();
    console.warn(
      `[audio/deck] Active deck ${reason}, retrying (${attempt}/${MAX_RECOVERY_ATTEMPTS}) in ${delayMs}ms at ${safeResume.toFixed(2)}s`,
    );
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (retrySwitchId !== this.trackSwitchId || deck !== this.activeDeck || !this.isPlaying || this.resetting) {
        return;
      }
      this.pendingPlay = true;
      this.pendingSeek = safeResume;
      this.lastSeekTarget = safeResume > 0 ? safeResume : null;
      this.recoveryProgressAnchor = safeResume;
      try {
        deck.src = buildRetryUrl(baseSrc, attempt);
        deck.load();
        this.armStallWatchdog(deck);
      } catch (retryErr) {
        console.error('[audio/deck] Retry load failed:', retryErr);
        this.isPlaying = false;
        this.pendingPlay = false;
        this.lastSeekTarget = null;
        this.setBuffering(false);
        this.onErrorCallback?.(new Event('error'));
      }
    }, delayMs);
    return true;
  }

  private setBuffering(next: boolean): void {
    if (this.buffering === next) return;
    this.buffering = next;
    this.onBufferingCallback?.(next);
  }

  private flushPendingPreload(): void {
    if (!this.pendingPreloadUrl || this.fadeOutDeck === this.standbyDeck) return;
    const url = this.pendingPreloadUrl;
    this.pendingPreloadUrl = null;
    this.preloadNext(url);
  }

  private attachDeckListeners(deck: HTMLAudioElement) {
    deck.addEventListener('timeupdate', () => {
      if (
        deck !== this.activeDeck ||
        !this.isPlaying ||
        this.resetting ||
        deck.paused ||
        this.pendingSeek !== null ||
        deck.seeking
      ) {
        return;
      }
      this.reconcileVolume();
      if (deck.currentTime > this.lastProgressTime + 0.01 || this.lastProgressTime === 0) {
        this.lastProgressTime = deck.currentTime;
        this.clearStallWatchdog();
      }
      if (this.retryCount > 0 && Math.abs(deck.currentTime - this.recoveryProgressAnchor) >= 0.5) {
        this.retryCount = 0;
      }
      if (this.buffering) {
        this.setBuffering(false);
      }
      if (this.onTimeUpdateCallback) {
        this.onTimeUpdateCallback(deck.currentTime);
      }
    });

    const applyPendingSeekAndDuration = () => {
      if (deck !== this.activeDeck || this.resetting) return;
      if (!isNaN(deck.duration) && deck.duration > 0 && isFinite(deck.duration)) {
        this.duration = deck.duration;
        if (this.onDurationCallback) {
          this.onDurationCallback(this.duration);
        }
      }
      if (this.pendingSeek !== null && deck.readyState >= 1) {
        const target = this.pendingSeek;
        this.pendingSeek = null;
        this.lastSeekTarget = target;
        try {
          deck.currentTime = target;
        } catch (err) {
          console.warn('[audio/deck] Failed to apply pending seek:', err);
        }
      }
    };

    deck.addEventListener('loadedmetadata', applyPendingSeekAndDuration);
    deck.addEventListener('durationchange', applyPendingSeekAndDuration);
    deck.addEventListener('waiting', () => {
      if (deck !== this.activeDeck || this.resetting || !this.isPlaying) return;
      this.setBuffering(true);
      this.armStallWatchdog(deck);
    });
    deck.addEventListener('stalled', () => {
      if (deck !== this.activeDeck || this.resetting || !this.isPlaying) return;
      this.setBuffering(true);
      this.armStallWatchdog(deck);
    });
    deck.addEventListener('seeking', () => {
      if (deck !== this.activeDeck || this.resetting) return;
      this.setBuffering(true);
    });
    deck.addEventListener('playing', () => {
      if (deck !== this.activeDeck || this.resetting) return;
      this.clearStallWatchdog();
      this.setBuffering(false);
      this.reconcileVolume();
    });
    deck.addEventListener('seeked', () => {
      if (deck !== this.activeDeck || this.resetting) return;
      this.lastSeekTarget = null;
      this.setBuffering(false);
      if (this.onTimeUpdateCallback) {
        this.onTimeUpdateCallback(deck.currentTime);
      }
    });
    deck.addEventListener('pause', () => {
      if (deck !== this.activeDeck || this.resetting) return;
      this.setBuffering(false);
      if (
        this.isPlaying &&
        !this.pendingPlay &&
        !deck.ended &&
        this.fadeMode !== 'out' &&
        this.retryTimer === null
      ) {
        this.clearStallWatchdog();
        this.cancelFadeFrame();
        this.isPlaying = false;
        this.onExternalPauseCallback?.();
      }
    });
    deck.addEventListener('canplay', () => {
      if (deck !== this.activeDeck || this.resetting) return;
      applyPendingSeekAndDuration();
      if (!deck.seeking) {
        this.setBuffering(false);
      }
      if (this.pendingPlay && this.isPlaying && deck.paused) {
        this.pendingPlay = false;
        const currentSwitchId = this.trackSwitchId;
        activatePlaybackAudioSession();
        this.startDeckEnvelope(deck);
        const playPromise = deck.play();
        if (playPromise !== undefined) {
          playPromise.catch((err) => {
            this.handlePlayRejection(deck, currentSwitchId, err);
          });
        }
      }
    });

    deck.addEventListener('ended', () => {
      if (deck === this.fadeOutDeck) {
        stopDeckSilent(deck);
        this.fadeOutDeck = null;
        this.flushPendingPreload();
        return;
      }
      if (deck !== this.activeDeck) return;
      const knownDur = Number.isFinite(deck.duration) && deck.duration > 0 ? deck.duration : 0;
      const isPrematureTruncation =
        this.isPlaying &&
        knownDur > 5 &&
        deck.currentTime > 0.5 &&
        knownDur - deck.currentTime > 2.0 &&
        !deck.seeking;
      if (isPrematureTruncation && this.scheduleRecovery(deck, deck.currentTime, 'truncated stream')) {
        return;
      }
      this.clearRetryTimer();
      this.clearStallWatchdog();
      this.isPlaying = false;
      this.pendingPlay = false;
      this.lastSeekTarget = null;
      this.setBuffering(false);
      if (this.onEndCallback) {
        this.onEndCallback();
      }
      if (this.onTimeUpdateCallback) {
        this.onTimeUpdateCallback(0);
      }
    });

    deck.addEventListener('error', (e) => {
      if (deck !== this.activeDeck || this.resetting) return;
      const resumePos =
        this.pendingSeek ??
        this.lastSeekTarget ??
        (Number.isFinite(deck.currentTime) && deck.currentTime > 0 ? deck.currentTime : 0);

      if (this.scheduleRecovery(deck, resumePos, 'load error')) {
        return;
      }

      console.error('[audio/deck] Audio playback error:', e);
      this.clearRetryTimer();
      this.clearStallWatchdog();
      this.isPlaying = false;
      this.pendingPlay = false;
      this.lastSeekTarget = null;
      this.setBuffering(false);
      this.onErrorCallback?.(e);
    });
  }

  private handlePlayRejection(deck: HTMLAudioElement, switchId: number, err: unknown): void {
    if (switchId !== this.trackSwitchId || deck !== this.activeDeck || !this.isPlaying || this.resetting) {
      return;
    }
    const errName = err instanceof DOMException || err instanceof Error ? err.name : '';
    if (errName === 'AbortError') {
      if (deck.readyState < 2) {
        this.pendingPlay = true;
        this.armStallWatchdog(deck);
      }
      return;
    }
    if (deck.readyState < 2) {
      this.pendingPlay = true;
      this.armStallWatchdog(deck);
      return;
    }
    if (errName === 'NotAllowedError') {
      console.warn('[audio/deck] Playback blocked by browser autoplay policy:', err);
      this.clearRetryTimer();
      this.clearStallWatchdog();
      this.cancelFadeFrame();
      this.isPlaying = false;
      this.pendingPlay = false;
      this.setBuffering(false);
      this.onExternalPauseCallback?.();
      return;
    }
    const resumePos =
      this.pendingSeek ??
      this.lastSeekTarget ??
      (Number.isFinite(deck.currentTime) && deck.currentTime > 0 ? deck.currentTime : 0);
    if (this.scheduleRecovery(deck, resumePos, `play rejected (${errName || 'unknown'})`)) {
      return;
    }
    console.warn('[audio/deck] Playback interrupted past recovery budget:', err);
    this.clearRetryTimer();
    this.clearStallWatchdog();
    this.cancelFadeFrame();
    this.isPlaying = false;
    this.pendingPlay = false;
    this.setBuffering(false);
    this.onErrorCallback?.(new Event('error'));
  }

  private cancelActiveFade() {
    this.cancelFadeFrame();
    if (this.fadeOutDeck) {
      stopDeckSilent(this.fadeOutDeck);
      this.fadeOutDeck = null;
    }
  }

  /**
   * Applies a smooth sine fade-in on start, or an equal-power (sin/cos) crossfade
   * when transitioning from an outgoing deck on manual switch or auto-advance.
   * When document.hidden is true, completes immediately at masterVolume so background
   * playback never stalls at reduced gain while requestAnimationFrame is suspended.
   */
  private startDeckEnvelope(incoming: HTMLAudioElement) {
    this.cancelFadeFrame();

    const outgoing =
      this.fadeOutDeck && this.fadeOutDeck !== incoming && !this.fadeOutDeck.paused
        ? this.fadeOutDeck
        : null;

    if (isDocumentHidden()) {
      if (this.fadeOutDeck && this.fadeOutDeck !== incoming) {
        stopDeckSilent(this.fadeOutDeck);
      }
      this.fadeOutDeck = null;
      try {
        incoming.volume = this.masterVolume;
      } catch {}
      this.flushPendingPreload();
      return;
    }

    if (!outgoing) {
      if (this.fadeOutDeck && this.fadeOutDeck !== incoming) {
        stopDeckSilent(this.fadeOutDeck);
      }
      this.fadeOutDeck = null;

      const baseGain = this.masterVolume * 0.22;
      try {
        incoming.volume = clampUnit(baseGain);
      } catch {}

      this.ramp(
        140,
        'in',
        (t) => {
          const currentStart = this.masterVolume * 0.22;
          const inGain = currentStart + Math.sin(t * Math.PI * 0.5) * (this.masterVolume - currentStart);
          try {
            incoming.volume = clampUnit(inGain);
          } catch {}
          return true;
        },
        () => {
          try {
            incoming.volume = this.masterVolume;
          } catch {}
        },
      );
      return;
    }

    const durationMs = this.isAutoOverlap ? 420 : 320;
    const startOutgoingVol = outgoing.volume > 0 ? outgoing.volume : this.masterVolume;
    try {
      incoming.volume = this.masterVolume * 0.18;
    } catch {}

    this.ramp(
      durationMs,
      'in',
      (t) => {
        const angle = t * Math.PI * 0.5;
        try {
          incoming.volume = clampUnit(Math.sin(angle) * this.masterVolume);
          outgoing.volume = clampUnit(Math.cos(angle) * startOutgoingVol);
        } catch {}
        return true;
      },
      () => {
        try {
          incoming.volume = this.masterVolume;
        } catch (err) {
          console.warn('[audio/deck] Failed to restore incoming volume:', err);
        }
        stopDeckSilent(outgoing);
        this.fadeOutDeck = null;
        this.flushPendingPreload();
      },
    );
  }

  public setOnTimeUpdate(cb: (time: number) => void) {
    this.onTimeUpdateCallback = cb;
  }

  public setOnDuration(cb: (duration: number) => void) {
    this.onDurationCallback = cb;
  }

  public setOnEnd(cb: () => void) {
    this.onEndCallback = cb;
  }

  public setOnBuffering(cb: ((buffering: boolean) => void) | null): () => void {
    this.onBufferingCallback = cb;
    return () => {
      if (this.onBufferingCallback === cb) {
        this.onBufferingCallback = null;
      }
    };
  }

  public setOnError(cb: ((err: Event) => void) | null): () => void {
    this.onErrorCallback = cb;
    return () => {
      if (this.onErrorCallback === cb) {
        this.onErrorCallback = null;
      }
    };
  }

  public setOnExternalPause(cb: (() => void) | null): () => void {
    this.onExternalPauseCallback = cb;
    return () => {
      if (this.onExternalPauseCallback === cb) {
        this.onExternalPauseCallback = null;
      }
    };
  }

  public isBuffering(): boolean {
    return this.buffering;
  }

  public preloadNext(url: string) {
    if (!url) return;
    const resolved = resolveUrl(url);
    if (!resolved) return;
    if (resolveUrl(this.standbyBaseUrl || this.standbyDeck.src) === resolved) {
      this.pendingPreloadUrl = null;
      return;
    }
    if (this.fadeOutDeck === this.standbyDeck) {
      this.pendingPreloadUrl = url;
      return;
    }
    this.pendingPreloadUrl = null;
    try {
      stopDeckSilent(this.standbyDeck);
      this.standbyBaseUrl = url;
      this.standbyDeck.src = url;
      this.standbyDeck.load();
    } catch (err) {
      console.warn('[audio/deck] Standby preload failed:', err);
    }
  }

  /**
   * Swaps the active deck out and fades it down smoothly so the new activeDeck is
   * immediately isolated at 0s (zero stale timeupdate events) while avoiding sharp cuts.
   */
  public stopImmediate(hard = false) {
    this.trackSwitchId++;
    this.clearRetryTimer();
    this.clearStallWatchdog();
    this.retryCount = 0;
    this.isAutoOverlap = false;
    this.lastSeekTarget = null;
    this.lastProgressTime = 0;
    this.recoveryProgressAnchor = 0;
    this.setBuffering(false);

    if (
      !hard &&
      !isDocumentHidden() &&
      !this.activeDeck.paused &&
      this.activeDeck.currentTime > 0 &&
      typeof requestAnimationFrame !== 'undefined' &&
      typeof performance !== 'undefined'
    ) {
      this.cancelFadeFrame();
      if (this.fadeOutDeck && this.fadeOutDeck !== this.activeDeck) {
        stopDeckSilent(this.fadeOutDeck);
      }

      const outgoing = this.activeDeck;
      const prevBase = this.baseSourceUrl;
      this.activeDeck = this.standbyDeck;
      this.standbyDeck = outgoing;
      this.baseSourceUrl = this.standbyBaseUrl;
      this.standbyBaseUrl = prevBase;
      this.fadeOutDeck = outgoing;

      this.resetting = true;
      this.isPlaying = false;
      this.pendingPlay = false;
      this.pendingSeek = 0;
      try {
        this.activeDeck.pause();
        this.activeDeck.currentTime = 0;
      } catch (err) {
        console.warn('[audio/deck] Failed to reset incoming deck:', err);
      }
      this.resetting = false;

      const startVol = outgoing.volume > 0 ? outgoing.volume : this.masterVolume;
      this.ramp(
        300,
        'out',
        (t) => {
          if (this.fadeOutDeck !== outgoing) return false;
          try {
            outgoing.volume = clampUnit(Math.cos(t * Math.PI * 0.5) * startVol);
          } catch (err) {
            console.warn('[audio/deck] Failed to fade outgoing deck:', err);
          }
          return true;
        },
        () => {
          stopDeckSilent(outgoing);
          if (this.fadeOutDeck === outgoing) {
            this.fadeOutDeck = null;
            this.flushPendingPreload();
          }
        },
      );
      return;
    }

    this.cancelActiveFade();
    this.resetting = true;
    this.isPlaying = false;
    this.pendingPlay = false;
    this.pendingSeek = 0;
    try {
      this.activeDeck.pause();
      this.activeDeck.currentTime = 0;
    } catch (err) {
      console.warn('[audio/deck] Failed to pause active deck:', err);
    }
    try {
      this.standbyDeck.pause();
      this.standbyDeck.currentTime = 0;
    } catch (err) {
      console.warn('[audio/deck] Failed to pause standby deck:', err);
    }
    this.resetting = false;
  }

  public reset() {
    this.pendingPreloadUrl = null;
    this.lastSeekTarget = null;
    this.baseSourceUrl = '';
    this.standbyBaseUrl = '';
    this.fadeOutDeck = null;
    this.stopImmediate(true);
    this.pendingSeek = null;
    this.duration = 0;
    for (const el of [this.deckA, this.deckB]) {
      try {
        el.removeAttribute('src');
        el.load();
      } catch (err) {
        console.warn('[audio/deck] Failed to clear deck source on reset:', err);
      }
    }
  }

  public load(url: string, allowAutoOverlap = false) {
    if (!url) return;
    this.trackSwitchId++;
    this.clearRetryTimer();
    this.clearStallWatchdog();
    this.retryCount = 0;
    this.isAutoOverlap = allowAutoOverlap;
    this.lastSeekTarget = null;
    this.lastProgressTime = 0;
    this.recoveryProgressAnchor = 0;
    this.setBuffering(false);
    const resolved = resolveUrl(url);
    const activeResolved = resolveUrl(this.baseSourceUrl || this.activeDeck.src);

    if (!this.activeDeck.paused && Boolean(activeResolved) && activeResolved !== resolved) {
      if (this.fadeOutDeck && this.fadeOutDeck !== this.activeDeck) {
        stopDeckSilent(this.fadeOutDeck);
      }
      const previousDeck = this.activeDeck;
      const prevBase = this.baseSourceUrl;
      this.activeDeck = this.standbyDeck;
      this.standbyDeck = previousDeck;
      this.baseSourceUrl = this.standbyBaseUrl;
      this.standbyBaseUrl = prevBase;
      this.fadeOutDeck = previousDeck;
    } else if (!this.fadeOutDeck || this.fadeOutDeck.paused) {
      this.cancelActiveFade();
    }

    this.resetting = true;
    this.isPlaying = false;
    this.pendingPlay = false;
    this.pendingSeek = 0;
    this.duration = 0;

    const currentActiveResolved = resolveUrl(this.baseSourceUrl || this.activeDeck.src);
    const currentStandbyResolved = resolveUrl(this.standbyBaseUrl || this.standbyDeck.src);

    if (currentActiveResolved === resolved) {
      this.baseSourceUrl = url;
      try {
        this.activeDeck.pause();
        this.activeDeck.currentTime = 0;
      } catch (err) {
        console.warn('[audio/deck] Failed to reset matched active deck:', err);
      }
      this.resetting = false;
      this.flushPendingPreload();
      return;
    }

    if (currentStandbyResolved === resolved && this.fadeOutDeck !== this.standbyDeck) {
      try {
        this.activeDeck.pause();
        this.activeDeck.currentTime = 0;
      } catch (err) {
        console.warn('[audio/deck] Failed to pause outgoing deck on standby swap:', err);
      }
      const prev = this.activeDeck;
      const prevBase = this.baseSourceUrl;
      this.activeDeck = this.standbyDeck;
      this.standbyDeck = prev;
      this.baseSourceUrl = url;
      this.standbyBaseUrl = prevBase;
      try {
        this.activeDeck.pause();
        this.activeDeck.currentTime = 0;
      } catch (err) {
        console.warn('[audio/deck] Failed to reset swapped active deck:', err);
      }
      this.resetting = false;
      this.flushPendingPreload();
      return;
    }

    try {
      this.activeDeck.pause();
      this.activeDeck.currentTime = 0;
    } catch (err) {
      console.warn('[audio/deck] Failed to reset active deck before load:', err);
    }
    this.baseSourceUrl = url;
    this.activeDeck.src = url;
    this.activeDeck.load();
    this.resetting = false;
    this.flushPendingPreload();
  }

  public play(offset = 0, duration = 0) {
    if (!this.activeDeck.src) {
      console.warn('AudioDeck: No audio source loaded to play.');
      return;
    }

    if (duration > 0) {
      this.duration = duration;
    }
    this.clearRetryTimer();
    this.isPlaying = true;
    this.pendingPlay = false;

    const targetOffset = Math.max(0, offset);
    if (this.activeDeck.readyState >= 1) {
      this.pendingSeek = null;
      if (targetOffset === 0 || Math.abs(this.activeDeck.currentTime - targetOffset) > 0.05) {
        this.lastSeekTarget = targetOffset;
        try {
          this.activeDeck.currentTime = targetOffset;
        } catch (err) {
          console.warn('[audio/deck] Failed to set start offset on play:', err);
        }
      }
    } else {
      this.pendingSeek = targetOffset;
      this.lastSeekTarget = targetOffset;
    }

    this.startDeckEnvelope(this.activeDeck);

    const currentSwitchId = this.trackSwitchId;
    const deck = this.activeDeck;
    const playPromise = deck.play();
    if (playPromise !== undefined) {
      playPromise.catch((err) => {
        if (currentSwitchId !== this.trackSwitchId || deck !== this.activeDeck || !this.isPlaying) {
          return;
        }
        if (deck.readyState < 2) {
          this.pendingPlay = true;
          return;
        }
        console.warn('[audio/deck] Playback interrupted or blocked by browser policy:', err);
        this.isPlaying = false;
        this.pendingPlay = false;
        this.setBuffering(false);
        if (this.onEndCallback) this.onEndCallback();
      });
    }
  }

  public pause() {
    this.clearRetryTimer();
    this.cancelActiveFade();
    this.isPlaying = false;
    this.pendingPlay = false;
    this.setBuffering(false);
    const el = this.activeDeck;
    if (el.paused) {
      try {
        el.pause();
        el.volume = this.masterVolume;
      } catch (err) {
        console.warn('[audio/deck] Failed to pause deck:', err);
      }
      return;
    }
    const startVol = el.volume > 0 ? el.volume : this.masterVolume;
    this.ramp(
      120,
      (t) => {
        if (this.isPlaying || this.activeDeck !== el) return false;
        try {
          el.volume = clampUnit(Math.cos(t * Math.PI * 0.5) * startVol);
        } catch (err) {
          console.warn('[audio/deck] Failed to fade deck on pause:', err);
        }
        return true;
      },
      () => {
        try {
          el.pause();
          el.volume = this.masterVolume;
        } catch (err) {
          console.warn('[audio/deck] Failed to finalize pause:', err);
        }
      },
    );
  }

  public seek(seconds: number) {
    if (isNaN(seconds)) return;
    const target = Math.max(0, seconds);
    this.lastSeekTarget = target;
    if (this.activeDeck.readyState >= 1) {
      this.pendingSeek = null;
      try {
        this.activeDeck.currentTime = target;
      } catch (err) {
        console.warn('[audio/deck] Failed to seek active deck:', err);
      }
      if (!this.activeDeck.seeking && Math.abs(this.activeDeck.currentTime - target) < 0.001) {
        this.lastSeekTarget = null;
      }
    } else {
      this.pendingSeek = target;
    }
    if (this.onTimeUpdateCallback) {
      this.onTimeUpdateCallback(target);
    }
  }

  public setVolume(val: number) {
    this.masterVolume = clampUnit(val);
    if (this.fadeRafId === null) {
      try {
        this.activeDeck.volume = this.masterVolume;
      } catch (err) {
        console.warn('[audio/deck] Failed to set volume:', err);
      }
    }
  }

  public position(): number | null {
    if (this.resetting) return null;
    if (this.pendingSeek !== null) return this.pendingSeek;
    if (this.activeDeck.seeking && this.lastSeekTarget !== null) {
      return this.lastSeekTarget;
    }
    return this.activeDeck.currentTime;
  }

  public getIsPlaying(): boolean {
    return this.isPlaying;
  }

  public getDuration(): number {
    return this.duration;
  }

  public hasSource(): boolean {
    return Boolean(this.activeDeck.src && this.activeDeck.src !== window.location.href);
  }
}

export const audio = new AudioDeck();
