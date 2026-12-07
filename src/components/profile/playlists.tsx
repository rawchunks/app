import React, { useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  Check,
  Globe,
  Heart,
  ListMusic,
  Lock,
  Pause,
  Play,
  Plus,
  Trash2,
  X,
} from 'lucide-react';
import { Pager } from '@/components/ui/pager';
import { Tooltip } from '@/components/ui/tooltip';
import { useCapacity, usePager } from '@/hooks/use-pager';
import { createPlaylistApi, updatePlaylistApi } from '@/hooks/use-playlists';
import { keys } from '@/lib/api/keys';
import type { Playlist, Song } from '@/lib/schema';
import { store, useStore } from '@/lib/store';

export interface Props {
  activeAddress: string | null;
  playlists: Playlist[];
  likedSongs: Song[];
  allKnownSongsById: Map<string, Song>;
  loading: boolean;
  mobileActive: boolean;
  onOpenTracklist: (playlistId: string) => void;
  onDeletePlaylist: (playlist: Playlist) => void;
}

export const Playlists: React.FC<Props> = ({
  activeAddress,
  playlists,
  likedSongs,
  allKnownSongsById,
  loading,
  mobileActive,
  onOpenTracklist,
  onDeletePlaylist,
}) => {
  const queryClient = useQueryClient();
  const isPlaying = useStore((s) => s.isPlaying);
  const activePlaylistId = useStore((s) => s.activePlaylistId);
  const activeContextId = useStore((s) => s.activeContextId);

  const [newName, setNewName] = useState('');
  const [creating, setCreating] = useState(false);
  const [showCreateInput, setShowCreateInput] = useState(false);
  const [togglingId, setTogglingId] = useState<string | null>(null);

  const rackRef = useRef<HTMLDivElement | null>(null);
  const rawCapacity = useCapacity(rackRef, { itemHeight: 58, gap: 6, min: 1 });
  const perPage = Math.max(1, rawCapacity - 1);

  const sortedPlaylists = useMemo(
    () =>
      [...playlists].sort((a, b) => {
        const tB = Date.parse(b.updated_at || b.created_at || '') || 0;
        const tA = Date.parse(a.updated_at || a.created_at || '') || 0;
        return tB - tA;
      }),
    [playlists],
  );
  const pager = usePager(sortedPlaylists, perPage);

  const handleCreatePlaylist = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeAddress || !newName.trim()) return;
    setCreating(true);
    try {
      await createPlaylistApi(
        {
          title: newName.trim(),
          creator: activeAddress,
          song_ids: [],
          public: false,
        },
        activeAddress,
      );
      await queryClient.invalidateQueries({ queryKey: keys.playlists.all });
      setNewName('');
      setShowCreateInput(false);
      toast.success('Created private playlist');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not create playlist');
    } finally {
      setCreating(false);
    }
  };

  const handleTogglePublic = async (playlist: Playlist) => {
    if (!activeAddress || togglingId === playlist.id) return;
    setTogglingId(playlist.id);
    try {
      const nextPublic = !playlist.public;
      await updatePlaylistApi(playlist.id, { public: nextPublic }, activeAddress);
      await queryClient.invalidateQueries({ queryKey: keys.playlists.all });
      toast.success(
        nextPublic
          ? `Playlist "${playlist.title}" is now PUBLIC`
          : `Playlist "${playlist.title}" is now PRIVATE`,
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not update playlist visibility');
    } finally {
      setTogglingId(null);
    }
  };

  const handlePlayPlaylist = (playlist: Playlist) => {
    const isPlayingPl =
      isPlaying &&
      (activePlaylistId === playlist.id || activeContextId === `playlist:${playlist.id}`);
    if (isPlayingPl) {
      void store.setPlaying(false);
      return;
    }
    const resolved = (playlist.song_ids || [])
      .map((id) => allKnownSongsById.get(id))
      .filter((s): s is Song => Boolean(s));
    if (resolved.length === 0) {
      toast.error('Add tracks from Market to play this playlist.');
      return;
    }
    void store.playCollection(resolved, `playlist:${playlist.id}`, playlist.id, {
      domain: 'playlist',
      id: `playlist:${playlist.id}`,
      label: playlist.title,
      isPrivate: !playlist.public && resolved.every((s) => !s.public),
    });
  };

  const isPlayingLiked = isPlaying && activeContextId === 'liked-crate' && !activePlaylistId;

  return (
    <div className={`workspace-rack-col ${mobileActive ? 'mobile-active' : ''}`}>
      <div className="workspace-rack-header">
        <div className="workspace-rack-title">
          <ListMusic size={12} />
          <span>MY PLAYLISTS</span>
          <span className="board-section-badge">{playlists.length}</span>
        </div>

        <div
          className="profile-header-controls"
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
        >
          {activeAddress &&
            (showCreateInput ? (
              <form className="profile-header-inline-create" onSubmit={handleCreatePlaylist}>
                <input
                  type="text"
                  className="profile-header-search-input"
                  placeholder="Playlist title..."
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  maxLength={80}
                  autoFocus
                />
                <button
                  type="submit"
                  className="profile-header-icon-btn primary"
                  disabled={creating || !newName.trim()}
                  aria-label="Create playlist"
                >
                  <Check size={12} />
                </button>
                <button
                  type="button"
                  className="profile-header-icon-btn"
                  onClick={() => {
                    setShowCreateInput(false);
                    setNewName('');
                  }}
                  aria-label="Cancel"
                >
                  <X size={12} />
                </button>
              </form>
            ) : (
              <Tooltip title="New Playlist">
                <button
                  type="button"
                  className="profile-header-icon-btn"
                  onClick={() => setShowCreateInput(true)}
                  aria-label="New playlist"
                >
                  <Plus size={12} />
                </button>
              </Tooltip>
            ))}

          <Pager
            page={pager.page}
            totalPages={pager.totalPages}
            onPageChange={pager.setPage}
            label="playlists"
          />
        </div>
      </div>

      <div ref={rackRef} className="workspace-rack-body">
        <div className="market-playlists-crate-grid">
          <div className="profile-liked-crate-wrap">
            <div className={`market-liked-crate ${isPlayingLiked ? 'is-playing' : ''}`}>
              <button
                type="button"
                className="market-liked-crate-hit"
                onClick={() => onOpenTracklist('liked-tracks')}
              >
                <div className="market-liked-crate-icon">
                  <Heart size={18} fill="currentColor" />
                </div>
                <div className="market-liked-crate-info">
                  <span className="market-liked-crate-title">LIKED TRACKS</span>
                  <span className="market-liked-crate-meta">{likedSongs.length} SAVED</span>
                </div>
              </button>
              <button
                type="button"
                className={`market-collection-play-btn ${isPlayingLiked ? 'playing' : ''}`}
                disabled={likedSongs.length === 0}
                onClick={() => {
                  if (isPlayingLiked) {
                    void store.setPlaying(false);
                  } else if (likedSongs.length > 0) {
                    void store.playCollection(likedSongs, 'liked-crate', null);
                  }
                }}
                aria-label="Play Liked Tracks"
              >
                {isPlayingLiked ? <Pause size={13} /> : <Play size={13} />}
              </button>
            </div>
          </div>

          {loading ? (
            <div className="profile-empty">
              <span className="profile-empty-title">LOADING…</span>
            </div>
          ) : pager.items.length === 0 ? (
            <div className="profile-empty">
              <span className="profile-empty-title">NO PLAYLISTS YET</span>
              <span className="profile-empty-desc">
                Curate private or public playlists from your library and Market tracks.
              </span>
            </div>
          ) : (
            pager.items.map((playlist) => {
              const resolvedSongs = (playlist.song_ids || [])
                .map((id) => allKnownSongsById.get(id))
                .filter((s): s is Song => Boolean(s));
              const cover =
                playlist.cover && playlist.cover.trim() !== ''
                  ? playlist.cover
                  : resolvedSongs[0]?.image || '/branding/mark.svg';
              const isPlayingPl =
                isPlaying &&
                (activePlaylistId === playlist.id ||
                  activeContextId === `playlist:${playlist.id}`);
              const isToggling = togglingId === playlist.id;

              return (
                <div key={playlist.id} className="market-crate-playlist-card">
                  <div className="market-crate-playlist-top">
                    <button
                      type="button"
                      className="market-crate-playlist-hit"
                      onClick={() => onOpenTracklist(playlist.id)}
                    >
                      <img
                        src={cover}
                        alt={playlist.title}
                        className="market-crate-playlist-cover"
                        loading="lazy"
                        decoding="async"
                      />
                      <div className="market-crate-playlist-info">
                        <span className="market-crate-playlist-title">{playlist.title}</span>
                        <span className="market-crate-playlist-meta">
                          {(playlist.song_ids || []).length} TRACKS • {playlist.plays ?? 0} PLAYS
                        </span>
                      </div>
                    </button>
                    <div className="market-crate-playlist-actions">
                      <Tooltip
                        title={playlist.public ? 'Public Playlist' : 'Private Playlist'}
                        description={
                          playlist.public ? 'Click to make Private' : 'Click to make Public'
                        }
                        position="top"
                      >
                        <button
                          type="button"
                          className={`market-crate-vis-btn ${playlist.public ? 'public' : 'private'}`}
                          disabled={isToggling}
                          onClick={() => void handleTogglePublic(playlist)}
                          aria-label={`Toggle visibility, currently ${playlist.public ? 'Public' : 'Private'}`}
                        >
                          {playlist.public ? <Globe size={11} /> : <Lock size={11} />}
                        </button>
                      </Tooltip>

                      <Tooltip
                        title="Delete Playlist"
                        description="Permanently delete this playlist"
                        position="top"
                      >
                        <button
                          type="button"
                          className="market-crate-delete-btn"
                          onClick={() => onDeletePlaylist(playlist)}
                          aria-label={`Delete playlist ${playlist.title}`}
                        >
                          <Trash2 size={11} />
                        </button>
                      </Tooltip>

                      <button
                        type="button"
                        className={`market-collection-play-btn ${isPlayingPl ? 'playing' : ''}`}
                        disabled={resolvedSongs.length === 0}
                        onClick={() => handlePlayPlaylist(playlist)}
                        aria-label={
                          isPlayingPl ? `Pause ${playlist.title}` : `Play ${playlist.title}`
                        }
                      >
                        {isPlayingPl ? <Pause size={13} /> : <Play size={13} />}
                      </button>
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
};
