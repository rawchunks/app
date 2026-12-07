import React, { useEffect, useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, Disc3, Music, Plus, X } from 'lucide-react';
import { toast } from 'sonner';
import { Modal } from '@/components/ui/modal';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Pager } from '@/components/ui/pager';
import { GenresModal } from './genres';
import { Tags } from './tags';
import { Artwork } from './artwork';
import { useCover } from '@/hooks/use-cover';
import { useOptions } from '@/hooks/use-options';
import { usePager } from '@/hooks/use-pager';
import {
  addSongToAlbumApi,
  createAlbumApi,
  getSongAlbumIds,
  removeSongFromAlbumApi,
  reorderAlbumSongsApi,
  resolveAlbumSongs,
  updateAlbumApi,
} from '@/hooks/use-albums';
import { resolveCanonicalGenres } from '@/lib/songs/meta';
import { store } from '@/lib/store';
import type { Album, AlbumReleaseConfig, Song } from '@/lib/schema';

export interface AlbumModalProps {
  isOpen: boolean;
  onClose: () => void;
  album: Album | null;
  activeAddress?: string | null;
  songs: Song[];
  onSaved: () => void;
}

const AVAILABLE_PER_PAGE = 5;

export const AlbumModal: React.FC<AlbumModalProps> = ({
  isOpen,
  onClose,
  album,
  activeAddress,
  songs,
  onSaved,
}) => {
  const { data: optionsData } = useOptions();
  const genreCategories = optionsData?.generation?.genres ?? [];
  const [title, setTitle] = useState('');
  const [genres, setGenres] = useState<string[]>([]);
  const [genresModalOpen, setGenresModalOpen] = useState(false);
  const [description, setDescription] = useState('');
  const [concept, setConcept] = useState('');
  const [coverUrl, setCoverUrl] = useState<string | null>(null);
  const [selectedSongIds, setSelectedSongIds] = useState<string[]>([]);
  const [albumTab, setAlbumTab] = useState<'details' | 'tracks'>('details');
  const [saving, setSaving] = useState(false);

  const cover = useCover({
    userAddress: activeAddress,
    onResolved: (url) => setCoverUrl(url),
  });

  useEffect(() => {
    cover.abort();

    if (!isOpen) {
      setGenresModalOpen(false);
      return;
    }
    setAlbumTab('details');
    if (album) {
      setTitle(album.title || '');
      setGenres(
        album.genre ? resolveCanonicalGenres([album.genre], genreCategories).slice(0, 3) : [],
      );
      setDescription(album.description || '');
      setConcept(album.concept || '');
      setCoverUrl(album.cover && album.cover.trim() !== '' ? album.cover : null);
      setSelectedSongIds(resolveAlbumSongs(album, songs).map((s) => s.id));
    } else {
      setTitle('');
      setGenres([]);
      setDescription('');
      setConcept('');
      setCoverUrl(null);
      setSelectedSongIds([]);
    }
    return () => {
      cover.abort();
    };
  }, [isOpen, album?.id]);

  useEffect(() => {
    if (isOpen && genreCategories.length > 0) {
      setGenres((prev) => resolveCanonicalGenres(prev, genreCategories).slice(0, 3));
    }
  }, [isOpen, genreCategories]);

  const handleGenerateCover = async () => {
    const cleanTitle = title.trim();
    const cleanPrompt = [concept.trim(), description.trim()].filter(Boolean).join(' — ');
    if (!cleanTitle && !cleanPrompt && genres.length === 0) {
      toast.error('Enter a title, concept, description, or genre first');
      return;
    }
    await cover.generate({
      kind: 'album',
      title: cleanTitle || undefined,
      prompt: cleanPrompt || undefined,
      genres,
    });
  };

  const addTrack = (songId: string) => {
    setSelectedSongIds((prev) => (prev.includes(songId) ? prev : [...prev, songId]));
  };

  const removeTrack = (songId: string) => {
    setSelectedSongIds((prev) => prev.filter((id) => id !== songId));
  };

  const moveTrack = (index: number, delta: -1 | 1) => {
    setSelectedSongIds((prev) => {
      const target = index + delta;
      if (target < 0 || target >= prev.length) return prev;
      const next = [...prev];
      const [item] = next.splice(index, 1);
      next.splice(target, 0, item);
      return next;
    });
  };

  const handleSave = async () => {
    if (!activeAddress) return;
    if (!title.trim()) {
      toast.error('Enter an album title');
      return;
    }

    setSaving(true);
    try {
      const existingConfig = album?.release_config ?? undefined;
      const releaseConfig: AlbumReleaseConfig = {
        ...(existingConfig ?? {}),
        ready: Boolean(title.trim() && coverUrl && selectedSongIds.length > 0),
      };
      const existingGallery = Array.isArray(album?.gallery) ? album.gallery : [];
      const existingPublic = Boolean(album?.public);
      const genreString = genres.join(', ');

      const targetAlbum = album
        ? await updateAlbumApi(
            album.id,
            {
              title: title.trim(),
              genre: genreString,
              description: description.trim(),
              concept: concept.trim(),
              cover: coverUrl || '',
              gallery: existingGallery,
              release_config: releaseConfig,
              public: existingPublic,
            },
            activeAddress,
          )
        : await createAlbumApi(
            {
              title: title.trim(),
              creator: activeAddress,
              genre: genreString,
              description: description.trim(),
              concept: concept.trim(),
              cover: coverUrl || '',
              gallery: [],
              release_config: releaseConfig,
              public: false,
            },
            activeAddress,
          );

      const initialIds = album ? resolveAlbumSongs(album, songs).map((s) => s.id) : [];
      const initialSet = new Set(initialIds);
      const selectedSet = new Set(selectedSongIds);

      for (let idx = 0; idx < selectedSongIds.length; idx++) {
        const songId = selectedSongIds[idx];
        const songObj = songs.find((s) => s.id === songId);
        if (!initialSet.has(songId)) {
          await addSongToAlbumApi(targetAlbum.id, songId, activeAddress, idx);
        }
        if (songObj) {
          const existingAlbumIds = getSongAlbumIds(songObj);
          const nextAlbumIds = existingAlbumIds.includes(targetAlbum.id)
            ? existingAlbumIds
            : [...existingAlbumIds, targetAlbum.id];
          store.updateSong(songId, {
            album_ids: nextAlbumIds,
            album_title: songObj.album_title || targetAlbum.title,
          });
        }
      }

      for (const oldSongId of initialSet) {
        if (!selectedSet.has(oldSongId)) {
          await removeSongFromAlbumApi(targetAlbum.id, oldSongId, activeAddress);
          const songObj = songs.find((s) => s.id === oldSongId);
          if (songObj) {
            const nextAlbumIds = getSongAlbumIds(songObj).filter((id) => id !== targetAlbum.id);
            store.updateSong(oldSongId, {
              album_ids: nextAlbumIds,
              ...(nextAlbumIds.length === 0 ? { album_title: null } : {}),
            });
          }
        }
      }

      if (selectedSongIds.length > 0) {
        await reorderAlbumSongsApi(targetAlbum.id, selectedSongIds, activeAddress);
      }

      onSaved();
      toast.success(album ? 'Album updated' : 'Album created');
      onClose();
    } catch (err: any) {
      toast.error(err.message || 'Could not save album');
    } finally {
      setSaving(false);
    }
  };

  const creatorTracks = useMemo(
    () => songs.filter((s) => !s.is_remix && !s.source),
    [songs],
  );

  const songsById = useMemo(() => {
    const map = new Map<string, Song>();
    for (const s of songs) map.set(s.id, s);
    return map;
  }, [songs]);

  const selectedSongs = useMemo(
    () =>
      selectedSongIds
        .map((id) => songsById.get(id))
        .filter((s): s is Song => Boolean(s)),
    [selectedSongIds, songsById],
  );

  const selectedSet = useMemo(() => new Set(selectedSongIds), [selectedSongIds]);
  const availableTracks = useMemo(
    () => creatorTracks.filter((s) => !selectedSet.has(s.id)),
    [creatorTracks, selectedSet],
  );
  const availablePager = usePager(availableTracks, AVAILABLE_PER_PAGE, album?.id);

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={album ? 'EDIT ALBUM' : 'NEW ALBUM'}
      size="md"
    >
      <div className="studio-param-modal-content">
        <div className="studio-voice-mode-switch">
          <button
            type="button"
            className={`studio-voice-mode-btn ${albumTab === 'details' ? 'active' : ''}`}
            onClick={() => setAlbumTab('details')}
          >
            <Disc3 size={13} />
            <span>DETAILS</span>
          </button>
          <button
            type="button"
            className={`studio-voice-mode-btn ${albumTab === 'tracks' ? 'active' : ''}`}
            onClick={() => setAlbumTab('tracks')}
          >
            <Music size={13} />
            <span>TRACKS</span>
            <span className="studio-voice-count-badge">{selectedSongIds.length}</span>
          </button>
        </div>

        {albumTab === 'details' && (
          <div className="edit-song-content">
            <div className="cyber-input-wrap">
              <label className="cyber-input-label">ALBUM TITLE</label>
              <input
                type="text"
                className="cyber-input-field"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="ENTER ALBUM TITLE..."
                maxLength={80}
              />
            </div>

            <div className="cyber-input-wrap">
              <label className="cyber-input-label">GENRE</label>
              <Tags
                tags={genres}
                onRemove={(tagId) => setGenres((prev) => prev.filter((t) => t !== tagId))}
                onAdd={() => setGenresModalOpen(true)}
              />
            </div>

            <GenresModal
              isOpen={genresModalOpen}
              onClose={() => setGenresModalOpen(false)}
              selected={genres}
              onChange={setGenres}
              categories={genreCategories}
              maxTotal={3}
            />

            <div className="cyber-input-wrap">
              <label className="cyber-input-label">COVER ARTWORK</label>
              <Artwork
                variant="modal"
                image={coverUrl}
                busy={cover.busy}
                uploading={cover.busy}
                generating={cover.busy}
                alt="Album cover"
                hint="Upload custom artwork or generate sleeve cover from title & concept."
                onUploadFile={(file) => {
                  void cover.upload(file);
                }}
                onRemove={() => setCoverUrl(null)}
                onGenerate={() => {
                  void handleGenerateCover();
                }}
              />
            </div>

            <div className="cyber-input-wrap">
              <label className="cyber-input-label">CONCEPT &amp; LINER NOTES</label>
              <textarea
                className="cyber-input-field album-concept-textarea"
                rows={2}
                value={concept}
                onChange={(e) => {
                  setConcept(e.target.value);
                  if (!description) setDescription(e.target.value.slice(0, 140));
                }}
                placeholder="Describe sonic direction, narrative, credits, or liner notes..."
                maxLength={600}
              />
            </div>
          </div>
        )}

        {albumTab === 'tracks' && (
          <div className="album-tracks-tab-body">
            {creatorTracks.length === 0 ? (
              <div className="studio-voice-empty-state">
                <Music size={24} className="studio-voice-empty-icon" />
                <span className="studio-voice-empty-title">NO TRACKS AVAILABLE</span>
                <span className="studio-voice-empty-desc">
                  Generate songs in Studio first to include them in this album.
                </span>
              </div>
            ) : (
              <>
                {selectedSongs.length > 0 && (
                  <div className="album-track-section">
                    <div className="album-track-section-head">
                      <span className="cyber-input-label">
                        TRACKLIST ORDER ({selectedSongs.length})
                      </span>
                      <Button variant="ghost" size="xs" onClick={() => setSelectedSongIds([])}>
                        CLEAR
                      </Button>
                    </div>
                    <div className="album-ordered-list">
                      {selectedSongs.map((s, idx) => (
                        <div key={s.id} className="album-track-order-row">
                          <span className="album-track-order-num">
                            {String(idx + 1).padStart(2, '0')}
                          </span>
                          <span className="album-track-order-title">{s.title}</span>
                          {s.public && <Badge variant="primary">LIVE</Badge>}
                          <div className="album-track-order-controls">
                            <button
                              type="button"
                              className="album-track-move-btn"
                              disabled={idx === 0}
                              onClick={() => moveTrack(idx, -1)}
                              aria-label={`Move ${s.title} up`}
                            >
                              <ArrowUp size={12} />
                            </button>
                            <button
                              type="button"
                              className="album-track-move-btn"
                              disabled={idx === selectedSongs.length - 1}
                              onClick={() => moveTrack(idx, 1)}
                              aria-label={`Move ${s.title} down`}
                            >
                              <ArrowDown size={12} />
                            </button>
                            <button
                              type="button"
                              className="album-track-move-btn danger"
                              onClick={() => removeTrack(s.id)}
                              aria-label={`Remove ${s.title} from album`}
                            >
                              <X size={12} />
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {availableTracks.length > 0 && (
                  <div className="album-track-section">
                    <div className="album-track-section-head">
                      <span className="cyber-input-label">
                        ADD TRACKS ({availableTracks.length})
                      </span>
                      <Pager
                        page={availablePager.page}
                        totalPages={availablePager.totalPages}
                        onPageChange={availablePager.setPage}
                        label="available tracks"
                      />
                    </div>
                    <div className="studio-voice-list">
                      {availablePager.items.map((s) => (
                        <button
                          type="button"
                          key={s.id}
                          className="studio-voice-card"
                          onClick={() => addTrack(s.id)}
                        >
                          <div className="studio-voice-card-header">
                            <div className="studio-voice-card-title-wrap">
                              <Plus size={12} className="studio-voice-card-icon" />
                              <span className="studio-voice-card-name">{s.title}</span>
                            </div>
                            <div className="studio-voice-card-badges">
                              {s.public && <Badge variant="primary">LIVE</Badge>}
                            </div>
                          </div>
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        )}

        <div className="studio-param-actions-row">
          <Button variant="ghost" size="sm" onClick={onClose} disabled={saving}>
            CANCEL
          </Button>
          <Button variant="primary" size="sm" onClick={() => void handleSave()} disabled={saving}>
            {saving ? 'SAVING…' : album ? 'SAVE ALBUM' : 'CREATE ALBUM'}
          </Button>
        </div>
      </div>
    </Modal>
  );
};
