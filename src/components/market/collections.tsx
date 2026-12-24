import React, { useRef, useState } from 'react';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Check, Disc3, ListMusic, Pause, Play, Plus, Trash2, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Pager } from '@/components/ui/pager';
import { Tabs } from '@/components/ui/tabs';
import { Tooltip } from '@/components/ui/tooltip';
import { resolveAlbumSongs } from '@/hooks/use-albums';
import { useCapacity, usePager } from '@/hooks/use-pager';
import {
  createPlaylistApi,
  deletePlaylistApi,
  recordPlaylistPlayApi,
  removeSongFromPlaylistApi,
} from '@/hooks/use-playlists';
import { useMobile } from '@/hooks/use-viewport';
import { api } from '@/lib/api/client';
import { normalizeSong } from '@/lib/api/songs';
import { openGate } from '@/lib/gate';
import { store, useStore } from '@/lib/store';
import type { Album, Playlist, Song } from '@/lib/schema';
import { resolveCreatorLabel, type CreatorGroup } from './groups';

export function playPlaylistCollection(
  playlist: Playlist,
  songsById: ReadonlyMap<string, Song>,
): void {
  const resolved = (playlist.song_ids || [])
    .map((id) => songsById.get(id))
    .filter((s): s is Song => Boolean(s));
  if (resolved.length === 0) {
    toast.error('This playlist has no playable public tracks yet.');
    return;
  }
  const st = store.getState();
  const wasPlayingThis = st.isPlaying && st.activePlaylistId === playlist.id;
  void store.playCollection(resolved, `playlist:${playlist.id}`, playlist.id, {
    domain: 'playlist',
    id: `playlist:${playlist.id}`,
    label: playlist.title,
    isPrivate: !playlist.public,
  });
  if (!wasPlayingThis) {
    recordPlaylistPlayApi(playlist.id);
  }
}

export async function playAlbumCollection(album: Album, publicSongs: Song[]): Promise<void> {
  let albumSongs = resolveAlbumSongs(album, publicSongs).filter((s) => s.public);
  const expectedCount = album.public_song_count ?? album.song_ids?.length ?? album.song_count ?? 0;

  if (albumSongs.length === 0 || (expectedCount > 0 && albumSongs.length < expectedCount)) {
    try {
      const res = await api.fetch(`/api/albums/${encodeURIComponent(album.id)}`);
      if (res.ok) {
        const rawDetail = (await res.json()) as Album;
        const detail: Album = Array.isArray(rawDetail?.songs)
          ? { ...rawDetail, songs: rawDetail.songs.map(normalizeSong) }
          : rawDetail;
        const resolved = resolveAlbumSongs(detail, publicSongs).filter((s) => s.public);
        if (resolved.length > 0) {
          albumSongs = resolved;
        }
      }
    } catch {
      // Fall through to locally resolved songs if detail fetch fails
    }
  }

  if (albumSongs.length === 0) {
    toast.error('No public tracks in this album.');
    return;
  }
  void store.playCollection(albumSongs, `album:${album.id}`, null, {
    domain: 'album',
    id: `album:${album.id}`,
    label: album.title,
    isPrivate: false,
  });
}

export async function removePlaylistSong(
  playlist: Playlist,
  song: Song,
  readAddress: string | null | undefined,
  queryClient: QueryClient,
): Promise<void> {
  if (!readAddress) return;
  try {
    await removeSongFromPlaylistApi(playlist.id, song.id, readAddress);
    await queryClient.invalidateQueries({ queryKey: ['playlists'] });
    toast.success(`Removed "${song.title}" from "${playlist.title}"`);
  } catch (err) {
    toast.error(err instanceof Error ? err.message : 'Failed to remove track');
  }
}

export async function deletePlaylistEntry(
  playlist: Playlist,
  readAddress: string | null | undefined,
  queryClient: QueryClient,
): Promise<boolean> {
  if (!readAddress) return false;
  try {
    await deletePlaylistApi(playlist.id, readAddress);
    await queryClient.invalidateQueries({ queryKey: ['playlists'] });
    toast.success(`Deleted playlist "${playlist.title}"`);
    return true;
  } catch (err) {
    toast.error(err instanceof Error ? err.message : 'Failed to delete playlist');
    return false;
  }
}

export interface CollectionsProps {
  albums: Album[];
  playlists: Playlist[];
  publicSongs: Song[];
  songsById: ReadonlyMap<string, Song>;
  creatorGroups: readonly CreatorGroup[];
  readAddress?: string | null;
  expandedPlaylistId: string | null;
  onOpenAlbum: (albumId: string) => void;
  onPlayAlbum: (album: Album) => void;
  onOpenPlaylist: (playlistId: string) => void;
  onPlayPlaylist: (playlist: Playlist) => void;
  onDeletePlaylist: (playlist: Playlist) => void;
}

type CollectionsTab = 'albums' | 'playlists';

const DESKTOP_ALBUMS_PER_PAGE = 6;

export const Collections: React.FC<CollectionsProps> = ({
  albums,
  playlists,
  publicSongs,
  songsById,
  creatorGroups,
  readAddress,
  expandedPlaylistId,
  onOpenAlbum,
  onPlayAlbum,
  onOpenPlaylist,
  onPlayPlaylist,
  onDeletePlaylist,
}) => {
  const queryClient = useQueryClient();
  const isMobile = useMobile();
  const [mobileTab, setMobileTab] = useState<CollectionsTab>('albums');
  const [showCreate, setShowCreate] = useState(false);
  const [playlistTitle, setPlaylistTitle] = useState('');
  const [creating, setCreating] = useState(false);

  const albumsGridRef = useRef<HTMLDivElement>(null);
  const playlistsGridRef = useRef<HTMLDivElement>(null);

  const isPlaying = useStore((s) => s.isPlaying);
  const activeContextId = useStore((s) => s.activeContextId);
  const activePlaylistId = useStore((s) => s.activePlaylistId);

  const mobileAlbumsCapacity = useCapacity(albumsGridRef, {
    orientation: 'vertical',
    itemHeight: 60,
    gap: 8,
    min: 3,
    max: 6,
  });

  const playlistsCapacity = useCapacity(playlistsGridRef, {
    orientation: 'vertical',
    itemHeight: 54,
    gap: 6,
    min: 3,
    max: 6,
  });

  const albumPager = usePager(
    albums,
    isMobile ? mobileAlbumsCapacity : DESKTOP_ALBUMS_PER_PAGE,
  );
  const playlistPager = usePager(playlists, playlistsCapacity);

  const handleCreatePlaylist = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!readAddress) {
      openGate();
      return;
    }
    const title = playlistTitle.trim();
    if (!title) return;
    setCreating(true);
    try {
      await createPlaylistApi(
        {
          title,
          creator: readAddress,
          song_ids: [],
          cover: '',
          public: true,
        },
        readAddress,
      );
      await queryClient.invalidateQueries({ queryKey: ['playlists'] });
      toast.success(`Created playlist "${title}"`);
      setPlaylistTitle('');
      setShowCreate(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not create playlist');
    } finally {
      setCreating(false);
    }
  };

  return (
    <>
      <Tabs
        value={mobileTab}
        onChange={setMobileTab}
        ariaLabel="Collections view"
        className="market-pulse-mobile-tabs market-stage-mobile-tabs"
        tabClassName="market-pulse-mobile-tab"
        items={[
          {
            id: 'albums',
            label: 'ALBUMS',
            icon: <Disc3 size={12} />,
            badge: <span className="market-quick-count">{albums.length}</span>,
          },
          {
            id: 'playlists',
            label: 'PLAYLISTS',
            icon: <ListMusic size={12} />,
            badge: <span className="market-quick-count">{playlists.length}</span>,
          },
        ]}
      />

      <div className="market-collections-grid">
        {/* Left Block: ALBUMS (Vinyl Sleeve Cards) */}
        <div
          className={`market-collections-column ${mobileTab === 'albums' ? 'is-mobile-active' : ''}`}
        >
          <div className="market-pulse-col-header">
            <div className="market-pulse-col-title-wrap">
              <Disc3 size={14} className="market-shelf-icon" />
              <h2 className="market-shelf-title">ALBUMS</h2>
              <span className="market-block-count">{albums.length}</span>
            </div>
            <div className="market-pulse-col-actions">
              <Pager
                page={albumPager.page}
                totalPages={albumPager.totalPages}
                onPageChange={albumPager.setPage}
                label="albums"
              />
            </div>
          </div>

          {albumPager.items.length === 0 ? (
            <div className="market-col-empty">No public albums yet.</div>
          ) : (
            <div ref={albumsGridRef} className="market-vinyl-grid">
              {albumPager.items.map((album) => {
                const albumSongs = resolveAlbumSongs(album, publicSongs).filter((s) => s.public);
                const trackCount =
                  album.public_song_count ??
                  album.song_ids?.length ??
                  album.song_count ??
                  albumSongs.length;
                const cover =
                  album.cover && album.cover.trim() !== ''
                    ? album.cover
                    : albumSongs[0]?.image || '/branding/mark.svg';
                const isPlayingAlbum = isPlaying && activeContextId === `album:${album.id}`;

                return (
                  <div
                    key={album.id}
                    className={`market-vinyl-card ${isPlayingAlbum ? 'is-playing' : ''}`}
                  >
                    <div className="market-vinyl-sleeve">
                      <img src={cover} alt={album.title} loading="lazy" />
                      <div className="market-vinyl-disc" />
                      <button
                        type="button"
                        className={`market-collection-play-btn ${isPlayingAlbum ? 'playing' : ''}`}
                        onClick={() => onPlayAlbum(album)}
                        aria-label={`Play ${album.title}`}
                      >
                        {isPlayingAlbum ? <Pause size={13} /> : <Play size={13} />}
                      </button>
                    </div>
                    <button
                      type="button"
                      className="market-vinyl-info market-card-primary-hit"
                      onClick={() => onOpenAlbum(album.id)}
                      aria-label={`Open album ${album.title}`}
                    >
                      <span className="market-vinyl-title">{album.title}</span>
                      <span className="market-vinyl-meta">
                        {resolveCreatorLabel(creatorGroups, album.creator)} • {trackCount}
                      </span>
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Right Block: COMMUNITY PLAYLISTS */}
        <div
          className={`market-collections-column ${mobileTab === 'playlists' ? 'is-mobile-active' : ''}`}
        >
          <div className="market-pulse-col-header">
            <div className="market-pulse-col-title-wrap">
              <ListMusic size={14} className="market-shelf-icon" />
              <h2 className="market-shelf-title">PLAYLISTS</h2>
              <span className="market-block-count">{playlists.length}</span>
            </div>
            <div className="market-pulse-col-actions">
              <Tooltip title="New Playlist">
                <button
                  type="button"
                  className="market-stepper-btn"
                  onClick={() => {
                    if (!readAddress) {
                      openGate();
                      return;
                    }
                    setShowCreate((prev) => !prev);
                  }}
                  aria-label="New Playlist"
                >
                  <Plus size={12} />
                </button>
              </Tooltip>
              <Pager
                page={playlistPager.page}
                totalPages={playlistPager.totalPages}
                onPageChange={playlistPager.setPage}
                label="playlists"
              />
            </div>
          </div>

          {showCreate && (
            <form className="market-shelf-inline-form" onSubmit={handleCreatePlaylist}>
              <input
                type="text"
                className="market-playlist-modal-input"
                placeholder="NEW PLAYLIST..."
                value={playlistTitle}
                onChange={(e) => setPlaylistTitle(e.target.value)}
                maxLength={80}
                autoFocus
              />
              <Button
                type="submit"
                size="xs"
                variant="primary"
                disabled={creating || !playlistTitle.trim()}
                aria-label="Create playlist"
              >
                <Check size={12} />
              </Button>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => setShowCreate(false)}
                aria-label="Cancel"
              >
                <X size={12} />
              </Button>
            </form>
          )}

          <div ref={playlistsGridRef} className="market-playlists-crate-grid">
            {playlistPager.items.length === 0 ? (
              <div className="market-col-empty">No public playlists yet.</div>
            ) : (
              playlistPager.items.map((pl) => {
                const plSongs = (pl.song_ids || [])
                  .map((id) => songsById.get(id))
                  .filter((s): s is Song => Boolean(s));
                const plCount = Math.max(plSongs.length, pl.song_ids?.length ?? 0);
                const cover =
                  pl.cover && pl.cover.trim() !== ''
                    ? pl.cover
                    : plSongs[0]?.image || '/branding/mark.svg';
                const isPlayingPl = isPlaying && activePlaylistId === pl.id;
                const isOwner = Boolean(
                  readAddress &&
                    pl.creator &&
                    pl.creator.toLowerCase() === readAddress.toLowerCase(),
                );

                return (
                  <div
                    key={pl.id}
                    className={`market-crate-playlist-card ${expandedPlaylistId === pl.id ? 'is-expanded' : ''}`}
                  >
                    <div className="market-crate-playlist-top">
                      <button
                        type="button"
                        className="market-crate-playlist-hit"
                        onClick={() => onOpenPlaylist(pl.id)}
                        aria-label={`Open playlist ${pl.title}`}
                      >
                        <img
                          src={cover}
                          alt={pl.title}
                          className="market-crate-playlist-cover"
                          loading="lazy"
                        />
                        <div className="market-crate-playlist-info">
                          <span className="market-crate-playlist-title">{pl.title}</span>
                          <span className="market-crate-playlist-meta">
                            {resolveCreatorLabel(creatorGroups, pl.creator)} • {plCount}
                          </span>
                        </div>
                      </button>
                      <div className="market-crate-playlist-actions">
                        {isOwner && (
                          <Tooltip title="Delete playlist">
                            <button
                              type="button"
                              className="market-crate-delete-btn"
                              onClick={() => onDeletePlaylist(pl)}
                              aria-label={`Delete ${pl.title}`}
                            >
                              <Trash2 size={11} />
                            </button>
                          </Tooltip>
                        )}
                        <button
                          type="button"
                          className={`market-collection-play-btn ${isPlayingPl ? 'playing' : ''}`}
                          onClick={() => onPlayPlaylist(pl)}
                          aria-label={`Play ${pl.title}`}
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
    </>
  );
};
