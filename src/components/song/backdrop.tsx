import React, { useCallback, useEffect, useRef } from 'react';

export interface BackdropProps {
  videoUrl?: string | null;
  coverSrc?: string | null;
  currentSec: number;
  isPlaying: boolean;
  previewStartSec?: number | null;
  seekSeq?: number;
  audioBuffering?: boolean;
}

export const Backdrop: React.FC<BackdropProps> = ({
  videoUrl,
  coverSrc,
  currentSec,
  isPlaying,
  previewStartSec = null,
  seekSeq = 0,
  audioBuffering = false,
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const desiredTimeRef = useRef<number | null>(null);
  const followUpTargetRef = useRef<number | null>(null);
  const lastSeekSeqRef = useRef<number>(seekSeq);
  const pendingExplicitSeekRef = useRef<boolean>(false);
  const nudgedUrlRef = useRef<string | null>(null);
  const mountedUrlRef = useRef<string | null>(null);

  const normalizedVideoUrl = videoUrl?.trim() || null;
  const hasVideo = Boolean(normalizedVideoUrl);

  const syncVideo = useCallback(
    (v: HTMLVideoElement | null, explicitSeek = false) => {
      if (!hasVideo || !v || !normalizedVideoUrl) return;
      v.muted = true;
      v.volume = 0;

      if (typeof document !== 'undefined' && document.hidden) {
        if (!v.paused) {
          try {
            v.pause();
          } catch (err) {
            console.warn('[song/backdrop] Failed to pause hidden backdrop video:', err);
          }
        }
        return;
      }

      const baseSec =
        !isPlaying && previewStartSec !== null && currentSec <= 0 ? previewStartSec : currentSec;

      if (v.readyState >= 1) {
        const rawTarget =
          Number.isFinite(v.duration) && v.duration > 0 ? baseSec % v.duration : baseSec;
        const target = Math.max(0, rawTarget);

        const needsFirstFrameNudge =
          !isPlaying &&
          currentSec === 0 &&
          previewStartSec === null &&
          nudgedUrlRef.current !== normalizedVideoUrl;

        const effectiveTarget = needsFirstFrameNudge
          ? Number.isFinite(v.duration) && v.duration > 0
            ? Math.min(0.001, v.duration)
            : 0.001
          : target;

        if (v.seeking) {
          desiredTimeRef.current = effectiveTarget;
          followUpTargetRef.current = null;
          if ((!isPlaying || audioBuffering) && !v.paused) {
            try {
              v.pause();
            } catch (err) {
              console.warn('[song/backdrop] Failed to pause video while seeking:', err);
            }
          }
          return;
        }

        const forceSeek = explicitSeek || pendingExplicitSeekRef.current;
        pendingExplicitSeekRef.current = false;
        desiredTimeRef.current = effectiveTarget;
        followUpTargetRef.current = null;

        const drift = Math.abs(v.currentTime - effectiveTarget);
        const shouldSeek =
          needsFirstFrameNudge ||
          forceSeek ||
          (!isPlaying && drift > 0.08) ||
          (isPlaying && drift > 0.18);

        if (shouldSeek) {
          if (needsFirstFrameNudge) {
            nudgedUrlRef.current = normalizedVideoUrl;
          }
          if (drift > 0.0005 || needsFirstFrameNudge) {
            try {
              v.currentTime = effectiveTarget;
            } catch (err) {
              console.warn('[song/backdrop] Failed to seek video:', err);
            }
          }
        }
      } else {
        desiredTimeRef.current = Math.max(0, baseSec);
        if (explicitSeek) {
          pendingExplicitSeekRef.current = true;
        }
      }

      if (!isPlaying || audioBuffering) {
        if (!v.paused) {
          try {
            v.pause();
          } catch (err) {
            console.warn('[song/backdrop] Failed to pause video:', err);
          }
        }
        return;
      }

      if (v.readyState >= 2 && v.paused && !v.seeking) {
        void v.play().catch((err) => {
          if (!(err instanceof DOMException && err.name === 'AbortError')) {
            console.warn('[song/backdrop] Video play rejected:', err);
          }
        });
      }
    },
    [hasVideo, normalizedVideoUrl, isPlaying, currentSec, previewStartSec, audioBuffering],
  );

  const handleSeeked = useCallback(
    (v: HTMLVideoElement) => {
      if (!hasVideo || !v) return;
      const desired = desiredTimeRef.current;
      if (desired !== null && Number.isFinite(desired) && v.readyState >= 1) {
        const clampedDesired =
          Number.isFinite(v.duration) && v.duration > 0 ? Math.max(0, desired % v.duration) : Math.max(0, desired);
        if (
          followUpTargetRef.current !== clampedDesired &&
          Math.abs(v.currentTime - clampedDesired) > 0.08
        ) {
          followUpTargetRef.current = clampedDesired;
          try {
            v.currentTime = clampedDesired;
          } catch (err) {
            console.warn('[song/backdrop] Follow-up video seek failed:', err);
          }
          return;
        }
      }
      followUpTargetRef.current = null;

      if (!isPlaying || audioBuffering) {
        if (!v.paused) {
          try {
            v.pause();
          } catch (err) {
            console.warn('[song/backdrop] Failed to pause video after seek:', err);
          }
        }
        return;
      }

      if (v.readyState >= 2 && v.paused) {
        void v.play().catch((err) => {
          if (!(err instanceof DOMException && err.name === 'AbortError')) {
            console.warn('[song/backdrop] Video resume after seek rejected:', err);
          }
        });
      }
    },
    [hasVideo, isPlaying, audioBuffering],
  );

  useEffect(() => {
    const v = videoRef.current;
    mountedUrlRef.current = normalizedVideoUrl;
    desiredTimeRef.current = null;
    followUpTargetRef.current = null;
    pendingExplicitSeekRef.current = false;
    if (!normalizedVideoUrl) {
      nudgedUrlRef.current = null;
      return;
    }
    if (!v) return;
    if (v.getAttribute('src') !== normalizedVideoUrl) {
      v.setAttribute('src', normalizedVideoUrl);
      v.load();
    }
    return () => {
      queueMicrotask(() => {
        if (videoRef.current === v && v.isConnected && mountedUrlRef.current === normalizedVideoUrl) {
          return;
        }
        try {
          v.pause();
          v.removeAttribute('src');
          v.load();
        } catch (err) {
          console.warn('[song/backdrop] Failed to clean up video element:', err);
        }
      });
    };
  }, [normalizedVideoUrl]);

  useEffect(() => {
    const isExplicitSeek = seekSeq !== lastSeekSeqRef.current;
    lastSeekSeqRef.current = seekSeq;
    syncVideo(videoRef.current, isExplicitSeek);
  }, [normalizedVideoUrl, seekSeq, syncVideo]);

  useEffect(() => {
    if (!hasVideo || typeof document === 'undefined') return;
    const handleVisibility = () => {
      syncVideo(videoRef.current, !document.hidden);
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [hasVideo, syncVideo]);

  if (hasVideo) {
    return (
      <div className="song-bg-layer" aria-hidden="true">
        <video
          key={normalizedVideoUrl}
          ref={videoRef}
          src={normalizedVideoUrl!}
          poster={coverSrc ?? undefined}
          muted
          loop
          playsInline
          preload="auto"
          className="song-bg-video"
          onLoadedMetadata={(e) => syncVideo(e.currentTarget)}
          onLoadedData={(e) => syncVideo(e.currentTarget)}
          onCanPlay={(e) => syncVideo(e.currentTarget)}
          onSeeked={(e) => handleSeeked(e.currentTarget)}
        />
        <div className="song-bg-scrim" />
      </div>
    );
  }

  if (!coverSrc) return null;

  return (
    <div className="song-bg-layer" aria-hidden="true">
      <img src={coverSrc} alt="" className="song-bg-ambient" />
      <div className="song-bg-scrim song-bg-scrim-cover" />
    </div>
  );
};
