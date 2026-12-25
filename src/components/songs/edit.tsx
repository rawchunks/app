import React, { useEffect, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { toast } from 'sonner';
import { Modal } from '@/components/ui/modal';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger } from '@/components/ui/select';
import { GenresModal } from './genres';
import { Tags } from './tags';
import { Artwork } from './artwork';
import { api } from '@/lib/api/client';
import { normalizeSong } from '@/lib/api/songs';
import { store } from '@/lib/store';
import { resolveCanonicalGenres } from '@/lib/songs/meta';
import { addSongToAlbumApi, removeSongFromAlbumApi } from '@/hooks/use-albums';
import { useCover } from '@/hooks/use-cover';
import { useOptions } from '@/hooks/use-options';
import type { Album, Song } from '@/lib/schema';

export interface EditSongModalProps {
  isOpen: boolean;
  onClose: () => void;
  song: Song | null;
  activeAddress?: string | null;
  albums?: Album[];
  onAlbumsChanged?: () => void;
}

export const EditSongModal: React.FC<EditSongModalProps> = ({
  isOpen,
  onClose,
  song,
  activeAddress,
  albums = [],
  onAlbumsChanged,
}) => {
  const { data: optionsData } = useOptions();
  const genreCategories = optionsData?.generation?.genres ?? [];
  const [title, setTitle] = useState('');
  const [genres, setGenres] = useState<string[]>([]);
  const [genresModalOpen, setGenresModalOpen] = useState(false);
  const [albumId, setAlbumId] = useState('');
  const [image, setImage] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const genresDirtyRef = useRef(false);
  const songContextRef = useRef<{
    songId: string;
    prompt: string;
    lyrics: string;
    production: string[];
    mood: string[];
    vocal: string[];
    instruments: string[];
  }>({
    songId: '',
    prompt: '',
    lyrics: '',
    production: [],
    mood: [],
    vocal: [],
    instruments: [],
  });

  const cover = useCover({
    userAddress: activeAddress,
    onResolved: (url) => setImage(url),
  });

  const handleGenresChange: React.Dispatch<React.SetStateAction<string[]>> = (next) => {
    genresDirtyRef.current = true;
    setGenres(next);
  };

  useEffect(() => {
    cover.abort();
    genresDirtyRef.current = false;

    if (!isOpen || !song) {
      setGenresModalOpen(false);
      songContextRef.current = {
        songId: '',
        prompt: '',
        lyrics: '',
        production: [],
        mood: [],
        vocal: [],
        instruments: [],
      };
      return;
    }

    setTitle(song.title || '');
    const initialRaw = [...(song.genres || []), ...(song.tags || [])];
    setGenres(resolveCanonicalGenres(initialRaw, genreCategories).slice(0, 3));
    const initialAlbumIds = Array.isArray(song.album_ids)
      ? song.album_ids
      : albums.filter((a) => a.song_ids?.includes(song.id)).map((a) => a.id);
    setAlbumId(initialAlbumIds[0] || '');
    setImage(song.image ? song.image : null);
    songContextRef.current = {
      songId: song.id,
      prompt: '',
      lyrics: '',
      production: Array.isArray(song.production) ? song.production : [],
      mood: Array.isArray(song.mood) ? song.mood : [],
      vocal: Array.isArray(song.vocal) ? song.vocal : [],
      instruments: Array.isArray(song.instruments) ? song.instruments : [],
    };

    let cancelled = false;
    api
      .fetch(`/api/songs/${encodeURIComponent(song.id)}`, {
        userAddress: activeAddress ?? undefined,
      })
      .then((res) => (res.ok ? res.json() : null))
      .then((project) => {
        if (cancelled || !project?.song) return;
        const remoteSong: Song = normalizeSong(project.song);
        if (!genresDirtyRef.current) {
          const remoteRaw = [...(remoteSong.genres || []), ...(remoteSong.tags || [])];
          setGenres(resolveCanonicalGenres(remoteRaw, genreCategories).slice(0, 3));
        }
        const takes: Array<{ task?: string; is_active?: boolean; prompt?: string | null; lyrics?: string | null; provenance?: any }> =
          Array.isArray(project.takes) ? project.takes : [];
        const promptTake =
          takes.find((t) => t.task === 'text2music' && t.prompt?.trim()) ??
          takes.find((t) => t.is_active && t.prompt?.trim()) ??
          takes.find((t) => t.prompt?.trim());
        const lyricsTake =
          takes.find((t) => t.is_active && t.lyrics?.trim()) ??
          takes.find((t) => t.task === 'text2music' && t.lyrics?.trim()) ??
          takes.find((t) => t.lyrics?.trim());
        const submitted = promptTake?.provenance?.parameters?.submitted;
        songContextRef.current = {
          songId: song.id,
          prompt:
            promptTake?.prompt?.trim() ||
            (typeof submitted?.prompt === 'string' ? submitted.prompt.trim() : ''),
          lyrics:
            lyricsTake?.lyrics?.trim() ||
            (typeof submitted?.lyrics === 'string' ? submitted.lyrics.trim() : ''),
          production: Array.isArray(remoteSong.production) ? remoteSong.production : [],
          mood: Array.isArray(remoteSong.mood) ? remoteSong.mood : [],
          vocal: Array.isArray(remoteSong.vocal) ? remoteSong.vocal : [],
          instruments: Array.isArray(remoteSong.instruments) ? remoteSong.instruments : [],
        };
      })
      .catch(() => { });

    return () => {
      cancelled = true;
      cover.abort();
    };
  }, [isOpen, song?.id]);

  useEffect(() => {
    if (isOpen && genreCategories.length > 0) {
      setGenres((prev) => resolveCanonicalGenres(prev, genreCategories).slice(0, 3));
    }
  }, [isOpen, genreCategories]);

  const handleGenerateCover = () => {
    if (!song) return;
    const ctx = songContextRef.current.songId === song.id ? songContextRef.current : null;
    return cover.generate({
      songId: song.id,
      title: title.trim() || undefined,
      prompt: ctx?.prompt || undefined,
      lyrics: ctx?.lyrics || undefined,
      genres,
      production: ctx?.production,
      mood: ctx?.mood,
      vocal: ctx?.vocal,
      instruments: ctx?.instruments,
    });
  };

  const handleSave = async () => {
    if (!song) return;
    if (!title.trim()) {
      toast.error('Song title cannot be empty');
      return;
    }

    setSaving(true);
    try {
      const patchPayload: Record<string, any> = {
        title: title.trim(),
        genres,
        tags: genres,
        image: image || null,
      };

      const res = await api.fetch(`/api/songs/${encodeURIComponent(song.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        userAddress: activeAddress ?? undefined,
        body: JSON.stringify(patchPayload),
      });

      const updatedRaw = await res.json();
      if (!res.ok) {
        throw new Error(updatedRaw.error || 'Failed to update song details');
      }
      const updated = updatedRaw?.id ? normalizeSong(updatedRaw) : null;

      const prevAlbumIds = Array.isArray(song.album_ids)
        ? song.album_ids
        : albums.filter((a) => a.song_ids?.includes(song.id)).map((a) => a.id);
      const prevPrimaryAlbumId = prevAlbumIds[0] || '';
      let nextAlbumIds = [...prevAlbumIds];
      if (albumId !== prevPrimaryAlbumId) {
        if (!albumId) {
          for (const oldId of prevAlbumIds) {
            await removeSongFromAlbumApi(oldId, song.id, activeAddress ?? undefined);
          }
          nextAlbumIds = [];
        } else {
          if (prevPrimaryAlbumId && prevPrimaryAlbumId !== albumId) {
            await removeSongFromAlbumApi(prevPrimaryAlbumId, song.id, activeAddress ?? undefined);
            nextAlbumIds = nextAlbumIds.filter((id) => id !== prevPrimaryAlbumId);
          }
          if (!nextAlbumIds.includes(albumId)) {
            await addSongToAlbumApi(albumId, song.id, activeAddress ?? undefined);
            nextAlbumIds = [albumId, ...nextAlbumIds];
          }
        }
        onAlbumsChanged?.();
      }
      const nextAlbum = albums.find((a) => a.id === (nextAlbumIds[0] || ''));

      store.updateSong(song.id, {
        ...(updated ?? {}),
        title: title.trim(),
        genres,
        tags: genres,
        image: patchPayload.image ?? '',
        album_ids: nextAlbumIds,
        album_title: nextAlbum ? nextAlbum.title : null,
      });

      toast.success('Song details updated');
      onClose();
    } catch (err: any) {
      toast.error(err.message || 'Failed to update song');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      guideOwner="song-details"
      guideAnchor="song-details.form"
      guideDraft
      guideEntity={song?.id}
      isOpen={isOpen}
      onClose={onClose}
      title="EDIT SONG DETAILS"
      size="md"
    >
      <div className="edit-song-content">
        <div className="cyber-input-wrap">
          <label className="cyber-input-label">TRACK TITLE</label>
          <input
            type="text"
            className="cyber-input-field"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="ENTER TITLE..."
            maxLength={60}
          />
        </div>

        <div className="edit-song-2col-row">
          <div className="cyber-input-wrap">
            <label className="cyber-input-label">GENRE</label>
            <Tags
              tags={genres}
              onRemove={(tagId) => handleGenresChange((prev) => prev.filter((t) => t !== tagId))}
              onAdd={() => setGenresModalOpen(true)}
            />
          </div>

          <div className="cyber-input-wrap">
            <label className="cyber-input-label">ALBUM</label>
            <Select value={albumId} onValueChange={setAlbumId}>
              <SelectTrigger className="cyber-input-field select-field-trigger" aria-label="Album">
                <span className="select-field-label">
                  {(albums.find((a) => a.id === albumId)?.title ?? 'SINGLE (NO ALBUM)').toUpperCase()}
                </span>
                <ChevronDown size={13} aria-hidden="true" />
              </SelectTrigger>
              <SelectContent sheetTitle="ASSIGN ALBUM">
                <SelectItem value="">SINGLE (NO ALBUM)</SelectItem>
                {albums.map((a) => (
                  <SelectItem key={a.id} value={a.id}>
                    {a.title.toUpperCase()}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>

        <GenresModal
          isOpen={genresModalOpen}
          onClose={() => setGenresModalOpen(false)}
          selected={genres}
          onChange={handleGenresChange}
          categories={genreCategories}
          maxTotal={3}
        />

        <div className="cyber-input-wrap">
          <label className="cyber-input-label">COVER ARTWORK</label>
          <Artwork
            variant="modal"
            image={image}
            busy={cover.busy}
            uploading={cover.busy}
            generating={cover.busy}
            alt="Song cover preview"
            onUploadFile={(file) => {
              void cover.upload(file);
            }}
            onRemove={() => setImage(null)}
            onGenerate={() => {
              void handleGenerateCover();
            }}
          />
        </div>

        <div className="modal-footer-row publish-actions">
          <Button variant="ghost" size="sm" onClick={onClose} disabled={saving}>
            CANCEL
          </Button>
          <Button variant="primary" size="sm" onClick={() => void handleSave()} disabled={saving}>
            {saving ? 'SAVING…' : 'SAVE DETAILS'}
          </Button>
        </div>
      </div>
    </Modal>
  );
};
