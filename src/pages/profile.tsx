import { useGuideOwner, prepareViews, draftCanLeave } from '../components/guide/owners';
import { api } from '@/lib/api';
import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { toast } from 'sonner';
import {
  Pencil,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Check,
  Disc3,
  Mic2,
  Music,
  User,
  RotateCcw,
  ListMusic,
  Lock,
  Globe,
  Play,
  Pause,
  Trash2,
  Plus,
  X,
  Search,
  Clock,
  Sparkles,
  GitBranch,
  Calendar,
  Folder,
  Image as ImageIcon,
  KeyRound,
  Layers,
  Heart,
  BarChart3,
} from 'lucide-react';
import { Tooltip } from '../components/daw/tooltip';
import { Glitch } from '../components/glitch';
import { Button } from '../components/button';
import { Badge } from '../components/badge';
import { Modal } from '../components/modal';
import { Popover } from '../components/popover';
import { Draft, DraftInspector } from '../components/songs/draft';
import { GenreBadges } from '../components/dashboard/genres';
import { useLikes } from '../hooks/use-social';
import { AlbumModal } from '../components/songs/album';
import { store, State } from '../lib/store';
import { Song, Album, Playlist, Voice } from '../lib/schema';
import { useSelectedUserAddress } from '../hooks/use-address';
import { usePublic } from '../hooks/use-public';
import { useProfile } from '../hooks/use-profile';
import { inferAudioExtension, useSongs, useCreatorSongs } from '../hooks/use-songs';
import { useLicensedSongs } from '../hooks/use-license';
import { useVoices, voiceStatus } from '../hooks/use-voices';
import { useSnapDeck } from '../hooks/use-snap';
import {
  useCreatorAlbums,
  createAlbumApi,
  updateAlbumApi,
  deleteAlbumApi,
  addSongToAlbumApi,
  removeSongFromAlbumApi,
  getSongAlbumIds,
  songInAlbum,
  resolveAlbumSongs,
  resolveSongAlbumSummary,
  invalidateAlbumRelatedCaches,
} from '../hooks/use-albums';
import {
  useCreatorPlaylists,
  createPlaylistApi,
  updatePlaylistApi,
  removeSongFromPlaylistApi,
  deletePlaylistApi,
} from '../hooks/use-playlists';
import { useQueryClient } from '@tanstack/react-query';
import {
  ProfileModal,
  CreatorProfileCard,
  sanitizeCreatorNickname,
} from '../components/profile';
import { navigateToCreator } from '../lib/routes';
import { EditSongModal } from '../components/options';
import { PublishModal } from '../components/songs/publish';
import { Report } from '../components/songs/check';
import { ShareModal } from '../components/share';
import { canonicalAddress, readSongs, writeSongs } from '../lib/cache';
import { groupSongs } from '../lib/versions';
import { openGate } from '@/lib/gate';
import {
  getMintSuccessForShare,
  clearMintSuccessShare,
  saveMintSuccessForShare,
  songToShareData,
  type MintShareData,
} from '../lib/share';
import type { Route } from '../components/layout';

const voiceOnsetCache = new Map<string, number>();

async function detectAudioOnsetSec(url: string): Promise<number> {
  const cached = voiceOnsetCache.get(url);
  if (cached !== undefined) return cached;
  try {
    const res = await fetch(url, { headers: { Range: 'bytes=0-655359' } });
    if (!res.ok) {
      voiceOnsetCache.set(url, 0);
      return 0;
    }
    const buf = await res.arrayBuffer();
    const view = new DataView(buf);
    if (buf.byteLength < 44 || view.getUint32(0, false) !== 0x52494646) {
      voiceOnsetCache.set(url, 0);
      return 0;
    }
    let offset = 12;
    let audioFormat = 1;
    let channels = 1;
    let sampleRate = 44100;
    let bitsPerSample = 16;
    let dataOffset = -1;
    let dataSize = 0;

    while (offset + 8 <= buf.byteLength) {
      const chunkId = view.getUint32(offset, false);
      const chunkSize = view.getUint32(offset + 4, true);
      if (chunkId === 0x666d7420 && offset + 24 <= buf.byteLength) {
        audioFormat = view.getUint16(offset + 8, true);
        channels = Math.max(1, view.getUint16(offset + 10, true));
        sampleRate = Math.max(8000, view.getUint32(offset + 12, true));
        bitsPerSample = view.getUint16(offset + 22, true);
      } else if (chunkId === 0x64617461) {
        dataOffset = offset + 8;
        dataSize = chunkSize;
        break;
      }
      offset += 8 + chunkSize + (chunkSize % 2);
    }

    if (dataOffset < 0 || dataOffset >= buf.byteLength) {
      voiceOnsetCache.set(url, 0);
      return 0;
    }

    const bytesPerSample = Math.max(1, bitsPerSample >> 3);
    const frameSize = bytesPerSample * channels;
    const availableBytes = Math.min(buf.byteLength - dataOffset, dataSize || buf.byteLength - dataOffset);
    const totalFrames = Math.floor(availableBytes / frameSize);
    const windowFrames = Math.max(1, Math.floor(sampleRate * 0.05));
    const threshold = 0.014;

    for (let f = 0; f + windowFrames <= totalFrames; f += windowFrames) {
      let sumSq = 0;
      const step = Math.max(1, Math.floor(windowFrames / 120));
      let count = 0;
      for (let i = 0; i < windowFrames; i += step) {
        const framePos = dataOffset + (f + i) * frameSize;
        if (framePos + bytesPerSample > buf.byteLength) break;
        let sample = 0;
        if (audioFormat === 3 && bitsPerSample === 32) {
          sample = view.getFloat32(framePos, true);
        } else if (bitsPerSample === 16) {
          sample = view.getInt16(framePos, true) / 32768;
        } else if (bitsPerSample === 24) {
          const b0 = view.getUint8(framePos);
          const b1 = view.getUint8(framePos + 1);
          const b2 = view.getInt8(framePos + 2);
          sample = ((b2 << 16) | (b1 << 8) | b0) / 8388608;
        } else if (bitsPerSample === 32) {
          sample = view.getInt32(framePos, true) / 2147483648;
        }
        sumSq += sample * sample;
        count++;
      }
      const rms = count > 0 ? Math.sqrt(sumSq / count) : 0;
      if (rms >= threshold) {
        const onset = Math.max(0, f / sampleRate - 0.12);
        voiceOnsetCache.set(url, onset);
        return onset;
      }
    }

    voiceOnsetCache.set(url, 0);
    return 0;
  } catch {
    return 0;
  }
}

interface WorkspaceTrackEntry {
  key: string;
  song: Song;
  versions: Song[];
  isRemixLicensed: boolean;
  isPublished: boolean;
  trackIndex: number | null;
}

export interface Props {
  onEditSong: (song: Song, initialSelection?: { start: number; end: number }) => void;
  onDirectVideo: (song: Song) => void;
  onNavigate?: (route: Route) => void;
  className?: string;
}

export const Profile: React.FC<Props> = ({
  onEditSong,
  onDirectVideo,
  onNavigate,
  className = '',
}) => {
  const { readAddress, isReconnecting } = useSelectedUserAddress();

  const [state, setState] = useState<State>(() => ({
    ...store.getState(),
    songs: readAddress ? readSongs(readAddress) ?? store.getState().songs : store.getState().songs,
  }));
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [downloading, setDownloading] = useState<string | null>(null);
  const download = useRef<{ link: HTMLAnchorElement; url: string } | null>(null);
  const [selected, setSelected] = useState<Record<string, string>>({});

  // Modals State
  const [profileModalOpen, setProfileModalOpen] = useState(false);
  const [editingDetailsSong, setEditingDetailsSong] = useState<Song | null>(null);
  const [publishConfirmSong, setPublishConfirmSong] = useState<Song | null>(null);
  const [checkReportSong, setCheckReportSong] = useState<Song | null>(null);
  const [albumTargetSong, setAlbumTargetSong] = useState<Song | null>(null);
  const [albumStudioOpen, setAlbumStudioOpen] = useState(false);
  const [editingAlbum, setEditingAlbum] = useState<Album | null>(null);

  // Mobile breakpoint detection (for on-demand Modal Inspector vs Desktop Col 3)
  const [isMobile, setIsMobile] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.matchMedia('(max-width: 768px)').matches : false,
  );
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const mq = window.matchMedia('(max-width: 768px)');
    const onChange = (e: MediaQueryListEvent) => setIsMobile(e.matches);
    setIsMobile(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  // Unified Columns Browser State
  const [columnFolder, setColumnFolder] = useState<string>('all');
  const [columnFolderDropdownOpen, setColumnFolderDropdownOpen] = useState(false);
  const columnFolderRef = useRef<HTMLButtonElement | null>(null);
  const [inspectedKey, setInspectedKey] = useState<string | null>(null);
  const [mobileInspectorOpen, setMobileInspectorOpen] = useState(false);

  // 2-Stage Workspace Snap-Deck State ('songs' | 'library')
  const [workspaceStage, setWorkspaceStage] = useState<'songs' | 'library'>('songs');
  const [confirmDeleteAlbum, setConfirmDeleteAlbum] = useState<Album | null>(null);
  const [confirmDeletePlaylist, setConfirmDeletePlaylist] = useState<Playlist | null>(null);
  const [deletingLibraryItem, setDeletingLibraryItem] = useState(false);
  const [libraryMobileTab, setLibraryMobileTab] = useState<'albums' | 'playlists' | 'voices'>('albums');
  const workspaceDeckRef = useRef<HTMLDivElement | null>(null);
  const stageSongsRef = useRef<HTMLElement | null>(null);
  const stageLibraryRef = useRef<HTMLElement | null>(null);

  // Modal Tracklists for Stage 02 Library (eliminates nested rack scrollbars)
  const [tracklistModalAlbumId, setTracklistModalAlbumId] = useState<string | null>(null);
  const [tracklistModalPlaylistId, setTracklistModalPlaylistId] = useState<string | null>(null);

  const { scrollToStage: scrollWorkspaceToIndex } = useSnapDeck({
    deckRef: workspaceDeckRef,
    stageCount: 2,
    activeIndex: workspaceStage === 'library' ? 1 : 0,
    onStep: (idx) => setWorkspaceStage(idx === 1 ? 'library' : 'songs'),
  });

  const scrollToWorkspaceStage = useCallback(
    (stage: 'songs' | 'library') => {
      scrollWorkspaceToIndex(stage === 'library' ? 1 : 0);
    },
    [scrollWorkspaceToIndex],
  );

  const handleWorkspaceDeckScroll = useCallback(() => {
    const deck = workspaceDeckRef.current;
    if (!deck) return;
    const h = deck.clientHeight || 1;
    const nextStage: 'songs' | 'library' = deck.scrollTop >= h * 0.5 ? 'library' : 'songs';
    setWorkspaceStage((prev) => (prev === nextStage ? prev : nextStage));
  }, []);

  // Workspace Songs Filter & Sort State
  const [songSort, setSongSort] = useState<'recent' | 'date' | 'added' | 'edits'>('recent');
  const [songSearch, setSongSearch] = useState('');
  const [mobileSearchOpen, setMobileSearchOpen] = useState(false);
  const [sortDropdownOpen, setSortDropdownOpen] = useState(false);
  const sortDropdownRef = useRef<HTMLButtonElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const [hasMoreSongs, setHasMoreSongs] = useState(false);
  const [loadingMoreSongs, setLoadingMoreSongs] = useState(false);

  // Pagination state (ResizeObserver-driven, zero nested scrollbars!)
  const foldersAlbumsRef = useRef<HTMLDivElement | null>(null);
  const [folderAlbumsPageSize, setFolderAlbumsPageSize] = useState(4);
  const [folderAlbumsPage, setFolderAlbumsPage] = useState(0);

  const tracksListRef = useRef<HTMLDivElement | null>(null);
  const [tracksPageSize, setTracksPageSize] = useState(7);
  const [tracksPage, setTracksPage] = useState(0);

  const albumsRackRef = useRef<HTMLDivElement | null>(null);
  const [albumsPageSize, setAlbumsPageSize] = useState(2);
  const [albumsPage, setAlbumsPage] = useState(0);

  const playlistsRackRef = useRef<HTMLDivElement | null>(null);
  const [playlistsPageSize, setPlaylistsPageSize] = useState(3);
  const [myPlaylistPage, setMyPlaylistPage] = useState(0);

  const voicesRackRef = useRef<HTMLDivElement | null>(null);
  const [voicesPageSize, setVoicesPageSize] = useState(2);
  const [voicesPage, setVoicesPage] = useState(0);

  // Albums & Playlists local UI state
  const [newAlbumTitle, setNewAlbumTitle] = useState('');
  const [creatingAlbum, setCreatingAlbum] = useState(false);
  const [togglingAlbumId, setTogglingAlbumId] = useState<string | null>(null);
  const [assigningAlbumId, setAssigningAlbumId] = useState<string | null>(null);

  const [newPlaylistName, setNewPlaylistName] = useState('');
  const [creatingPlaylist, setCreatingPlaylist] = useState(false);
  const [showCreatePlaylistInput, setShowCreatePlaylistInput] = useState(false);
  const [togglingPlaylistId, setTogglingPlaylistId] = useState<string | null>(null);
  const [loadingVoiceId, setLoadingVoiceId] = useState<string | null>(null);

  const activeAddress = readAddress ? canonicalAddress(readAddress) : null;
  const queryClient = useQueryClient();
  const { data: publicSongs = [], error: publicSongsError } = useSongs();
  const { data: albums = [], isLoading: loadingAlbums } = useCreatorAlbums(activeAddress);
  const { data: myPlaylists = [], isLoading: loadingPlaylists } = useCreatorPlaylists(activeAddress);
  // Eagerly fetch licensed songs whenever Workspace is mounted
  const licensed = useLicensedSongs(publicSongs, Boolean(activeAddress));
  const {
    voices,
    loading: loadingVoices,
    error: voicesError,
    refresh: refreshVoices,
  } = useVoices(activeAddress);
  const { nickname, avatar, bio, banner, socials } = useProfile(activeAddress);
  const formattedAddress = activeAddress
    ? `${activeAddress.slice(0, 6)}...${activeAddress.slice(-4)}`
    : '';
  const sanitizedNickname = useMemo(
    () => sanitizeCreatorNickname(nickname, activeAddress) || '',
    [nickname, activeAddress],
  );
  const { toggle: togglePublic, pending: publicPending } = usePublic();

  const albumsMap = useMemo(() => {
    const map = new Map<string, Album>();
    albums.forEach((a) => map.set(a.id, a));
    return map;
  }, [albums]);

  const allKnownSongsById = useMemo(() => {
    const map = new Map<string, Song>();
    for (const s of publicSongs) map.set(s.id, s);
    for (const s of state.songs) map.set(s.id, s);
    return map;
  }, [publicSongs, state.songs]);

  const { likedSongIds, toggleLike } = useLikes(activeAddress);
  const likedSongs = useMemo(
    () =>
      likedSongIds
        .map((id) => allKnownSongsById.get(id))
        .filter((s): s is Song => Boolean(s)),
    [likedSongIds, allKnownSongsById],
  );

  const originalSongs = useMemo(
    () => state.songs.filter((s) => !s.is_remix && !s.source),
    [state.songs],
  );
  const originalFamilies = useMemo(() => groupSongs(originalSongs), [originalSongs]);

  const workspaceFamilies = useMemo(
    () =>
      originalFamilies
        .map((versions) => versions.filter((s) => !s.public && !s.chain_song_id))
        .filter((versions) => versions.length > 0),
    [originalFamilies],
  );

  const publishedSongsList = useMemo(
    () => state.songs.filter((s) => Boolean(s.public || s.chain_song_id)),
    [state.songs],
  );

  const allUserRemixSongs = useMemo(
    () => state.songs.filter((s) => Boolean(s.is_remix || s.source)),
    [state.songs],
  );
  const remixSongs = useMemo(
    () => allUserRemixSongs.filter((s) => !s.public && !s.chain_song_id),
    [allUserRemixSongs],
  );
  const unforkedLicensedSongs = useMemo(() => {
    const forkedSourceIds = new Set(
      allUserRemixSongs.map((s) => s.source).filter((id): id is string => Boolean(id)),
    );
    return licensed.songs.filter(
      (s) => !s.source && !s.is_remix && !forkedSourceIds.has(s.id),
    );
  }, [licensed.songs, allUserRemixSongs]);
  const totalLicensesCount = remixSongs.length + unforkedLicensedSongs.length;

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

  // Build unified Col 2 entries for the active folder
  const activeFolderEntries = useMemo<WorkspaceTrackEntry[]>(() => {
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

    const sortEntries = (entries: WorkspaceTrackEntry[]) =>
      [...entries].sort((a, b) => {
        if (songSort === 'added') return getAddedMs(b.versions) - getAddedMs(a.versions);
        if (songSort === 'edits') {
          const diff = b.versions.length - a.versions.length;
          return diff !== 0 ? diff : getModifiedMs(b.versions) - getModifiedMs(a.versions);
        }
        return getModifiedMs(b.versions) - getModifiedMs(a.versions);
      });

    if (columnFolder === 'licenses') {
      const remixEntries: WorkspaceTrackEntry[] = groupSongs(remixSongs).map((versions) => {
        const key = versions[0].family ?? versions[0].id;
        const song = versions.find((s) => s.id === selected[key]) ?? versions[0];
        return {
          key: `rmx:${key}`,
          song,
          versions,
          isRemixLicensed: false,
          isPublished: false,
          trackIndex: null,
        };
      });
      const licensedEntries: WorkspaceTrackEntry[] = groupSongs(unforkedLicensedSongs).map(
        (versions) => {
          const key = versions[0].family ?? versions[0].id;
          const song = versions.find((s) => s.id === selected[key]) ?? versions[0];
          return {
            key: `lic:${key}`,
            song,
            versions,
            isRemixLicensed: true,
            isPublished: false,
            trackIndex: null,
          };
        },
      );
      return sortEntries(
        [...remixEntries, ...licensedEntries].filter((e) => matchesSearch(e.song)),
      );
    }

    if (columnFolder.startsWith('album:')) {
      const targetAlbumId = columnFolder.slice('album:'.length);
      const targetAlbum = albumsMap.get(targetAlbumId);
      if (!targetAlbum) return [];
      const orderedSongs = resolveAlbumSongs(targetAlbum, state.songs);
      return orderedSongs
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

    const entries: WorkspaceTrackEntry[] = baseFamilies.map((versions) => {
      const key = versions[0].family ?? versions[0].id;
      const song = versions.find((s) => s.id === selected[key]) ?? versions[0];
      return {
        key,
        song,
        versions,
        isRemixLicensed: false,
        isPublished: false,
        trackIndex: null,
      };
    });
    return sortEntries(entries);
  }, [
    columnFolder,
    songSearch,
    songSort,
    albums,
    albumsMap,
    state.songs,
    workspaceFamilies,
    remixSongs,
    unforkedLicensedSongs,
    selected,
  ]);

  const inspectedEntry = useMemo<WorkspaceTrackEntry | null>(() => {
    if (activeFolderEntries.length === 0) return null;
    if (inspectedKey) {
      const found = activeFolderEntries.find((e) => e.key === inspectedKey);
      if (found) return found;
    }
    return activeFolderEntries[0];
  }, [activeFolderEntries, inspectedKey]);

  // ResizeObserver for Col 1 Albums list pagination
  useEffect(() => {
    const el = foldersAlbumsRef.current;
    if (!el) return;
    const recalc = () => {
      const h = el.clientHeight;
      if (h <= 0) return;
      const safeH = Math.max(0, h - 8);
      const next = Math.max(1, Math.floor(safeH / 37));
      setFolderAlbumsPageSize((prev) => (prev === next ? prev : next));
    };
    recalc();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(recalc);
    ro.observe(el);
    return () => ro.disconnect();
  }, [albums.length]);

  const folderAlbumsTotalPages = Math.max(1, Math.ceil(albums.length / folderAlbumsPageSize));
  const clampedFolderAlbumsPage = Math.min(folderAlbumsPage, folderAlbumsTotalPages - 1);
  const visibleFolderAlbums = useMemo(
    () =>
      albums.slice(
        clampedFolderAlbumsPage * folderAlbumsPageSize,
        (clampedFolderAlbumsPage + 1) * folderAlbumsPageSize,
      ),
    [albums, clampedFolderAlbumsPage, folderAlbumsPageSize],
  );

  // ResizeObserver for Col 2 Tracks pagination (zero nested vertical scroll!)
  useEffect(() => {
    const el = tracksListRef.current;
    if (!el) return;
    const recalc = () => {
      const h = el.clientHeight;
      if (h <= 0) return;
      const safeH = Math.max(0, h - 12);
      const rowH = isMobile ? 54 : 45;
      const next = Math.max(1, Math.floor(safeH / rowH));
      setTracksPageSize((prev) => (prev === next ? prev : next));
    };
    recalc();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(recalc);
    ro.observe(el);
    return () => ro.disconnect();
  }, [isMobile, activeFolderEntries.length]);

  const tracksTotalPages = Math.max(1, Math.ceil(activeFolderEntries.length / tracksPageSize));
  const clampedTracksPage = Math.min(tracksPage, tracksTotalPages - 1);

  useEffect(() => {
    setTracksPage(0);
  }, [columnFolder, songSearch, songSort]);

  useEffect(() => {
    if (tracksPage !== clampedTracksPage) setTracksPage(clampedTracksPage);
  }, [tracksPage, clampedTracksPage]);

  const visibleTrackEntries = useMemo(
    () =>
      activeFolderEntries.slice(
        clampedTracksPage * tracksPageSize,
        (clampedTracksPage + 1) * tracksPageSize,
      ),
    [activeFolderEntries, clampedTracksPage, tracksPageSize],
  );

  // ResizeObserver for Stage 02 Library racks (zero nested scrollbars!)
  useEffect(() => {
    const computeCardGridCapacity = (el: HTMLElement | null, setter: React.Dispatch<React.SetStateAction<number>>) => {
      if (!el) return;
      const w = el.clientWidth;
      const h = el.clientHeight;
      if (w <= 0 || h <= 0) return;
      const cols = Math.max(1, Math.floor((w + 8) / 160));
      const cardW = (w - (cols - 1) * 8) / cols;
      const cardH = Math.min(230, Math.max(150, Math.round(cardW + 64)));
      const rows = Math.max(1, Math.floor((h + 8) / (cardH + 8)));
      const next = Math.max(1, cols * rows);
      setter((prev) => (prev === next ? prev : next));
    };

    const recalcPlaylists = () => {
      const el = playlistsRackRef.current;
      if (!el) return;
      const h = el.clientHeight;
      if (h <= 0) return;
      // Reserve ~64px for the pinned LIKED TRACKS crate
      const available = Math.max(54, h - 68);
      const next = Math.max(1, Math.floor(available / 58));
      setPlaylistsPageSize((prev) => (prev === next ? prev : next));
    };

    const recalcAll = () => {
      computeCardGridCapacity(albumsRackRef.current, setAlbumsPageSize);
      computeCardGridCapacity(voicesRackRef.current, setVoicesPageSize);
      recalcPlaylists();
    };

    recalcAll();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(recalcAll);
    if (albumsRackRef.current) ro.observe(albumsRackRef.current);
    if (playlistsRackRef.current) ro.observe(playlistsRackRef.current);
    if (voicesRackRef.current) ro.observe(voicesRackRef.current);
    return () => ro.disconnect();
  }, [workspaceStage, libraryMobileTab, albums.length, myPlaylists.length, voices.length]);

  const albumsTotalPages = Math.max(1, Math.ceil(albums.length / albumsPageSize));
  const clampedAlbumsPage = Math.min(albumsPage, albumsTotalPages - 1);
  const visibleAlbums = useMemo(
    () =>
      albums.slice(
        clampedAlbumsPage * albumsPageSize,
        (clampedAlbumsPage + 1) * albumsPageSize,
      ),
    [albums, clampedAlbumsPage, albumsPageSize],
  );

  const sortedMyPlaylists = useMemo(
    () =>
      [...myPlaylists].sort((a, b) => {
        const tB = Date.parse(b.updated_at || b.created_at || '') || 0;
        const tA = Date.parse(a.updated_at || a.created_at || '') || 0;
        return tB - tA;
      }),
    [myPlaylists],
  );
  const myPlaylistTotalPages = Math.max(
    1,
    Math.ceil(sortedMyPlaylists.length / playlistsPageSize),
  );
  const clampedMyPlaylistPage = Math.min(myPlaylistPage, myPlaylistTotalPages - 1);
  const visibleMyPlaylists = useMemo(
    () =>
      sortedMyPlaylists.slice(
        clampedMyPlaylistPage * playlistsPageSize,
        (clampedMyPlaylistPage + 1) * playlistsPageSize,
      ),
    [sortedMyPlaylists, clampedMyPlaylistPage, playlistsPageSize],
  );

  const voicesTotalPages = Math.max(1, Math.ceil(voices.length / voicesPageSize));
  const clampedVoicesPage = Math.min(voicesPage, voicesTotalPages - 1);
  const visibleVoices = useMemo(
    () =>
      voices.slice(
        clampedVoicesPage * voicesPageSize,
        (clampedVoicesPage + 1) * voicesPageSize,
      ),
    [voices, clampedVoicesPage, voicesPageSize],
  );

  // Guide Owner for 2-Stage Workspace
  const guideView = {
    columnFolder,
    editingDetailsSong,
    publishConfirmSong,
    profileModalOpen,
    mobileInspectorOpen,
  };
  const guideViewRef = useRef(guideView);
  guideViewRef.current = guideView;

  useGuideOwner({
    id: 'workspace',
    scope: activeAddress ?? 'guest',
    handles: (step) => ['W1', 'W2', 'W3', 'W4', 'K1', 'K2', 'K3', 'K4', 'K5', 'K6', 'K7'].includes(step.id),
    prepare: ({ step, bind }) => {
      const candidate =
        workspaceFamilies.map((v) => v[0])[0] ??
        state.songs.find((s) => !s.public && !s.tx_hash) ??
        state.songs[0];
      const songId = bind('song', candidate?.id);
      const song = state.songs.find((s) => s.id === songId);
      const patch: Partial<typeof guideView> = {};

      if (['W1', 'W2', 'W3', 'W4', 'K1', 'K5', 'K7'].includes(step.id)) {
        patch.columnFolder = 'all';
        setTimeout(() => scrollToWorkspaceStage('songs'), 30);
      }
      if (step.id === 'K2') {
        patch.columnFolder = 'licenses';
        setTimeout(() => scrollToWorkspaceStage('songs'), 30);
      }
      if (step.id === 'K3') {
        setLibraryMobileTab('albums');
        setTimeout(() => scrollToWorkspaceStage('library'), 30);
      }
      if (step.id === 'K4') {
        setLibraryMobileTab('voices');
        setTimeout(() => scrollToWorkspaceStage('library'), 30);
      }
      if (step.id === 'K6') patch.profileModalOpen = true;
      const privateSong = song && !song.public && !song.tx_hash;
      if (step.id === 'W2' && privateSong) patch.editingDetailsSong = song;
      if (step.id === 'W4' && song && !song.public) patch.publishConfirmSong = song;
      if (['W3', 'K5', 'K7'].includes(step.id) && song && isMobile) {
        patch.mobileInspectorOpen = true;
      }

      const view = prepareViews(
        guideView,
        () => guideViewRef.current,
        {
          columnFolder: setColumnFolder,
          editingDetailsSong: setEditingDetailsSong,
          publishConfirmSong: setPublishConfirmSong,
          profileModalOpen: setProfileModalOpen,
          mobileInspectorOpen: setMobileInspectorOpen,
        },
        patch,
      );
      const result = {
        ...view,
        canLeave: () => draftCanLeave('song-details') && draftCanLeave('profile'),
        leave: () => {
          if (draftCanLeave('song-details') && draftCanLeave('profile')) view.leave?.();
        },
      };
      if ((step.id === 'W2' && !privateSong) || (step.id === 'W4' && (!song || song.public))) {
        return {
          ...result,
          target: 'workspace.songs-heading',
          description: 'This step needs a private draft in MY SONGS.',
        };
      }
      if (['W3', 'K5', 'K7'].includes(step.id) && !song) {
        return {
          ...result,
          target: 'workspace.songs-heading',
          description: loading ? 'Your songs are loading.' : 'Generate a track in Studio to see it here.',
        };
      }
      return {
        ...result,
        entity: ['W2', 'W3', 'W4', 'K5', 'K7'].includes(step.id) ? songId : undefined,
        focus: step.id === 'W2' || step.id === 'K6' ? 'input' : undefined,
      };
    },
  });

  useEffect(
    () => () => {
      if (download.current) {
        download.current.link.remove();
        URL.revokeObjectURL(download.current.url);
      }
    },
    [],
  );

  useEffect(() => {
    if (!activeAddress && !isReconnecting) {
      store.setSongs([]);
      setState(store.getState());
      return;
    }
    const cached = activeAddress ? readSongs(activeAddress) : null;
    if (cached) store.setSongs(cached);
    let songs = store.getState().songs;
    return store.subscribe((next) => {
      setState(next);
      if (next.songs !== songs) {
        songs = next.songs;
        if (activeAddress) {
          writeSongs(songs, activeAddress);
          queryClient.setQueriesData<Song[]>(
            { queryKey: ['songs', 'creator', activeAddress] },
            (prev) => (prev === songs ? prev : songs),
          );
        }
      }
    });
  }, [activeAddress, isReconnecting, queryClient]);

  const PAGE_LIMIT = 100;
  const creatorSongsQuery = useCreatorSongs(activeAddress, PAGE_LIMIT);

  useEffect(() => {
    if (!activeAddress) {
      setLoading(false);
      setHasMoreSongs(false);
      setError(null);
      return;
    }
    if (creatorSongsQuery.data) {
      const currentSongs = store.getState().songs;
      const incoming = creatorSongsQuery.data;
      if (
        currentSongs.length <= incoming.length ||
        currentSongs.slice(0, incoming.length).some((s, i) => s.id !== incoming[i]?.id)
      ) {
        store.setSongs(incoming);
      }
      setHasMoreSongs(incoming.length >= PAGE_LIMIT);
      setLoading(false);
      setError(null);
    } else if (creatorSongsQuery.isError) {
      setError(
        creatorSongsQuery.error instanceof Error
          ? creatorSongsQuery.error.message
          : 'Could not load your songs',
      );
      setLoading(false);
    } else {
      setLoading(creatorSongsQuery.isPending);
    }
  }, [
    activeAddress,
    creatorSongsQuery.data,
    creatorSongsQuery.isError,
    creatorSongsQuery.error,
    creatorSongsQuery.isPending,
  ]);

  const handleLoadMoreSongs = async () => {
    if (!activeAddress || loadingMoreSongs || !hasMoreSongs) return;
    setLoadingMoreSongs(true);
    try {
      const offset = state.songs.length;
      const res = await api.fetch(
        `/api/songs?creator=${encodeURIComponent(activeAddress)}&limit=${PAGE_LIMIT}&offset=${offset}`,
        { userAddress: activeAddress },
      );
      const dbSongs = await res.json();
      if (!res.ok || !Array.isArray(dbSongs)) throw new Error('Could not load more songs');
      const mapped: Song[] = dbSongs.map((s: any) => ({
        ...s,
        tags: s.tags ?? [],
        album_ids: Array.isArray(s.album_ids) ? s.album_ids : [],
        public: s.public ?? false,
        image: s.image || '',
        licenses: s.licenses ?? 0,
        stream_price: Number(s.stream_price),
        license_price: Number(s.license_price),
        url: s.url ?? '',
      }));
      const existingIds = new Set(state.songs.map((s) => s.id));
      const merged = [...state.songs, ...mapped.filter((s) => !existingIds.has(s.id))];
      store.setSongs(merged);
      setHasMoreSongs(mapped.length >= PAGE_LIMIT);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not load more songs');
    } finally {
      setLoadingMoreSongs(false);
    }
  };

  // Share dialog state
  const [showShareDialog, setShowShareDialog] = useState(false);
  const [shareData, setShareData] = useState<MintShareData | null>(null);

  useEffect(() => {
    const data = getMintSuccessForShare();
    if (data) {
      setShareData(data);
      setShowShareDialog(true);
    }
  }, []);

  const handleCloseShareDialog = (open: boolean) => {
    setShowShareDialog(open);
    if (!open) {
      clearMintSuccessShare();
      setShareData(null);
    }
  };

  const handleCreateAlbum = async (e: React.FormEvent, songToAttach?: Song | null) => {
    e.preventDefault();
    if (!activeAddress || !newAlbumTitle.trim()) return;
    setCreatingAlbum(true);
    try {
      const created = await createAlbumApi(
        {
          title: newAlbumTitle.trim(),
          creator: activeAddress,
          public: false,
        },
        activeAddress,
      );
      if (songToAttach) {
        await addSongToAlbumApi(created.id, songToAttach.id, activeAddress);
        const currentIds = getSongAlbumIds(songToAttach, albums);
        const nextIds = currentIds.includes(created.id) ? currentIds : [...currentIds, created.id];
        store.updateSong(songToAttach.id, {
          album_ids: nextIds,
          album_title: created.title,
        });
        setAlbumTargetSong((prev) =>
          prev?.id === songToAttach.id
            ? { ...prev, album_ids: nextIds, album_title: created.title }
            : prev,
        );
      }
      await invalidateAlbumRelatedCaches(queryClient);
      setNewAlbumTitle('');
      toast.success(songToAttach ? `Added to "${created.title}"` : 'Created album');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not create album');
    } finally {
      setCreatingAlbum(false);
    }
  };

  const handleToggleSongInAlbum = async (album: Album, song: Song) => {
    if (!activeAddress || assigningAlbumId) return;
    setAssigningAlbumId(album.id);
    try {
      const currentIds = getSongAlbumIds(song, albums);
      const isAlreadyIn = songInAlbum(song, album);
      if (isAlreadyIn) {
        await removeSongFromAlbumApi(album.id, song.id, activeAddress);
        const nextIds = currentIds.filter((id) => id !== album.id);
        const nextPrimary = nextIds.map((id) => albumsMap.get(id)).find(Boolean) ?? null;
        store.updateSong(song.id, {
          album_ids: nextIds,
          album_title: nextPrimary?.title ?? null,
        });
        setAlbumTargetSong((prev) =>
          prev?.id === song.id
            ? { ...prev, album_ids: nextIds, album_title: nextPrimary?.title ?? null }
            : prev,
        );
        toast.success(`Removed from "${album.title}"`);
      } else {
        await addSongToAlbumApi(album.id, song.id, activeAddress);
        const nextIds = currentIds.includes(album.id) ? currentIds : [...currentIds, album.id];
        const nextPrimary = nextIds.map((id) => albumsMap.get(id)).find(Boolean) ?? album;
        store.updateSong(song.id, {
          album_ids: nextIds,
          album_title: nextPrimary.title,
        });
        setAlbumTargetSong((prev) =>
          prev?.id === song.id
            ? { ...prev, album_ids: nextIds, album_title: nextPrimary.title }
            : prev,
        );
        toast.success(`Added to "${album.title}"`);
      }
      await invalidateAlbumRelatedCaches(queryClient);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not update album');
    } finally {
      setAssigningAlbumId(null);
    }
  };

  const handleToggleAlbumPublic = async (album: Album) => {
    if (!activeAddress || togglingAlbumId === album.id) return;
    setTogglingAlbumId(album.id);
    try {
      const nextPublic = !album.public;
      await updateAlbumApi(album.id, { public: nextPublic }, activeAddress);
      await invalidateAlbumRelatedCaches(queryClient);
      toast.success(
        nextPublic ? `Album "${album.title}" is now PUBLIC` : `Album "${album.title}" is now PRIVATE`,
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not update album visibility');
    } finally {
      setTogglingAlbumId(null);
    }
  };

  const handleRemoveAlbumSong = async (albumId: string, songId: string) => {
    if (!activeAddress) return;
    try {
      await removeSongFromAlbumApi(albumId, songId, activeAddress);
      const target = state.songs.find((s) => s.id === songId);
      if (target) {
        const nextIds = getSongAlbumIds(target, albums).filter((id) => id !== albumId);
        const nextPrimary = nextIds.map((id) => albumsMap.get(id)).find(Boolean) ?? null;
        store.updateSong(songId, {
          album_ids: nextIds,
          album_title: nextPrimary?.title ?? null,
        });
      }
      await invalidateAlbumRelatedCaches(queryClient);
      toast.success('Track removed from album');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not remove track from album');
    }
  };

  const handleDeleteAlbum = async (album: Album) => {
    if (!activeAddress) return;
    try {
      await deleteAlbumApi(album.id, activeAddress);
      for (const s of state.songs) {
        if (songInAlbum(s, album)) {
          const nextIds = getSongAlbumIds(s, albums).filter((id) => id !== album.id);
          const nextPrimary = nextIds.map((id) => albumsMap.get(id)).find(Boolean) ?? null;
          store.updateSong(s.id, {
            album_ids: nextIds,
            album_title: nextPrimary?.title ?? null,
          });
        }
      }
      if (columnFolder === `album:${album.id}`) setColumnFolder('all');
      if (tracklistModalAlbumId === album.id) setTracklistModalAlbumId(null);
      await invalidateAlbumRelatedCaches(queryClient);
      toast.success(`Deleted album "${album.title}"`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not delete album');
    }
  };

  const handlePlayMyAlbum = (album: Album) => {
    const isPlayingAlb = state.isPlaying && state.activeContextId === `album:${album.id}`;
    if (isPlayingAlb) {
      void store.setPlaying(false);
      return;
    }
    const resolved = resolveAlbumSongs(album, state.songs);
    if (resolved.length === 0) {
      toast.error('Add tracks to play this album.');
      return;
    }
    void store.playCollection(resolved, `album:${album.id}`, null, {
      domain: 'album',
      id: `album:${album.id}`,
      label: album.title,
      isPrivate: resolved.every((s) => !s.public),
    });
  };

  const handleCreatePlaylist = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeAddress || !newPlaylistName.trim()) return;
    setCreatingPlaylist(true);
    try {
      await createPlaylistApi(
        {
          title: newPlaylistName.trim(),
          creator: activeAddress,
          song_ids: [],
          public: false,
        },
        activeAddress,
      );
      await queryClient.invalidateQueries({ queryKey: ['playlists'] });
      setNewPlaylistName('');
      setShowCreatePlaylistInput(false);
      toast.success('Created private playlist');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not create playlist');
    } finally {
      setCreatingPlaylist(false);
    }
  };

  const handleTogglePlaylistPublic = async (playlist: Playlist) => {
    if (!activeAddress || togglingPlaylistId === playlist.id) return;
    setTogglingPlaylistId(playlist.id);
    try {
      const nextPublic = !playlist.public;
      await updatePlaylistApi(playlist.id, { public: nextPublic }, activeAddress);
      await queryClient.invalidateQueries({ queryKey: ['playlists'] });
      toast.success(
        nextPublic
          ? `Playlist "${playlist.title}" is now PUBLIC`
          : `Playlist "${playlist.title}" is now PRIVATE`,
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not update playlist visibility');
    } finally {
      setTogglingPlaylistId(null);
    }
  };

  const handleRemovePlaylistSong = async (playlistId: string, songId: string) => {
    if (!activeAddress) return;
    try {
      await removeSongFromPlaylistApi(playlistId, songId, activeAddress);
      await queryClient.invalidateQueries({ queryKey: ['playlists'] });
      toast.success('Track removed from playlist');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not remove track');
    }
  };

  const handleDeletePlaylist = async (playlist: Playlist) => {
    if (!activeAddress) return;
    try {
      await deletePlaylistApi(playlist.id, activeAddress);
      if (tracklistModalPlaylistId === playlist.id) setTracklistModalPlaylistId(null);
      await queryClient.invalidateQueries({ queryKey: ['playlists'] });
      toast.success(`Deleted playlist "${playlist.title}"`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not delete playlist');
    }
  };

  const handlePlayMyPlaylist = (playlist: Playlist) => {
    const isPlayingPl =
      state.isPlaying &&
      (state.activePlaylistId === playlist.id ||
        state.activeContextId === `playlist:${playlist.id}`);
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

  const resolveVoiceAudioUrl = (voice: Voice): string => {
    if (voice.sample_url && voice.sample_url.trim() !== '') return voice.sample_url.trim();
    const metaSourceUrl =
      typeof voice.metadata?.source_url === 'string' ? voice.metadata.source_url.trim() : '';
    if (metaSourceUrl) return metaSourceUrl;
    const sourceSongId =
      typeof voice.metadata?.source_song_id === 'string' ? voice.metadata.source_song_id.trim() : '';
    if (sourceSongId) {
      const sourceSong = allKnownSongsById.get(sourceSongId);
      if (sourceSong?.url) return sourceSong.url;
    }
    return '';
  };

  const handlePlayVoice = async (voice: Voice) => {
    const voiceUrl = resolveVoiceAudioUrl(voice);
    if (!voiceUrl) {
      toast.error('No audio sample available for this voice yet.');
      return;
    }
    const voiceSongId = `voice:${voice.id}`;
    if (state.isPlaying && state.activeSong?.id === voiceSongId) {
      await store.setPlaying(false);
      return;
    }
    if (!state.isPlaying && state.activeSong?.id === voiceSongId) {
      await store.setPlaying(true);
      return;
    }
    setLoadingVoiceId(voice.id);
    try {
      const sourceSongId =
        typeof voice.metadata?.source_song_id === 'string'
          ? voice.metadata.source_song_id.trim()
          : '';
      const sourceSong = sourceSongId ? allKnownSongsById.get(sourceSongId) : undefined;
      const onsetSec = await detectAudioOnsetSec(voiceUrl);
      const voiceSong: Song = {
        id: voiceSongId,
        title: voice.name,
        creator: activeAddress || voice.creator,
        url: voiceUrl,
        image: sourceSong?.image || '',
        tags: ['VOICE'],
        public: false,
        duration: sourceSong?.duration || 0,
        licenses: 0,
        stream_price: 0,
        license_price: 0,
      };
      store.setActiveSong(voiceSong, [voiceSong], null, `voice:${voice.id}`, true, {
        domain: 'workspace',
        id: `voice:${voice.id}`,
        label: `Voice · ${voice.name}`,
        isPrivate: true,
      });
      if (onsetSec > 0.25) {
        store.setPlayhead(onsetSec);
      }
      await store.setPlaying(true);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not play voice sample');
    } finally {
      setLoadingVoiceId(null);
    }
  };

  const handleDownload = async (song: Song) => {
    if (downloading) return;
    if (!song.url) {
      toast.error('No audio file available for this song.');
      return;
    }
    setDownloading(song.id);
    try {
      const res = await fetch(song.url);
      if (!res.ok) throw new Error('Could not download the audio');
      const blob = await res.blob();
      const ext = inferAudioExtension(res.headers.get('content-type') || blob.type, song.url);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${song.title.replace(/\s+/g, '_').toLowerCase()}.${ext}`;
      if (download.current) {
        download.current.link.remove();
        URL.revokeObjectURL(download.current.url);
      }
      download.current = { link: a, url };
      document.body.appendChild(a);
      a.click();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not download the audio');
    } finally {
      setDownloading(null);
    }
  };

  const handleDelete = async (id: string) => {
    try {
      const response = await api.fetch(`/api/songs/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
      if (!response.ok) throw new Error('Could not delete the song');
      store.deleteSong(id);
      setMobileInspectorOpen(false);
      await invalidateAlbumRelatedCaches(queryClient);
      toast.success('Song deleted');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not delete the song');
    }
  };

  const buildEntryProps = (entry: WorkspaceTrackEntry) => {
    const { key, song, versions, isRemixLicensed, isPublished, trackIndex } = entry;
    const isPlayingThis = state.isPlaying && state.activeSong?.id === song.id;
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

    return {
      song,
      versions,
      albumTitle: summary.label,
      albumCover,
      trackIndex,
      isSelected: inspectedEntry?.key === key,
      isPublished,
      isPlayingThis,
      creatorHandle: nickname?.trim() || activeAddress || song.creator,
      onSelectRow: () => {
        setInspectedKey(key);
        if (isMobile) setMobileInspectorOpen(true);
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
        setSelected((current) => ({ ...current, [famKey]: v.id }));
        if (versions.some((item) => item.id === state.activeSong?.id)) {
          store.setActiveSong(v, undefined, null, ctxId);
        }
      },
      onAddToAlbum: isRemixLicensed
        ? undefined
        : (s: Song) => {
          setMobileInspectorOpen(false);
          setAlbumTargetSong(s);
        },
      onEditDetails:
        isRemixLicensed || isPublished
          ? undefined
          : (s: Song) => {
            setMobileInspectorOpen(false);
            setEditingDetailsSong(s);
          },
      onEditInStudio: (s: Song) => {
        setMobileInspectorOpen(false);
        onEditSong(s);
      },
      onDirectVideo: isRemixLicensed
        ? undefined
        : (s: Song) => {
          setMobileInspectorOpen(false);
          onDirectVideo(s);
        },
      onShare: isPublished
        ? (s: Song) => {
          setMobileInspectorOpen(false);
          setShareData(
            songToShareData(s, nickname?.trim() || activeAddress || s.creator, false, albumCover),
          );
          setShowShareDialog(true);
        }
        : undefined,
      onDownload: handleDownload,
      onDelete: isRemixLicensed ? undefined : handleDelete,
      onPublishClick:
        isRemixLicensed || isPublished
          ? undefined
          : (s: Song) => {
            setMobileInspectorOpen(false);
            setPublishConfirmSong(s);
          },
      onCheckOriginality: isRemixLicensed
        ? undefined
        : (s: Song) => {
          setMobileInspectorOpen(false);
          setCheckReportSong(s);
        },
      publicPending: Boolean(publicPending),
      isRemixLicensed,
    };
  };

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

  const activeSongForAlbumModal = useMemo(() => {
    if (!albumTargetSong) return null;
    return state.songs.find((s) => s.id === albumTargetSong.id) ?? albumTargetSong;
  }, [albumTargetSong, state.songs]);

  const modalAlbum = useMemo(
    () => (tracklistModalAlbumId ? albumsMap.get(tracklistModalAlbumId) ?? null : null),
    [tracklistModalAlbumId, albumsMap],
  );
  const modalAlbumSongs = useMemo(
    () => (modalAlbum ? resolveAlbumSongs(modalAlbum, state.songs) : []),
    [modalAlbum, state.songs],
  );

  const modalPlaylist = useMemo(() => {
    if (!tracklistModalPlaylistId || tracklistModalPlaylistId === 'liked-tracks') return null;
    return myPlaylists.find((p) => p.id === tracklistModalPlaylistId) ?? null;
  }, [tracklistModalPlaylistId, myPlaylists]);

  const modalPlaylistSongs = useMemo(() => {
    if (tracklistModalPlaylistId === 'liked-tracks') return likedSongs;
    if (!modalPlaylist) return [];
    return (modalPlaylist.song_ids || [])
      .map((id) => allKnownSongsById.get(id))
      .filter((s): s is Song => Boolean(s));
  }, [tracklistModalPlaylistId, likedSongs, modalPlaylist, allKnownSongsById]);

  const hasAnyWorkspaceContent =
    workspaceFamilies.length > 0 || totalLicensesCount > 0 || albums.length > 0;

  return (
    <div className={`profile-container ${className}`.trim()}>
      {/* Page Header + 2-Stage Workspace Indicator Pills */}
      <div className="profile-header">
        <div className="profile-header-left">
          <div className="profile-title-cluster">
            <Glitch text="WORKSPACE" className="profile-title-text" />
          </div>
          <div className="profile-subtitle">DRAFTS, LICENSES &amp; LIBRARY</div>
        </div>

        <nav className="market-stage-nav workspace-stage-nav" aria-label="Workspace stages">
          <button
            type="button"
            className={`market-stage-pill ${workspaceStage === 'songs' ? 'active' : ''}`}
            onClick={() => scrollToWorkspaceStage('songs')}
            aria-label={`01 Songs (${workspaceFamilies.length + totalLicensesCount})`}
          >
            <span className="market-stage-num">01</span>
            <Lock size={11} className="market-stage-icon" />
            <span className="market-stage-label">SONGS</span>
            <span className="workspace-stage-pill-count">
              {workspaceFamilies.length + totalLicensesCount}
            </span>
          </button>
          <button
            type="button"
            className={`market-stage-pill ${workspaceStage === 'library' ? 'active' : ''}`}
            onClick={() => scrollToWorkspaceStage('library')}
            aria-label={`02 Library (${albums.length + myPlaylists.length + voices.length})`}
          >
            <span className="market-stage-num">02</span>
            <Layers size={11} className="market-stage-icon" />
            <span className="market-stage-label">LIBRARY</span>
            <span className="workspace-stage-pill-count">
              {albums.length + myPlaylists.length + voices.length}
            </span>
          </button>
        </nav>
      </div>

      {/* Creator Identity Card (Single Public Profile Preview Trigger) */}
      {activeAddress ? (
        <div className="profile-profile-bar">
          <CreatorProfileCard
            variant="profile"
            address={activeAddress}
            songs={publishedSongsList}
            nickname={nickname}
            avatar={avatar}
            bio={bio}
            banner={banner}
            socials={socials}
            onEdit={() => setProfileModalOpen(true)}
            onPreview={() => {
              const handle = sanitizedNickname || activeAddress;
              if (handle) navigateToCreator(handle);
            }}
          />
        </div>
      ) : (
        <div className="profile-profile-card">
          <div className="profile-profile-left">
            <div className="profile-profile-avatar-placeholder">
              <User size={20} />
            </div>
            <div className="profile-profile-details">
              <div className="profile-profile-nickname-row">
                <span className="profile-profile-nickname">
                  {isReconnecting ? 'RECONNECTING…' : 'CONNECT YOUR ACCOUNT'}
                </span>
              </div>
              <p className="profile-profile-bio">
                Sign in with Google, Email, Passkey, or Wallet to customize your creator profile and manage your drafts, licenses, albums, and voices.
              </p>
            </div>
          </div>
          {!isReconnecting && (
            <div className="profile-profile-stats">
              <Button
                variant="primary"
                size="sm"
                onClick={() => void openGate({ steps: ['login'], force: true })}
              >
                SIGN IN
              </Button>
            </div>
          )}
        </div>
      )}

      {/* 2-Stage Vertical Snap-Deck */}
      <div
        ref={workspaceDeckRef}
        className="workspace-snap-deck"
        data-guide="profile-sections"
        onScroll={handleWorkspaceDeckScroll}
      >
        {/* STAGE 01: 01 SONGS — Unified 3-Pane Columns (COLLECTIONS | TRACKS | INSPECTOR) */}
        <section
          ref={stageSongsRef}
          className="workspace-snap-stage"
          data-stage="songs"
          aria-label="My Songs"
        >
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
                  {/* Expandable Search */}
                  <div
                    className={`profile-header-search ${mobileSearchOpen || Boolean(songSearch) ? 'expanded' : ''}`}
                  >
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

                  {/* Mobile Collection Sheet Trigger (with visible label!) */}
                  <div className="market-view-select-wrap profile-mobile-col-filter">
                    <button
                      ref={columnFolderRef}
                      type="button"
                      className={`profile-header-trigger ${columnFolderDropdownOpen ? 'open' : ''}`}
                      onClick={() => {
                        setSortDropdownOpen(false);
                        setColumnFolderDropdownOpen((prev) => !prev);
                      }}
                      aria-haspopup="listbox"
                      aria-expanded={columnFolderDropdownOpen}
                      aria-label="Filter collection folder"
                    >
                      {columnFolder === 'all' ? (
                        <Folder size={12} />
                      ) : columnFolder === 'multi' ? (
                        <GitBranch size={12} />
                      ) : columnFolder === 'unassigned' ? (
                        <Music size={12} />
                      ) : columnFolder === 'licenses' ? (
                        <KeyRound size={12} />
                      ) : (
                        <Disc3 size={12} />
                      )}
                      <span className="profile-dropdown-label">{activeFolderLabel}</span>
                      <ChevronDown size={11} className="market-popover-chevron" />
                    </button>

                    <Popover
                      open={columnFolderDropdownOpen}
                      onClose={() => setColumnFolderDropdownOpen(false)}
                      anchorRef={columnFolderRef}
                      placement="bottom"
                      align="start"
                      mobileSheet
                      sheetTitle="COLLECTIONS"
                      className="market-popover-menu profile-header-popover"
                      role="listbox"
                      ariaLabel="Filter collection folder"
                    >
                      <div className="market-popover-list">
                        <button
                          type="button"
                          role="option"
                          aria-selected={columnFolder === 'all'}
                          className={`market-popover-option ${columnFolder === 'all' ? 'selected' : ''}`}
                          onClick={() => {
                            setColumnFolder('all');
                            setColumnFolderDropdownOpen(false);
                          }}
                        >
                          <Folder size={12} />
                          <span>ALL DRAFTS ({workspaceFamilies.length})</span>
                        </button>
                        <button
                          type="button"
                          role="option"
                          aria-selected={columnFolder === 'unassigned'}
                          className={`market-popover-option ${columnFolder === 'unassigned' ? 'selected' : ''}`}
                          onClick={() => {
                            setColumnFolder('unassigned');
                            setColumnFolderDropdownOpen(false);
                          }}
                        >
                          <Music size={12} />
                          <span>UNASSIGNED ({unassignedCount})</span>
                        </button>
                        <button
                          type="button"
                          role="option"
                          aria-selected={columnFolder === 'multi'}
                          className={`market-popover-option ${columnFolder === 'multi' ? 'selected' : ''}`}
                          onClick={() => {
                            setColumnFolder('multi');
                            setColumnFolderDropdownOpen(false);
                          }}
                        >
                          <GitBranch size={12} />
                          <span>MULTI-VERSION ({multiVersionCount})</span>
                        </button>
                        <button
                          type="button"
                          role="option"
                          aria-selected={columnFolder === 'licenses'}
                          className={`market-popover-option ${columnFolder === 'licenses' ? 'selected' : ''}`}
                          onClick={() => {
                            setColumnFolder('licenses');
                            setColumnFolderDropdownOpen(false);
                          }}
                        >
                          <KeyRound size={12} />
                          <span>LICENSES ({totalLicensesCount})</span>
                        </button>
                        {albums.length > 0 && <hr className="profile-menu-divider" />}
                        {albums.map((alb) => {
                          const folderKey = `album:${alb.id}`;
                          const count = resolveAlbumSongs(alb, state.songs).length;
                          return (
                            <button
                              key={alb.id}
                              type="button"
                              role="option"
                              aria-selected={columnFolder === folderKey}
                              className={`market-popover-option ${columnFolder === folderKey ? 'selected' : ''}`}
                              onClick={() => {
                                setColumnFolder(folderKey);
                                setColumnFolderDropdownOpen(false);
                              }}
                            >
                              <Disc3 size={12} />
                              <span>
                                {alb.title} ({count})
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </Popover>
                  </div>

                  {/* Sort Dropdown */}
                  {!columnFolder.startsWith('album:') && (
                    <div className="market-view-select-wrap">
                      <button
                        ref={sortDropdownRef}
                        type="button"
                        className={`profile-header-trigger ${sortDropdownOpen ? 'open' : ''}`}
                        onClick={() => {
                          setColumnFolderDropdownOpen(false);
                          setSortDropdownOpen((prev) => !prev);
                        }}
                        aria-haspopup="listbox"
                        aria-expanded={sortDropdownOpen}
                        aria-label="Sort tracks"
                      >
                        {songSort === 'date' ? (
                          <Calendar size={11} />
                        ) : songSort === 'added' ? (
                          <Sparkles size={11} />
                        ) : songSort === 'edits' ? (
                          <GitBranch size={11} />
                        ) : (
                          <Clock size={11} />
                        )}
                        <span className="profile-dropdown-label">
                          {songSort === 'date'
                            ? 'BY DATE'
                            : songSort === 'added'
                              ? 'ADDED'
                              : songSort === 'edits'
                                ? 'EDITS'
                                : 'RECENT'}
                        </span>
                        <ChevronDown size={11} className="market-popover-chevron" />
                      </button>

                      <Popover
                        open={sortDropdownOpen}
                        onClose={() => setSortDropdownOpen(false)}
                        anchorRef={sortDropdownRef}
                        placement="bottom"
                        align="end"
                        mobileSheet
                        sheetTitle="SORT TRACKS"
                        className="market-popover-menu profile-header-popover"
                        role="listbox"
                        ariaLabel="Sort tracks"
                      >
                        <div className="market-popover-list">
                          <button
                            type="button"
                            role="option"
                            aria-selected={songSort === 'recent'}
                            className={`market-popover-option ${songSort === 'recent' ? 'selected' : ''}`}
                            onClick={() => {
                              setSongSort('recent');
                              setSortDropdownOpen(false);
                            }}
                          >
                            <Clock size={12} />
                            <span>RECENT</span>
                          </button>
                          <button
                            type="button"
                            role="option"
                            aria-selected={songSort === 'date'}
                            className={`market-popover-option ${songSort === 'date' ? 'selected' : ''}`}
                            onClick={() => {
                              setSongSort('date');
                              setSortDropdownOpen(false);
                            }}
                          >
                            <Calendar size={12} />
                            <span>BY DATE</span>
                          </button>
                          <button
                            type="button"
                            role="option"
                            aria-selected={songSort === 'added'}
                            className={`market-popover-option ${songSort === 'added' ? 'selected' : ''}`}
                            onClick={() => {
                              setSongSort('added');
                              setSortDropdownOpen(false);
                            }}
                          >
                            <Sparkles size={12} />
                            <span>ADDED</span>
                          </button>
                          <button
                            type="button"
                            role="option"
                            aria-selected={songSort === 'edits'}
                            className={`market-popover-option ${songSort === 'edits' ? 'selected' : ''}`}
                            onClick={() => {
                              setSongSort('edits');
                              setSortDropdownOpen(false);
                            }}
                          >
                            <GitBranch size={12} />
                            <span>EDITS</span>
                          </button>
                        </div>
                      </Popover>
                    </div>
                  )}
                </div>
              )}
            </div>

            <div className="profile-section-body workspace-stage-content">
              {error && originalSongs.length > 0 && (
                <div className="alert alert-error" role="alert">
                  {error}
                </div>
              )}
              {(publicSongsError || licensed.error) && columnFolder === 'licenses' && (
                <div className="alert alert-error" role="alert">
                  {(publicSongsError || licensed.error)?.message}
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
                          ? publishedSongsList.length > 0
                            ? 'ALL TRACKS PUBLISHED'
                            : 'NO DRAFTS YET'
                          : 'LOGIN OR CONNECT YOUR WALLET'}
                  </span>
                  <span className="profile-empty-desc">
                    {error ??
                      (loading || isReconnecting
                        ? 'Loading your workspace…'
                        : activeAddress
                          ? publishedSongsList.length > 0
                            ? 'View your published releases and royalties in Dashboard.'
                            : 'Create a track in Studio to start organizing your private workspace.'
                          : 'Connect your account to access your private drafts.')}
                  </span>
                  {publishedSongsList.length > 0 && onNavigate && (
                    <Button
                      variant="secondary"
                      size="xs"
                      onClick={() => onNavigate('dashboard')}
                    >
                      <BarChart3 size={11} />
                      <span>OPEN DASHBOARD ({publishedSongsList.length})</span>
                    </Button>
                  )}
                </div>
              ) : (
                /* Unified 3-Pane Columns Browser (COLLECTIONS | TRACKS | INSPECTOR) */
                <div className="finder-columns-browser">
                  {/* Column 1: COLLECTIONS */}
                  <div className="finder-col-pane finder-col-folders">
                    <div className="finder-col-header">COLLECTIONS</div>
                    <div className="finder-col-smart-folders">
                      <button
                        type="button"
                        className={`finder-col-item ${columnFolder === 'all' ? 'selected' : ''}`}
                        onClick={() => setColumnFolder('all')}
                      >
                        <Folder size={13} />
                        <span className="finder-col-title">All Drafts</span>
                        <span className="finder-col-versions-pill">{workspaceFamilies.length}</span>
                      </button>
                      <button
                        type="button"
                        className={`finder-col-item ${columnFolder === 'unassigned' ? 'selected' : ''}`}
                        onClick={() => setColumnFolder('unassigned')}
                      >
                        <Music size={13} />
                        <span className="finder-col-title">Unassigned</span>
                        <span className="finder-col-versions-pill">{unassignedCount}</span>
                      </button>
                      <button
                        type="button"
                        className={`finder-col-item ${columnFolder === 'multi' ? 'selected' : ''}`}
                        onClick={() => setColumnFolder('multi')}
                      >
                        <GitBranch size={13} />
                        <span className="finder-col-title">Multi-Version</span>
                        <span className="finder-col-versions-pill">{multiVersionCount}</span>
                      </button>
                      <button
                        type="button"
                        data-guide="workspace.licenses-folder"
                        className={`finder-col-item ${columnFolder === 'licenses' ? 'selected' : ''}`}
                        onClick={() => setColumnFolder('licenses')}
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
                          {folderAlbumsTotalPages > 1 && (
                            <div className="market-page-stepper">
                              <button
                                type="button"
                                className="market-stepper-btn"
                                disabled={clampedFolderAlbumsPage <= 0}
                                onClick={() => setFolderAlbumsPage((p) => Math.max(0, p - 1))}
                                aria-label="Previous albums"
                              >
                                <ChevronLeft size={11} />
                              </button>
                              <span className="market-stepper-label">
                                {clampedFolderAlbumsPage + 1}/{folderAlbumsTotalPages}
                              </span>
                              <button
                                type="button"
                                className="market-stepper-btn"
                                disabled={clampedFolderAlbumsPage >= folderAlbumsTotalPages - 1}
                                onClick={() =>
                                  setFolderAlbumsPage((p) =>
                                    Math.min(folderAlbumsTotalPages - 1, p + 1),
                                  )
                                }
                                aria-label="Next albums"
                              >
                                <ChevronRight size={11} />
                              </button>
                            </div>
                          )}
                        </div>
                        <div ref={foldersAlbumsRef} className="finder-col-albums-list">
                          {visibleFolderAlbums.map((alb) => {
                            const folderKey = `album:${alb.id}`;
                            const count = resolveAlbumSongs(alb, state.songs).length;
                            return (
                              <button
                                key={alb.id}
                                type="button"
                                className={`finder-col-item ${columnFolder === folderKey ? 'selected' : ''}`}
                                onClick={() => setColumnFolder(folderKey)}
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

                  {/* Column 2: Paginated TRACKS (zero vertical scrollbar) */}
                  <div className="finder-col-pane finder-col-tracks">
                    <div className="finder-col-header">
                      <span>
                        {columnFolder.startsWith('album:')
                          ? `${activeFolderLabel} (${activeFolderEntries.length})`
                          : `TRACKS (${activeFolderEntries.length})`}
                      </span>
                      <div className="finder-col-header-right">
                        {hasMoreSongs && (
                          <button
                            type="button"
                            className="finder-col-load-more-btn"
                            onClick={() => void handleLoadMoreSongs()}
                            disabled={loadingMoreSongs}
                          >
                            {loadingMoreSongs ? '…' : '+ MORE'}
                          </button>
                        )}
                        {tracksTotalPages > 1 && (
                          <div className="market-page-stepper">
                            <button
                              type="button"
                              className="market-stepper-btn"
                              disabled={clampedTracksPage <= 0}
                              onClick={() => setTracksPage((p) => Math.max(0, p - 1))}
                              aria-label="Previous tracks page"
                            >
                              <ChevronLeft size={11} />
                            </button>
                            <span className="market-stepper-label">
                              {clampedTracksPage + 1}/{tracksTotalPages}
                            </span>
                            <button
                              type="button"
                              className="market-stepper-btn"
                              disabled={clampedTracksPage >= tracksTotalPages - 1}
                              onClick={() =>
                                setTracksPage((p) => Math.min(tracksTotalPages - 1, p + 1))
                              }
                              aria-label="Next tracks page"
                            >
                              <ChevronRight size={11} />
                            </button>
                          </div>
                        )}
                      </div>
                    </div>

                    <div ref={tracksListRef} className="finder-col-tracks-list">
                      {activeFolderEntries.length === 0 ? (
                        <div className="finder-col-empty">
                          {columnFolder === 'licenses'
                            ? licensed.loading
                              ? 'Loading licenses…'
                              : 'No licensed tracks yet'
                            : columnFolder.startsWith('album:')
                              ? 'No tracks in this album yet'
                              : 'No matching tracks'}
                        </div>
                      ) : (
                        visibleTrackEntries.map((entry) => (
                          <Draft key={entry.key} {...buildEntryProps(entry)} />
                        ))
                      )}
                    </div>

                    {/* Mobile / Compact Bottom Stepper when paginated */}
                    {(tracksTotalPages > 1 || hasMoreSongs) && (
                      <div className="finder-col-mobile-pager">
                        {hasMoreSongs && (
                          <Button
                            variant="ghost"
                            size="xs"
                            onClick={() => void handleLoadMoreSongs()}
                            disabled={loadingMoreSongs}
                          >
                            {loadingMoreSongs ? 'LOADING…' : 'LOAD MORE'}
                          </Button>
                        )}
                        {tracksTotalPages > 1 && (
                          <div className="market-page-stepper">
                            <button
                              type="button"
                              className="market-stepper-btn"
                              disabled={clampedTracksPage <= 0}
                              onClick={() => setTracksPage((p) => Math.max(0, p - 1))}
                              aria-label="Previous tracks page"
                            >
                              <ChevronLeft size={12} />
                            </button>
                            <span className="market-stepper-label">
                              {clampedTracksPage + 1}/{tracksTotalPages}
                            </span>
                            <button
                              type="button"
                              className="market-stepper-btn"
                              disabled={clampedTracksPage >= tracksTotalPages - 1}
                              onClick={() =>
                                setTracksPage((p) => Math.min(tracksTotalPages - 1, p + 1))
                              }
                              aria-label="Next tracks page"
                            >
                              <ChevronRight size={12} />
                            </button>
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Column 3: Compact Desktop INSPECTOR */}
                  <div className="finder-col-pane finder-inspector-pane">
                    <div className="finder-col-header">INSPECTOR</div>
                    {!inspectedEntry ? (
                      <div className="finder-col-empty">Select a track to inspect</div>
                    ) : (
                      <div className="finder-inspector-body">
                        <DraftInspector {...buildEntryProps(inspectedEntry)} />
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>

            <button
              type="button"
              className="market-stage-peek-cue"
              onClick={() => scrollToWorkspaceStage('library')}
            >
              <span className="market-stage-peek-num">02 //</span>
              <span className="market-stage-peek-label">
                LIBRARY ({albums.length + myPlaylists.length + voices.length})
              </span>
              <ChevronDown size={11} />
            </button>
          </div>
        </section>

        {/* STAGE 02: 02 LIBRARY (Paginated Albums | Playlists | Voices + Modal Tracklists) */}
        <section
          ref={stageLibraryRef}
          className="workspace-snap-stage"
          data-stage="library"
          aria-label="Library and Voices"
        >
          <div className="profile-section workspace-stage-panel workspace-library-stage">
            <div className="board-section-separator workspace-stage-header">
              <div className="board-section-left">
                <span className="market-stage-num">02</span>
                <Layers size={12} />
                <span className="profile-section-title">LIBRARY</span>
                <span className="board-section-badge">
                  {albums.length + myPlaylists.length + voices.length}
                </span>
              </div>

              {/* Mobile Sub-Tab Switcher with Always-Visible Concise Labels */}
              <div
                className="market-pulse-mobile-tabs workspace-library-mobile-tabs"
                role="tablist"
                aria-label="Library sections"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={libraryMobileTab === 'albums'}
                  aria-label={`Albums (${albums.length})`}
                  className={`market-pulse-mobile-tab ${libraryMobileTab === 'albums' ? 'active' : ''}`}
                  onClick={() => setLibraryMobileTab('albums')}
                >
                  <Disc3 size={11} />
                  <span className="workspace-library-tab-label">ALBUMS</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={libraryMobileTab === 'playlists'}
                  aria-label={`Playlists (${myPlaylists.length})`}
                  className={`market-pulse-mobile-tab ${libraryMobileTab === 'playlists' ? 'active' : ''}`}
                  onClick={() => setLibraryMobileTab('playlists')}
                >
                  <ListMusic size={11} />
                  <span className="workspace-library-tab-label">PLAYLISTS</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={libraryMobileTab === 'voices'}
                  aria-label={`Voices (${voices.length})`}
                  className={`market-pulse-mobile-tab ${libraryMobileTab === 'voices' ? 'active' : ''}`}
                  onClick={() => setLibraryMobileTab('voices')}
                >
                  <Mic2 size={11} />
                  <span className="workspace-library-tab-label">VOICES</span>
                </button>
              </div>
            </div>

            <div className="workspace-library-rack">
              {/* COLUMN 1: MY ALBUMS */}
              <div
                className={`workspace-rack-col ${libraryMobileTab === 'albums' ? 'mobile-active' : ''}`}
              >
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
                          onClick={() => {
                            setEditingAlbum(null);
                            setAlbumStudioOpen(true);
                          }}
                          aria-label="New album"
                        >
                          <Plus size={12} />
                        </button>
                      </Tooltip>
                    )}
                    {albumsTotalPages > 1 && (
                      <div className="market-page-stepper">
                        <button
                          type="button"
                          className="market-stepper-btn"
                          disabled={clampedAlbumsPage <= 0}
                          onClick={() => setAlbumsPage((p) => Math.max(0, p - 1))}
                          aria-label="Previous albums page"
                        >
                          <ChevronLeft size={12} />
                        </button>
                        <span className="market-stepper-label">
                          {clampedAlbumsPage + 1}/{albumsTotalPages}
                        </span>
                        <button
                          type="button"
                          className="market-stepper-btn"
                          disabled={clampedAlbumsPage >= albumsTotalPages - 1}
                          onClick={() =>
                            setAlbumsPage((p) => Math.min(albumsTotalPages - 1, p + 1))
                          }
                          aria-label="Next albums page"
                        >
                          <ChevronRight size={12} />
                        </button>
                      </div>
                    )}
                  </div>
                </div>

                <div ref={albumsRackRef} className="workspace-rack-body">
                  {loadingAlbums ? (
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
                        <Button
                          variant="secondary"
                          size="xs"
                          onClick={() => {
                            setEditingAlbum(null);
                            setAlbumStudioOpen(true);
                          }}
                        >
                          <Plus size={11} />
                          <span>NEW ALBUM</span>
                        </Button>
                      )}
                    </div>
                  ) : (
                    <div className="market-grid workspace-rack-grid">
                      {visibleAlbums.map((album) => {
                        const resolvedSongs = resolveAlbumSongs(album, state.songs);
                        const cover =
                          album.cover && album.cover.trim() !== ''
                            ? album.cover
                            : resolvedSongs[0]?.image || '';
                        const isPlayingAlb =
                          state.isPlaying && state.activeContextId === `album:${album.id}`;
                        const isToggling = togglingAlbumId === album.id;
                        const galleryCount = Array.isArray(album.gallery)
                          ? album.gallery.length
                          : 0;

                        return (
                          <div key={album.id} className="market-collection-card">
                            <div
                              className={`market-collection-media ${!cover ? 'is-logo' : ''}`}
                              onClick={() => setTracklistModalAlbumId(album.id)}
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
                                    void handleToggleAlbumPublic(album);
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
                                    setEditingAlbum(album);
                                    setAlbumStudioOpen(true);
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
                                    setConfirmDeleteAlbum(album);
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
                                  handlePlayMyAlbum(album);
                                }}
                                aria-label={
                                  isPlayingAlb ? `Pause ${album.title}` : `Play ${album.title}`
                                }
                              >
                                {isPlayingAlb ? <Pause size={14} /> : <Play size={14} />}
                              </button>
                            </div>

                            <div className="market-collection-body">
                              <button
                                type="button"
                                className="profile-album-expand-btn"
                                onClick={() => setTracklistModalAlbumId(album.id)}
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

              {/* COLUMN 2: MY PLAYLISTS */}
              <div
                className={`workspace-rack-col ${libraryMobileTab === 'playlists' ? 'mobile-active' : ''}`}
              >
                <div className="workspace-rack-header">
                  <div className="workspace-rack-title">
                    <ListMusic size={12} />
                    <span>MY PLAYLISTS</span>
                    <span className="board-section-badge">{myPlaylists.length}</span>
                  </div>

                  <div
                    className="profile-header-controls"
                    onClick={(e) => e.stopPropagation()}
                    onKeyDown={(e) => e.stopPropagation()}
                  >
                    {activeAddress && (
                      <>
                        {showCreatePlaylistInput ? (
                          <form
                            className="profile-header-inline-create"
                            onSubmit={handleCreatePlaylist}
                          >
                            <input
                              type="text"
                              className="profile-header-search-input"
                              placeholder="Playlist title..."
                              value={newPlaylistName}
                              onChange={(e) => setNewPlaylistName(e.target.value)}
                              maxLength={80}
                              autoFocus
                            />
                            <button
                              type="submit"
                              className="profile-header-icon-btn primary"
                              disabled={creatingPlaylist || !newPlaylistName.trim()}
                              aria-label="Create playlist"
                            >
                              <Check size={12} />
                            </button>
                            <button
                              type="button"
                              className="profile-header-icon-btn"
                              onClick={() => {
                                setShowCreatePlaylistInput(false);
                                setNewPlaylistName('');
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
                              onClick={() => setShowCreatePlaylistInput(true)}
                              aria-label="New playlist"
                            >
                              <Plus size={12} />
                            </button>
                          </Tooltip>
                        )}
                      </>
                    )}

                    {myPlaylistTotalPages > 1 && (
                      <div className="market-page-stepper">
                        <button
                          type="button"
                          className="market-stepper-btn"
                          disabled={clampedMyPlaylistPage <= 0}
                          onClick={() => setMyPlaylistPage((p) => Math.max(0, p - 1))}
                          aria-label="Previous playlists page"
                        >
                          <ChevronLeft size={12} />
                        </button>
                        <span className="market-stepper-label">
                          {clampedMyPlaylistPage + 1}/{myPlaylistTotalPages}
                        </span>
                        <button
                          type="button"
                          className="market-stepper-btn"
                          disabled={clampedMyPlaylistPage >= myPlaylistTotalPages - 1}
                          onClick={() =>
                            setMyPlaylistPage((p) => Math.min(myPlaylistTotalPages - 1, p + 1))
                          }
                          aria-label="Next playlists page"
                        >
                          <ChevronRight size={12} />
                        </button>
                      </div>
                    )}
                  </div>
                </div>

                <div ref={playlistsRackRef} className="workspace-rack-body">
                  <div className="market-playlists-crate-grid">
                    {/* Pinned Top: LIKED TRACKS */}
                    <div className="profile-liked-crate-wrap">
                      <div
                        className={`market-liked-crate ${state.isPlaying && state.activeContextId === 'liked-crate' && !state.activePlaylistId ? 'is-playing' : ''}`}
                      >
                        <button
                          type="button"
                          className="market-liked-crate-hit"
                          onClick={() => setTracklistModalPlaylistId('liked-tracks')}
                        >
                          <div className="market-liked-crate-icon">
                            <Heart size={18} fill="currentColor" />
                          </div>
                          <div className="market-liked-crate-info">
                            <span className="market-liked-crate-title">LIKED TRACKS</span>
                            <span className="market-liked-crate-meta">
                              {likedSongs.length} SAVED
                            </span>
                          </div>
                        </button>
                        <button
                          type="button"
                          className={`market-collection-play-btn ${state.isPlaying && state.activeContextId === 'liked-crate' && !state.activePlaylistId ? 'playing' : ''}`}
                          disabled={likedSongs.length === 0}
                          onClick={() => {
                            const isPlayingLiked =
                              state.isPlaying &&
                              state.activeContextId === 'liked-crate' &&
                              !state.activePlaylistId;
                            if (isPlayingLiked) {
                              void store.setPlaying(false);
                            } else if (likedSongs.length > 0) {
                              void store.playCollection(likedSongs, 'liked-crate', null);
                            }
                          }}
                          aria-label="Play Liked Tracks"
                        >
                          {state.isPlaying &&
                            state.activeContextId === 'liked-crate' &&
                            !state.activePlaylistId ? (
                            <Pause size={13} />
                          ) : (
                            <Play size={13} />
                          )}
                        </button>
                      </div>
                    </div>

                    {loadingPlaylists ? (
                      <div className="profile-empty">
                        <span className="profile-empty-title">LOADING…</span>
                      </div>
                    ) : visibleMyPlaylists.length === 0 ? (
                      <div className="profile-empty">
                        <span className="profile-empty-title">NO PLAYLISTS YET</span>
                        <span className="profile-empty-desc">
                          Curate private or public playlists from your library and Market tracks.
                        </span>
                      </div>
                    ) : (
                      visibleMyPlaylists.map((playlist) => {
                        const resolvedSongs = (playlist.song_ids || [])
                          .map((id) => allKnownSongsById.get(id))
                          .filter((s): s is Song => Boolean(s));
                        const cover =
                          playlist.cover && playlist.cover.trim() !== ''
                            ? playlist.cover
                            : resolvedSongs[0]?.image || '/branding/mark.svg';
                        const isPlayingPl =
                          state.isPlaying &&
                          (state.activePlaylistId === playlist.id ||
                            state.activeContextId === `playlist:${playlist.id}`);
                        const isToggling = togglingPlaylistId === playlist.id;

                        return (
                          <div key={playlist.id} className="market-crate-playlist-card">
                            <div className="market-crate-playlist-top">
                              <button
                                type="button"
                                className="market-crate-playlist-hit"
                                onClick={() => setTracklistModalPlaylistId(playlist.id)}
                              >
                                <img
                                  src={cover}
                                  alt={playlist.title}
                                  className="market-crate-playlist-cover"
                                  loading="lazy"
                                  decoding="async"
                                />
                                <div className="market-crate-playlist-info">
                                  <span className="market-crate-playlist-title">
                                    {playlist.title}
                                  </span>
                                  <span className="market-crate-playlist-meta">
                                    {(playlist.song_ids || []).length} TRACKS •{' '}
                                    {playlist.plays ?? 0} PLAYS
                                  </span>
                                </div>
                              </button>
                              <div className="market-crate-playlist-actions">
                                <Tooltip
                                  title={playlist.public ? 'Public Playlist' : 'Private Playlist'}
                                  description={
                                    playlist.public
                                      ? 'Click to make Private'
                                      : 'Click to make Public'
                                  }
                                  position="top"
                                >
                                  <button
                                    type="button"
                                    className={`market-crate-vis-btn ${playlist.public ? 'public' : 'private'}`}
                                    disabled={isToggling}
                                    onClick={() => void handleTogglePlaylistPublic(playlist)}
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
                                    onClick={() => setConfirmDeletePlaylist(playlist)}
                                    aria-label={`Delete playlist ${playlist.title}`}
                                  >
                                    <Trash2 size={11} />
                                  </button>
                                </Tooltip>

                                <button
                                  type="button"
                                  className={`market-collection-play-btn ${isPlayingPl ? 'playing' : ''}`}
                                  disabled={resolvedSongs.length === 0}
                                  onClick={() => handlePlayMyPlaylist(playlist)}
                                  aria-label={
                                    isPlayingPl
                                      ? `Pause ${playlist.title}`
                                      : `Play ${playlist.title}`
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

              {/* COLUMN 3: MY VOICES */}
              <div
                className={`workspace-rack-col ${libraryMobileTab === 'voices' ? 'mobile-active' : ''}`}
              >
                <div className="workspace-rack-header" data-guide="workspace.voices-heading">
                  <div className="workspace-rack-title">
                    <Mic2 size={12} />
                    <span>MY VOICES</span>
                    <span className="board-section-badge">{voices.length}</span>
                  </div>
                  {voicesTotalPages > 1 && (
                    <div className="market-page-stepper">
                      <button
                        type="button"
                        className="market-stepper-btn"
                        disabled={clampedVoicesPage <= 0}
                        onClick={() => setVoicesPage((p) => Math.max(0, p - 1))}
                        aria-label="Previous voices page"
                      >
                        <ChevronLeft size={12} />
                      </button>
                      <span className="market-stepper-label">
                        {clampedVoicesPage + 1}/{voicesTotalPages}
                      </span>
                      <button
                        type="button"
                        className="market-stepper-btn"
                        disabled={clampedVoicesPage >= voicesTotalPages - 1}
                        onClick={() =>
                          setVoicesPage((p) => Math.min(voicesTotalPages - 1, p + 1))
                        }
                        aria-label="Next voices page"
                      >
                        <ChevronRight size={12} />
                      </button>
                    </div>
                  )}
                </div>

                <div ref={voicesRackRef} className="workspace-rack-body">
                  {voicesError && (
                    <div className="profile-empty" role="alert">
                      <span className="profile-empty-desc">{voicesError}</span>
                      <Tooltip title="Retry Loading Voices">
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => void refreshVoices()}
                        >
                          <RotateCcw size={12} />
                        </Button>
                      </Tooltip>
                    </div>
                  )}
                  {loadingVoices ? (
                    <div className="profile-empty">
                      <span className="profile-empty-title">LOADING VOICES…</span>
                    </div>
                  ) : !voicesError && voices.length === 0 ? (
                    <div className="profile-empty">
                      <span className="profile-empty-title">NO CUSTOM VOICES</span>
                      <span className="profile-empty-desc">
                        Attach a vocal sample in Studio or save a voice from one of your songs.
                      </span>
                    </div>
                  ) : (
                    <div className="market-grid workspace-rack-grid">
                      {visibleVoices.map((voice) => {
                        const voiceUrl = resolveVoiceAudioUrl(voice);
                        const voiceSongId = `voice:${voice.id}`;
                        const isPlayingVoice =
                          state.isPlaying && state.activeSong?.id === voiceSongId;
                        const isLoadingVoice = loadingVoiceId === voice.id;
                        const sourceSongId =
                          typeof voice.metadata?.source_song_id === 'string'
                            ? voice.metadata.source_song_id.trim()
                            : '';
                        const sourceSong = sourceSongId
                          ? allKnownSongsById.get(sourceSongId)
                          : undefined;
                        const cover = sourceSong?.image || '';

                        return (
                          <div key={voice.id} className="market-collection-card">
                            <div className={`market-collection-media ${!cover ? 'is-logo' : ''}`}>
                              <img
                                src={cover || '/branding/mark.svg'}
                                alt={voice.name}
                                loading="lazy"
                                decoding="async"
                              />

                              {voice.status !== 'ready' && (
                                <div className="profile-voice-status-badge">
                                  <Badge
                                    variant={voice.status === 'error' ? 'warning' : 'default'}
                                  >
                                    {voiceStatus(voice).toUpperCase()}
                                  </Badge>
                                </div>
                              )}

                              <button
                                type="button"
                                className={`market-collection-play-btn ${isPlayingVoice ? 'playing' : ''}`}
                                disabled={!voiceUrl || isLoadingVoice}
                                onClick={() => void handlePlayVoice(voice)}
                                aria-label={
                                  isPlayingVoice ? `Pause ${voice.name}` : `Play ${voice.name}`
                                }
                              >
                                {isPlayingVoice ? <Pause size={14} /> : <Play size={14} />}
                              </button>
                            </div>

                            <div className="market-collection-body">
                              <div className="market-collection-title" title={voice.name}>
                                {voice.name}
                              </div>

                              {(() => {
                                const availability = voice.availability.sft;
                                if (!['queued', 'training'].includes(availability.status))
                                  return null;
                                const hasSteps =
                                  availability.total_steps != null && availability.total_steps > 0;
                                return (
                                  <div className="studio-voice-detail">
                                    Master:{' '}
                                    {hasSteps
                                      ? `${availability.step ?? 0}/${availability.total_steps}`
                                      : availability.status === 'training'
                                        ? 'Preparing'
                                        : 'Queued'}
                                  </div>
                                );
                              })()}

                              {(voice.error || voice.availability.sft.error) && (
                                <div className="studio-voice-detail" role="alert">
                                  {voice.error || voice.availability.sft.error}
                                </div>
                              )}

                              <div className="market-collection-meta">
                                <Mic2 size={10} />
                                <span>{new Date(voice.created_at).toLocaleDateString()}</span>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>
            </div>

            <button
              type="button"
              className="market-stage-peek-cue"
              onClick={() => scrollToWorkspaceStage('songs')}
            >
              <span className="market-stage-peek-num">01 //</span>
              <span className="market-stage-peek-label">
                RETURN TO MY SONGS ({activeFolderEntries.length})
              </span>
              <ChevronDown size={11} style={{ transform: 'rotate(180deg)' }} />
            </button>
          </div>
        </section>
      </div>

      {/* Mobile On-Demand Inspector Modal (opens on track tap at <= 768px) */}
      <Modal
        isOpen={isMobile && mobileInspectorOpen && Boolean(inspectedEntry)}
        onClose={() => setMobileInspectorOpen(false)}
        title={inspectedEntry?.song.title || 'TRACK'}
        size="sm"
      >
        {inspectedEntry && (
          <div className="finder-inspector-modal-wrap">
            <DraftInspector {...buildEntryProps(inspectedEntry)} />
          </div>
        )}
      </Modal>

      {/* Album Tracklist Modal (Stage 02 Library) */}
      <Modal
        isOpen={Boolean(modalAlbum)}
        onClose={() => setTracklistModalAlbumId(null)}
        title={modalAlbum?.title || 'ALBUM'}
        size="sm"
      >
        {modalAlbum && (
          <div className="profile-modal-body">
            {(modalAlbum.description || modalAlbum.concept) && (
              <div className="album-expanded-concept">
                {modalAlbum.description || modalAlbum.concept}
              </div>
            )}
            <div className="library-tracklist-modal-actions">
              <Button
                variant="primary"
                size="xs"
                disabled={modalAlbumSongs.length === 0}
                onClick={() => handlePlayMyAlbum(modalAlbum)}
              >
                {state.isPlaying && state.activeContextId === `album:${modalAlbum.id}` ? (
                  <>
                    <Pause size={12} />
                    <span>PAUSE</span>
                  </>
                ) : (
                  <>
                    <Play size={12} />
                    <span>PLAY ALBUM</span>
                  </>
                )}
              </Button>
              <Button
                variant="secondary"
                size="xs"
                onClick={() => {
                  const target = modalAlbum;
                  setTracklistModalAlbumId(null);
                  setEditingAlbum(target);
                  setAlbumStudioOpen(true);
                }}
              >
                <Pencil size={12} />
                <span>EDIT &amp; REORDER</span>
              </Button>
            </div>

            {modalAlbumSongs.length === 0 ? (
              <div className="market-playlist-modal-empty">
                No tracks in this album yet. Click Edit to add tracks.
              </div>
            ) : (
              <div className="market-playlist-tracklist">
                {modalAlbumSongs.map((s, idx) => {
                  const isPlayingTrack =
                    state.isPlaying &&
                    state.activeSong?.id === s.id &&
                    state.activeContextId === `album:${modalAlbum.id}`;
                  return (
                    <div key={`${s.id}-${idx}`} className="market-playlist-track-row-wrap">
                      <button
                        type="button"
                        className={`market-playlist-track-row ${isPlayingTrack ? 'active' : ''}`}
                        onClick={() => {
                          if (isPlayingTrack) {
                            void store.setPlaying(false);
                          } else {
                            void store.playSong(
                              s,
                              modalAlbumSongs,
                              null,
                              `album:${modalAlbum.id}`,
                              false,
                              {
                                domain: 'album',
                                id: `album:${modalAlbum.id}`,
                                label: modalAlbum.title,
                                isPrivate: modalAlbumSongs.every((item) => !item.public),
                              },
                            );
                          }
                        }}
                      >
                        <span className="market-playlist-track-idx">
                          {String(idx + 1).padStart(2, '0')}
                        </span>
                        <span className="market-playlist-track-name">{s.title}</span>
                        {(s.public || s.chain_song_id) && (
                          <span className="finder-col-live-pill">LIVE</span>
                        )}
                      </button>
                      <button
                        type="button"
                        className="market-playlist-track-remove-btn"
                        onClick={() => void handleRemoveAlbumSong(modalAlbum.id, s.id)}
                        aria-label={`Remove ${s.title}`}
                      >
                        <Trash2 size={11} />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </Modal>

      {/* Playlist / Liked Tracks Tracklist Modal (Stage 02 Library) */}
      <Modal
        isOpen={Boolean(tracklistModalPlaylistId)}
        onClose={() => setTracklistModalPlaylistId(null)}
        title={
          tracklistModalPlaylistId === 'liked-tracks'
            ? 'LIKED TRACKS'
            : modalPlaylist?.title || 'PLAYLIST'
        }
        size="sm"
      >
        {tracklistModalPlaylistId && (
          <div className="profile-modal-body">
            {modalPlaylistSongs.length === 0 ? (
              <div className="market-playlist-modal-empty">No tracks saved here yet.</div>
            ) : (
              <div className="market-playlist-tracklist">
                {modalPlaylistSongs.map((s, idx) => {
                  const isLikedView = tracklistModalPlaylistId === 'liked-tracks';
                  const ctxId = isLikedView ? 'liked-crate' : `playlist:${tracklistModalPlaylistId}`;
                  const isPlayingTrack =
                    state.isPlaying &&
                    state.activeSong?.id === s.id &&
                    state.activeContextId === ctxId;
                  return (
                    <div key={`${s.id}-${idx}`} className="market-playlist-track-row-wrap">
                      <button
                        type="button"
                        className={`market-playlist-track-row ${isPlayingTrack ? 'active' : ''}`}
                        onClick={() => {
                          if (isPlayingTrack) {
                            void store.setPlaying(false);
                          } else {
                            void store.playSong(
                              s,
                              modalPlaylistSongs,
                              isLikedView ? null : tracklistModalPlaylistId,
                              ctxId,
                            );
                          }
                        }}
                      >
                        <span className="market-playlist-track-idx">
                          {String(idx + 1).padStart(2, '0')}
                        </span>
                        <span className="market-playlist-track-name">{s.title}</span>
                      </button>
                      <button
                        type="button"
                        className="market-playlist-track-remove-btn"
                        onClick={(e) => {
                          e.stopPropagation();
                          if (isLikedView) {
                            void toggleLike(s.id, e);
                          } else {
                            void handleRemovePlaylistSong(tracklistModalPlaylistId, s.id);
                          }
                        }}
                        aria-label={isLikedView ? `Unlike ${s.title}` : `Remove ${s.title}`}
                      >
                        <Trash2 size={11} />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </Modal>

      {/* Album Studio Modal */}
      <AlbumModal
        isOpen={albumStudioOpen}
        onClose={() => {
          setAlbumStudioOpen(false);
          setEditingAlbum(null);
        }}
        album={editingAlbum}
        activeAddress={activeAddress}
        songs={state.songs}
        onSaved={() => {
          void invalidateAlbumRelatedCaches(queryClient);
        }}
      />

      {/* Edit Profile Modal */}
      {activeAddress && (
        <ProfileModal
          isOpen={profileModalOpen}
          onClose={() => setProfileModalOpen(false)}
          address={activeAddress}
        />
      )}

      {/* Edit Song Details Modal */}
      <EditSongModal
        isOpen={Boolean(editingDetailsSong)}
        onClose={() => setEditingDetailsSong(null)}
        song={editingDetailsSong}
        activeAddress={activeAddress}
        albums={albums}
        onAlbumsChanged={() => {
          void invalidateAlbumRelatedCaches(queryClient);
        }}
      />

      {/* Multi-Album Assignment Modal */}
      <Modal
        isOpen={Boolean(activeSongForAlbumModal)}
        onClose={() => setAlbumTargetSong(null)}
        title="ALBUMS"
        size="sm"
      >
        {activeSongForAlbumModal && (
          <div className="profile-modal-body">
            <div className="market-playlist-modal-target">{activeSongForAlbumModal.title}</div>

            <div className="market-playlist-modal-list">
              {albums.length === 0 ? (
                <div className="market-playlist-modal-empty">Create an album below</div>
              ) : (
                albums.map((album) => {
                  const alreadyIn = songInAlbum(activeSongForAlbumModal, album);
                  const albumTrackCount =
                    album.song_count ?? resolveAlbumSongs(album, state.songs).length;
                  return (
                    <button
                      key={album.id}
                      type="button"
                      className={`market-playlist-modal-option ${alreadyIn ? 'in-playlist' : ''}`}
                      disabled={assigningAlbumId === album.id}
                      onClick={() => void handleToggleSongInAlbum(album, activeSongForAlbumModal)}
                    >
                      <div className="market-playlist-modal-option-left">
                        {album.public ? <Globe size={12} /> : <Lock size={12} />}
                        <span className="market-playlist-modal-option-title">{album.title}</span>
                      </div>
                      <span className="market-playlist-modal-option-meta">
                        {alreadyIn ? <Check size={12} /> : `${albumTrackCount}`}
                      </span>
                    </button>
                  );
                })
              )}
            </div>

            <form
              className="market-playlist-modal-create"
              onSubmit={(e) => void handleCreateAlbum(e, activeSongForAlbumModal)}
            >
              <input
                type="text"
                className="market-playlist-modal-input"
                placeholder="New album..."
                value={newAlbumTitle}
                onChange={(e) => setNewAlbumTitle(e.target.value)}
                maxLength={80}
              />
              <Button
                type="submit"
                size="xs"
                variant="primary"
                disabled={creatingAlbum || !newAlbumTitle.trim()}
                aria-label="Create album and add track"
              >
                <Plus size={12} />
              </Button>
            </form>
          </div>
        )}
      </Modal>

      {/* Delete Album Confirmation */}
      <Modal
        isOpen={Boolean(confirmDeleteAlbum)}
        onClose={() => !deletingLibraryItem && setConfirmDeleteAlbum(null)}
        title="DELETE ALBUM"
        size="sm"
        role="alertdialog"
      >
        {confirmDeleteAlbum && (
          <div className="profile-modal-body">
            <p className="profile-empty-desc">
              Delete album <strong>{confirmDeleteAlbum.title}</strong>? Tracks inside will remain in your workspace.
            </p>
            <div className="profile-modal-actions">
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setConfirmDeleteAlbum(null)}
                disabled={deletingLibraryItem}
              >
                CANCEL
              </Button>
              <Button
                variant="danger"
                size="sm"
                disabled={deletingLibraryItem}
                onClick={async () => {
                  setDeletingLibraryItem(true);
                  try {
                    await handleDeleteAlbum(confirmDeleteAlbum);
                    setConfirmDeleteAlbum(null);
                  } finally {
                    setDeletingLibraryItem(false);
                  }
                }}
              >
                {deletingLibraryItem ? 'DELETING…' : 'DELETE ALBUM'}
              </Button>
            </div>
          </div>
        )}
      </Modal>

      {/* Delete Playlist Confirmation */}
      <Modal
        isOpen={Boolean(confirmDeletePlaylist)}
        onClose={() => !deletingLibraryItem && setConfirmDeletePlaylist(null)}
        title="DELETE PLAYLIST"
        size="sm"
        role="alertdialog"
      >
        {confirmDeletePlaylist && (
          <div className="profile-modal-body">
            <p className="profile-empty-desc">
              Permanently delete playlist <strong>{confirmDeletePlaylist.title}</strong>?
            </p>
            <div className="profile-modal-actions">
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setConfirmDeletePlaylist(null)}
                disabled={deletingLibraryItem}
              >
                CANCEL
              </Button>
              <Button
                variant="danger"
                size="sm"
                disabled={deletingLibraryItem}
                onClick={async () => {
                  setDeletingLibraryItem(true);
                  try {
                    await handleDeletePlaylist(confirmDeletePlaylist);
                    setConfirmDeletePlaylist(null);
                  } finally {
                    setDeletingLibraryItem(false);
                  }
                }}
              >
                {deletingLibraryItem ? 'DELETING…' : 'DELETE PLAYLIST'}
              </Button>
            </div>
          </div>
        )}
      </Modal>

      {/* Publish Confirmation Modal */}
      <PublishModal
        isOpen={Boolean(publishConfirmSong)}
        onClose={() => setPublishConfirmSong(null)}
        song={publishConfirmSong}
        activeAddress={activeAddress}
        formattedAddress={formattedAddress}
        albums={albums}
        onConfirm={async (song: Song) => {
          const updated = await togglePublic(song);
          if (updated && updated.public) {
            const summary = resolveSongAlbumSummary(updated, albumsMap, albums);
            const payload = songToShareData(
              updated,
              nickname?.trim() || activeAddress || updated.creator,
              true,
              summary.primaryAlbum?.cover || null,
            );
            saveMintSuccessForShare(payload);
            setShareData(payload);
            setShowShareDialog(true);
            void invalidateAlbumRelatedCaches(queryClient);
            return true;
          }
          return false;
        }}
        onEditSection={(target, range) => {
          setPublishConfirmSong(null);
          onEditSong(target, range);
        }}
        pending={Boolean(publicPending)}
      />

      {/* Originality Report Modal */}
      <Report
        isOpen={Boolean(checkReportSong)}
        onClose={() => setCheckReportSong(null)}
        song={checkReportSong}
        onEditSection={(target, range) => {
          setCheckReportSong(null);
          onEditSong(target, range);
        }}
      />

      {/* Post-Publish & Track Share Modal */}
      <ShareModal
        isOpen={showShareDialog}
        onClose={() => handleCloseShareDialog(false)}
        data={shareData}
      />
    </div>
  );
};
