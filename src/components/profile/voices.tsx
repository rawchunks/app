import React, { useRef, useState } from 'react';
import { toast } from 'sonner';
import {
  Mic2,
  MoreHorizontal,
  Pause,
  Play,
  Plus,
  RotateCcw,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Confirm } from '@/components/ui/confirm';
import { Pager } from '@/components/ui/pager';
import { Popover } from '@/components/ui/popover';
import { Tooltip } from '@/components/ui/tooltip';
import { Create as VoiceCreate } from '@/components/voice/create';
import { Refine as VoiceRefine } from '@/components/voice/refine';
import { useOptions } from '@/hooks/use-options';
import { useCapacity, usePager } from '@/hooks/use-pager';
import { openVoiceInStudio } from '@/hooks/use-studio';
import { useCoarse, useViewport } from '@/hooks/use-viewport';
import { useVoices, voiceProgress, voiceReady } from '@/hooks/use-voices';
import { deleteVoice, sanitizeError } from '@/lib/api/voices';
import { detectWavOnsetSec } from '@/lib/audio/measure';
import type { Song, Voice } from '@/lib/schema';
import { store, useStore } from '@/lib/store';

export interface Props {
  activeAddress: string | null;
  voices: Voice[];
  songs?: Song[];
  allKnownSongsById: Map<string, Song>;
  loading: boolean;
  error: string | null;
  mobileActive: boolean;
  onRefresh: () => void;
}

function formatVoiceDate(iso: string, compact: boolean): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  if (compact) {
    return `${String(date.getMonth() + 1).padStart(2, '0')}/${String(date.getDate()).padStart(2, '0')}`;
  }
  return date.toLocaleDateString();
}

export const Voices: React.FC<Props> = ({
  activeAddress,
  voices,
  songs = [],
  allKnownSongsById,
  loading,
  error,
  mobileActive,
  onRefresh,
}) => {
  const isPlaying = useStore((s) => s.isPlaying);
  const activeSongId = useStore((s) => s.activeSong?.id ?? null);
  const { remove: removeVoice, remember: rememberVoice } = useVoices(activeAddress);
  const options = useOptions();
  const refineCredits = options.data?.voices?.train?.credits ?? 5;
  const { width: viewportWidth } = useViewport();
  const isCoarse = useCoarse();
  const isMobileSheet = viewportWidth <= 768 && (isCoarse || viewportWidth <= 640);

  const [loadingVoiceId, setLoadingVoiceId] = useState<string | null>(null);
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [refineTarget, setRefineTarget] = useState<Voice | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Voice | null>(null);
  const menuAnchorMap = useRef<Map<string, HTMLButtonElement | null>>(new Map());
  const activeAnchorRef = useRef<HTMLElement | null>(null);

  const rackRef = useRef<HTMLDivElement | null>(null);
  const perPage = useCapacity(rackRef, {
    orientation: 'grid',
    itemWidth: 156,
    itemHeight: 230,
    gap: 8,
    min: 1,
  });
  const pager = usePager(voices, perPage);

  const resolveVoiceAudioUrl = (voice: Voice): string => {
    if (voice.clean_sample_url && voice.clean_sample_url.trim() !== '') {
      return voice.clean_sample_url.trim();
    }
    if (voice.sample_url && voice.sample_url.trim() !== '') return voice.sample_url.trim();
    const metaSourceUrl =
      typeof voice.metadata?.source_url === 'string' ? voice.metadata.source_url.trim() : '';
    if (metaSourceUrl) return metaSourceUrl;
    const sourceSongId =
      typeof voice.metadata?.source_song_id === 'string'
        ? voice.metadata.source_song_id.trim()
        : '';
    if (sourceSongId) {
      const sourceSong = allKnownSongsById.get(sourceSongId);
      if (sourceSong?.url) return sourceSong.url;
    }
    return '';
  };

  const handlePlayVoice = async (voice: Voice) => {
    const voiceUrl = resolveVoiceAudioUrl(voice);
    if (!voiceUrl) {
      toast.error('No audio sample available for this voice yet.');
      return;
    }
    const voiceSongId = `voice:${voice.id}`;
    if (isPlaying && activeSongId === voiceSongId) {
      await store.setPlaying(false);
      return;
    }
    if (!isPlaying && activeSongId === voiceSongId) {
      await store.setPlaying(true);
      return;
    }
    setLoadingVoiceId(voice.id);
    try {
      const sourceSongId =
        typeof voice.metadata?.source_song_id === 'string'
          ? voice.metadata.source_song_id.trim()
          : '';
      const sourceSong = sourceSongId ? allKnownSongsById.get(sourceSongId) : undefined;
      const onsetSec = await detectWavOnsetSec(voiceUrl);
      const voiceSong: Song = {
        id: voiceSongId,
        title: voice.name,
        creator: activeAddress || voice.creator,
        url: voiceUrl,
        image: sourceSong?.image || '',
        tags: ['VOICE'],
        public: false,
        duration: sourceSong?.duration || 0,
        licenses: null,
        stream_price: null,
        license_price: null,
      };
      store.setActiveSong(voiceSong, [voiceSong], null, `voice:${voice.id}`, true, {
        domain: 'workspace',
        id: `voice:${voice.id}`,
        label: `Voice · ${voice.name}`,
        isPrivate: true,
      });
      if (onsetSec > 0.25) {
        store.setPlayhead(onsetSec);
      }
      await store.setPlaying(true);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not play voice sample');
    } finally {
      setLoadingVoiceId(null);
    }
  };

  const activeMenuVoice = openMenuId ? voices.find((v) => v.id === openMenuId) ?? null : null;
  const activeMenuProg = activeMenuVoice ? voiceProgress(activeMenuVoice) : null;
  const activeMenuReady = Boolean(
    activeMenuVoice &&
      (voiceReady(activeMenuVoice, 'instant') || voiceReady(activeMenuVoice, 'trained')),
  );
  const activeMenuCanRefine = Boolean(
    activeMenuVoice &&
      activeMenuProg &&
      voiceReady(activeMenuVoice, 'instant') &&
      !voiceReady(activeMenuVoice, 'trained') &&
      !activeMenuProg.active,
  );

  return (
    <div className={`workspace-rack-col ${mobileActive ? 'mobile-active' : ''}`}>
      <div className="workspace-rack-header" data-guide="workspace.voices-heading">
        <div className="workspace-rack-title">
          <Mic2 size={12} />
          <span>MY VOICES</span>
          <span className="board-section-badge">{voices.length}</span>
        </div>
        <div className="profile-header-controls">
          {activeAddress && (
            <Tooltip title="New Voice" description="Record, upload, or save from your songs">
              <button
                type="button"
                className="profile-header-icon-btn"
                onClick={() => setCreateOpen(true)}
                aria-label="New voice"
              >
                <Plus size={12} />
              </button>
            </Tooltip>
          )}
          <Pager
            page={pager.page}
            totalPages={pager.totalPages}
            onPageChange={pager.setPage}
            label="voices"
          />
        </div>
      </div>

      <div ref={rackRef} className="workspace-rack-body">
        {error && (
          <div className="profile-empty" role="alert">
            <span className="profile-empty-desc">{error}</span>
            <Tooltip title="Retry Loading Voices">
              <Button variant="ghost" size="sm" onClick={onRefresh}>
                <RotateCcw size={12} />
              </Button>
            </Tooltip>
          </div>
        )}
        {loading ? (
          <div className="profile-empty">
            <span className="profile-empty-title">LOADING VOICES…</span>
          </div>
        ) : !error && voices.length === 0 ? (
          <div className="profile-empty">
            <span className="profile-empty-title">NO CUSTOM VOICES</span>
            <span className="profile-empty-desc">
              Record or upload a vocal sample, or add one from your songs.
            </span>
            {activeAddress && (
              <Button variant="secondary" size="xs" onClick={() => setCreateOpen(true)}>
                <Plus size={11} />
                <span>NEW VOICE</span>
              </Button>
            )}
          </div>
        ) : (
          <div className="market-grid workspace-rack-grid">
            {pager.items.map((voice) => {
              const prog = voiceProgress(voice);
              const isVoiceReady =
                (voiceReady(voice, 'instant') || voiceReady(voice, 'trained')) &&
                Boolean(voice.clean_sample_url || voice.sample_url);
              const voiceSongId = `voice:${voice.id}`;
              const isPlayingVoice = isPlaying && activeSongId === voiceSongId;
              const isLoadingVoice = loadingVoiceId === voice.id;
              const sourceSongId =
                typeof voice.metadata?.source_song_id === 'string'
                  ? voice.metadata.source_song_id.trim()
                  : '';
              const sourceSong = sourceSongId ? allKnownSongsById.get(sourceSongId) : undefined;
              const cover = sourceSong?.image || '';
              const isMenuOpen = openMenuId === voice.id;

              return (
                <div key={voice.id} className="market-collection-card">
                  <div className={`market-collection-media ${!cover ? 'is-logo' : ''}`}>
                    <img
                      src={cover || '/branding/mark.svg'}
                      alt={voice.name}
                      loading="lazy"
                      decoding="async"
                    />

                    <div className="profile-voice-top-bar">
                      {prog.badge ? (
                        <div className="profile-voice-status-badge">
                          <Badge variant={prog.tone}>{prog.badge}</Badge>
                        </div>
                      ) : (
                        <span />
                      )}

                      <div className="profile-voice-overlay-right">
                        <Tooltip title="Voice Actions" position="top">
                          <button
                            ref={(node) => {
                              if (node) menuAnchorMap.current.set(voice.id, node);
                              else menuAnchorMap.current.delete(voice.id);
                            }}
                            type="button"
                            className="profile-card-more-btn"
                            aria-haspopup="menu"
                            aria-expanded={isMenuOpen}
                            aria-label={`Actions for ${voice.name}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              if (isMenuOpen) {
                                setOpenMenuId(null);
                              } else {
                                activeAnchorRef.current =
                                  menuAnchorMap.current.get(voice.id) ?? e.currentTarget;
                                setOpenMenuId(voice.id);
                              }
                            }}
                          >
                            <MoreHorizontal size={13} />
                          </button>
                        </Tooltip>
                      </div>
                    </div>

                    {isVoiceReady && !prog.active && (
                      <button
                        type="button"
                        className={`market-collection-play-btn ${isPlayingVoice ? 'playing' : ''}`}
                        disabled={isLoadingVoice}
                        onClick={() => void handlePlayVoice(voice)}
                        aria-label={isPlayingVoice ? `Pause ${voice.name}` : `Play ${voice.name}`}
                      >
                        {isPlayingVoice ? <Pause size={14} /> : <Play size={14} />}
                      </button>
                    )}

                    {prog.active && (
                      <div
                        className="profile-voice-progress"
                        role="progressbar"
                        aria-valuenow={prog.pct}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuetext={`${prog.badge} ${prog.pct}%`}
                      >
                        <div
                          className="profile-voice-progress-fill"
                          style={
                            {
                              '--progress-pct': `${Math.max(8, prog.pct)}%`,
                            } as React.CSSProperties
                          }
                        />
                      </div>
                    )}
                  </div>

                  <div className="market-collection-body">
                    <div className="market-collection-title" title={voice.name}>
                      {voice.name}
                    </div>

                    {!isVoiceReady && (voice.error || voice.availability.hsvc.error) && (
                      <div className="voice-detail" role="alert">
                        {sanitizeError(voice.error || voice.availability.hsvc.error)}
                      </div>
                    )}

                    <div className="market-collection-meta">
                      {prog.active ? (
                        <span className="voice-meta-date is-refining">
                          {isMobileSheet ? `${prog.pct}%` : prog.detail || prog.badge}
                        </span>
                      ) : (
                        <span className="voice-meta-date">
                          {formatVoiceDate(voice.created_at, isMobileSheet)}
                        </span>
                      )}

                      {isVoiceReady && (
                        <button
                          type="button"
                          className="voice-use-pill"
                          onClick={() => openVoiceInStudio(voice.id)}
                          aria-label={`Use ${voice.name} in Studio`}
                        >
                          USE
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <Popover
        open={Boolean(activeMenuVoice)}
        onClose={() => setOpenMenuId(null)}
        anchorRef={activeAnchorRef}
        placement="bottom"
        align="end"
        mobileSheet
        sheetTitle={activeMenuVoice?.name}
        className="profile-menu-dropdown"
        role="menu"
        ariaLabel={activeMenuVoice ? `Actions for ${activeMenuVoice.name}` : 'Voice actions'}
      >
        {activeMenuVoice && (
          <>
            {activeMenuCanRefine && (
              <button
                type="button"
                role="menuitem"
                className="profile-menu-item is-refine"
                onClick={() => {
                  const target = activeMenuVoice;
                  setOpenMenuId(null);
                  setRefineTarget(target);
                }}
              >
                <span className="profile-menu-item-main">
                  <Sparkles size={13} />
                  {isMobileSheet ? (
                    <span className="profile-menu-item-stack">
                      <span>REFINE TO HD</span>
                      <span className="profile-menu-item-sub">
                        Fuller singing range &amp; DAW vocal swaps
                      </span>
                    </span>
                  ) : (
                    <span>REFINE</span>
                  )}
                </span>
                <span className="profile-menu-item-price">{refineCredits} CR</span>
              </button>
            )}

            {activeMenuReady && (
              <button
                type="button"
                role="menuitem"
                className="profile-menu-item"
                onClick={() => {
                  const targetId = activeMenuVoice.id;
                  setOpenMenuId(null);
                  openVoiceInStudio(targetId);
                }}
              >
                <Play size={13} />
                <span>USE IN STUDIO</span>
              </button>
            )}

            <button
              type="button"
              role="menuitem"
              className="profile-menu-item is-danger"
              onClick={() => {
                const target = activeMenuVoice;
                setOpenMenuId(null);
                setDeleteTarget(target);
              }}
            >
              <Trash2 size={13} />
              <span>{isMobileSheet ? 'DELETE VOICE' : 'DELETE'}</span>
            </button>
          </>
        )}
      </Popover>

      <VoiceCreate
        isOpen={createOpen}
        onClose={() => setCreateOpen(false)}
        songs={songs}
        readAddress={activeAddress}
        refreshVoices={onRefresh}
        rememberVoice={rememberVoice}
      />

      <VoiceRefine
        isOpen={Boolean(refineTarget)}
        onClose={() => setRefineTarget(null)}
        voice={refineTarget}
        songs={songs}
        readAddress={activeAddress}
        refreshVoices={onRefresh}
        rememberVoice={rememberVoice}
      />

      <Confirm
        isOpen={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        onConfirm={async () => {
          if (!deleteTarget) return;
          try {
            await deleteVoice(deleteTarget.id, { userAddress: activeAddress ?? undefined });
            removeVoice(deleteTarget.id);
            toast.success('Voice deleted');
            setDeleteTarget(null);
          } catch (err) {
            toast.error(sanitizeError(err, 'Could not delete voice.'));
          }
        }}
        title="DELETE VOICE"
        description={
          deleteTarget ? (
            <>
              Permanently delete voice <strong>{deleteTarget.name}</strong>?
            </>
          ) : null
        }
        confirmLabel="DELETE VOICE"
        busyLabel="DELETING…"
        variant="danger"
      />
    </div>
  );
};
