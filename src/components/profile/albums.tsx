import React, { useRef } from 'react';
import {
  Disc3,
  Globe,
  Image as ImageIcon,
  Lock,
  Music,
  Pause,
  Pencil,
  Play,
  Plus,
  Trash2,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Pager } from '@/components/ui/pager';
import { Tooltip } from '@/components/ui/tooltip';
import { Badges as GenreBadges } from '@/components/songs/tags';
import { resolveAlbumSongs } from '@/hooks/use-albums';
import { useCapacity, usePager } from '@/hooks/use-pager';
import type { Album, Song } from '@/lib/schema';
import { useStore } from '@/lib/store';

export interface Props {
  activeAddress: string | null;
  albums: Album[];
  songs: Song[];
  loading: boolean;
  togglingAlbumId: string | null;
  mobileActive: boolean;
  onCreateAlbum: () => void;
  onEditAlbum: (album: Album) => void;
  onTogglePublic: (album: Album) => void;
  onDeleteAlbum: (album: Album) => void;
  onOpenTracklist: (albumId: string) => void;
  onPlayAlbum: (album: Album) => void;
}

export const Albums: React.FC<Props> = ({
  activeAddress,
  albums,
  songs,
  loading,
  togglingAlbumId,
  mobileActive,
  onCreateAlbum,
  onEditAlbum,
  onTogglePublic,
  onDeleteAlbum,
  onOpenTracklist,
  onPlayAlbum,
}) => {
  const isPlaying = useStore((s) => s.isPlaying);
  const activeContextId = useStore((s) => s.activeContextId);

  const rackRef = useRef<HTMLDivElement | null>(null);
  const perPage = useCapacity(rackRef, {
    orientation: 'grid',
    itemWidth: 156,
    itemHeight: 230,
    gap: 8,
    min: 1,
  });
  const pager = usePager(albums, perPage);

  return (
    <div className={`workspace-rack-col ${mobileActive ? 'mobile-active' : ''}`}>
      <div className="workspace-rack-header" data-guide="workspace.albums-heading">
        <div className="workspace-rack-title">
          <Disc3 size={12} />
          <span>MY ALBUMS</span>
          <span className="board-section-badge">{albums.length}</span>
        </div>
        <div className="profile-header-controls">
          {activeAddress && (
            <Tooltip title="New Album">
              <button
                type="button"
                className="profile-header-icon-btn"
                onClick={onCreateAlbum}
                aria-label="New album"
              >
                <Plus size={12} />
              </button>
            </Tooltip>
          )}
          <Pager
            page={pager.page}
            totalPages={pager.totalPages}
            onPageChange={pager.setPage}
            label="albums"
          />
        </div>
      </div>

      <div ref={rackRef} className="workspace-rack-body">
        {loading ? (
          <div className="profile-empty">
            <span className="profile-empty-title">LOADING ALBUMS…</span>
          </div>
        ) : albums.length === 0 ? (
          <div className="profile-empty">
            <span className="profile-empty-title">NO ALBUMS CREATED YET</span>
            <span className="profile-empty-desc">
              Group drafts and published singles with custom track ordering and cover art.
            </span>
            {activeAddress && (
              <Button variant="secondary" size="xs" onClick={onCreateAlbum}>
                <Plus size={11} />
                <span>NEW ALBUM</span>
              </Button>
            )}
          </div>
        ) : (
          <div className="market-grid workspace-rack-grid">
            {pager.items.map((album) => {
              const resolvedSongs = resolveAlbumSongs(album, songs);
              const cover =
                album.cover && album.cover.trim() !== ''
                  ? album.cover
                  : resolvedSongs[0]?.image || '';
              const isPlayingAlb = isPlaying && activeContextId === `album:${album.id}`;
              const isToggling = togglingAlbumId === album.id;
              const galleryCount = Array.isArray(album.gallery) ? album.gallery.length : 0;

              return (
                <div key={album.id} className="market-collection-card">
                  <div
                    className={`market-collection-media ${!cover ? 'is-logo' : ''}`}
                    onClick={() => onOpenTracklist(album.id)}
                  >
                    <img
                      src={cover || '/branding/mark.svg'}
                      alt={album.title}
                      loading="lazy"
                      decoding="async"
                    />

                    <Tooltip
                      title={album.public ? 'Public Album' : 'Private Album'}
                      description={
                        album.public ? 'Click to make Private' : 'Click to make Public'
                      }
                      position="top"
                    >
                      <button
                        type="button"
                        className={`market-collection-vis-btn ${album.public ? 'public' : 'private'}`}
                        disabled={isToggling}
                        onClick={(e) => {
                          e.stopPropagation();
                          onTogglePublic(album);
                        }}
                        aria-label={`Toggle visibility, currently ${album.public ? 'Public' : 'Private'}`}
                      >
                        {album.public ? <Globe size={11} /> : <Lock size={11} />}
                      </button>
                    </Tooltip>

                    <Tooltip
                      title="Edit Album"
                      description="Cover, concept & track order"
                      position="top"
                    >
                      <button
                        type="button"
                        className="market-collection-edit-btn"
                        onClick={(e) => {
                          e.stopPropagation();
                          onEditAlbum(album);
                        }}
                        aria-label={`Edit album ${album.title}`}
                      >
                        <Pencil size={11} />
                      </button>
                    </Tooltip>

                    <Tooltip
                      title="Delete Album"
                      description="Remove album (tracks kept)"
                      position="top"
                    >
                      <button
                        type="button"
                        className="market-collection-delete-btn"
                        onClick={(e) => {
                          e.stopPropagation();
                          onDeleteAlbum(album);
                        }}
                        aria-label={`Delete album ${album.title}`}
                      >
                        <Trash2 size={11} />
                      </button>
                    </Tooltip>

                    <button
                      type="button"
                      className={`market-collection-play-btn ${isPlayingAlb ? 'playing' : ''}`}
                      disabled={resolvedSongs.length === 0}
                      onClick={(e) => {
                        e.stopPropagation();
                        onPlayAlbum(album);
                      }}
                      aria-label={isPlayingAlb ? `Pause ${album.title}` : `Play ${album.title}`}
                    >
                      {isPlayingAlb ? <Pause size={14} /> : <Play size={14} />}
                    </button>
                  </div>

                  <div className="market-collection-body">
                    <button
                      type="button"
                      className="profile-album-expand-btn"
                      onClick={() => onOpenTracklist(album.id)}
                      aria-label={`Open tracklist for ${album.title}`}
                    >
                      <div className="market-collection-title">{album.title}</div>

                      <div className="market-collection-meta">
                        <Music size={10} />
                        <span>{resolvedSongs.length}</span>
                        {album.genre && (
                          <>
                            <span>•</span>
                            <GenreBadges
                              genres={album.genre
                                .split(',')
                                .map((g) => g.trim())
                                .filter(Boolean)}
                            />
                          </>
                        )}
                        {galleryCount > 0 && (
                          <>
                            <span>•</span>
                            <ImageIcon size={10} />
                            <span>{galleryCount}</span>
                          </>
                        )}
                      </div>
                    </button>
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
