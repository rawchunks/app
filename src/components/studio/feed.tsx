import React from 'react';
import {
  Check,
  Loader2,
  Pause,
  Play,
  ShieldAlert,
  ShieldCheck,
  Sliders,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { Cover } from '@/components/songs/cover';
import { VoiceAction } from '@/components/songs/voice';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Glitch } from '@/components/ui/glitch';
import { Pages } from '@/components/ui/pages';
import { Tooltip } from '@/components/ui/tooltip';
import { checkStatusLabel, useCheck } from '@/hooks/use-check';
import type { StudioController } from '@/hooks/use-studio';
import type { Song } from '@/lib/schema';
import { store } from '@/lib/store';

const FeedCheckAction: React.FC<{
  song: Song;
  onOpen: (song: Song) => void;
}> = ({ song, onOpen }) => {
  const { check, isChecking, isEnabled } = useCheck(song.id, true, song.creator);
  if (!isEnabled) return null;

  const toneClass = isChecking
    ? 'is-checking'
    : check?.status === 'ready'
      ? `is-${check.risk ?? 'clear'}`
      : '';
  const title = isChecking
    ? 'Checking Similarity'
    : check?.status === 'ready'
      ? check.risk === 'clear'
        ? 'Similarity Clear'
        : `Similarity · ${checkStatusLabel(check)}`
      : 'Check Similarity';
  const description = isChecking
    ? 'Scanning commercial catalog…'
    : check?.status === 'ready'
      ? check.risk === 'clear'
        ? 'No matches found · View report'
        : `${check.matches.length} ${check.matches.length === 1 ? 'match' : 'matches'} · Compare & inspect`
      : 'Compare against commercial releases';

  return (
    <Tooltip title={title} description={description}>
      <Button
        variant="ghost"
        size="xs"
        className={`variation-check-btn ${toneClass}`.trim()}
        aria-label="ORIGINALITY CHECK"
        onClick={() => onOpen(song)}
      >
        {isChecking ? (
          <Loader2 size={12} className="song-spin" />
        ) : check?.status === 'ready' && check.risk !== 'clear' ? (
          <ShieldAlert size={12} />
        ) : (
          <ShieldCheck size={12} />
        )}
      </Button>
    </Tooltip>
  );
};

export interface StudioFeedProps {
  ctrl: StudioController;
  onEditSong?: (song: Song, initialSelection?: { start: number; end: number }) => void;
}

export const StudioFeed: React.FC<StudioFeedProps> = ({ ctrl, onEditSong }) => {
  const {
    patch,
    feedState,
    deletingSongIds,
    handleDeleteTrack,
  } = ctrl;

  return (
    <div className="studio-panel-feed panel">
      <div className="studio-feed-header">
        <Glitch text="VARIATIONS" />
        <div className="studio-feed-header-right">
          <span className="studio-feed-count">{feedState.tracks.length}</span>
        </div>
      </div>

      {feedState.tracks.length === 0 ? (
        <div
          data-guide="studio.feed-empty"
          tabIndex={-1}
          aria-label="Variations feed"
          className="studio-empty-state"
        >
          <span className="studio-empty-title">NO VARIATIONS YET</span>
          <span className="studio-empty-desc">
            Configure instructions and synthesize your first track.
          </span>
        </div>
      ) : (
        <Pages
          items={feedState.tracks}
          capacity={{
            orientation: 'vertical',
            itemHeight: 112,
            gap: 10,
            min: 2,
            max: 6,
          }}
          resetKey={feedState.tracks[0]?.id ?? ''}
          label="variations"
          pageClassName="studio-variations-list"
          renderItem={(t) => {
            const isPlayingThis = feedState.activeSong?.id === t.song.id && feedState.isPlaying;
            return (
              <div
                key={t.id}
                data-guide-entity={t.id}
                data-guide="studio.feed-actions"
                className={`variation-card ${feedState.activeSong?.id === t.song.id ? 'active' : ''}`}
              >
                <div className="variation-card-row-top">
                  <div className="variation-card-track-info">
                    <Tooltip
                      title={isPlayingThis ? 'Pause' : 'Play'}
                      description="Preview generated track"
                    >
                      <button
                        type="button"
                        className={`variation-cover-play ${isPlayingThis ? 'active' : ''}`}
                        aria-label={isPlayingThis ? 'PAUSE' : 'PLAY'}
                        disabled={t.status !== 'ready' || !t.song.url}
                        onClick={() => {
                          if (isPlayingThis) {
                            void store.setPlaying(false);
                          } else {
                            const readySongs = feedState.tracks
                              .filter((item) => item.status === 'ready' && item.song.url)
                              .map((item) => item.song);
                            void store.playSong(t.song, readySongs, null, 'studio:feed', false, {
                              domain: 'studio',
                              id: 'studio:feed',
                              label: 'Studio · Variations',
                              isPrivate: true,
                            });
                          }
                        }}
                      >
                        <Cover
                          image={t.song.image}
                          alt={t.song.title}
                          className="variation-card-cover"
                        />
                        <span className="variation-cover-overlay" aria-hidden="true">
                          {isPlayingThis ? <Pause size={13} /> : <Play size={13} />}
                        </span>
                      </button>
                    </Tooltip>
                    <div className="variation-card-text">
                      <Tooltip title={t.song.title}>
                        <div className="variation-card-title">{t.song.title}</div>
                      </Tooltip>
                      <Tooltip
                        title="Track Tags"
                        description={`${t.song.tags.join(' · ')}${t.song.duration ? ` • ${t.song.duration}s` : ''}`}
                      >
                        <div className="variation-card-meta">
                          {t.song.tags.slice(0, 2).join(' · ')}
                          {t.song.tags.length > 2 ? ` +${t.song.tags.length - 2}` : ''}
                          {t.song.duration ? ` • ${t.song.duration}s` : ''}
                        </div>
                      </Tooltip>
                    </div>
                  </div>

                  <Tooltip
                    title={
                      t.status === 'ready'
                        ? 'Ready'
                        : t.status === 'error'
                          ? 'Synthesis Error'
                          : `Synthesizing (${t.progress}%)`
                    }
                  >
                    <Badge
                      variant={
                        t.status === 'ready'
                          ? 'primary'
                          : t.status === 'error'
                            ? 'muted'
                            : 'warning'
                      }
                    >
                      {t.status === 'ready' ? (
                        <Check size={11} />
                      ) : t.status === 'error' ? (
                        <X size={11} />
                      ) : (
                        <>
                          <Loader2 size={11} className="song-spin" />
                          <span>{t.progress}%</span>
                        </>
                      )}
                    </Badge>
                  </Tooltip>
                </div>

                <div className="variation-card-row-bottom">
                  <div className="variation-card-pricing">
                    <Tooltip
                      title="Stream Rate"
                      description={`$${t.song.stream_price.toFixed(2)} per minute`}
                    >
                      <span className="variation-rate-pill">
                        <Play size={10} />
                        <span>${t.song.stream_price.toFixed(2)}/m</span>
                      </span>
                    </Tooltip>
                    <Tooltip
                      title="License Price"
                      description={`$${t.song.license_price.toFixed(2)} commercial license`}
                    >
                      <span className="variation-rate-pill">
                        <Sparkles size={10} />
                        <span>${t.song.license_price.toFixed(2)}</span>
                      </span>
                    </Tooltip>
                  </div>

                  <div className="variation-card-actions">
                    {t.status === 'ready' && (
                      <>
                        {onEditSong && (
                          <Tooltip title="Edit in DAW" description="Open multitrack workstation">
                            <Button
                              variant="ghost"
                              size="xs"
                              aria-label="EDIT"
                              onClick={() => onEditSong(t.song)}
                            >
                              <Sliders size={12} />
                            </Button>
                          </Tooltip>
                        )}
                        <VoiceAction song={t.song} variant="feed" />
                        <FeedCheckAction
                          song={t.song}
                          onOpen={(song) => patch({ checkReportSong: song })}
                        />
                      </>
                    )}
                    {(t.status === 'ready' || t.status === 'error') && (
                      <Tooltip title="Delete" description="Delete this track permanently">
                        <Button
                          variant="ghost"
                          size="xs"
                          className="variation-delete-btn"
                          aria-label="DELETE"
                          disabled={deletingSongIds.has(t.song.id)}
                          onClick={() => void handleDeleteTrack(t.song.id, t.status)}
                        >
                          {deletingSongIds.has(t.song.id) ? (
                            <Loader2 size={12} className="song-spin" />
                          ) : (
                            <Trash2 size={12} />
                          )}
                        </Button>
                      </Tooltip>
                    )}
                  </div>
                </div>
              </div>
            );
          }}
        />
      )}
    </div>
  );
};
