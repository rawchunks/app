import React from 'react';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Globe,
  ListStart,
  Loader2,
  Lock,
  Mic2,
  Pause,
  Play,
  ShieldAlert,
  ShieldCheck,
  Sliders,
  Sparkles,
  X,
} from 'lucide-react';
import { Cover } from '@/components/songs/cover';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Glitch } from '@/components/ui/glitch';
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
  const { state, patch, feedState, feedPanelRef, togglePublic, publicPending, handleSaveVoice } =
    ctrl;

  const feedTotalPages = Math.max(1, Math.ceil(feedState.tracks.length / state.feedPageSize));
  const clampedFeedPage = Math.min(state.feedPage, feedTotalPages - 1);
  const visibleFeedTracks = feedState.tracks.slice(
    clampedFeedPage * state.feedPageSize,
    (clampedFeedPage + 1) * state.feedPageSize,
  );

  return (
    <div ref={feedPanelRef} className="studio-panel-feed panel">
      <div className="studio-feed-header">
        <Glitch text="VARIATIONS_FEED" />
        <div className="studio-feed-header-right">
          {feedTotalPages > 1 && (
            <div className="studio-feed-pager">
              <button
                type="button"
                className="queue-icon-btn"
                disabled={clampedFeedPage <= 0}
                onClick={() => patch({ feedPage: Math.max(0, clampedFeedPage - 1) })}
                aria-label="Previous variations page"
              >
                <ChevronLeft size={13} />
              </button>
              <span className="queue-pager-info">
                {clampedFeedPage + 1}/{feedTotalPages}
              </span>
              <button
                type="button"
                className="queue-icon-btn"
                disabled={clampedFeedPage >= feedTotalPages - 1}
                onClick={() =>
                  patch({ feedPage: Math.min(feedTotalPages - 1, clampedFeedPage + 1) })
                }
                aria-label="Next variations page"
              >
                <ChevronRight size={13} />
              </button>
            </div>
          )}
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
        <div className="studio-variations-list">
          {visibleFeedTracks.map((t) => {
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
                        <Tooltip title="Play Next" description="Insert next in queue">
                          <Button
                            variant="ghost"
                            size="xs"
                            aria-label="PLAY NEXT"
                            onClick={() => store.playNext(t.song)}
                          >
                            <ListStart size={12} />
                          </Button>
                        </Tooltip>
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
                        <Tooltip
                          title="Save Voice"
                          description="Extract vocal timbre profile from track"
                        >
                          <Button
                            variant="ghost"
                            size="xs"
                            data-guide="studio.feed-save-voice"
                            aria-label="SAVE VOICE"
                            onClick={() => void handleSaveVoice(t)}
                          >
                            <Mic2 size={12} />
                          </Button>
                        </Tooltip>
                        <FeedCheckAction
                          song={t.song}
                          onOpen={(song) => patch({ checkReportSong: song })}
                        />
                        <Tooltip
                          title={t.song.public ? 'Make Private' : 'Make Public'}
                          description={
                            t.song.public
                              ? 'Hide from public Market'
                              : 'Publish to public Market'
                          }
                        >
                          <Button
                            variant={t.song.public ? 'secondary' : 'ghost'}
                            size="xs"
                            data-guide="studio.feed-visibility"
                            aria-label={t.song.public ? 'MAKE PRIVATE' : 'MAKE PUBLIC'}
                            disabled={Boolean(publicPending)}
                            onClick={() =>
                              t.song.public
                                ? void togglePublic(t.song)
                                : patch({ publishConfirmSong: t.song })
                            }
                          >
                            {t.song.public ? <Globe size={12} /> : <Lock size={12} />}
                          </Button>
                        </Tooltip>
                      </>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
