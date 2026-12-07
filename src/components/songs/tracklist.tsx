import React from 'react';
import { Pause, Pencil, Play, Trash2 } from 'lucide-react';
import { Modal } from '@/components/ui/modal';
import { Button } from '@/components/ui/button';
import { Pager } from '@/components/ui/pager';
import { Cover } from './cover';
import { usePager } from '@/hooks/use-pager';
import { duration as formatDuration } from '@/lib/format';
import type { Song } from '@/lib/schema';

export interface TracklistModalProps {
  open: boolean;
  title: string;
  subtitle?: string;
  cover?: string | null;
  songs: Song[];
  activeSongId?: string | null;
  isPlaying?: boolean;
  onPlaySong: (song: Song, index: number) => void;
  onPlayAll?: () => void;
  onRemoveSong?: (song: Song) => void;
  onEdit?: () => void;
  onDelete?: () => void;
  onClose: () => void;
  extraActions?: React.ReactNode;
}

const TRACKS_PER_PAGE = 6;

export const TracklistModal: React.FC<TracklistModalProps> = ({
  open,
  title,
  subtitle,
  cover,
  songs,
  activeSongId,
  isPlaying = false,
  onPlaySong,
  onPlayAll,
  onRemoveSong,
  onEdit,
  onDelete,
  onClose,
  extraActions,
}) => {
  const pager = usePager(songs, TRACKS_PER_PAGE, title);
  const resolvedCover = cover?.trim() ? cover : songs[0]?.image || null;

  return (
    <Modal isOpen={open} onClose={onClose} title={title.toUpperCase()} size="sm">
      <div className="market-playlist-detail-modal">
        <div className="market-playlist-focus-top">
          <Cover
            image={resolvedCover}
            alt={title}
            className="market-playlist-focus-cover"
          />
          <div className="market-playlist-focus-info">
            <span className="market-playlist-focus-title">{title}</span>
            {subtitle && <span className="market-playlist-focus-meta">{subtitle}</span>}
            <div className="market-playlist-focus-btns">
              {onPlayAll && (
                <Button
                  variant="primary"
                  size="xs"
                  className="btn-solid"
                  disabled={songs.length === 0}
                  onClick={onPlayAll}
                >
                  {isPlaying ? <Pause size={11} /> : <Play size={11} />}
                  <span>{isPlaying ? 'PAUSE' : 'PLAY ALL'}</span>
                </Button>
              )}
              {onEdit && (
                <Button variant="secondary" size="xs" onClick={onEdit}>
                  <Pencil size={11} />
                  <span>EDIT</span>
                </Button>
              )}
              {extraActions}
              {onDelete && (
                <Button variant="danger" size="xs" onClick={onDelete}>
                  <Trash2 size={11} />
                  <span>DELETE</span>
                </Button>
              )}
            </div>
          </div>
        </div>

        {songs.length === 0 ? (
          <div className="market-playlist-modal-empty">No playable tracks yet.</div>
        ) : (
          <>
            <div className="market-playlist-tracklist">
              {pager.items.map((song, localIdx) => {
                const absIdx = pager.startIndex + localIdx;
                const isActive = activeSongId === song.id;
                return (
                  <div key={`${song.id}-${absIdx}`} className="market-playlist-track-row-wrap">
                    <button
                      type="button"
                      className={`market-playlist-track-row ${isActive ? 'active' : ''}`}
                      onClick={() => onPlaySong(song, absIdx)}
                    >
                      <span className="market-playlist-track-idx">{absIdx + 1}</span>
                      <span className="market-playlist-track-name">{song.title}</span>
                      {song.duration && song.duration > 0 ? (
                        <span className="market-playlist-track-artist">
                          {formatDuration(song.duration)}
                        </span>
                      ) : null}
                    </button>
                    {onRemoveSong && (
                      <button
                        type="button"
                        className="market-playlist-track-remove-btn"
                        onClick={() => onRemoveSong(song)}
                        aria-label={`Remove ${song.title}`}
                      >
                        <Trash2 size={11} />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
            <Pager
              page={pager.page}
              totalPages={pager.totalPages}
              onPageChange={pager.setPage}
              label="tracks"
            />
          </>
        )}
      </div>
    </Modal>
  );
};
