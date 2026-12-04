import React, { useState, useRef, useEffect } from 'react';
import { Modal } from './modal';
import { Button } from './button';
import { api } from '@/lib/api';
import { store } from '@/lib/store';
import { Song, Album } from '@/lib/schema';
import { addSongToAlbumApi, removeSongFromAlbumApi } from '@/hooks/use-albums';
import { useOptions, type TagCategory } from '@/hooks/use-options';
import { openGate } from '@/lib/gate';
import { toast } from 'sonner';
import { Upload, Sparkles, ChevronDown } from 'lucide-react';
import { Tooltip } from './daw/tooltip';
import { Select, SelectContent, SelectItem, SelectTrigger } from './ui/select';

export function resolveCanonicalGenres(raw: string[], categories: TagCategory[]): string[] {
  const canonicalByLower = new Map<string, string>();
  for (const cat of categories) {
    for (const tag of cat.tags) {
      canonicalByLower.set(tag.id.toLowerCase(), tag.id);
      canonicalByLower.set(tag.label.toLowerCase(), tag.id);
    }
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    for (const part of String(item || '').split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const canonical = canonicalByLower.get(trimmed.toLowerCase()) ?? trimmed;
      const key = canonical.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        out.push(canonical);
      }
    }
  }
  return out;
}

export function formatTagSummary(tags: string[]): string {
  if (tags.length === 0) return 'NONE';
  const upper = tags.map((t) => t.toUpperCase());
  if (upper.length <= 2) return upper.join(' · ');
  return `${upper.slice(0, 2).join(' · ')} +${upper.length - 2}`;
}

export interface GenresModalProps {
  isOpen: boolean;
  onClose: () => void;
  selected: string[];
  onChange: React.Dispatch<React.SetStateAction<string[]>>;
  categories?: TagCategory[];
  title?: string;
  maxTotal?: number;
  isSegmented?: boolean;
  guideOwner?: string;
  guideAnchor?: string;
}

export const GenresModal: React.FC<GenresModalProps> = ({
  isOpen,
  onClose,
  selected,
  onChange,
  categories: categoriesProp,
  title,
  maxTotal = 3,
  isSegmented = false,
  guideOwner = 'studio',
  guideAnchor = 'studio.tags-editor',
}) => {
  const { data: optionsData } = useOptions();
  const categories = categoriesProp ?? optionsData?.generation?.genres ?? [];
  const [expandedTagCategory, setExpandedTagCategory] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) {
      setExpandedTagCategory(null);
    }
  }, [isOpen]);

  const expandedCategory = categories.find((c) => c.id === expandedTagCategory) ?? null;

  const findTagMeta = (tagId: string) => {
    const lower = tagId.toLowerCase();
    for (const cat of categories) {
      const found = cat.tags.find((t) => t.id.toLowerCase() === lower || t.label.toLowerCase() === lower);
      if (found) return found;
    }
    return { id: tagId, label: tagId, desc: '' };
  };

  const toggleMultiTag = (tagId: string) => {
    onChange((current) => {
      const lower = tagId.toLowerCase();
      const exists = current.some((t) => t.toLowerCase() === lower);
      if (exists) {
        return current.filter((t) => t.toLowerCase() !== lower);
      }
      if (current.length < maxTotal) {
        return [...current, tagId];
      }
      return [...current.slice(1), tagId];
    });
  };

  const toggleSegmentedTag = (tagId: string, category: TagCategory) => {
    onChange((current) => {
      const lower = tagId.toLowerCase();
      if (current.some((t) => t.toLowerCase() === lower)) {
        return current.filter((t) => t.toLowerCase() !== lower);
      }
      const categoryTagIds = new Set(category.tags.map((t) => t.id.toLowerCase()));
      const withoutThisCategory = current.filter((t) => !categoryTagIds.has(t.toLowerCase()));
      return [...withoutThisCategory, tagId];
    });
  };

  return (
    <Modal
      guideOwner={guideOwner}
      guideAnchor={guideAnchor}
      isOpen={isOpen}
      onClose={() => {
        onClose();
        setExpandedTagCategory(null);
      }}
      title={title ?? `GENRES (${selected.length}/${maxTotal})`}
      size="md"
    >
      <div className="studio-param-modal-content studio-tags-expanding-modal">
        <div
          className={`studio-tags-core-tabs ${categories.length === 4
            ? 'cols-4'
            : categories.length === 6
              ? 'cols-3'
              : 'cols-wrap'
            }`}
        >
          {categories.map((cat) => {
            const isExpanded = expandedTagCategory === cat.id;
            const selectedInCat = cat.tags.filter((t) =>
              selected.some((s) => s.toLowerCase() === t.id.toLowerCase())
            );
            const hasSelection = selectedInCat.length > 0;
            return (
              <Tooltip key={cat.id} title={cat.desc}>
                <button
                  type="button"
                  aria-expanded={isExpanded}
                  className={`studio-tags-core-pill ${isExpanded ? 'expanded' : ''} ${hasSelection ? 'has-selection' : ''}`}
                  onClick={() => setExpandedTagCategory(isExpanded ? null : cat.id)}
                >
                  <span className="studio-tags-core-title">{cat.label.toUpperCase()}</span>
                  {hasSelection && (
                    <span className="studio-tags-core-badge">{selectedInCat.length}</span>
                  )}
                  <span className="studio-tags-core-chevron">{isExpanded ? '▲' : '▼'}</span>
                </button>
              </Tooltip>
            );
          })}
        </div>

        {expandedCategory && (
          <div className="studio-tags-sub-grid">
            {expandedCategory.tags.map((tag) => {
              const isSelected = selected.some((s) => s.toLowerCase() === tag.id.toLowerCase());
              return (
                <Tooltip key={tag.id} title={tag.desc}>
                  <button
                    type="button"
                    className={`studio-tags-sub-chip ${isSelected ? 'active' : ''}`}
                    onClick={() => {
                      if (isSegmented) {
                        toggleSegmentedTag(tag.id, expandedCategory);
                      } else {
                        toggleMultiTag(tag.id);
                      }
                    }}
                  >
                    <span className="studio-tags-sub-chip-label">{tag.label.toUpperCase()}</span>
                    {isSelected && <span className="studio-tags-sub-chip-check">✓</span>}
                  </button>
                </Tooltip>
              );
            })}
          </div>
        )}

        {selected.length > 0 && (
          <div className="studio-tags-selected-badges">
            {selected.map((tagId) => {
              const meta = findTagMeta(tagId);
              return (
                <Tooltip key={tagId} title={meta.desc || 'Click to remove'}>
                  <button
                    type="button"
                    className="studio-tags-active-pill"
                    onClick={() =>
                      onChange((prev) => prev.filter((t) => t.toLowerCase() !== tagId.toLowerCase()))
                    }
                  >
                    <span>{meta.label.toUpperCase()}</span>
                    <span className="studio-tags-active-pill-x">✕</span>
                  </button>
                </Tooltip>
              );
            })}
          </div>
        )}

        <div className="studio-param-actions-row">
          <Button
            variant="ghost"
            size="sm"
            disabled={selected.length === 0}
            onClick={() => onChange([])}
          >
            CLEAR
          </Button>
          <Button
            variant="primary"
            size="sm"
            onClick={() => {
              onClose();
              setExpandedTagCategory(null);
            }}
          >
            DONE
          </Button>
        </div>
      </div>
    </Modal>
  );
};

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
  const [streamPrice, setStreamPrice] = useState('0.05');
  const [licenses, setLicenses] = useState('50');
  const [licensePrice, setLicensePrice] = useState('20');
  const [uploading, setUploading] = useState(false);
  const [generatingCover, setGeneratingCover] = useState(false);
  const [saving, setSaving] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const genresDirtyRef = useRef(false);
  const coverAbortRef = useRef<AbortController | null>(null);
  const coverReqIdRef = useRef(0);
  const songContextRef = useRef<{
    songId: string;
    prompt: string;
    lyrics: string;
    production: string[];
    mood: string[];
    vocal: string[];
  }>({
    songId: '',
    prompt: '',
    lyrics: '',
    production: [],
    mood: [],
    vocal: [],
  });

  const handleGenresChange: React.Dispatch<React.SetStateAction<string[]>> = (next) => {
    genresDirtyRef.current = true;
    setGenres(next);
  };

  useEffect(() => {
    coverAbortRef.current?.abort();
    coverAbortRef.current = null;
    coverReqIdRef.current += 1;
    setGeneratingCover(false);
    genresDirtyRef.current = false;

    if (!isOpen || !song) {
      setGenresModalOpen(false);
      songContextRef.current = { songId: '', prompt: '', lyrics: '', production: [], mood: [], vocal: [] };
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
    setStreamPrice(String(song.stream_price ?? 0.05));
    setLicenses(String(song.licenses ?? 50));
    setLicensePrice(String(song.license_price ?? 20));
    songContextRef.current = {
      songId: song.id,
      prompt: '',
      lyrics: '',
      production: Array.isArray(song.production) ? song.production : [],
      mood: Array.isArray(song.mood) ? song.mood : [],
      vocal: Array.isArray(song.vocal) ? song.vocal : [],
    };

    let cancelled = false;
    api
      .fetch(`/api/songs/${encodeURIComponent(song.id)}`, {
        userAddress: activeAddress ?? undefined,
      })
      .then((res) => (res.ok ? res.json() : null))
      .then((project) => {
        if (cancelled || !project?.song) return;
        const remoteSong: Song = project.song;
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
        };
      })
      .catch(() => { });

    return () => {
      cancelled = true;
      coverAbortRef.current?.abort();
      coverAbortRef.current = null;
    };
  }, [isOpen, song?.id]);

  useEffect(() => {
    if (isOpen && genreCategories.length > 0) {
      setGenres((prev) => resolveCanonicalGenres(prev, genreCategories).slice(0, 3));
    }
  }, [isOpen, genreCategories]);

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploading(true);
    try {
      const data = new FormData();
      data.append('file', file);
      const res = await api.fetch('/api/generation/cover', {
        method: 'POST',
        body: data,
      });
      const result = await res.json();
      if (!res.ok || !result.imageUrl) {
        throw new Error(result.error || 'Failed to upload cover art');
      }
      setImage(result.imageUrl);
      toast.success('Cover image uploaded');
    } catch (err: any) {
      toast.error(err.message || 'Cover upload failed');
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleGenerateCover = async (retry = false) => {
    if (!song) return;
    if (!await openGate({ steps: ['login', 'funding'] })) return;
    coverAbortRef.current?.abort();
    const controller = new AbortController();
    coverAbortRef.current = controller;
    const reqId = ++coverReqIdRef.current;
    const targetSongId = song.id;
    const ctx = songContextRef.current.songId === targetSongId ? songContextRef.current : null;

    setGeneratingCover(true);
    try {
      const res = await api.fetch('/api/generation/cover', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        userAddress: activeAddress ?? undefined,
        signal: controller.signal,
        body: JSON.stringify({
          songId: targetSongId,
          title: title.trim() || undefined,
          prompt: ctx?.prompt || undefined,
          lyrics: ctx?.lyrics || undefined,
          genres,
          production: ctx?.production,
          mood: ctx?.mood,
          vocal: ctx?.vocal,
        }),
      });
      if (reqId !== coverReqIdRef.current || controller.signal.aborted) return;
      if (res.status === 402) {
        void openGate({ steps: ['login', 'funding'], reason: 'Session budget exhausted' })
          .then(ready => { if (ready && !retry && reqId === coverReqIdRef.current) void handleGenerateCover(true); });
        return;
      }
      const result = await res.json();
      if (reqId !== coverReqIdRef.current || controller.signal.aborted) return;
      if (!res.ok || !result.imageUrl) {
        throw new Error(result.error || 'Failed to generate cover');
      }
      setImage(result.imageUrl);
      toast.success('AI cover generated');
    } catch (err: any) {
      if (err?.name === 'AbortError' || reqId !== coverReqIdRef.current) return;
      toast.error(err.message || 'Cover generation failed');
    } finally {
      if (reqId === coverReqIdRef.current) {
        setGeneratingCover(false);
        if (coverAbortRef.current === controller) coverAbortRef.current = null;
      }
    }
  };

  const handleSave = async () => {
    if (!song) return;
    if (!title.trim()) {
      toast.error('Song title cannot be empty');
      return;
    }
    const sPrice = parseFloat(streamPrice);
    if (isNaN(sPrice) || sPrice < 0) {
      toast.error('Invalid stream price');
      return;
    }
    const isRemix = Boolean(song.source || song.is_remix);
    const lCount = parseInt(licenses, 10);
    const lPrice = parseFloat(licensePrice);
    if (!song.public && !isRemix) {
      if (isNaN(lCount) || lCount < 0) {
        toast.error('Invalid license count');
        return;
      }
      if (isNaN(lPrice) || lPrice < 0) {
        toast.error('Invalid license price');
        return;
      }
    }

    setSaving(true);
    try {
      const patchPayload: Record<string, any> = {
        title: title.trim(),
        genres,
        tags: genres,
        image: image || null,
        stream_price: sPrice,
      };
      if (!song.public && !isRemix) {
        patchPayload.licenses = lCount;
        patchPayload.license_price = lPrice;
      }

      const res = await api.fetch(`/api/songs/${encodeURIComponent(song.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        userAddress: activeAddress ?? undefined,
        body: JSON.stringify(patchPayload),
      });

      const updated = await res.json();
      if (!res.ok) {
        throw new Error(updated.error || 'Failed to update song details');
      }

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
        title: title.trim(),
        genres,
        tags: genres,
        image: patchPayload.image,
        stream_price: sPrice,
        album_ids: nextAlbumIds,
        album_title: nextAlbum ? nextAlbum.title : null,
        ...(!song.public && !isRemix ? { licenses: lCount, license_price: lPrice } : {}),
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
    <Modal guideOwner="song-details" guideAnchor="song-details.form" guideDraft guideEntity={song?.id} isOpen={isOpen} onClose={onClose} title="EDIT SONG DETAILS" size="md">
      <div className="edit-song-content">
        {/* Title Field */}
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

        {/* Genres Badges + Album Dropdown */}
        <div className="edit-song-2col-row">
          <div className="cyber-input-wrap">
            <label className="cyber-input-label">GENRE</label>
            <div className="studio-tags-selected-badges">
              {genres.map((tagId) => (
                <Tooltip key={tagId} title="Click to remove">
                  <button
                    type="button"
                    className="studio-tags-active-pill"
                    onClick={() => handleGenresChange((prev) => prev.filter((t) => t !== tagId))}
                  >
                    <span>{tagId.toUpperCase()}</span>
                    <span className="studio-tags-active-pill-x">✕</span>
                  </button>
                </Tooltip>
              ))}
              <button
                type="button"
                className="studio-tags-add-pill"
                onClick={() => setGenresModalOpen(true)}
                aria-label="Open genres modal"
              >
                <span>+ ADD</span>
              </button>
            </div>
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

        {/* Cover Art Box with Pick Image & Generate Button */}
        <div className="cyber-input-wrap">
          <label className="cyber-input-label">COVER ARTWORK</label>
          <div className="edit-song-cover-row">
            <div className={`studio-avatar-box ${image ? 'has-image' : ''}`}>
              <input
                type="file"
                ref={fileInputRef}
                accept="image/*"
                className="hidden-file-input"
                onChange={handleFileUpload}
              />
              {image ? (
                <>
                  <img
                    src={image}
                    alt="Song cover preview"
                    className="studio-avatar-preview"
                    onClick={() => fileInputRef.current?.click()}
                  />
                  <Tooltip title="Remove cover" className="studio-avatar-remove-wrap">
                    <button
                      type="button"
                      className="studio-avatar-remove"
                      aria-label="Remove cover"
                      onClick={(e) => {
                        e.stopPropagation();
                        setImage(null);
                      }}
                    >
                      ✕
                    </button>
                  </Tooltip>
                </>
              ) : (
                <div
                  className="studio-avatar-upload-trigger"
                  onClick={() => fileInputRef.current?.click()}
                >
                  <span className="studio-avatar-upload-icon">
                    <Upload size={22} strokeWidth={2} />
                  </span>
                  <span className="studio-avatar-label">
                    {uploading ? 'UPLOADING...' : 'PICK IMAGE'}
                  </span>
                </div>
              )}
            </div>

            <div className="edit-song-cover-actions">
              <Button
                variant="secondary"
                size="sm"
                onClick={() => handleGenerateCover()}
                disabled={generatingCover || uploading}
              >
                <Sparkles size={12} />
                {generatingCover ? 'GENERATING…' : 'GENERATE AI COVER'}
              </Button>
              <div className="edit-song-cover-hint">
                Upload an image or generate a new artwork.
              </div>
            </div>
          </div>
        </div>

        {/* Pricing & Licensing Fields */}
        <div className="cyber-input-wrap">
          <label className="cyber-input-label">STREAM PRICE ($/MIN)</label>
          <input
            type="number"
            step="0.01"
            min="0"
            className="cyber-input-field"
            value={streamPrice}
            onChange={(e) => setStreamPrice(e.target.value)}
          />
        </div>

        <div className="edit-song-2col-row">
          <div className="cyber-input-wrap">
            <label className="cyber-input-label">TOTAL LICENSES</label>
            <input
              type="number"
              step="1"
              min="1"
              className="cyber-input-field"
              value={licenses}
              onChange={(e) => setLicenses(e.target.value)}
              disabled={Boolean(song?.public)}
            />
            {song?.public && (
              <div className="edit-song-field-hint">Locked on-chain</div>
            )}
          </div>

          <div className="cyber-input-wrap">
            <label className="cyber-input-label">LICENSE PRICE ($)</label>
            <input
              type="number"
              step="0.01"
              min="0"
              className="cyber-input-field"
              value={licensePrice}
              onChange={(e) => setLicensePrice(e.target.value)}
              disabled={Boolean(song?.public)}
            />
            {song?.public && (
              <div className="edit-song-field-hint">Locked on-chain</div>
            )}
          </div>
        </div>

        {/* Action Buttons */}
        <div className="modal-footer-row publish-actions">
          <Button variant="ghost" size="sm" onClick={onClose} disabled={saving}>
            CANCEL
          </Button>
          <Button variant="primary" size="sm" onClick={handleSave} disabled={saving}>
            {saving ? 'SAVING…' : 'SAVE DETAILS'}
          </Button>
        </div>
      </div>
    </Modal>
  );
};
