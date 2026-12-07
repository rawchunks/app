import React, { useEffect, useId, useRef, useState } from 'react';
import { Play, RotateCcw, X } from 'lucide-react';
import { useProfile } from '../hooks/use-profile';
import { useSession } from '../hooks/use-session';
import { duration as formatDuration } from '../lib/format';
import { activeGate } from '../lib/gate';
import { navigateToSong } from '../lib/routes';
import { store, useStore } from '../lib/store';

function formatCreator(creator?: string | null, nickname?: string | null): string {
  if (nickname && nickname.trim()) return nickname.trim();
  if (!creator || !creator.trim()) return 'RAWCHUNKS';
  const raw = creator.trim();
  return raw.length > 12 ? `${raw.slice(0, 6)}…${raw.slice(-4)}` : raw;
}

export const Preview: React.FC = () => {
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const ctaRef = useRef<HTMLButtonElement | null>(null);
  const pointerDownRef = useRef(false);
  const lightDismissArmedRef = useRef(false);
  const [imgError, setImgError] = useState(false);

  const prompt = useStore((s) => s.previewPrompt);
  const isPreview = useStore((s) => s.isPreview);
  const isPlaying = useStore((s) => s.isPlaying);
  const previewWindow = useStore((s) => s.previewWindow);
  const userAddress = useStore((s) => s.userAddress);

  const { hasStreamBudget } = useSession();
  const prevBudgetRef = useRef(hasStreamBudget);

  // Seamlessly upgrade an active preview when the listener funds a session via topbar
  useEffect(() => {
    const justFunded = !prevBudgetRef.current && hasStreamBudget;
    prevBudgetRef.current = hasStreamBudget;
    if (justFunded && isPreview && isPlaying && !activeGate()) {
      void store.unlockFullTrack();
    }
  }, [hasStreamBudget, isPreview, isPlaying]);

  const song = prompt?.song ?? null;
  const creatorProfile = useProfile(song?.creator);

  useEffect(() => {
    setImgError(false);
  }, [song?.id, song?.image]);

  // Track active pointer presses globally so opening from a pointerdown handler (e.g. waveform seek)
  // never gets light-dismissed when the user releases that same pointer press on the backdrop.
  useEffect(() => {
    const onDown = () => {
      pointerDownRef.current = true;
    };
    const onUp = () => {
      pointerDownRef.current = false;
    };
    window.addEventListener('pointerdown', onDown, { capture: true, passive: true });
    window.addEventListener('pointerup', onUp, { capture: true, passive: true });
    window.addEventListener('pointercancel', onUp, { capture: true, passive: true });
    return () => {
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('pointerup', onUp, true);
      window.removeEventListener('pointercancel', onUp, true);
    };
  }, []);

  // Open / close native modal <dialog> cleanly in sync with store.previewPrompt
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    let armTimer: ReturnType<typeof setTimeout> | null = null;
    let releaseCleanup: (() => void) | null = null;

    if (prompt) {
      lightDismissArmedRef.current = false;
      dialog.setAttribute('closedby', 'closerequest');

      const armLightDismiss = () => {
        if (armTimer) clearTimeout(armTimer);
        armTimer = setTimeout(() => {
          if (dialog.open && !pointerDownRef.current) {
            dialog.setAttribute('closedby', 'any');
            lightDismissArmedRef.current = true;
          }
        }, 120);
      };

      if (pointerDownRef.current) {
        const onRelease = () => {
          window.removeEventListener('pointerup', onRelease, true);
          window.removeEventListener('pointercancel', onRelease, true);
          armLightDismiss();
        };
        window.addEventListener('pointerup', onRelease, { capture: true, passive: true });
        window.addEventListener('pointercancel', onRelease, { capture: true, passive: true });
        releaseCleanup = () => {
          window.removeEventListener('pointerup', onRelease, true);
          window.removeEventListener('pointercancel', onRelease, true);
        };
      } else {
        armLightDismiss();
      }

      if (!dialog.open) {
        try {
          dialog.showModal();
          ctaRef.current?.focus({ preventScroll: true });
        } catch {
          /* Already open or detached */
        }
      }
    } else {
      lightDismissArmedRef.current = false;
      if (dialog.open) {
        dialog.close();
      }
    }

    return () => {
      if (armTimer) clearTimeout(armTimer);
      releaseCleanup?.();
    };
  }, [prompt]);

  // Sync native close/Esc/light-dismiss back to store + Safari closedby fallback
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    const handleClose = () => {
      dialog.returnValue = '';
      lightDismissArmedRef.current = false;
      store.dismissPreviewPrompt();
    };
    dialog.addEventListener('close', handleClose);

    if (typeof HTMLDialogElement !== 'undefined' && !('closedBy' in HTMLDialogElement.prototype)) {
      let pressedOutside = false;
      const isOutside = (e: PointerEvent) => {
        const rect = dialog.getBoundingClientRect();
        return (
          e.clientX < rect.left ||
          e.clientX > rect.right ||
          e.clientY < rect.top ||
          e.clientY > rect.bottom
        );
      };
      const onPointerDown = (e: PointerEvent) => {
        pressedOutside = lightDismissArmedRef.current && isOutside(e);
      };
      const onPointerUp = (e: PointerEvent) => {
        if (pressedOutside && lightDismissArmedRef.current && isOutside(e) && dialog.open) {
          dialog.close();
        }
        pressedOutside = false;
      };
      dialog.addEventListener('pointerdown', onPointerDown);
      dialog.addEventListener('pointerup', onPointerUp);
      return () => {
        dialog.removeEventListener('close', handleClose);
        dialog.removeEventListener('pointerdown', onPointerDown);
        dialog.removeEventListener('pointerup', onPointerUp);
      };
    }

    return () => {
      dialog.removeEventListener('close', handleClose);
    };
  }, []);

  const previewSec = Math.round(previewWindow?.duration || song?.snippet?.duration || 18);
  const fullDur = song?.duration && song.duration > 0 ? formatDuration(song.duration) : null;
  const creatorName = formatCreator(song?.creator, creatorProfile.nickname);
  const subtitle = userAddress
    ? 'Start a session to listen to the full song.'
    : 'Sign in to listen to the full song.';

  const coverSrc =
    !imgError && song?.image && song.image.trim() !== ''
      ? song.image
      : '/branding/mark.svg';

  const handleUnlock = () => {
    const targetSec = prompt?.targetSec;
    dialogRef.current?.close();
    void store.unlockFullTrack(targetSec);
  };

  const handleReplay = () => {
    dialogRef.current?.close();
    void store.replayPreview();
  };

  const handleDismiss = () => {
    dialogRef.current?.close();
  };

  const handleOpenStage = () => {
    if (!song) return;
    dialogRef.current?.close();
    navigateToSong(creatorProfile.nickname?.trim() || song.creator, song.title || song.id, song.id);
  };

  return (
    <dialog
      ref={dialogRef}
      className="preview-dialog"
      closedby="closerequest"
      aria-labelledby={titleId}
    >
      {song && (
        <div className="preview-dialog-card">
          <button
            type="button"
            className="preview-dialog-close"
            onClick={handleDismiss}
            aria-label="Close preview dialog"
          >
            <X size={14} aria-hidden="true" />
          </button>

          <div className="preview-dialog-head">
            <button
              type="button"
              className="preview-dialog-art"
              onClick={handleOpenStage}
              aria-label={`Open ${song.title}`}
            >
              <img
                src={coverSrc}
                alt={song.title}
                onError={() => setImgError(true)}
              />
            </button>

            <div className="preview-dialog-meta">
              <div className="preview-dialog-eyebrow">
                <span className="preview-dialog-dot" aria-hidden="true" />
                <span>{prompt?.ended ? `PREVIEW ENDED · 0:${String(previewSec).padStart(2, '0')}` : `PREVIEW · 0:${String(previewSec).padStart(2, '0')}`}</span>
              </div>
              <h1 id={titleId} className="preview-dialog-title">
                <button
                  type="button"
                  className="preview-dialog-title-btn"
                  onClick={handleOpenStage}
                >
                  {song.title}
                </button>
              </h1>
              <div className="preview-dialog-byline">
                <span className="preview-dialog-creator">{creatorName}</span>
                {fullDur && (
                  <>
                    <span className="preview-dialog-sep" aria-hidden="true">·</span>
                    <span className="preview-dialog-duration">{fullDur}</span>
                  </>
                )}
              </div>
            </div>
          </div>

          <p className="preview-dialog-copy">{subtitle}</p>

          <div className="preview-dialog-actions">
            <button
              ref={ctaRef}
              type="button"
              className="preview-dialog-cta"
              onClick={handleUnlock}
              autoFocus
            >
              <Play size={14} aria-hidden="true" />
              <span>Listen to the full song</span>
            </button>

            <button
              type="button"
              className="preview-dialog-replay"
              onClick={handleReplay}
              aria-label="Replay preview"
              title="Replay preview"
            >
              <RotateCcw size={14} aria-hidden="true" />
            </button>
          </div>
        </div>
      )}
    </dialog>
  );
};
