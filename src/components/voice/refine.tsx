import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Loader2, Music2, Pause, Play, Sparkles } from 'lucide-react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Modal } from '@/components/ui/modal';
import { Pager } from '@/components/ui/pager';
import { useIdentity } from '@/hooks/use-address';
import { useOptions } from '@/hooks/use-options';
import { usePager } from '@/hooks/use-pager';
import { useVoices } from '@/hooks/use-voices';
import { UnpaidError } from '@/lib/api/stream';
import { sanitizeError, trainVoice } from '@/lib/api/voices';
import { duration as formatDuration } from '@/lib/format';
import { openGate } from '@/lib/gate';
import type { Song, Voice } from '@/lib/schema';

export interface RefineProps {
  isOpen: boolean;
  onClose: () => void;
  voice: Voice | null;
  songs?: Song[];
  readAddress?: string | null;
  refreshVoices?: () => Promise<void> | void;
  rememberVoice?: (voice: Voice) => Voice;
}

export const Refine: React.FC<RefineProps> = ({
  isOpen,
  onClose,
  voice,
  songs = [],
  readAddress: propReadAddress,
  refreshVoices: propRefreshVoices,
  rememberVoice: propRememberVoice,
}) => {
  const { userAddress, readAddress: identityReadAddress } = useIdentity();
  const effectiveReadAddress = propReadAddress ?? identityReadAddress;
  const internalVoices = useVoices(propRememberVoice ? null : effectiveReadAddress);
  const refreshVoices = propRefreshVoices ?? internalVoices.refresh;
  const rememberVoice = propRememberVoice ?? internalVoices.remember;

  const activeAddrRef = useRef<string | null>(userAddress ?? effectiveReadAddress);
  activeAddrRef.current = userAddress ?? effectiveReadAddress;

  const options = useOptions();
  const trainPolicy = options.data?.voices?.train;
  const refineCredits = trainPolicy?.credits ?? 5;
  const minSec = trainPolicy?.minSec ?? 60;
  const recommendedSec = trainPolicy?.recommendedSec ?? 300;
  const maxClips = trainPolicy?.maxClips ?? 10;

  const [selectedSongIds, setSelectedSongIds] = useState<string[]>([]);
  const [showSongs, setShowSongs] = useState(false);
  const [denoise, setDenoise] = useState(true);
  const [isDispatching, setIsDispatching] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const lockRef = useRef(false);

  const eligibleSongs = useMemo(
    () =>
      songs.filter(
        (song) =>
          song.id &&
          song.voice_eligible !== false &&
          !song.is_remix &&
          !song.source &&
          song.origin === 'generated',
      ),
    [songs],
  );

  const songsPager = usePager(eligibleSongs, 3, `${isOpen}:${showSongs}`);

  const stopPreview = useCallback(() => {
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current = null;
    }
    setIsPlaying(false);
  }, []);

  // Smart default: clean background noise OFF for clean song stems, ON for mic/uploaded clips
  useEffect(() => {
    if (!isOpen || !voice) {
      stopPreview();
      return;
    }
    setSelectedSongIds([]);
    setShowSongs(false);
    setDenoise(voice.origin !== 'song');
  }, [isOpen, voice, stopPreview]);

  useEffect(() => () => stopPreview(), [stopPreview]);

  const togglePlay = () => {
    if (!voice) return;
    const url = voice.clean_sample_url || voice.sample_url;
    if (!url) return;
    if (isPlaying && audioRef.current) {
      stopPreview();
      return;
    }
    stopPreview();
    const el = new Audio(url);
    audioRef.current = el;
    setIsPlaying(true);
    const finish = () => {
      if (audioRef.current === el) {
        audioRef.current = null;
        setIsPlaying(false);
      }
    };
    el.onended = finish;
    el.onerror = finish;
    void el.play().catch(finish);
  };

  const existingClipCount = useMemo(() => {
    if (!voice) return 1;
    const seen = new Set<string>();
    if (voice.sample_url && voice.sample_url.trim()) {
      seen.add(voice.sample_url.trim());
    }
    const rawClips = voice.metadata?.clips;
    if (Array.isArray(rawClips)) {
      for (const item of rawClips) {
        if (item && typeof item === 'object' && typeof (item as { url?: unknown }).url === 'string') {
          const url = ((item as { url: string }).url).trim();
          if (url) seen.add(url);
        }
      }
    }
    return Math.max(1, seen.size);
  }, [voice]);

  const maxExtraSongs = Math.max(0, maxClips - existingClipCount);

  const toggleSong = (songId: string) => {
    setSelectedSongIds((prev) => {
      if (prev.includes(songId)) return prev.filter((id) => id !== songId);
      if (prev.length >= maxExtraSongs) {
        toast.info(
          maxExtraSongs === 0
            ? `This voice already has the maximum ${maxClips} clips`
            : `Maximum ${maxExtraSongs} extra ${maxExtraSongs === 1 ? 'song' : 'songs'} (${maxClips} clips total)`,
        );
        return prev;
      }
      return [...prev, songId];
    });
  };

  const selectedSongs = useMemo(
    () =>
      selectedSongIds
        .map((id) => eligibleSongs.find((s) => s.id === id))
        .filter((s): s is Song => Boolean(s)),
    [eligibleSongs, selectedSongIds],
  );

  const baseDurationSec = useMemo(() => {
    const meta = voice?.metadata;
    const raw =
      typeof meta?.duration_sec === 'number'
        ? meta.duration_sec
        : typeof meta?.duration === 'number'
          ? meta.duration
          : 0;
    return Number.isFinite(raw) && raw > 0 ? Math.round(raw) : 0;
  }, [voice]);

  const totalSec = useMemo(() => {
    const songsSec = selectedSongs.reduce((acc, s) => acc + Math.max(0, Math.round(s.duration || 0)), 0);
    return baseDurationSec + songsSec;
  }, [baseDurationSec, selectedSongs]);

  const durationPct = Math.min(100, Math.round((totalSec / Math.max(1, recommendedSec)) * 100));
  const minMin = Math.max(1, Math.round(minSec / 60));
  const recMin = Math.max(minMin, Math.round(recommendedSec / 60));

  const handleSubmit = useCallback(
    async (retry = false) => {
      if (!voice || lockRef.current) return;
      lockRef.current = true;
      let retrying = false;
      try {
        if (!activeAddrRef.current) {
          const ok = await openGate({ steps: ['login', 'terms', 'funding'] });
          if (!ok) return;
        }
        const activeAddr = activeAddrRef.current;
        if (!activeAddr) return;

        setIsDispatching(true);
        const res = await trainVoice(voice.id, {
          songIds: selectedSongIds.length > 0 ? selectedSongIds : undefined,
          denoise,
          userAddress: activeAddr,
        });
        const next = rememberVoice(res.voice);
        void refreshVoices();
        toast.success(`Refining ${next.name} to HD…`);
        onClose();
      } catch (err) {
        if (err instanceof UnpaidError && !retry) {
          setIsDispatching(false);
          const funded = await openGate({
            steps: ['terms', 'funding'],
            reason: 'Out of credits. Add credits to continue.',
          });
          if (funded) {
            retrying = true;
            lockRef.current = false;
            void handleSubmit(true);
          }
          return;
        }
        toast.error(sanitizeError(err, 'Could not start voice refinement.'));
      } finally {
        if (!retrying) {
          lockRef.current = false;
          setIsDispatching(false);
        }
      }
    },
    [denoise, onClose, refreshVoices, rememberVoice, selectedSongIds, voice],
  );

  if (!voice) return null;
  const hasPreview = Boolean(voice.clean_sample_url || voice.sample_url);

  return (
    <Modal
      isOpen={isOpen}
      onClose={() => {
        if (!isDispatching) onClose();
      }}
      title="REFINE TO HD"
      headerMeta={
        <span className="voice-header-meta-inline">
          <Badge variant="primary">OPTIONAL</Badge>
        </span>
      }
      size="md"
    >
      <div className="voice-upload-container">
        <div className="voice-file-card">
          <div className="voice-file-info">
            <button
              type="button"
              className={`voice-picker-play ${isPlaying ? 'playing' : ''}`}
              disabled={!hasPreview}
              aria-label={isPlaying ? `Pause ${voice.name}` : `Play ${voice.name}`}
              onClick={togglePlay}
            >
              {isPlaying ? <Pause size={11} /> : <Play size={11} />}
            </button>
            <div className="voice-file-meta">
              <span className="voice-file-name">{voice.name}</span>
              <span className="voice-file-sub">
                Ready now{baseDurationSec > 0 ? ` · ${formatDuration(baseDurationSec)} base clip` : ''}
              </span>
            </div>
          </div>
          <span className="voice-file-eta">~1–2 MIN</span>
        </div>

        <p className="voice-detail" style={{ margin: 0 }}>
          Locks vocal timbre across wide pitch jumps, belted choruses, and studio DAW vocal swaps.
        </p>

        {/* Optional extra vocals — STRICTLY owned eligible songs (zero unverified upload bypass) */}
        <div className="voice-refine-box">
          <div className="voice-refine-head">
            <span className="voice-refine-label">
              EXTRA SONG VOCALS (OPTIONAL · {minMin}–{recMin} MIN)
            </span>
            {eligibleSongs.length > 0 && maxExtraSongs > 0 && (
              <Button
                variant="accent"
                size="xs"
                onClick={() => setShowSongs((prev) => !prev)}
              >
                {showSongs ? 'DONE' : '+ SONGS'}
              </Button>
            )}
          </div>

          {selectedSongs.length > 0 && (
            <div className="voice-clip-strip">
              {selectedSongs.map((s) => (
                <span key={s.id} className="voice-clip-chip">
                  <span className="voice-clip-chip-txt">
                    {s.title}
                    {typeof s.duration === 'number' && s.duration > 0
                      ? ` ${formatDuration(Math.round(s.duration))}`
                      : ''}
                  </span>
                  <button
                    type="button"
                    className="voice-clip-chip-rm"
                    aria-label={`Remove ${s.title}`}
                    onClick={() => toggleSong(s.id)}
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          )}

          {showSongs && eligibleSongs.length > 0 && (
            <>
              <div className="picker-list">
                {songsPager.items.map((song) => {
                  const isSel = selectedSongIds.includes(song.id);
                  return (
                    <button
                      key={song.id}
                      type="button"
                      className={`picker-card ${isSel ? 'active' : ''}`}
                      onClick={() => toggleSong(song.id)}
                    >
                      <div className="picker-card-header">
                        <span className="picker-card-title-wrap">
                          <Music2 size={12} className="picker-card-icon" />
                          <span className="picker-card-name">{song.title}</span>
                        </span>
                        <div className="picker-card-badges">
                          {typeof song.duration === 'number' && song.duration > 0 && (
                            <span className="voice-file-eta">
                              {formatDuration(Math.round(song.duration))}
                            </span>
                          )}
                          {isSel && <span className="picker-card-check">✓</span>}
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
              {songsPager.totalPages > 1 && (
                <Pager
                  page={songsPager.page}
                  totalPages={songsPager.totalPages}
                  onPageChange={songsPager.setPage}
                  label="extra songs"
                />
              )}
            </>
          )}

          {totalSec > 0 && (
            <div className="voice-duration-block">
              <div className="voice-duration-track">
                <div
                  className="voice-duration-fill"
                  style={{ '--progress-pct': `${Math.max(6, durationPct)}%` } as React.CSSProperties}
                />
              </div>
              <span className="voice-duration-total">{formatDuration(totalSec)} TOTAL</span>
            </div>
          )}
        </div>

        <div className="voice-refine-box">
          <div
            className="voice-checkbox-row"
            onClick={(e) => {
              if ((e.target as HTMLElement).closest('[role="checkbox"]')) return;
              setDenoise((prev) => !prev);
            }}
          >
            <Checkbox checked={denoise} onCheckedChange={setDenoise} />
            <span className="voice-refine-clean-copy">
              <span className="voice-refine-label">CLEAN BACKGROUND NOISE</span>
              <span className="voice-refine-clean-sub">
                Off for clean song stems · Auto-on for mic voices
              </span>
            </span>
          </div>
        </div>

        <div className="voice-footer-bar">
          <div className="voice-footer-actions">
            <Button variant="ghost" size="sm" disabled={isDispatching} onClick={onClose}>
              CANCEL
            </Button>
            <Button
              variant="primary"
              size="sm"
              className="btn-solid"
              disabled={isDispatching}
              onClick={() => void handleSubmit()}
            >
              {isDispatching ? (
                <>
                  <Loader2 size={13} className="song-spin" />
                  <span>REFINING…</span>
                </>
              ) : (
                <>
                  <Sparkles size={13} />
                  <span>REFINE · {refineCredits} CR</span>
                </>
              )}
            </Button>
          </div>
        </div>
      </div>
    </Modal>
  );
};
