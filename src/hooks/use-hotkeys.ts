import { useEffect, useRef } from 'react';
import { store, useStore } from '@/lib/store';
import { useProfile } from './use-profile';

export function useMediaSession(enabled = true): void {
  const activeSong = useStore((s) => s.activeSong);
  const isPlaying = useStore((s) => s.isPlaying);
  const duration = useStore((s) => s.duration);
  const playhead = useStore((s) => s.playhead);
  const { nickname } = useProfile(activeSong?.creator);
  const lastPositionSyncRef = useRef<{ sec: number; at: number; playing: boolean; dur: number }>({
    sec: -1,
    at: 0,
    playing: false,
    dur: 0,
  });

  useEffect(() => {
    if (!enabled || typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;

    if (activeSong && typeof MediaMetadata !== 'undefined') {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: activeSong.title,
        artist: nickname?.trim() || activeSong.creator || 'Rawchunks',
        album: activeSong.album_title || 'RAWCHUNKS',
        artwork: activeSong.image ? [{ src: activeSong.image, sizes: '512x512' }] : [],
      });
    }
    navigator.mediaSession.playbackState = isPlaying ? 'playing' : 'paused';

    const safeSetHandler = (
      action: MediaSessionAction,
      handler: MediaSessionActionHandler | null,
    ) => {
      try {
        navigator.mediaSession.setActionHandler(action, handler);
      } catch { }
    };

    safeSetHandler('play', () => {
      void store.setPlaying(true);
    });
    safeSetHandler('pause', () => {
      void store.setPlaying(false);
    });
    safeSetHandler('previoustrack', () => {
      void store.playPreviousTrack();
    });
    safeSetHandler('nexttrack', () => {
      void store.playNextTrack();
    });
    safeSetHandler('seekto', (details) => {
      if (typeof details.seekTime === 'number') {
        store.setPlayhead(details.seekTime);
      }
    });
  }, [enabled, activeSong, isPlaying, nickname]);

  useEffect(() => {
    if (
      !enabled ||
      typeof navigator === 'undefined' ||
      !('mediaSession' in navigator) ||
      typeof navigator.mediaSession.setPositionState !== 'function'
    ) {
      return;
    }
    if (!activeSong || !Number.isFinite(duration) || duration <= 0) return;

    const now = Date.now();
    const clampedPos = Math.max(0, Math.min(duration, Number.isFinite(playhead) ? playhead : 0));
    const prev = lastPositionSyncRef.current;
    const jumped = Math.abs(clampedPos - prev.sec) > 1.5;
    const stateChanged = prev.playing !== isPlaying || Math.abs(prev.dur - duration) > 0.25;
    if (!stateChanged && !jumped && now - prev.at < 2000) return;

    lastPositionSyncRef.current = { sec: clampedPos, at: now, playing: isPlaying, dur: duration };
    try {
      navigator.mediaSession.setPositionState({
        duration,
        playbackRate: 1,
        position: clampedPos,
      });
    } catch {
      // Some browsers reject setPositionState before media metadata is attached
    }
  }, [enabled, activeSong?.id, duration, isPlaying, playhead]);
}

export function usePlaybackHotkeys(enabled = true): void {
  useEffect(() => {
    if (!enabled) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (
        document.querySelector(
          '.modal-overlay:not([aria-hidden="true"]), [role="dialog"]:not([aria-hidden="true"]), [role="alertdialog"]:not([aria-hidden="true"])',
        )
      ) {
        return;
      }
      const interactiveTarget = target?.closest(
        'button, a, summary, [role="button"], [role="slider"], [role="tab"], [role="menuitem"], [role="option"]',
      );

      if (e.code === 'Space' && !e.metaKey && !e.ctrlKey && !e.altKey) {
        if (interactiveTarget) return;
        if (store.getState().activeSong) {
          e.preventDefault();
          void store.setPlaying(!store.getState().isPlaying);
        }
      } else if (e.shiftKey && e.key === 'ArrowRight') {
        e.preventDefault();
        void store.playNextTrack();
      } else if (e.shiftKey && e.key === 'ArrowLeft') {
        e.preventDefault();
        void store.playPreviousTrack();
      } else if ((e.key === 'm' || e.key === 'M') && !e.metaKey && !e.ctrlKey && !e.altKey) {
        if (interactiveTarget) return;
        store.toggleMuted();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [enabled]);
}

export function useHotkeys(enabled = true): void {
  useMediaSession(enabled);
  usePlaybackHotkeys(enabled);
}
