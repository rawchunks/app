import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  BarChart3,
  ChevronDown,
  Clock,
  Disc3,
  Folder,
  GitBranch,
  KeyRound,
  Lock,
  Music,
  Search,
  Sparkles,
  X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dropdown, type DropdownOption } from '@/components/ui/dropdown';
import { Modal } from '@/components/ui/modal';
import { Pager } from '@/components/ui/pager';
import { Pages, type PagesRange } from '@/components/ui/pages';
import { Tooltip } from '@/components/ui/tooltip';
import { BatchBar } from '@/components/songs/batch';
import { Draft } from '@/components/songs/draft';
import { Inspector } from '@/components/songs/inspector';
import {
  getSongAlbumIds,
  resolveAlbumSongs,
  resolveSongAlbumSummary,
} from '@/hooks/use-albums';
import { useCapacity, usePager } from '@/hooks/use-pager';
import { useSelect } from '@/hooks/use-select';
import { api } from '@/lib/api/client';
import { keys } from '@/lib/api/keys';
import { normalizeSong } from '@/lib/api/songs';
import type { Route } from '@/lib/routes';
import type { Album, Song } from '@/lib/schema';
import { groupSongs } from '@/lib/songs/meta';
import {
  readWorkspaceView,
  resolveAccountStorageKey,
  writeWorkspaceView,
} from '@/lib/storage/account';
import { writeSongs } from '@/lib/storage/catalog';
import { store, useStore } from '@/lib/store';

export type Sort = 'recent' | 'added' | 'edits';

interface Entry {
  key: string;
  song: Song;
  versions: Song[];
  isRemixLicensed: boolean;
  isPublished: boolean;
  trackIndex: number | null;
}

const SORT_OPTIONS: DropdownOption<Sort>[] = [
  { value: 'recent', label: 'RECENT', icon: Clock, tooltip: 'Most recently modified' },
  { value: 'added', label: 'ADDED', icon: Sparkles, tooltip: 'First created date' },
  { value: 'edits', label: 'EDITS', icon: GitBranch, tooltip: 'Most versions first' },
];

export interface Props {
  activeAddress: string | null;
  isReconnecting: boolean;
  songs: Song[];
  pageLimit: number;
  fetchedSongsCount: number;
  workspaceFamilies: Song[][];
  publishedSongsCount: number;
  remixSongs: Song[];
  unforkedLicensedSongs: Song[];
  totalLicensesCount: number;
  albums: Album[];
  albumsMap: Map<string, Album>;
  nickname: string | null;
  loading: boolean;
  error: string | null;
  licensesLoading: boolean;
  licensesError: Error | null;
  columnFolder: string;
  onSelectFolder: (folder: string) => void;
  mobileInspectorOpen: boolean;
  onMobileInspectorOpenChange: (open: boolean) => void;
  isMobile: boolean;
  publicPending: boolean;
  libraryCount: number;
  onOpenLibrary: () => void;
  onNavigate?: (route: Route) => void;
  onAddToAlbum: (song: Song) => void;
  onBatchAddToAlbum: (songs: Song[]) => void;
  onEditDetails: (song: Song) => void;
  onEditSong: (song: Song) => void;
  onDirectVideo: (song: Song) => void;
  onShare: (song: Song, albumCover: string | null) => void;
  onDownload: (song: Song) => void;
  onDelete: (id: string) => void;
  onBatchDelete: (ids: string[]) => void;
  batchBusy?: boolean;
  onPublishClick: (song: Song) => void;
  onCheckOriginality: (song: Song) => void;
  onActiveCountChange?: (count: number) => void;
}

export const Browser: React.FC<Props> = ({
  activeAddress,
  isReconnecting,
  songs,
  pageLimit,
  fetchedSongsCount,
  workspaceFamilies,
  publishedSongsCount,
  remixSongs,
  unforkedLicensedSongs,
  totalLicensesCount,
  albums,
  albumsMap,
  nickname,
  loading,
  error,
  licensesLoading,
  licensesError,
  columnFolder,
  onSelectFolder,
  mobileInspectorOpen,
  onMobileInspectorOpenChange,
  isMobile,
  publicPending,
  libraryCount,
  onOpenLibrary,
  onNavigate,
  onAddToAlbum,
  onBatchAddToAlbum,
  onEditDetails,
  onEditSong,
  onDirectVideo,
  onShare,
  onDownload,
  onDelete,
  onBatchDelete,
  batchBusy = false,
  onPublishClick,
  onCheckOriginality,
  onActiveCountChange,
}) => {
  const queryClient = useQueryClient();
  const activeSongId = useStore((s) => s.activeSong?.id ?? null);
  const isPlaying = useStore((s) => s.isPlaying);

  const accountKey = resolveAccountStorageKey(activeAddress);
  const hydratedAccountRef = useRef(accountKey);

  const [selected, setSelected] = useState<Record<string, string>>(
    () => readWorkspaceView(activeAddress)?.versions ?? {},
  );
  const [inspectedKey, setInspectedKey] = useState<string | null>(
    () => readWorkspaceView(activeAddress)?.inspectedKey ?? null,
  );
  const [songSort, setSongSort] = useState<Sort>(
    () => readWorkspaceView(activeAddress)?.sort ?? 'recent',
  );
  const [songSearch, setSongSearch] = useState(
    () => readWorkspaceView(activeAddress)?.search ?? '',
  );
  const [mobileSearchOpen, setMobileSearchOpen] = useState(false);
  const [exhausted, setExhausted] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [visibleRange, setVisibleRange] = useState<PagesRange>({
    page: 0,
    totalPages: 1,
    perPage: 1,
    startIndex: 0,
    endIndex: 0,
  });

  useEffect(() => {
    if (hydratedAccountRef.current === accountKey) return;
    hydratedAccountRef.current = accountKey;
    const saved = readWorkspaceView(activeAddress);
    setSelected(saved?.versions ?? {});
    setInspectedKey(saved?.inspectedKey ?? null);
    setSongSort(saved?.sort ?? 'recent');
    setSongSearch(saved?.search ?? '');
  }, [accountKey, activeAddress]);

  useEffect(() => {
    if (!accountKey || hydratedAccountRef.current !== accountKey) return;
    writeWorkspaceView(activeAddress, {
      inspectedKey,
      versions: selected,
      sort: songSort,
      search: songSearch,
    });
  }, [accountKey, activeAddress, inspectedKey, selected, songSort, songSearch]);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const foldersAlbumsRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setExhausted(false);
  }, [activeAddress]);

  const hasMoreSongs = Boolean(activeAddress) && !exhausted && fetchedSongsCount >= pageLimit;

  const handleLoadMoreSongs = async () => {
    if (!activeAddress || loadingMore || !hasMoreSongs) return;
    setLoadingMore(true);
    try {
      const res = await api.fetch(
        `/api/songs?creator=${encodeURIComponent(activeAddress)}&limit=${pageLimit}&offset=${songs.length}`,
        { userAddress: activeAddress },
      );
      const dbSongs = await res.json();
      if (!res.ok || !Array.isArray(dbSongs)) throw new Error('Could not load more songs');
      const mapped: Song[] = dbSongs.map(normalizeSong);
      const existingIds = new Set(songs.map((s) => s.id));
      const merged = [...songs, ...mapped.filter((s) => !existingIds.has(s.id))];
      writeSongs(merged, activeAddress);
      queryClient.setQueryData<Song[]>(keys.songs.creator(activeAddress, pageLimit), merged);
      if (mapped.length < pageLimit) setExhausted(true);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not load more songs');
    } finally {
      setLoadingMore(false);
    }
  };

  const hasOriginalSongs = useMemo(
    () => songs.some((s) => !s.is_remix && !s.source),
    [songs],
  );

  const unassignedCount = useMemo(
    () =>
      workspaceFamilies.filter((v) => {
        const f = v[0].family ?? v[0].id;
        const h = v.find((s) => s.id === selected[f]) ?? v[0];
        return getSongAlbumIds(h, albums).length === 0;
      }).length,
    [workspaceFamilies, selected, albums],
  );

  const multiVersionCount = useMemo(
    () => workspaceFamilies.filter((v) => v.length > 1).length,
    [workspaceFamilies],
  );

  const activeFolderEntries = useMemo<Entry[]>(() => {
    const q = songSearch.trim().toLowerCase();
    const matchesSearch = (song: Song) => {
      if (!q) return true;
      const albumNames = getSongAlbumIds(song, albums)
        .map((id) => albumsMap.get(id)?.title || '')
        .join(' ')
        .toLowerCase();
      return (
        song.title.toLowerCase().includes(q) ||
        (song.tags || []).some((t) => t.toLowerCase().includes(q)) ||
        albumNames.includes(q)
      );
    };

    const getModifiedMs = (versions: Song[]) =>
      Math.max(...versions.map((v) => new Date(v.created_at || 0).getTime() || 0));
    const getAddedMs = (versions: Song[]) =>
      Math.min(...versions.map((v) => new Date(v.created_at || 0).getTime() || 0));

    const sortEntries = (entries: Entry[]) =>
      [...entries].sort((a, b) => {
        if (songSort === 'added') return getAddedMs(b.versions) - getAddedMs(a.versions);
        if (songSort === 'edits') {
          const diff = b.versions.length - a.versions.length;
          return diff !== 0 ? diff : getModifiedMs(b.versions) - getModifiedMs(a.versions);
        }
        return getModifiedMs(b.versions) - getModifiedMs(a.versions);
      });

    if (columnFolder === 'licenses') {
      const remixEntries: Entry[] = groupSongs(remixSongs).map((versions) => {
        const key = versions[0].family ?? versions[0].id;
        const song = versions.find((s) => s.id === selected[key]) ?? versions[0];
        return { key: `rmx:${key}`, song, versions, isRemixLicensed: false, isPublished: false, trackIndex: null };
      });
      const licensedEntries: Entry[] = groupSongs(unforkedLicensedSongs).map((versions) => {
        const key = versions[0].family ?? versions[0].id;
        const song = versions.find((s) => s.id === selected[key]) ?? versions[0];
        return { key: `lic:${key}`, song, versions, isRemixLicensed: true, isPublished: false, trackIndex: null };
      });
      return sortEntries([...remixEntries, ...licensedEntries].filter((e) => matchesSearch(e.song)));
    }

    if (columnFolder.startsWith('album:')) {
      const targetAlbumId = columnFolder.slice('album:'.length);
      const targetAlbum = albumsMap.get(targetAlbumId);
      if (!targetAlbum) return [];
      return resolveAlbumSongs(targetAlbum, songs)
        .map((song, idx) => {
          const isPublished = Boolean(song.public || song.chain_song_id);
          const fam = !isPublished
            ? workspaceFamilies.find((v) => v.some((item) => item.id === song.id))
            : undefined;
          return {
            key: `alb:${targetAlbumId}:${song.id}`,
            song,
            versions: fam ?? [song],
            isRemixLicensed: false,
            isPublished,
            trackIndex: idx + 1,
          };
        })
        .filter((e) => matchesSearch(e.song));
    }

    const baseFamilies = workspaceFamilies.filter((versions) => {
      const family = versions[0].family ?? versions[0].id;
      const head = versions.find((s) => s.id === selected[family]) ?? versions[0];
      if (columnFolder === 'multi' && versions.length <= 1) return false;
      if (columnFolder === 'unassigned' && getSongAlbumIds(head, albums).length > 0) return false;
      return matchesSearch(head);
    });

    return sortEntries(
      baseFamilies.map((versions) => {
        const key = versions[0].family ?? versions[0].id;
        const song = versions.find((s) => s.id === selected[key]) ?? versions[0];
        return { key, song, versions, isRemixLicensed: false, isPublished: false, trackIndex: null };
      }),
    );
  }, [
    columnFolder,
    songSearch,
    songSort,
    albums,
    albumsMap,
    songs,
    workspaceFamilies,
    remixSongs,
    unforkedLicensedSongs,
    selected,
  ]);

  useEffect(() => {
    onActiveCountChange?.(activeFolderEntries.length);
  }, [activeFolderEntries.length, onActiveCountChange]);

  const inspectedEntry = useMemo<Entry | null>(() => {
    if (activeFolderEntries.length === 0) return null;
    if (inspectedKey) {
      const found = activeFolderEntries.find((e) => e.key === inspectedKey);
      if (found) return found;
    }
    return activeFolderEntries[0];
  }, [activeFolderEntries, inspectedKey]);

  const inspectedIndex = useMemo(() => {
    if (!inspectedKey) return -1;
    return activeFolderEntries.findIndex((e) => e.key === inspectedKey);
  }, [activeFolderEntries, inspectedKey]);

  const listResetKey = `${columnFolder}:${songSearch}:${songSort}`;

  const visibleSelectableIds = useMemo(() => {
    const slice = activeFolderEntries.slice(visibleRange.startIndex, visibleRange.endIndex);
    return slice.filter((entry) => !entry.isRemixLicensed).map((entry) => entry.song.id);
  }, [activeFolderEntries, visibleRange.startIndex, visibleRange.endIndex]);

  const allSelectableIds = useMemo(
    () => activeFolderEntries.filter((entry) => !entry.isRemixLicensed).map((entry) => entry.song.id),
    [activeFolderEntries],
  );

  const selection = useSelect({
    visibleIds: visibleSelectableIds,
    allIds: allSelectableIds,
    resetKey: `${accountKey}:${listResetKey}`,
  });

  const selectedSongs = useMemo(
    () => activeFolderEntries.filter((e) => selection.selectedIds.has(e.song.id)).map((e) => e.song),
    [activeFolderEntries, selection.selectedIds],
  );

  const selectInspectedKey = useCallback(
    (nextKey: string | null) => {
      setInspectedKey(nextKey);
      if (accountKey && hydratedAccountRef.current === accountKey) {
        writeWorkspaceView(activeAddress, { inspectedKey: nextKey });
      }
    },
    [accountKey, activeAddress],
  );

  const advanceInspectedBeforeDelete = (deletingIds: ReadonlySet<string>) => {
    if (!inspectedEntry || !deletingIds.has(inspectedEntry.song.id)) return;
    const currentIdx = activeFolderEntries.findIndex((e) => e.key === inspectedEntry.key);
    const remaining = activeFolderEntries.filter((e) => !deletingIds.has(e.song.id));
    if (remaining.length === 0) {
      selectInspectedKey(null);
      return;
    }
    const nextIdx = Math.min(Math.max(0, currentIdx), remaining.length - 1);
    selectInspectedKey(remaining[nextIdx].key);
  };

  const handleSingleDelete = (id: string) => {
    advanceInspectedBeforeDelete(new Set([id]));
    onDelete(id);
  };

  const handleBatchDelete = (ids: string[]) => {
    advanceInspectedBeforeDelete(new Set(ids));
    onBatchDelete(ids);
  };

  const folderAlbumsPerPage = useCapacity(foldersAlbumsRef, { itemHeight: 37, gap: 1, min: 1 });
  const folderAlbumsPager = usePager(albums, folderAlbumsPerPage);

  const activeFolderLabel = useMemo(() => {
    if (columnFolder === 'all') return 'ALL DRAFTS';
    if (columnFolder === 'unassigned') return 'UNASSIGNED';
    if (columnFolder === 'multi') return 'MULTI-VERSION';
    if (columnFolder === 'licenses') return 'LICENSES';
    if (columnFolder.startsWith('album:')) {
      const alb = albumsMap.get(columnFolder.slice('album:'.length));
      return alb ? alb.title.toUpperCase() : 'ALBUM';
    }
    return 'ALL DRAFTS';
  }, [columnFolder, albumsMap]);

  const folderOptions = useMemo<DropdownOption<string>[]>(
    () => [
      { value: 'all', label: 'ALL DRAFTS', count: workspaceFamilies.length, icon: Folder },
      { value: 'unassigned', label: 'UNASSIGNED', count: unassignedCount, icon: Music },
      { value: 'multi', label: 'MULTI-VERSION', count: multiVersionCount, icon: GitBranch },
      { value: 'licenses', label: 'LICENSES', count: totalLicensesCount, icon: KeyRound },
      ...albums.map((alb) => ({
        value: `album:${alb.id}`,
        label: alb.title,
        count: resolveAlbumSongs(alb, songs).length,
        icon: Disc3,
      })),
    ],
    [workspaceFamilies.length, unassignedCount, multiVersionCount, totalLicensesCount, albums, songs],
  );

  const buildEntryProps = (entry: Entry) => {
    const { key, song, versions, isRemixLicensed, isPublished, trackIndex } = entry;
    const isPlayingThis = isPlaying && activeSongId === song.id;
    const summary = resolveSongAlbumSummary(song, albumsMap, albums);
    const albumCover = summary.primaryAlbum?.cover || null;
    const contextSongs = activeFolderEntries.map((e) => e.song);
    const ctxId =
      columnFolder === 'licenses'
        ? 'workspace:licenses'
        : columnFolder.startsWith('album:')
          ? columnFolder
          : 'workspace:drafts';
    const ctxLabel =
      columnFolder === 'licenses'
        ? 'Workspace · Licenses'
        : columnFolder.startsWith('album:')
          ? albumsMap.get(columnFolder.slice('album:'.length))?.title || 'Album'
          : 'Workspace · Drafts';

    const canSelect = !isRemixLicensed;
    return {
      song,
      versions,
      albumTitle: summary.label,
      albumCover,
      trackIndex,
      isSelected: inspectedEntry?.key === key,
      isPublished,
      isPlayingThis,
      canSelect,
      selectionMode: selection.active,
      isChecked: selection.isSelected(song.id),
      onToggleSelect: (shiftKey?: boolean) => selection.toggle(song.id, shiftKey),
      rowGestures: selection.bindRow(song.id, canSelect),
      creatorHandle: nickname?.trim() || activeAddress || song.creator,
      onSelectRow: () => {
        selectInspectedKey(key);
        if (isMobile) onMobileInspectorOpenChange(true);
      },
      onPlayToggle: () => {
        if (isPlayingThis) {
          void store.setPlaying(false);
        } else {
          void store.playSong(song, contextSongs, null, ctxId, false, {
            domain: columnFolder.startsWith('album:') ? 'album' : 'workspace',
            id: ctxId,
            label: ctxLabel,
            isPrivate: contextSongs.every((item) => !item.public),
          });
        }
      },
      onSelectVersion: (v: Song) => {
        const famKey = versions[0]?.family ?? versions[0]?.id ?? key;
        setSelected((current) => {
          const next = { ...current, [famKey]: v.id };
          if (accountKey && hydratedAccountRef.current === accountKey) {
            writeWorkspaceView(activeAddress, { versions: next });
          }
          return next;
        });
        if (versions.some((item) => item.id === activeSongId)) {
          store.setActiveSong(v, undefined, null, ctxId);
        }
      },
      onAddToAlbum: isRemixLicensed
        ? undefined
        : (s: Song) => {
            onMobileInspectorOpenChange(false);
            onAddToAlbum(s);
          },
      onEditDetails:
        isRemixLicensed || isPublished
          ? undefined
          : (s: Song) => {
              onMobileInspectorOpenChange(false);
              onEditDetails(s);
            },
      onEditInStudio: (s: Song) => {
        onMobileInspectorOpenChange(false);
        onEditSong(s);
      },
      onDirectVideo: isRemixLicensed
        ? undefined
        : (s: Song) => {
            onMobileInspectorOpenChange(false);
            onDirectVideo(s);
          },
      onShare: isPublished
        ? (s: Song) => {
            onMobileInspectorOpenChange(false);
            onShare(s, albumCover);
          }
        : undefined,
      onDownload,
      onDelete: isRemixLicensed ? undefined : handleSingleDelete,
      onPublishClick:
        isRemixLicensed || isPublished
          ? undefined
          : (s: Song) => {
              onMobileInspectorOpenChange(false);
              onPublishClick(s);
            },
      onCheckOriginality: isRemixLicensed
        ? undefined
        : (s: Song) => {
            onMobileInspectorOpenChange(false);
            onCheckOriginality(s);
          },
      publicPending,
      isRemixLicensed,
    };
  };

  const hasAnyWorkspaceContent =
    workspaceFamilies.length > 0 || totalLicensesCount > 0 || albums.length > 0;

  return (
    <>
      <div className="profile-section workspace-stage-panel">
        <div
          className={`board-section-separator workspace-stage-header ${mobileSearchOpen || Boolean(songSearch) ? 'search-open' : ''}`}
          data-guide="workspace.songs-heading"
        >
          <div className="board-section-left">
            <span className="market-stage-num">01</span>
            <Lock size={12} />
            <span className="profile-section-title">MY SONGS</span>
            <span className="board-section-badge">{activeFolderEntries.length}</span>
          </div>

          {hasAnyWorkspaceContent && (
            <div
              className="board-section-actions profile-header-controls"
              onClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => e.stopPropagation()}
            >
              <div
                className={`profile-header-search ${mobileSearchOpen || Boolean(songSearch) ? 'expanded' : ''}`}
              >
                <Tooltip title="Search tracks">
                  <button
                    type="button"
                    className="profile-header-search-toggle"
                    onClick={() => {
                      setMobileSearchOpen((prev) => {
                        const next = !prev;
                        if (next) setTimeout(() => searchInputRef.current?.focus(), 0);
                        return next;
                      });
                    }}
                    aria-label="Search tracks"
                  >
                    <Search size={12} />
                  </button>
                </Tooltip>
                <input
                  ref={searchInputRef}
                  type="text"
                  className="profile-header-search-input"
                  placeholder="Search tracks..."
                  value={songSearch}
                  onChange={(e) => setSongSearch(e.target.value)}
                />
                {(songSearch || mobileSearchOpen) && (
                  <button
                    type="button"
                    className="profile-header-search-clear"
                    onClick={() => {
                      setSongSearch('');
                      setMobileSearchOpen(false);
                    }}
                    aria-label="Clear search"
                  >
                    <X size={11} />
                  </button>
                )}
              </div>

              <div className="market-view-select-wrap profile-mobile-col-filter">
                <Dropdown
                  value={columnFolder}
                  options={folderOptions}
                  onChange={onSelectFolder}
                  ariaLabel="Collections"
                  align="start"
                />
              </div>

              {!columnFolder.startsWith('album:') && (
                <div className="market-view-select-wrap profile-sort-filter">
                  <Dropdown
                    value={songSort}
                    options={SORT_OPTIONS}
                    onChange={setSongSort}
                    ariaLabel="Sort tracks"
                    align="end"
                  />
                </div>
              )}
            </div>
          )}
        </div>

        <div className="profile-section-body workspace-stage-content">
          {error && hasOriginalSongs && (
            <div className="alert alert-error" role="alert">
              {error}
            </div>
          )}
          {licensesError && columnFolder === 'licenses' && (
            <div className="alert alert-error" role="alert">
              {licensesError.message}
            </div>
          )}

          {!hasAnyWorkspaceContent ? (
            <div className="profile-empty">
              <span className="profile-empty-title">
                {error
                  ? 'COULD NOT LOAD SONGS'
                  : loading || isReconnecting
                    ? 'LOADING SONGS'
                    : activeAddress
                      ? publishedSongsCount > 0
                        ? 'ALL TRACKS PUBLISHED'
                        : 'NO DRAFTS YET'
                      : 'LOGIN OR CONNECT YOUR WALLET'}
              </span>
              <span className="profile-empty-desc">
                {error ??
                  (loading || isReconnecting
                    ? 'Loading your workspace…'
                    : activeAddress
                      ? publishedSongsCount > 0
                        ? 'View your published releases and royalties in Dashboard.'
                        : 'Create a track in Studio to start organizing your private workspace.'
                      : 'Connect your account to access your private drafts.')}
              </span>
              {publishedSongsCount > 0 && onNavigate && (
                <Button variant="secondary" size="xs" onClick={() => onNavigate('dashboard')}>
                  <BarChart3 size={11} />
                  <span>OPEN DASHBOARD ({publishedSongsCount})</span>
                </Button>
              )}
            </div>
          ) : (
            <div className="finder-columns-browser">
              <div className="finder-col-pane finder-col-folders">
                <div className="finder-col-header">COLLECTIONS</div>
                <div className="finder-col-smart-folders">
                  <button
                    type="button"
                    className={`finder-col-item ${columnFolder === 'all' ? 'selected' : ''}`}
                    onClick={() => onSelectFolder('all')}
                  >
                    <Folder size={13} />
                    <span className="finder-col-title">All Drafts</span>
                    <span className="finder-col-versions-pill">{workspaceFamilies.length}</span>
                  </button>
                  <button
                    type="button"
                    className={`finder-col-item ${columnFolder === 'unassigned' ? 'selected' : ''}`}
                    onClick={() => onSelectFolder('unassigned')}
                  >
                    <Music size={13} />
                    <span className="finder-col-title">Unassigned</span>
                    <span className="finder-col-versions-pill">{unassignedCount}</span>
                  </button>
                  <button
                    type="button"
                    className={`finder-col-item ${columnFolder === 'multi' ? 'selected' : ''}`}
                    onClick={() => onSelectFolder('multi')}
                  >
                    <GitBranch size={13} />
                    <span className="finder-col-title">Multi-Version</span>
                    <span className="finder-col-versions-pill">{multiVersionCount}</span>
                  </button>
                  <button
                    type="button"
                    data-guide="workspace.licenses-folder"
                    className={`finder-col-item ${columnFolder === 'licenses' ? 'selected' : ''}`}
                    onClick={() => onSelectFolder('licenses')}
                  >
                    <KeyRound size={13} />
                    <span className="finder-col-title">Licenses</span>
                    <span className="finder-col-versions-pill">{totalLicensesCount}</span>
                  </button>
                </div>

                {albums.length > 0 && (
                  <>
                    <div className="finder-col-subheader">
                      <span>ALBUMS ({albums.length})</span>
                      <Pager
                        page={folderAlbumsPager.page}
                        totalPages={folderAlbumsPager.totalPages}
                        onPageChange={folderAlbumsPager.setPage}
                        label="albums"
                      />
                    </div>
                    <div ref={foldersAlbumsRef} className="finder-col-albums-list">
                      {folderAlbumsPager.items.map((alb) => {
                        const folderKey = `album:${alb.id}`;
                        const count = resolveAlbumSongs(alb, songs).length;
                        return (
                          <button
                            key={alb.id}
                            type="button"
                            className={`finder-col-item ${columnFolder === folderKey ? 'selected' : ''}`}
                            onClick={() => onSelectFolder(folderKey)}
                          >
                            <Disc3 size={13} />
                            <span className="finder-col-title">{alb.title}</span>
                            <span className="finder-col-versions-pill">{count}</span>
                          </button>
                        );
                      })}
                    </div>
                  </>
                )}
              </div>

              <div className="finder-col-pane finder-col-tracks">
                <div className={`finder-col-header ${selection.active ? 'is-selecting' : ''}`.trim()}>
                  {selection.active ? (
                    <BatchBar
                      selectedCount={selection.selectedCount}
                      allVisibleSelected={selection.allVisibleSelected}
                      someVisibleSelected={selection.someVisibleSelected}
                      busy={batchBusy}
                      onToggleVisibleAll={selection.toggleVisibleAll}
                      onAddToCollection={() => onBatchAddToAlbum(selectedSongs)}
                      onDelete={() => handleBatchDelete(Array.from(selection.selectedIds))}
                      onClear={selection.clear}
                    />
                  ) : (
                    <span>
                      {columnFolder.startsWith('album:')
                        ? `${activeFolderLabel} (${activeFolderEntries.length})`
                        : `TRACKS (${activeFolderEntries.length})`}
                    </span>
                  )}
                </div>

                <Pages
                  items={activeFolderEntries}
                  capacity={{ itemHeight: isMobile ? 54 : 46, gap: 2, min: 1 }}
                  resetKey={listResetKey}
                  restoreIndex={inspectedIndex >= 0 ? inspectedIndex : null}
                  restoreKey={`${accountKey}:${listResetKey}`}
                  onVisibleRangeChange={setVisibleRange}
                  label="tracks"
                  pageClassName="finder-col-tracks-list"
                  slotEnd={
                    hasMoreSongs ? (
                      <button
                        type="button"
                        className="finder-col-load-more-btn"
                        onClick={() => void handleLoadMoreSongs()}
                        disabled={loadingMore}
                      >
                        {loadingMore ? '…' : '+ MORE'}
                      </button>
                    ) : undefined
                  }
                  empty={
                    <div className="finder-col-empty">
                      {columnFolder === 'licenses'
                        ? licensesLoading
                          ? 'Loading licenses…'
                          : 'No licensed tracks yet'
                        : columnFolder.startsWith('album:')
                          ? 'No tracks in this album yet'
                          : 'No matching tracks'}
                    </div>
                  }
                  renderItem={(entry) => (
                    <Draft key={entry.key} {...buildEntryProps(entry)} />
                  )}
                />
              </div>

              <div className="finder-col-pane finder-inspector-pane">
                <div className="finder-col-header">INSPECTOR</div>
                {!inspectedEntry ? (
                  <div className="finder-col-empty">Select a track to inspect</div>
                ) : (
                  <div className="finder-inspector-body">
                    <Inspector {...buildEntryProps(inspectedEntry)} />
                  </div>
                )}
              </div>
            </div>
          )}
        </div>

        <button type="button" className="market-stage-peek-cue" onClick={onOpenLibrary}>
          <span className="market-stage-peek-num">02 //</span>
          <span className="market-stage-peek-label">LIBRARY ({libraryCount})</span>
          <ChevronDown size={11} />
        </button>
      </div>

      <Modal
        isOpen={isMobile && mobileInspectorOpen && Boolean(inspectedEntry)}
        onClose={() => onMobileInspectorOpenChange(false)}
        title={inspectedEntry?.song.title || 'TRACK'}
        size="sm"
      >
        {inspectedEntry && (
          <div className="finder-inspector-modal-wrap">
            <Inspector {...buildEntryProps(inspectedEntry)} />
          </div>
        )}
      </Modal>
    </>
  );
};
