import React, { useCallback, useEffect, useRef } from 'react';

export interface BackdropProps {
  videoUrl?: string | null;
  coverSrc?: string | null;
  currentSec: number;
  isPlaying: boolean;
  previewStartSec?: number | null;
}

export const Backdrop: React.FC<BackdropProps> = ({
  videoUrl,
  coverSrc,
  currentSec,
  isPlaying,
  previewStartSec = null,
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const hasVideo = Boolean(videoUrl && videoUrl.trim());

  const syncVideo = useCallback(
    (v: HTMLVideoElement | null) => {
      if (!hasVideo || !v) return;
      if (v.readyState >= 1) {
        v.muted = true;
        v.volume = 0;
        const baseSec =
          !isPlaying && previewStartSec !== null && currentSec <= 0 ? previewStartSec : currentSec;
        const target =
          Number.isFinite(v.duration) && v.duration > 0 ? baseSec % v.duration : baseSec;
        if (Math.abs(v.currentTime - target) > 0.35) {
          try {
            v.currentTime = target;
          } catch { }
        }
      }

      if (!isPlaying) {
        if (!v.paused) {
          try {
            v.pause();
          } catch { }
        }
        return;
      }

      if (v.readyState >= 1 && v.paused) {
        void v.play().catch(() => { });
      }
    },
    [hasVideo, isPlaying, currentSec, previewStartSec],
  );

  useEffect(() => {
    const v = videoRef.current;
    if (!v || !videoUrl) return;
    if (v.getAttribute('src') !== videoUrl) {
      v.setAttribute('src', videoUrl);
      v.load();
    }
    return () => {
      try {
        v.pause();
        v.removeAttribute('src');
        v.load();
      } catch { }
    };
  }, [videoUrl]);

  useEffect(() => {
    syncVideo(videoRef.current);
  }, [videoUrl, syncVideo]);

  if (hasVideo) {
    return (
      <div className="song-bg-layer" aria-hidden="true">
        <video
          key={videoUrl}
          ref={videoRef}
          src={videoUrl!}
          muted
          loop
          playsInline
          preload="auto"
          className="song-bg-video"
          onLoadedMetadata={(e) => syncVideo(e.currentTarget)}
          onCanPlay={(e) => syncVideo(e.currentTarget)}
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
