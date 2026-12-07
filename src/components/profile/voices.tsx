import React, { useRef, useState } from 'react';
import { toast } from 'sonner';
import { Mic2, Pause, Play, RotateCcw } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Pager } from '@/components/ui/pager';
import { Tooltip } from '@/components/ui/tooltip';
import { useCapacity, usePager } from '@/hooks/use-pager';
import { voiceStatus } from '@/hooks/use-voices';
import { detectWavOnsetSec } from '@/lib/audio/measure';
import type { Song, Voice } from '@/lib/schema';
import { store, useStore } from '@/lib/store';

export interface Props {
  activeAddress: string | null;
  voices: Voice[];
  allKnownSongsById: Map<string, Song>;
  loading: boolean;
  error: string | null;
  mobileActive: boolean;
  onRefresh: () => void;
}

export const Voices: React.FC<Props> = ({
  activeAddress,
  voices,
  allKnownSongsById,
  loading,
  error,
  mobileActive,
  onRefresh,
}) => {
  const isPlaying = useStore((s) => s.isPlaying);
  const activeSongId = useStore((s) => s.activeSong?.id ?? null);
  const [loadingVoiceId, setLoadingVoiceId] = useState<string | null>(null);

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
        licenses: 0,
        stream_price: 0,
        license_price: 0,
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

  return (
    <div className={`workspace-rack-col ${mobileActive ? 'mobile-active' : ''}`}>
      <div className="workspace-rack-header" data-guide="workspace.voices-heading">
        <div className="workspace-rack-title">
          <Mic2 size={12} />
          <span>MY VOICES</span>
          <span className="board-section-badge">{voices.length}</span>
        </div>
        <Pager
          page={pager.page}
          totalPages={pager.totalPages}
          onPageChange={pager.setPage}
          label="voices"
        />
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
              Attach a vocal sample in Studio or save a voice from one of your songs.
            </span>
          </div>
        ) : (
          <div className="market-grid workspace-rack-grid">
            {pager.items.map((voice) => {
              const voiceUrl = resolveVoiceAudioUrl(voice);
              const voiceSongId = `voice:${voice.id}`;
              const isPlayingVoice = isPlaying && activeSongId === voiceSongId;
              const isLoadingVoice = loadingVoiceId === voice.id;
              const sourceSongId =
                typeof voice.metadata?.source_song_id === 'string'
                  ? voice.metadata.source_song_id.trim()
                  : '';
              const sourceSong = sourceSongId ? allKnownSongsById.get(sourceSongId) : undefined;
              const cover = sourceSong?.image || '';
              const sft = voice.availability.sft;
              const showMasterProgress = ['queued', 'training'].includes(sft.status);
              const hasSteps = sft.total_steps != null && sft.total_steps > 0;

              return (
                <div key={voice.id} className="market-collection-card">
                  <div className={`market-collection-media ${!cover ? 'is-logo' : ''}`}>
                    <img
                      src={cover || '/branding/mark.svg'}
                      alt={voice.name}
                      loading="lazy"
                      decoding="async"
                    />

                    {voice.status !== 'ready' && (
                      <div className="profile-voice-status-badge">
                        <Badge variant={voice.status === 'error' ? 'warning' : 'primary'}>
                          {voiceStatus(voice).toUpperCase()}
                        </Badge>
                      </div>
                    )}

                    <button
                      type="button"
                      className={`market-collection-play-btn ${isPlayingVoice ? 'playing' : ''}`}
                      disabled={!voiceUrl || isLoadingVoice}
                      onClick={() => void handlePlayVoice(voice)}
                      aria-label={isPlayingVoice ? `Pause ${voice.name}` : `Play ${voice.name}`}
                    >
                      {isPlayingVoice ? <Pause size={14} /> : <Play size={14} />}
                    </button>
                  </div>

                  <div className="market-collection-body">
                    <div className="market-collection-title" title={voice.name}>
                      {voice.name}
                    </div>

                    {showMasterProgress && (
                      <div className="studio-voice-detail">
                        Master:{' '}
                        {hasSteps
                          ? `${sft.step ?? 0}/${sft.total_steps}`
                          : sft.status === 'training'
                            ? 'Preparing'
                            : 'Queued'}
                      </div>
                    )}

                    {(voice.error || sft.error) && (
                      <div className="studio-voice-detail" role="alert">
                        {voice.error || sft.error}
                      </div>
                    )}

                    <div className="market-collection-meta">
                      <Mic2 size={10} />
                      <span>{new Date(voice.created_at).toLocaleDateString()}</span>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
