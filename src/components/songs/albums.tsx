import React, { useState } from 'react';
import { Check, Globe, Lock, Plus } from 'lucide-react';
import { Modal } from '@/components/ui/modal';
import { Button } from '@/components/ui/button';
import { Pager } from '@/components/ui/pager';
import { usePager } from '@/hooks/use-pager';
import type { Album, Song } from '@/lib/schema';

export interface MultiAlbumModalProps {
  open: boolean;
  song: Song | null;
  albums: Album[];
  selectedIds: string[];
  onToggle: (albumId: string) => void;
  onCreateAlbum: (title: string) => Promise<void>;
  onClose: () => void;
  busy?: boolean;
}

const ALBUMS_PER_PAGE = 6;

export const MultiAlbumModal: React.FC<MultiAlbumModalProps> = ({
  open,
  song,
  albums,
  selectedIds,
  onToggle,
  onCreateAlbum,
  onClose,
  busy = false,
}) => {
  const [newTitle, setNewTitle] = useState('');
  const [creating, setCreating] = useState(false);
  const pager = usePager(albums, ALBUMS_PER_PAGE, song?.id);
  const selectedSet = new Set(selectedIds);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newTitle.trim();
    if (!trimmed || creating || busy) return;
    setCreating(true);
    try {
      await onCreateAlbum(trimmed);
      setNewTitle('');
    } finally {
      setCreating(false);
    }
  };

  return (
    <Modal isOpen={open && Boolean(song)} onClose={onClose} title="ALBUMS" size="sm">
      {song && (
        <div className="profile-modal-body">
          <div className="market-playlist-modal-target">{song.title}</div>

          <div className="market-playlist-modal-list">
            {albums.length === 0 ? (
              <div className="market-playlist-modal-empty">Create an album below</div>
            ) : (
              pager.items.map((album) => {
                const alreadyIn = selectedSet.has(album.id);
                const trackCount = album.song_count ?? album.song_ids?.length ?? 0;
                return (
                  <button
                    key={album.id}
                    type="button"
                    className={`market-playlist-modal-option ${alreadyIn ? 'in-playlist' : ''}`}
                    disabled={busy}
                    onClick={() => onToggle(album.id)}
                  >
                    <div className="market-playlist-modal-option-left">
                      {album.public ? <Globe size={12} /> : <Lock size={12} />}
                      <span className="market-playlist-modal-option-title">{album.title}</span>
                    </div>
                    <span className="market-playlist-modal-option-meta">
                      {alreadyIn ? <Check size={12} /> : `${trackCount}`}
                    </span>
                  </button>
                );
              })
            )}
          </div>

          <Pager
            page={pager.page}
            totalPages={pager.totalPages}
            onPageChange={pager.setPage}
            label="albums"
          />

          <form className="market-playlist-modal-create" onSubmit={(e) => void handleSubmit(e)}>
            <input
              type="text"
              className="market-playlist-modal-input"
              placeholder="New album..."
              value={newTitle}
              onChange={(e) => setNewTitle(e.target.value)}
              maxLength={80}
            />
            <Button
              type="submit"
              size="xs"
              variant="primary"
              disabled={creating || busy || !newTitle.trim()}
              aria-label="Create album and add track"
            >
              <Plus size={12} />
            </Button>
          </form>
        </div>
      )}
    </Modal>
  );
};
