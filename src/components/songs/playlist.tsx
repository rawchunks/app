import React, { useRef, useState } from 'react';
import { Check, ListPlus, ListStart, Plus, Share2 } from 'lucide-react';
import { toast } from 'sonner';
import { useQueryClient } from '@tanstack/react-query';
import { Tooltip } from '@/components/ui/tooltip';
import { Popover } from '@/components/ui/popover';
import { store } from '../../lib/store';
import { useSelectedUserAddress } from '../../hooks/use-address';
import {
  addSongToPlaylistApi,
  createPlaylistApi,
  removeSongFromPlaylistApi,
  useCreatorPlaylists,
} from '../../hooks/use-playlists';
import type { Song } from '../../lib/schema';

export interface Props {
  song: Song;
  className?: string;
  onShare?: (song: Song) => void;
}

export const PlaylistAdder: React.FC<Props> = ({
  song,
  className = '',
  onShare,
}) => {
  const { readAddress } = useSelectedUserAddress();
  const { data: myPlaylists = [] } = useCreatorPlaylists(readAddress);
  const queryClient = useQueryClient();

  const [open, setOpen] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const btnRef = useRef<HTMLButtonElement>(null);

  const inAnyPlaylist = myPlaylists.some((pl) => pl.song_ids?.includes(song.id));

  const handleToggleSongInPlaylist = async (playlistId: string, currentlyIn: boolean) => {
    if (!readAddress) {
      toast.error('Connect account to manage playlists');
      return;
    }
    setBusyId(playlistId);
    try {
      if (currentlyIn) {
        await removeSongFromPlaylistApi(playlistId, song.id, readAddress);
        toast.success('Removed from playlist');
      } else {
        await addSongToPlaylistApi(playlistId, song.id, readAddress);
        toast.success('Added to playlist');
      }
      await queryClient.invalidateQueries({ queryKey: ['playlists'] });
    } catch (err: any) {
      toast.error(err?.message || 'Could not update playlist');
    } finally {
      setBusyId(null);
    }
  };

  const handleCreatePlaylist = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!readAddress) {
      toast.error('Connect account to create playlists');
      return;
    }
    const trimmed = newTitle.trim();
    if (!trimmed) return;
    setCreating(true);
    try {
      await createPlaylistApi(
        {
          title: trimmed,
          creator: readAddress,
          cover: song.image || null,
          song_ids: [song.id],
          public: true,
        },
        readAddress,
      );
      await queryClient.invalidateQueries({ queryKey: ['playlists'] });
      setNewTitle('');
      toast.success(`Added to "${trimmed}"`);
    } catch (err: any) {
      toast.error(err?.message || 'Could not create playlist');
    } finally {
      setCreating(false);
    }
  };

  return (
    <>
      <Tooltip
        title={inAnyPlaylist ? 'Saved in Playlist' : 'Add to Playlist / Queue'}
        description="Save to playlist or queue"
      >
        <button
          ref={btnRef}
          type="button"
          className={`social-add-btn ${inAnyPlaylist ? 'in-playlist' : ''} ${open ? 'active' : ''} ${className}`.trim()}
          onClick={(e) => {
            e.stopPropagation();
            setOpen((prev) => !prev);
          }}
          aria-label="Add to playlist or queue"
          aria-expanded={open}
        >
          {inAnyPlaylist ? <Check size={13} /> : <Plus size={13} />}
        </button>
      </Tooltip>

      <Popover
        open={open}
        onClose={() => setOpen(false)}
        anchorRef={btnRef}
        placement="bottom"
        align="end"
        mobileSheet
        sheetTitle={song.title}
        className="social-playlist-popover"
        role="dialog"
        ariaLabel="Add to playlist or queue"
      >
        <div className="social-popover-quick-row">
          <button
            type="button"
            className="social-popover-quick-btn"
            onClick={() => {
              store.playNext(song);
              setOpen(false);
            }}
          >
            <ListStart size={12} />
            <span>NEXT</span>
          </button>
          <button
            type="button"
            className="social-popover-quick-btn"
            onClick={() => {
              store.addToQueue(song);
              setOpen(false);
            }}
          >
            <ListPlus size={12} />
            <span>QUEUE</span>
          </button>
          {onShare && (
            <button
              type="button"
              className="social-popover-quick-btn"
              onClick={() => {
                setOpen(false);
                onShare(song);
              }}
            >
              <Share2 size={12} />
              <span>SHARE</span>
            </button>
          )}
        </div>

        <hr className="social-popover-divider" />
        <div className="social-popover-section-label">PLAYLISTS</div>

        {!readAddress ? (
          <div className="social-popover-empty">Connect account to save playlists</div>
        ) : (
          <>
            <div className="social-popover-list">
              {myPlaylists.length === 0 ? (
                <div className="social-popover-empty">No playlists yet</div>
              ) : (
                myPlaylists.map((pl) => {
                  const hasSong = Boolean(pl.song_ids?.includes(song.id));
                  const isBusy = busyId === pl.id;
                  return (
                    <button
                      key={pl.id}
                      type="button"
                      disabled={isBusy}
                      className={`social-popover-item ${hasSong ? 'checked' : ''}`}
                      onClick={() => void handleToggleSongInPlaylist(pl.id, hasSong)}
                    >
                      <span className="social-popover-check">
                        {hasSong ? <Check size={11} /> : <Plus size={11} />}
                      </span>
                      <span className="social-popover-title">{pl.title}</span>
                      <span className="social-popover-count">{pl.song_ids?.length ?? 0}</span>
                    </button>
                  );
                })
              )}
            </div>

            <hr className="social-popover-divider" />
            <form className="social-popover-create" onSubmit={handleCreatePlaylist}>
              <input
                type="text"
                className="social-popover-input"
                placeholder="+ New playlist..."
                value={newTitle}
                onChange={(e) => setNewTitle(e.target.value)}
                maxLength={60}
              />
              <button
                type="submit"
                className="social-popover-submit"
                disabled={creating || !newTitle.trim()}
                aria-label="Create playlist"
              >
                <Plus size={12} />
              </button>
            </form>
          </>
        )}
      </Popover>
    </>
  );
};
