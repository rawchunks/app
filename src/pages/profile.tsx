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
  onEditSong: (song: Song) => void;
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
  const { chains: activeChains } = useChain();
  const { readAddress, isReconnecting } = useSelectedUserAddress();

  const [state, setState] = useState<State>(() => ({
    ...store.getState(),
    songs: readAddress ? readSongs(readAddress) ?? store.getState().songs : store.getState().songs,
  }));
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [menuOpenId, setMenuOpenId] = useState<string | null>(null);
  const [downloading, setDownloading] = useState<string | null>(null);
  const download = useRef<{ link: HTMLAnchorElement; url: string } | null>(null);
  const [selected, setSelected] = useState<Record<string, string>>({});

  // 4 Sections Collapsible States
  const [songsOpen, setSongsOpen] = useState(() =>
    readAddress ? (readSongs(readAddress)?.length ?? 0) > 0 : true
  );
  const [licensesOpen, setLicensesOpen] = useState(false);
  const [albumsOpen, setAlbumsOpen] = useState(false);
  const [, setPlaylistsOpen] = useState(false);
  const [voicesOpen, setVoicesOpen] = useState(false);

  // Track manual user toggle overrides so clicks remain responsive
  const userToggledSongs = useRef(false);
  const userToggledLicenses = useRef(false);
  const userToggledAlbums = useRef(false);
  const userToggledPlaylists = useRef(false);
  const userToggledVoices = useRef(false);

  // Modals State
  const [profileModalOpen, setProfileModalOpen] = useState(false);
  const [editingDetailsSong, setEditingDetailsSong] = useState<Song | null>(null);
  const [publishConfirmSong, setPublishConfirmSong] = useState<Song | null>(null);
  const [albumTargetSong, setAlbumTargetSong] = useState<Song | null>(null);
  const [albumStudioOpen, setAlbumStudioOpen] = useState(false);
  const [editingAlbum, setEditingAlbum] = useState<Album | null>(null);

  // Mobile breakpoint detection (for on-demand Modal Inspector vs Desktop Col 3)
  const [isMobile, setIsMobile] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.matchMedia('(max-width: 768px)').matches : false,
  );

  // Top-level Mode Switcher ('workspace' | 'earn') with sessionStorage memory & Finder View State
  const [activeTab, setActiveTab] = useState<'workspace' | 'earn'>(() => {
    try {
      const saved = sessionStorage.getItem('profile:tab');
      return saved === 'earn' ? 'earn' : 'workspace';
    } catch {
      return 'workspace';
    }
  });
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const mq = window.matchMedia('(max-width: 768px)');
    const onChange = (e: MediaQueryListEvent) => setIsMobile(e.matches);
    setIsMobile(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  const [finderView, setFinderView] = useState<FinderViewMode>('grid');
  const [viewDropdownOpen, setViewDropdownOpen] = useState(false);
  const viewDropdownRef = useRef<HTMLButtonElement | null>(null);

  // Unified Columns Browser State
  const [columnFolder, setColumnFolder] = useState<string>('all');
  const [columnFolderDropdownOpen, setColumnFolderDropdownOpen] = useState(false);
  const columnFolderRef = useRef<HTMLButtonElement | null>(null);
  const [inspectedKey, setInspectedKey] = useState<string | null>(null);
  const [mobileInspectorOpen, setMobileInspectorOpen] = useState(false);
  const [inspectedFamilyKey, setInspectedFamilyKey] = useState<string | null>(null);

  // EARN Tab State (Aggregated Analytics + Network Filter + Sort + View)
  const [earnNetworkFilter, setEarnNetworkFilter] = useState<NetworkFilter>('all');
  const [earnNetDropdownOpen, setEarnNetDropdownOpen] = useState(false);
  const earnNetRef = useRef<HTMLButtonElement | null>(null);
  const [earnSort, setEarnSort] = useState<'profit' | 'sold' | 'plays' | 'recent'>('profit');
  const [earnSortDropdownOpen, setEarnSortDropdownOpen] = useState(false);
  const earnSortRef = useRef<HTMLButtonElement | null>(null);
  const [earnView, setEarnView] = useState<'list' | 'charts'>(() => {
    try {
      const saved = sessionStorage.getItem('profile:earnView');
      return saved === 'charts' ? 'charts' : 'list';
    } catch {
      return 'list';
    }
  });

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
  const [earnSourceFilter, setEarnSourceFilter] = useState<RevenueSourceFilter>('all');
  const [earnSourceDropdownOpen, setEarnSourceDropdownOpen] = useState(false);
  const earnSourceRef = useRef<HTMLButtonElement | null>(null);
  const [earnDateWindow, setEarnDateWindow] = useState<DateWindow>('30d');
  const [earnDateDropdownOpen, setEarnDateDropdownOpen] = useState(false);
  const earnDateRef = useRef<HTMLButtonElement | null>(null);
  const [earnSelectedStat, setEarnSelectedStat] = useState<StatId>('profit');
  const [earnOverflowStatOpen, setEarnOverflowStatOpen] = useState(false);
  const earnOverflowStatRef = useRef<HTMLButtonElement | null>(null);
  const [earnMobileStatOpen, setEarnMobileStatOpen] = useState(false);
  const earnMobileStatRef = useRef<HTMLButtonElement | null>(null);
  const [earnSearch, setEarnSearch] = useState('');
  const [earnMobileSearchOpen, setEarnMobileSearchOpen] = useState(false);
  const earnSearchInputRef = useRef<HTMLInputElement | null>(null);

  // 2-Stage Workspace Snap-Deck State ('songs' | 'library')
  const [workspaceStage, setWorkspaceStage] = useState<'songs' | 'library'>('songs');
  const [licenseSearch, setLicenseSearch] = useState('');
  const [licenseSearchOpen, setLicenseSearchOpen] = useState(false);
  const licenseSearchInputRef = useRef<HTMLInputElement | null>(null);
  const [confirmDeleteAlbum, setConfirmDeleteAlbum] = useState<Album | null>(null);
  const [confirmDeletePlaylist, setConfirmDeletePlaylist] = useState<Playlist | null>(null);
  const [deletingLibraryItem, setDeletingLibraryItem] = useState(false);
  const [libraryMobileTab, setLibraryMobileTab] = useState<'albums' | 'playlists' | 'voices'>('albums');
  const [deletingCatalogItem, setDeletingCatalogItem] = useState(false);
  const [catalogMobileTab, setCatalogMobileTab] = useState<'albums' | 'playlists' | 'voices'>('albums');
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
  const stageLicensesRef = useRef<HTMLElement | null>(null);
  const stageCatalogRef = useRef<HTMLElement | null>(null);
  const workspaceSnapLockRef = useRef(0);
  const workspaceTouchStartYRef = useRef<number | null>(null);
  const workspaceTouchTargetRef = useRef<EventTarget | null>(null);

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

  const canInnerElementScroll = useCallback(
    (target: EventTarget | null, deltaY: number): boolean => {
      const deck = workspaceDeckRef.current;
      let el = target instanceof HTMLElement ? target : null;
      while (el && el !== deck) {
        const style = window.getComputedStyle(el);
        const overflowY = style.overflowY;
        if (
          (overflowY === 'auto' || overflowY === 'scroll') &&
          el.scrollHeight > el.clientHeight + 2
        ) {
          if (deltaY > 0 && el.scrollTop + el.clientHeight < el.scrollHeight - 2) {
            return true;
          }
          if (deltaY < 0 && el.scrollTop > 1) {
            return true;
          }
        }
        el = el.parentElement;
      }
      return false;
    },
    []
  );

  const stepWorkspaceStage = useCallback(
    (direction: 1 | -1) => {
      const now = Date.now();
      if (now - workspaceSnapLockRef.current < 450) return;
      const stages: Array<'songs' | 'licenses' | 'catalog'> = ['songs', 'licenses', 'catalog'];
      const deck = workspaceDeckRef.current;
      const currentIdx = deck
        ? Math.max(0, Math.min(2, Math.round(deck.scrollTop / (deck.clientHeight || 1))))
        : stages.indexOf(workspaceStage);
      const nextIdx = Math.max(0, Math.min(stages.length - 1, currentIdx + direction));
      if (nextIdx !== currentIdx) {
        workspaceSnapLockRef.current = now;
        scrollToWorkspaceStage(stages[nextIdx]);
      }
    },
    [workspaceStage, scrollToWorkspaceStage]
  );

  const handleWorkspaceWheel = useCallback(
    (e: React.WheelEvent<HTMLDivElement>) => {
      if (Math.abs(e.deltaY) < 18 || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
      if (canInnerElementScroll(e.target, e.deltaY)) return;
      stepWorkspaceStage(e.deltaY > 0 ? 1 : -1);
    },
    [canInnerElementScroll, stepWorkspaceStage]
  );

  const handleWorkspaceTouchStart = useCallback((e: React.TouchEvent<HTMLDivElement>) => {
    if (e.touches.length !== 1) return;
    workspaceTouchStartYRef.current = e.touches[0].clientY;
    workspaceTouchTargetRef.current = e.target;
  }, []);

  const handleWorkspaceTouchEnd = useCallback(
    (e: React.TouchEvent<HTMLDivElement>) => {
      const startY = workspaceTouchStartYRef.current;
      workspaceTouchStartYRef.current = null;
      if (startY === null || e.changedTouches.length === 0) return;
      const deltaY = startY - e.changedTouches[0].clientY;
      if (Math.abs(deltaY) < 36) return;
      if (canInnerElementScroll(workspaceTouchTargetRef.current, deltaY)) return;
      stepWorkspaceStage(deltaY > 0 ? 1 : -1);
    },
    [canInnerElementScroll, stepWorkspaceStage]
  );

  // Workspace Songs Filter & Sort State
  const [songSort, setSongSort] = useState<'recent' | 'date' | 'added' | 'edits'>('recent');
  const [songSearch, setSongSearch] = useState('');
  const [mobileSearchOpen, setMobileSearchOpen] = useState(false);
  const [sortDropdownOpen, setSortDropdownOpen] = useState(false);
  const sortDropdownRef = useRef<HTMLButtonElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const [collapsedHorizons, setCollapsedHorizons] = useState<Record<string, boolean>>({});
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

  // Albums & Playlists local UI state
  const [newAlbumTitle, setNewAlbumTitle] = useState('');
  const [creatingAlbum, setCreatingAlbum] = useState(false);
  const [expandedAlbumId, setExpandedAlbumId] = useState<string | null>(null);
  const [togglingAlbumId, setTogglingAlbumId] = useState<string | null>(null);
  const [assigningAlbumId, setAssigningAlbumId] = useState<string | null>(null);

  const [newPlaylistName, setNewPlaylistName] = useState('');
  const [creatingPlaylist, setCreatingPlaylist] = useState(false);
  const [showCreatePlaylistInput, setShowCreatePlaylistInput] = useState(false);
  const [expandedPlaylistId, setExpandedPlaylistId] = useState<string | null>(null);
  const [myPlaylistPage, setMyPlaylistPage] = useState(0);

  const voicesRackRef = useRef<HTMLDivElement | null>(null);
  const [voicesPageSize, setVoicesPageSize] = useState(2);
  const [voicesPage, setVoicesPage] = useState(0);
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
  const {
    data: earningsData,
    isLoading: loadingEarnings,
    refetch: refetchEarnings,
  } = useCreatorEarnings(activeAddress, 'all', activeTab === 'earn');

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

  const sortedMyPlaylists = useMemo(
    () =>
      [...myPlaylists].sort((a, b) => {
        const tB = Date.parse(b.updated_at || b.created_at || '') || 0;
        const tA = Date.parse(a.updated_at || a.created_at || '') || 0;
        return tB - tA;
      }),
    [myPlaylists],
  );
  const MY_PLAYLISTS_PER_PAGE = 4;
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

  // Progressive version numbers (#1, #2, #3...) strictly for songs with >1 published version
  const publishedVersionNumberById = useMemo(() => {
    const groups = new Map<string, Song[]>();
    const titleToGroupKey = new Map<string, string>();

    for (const s of publishedSongsList) {
      const famKey = s.family ? `fam:${s.family}` : null;
      const normTitle = (s.title || '').trim().toLowerCase();
      const titleKey = normTitle ? `title:${normTitle}` : null;

      let groupKey = famKey || titleKey || `id:${s.id}`;
      if (famKey && groups.has(famKey)) {
        groupKey = famKey;
      } else if (titleKey && titleToGroupKey.has(titleKey)) {
        groupKey = titleToGroupKey.get(titleKey)!;
      }

      if (titleKey) titleToGroupKey.set(titleKey, groupKey);
      if (famKey) titleToGroupKey.set(famKey, groupKey);

      const list = groups.get(groupKey);
      if (list) list.push(s);
      else groups.set(groupKey, [s]);
    }

    const versionMap = new Map<string, number>();
    for (const list of groups.values()) {
      if (list.length <= 1) continue;
      const sorted = [...list].sort((a, b) => {
        const vDiff = (a.version ?? 1) - (b.version ?? 1);
        if (vDiff !== 0) return vDiff;
        const tA = Date.parse(a.created_at || '') || 0;
        const tB = Date.parse(b.created_at || '') || 0;
        if (tA !== tB) return tA - tB;
        const pA = Date.parse(a.published_at || '') || 0;
        const pB = Date.parse(b.published_at || '') || 0;
        if (pA !== pB) return pA - pB;
        return a.id.localeCompare(b.id);
      });
      sorted.forEach((song, idx) => {
        versionMap.set(song.id, idx + 1);
      });
    }
    return versionMap;
  }, [publishedSongsList]);

  // Resolve album across song or its family versions so every version knows its album
  const familyAlbumMap = useMemo(() => {
    const map = new Map<string, Album>();
    for (const s of state.songs) {
      if (s.album_id) {
        const alb = albumsMap.get(s.album_id);
        if (alb) {
          map.set(s.id, alb);
          if (s.family) map.set(s.family, alb);
        }
      }
    }
    return map;
  }, [state.songs, albumsMap]);

  const draftsCount = workspaceFamilies.length;
  const publishedCount = publishedSongsList.length;
  const liveLicenseSales = useCatalogLicenseSales(publishedSongsList, activeTab === 'earn');

  const earnAnalytics = useMemo(
    () =>
      computeAggregatedEarnings(
        publishedSongsList,
        earningsData,
        earnNetworkFilter,
        liveLicenseSales
      ),
    [publishedSongsList, earningsData, earnNetworkFilter, liveLicenseSales]
  );

  const filteredSortedFamilies = useMemo(() => {
    const q = songSearch.trim().toLowerCase();
    const filtered = workspaceFamilies.filter((versions) => {
      const family = versions[0].family ?? versions[0].id;
      const head = versions.find((s) => s.id === selected[family]) ?? versions[0];
      if (finderView === 'columns') {
        if (columnFolder === 'multi' && versions.length <= 1) return false;
        if (columnFolder === 'unassigned' && head.album_id) return false;
        if (columnFolder.startsWith('album:')) {
          const targetAlbumId = columnFolder.slice('album:'.length);
          if (head.album_id !== targetAlbumId) return false;
        }
      }
      if (q) {
        const albumTitle = (head.album_id ? albumsMap.get(head.album_id)?.title : head.album_title) || '';
        const matchTitle = head.title.toLowerCase().includes(q);
        const matchTags = (head.tags || []).some((t) => t.toLowerCase().includes(q));
        const matchAlbum = albumTitle.toLowerCase().includes(q);
        if (!matchTitle && !matchTags && !matchAlbum) return false;
      }
      return true;
    });

    const getModifiedMs = (versions: Song[]) =>
      Math.max(...versions.map((v) => new Date(v.created_at || 0).getTime() || 0));
    const getAddedMs = (versions: Song[]) =>
      Math.min(...versions.map((v) => new Date(v.created_at || 0).getTime() || 0));

    return [...filtered].sort((a, b) => {
      if (songSort === 'added') return getAddedMs(b) - getAddedMs(a);
      if (songSort === 'edits') {
        const diff = b.length - a.length;
        return diff !== 0 ? diff : getModifiedMs(b) - getModifiedMs(a);
      }
      return getModifiedMs(b) - getModifiedMs(a);
    });
  }, [workspaceFamilies, selected, finderView, columnFolder, songSearch, songSort, albumsMap]);

  // Keep Miller column inspector synchronized with active filtered list
  const inspectedFamily = useMemo(() => {
    if (filteredSortedFamilies.length === 0) return null;
    if (inspectedFamilyKey) {
      const found = filteredSortedFamilies.find(
        (v) => (v[0].family ?? v[0].id) === inspectedFamilyKey
      );
      if (found) return found;
    }
    return filteredSortedFamilies[0];
  }, [filteredSortedFamilies, inspectedFamilyKey]);

  const searchSortedEarnSongs = useMemo(() => {
    const q = earnSearch.trim().toLowerCase();
    const filtered = publishedSongsList.filter((song) => {
      if (q) {
        const albumTitle = (song.album_id ? albumsMap.get(song.album_id)?.title : song.album_title) || '';
        const matchTitle = song.title.toLowerCase().includes(q);
        const matchTags = (song.tags || []).some((t) => t.toLowerCase().includes(q));
        const matchAlbum = albumTitle.toLowerCase().includes(q);
        if (!matchTitle && !matchTags && !matchAlbum) return false;
      }
      return true;
    });

    return [...filtered].sort((a, b) => {
      const metricA = earnAnalytics.allSongMetrics[a.id];
      const metricB = earnAnalytics.allSongMetrics[b.id];
      if (earnSort === 'profit') {
        const diff = (metricB?.totalProfitUsd ?? 0) - (metricA?.totalProfitUsd ?? 0);
        if (diff !== 0) return diff;
      } else if (earnSort === 'sold') {
        const diff = (metricB?.licensesSold ?? 0) - (metricA?.licensesSold ?? 0);
        if (diff !== 0) return diff;
      } else if (earnSort === 'plays') {
        const diff = (metricB?.plays ?? b.plays ?? 0) - (metricA?.plays ?? a.plays ?? 0);
        if (diff !== 0) return diff;
      }
      const modA = new Date(a.created_at || 0).getTime() || 0;
      const modB = new Date(b.created_at || 0).getTime() || 0;
      return modB - modA;
    });
  }, [publishedSongsList, earnAnalytics.allSongMetrics, earnSearch, earnSort, albumsMap]);

  const filteredEarnSongs = useMemo(() => {
    const allowedIds = new Set(earnAnalytics.filteredSongs.map((s) => s.id));
    return searchSortedEarnSongs.filter((song) => allowedIds.has(song.id));
  }, [searchSortedEarnSongs, earnAnalytics.filteredSongs]);

  const earnKpiItems = useMemo<
    Array<{
      id: StatId;
      label: string;
      value: string;
      icon: React.ComponentType<{ size?: number; className?: string }>;
      tooltip: string;
    }>
  >(
    () => [
      {
        id: 'profit',
        label: 'PROFIT',
        value: formatUsd(earnAnalytics.summary.totalProfitUsd),
        icon: DollarSign,
        tooltip: `Creator Profit (80%): Licenses ${formatUsd(earnAnalytics.summary.licenseProfitUsd)} • Streams ${formatUsd(earnAnalytics.summary.streamProfitUsd)}`,
      },
      {
        id: 'plays',
        label: 'PLAYS',
        value: earnAnalytics.summary.totalPlays.toLocaleString(),
        icon: Headphones,
        tooltip: `${earnAnalytics.summary.totalPlays.toLocaleString()} public streams across ${earnAnalytics.summary.publishedCount} releases`,
      },
      {
        id: 'streamed',
        label: 'STREAMED',
        value: formatMs(earnAnalytics.summary.totalStreamedMs),
        icon: Clock,
        tooltip: 'Total listening duration across all published releases',
      },
      {
        id: 'ratio',
        label: 'AVG RATIO',
        value: `${earnAnalytics.summary.avgRatioPct.toFixed(1)}%`,
        icon: Activity,
        tooltip: 'Average % of track duration streamed per play',
      },
      {
        id: 'licenses',
        label: 'LICENSES',
        value: `${earnAnalytics.summary.licensesSold} / ${earnAnalytics.summary.licensesMinted}`,
        icon: Disc3,
        tooltip: `${earnAnalytics.summary.licensesSold} sold • ${earnAnalytics.summary.licensesRemaining} remaining of ${earnAnalytics.summary.licensesMinted} minted`,
      },
    ],
    [earnAnalytics.summary]
  );

  const activeEarnKpi = useMemo(
    () => earnKpiItems.find((k) => k.id === earnSelectedStat) ?? earnKpiItems[0],
    [earnKpiItems, earnSelectedStat]
  );

  const otherEarnKpis = useMemo(
    () => earnKpiItems.filter((k) => k.id !== activeEarnKpi.id),
    [earnKpiItems, activeEarnKpi]
  );

  const secondaryEarnKpis = useMemo(
    () => earnKpiItems.filter((k) => k.id === 'ratio' || k.id === 'licenses'),
    [earnKpiItems]
  );

  const handleSelectEarnStat = (statId: StatId) => {
    setEarnSelectedStat(statId);
    setEarnOverflowStatOpen(false);
    setEarnMobileStatOpen(false);
    if (statId === 'profit' || statId === 'plays') {
      setEarnSort(statId);
    } else if (statId === 'licenses') {
      setEarnSort('sold');
    }
  };

  const horizonFolds = useMemo(() => {
    const now = Date.now();
    const DAY = 86_400_000;
    const buckets: { key: string; label: string; families: Song[][] }[] = [
      { key: 'today', label: 'TODAY', families: [] },
      { key: 'week', label: 'THIS WEEK', families: [] },
      { key: 'month', label: 'THIS MONTH', families: [] },
      { key: 'earlier', label: 'EARLIER', families: [] },
    ];
    for (const versions of filteredSortedFamilies) {
      const ts =
        songSort === 'added'
          ? Math.min(...versions.map((v) => new Date(v.created_at || 0).getTime() || 0))
          : Math.max(...versions.map((v) => new Date(v.created_at || 0).getTime() || 0));
      const age = Math.max(0, now - ts);
      if (age < DAY) buckets[0].families.push(versions);
      else if (age < 7 * DAY) buckets[1].families.push(versions);
      else if (age < 30 * DAY) buckets[2].families.push(versions);
      else buckets[3].families.push(versions);
    }
    return buckets.filter((b) => b.families.length > 0);
  }, [filteredSortedFamilies, songSort]);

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

  const filteredRemixSongs = useMemo(() => {
    const q = licenseSearch.trim().toLowerCase();
    if (!q) return remixSongs;
    return remixSongs.filter(
      (s) =>
        s.title.toLowerCase().includes(q) ||
        (s.tags || []).some((t) => t.toLowerCase().includes(q))
    );
  }, [remixSongs, licenseSearch]);

  const filteredUnforkedLicensedSongs = useMemo(() => {
    const q = licenseSearch.trim().toLowerCase();
    if (!q) return unforkedLicensedSongs;
    return unforkedLicensedSongs.filter(
      (s) =>
        s.title.toLowerCase().includes(q) ||
        (s.tags || []).some((t) => t.toLowerCase().includes(q))
    );
  }, [unforkedLicensedSongs, licenseSearch]);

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

  const PAGE_LIMIT = 100;
  const creatorSongsQuery = useCreatorSongs(activeAddress, PAGE_LIMIT);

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

  const handleCloseShareDialog = (open: boolean) => {
    setShowShareDialog(open);
    if (!open) {
      clearMintSuccessShare();
      setShareData(null);
    }
  };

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

  useEffect(() => {
    const data = getMintSuccessForShare();
    if (data) {
      setShareData(data);
      setShowShareDialog(true);
    }
  }, []);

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
    setMenuOpenId(null);
    if (!song.url) {
      toast.error('No audio file available for this song.');
      return;
    }
    setDownloading(song.id);
    try {
      const res = await fetch(song.url);
      if (!res.ok) throw new Error('Could not download the audio');
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${song.title.replace(/\s+/g, '_').toLowerCase()}.wav`;
      if (download.current) {
        download.current.link.remove();
        URL.revokeObjectURL(download.current.url);
      }
      download.current = { link: a, url };
      document.body.appendChild(a);
      a.click();
    } catch (err) {
      console.error('Audio download failed', err);
      toast.error(err instanceof Error ? err.message : 'Could not download the audio');
    } finally {
      setDownloading(null);
    }
  };

  const handleDelete = async (id: string) => {
    setMenuOpenId(null);
    try {
      const response = await api.fetch(`/api/songs/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
      if (!response.ok) throw new Error('Could not delete the song');
      store.deleteSong(id);
      toast.success('Song deleted successfully');
    } catch (err) {
      console.error('Song deletion failed', err);
      toast.error(err instanceof Error ? err.message : 'Could not delete the song');
    }
  };

  const renderDraftItem = (
    versions: Song[],
    includeAlbumAction = true,
    overrideViewMode?: FinderViewMode,
    isRemixLicensed = false
  ) => {
    const family = versions[0].family ?? versions[0].id;
    const song = versions.find((s) => s.id === selected[family]) ?? versions[0];
    const isPlayingThis = state.isPlaying && state.activeSong?.id === song.id;
    const album =
      (song.album_id ? albumsMap.get(song.album_id) : null) ||
      familyAlbumMap.get(song.id) ||
      familyAlbumMap.get(family) ||
      null;
    const albumTitle = album?.title || song.album_title || null;
    const albumCover = album?.cover || null;
    const mode = overrideViewMode ?? finderView;
    const isSelectedForInspect =
      mode === 'columns' && (inspectedFamily?.[0]?.family ?? inspectedFamily?.[0]?.id) === family;

    return (
      <Draft
        key={family}
        song={song}
        versions={versions}
        viewMode={mode}
        isSelected={isSelectedForInspect}
        onSelectRow={() => setInspectedFamilyKey(family)}
        albumTitle={albumTitle}
        albumCover={albumCover}
        isPlayingThis={isPlayingThis}
        onPlayToggle={() => {
          if (isPlayingThis) {
            void store.setPlaying(false);
          } else {
            const contextList = isRemixLicensed
              ? [...filteredRemixSongs, ...filteredUnforkedLicensedSongs]
              : filteredSortedFamilies.map((vers) => {
                const fk = vers[0].family ?? vers[0].id;
                return vers.find((item) => item.id === selected[fk]) ?? vers[0];
              });
            const ctxId = isRemixLicensed ? 'workspace:licenses' : 'workspace:drafts';
            void store.playSong(song, contextList, null, ctxId, false, {
              domain: 'workspace',
              id: ctxId,
              label: isRemixLicensed ? 'Workspace · Licenses' : 'Workspace · Drafts',
              isPrivate: !isRemixLicensed || contextList.every((item) => !item.public),
            });
          }
        }}
        onSelectVersion={(v) => {
          setSelected((current) => ({ ...current, [family]: v.id }));
          setMenuOpenId(null);
          if (versions.some((item) => item.id === state.activeSong?.id)) {
            store.setActiveSong(v, undefined, null, isRemixLicensed ? 'workspace:licenses' : 'workspace:drafts');
          }
        }}
        isMenuOpen={menuOpenId === song.id}
        onToggleMenu={() => {
          setEarnOverflowStatOpen(false);
          setEarnMobileStatOpen(false);
          setEarnNetDropdownOpen(false);
          setEarnSortDropdownOpen(false);
          setEarnSourceDropdownOpen(false);
          setEarnDateDropdownOpen(false);
          setMenuOpenId(menuOpenId === song.id ? null : song.id);
        }}
        onEditDetails={
          isRemixLicensed
            ? undefined
            : (s) => {
              setMenuOpenId(null);
              setEditingDetailsSong(s);
            }
        }
        onAddToAlbum={
          includeAlbumAction && !isRemixLicensed
            ? (s) => {
              setMenuOpenId(null);
              setAlbumTargetSong(s);
            }
            : undefined
        }
        onEditInStudio={(s) => {
          setMenuOpenId(null);
          onEditSong(s);
        }}
        onDirectVideo={
          isRemixLicensed
            ? undefined
            : (s) => {
              setMenuOpenId(null);
              onDirectVideo(s);
            }
        }
        onDownload={handleDownload}
        onDelete={handleDelete}
        onPublishClick={isRemixLicensed ? undefined : (s) => setPublishConfirmSong(s)}
        publicPending={Boolean(publicPending)}
        isRemixLicensed={isRemixLicensed}
      />
    );
  };

  const renderAssetItem = (song: Song) => {
    const familyKey = song.family ?? song.id;
    const versionNumber = publishedVersionNumberById.get(song.id) ?? null;
    const isPlayingThis = state.isPlaying && state.activeSong?.id === song.id;
    const album =
      (song.album_id ? albumsMap.get(song.album_id) : null) ||
      familyAlbumMap.get(song.id) ||
      familyAlbumMap.get(familyKey) ||
      null;
    const albumTitle = album?.title || song.album_title || null;
    const albumCover = album?.cover || null;
    const earning = earnAnalytics.songMetrics[song.id] ?? undefined;

    return (
      <Asset
        key={song.id}
        song={song}
        creatorHandle={nickname?.trim() || activeAddress || song.creator}
        versionNumber={versionNumber}
        earning={earning}
        networkFilter={earnNetworkFilter}
        albumTitle={albumTitle}
        albumCover={albumCover}
        isPlayingThis={isPlayingThis}
        isMenuOpen={menuOpenId === song.id}
        onToggleMenu={() => {
          setEarnOverflowStatOpen(false);
          setEarnMobileStatOpen(false);
          setEarnNetDropdownOpen(false);
          setEarnSortDropdownOpen(false);
          setEarnSourceDropdownOpen(false);
          setEarnDateDropdownOpen(false);
          setMenuOpenId(menuOpenId === song.id ? null : song.id);
        }}
        onPlayToggle={() => {
          if (isPlayingThis) {
            void store.setPlaying(false);
          } else {
            void store.playSong(song, filteredEarnSongs, null, 'workspace:published', false, {
              domain: 'workspace',
              id: 'workspace:published',
              label: 'Workspace · Published',
              isPrivate: false,
            });
          }
        }}
        onDirectVideo={(s) => {
          setMenuOpenId(null);
          onDirectVideo(s);
        }}
        onDownload={handleDownload}
        onDelete={handleDelete}
        onShare={(s) => {
          setMenuOpenId(null);
          setShareData(
            songToShareData(
              s,
              nickname?.trim() || activeAddress || s.creator,
              false,
              albumCover
            )
          );
          setShowShareDialog(true);
        }}
      />
    );
  };

  return (
    <div className={`profile-container ${className}`}>
      {/* Page Header + Workspace Snap-Stage Indicator Pills */}
      <div className="profile-header">
        <div className="profile-header-left">
          <div className="profile-title-cluster">
            <Glitch text="PROFILE" className="profile-title-text" />
            <Tooltip
              title="Preview Public Creator Profile"
              description="Open your public /creator studio page"
            >
              <button
                type="button"
                className="profile-vault-pill public profile-preview-btn"
                onClick={() => {
                  const handle = sanitizedNickname || activeAddress;
                  if (handle) {
                    navigateToCreator(handle);
                  } else {
                    void openGate({ steps: ['login'], force: true });
                  }
                }}
                aria-label="Preview Public Profile"
              >
                <Globe size={11} />
                <span className="profile-preview-label">PREVIEW</span>
              </button>
            </Tooltip>
          </div>
          <div className="profile-subtitle">
            {activeTab === 'workspace'
              ? `YOUR WORKSPACE`
              : `YOUR CREATOR DASHBOARD`}
          </div>
        </div>

        {activeTab === 'workspace' && (
          <nav className="market-stage-nav workspace-stage-nav" aria-label="Workspace stages">
            <button
              type="button"
              className={`market-stage-pill ${workspaceStage === 'songs' ? 'active' : ''}`}
              onClick={() => scrollToWorkspaceStage('songs')}
              aria-label={`01 My Songs (${workspaceFamilies.length})`}
            >
              <span className="market-stage-num">01</span>
              <Lock size={11} className="market-stage-icon" />
              <span className="market-stage-label">SONGS</span>
              <span className="workspace-stage-pill-count">{workspaceFamilies.length}</span>
            </button>
            <button
              type="button"
              className={`market-stage-pill ${workspaceStage === 'licenses' ? 'active' : ''}`}
              onClick={() => scrollToWorkspaceStage('licenses')}
              aria-label={`02 My Licenses (${totalLicensesCount})`}
            >
              <span className="market-stage-num">02</span>
              <KeyRound size={11} className="market-stage-icon" />
              <span className="market-stage-label">LICENSES</span>
              <span className="workspace-stage-pill-count">{totalLicensesCount}</span>
            </button>
            <button
              type="button"
              className={`market-stage-pill ${workspaceStage === 'catalog' ? 'active' : ''}`}
              onClick={() => scrollToWorkspaceStage('catalog')}
              aria-label={`03 Catalog (${albums.length + myPlaylists.length + voices.length})`}
            >
              <span className="market-stage-num">03</span>
              <Layers size={11} className="market-stage-icon" />
              <span className="market-stage-label">CATALOG</span>
              <span className="workspace-stage-pill-count">
                {albums.length + myPlaylists.length + voices.length}
              </span>
            </button>
          </nav>
        )}
      </div>

      {/* SECTION (i): Profile Header */}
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
          />

          <div className="profile-profile-right">
            <div className="profile-profile-mode-tabs" role="tablist" aria-label="Creator page mode">
              {activeTab === 'workspace' ? (
                <button
                  type="button"
                  role="tab"
                  aria-selected={true}
                  className="profile-profile-mode-tab active"
                  onClick={() => setActiveTab('workspace')}
                  aria-label="Workspace"
                >
                  <Briefcase size={12} />
                  <span className="profile-tab-label">WORKSPACE</span>
                </button>
              ) : (
                <Tooltip title="Go to WORKSPACE (Private Drafts, Stems & Voices)">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={false}
                    className="profile-profile-mode-tab"
                    onClick={() => setActiveTab('workspace')}
                    aria-label="Go to WORKSPACE"
                  >
                    <Briefcase size={12} />
                    <span className="profile-tab-label">WORKSPACE</span>
                  </button>
                </Tooltip>
              )}

              {activeTab === 'earn' ? (
                <button
                  type="button"
                  role="tab"
                  aria-selected={true}
                  className="profile-profile-mode-tab active"
                  onClick={() => setActiveTab('earn')}
                  aria-label="Earn"
                >
                  <TrendingUp size={12} />
                  <span className="profile-tab-label">EARN</span>
                </button>
              ) : (
                <Tooltip title="Go to EARN (Published Releases & On-Chain Royalties)">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={false}
                    className="profile-profile-mode-tab"
                    onClick={() => setActiveTab('earn')}
                    aria-label="Go to EARN"
                  >
                    <TrendingUp size={12} />
                    <span className="profile-tab-label">EARN</span>
                  </button>
                </Tooltip>
              )}
            </div>
          </div>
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
                  {isReconnecting ? 'RECONNECTING...' : 'CONNECT YOUR ACCOUNT'}
                </span>
              </div>
              <p className="profile-profile-bio">
                Sign in with Google, Email, Passkey, or Wallet to customize your creator profile and manage your tracks, licenses, albums, and voices.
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

      {activeTab === 'workspace' ? (
        <div
          ref={workspaceDeckRef}
          className="workspace-snap-deck"
          data-guide="profile-sections"
          onScroll={handleWorkspaceDeckScroll}
          onWheel={handleWorkspaceWheel}
          onTouchStart={handleWorkspaceTouchStart}
          onTouchEnd={handleWorkspaceTouchEnd}
        >
          {/* STAGE 01: MY SONGS (Private Studio Drafts & macOS Finder) */}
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
                  <span className="board-section-badge">{filteredSortedFamilies.length}</span>
                </div>

                {workspaceFamilies.length > 0 && (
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
                            if (next) {
                              setTimeout(() => searchInputRef.current?.focus(), 0);
                            }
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
                        placeholder="Search drafts..."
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

                    {/* Mobile Collections Filter Dropdown (shown in Columns view on mobile) */}
                    {finderView === 'columns' && (
                      <div className="market-view-select-wrap profile-mobile-col-filter">
                        <button
                          ref={columnFolderRef}
                          type="button"
                          className={`profile-header-trigger ${columnFolderDropdownOpen ? 'open' : ''}`}
                          onClick={() => {
                            setViewDropdownOpen(false);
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
                          ) : (
                            <Disc3 size={12} />
                          )}
                          <span className="profile-dropdown-label">
                            {columnFolder === 'all'
                              ? 'ALL DRAFTS'
                              : columnFolder === 'multi'
                                ? 'MULTI-VERSION'
                                : columnFolder === 'unassigned'
                                  ? 'UNASSIGNED'
                                  : (() => {
                                    const albId = columnFolder.replace('album:', '');
                                    const alb = albums.find((a) => a.id === albId);
                                    return alb ? alb.title.toUpperCase() : 'COLLECTION';
                                  })()}
                          </span>
                          <ChevronDown size={11} className="market-popover-chevron" />
                        </button>

                        <Popover
                          open={columnFolderDropdownOpen}
                          onClose={() => setColumnFolderDropdownOpen(false)}
                          anchorRef={columnFolderRef}
                          placement="bottom"
                          align="start"
                          mobileSheet
                          sheetTitle="COLLECTION"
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
                              aria-selected={columnFolder === 'multi'}
                              className={`market-popover-option ${columnFolder === 'multi' ? 'selected' : ''}`}
                              onClick={() => {
                                setColumnFolder('multi');
                                setColumnFolderDropdownOpen(false);
                              }}
                            >
                              <GitBranch size={12} />
                              <span>
                                MULTI-VERSION ({workspaceFamilies.filter((v) => v.length > 1).length})
                              </span>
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
                              <span>
                                UNASSIGNED (
                                {
                                  workspaceFamilies.filter((v) => {
                                    const f = v[0].family ?? v[0].id;
                                    const h = v.find((s) => s.id === selected[f]) ?? v[0];
                                    return !h.album_id;
                                  }).length
                                }
                                )
                              </span>
                            </button>
                            {albums.map((alb) => {
                              const folderKey = `album:${alb.id}`;
                              const count = workspaceFamilies.filter((v) => {
                                const f = v[0].family ?? v[0].id;
                                const h = v.find((s) => s.id === selected[f]) ?? v[0];
                                return h.album_id === alb.id;
                              }).length;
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
                    )}

                    {/* Desktop Segmented macOS Finder View Switcher (GRID | LIST | COLUMNS) */}
                    <div className="finder-segmented-bar" role="group" aria-label="Finder view mode">
                      <Tooltip title="Icon Grid View" position="top">
                        <button
                          type="button"
                          className={`finder-segmented-btn ${finderView === 'grid' ? 'active' : ''}`}
                          onClick={() => setFinderView('grid')}
                        >
                          <LayoutGrid size={11} />
                          <span>GRID</span>
                        </button>
                      </Tooltip>
                      <Tooltip title="Ledger List View" position="top">
                        <button
                          type="button"
                          className={`finder-segmented-btn ${finderView === 'list' ? 'active' : ''}`}
                          onClick={() => setFinderView('list')}
                        >
                          <List size={11} />
                          <span>LIST</span>
                        </button>
                      </Tooltip>
                      <Tooltip title="Miller Column Browser" position="top">
                        <button
                          type="button"
                          className={`finder-segmented-btn ${finderView === 'columns' ? 'active' : ''}`}
                          onClick={() => setFinderView('columns')}
                        >
                          <Columns3 size={11} />
                          <span>COLUMNS</span>
                        </button>
                      </Tooltip>
                    </div>

                    {/* Mobile Finder View Dropdown (GRID | LIST | COLUMNS) */}
                    <div className="market-view-select-wrap finder-mobile-view-select">
                      <button
                        ref={viewDropdownRef}
                        type="button"
                        className={`profile-header-trigger ${viewDropdownOpen ? 'open' : ''}`}
                        onClick={() => {
                          setSortDropdownOpen(false);
                          setColumnFolderDropdownOpen(false);
                          setViewDropdownOpen((prev) => !prev);
                        }}
                        aria-haspopup="listbox"
                        aria-expanded={viewDropdownOpen}
                        aria-label="Finder view mode"
                      >
                        {finderView === 'list' ? (
                          <List size={12} />
                        ) : finderView === 'columns' ? (
                          <Columns3 size={12} />
                        ) : (
                          <LayoutGrid size={12} />
                        )}
                        <span className="profile-dropdown-label">
                          {finderView === 'list'
                            ? 'LIST'
                            : finderView === 'columns'
                              ? 'COLUMNS'
                              : 'GRID'}
                        </span>
                        <ChevronDown size={11} className="market-popover-chevron" />
                      </button>

                      <Popover
                        open={viewDropdownOpen}
                        onClose={() => setViewDropdownOpen(false)}
                        anchorRef={viewDropdownRef}
                        placement="bottom"
                        align="end"
                        mobileSheet
                        sheetTitle="VIEW MODE"
                        className="market-popover-menu profile-header-popover"
                        role="listbox"
                        ariaLabel="Finder view mode"
                      >
                        <div className="market-popover-list">
                          <button
                            type="button"
                            role="option"
                            aria-selected={finderView === 'grid'}
                            className={`market-popover-option ${finderView === 'grid' ? 'selected' : ''}`}
                            onClick={() => {
                              setFinderView('grid');
                              setViewDropdownOpen(false);
                            }}
                          >
                            <LayoutGrid size={12} />
                            <span>GRID</span>
                          </button>
                          <button
                            type="button"
                            role="option"
                            aria-selected={finderView === 'list'}
                            className={`market-popover-option ${finderView === 'list' ? 'selected' : ''}`}
                            onClick={() => {
                              setFinderView('list');
                              setViewDropdownOpen(false);
                            }}
                          >
                            <List size={12} />
                            <span>LIST</span>
                          </button>
                          <button
                            type="button"
                            role="option"
                            aria-selected={finderView === 'columns'}
                            className={`market-popover-option ${finderView === 'columns' ? 'selected' : ''}`}
                            onClick={() => {
                              setFinderView('columns');
                              setViewDropdownOpen(false);
                            }}
                          >
                            <Columns3 size={12} />
                            <span>COLUMNS</span>
                          </button>
                        </div>
                      </Popover>
                    </div>

                    {/* Sort Dropdown (RECENT | BY DATE | ADDED | EDITS) */}
                    <div className="market-view-select-wrap">
                      <button
                        ref={sortDropdownRef}
                        type="button"
                        className={`profile-header-trigger ${sortDropdownOpen ? 'open' : ''}`}
                        onClick={() => {
                          setViewDropdownOpen(false);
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
                  </div>
                )}
              </div>

              <div className="profile-section-body workspace-stage-content">
                {error && originalSongs.length > 0 && <div role="alert">{error}</div>}

                {workspaceFamilies.length === 0 ? (
                  <div className="profile-empty">
                    <span className="profile-empty-title">
                      {error
                        ? 'COULD NOT LOAD SONGS'
                        : loading || isReconnecting
                          ? 'LOADING SONGS'
                          : activeAddress
                            ? publishedCount > 0
                              ? 'ALL TRACKS PUBLISHED'
                              : 'NO DRAFTS YET'
                            : 'LOGIN OR CONNECT YOUR WALLET'}
                    </span>
                    <span className="profile-empty-desc">
                      {error ??
                        (loading || isReconnecting
                          ? 'Loading your workspace…'
                          : activeAddress
                            ? publishedCount > 0
                              ? 'Your published releases and royalties are in the EARN tab.'
                              : 'Create a track in Studio to start organizing your private workspace.'
                            : 'Connect your account to access your private drafts.')}
                    </span>
                    {publishedCount > 0 && (
                      <Button variant="secondary" size="xs" onClick={() => setActiveTab('earn')}>
                        <TrendingUp size={11} />
                        <span>OPEN EARN ({publishedCount})</span>
                      </Button>
                    )}
                  </div>
                ) : filteredSortedFamilies.length === 0 && finderView !== 'columns' ? (
                  <div className="profile-empty">
                    <span className="profile-empty-title">NO MATCHING DRAFTS</span>
                  </div>
                ) : finderView === 'columns' ? (
                  /* macOS Finder 3-Pane Miller Column Browser */
                  <div className="finder-columns-browser">
                    {/* Column 1: Collections & Smart Folders */}
                    <div className="finder-col-pane finder-col-folders">
                      <div className="finder-col-header">COLLECTIONS</div>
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
                        className={`finder-col-item ${columnFolder === 'multi' ? 'selected' : ''}`}
                        onClick={() => setColumnFolder('multi')}
                      >
                        <GitBranch size={13} />
                        <span className="finder-col-title">Multi-Version</span>
                        <span className="finder-col-versions-pill">
                          {workspaceFamilies.filter((v) => v.length > 1).length}
                        </span>
                      </button>
                      <button
                        type="button"
                        className={`finder-col-item ${columnFolder === 'unassigned' ? 'selected' : ''}`}
                        onClick={() => setColumnFolder('unassigned')}
                      >
                        <Music size={13} />
                        <span className="finder-col-title">Unassigned</span>
                        <span className="finder-col-versions-pill">
                          {
                            workspaceFamilies.filter((v) => {
                              const f = v[0].family ?? v[0].id;
                              const h = v.find((s) => s.id === selected[f]) ?? v[0];
                              return !h.album_id;
                            }).length
                          }
                        </span>
                      </button>
                      {albums.map((alb) => {
                        const folderKey = `album:${alb.id}`;
                        const count = workspaceFamilies.filter((v) => {
                          const f = v[0].family ?? v[0].id;
                          const h = v.find((s) => s.id === selected[f]) ?? v[0];
                          return h.album_id === alb.id;
                        }).length;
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

                    {/* Column 2: Tracks in Folder */}
                    <div className="finder-col-pane finder-col-tracks">
                      <div className="finder-col-header">
                        TRACKS ({filteredSortedFamilies.length})
                      </div>
                      {filteredSortedFamilies.length === 0 ? (
                        <div className="finder-col-empty">No drafts in this folder</div>
                      ) : (
                        filteredSortedFamilies.map((versions) => {
                          const famKey = versions[0].family ?? versions[0].id;
                          const isSelectedFam =
                            (inspectedFamily?.[0]?.family ?? inspectedFamily?.[0]?.id) === famKey;
                          return (
                            <Fragment key={famKey}>
                              {renderDraftItem(versions, true, 'columns', false)}
                              {isSelectedFam && (
                                <div className="finder-mobile-inline-inspector">
                                  {renderDraftItem(versions, true, 'grid', false)}
                                </div>
                              )}
                            </Fragment>
                          );
                        })
                      )}
                    </div>

                    {/* Column 3: Inspector Pane (Desktop) */}
                    <div className="finder-col-pane finder-inspector-pane">
                      <div className="finder-col-header">HIGHLIGHT</div>
                      {!inspectedFamily ? (
                        <div className="finder-col-empty">Select a draft to inspect</div>
                      ) : (
                        <div className="finder-inspector-body">
                          {renderDraftItem(inspectedFamily, true, 'grid', false)}
                        </div>
                      )}
                    </div>
                  </div>
                ) : finderView === 'list' ? (
                  /* macOS Finder List View */
                  <div className="finder-list-table" role="table" aria-label="Workspace drafts">
                    <div className="finder-list-header" role="row">
                      <div className="finder-list-th finder-cell-main" role="columnheader">
                        TITLE
                      </div>
                      <div className="finder-list-th finder-cell-album" role="columnheader">
                        ALBUM
                      </div>
                      <div className="finder-list-th finder-cell-genre" role="columnheader">
                        GENRE
                      </div>
                      <div className="finder-list-th finder-cell-duration" role="columnheader">
                        TIME
                      </div>
                      <div className="finder-list-th finder-cell-date" role="columnheader">
                        MODIFIED
                      </div>
                      <div className="finder-list-th finder-cell-actions" role="columnheader">
                        ACTIONS
                      </div>
                    </div>
                    <div className="finder-list-body" role="rowgroup">
                      {filteredSortedFamilies.map((versions) =>
                        renderDraftItem(versions, true, 'list', false)
                      )}
                    </div>
                  </div>
                ) : songSort === 'date' ? (
                  <div className="profile-horizons-stack">
                    {horizonFolds.map((horizon) => {
                      const isHorizonCollapsed = Boolean(collapsedHorizons[horizon.key]);
                      const horizonEdits = horizon.families.reduce(
                        (sum, v) => sum + Math.max(0, v.length - 1),
                        0
                      );
                      return (
                        <div key={horizon.key} className="profile-horizon-group">
                          <button
                            type="button"
                            className={`profile-horizon-header ${isHorizonCollapsed ? 'collapsed' : ''}`}
                            onClick={() =>
                              setCollapsedHorizons((prev) => ({
                                ...prev,
                                [horizon.key]: !prev[horizon.key],
                              }))
                            }
                            aria-expanded={!isHorizonCollapsed}
                          >
                            <ChevronDown size={12} className="board-section-chevron" />
                            <span className="profile-horizon-label">{horizon.label}</span>
                            <span className="board-section-badge">{horizon.families.length}</span>
                            {horizonEdits > 0 && (
                              <span className="profile-horizon-edits-badge">
                                <GitBranch size={10} />
                                <span>{horizonEdits}</span>
                              </span>
                            )}
                          </button>

                          {!isHorizonCollapsed && (
                            <div className="market-grid">
                              {horizon.families.map((versions) =>
                                renderDraftItem(versions, true, 'grid', false)
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <div className="market-grid">
                    {filteredSortedFamilies.map((versions) =>
                      renderDraftItem(versions, true, 'grid', false)
                    )}
                  </div>
                )}

                {hasMoreSongs && (
                  <div className="profile-load-more-row">
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={handleLoadMoreSongs}
                      disabled={loadingMoreSongs}
                    >
                      {loadingMoreSongs ? 'LOADING…' : 'LOAD MORE'}
                    </Button>
                  </div>
                )}
              </div>

              <button
                type="button"
                className="market-stage-peek-cue"
                onClick={() => scrollToWorkspaceStage('licenses')}
              >
                <span className="market-stage-peek-num">02 //</span>
                <span className="market-stage-peek-label">
                  MY LICENSES ({totalLicensesCount})
                </span>
                <ChevronDown size={11} />
              </button>
            </div>
          </section>

          {/* STAGE 02: MY LICENSES (Licenses & Remixes) */}
          <section
            ref={stageLicensesRef}
            className="workspace-snap-stage"
            data-stage="licenses"
            aria-label="My Licenses"
          >
            <div className="profile-section workspace-stage-panel">
              <div
                className="board-section-separator workspace-stage-header"
                data-guide="workspace.licenses-heading"
              >
                <div className="board-section-left">
                  <span className="market-stage-num">02</span>
                  <KeyRound size={12} />
                  <span className="profile-section-title">MY LICENSES</span>
                  <span className="board-section-badge">{totalLicensesCount}</span>
                </div>

                {totalLicensesCount > 0 && (
                  <div
                    className="board-section-actions profile-header-controls"
                    onClick={(e) => e.stopPropagation()}
                    onKeyDown={(e) => e.stopPropagation()}
                  >
                    <div className={`profile-header-search ${licenseSearchOpen || Boolean(licenseSearch) ? 'expanded' : ''}`}>
                      <button
                        type="button"
                        className="profile-header-search-toggle"
                        onClick={() => {
                          setLicenseSearchOpen((prev) => {
                            const next = !prev;
                            if (next) {
                              setTimeout(() => licenseSearchInputRef.current?.focus(), 0);
                            }
                            return next;
                          });
                        }}
                        aria-label="Search licenses"
                      >
                        <Search size={12} />
                      </button>
                      <input
                        ref={licenseSearchInputRef}
                        type="text"
                        className="profile-header-search-input"
                        placeholder="Search licenses..."
                        value={licenseSearch}
                        onChange={(e) => setLicenseSearch(e.target.value)}
                      />
                      {(licenseSearch || licenseSearchOpen) && (
                        <button
                          type="button"
                          className="profile-header-search-clear"
                          onClick={() => {
                            setLicenseSearch('');
                            setLicenseSearchOpen(false);
                          }}
                          aria-label="Clear search"
                        >
                          <X size={11} />
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </div>

              <div className="profile-section-body workspace-stage-content">
                {(publicSongsError || licensed.error) && (
                  <div role="alert">{(publicSongsError || licensed.error)?.message}</div>
                )}
                {totalLicensesCount === 0 ? (
                  <div className="profile-empty">
                    <span className="profile-empty-title">
                      {licensed.loading ? 'LOADING LICENSES…' : 'NO LICENSES PURCHASED'}
                    </span>
                    <span className="profile-empty-desc">
                      {licensed.loading
                        ? 'Retrieving your on-chain licenses…'
                        : 'Licenses you purchase in the Market will appear here for remixing and stem extraction.'}
                    </span>
                  </div>
                ) : filteredRemixSongs.length === 0 &&
                  filteredUnforkedLicensedSongs.length === 0 ? (
                  <div className="profile-empty">
                    <span className="profile-empty-title">NO MATCHING LICENSES</span>
                  </div>
                ) : (
                  <div className="market-grid">
                    {groupSongs(filteredRemixSongs).map((versions) =>
                      renderDraftItem(versions, true, 'grid', false)
                    )}
                    {groupSongs(filteredUnforkedLicensedSongs).map((versions) =>
                      renderDraftItem(versions, false, 'grid', true)
                    )}
                  </div>
                )}
              </div>

              <button
                type="button"
                className="market-stage-peek-cue"
                onClick={() => scrollToWorkspaceStage('catalog')}
              >
                <span className="market-stage-peek-num">03 //</span>
                <span className="market-stage-peek-label">
                  CATALOG ({albums.length + myPlaylists.length + voices.length})
                </span>
                <ChevronDown size={11} />
              </button>
            </div>
          </section>

          {/* CATALOG (3-Column Studio Rack: Albums, Playlists, Voices) */}
          <section
            ref={stageCatalogRef}
            className="workspace-snap-stage"
            data-stage="catalog"
            aria-label="Catalog and Voices"
          >
            <div className="profile-section workspace-stage-panel workspace-catalog-stage">
              <div className="board-section-separator workspace-stage-header">
                <div className="board-section-left">
                  <span className="market-stage-num">03</span>
                  <Layers size={12} />
                  <span className="profile-section-title">CATALOG</span>
                  <span className="board-section-badge">
                    {albums.length + myPlaylists.length + voices.length}
                  </span>
                </div>

                {/* Mobile Sub-Tab Switcher for 3-Column Studio Rack */}
                <div
                  className="market-pulse-mobile-tabs workspace-catalog-mobile-tabs"
                  role="tablist"
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={catalogMobileTab === 'albums'}
                    aria-label={`Albums (${albums.length})`}
                    className={`market-pulse-mobile-tab ${catalogMobileTab === 'albums' ? 'active' : ''}`}
                    onClick={() => setCatalogMobileTab('albums')}
                  >
                    <Disc3 size={11} />
                    <span className="workspace-catalog-tab-label">ALBUMS ({albums.length})</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={catalogMobileTab === 'playlists'}
                    aria-label={`Playlists (${myPlaylists.length})`}
                    className={`market-pulse-mobile-tab ${catalogMobileTab === 'playlists' ? 'active' : ''}`}
                    onClick={() => setCatalogMobileTab('playlists')}
                  >
                    <ListMusic size={11} />
                    <span className="workspace-catalog-tab-label">PLAYLISTS ({myPlaylists.length})</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={catalogMobileTab === 'voices'}
                    aria-label={`Voices (${voices.length})`}
                    className={`market-pulse-mobile-tab ${catalogMobileTab === 'voices' ? 'active' : ''}`}
                    onClick={() => setCatalogMobileTab('voices')}
                  >
                    <Mic2 size={11} />
                    <span className="workspace-catalog-tab-label">VOICES ({voices.length})</span>
                  </button>
                </div>
              </div>

              <div className="workspace-catalog-rack">
                {/* COLUMN 1: MY ALBUMS */}
                <div
                  className={`workspace-rack-col ${catalogMobileTab === 'albums' ? 'mobile-active' : ''}`}
                >
                  <div className="workspace-rack-header" data-guide="workspace.albums-heading">
                    <div className="workspace-rack-title">
                      <Disc3 size={12} />
                      <span>MY ALBUMS</span>
                      <span className="board-section-badge">{albums.length}</span>
                    </div>
                    {activeAddress && (
                      <Tooltip title="Create Album in Album Studio">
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
                  </div>

                  <div className="workspace-rack-body">
                    {loadingAlbums ? (
                      <div className="profile-empty">
                        <span className="profile-empty-title">LOADING ALBUMS...</span>
                      </div>
                    ) : albums.length === 0 ? (
                      <div className="profile-empty">
                        <span className="profile-empty-title">NO ALBUMS CREATED YET</span>
                        <span className="profile-empty-desc">
                          Bundle tracks with AI cover art, liner notes, and visual booklet plates.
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
                        {albums.map((album) => {
                          const resolvedSongs = state.songs.filter((s) => s.album_id === album.id);
                          const cover =
                            album.cover && album.cover.trim() !== ''
                              ? album.cover
                              : resolvedSongs[0]?.image || '';
                          const isExpanded = expandedAlbumId === album.id;
                          const isPlayingAlb =
                            state.isPlaying && state.activePlaylistId === album.id;
                          const isToggling = togglingAlbumId === album.id;
                          const galleryCount = Array.isArray(album.gallery)
                            ? album.gallery.length
                            : 0;

                          return (
                            <div
                              key={album.id}
                              className="market-collection-card"
                            >
                              <div
                                className={`market-collection-media ${!cover ? 'is-logo' : ''}`}
                                onClick={() => setExpandedAlbumId(isExpanded ? null : album.id)}
                              >
                                <img
                                  src={cover || '/branding/mark.svg'}
                                  alt={album.title}
                                  loading="lazy"
                                  decoding="async"
                                />

                                <Tooltip
                                  title={album.public ? 'Public Album' : 'Private Album'}
                                  description={album.public ? 'Click to make Private' : 'Click to make Public'}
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

                                <Tooltip title="Edit Album" description="Cover, concept & tracklist" position="top">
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

                                <Tooltip title="Delete Album" description="Remove album (tracks kept)" position="top">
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
                                  onClick={() => setExpandedAlbumId(isExpanded ? null : album.id)}
                                  aria-expanded={isExpanded}
                                >
                                  <div className="market-collection-title">
                                    {album.title}
                                  </div>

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
                                    {resolvedSongs.length > 0 && (
                                      <ChevronDown size={11} className="market-popover-chevron" />
                                    )}
                                  </div>
                                </button>

                                {isExpanded && (
                                  <div
                                    className="market-playlist-tracklist"
                                    onClick={(e) => e.stopPropagation()}
                                  >
                                    {(album.description || album.concept) && (
                                      <div className="album-expanded-concept">
                                        {album.description || album.concept}
                                      </div>
                                    )}
                                    {resolvedSongs.map((s, idx) => {
                                      const isPlayingTrack =
                                        state.isPlaying && state.activeSong?.id === s.id;
                                      return (
                                        <div
                                          key={`${s.id}-${idx}`}
                                          className="market-playlist-track-row-wrap"
                                        >
                                          <button
                                            type="button"
                                            className={`market-playlist-track-row ${isPlayingTrack ? 'active' : ''}`}
                                            onClick={() =>
                                              void store.playSong(s, resolvedSongs, null, `album:${album.id}`, false, {
                                                domain: 'album',
                                                id: `album:${album.id}`,
                                                label: album.title,
                                                isPrivate: resolvedSongs.every((item) => !item.public),
                                              })
                                            }
                                          >
                                            <span className="market-playlist-track-idx">
                                              {idx + 1}
                                            </span>
                                            <span className="market-playlist-track-name">
                                              {s.title}
                                            </span>
                                          </button>
                                          <button
                                            type="button"
                                            className="market-playlist-track-remove-btn"
                                            onClick={() =>
                                              void handleRemoveAlbumSong(album.id, s.id)
                                            }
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
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </div>

                {/* COLUMN 2: MY PLAYLISTS */}
                <div
                  className={`workspace-rack-col ${catalogMobileTab === 'playlists' ? 'mobile-active' : ''}`}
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
                    </div>
                  </div>

                  <div className="workspace-rack-body">
                    <div className="market-playlists-crate-grid">
                      {/* Pinned Top: LIKED TRACKS */}
                      <div className="profile-liked-crate-wrap">
                        <div
                          className={`market-liked-crate ${state.isPlaying && state.activeContextId === 'liked-crate' && !state.activePlaylistId ? 'is-playing' : ''}`}
                        >
                          <button
                            type="button"
                            className="market-liked-crate-hit"
                            aria-expanded={expandedPlaylistId === 'liked-tracks'}
                            onClick={() =>
                              setExpandedPlaylistId(
                                expandedPlaylistId === 'liked-tracks' ? null : 'liked-tracks'
                              )
                            }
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
                              if (likedSongs.length > 0) {
                                void store.playCollection(likedSongs, 'liked-crate', null);
                              }
                            }}
                            aria-label="Play Liked Tracks"
                          >
                            {state.isPlaying && state.activeContextId === 'liked-crate' && !state.activePlaylistId ? (
                              <Pause size={13} />
                            ) : (
                              <Play size={13} />
                            )}
                          </button>
                        </div>

                        {expandedPlaylistId === 'liked-tracks' && likedSongs.length > 0 && (
                          <div
                            className="finder-col-pane playlist-columns-expansion"
                            onClick={(e) => e.stopPropagation()}
                          >
                            {likedSongs.map((s, idx) => {
                              const isPlayingTrack =
                                state.isPlaying &&
                                state.activeSong?.id === s.id &&
                                state.activeContextId === 'liked-crate' &&
                                !state.activePlaylistId;
                              const thumbSrc =
                                s.image && s.image.trim() !== '' ? s.image : '/branding/mark.svg';
                              const isFallbackThumb = thumbSrc === '/branding/mark.svg';
                              return (
                                <div
                                  key={`${s.id}-${idx}`}
                                  className={`finder-col-item ${isPlayingTrack ? 'playing' : ''}`}
                                >
                                  <button
                                    type="button"
                                    className="finder-col-play-hit"
                                    onClick={() => {
                                      void store.playSong(s, likedSongs, null, 'liked-crate');
                                    }}
                                  >
                                    <img
                                      src={thumbSrc}
                                      alt={s.title}
                                      className={`finder-col-thumb ${isFallbackThumb ? 'fallback' : ''}`}
                                      loading="lazy"
                                    />
                                    <span className="finder-col-title">
                                      {s.title}
                                    </span>
                                  </button>
                                  <button
                                    type="button"
                                    className="market-playlist-track-remove-btn"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      void toggleLike(s.id, e);
                                    }}
                                    aria-label={`Unlike ${s.title}`}
                                  >
                                    <Trash2 size={11} />
                                  </button>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>

                      {loadingPlaylists ? (
                        <div className="profile-empty">
                          <span className="profile-empty-title">LOADING...</span>
                        </div>
                      ) : visibleMyPlaylists.length === 0 ? (
                        <div className="profile-empty">
                          <span className="profile-empty-title">NO PLAYLISTS YET</span>
                          <span className="profile-empty-desc">
                            Curate private or public playlists from your catalog and Market tracks.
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
                          const isExpanded = expandedPlaylistId === playlist.id;
                          const isPlayingPl =
                            state.isPlaying &&
                            (state.activePlaylistId === playlist.id ||
                              state.activeContextId === `playlist:${playlist.id}`);
                          const isToggling = togglingPlaylistId === playlist.id;

                          return (
                            <div
                              key={playlist.id}
                              className={`market-crate-playlist-card ${isExpanded ? 'is-expanded' : ''}`}
                            >
                              <div className="market-crate-playlist-top">
                                <button
                                  type="button"
                                  className="market-crate-playlist-hit"
                                  aria-expanded={isExpanded}
                                  onClick={() => setExpandedPlaylistId(isExpanded ? null : playlist.id)}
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
                                      {(playlist.song_ids || []).length} TRACKS • {playlist.plays ?? 0} PLAYS
                                    </span>
                                  </div>
                                </button>
                                <div className="market-crate-playlist-actions">
                                  <Tooltip
                                    title={playlist.public ? 'Public Playlist' : 'Private Playlist'}
                                    description={playlist.public ? 'Click to make Private' : 'Click to make Public'}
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

                                  <Tooltip title="Delete Playlist" description="Permanently delete this playlist" position="top">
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

                              {isExpanded && resolvedSongs.length > 0 && (
                                <div
                                  className="finder-col-pane playlist-columns-expansion"
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  {resolvedSongs.map((s, idx) => {
                                    const isPlayingTrack =
                                      state.isPlaying &&
                                      state.activeSong?.id === s.id &&
                                      (state.activePlaylistId === playlist.id ||
                                        state.activeContextId === `playlist:${playlist.id}`);
                                    const thumbSrc =
                                      s.image && s.image.trim() !== ''
                                        ? s.image
                                        : '/branding/mark.svg';
                                    const isFallbackThumb = thumbSrc === '/branding/mark.svg';
                                    return (
                                      <div
                                        key={`${s.id}-${idx}`}
                                        className={`finder-col-item ${isPlayingTrack ? 'playing' : ''}`}
                                      >
                                        <button
                                          type="button"
                                          className="finder-col-play-hit"
                                          onClick={() => {
                                            void store.playSong(
                                              s,
                                              resolvedSongs,
                                              playlist.id,
                                              `playlist:${playlist.id}`
                                            );
                                          }}
                                        >
                                          <img
                                            src={thumbSrc}
                                            alt={s.title}
                                            className={`finder-col-thumb ${isFallbackThumb ? 'fallback' : ''}`}
                                            loading="lazy"
                                          />
                                          <span className="finder-col-title">
                                            {s.title}
                                          </span>
                                        </button>
                                        <button
                                          type="button"
                                          className="market-playlist-track-remove-btn"
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            void handleRemovePlaylistSong(playlist.id, s.id);
                                          }}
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
                          );
                        })
                      )}
                    </div>
                  </div>
                </div>

                {/* COLUMN 3: MY VOICES */}
                <div
                  className={`workspace-rack-col ${catalogMobileTab === 'voices' ? 'mobile-active' : ''}`}
                >
                  <div className="workspace-rack-header" data-guide="workspace.voices-heading">
                    <div className="workspace-rack-title">
                      <Mic2 size={12} />
                      <span>MY VOICES</span>
                      <span className="board-section-badge">{voices.length}</span>
                    </div>
                  </div>

                  <div className="workspace-rack-body">
                    {voicesError && (
                      <div className="profile-empty" role="alert">
                        <span className="profile-empty-desc">{voicesError}</span>
                        <Tooltip title="Retry Loading Voices">
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => {
                              void refreshVoices();
                            }}
                          >
                            <RotateCcw size={12} />
                          </Button>
                        </Tooltip>
                      </div>
                    )}
                    {loadingVoices ? (
                      <div className="profile-empty">
                        <span className="profile-empty-title">LOADING VOICES...</span>
                      </div>
                    ) : !voicesError && voices.length === 0 ? (
                      <div className="profile-empty">
                        <span className="profile-empty-title">NO CUSTOM VOICES</span>
                        <span className="profile-empty-desc">
                          Attach a vocal sample in the Studio or save a voice from one of your
                          songs.
                        </span>
                      </div>
                    ) : (
                      <div className="market-grid workspace-rack-grid">
                        {voices.map((voice) => {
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
                                  if (!['queued', 'training'].includes(availability.status)) return null;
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
                  RETURN TO MY SONGS ({filteredSortedFamilies.length})
                </span>
                <ChevronDown size={11} style={{ transform: 'rotate(180deg)' }} />
              </button>
            </div>
          </section>
        </div>
      ) : (
        /* EARN TAB: Published Catalog, Licenses & On-Chain Streaming Analytics */
        <div className="earn-dashboard" data-guide="profile-sections">
          {/* Unified Top Filter & KPI Bar (persistent across LIST <> CHARTS transitions) */}
          {publishedSongsList.length > 0 && (
            <>
              <div
                className={`earn-toolbar ${earnMobileSearchOpen || Boolean(earnSearch) ? 'search-open' : ''}`}
              >
                {/* Network Filter Dropdown (ALL | BASE | SOLANA | TEMPO) - Pinned Far Left */}
                <div className="market-view-select-wrap">
                  <Tooltip
                    title="Network Filter"
                    description={
                      earnNetworkFilter === 'all'
                        ? 'ALL'
                        : earnNetworkFilter.toUpperCase()
                    }
                  >
                    <button
                      ref={earnNetRef}
                      type="button"
                      className={`profile-header-trigger ${earnNetDropdownOpen ? 'open' : ''}`}
                      onClick={() => {
                        setEarnSortDropdownOpen(false);
                        setEarnSourceDropdownOpen(false);
                        setEarnDateDropdownOpen(false);
                        setEarnOverflowStatOpen(false);
                        setEarnMobileStatOpen(false);
                        setEarnNetDropdownOpen((prev) => !prev);
                      }}
                      aria-haspopup="listbox"
                      aria-expanded={earnNetDropdownOpen}
                      aria-label="Filter revenue by network"
                    >
                      {earnNetworkFilter === 'all' ? (
                        <Globe size={12} />
                      ) : (
                        <img
                          src={getNetworkLogo(earnNetworkFilter) || ''}
                          alt=""
                          className="earn-net-logo"
                        />
                      )}
                      <span className="profile-dropdown-label">
                        {earnNetworkFilter === 'all'
                          ? 'ALL'
                          : earnNetworkFilter.toUpperCase()}
                      </span>
                      <ChevronDown size={11} className="market-popover-chevron" />
                    </button>
                  </Tooltip>

                  <Popover
                    open={earnNetDropdownOpen}
                    onClose={() => setEarnNetDropdownOpen(false)}
                    anchorRef={earnNetRef}
                    placement="bottom"
                    align="start"
                    mobileSheet
                    sheetTitle="NETWORK"
                    className="market-popover-menu profile-header-popover"
                    role="listbox"
                    ariaLabel="Filter revenue by network"
                  >
                    <div className="market-popover-list">
                      <button
                        type="button"
                        role="option"
                        aria-selected={earnNetworkFilter === 'all'}
                        className={`market-popover-option ${earnNetworkFilter === 'all' ? 'selected' : ''}`}
                        onClick={() => {
                          setEarnNetworkFilter('all');
                          setEarnNetDropdownOpen(false);
                        }}
                      >
                        <Globe size={12} />
                        <span>ALL</span>
                      </button>
                      {activeNetworkFilters(activeChains).map((item) => {
                        const netKey = item.family;
                        const label = item.label.toUpperCase();
                        const logo = item.logoUrl;
                        return (
                          <button
                            key={netKey}
                            type="button"
                            role="option"
                            aria-selected={earnNetworkFilter === netKey}
                            className={`market-popover-option ${earnNetworkFilter === netKey ? 'selected' : ''}`}
                            onClick={() => {
                              setEarnNetworkFilter(netKey);
                              setEarnNetDropdownOpen(false);
                            }}
                          >
                            {logo && <img src={logo} alt="" className="earn-net-logo" />}
                            <span>{label}</span>
                          </button>
                        );
                      })}
                    </div>
                  </Popover>
                </div>

                {/* Progressive Responsive KPI Strip (Desktop: all 5 inline; Intermediate: 3 inline + overflow; Mobile: compact dropdown) */}
                <div
                  className="earn-kpi-inline-strip"
                  role="group"
                  aria-label="Creator earnings and streaming metrics"
                >
                  {earnKpiItems.map((item) => {
                    const ItemIcon = item.icon;
                    const isPrimaryTier =
                      item.id === 'profit' || item.id === 'plays' || item.id === 'streamed';
                    const isActive = earnSelectedStat === item.id;
                    return (
                      <Tooltip key={item.id} title={item.label} description={item.tooltip}>
                        <button
                          type="button"
                          className={`earn-kpi-inline-pill ${isPrimaryTier ? 'tier-primary' : 'tier-secondary'} ${isActive ? 'active' : ''}`}
                          onClick={() => handleSelectEarnStat(item.id)}
                          aria-pressed={isActive}
                        >
                          <ItemIcon size={11} className="earn-kpi-icon" />
                          <span className="earn-kpi-label">{item.label}</span>
                          <span className="earn-kpi-value">{item.value}</span>
                        </button>
                      </Tooltip>
                    );
                  })}
                </div>

                {/* Intermediate Overflow Dropdown (861px–1120px: AVG RATIO & LICENSES) */}
                <div className="market-view-select-wrap earn-kpi-overflow-wrap">
                  {(() => {
                    const activeSecondary =
                      secondaryEarnKpis.find((k) => k.id === earnSelectedStat) ??
                      secondaryEarnKpis[0];
                    const SecIcon = activeSecondary.icon;
                    const isSecondaryActive =
                      earnSelectedStat === 'ratio' || earnSelectedStat === 'licenses';
                    return (
                      <Tooltip
                        title={activeSecondary.label}
                        description={activeSecondary.tooltip}
                      >
                        <button
                          ref={earnOverflowStatRef}
                          type="button"
                          className={`profile-header-trigger earn-kpi-trigger ${isSecondaryActive ? 'active' : ''} ${earnOverflowStatOpen ? 'open' : ''}`}
                          onClick={() => {
                            setEarnNetDropdownOpen(false);
                            setEarnSortDropdownOpen(false);
                            setEarnSourceDropdownOpen(false);
                            setEarnDateDropdownOpen(false);
                            setEarnMobileStatOpen(false);
                            setEarnOverflowStatOpen((prev) => !prev);
                          }}
                          aria-haspopup="listbox"
                          aria-expanded={earnOverflowStatOpen}
                          aria-label="More earnings stats"
                        >
                          <SecIcon size={11} className="earn-kpi-icon" />
                          <span className="earn-kpi-label">{activeSecondary.label}</span>
                          <span className="earn-kpi-value">{activeSecondary.value}</span>
                          <ChevronDown size={11} className="market-popover-chevron" />
                        </button>
                      </Tooltip>
                    );
                  })()}

                  <Popover
                    open={earnOverflowStatOpen}
                    onClose={() => setEarnOverflowStatOpen(false)}
                    anchorRef={earnOverflowStatRef}
                    placement="bottom"
                    align="start"
                    mobileSheet
                    sheetTitle="MORE STATS"
                    className="market-popover-menu profile-header-popover earn-kpi-popover"
                    role="listbox"
                    ariaLabel="More earnings stats"
                  >
                    <div className="market-popover-list">
                      {secondaryEarnKpis.map((item) => {
                        const ItemIcon = item.icon;
                        return (
                          <button
                            key={item.id}
                            type="button"
                            role="option"
                            aria-selected={earnSelectedStat === item.id}
                            className={`market-popover-option earn-kpi-option ${earnSelectedStat === item.id ? 'selected' : ''}`}
                            onClick={() => handleSelectEarnStat(item.id)}
                          >
                            <span className="earn-kpi-opt-left">
                              <ItemIcon size={12} />
                              <span>{item.label}</span>
                            </span>
                            <span className="earn-kpi-opt-val">{item.value}</span>
                          </button>
                        );
                      })}
                    </div>
                  </Popover>
                </div>

                {/* Compact KPI Stat Selector for Mobile & Small Tablet (<= 860px) */}
                <div className="market-view-select-wrap earn-kpi-select-wrap">
                  <Tooltip title={activeEarnKpi.label} description={activeEarnKpi.tooltip}>
                    <button
                      ref={earnMobileStatRef}
                      type="button"
                      className={`profile-header-trigger earn-kpi-trigger ${earnMobileStatOpen ? 'open' : ''}`}
                      onClick={() => {
                        setEarnNetDropdownOpen(false);
                        setEarnSortDropdownOpen(false);
                        setEarnSourceDropdownOpen(false);
                        setEarnDateDropdownOpen(false);
                        setEarnOverflowStatOpen(false);
                        setEarnMobileStatOpen((prev) => !prev);
                      }}
                      aria-haspopup="listbox"
                      aria-expanded={earnMobileStatOpen}
                      aria-label={`Selected metric: ${activeEarnKpi.label} ${activeEarnKpi.value}. Click for more stats`}
                    >
                      {(() => {
                        const ActiveIcon = activeEarnKpi.icon;
                        return <ActiveIcon size={11} className="earn-kpi-icon" />;
                      })()}
                      <span className="earn-kpi-label">{activeEarnKpi.label}</span>
                      <span className="earn-kpi-value">{activeEarnKpi.value}</span>
                      <ChevronDown size={11} className="market-popover-chevron" />
                    </button>
                  </Tooltip>

                  <Popover
                    open={earnMobileStatOpen}
                    onClose={() => setEarnMobileStatOpen(false)}
                    anchorRef={earnMobileStatRef}
                    placement="bottom"
                    align="start"
                    mobileSheet
                    sheetTitle="METRICS"
                    className="market-popover-menu profile-header-popover earn-kpi-popover"
                    role="listbox"
                    ariaLabel="Creator metrics"
                  >
                    <div className="market-popover-list">
                      {otherEarnKpis.map((item) => {
                        const ItemIcon = item.icon;
                        return (
                          <button
                            key={item.id}
                            type="button"
                            role="option"
                            aria-selected={earnSelectedStat === item.id}
                            className="market-popover-option earn-kpi-option"
                            onClick={() => handleSelectEarnStat(item.id)}
                          >
                            <span className="earn-kpi-opt-left">
                              <ItemIcon size={12} />
                              <span>{item.label}</span>
                            </span>
                            <span className="earn-kpi-opt-val">{item.value}</span>
                          </button>
                        );
                      })}
                    </div>
                  </Popover>
                </div>

                {/* CHARTS Mode Filters: Revenue Source & Date Window */}
                {earnView === 'charts' && (
                  <>
                    {/* Source Filter Dropdown (ALL SOURCES | STREAMS | LICENSES) */}
                    <div className="market-view-select-wrap">
                      <Tooltip
                        title="Revenue Source"
                        description={
                          SOURCE_OPTIONS.find((o) => o.value === earnSourceFilter)?.label ??
                          'ALL SOURCES'
                        }
                      >
                        <button
                          ref={earnSourceRef}
                          type="button"
                          className={`profile-header-trigger ${earnSourceDropdownOpen ? 'open' : ''}`}
                          onClick={() => {
                            setEarnNetDropdownOpen(false);
                            setEarnDateDropdownOpen(false);
                            setEarnOverflowStatOpen(false);
                            setEarnMobileStatOpen(false);
                            setEarnSourceDropdownOpen((prev) => !prev);
                          }}
                          aria-haspopup="listbox"
                          aria-expanded={earnSourceDropdownOpen}
                          aria-label="Filter revenue source"
                        >
                          {earnSourceFilter === 'streams' ? (
                            <Headphones size={11} />
                          ) : earnSourceFilter === 'licenses' ? (
                            <KeyRound size={11} />
                          ) : (
                            <Layers size={11} />
                          )}
                          <span className="profile-dropdown-label">
                            {SOURCE_OPTIONS.find((o) => o.value === earnSourceFilter)?.label ??
                              'ALL SOURCES'}
                          </span>
                          <ChevronDown size={11} className="market-popover-chevron" />
                        </button>
                      </Tooltip>

                      <Popover
                        open={earnSourceDropdownOpen}
                        onClose={() => setEarnSourceDropdownOpen(false)}
                        anchorRef={earnSourceRef}
                        placement="bottom"
                        align="start"
                        mobileSheet
                        sheetTitle="REVENUE SOURCE"
                        className="market-popover-menu profile-header-popover"
                        role="listbox"
                        ariaLabel="Filter revenue source"
                      >
                        <div className="market-popover-list">
                          {SOURCE_OPTIONS.map((opt) => (
                            <button
                              key={opt.value}
                              type="button"
                              role="option"
                              aria-selected={earnSourceFilter === opt.value}
                              className={`market-popover-option ${earnSourceFilter === opt.value ? 'selected' : ''}`}
                              onClick={() => {
                                setEarnSourceFilter(opt.value);
                                setEarnSourceDropdownOpen(false);
                              }}
                            >
                              {opt.value === 'streams' ? (
                                <Headphones size={12} />
                              ) : opt.value === 'licenses' ? (
                                <KeyRound size={12} />
                              ) : (
                                <Layers size={12} />
                              )}
                              <span>{opt.label}</span>
                            </button>
                          ))}
                        </div>
                      </Popover>
                    </div>

                    {/* Date Window Dropdown (LAST 24H | LAST 7D | LAST 30D | LAST 6M) */}
                    <div className="market-view-select-wrap">
                      <Tooltip
                        title="Time Horizon"
                        description={
                          DATE_WINDOW_OPTIONS.find((o) => o.value === earnDateWindow)?.label ??
                          'LAST 30D'
                        }
                      >
                        <button
                          ref={earnDateRef}
                          type="button"
                          className={`profile-header-trigger ${earnDateDropdownOpen ? 'open' : ''}`}
                          onClick={() => {
                            setEarnNetDropdownOpen(false);
                            setEarnSourceDropdownOpen(false);
                            setEarnOverflowStatOpen(false);
                            setEarnMobileStatOpen(false);
                            setEarnDateDropdownOpen((prev) => !prev);
                          }}
                          aria-haspopup="listbox"
                          aria-expanded={earnDateDropdownOpen}
                          aria-label="Select chart time window"
                        >
                          <Calendar size={11} />
                          <span className="profile-dropdown-label">
                            {DATE_WINDOW_OPTIONS.find((o) => o.value === earnDateWindow)?.label ??
                              'LAST 30D'}
                          </span>
                          <ChevronDown size={11} className="market-popover-chevron" />
                        </button>
                      </Tooltip>

                      <Popover
                        open={earnDateDropdownOpen}
                        onClose={() => setEarnDateDropdownOpen(false)}
                        anchorRef={earnDateRef}
                        placement="bottom"
                        align="start"
                        mobileSheet
                        sheetTitle="TIME HORIZON"
                        className="market-popover-menu profile-header-popover"
                        role="listbox"
                        ariaLabel="Select chart time window"
                      >
                        <div className="market-popover-list">
                          {DATE_WINDOW_OPTIONS.map((opt) => (
                            <button
                              key={opt.value}
                              type="button"
                              role="option"
                              aria-selected={earnDateWindow === opt.value}
                              className={`market-popover-option ${earnDateWindow === opt.value ? 'selected' : ''}`}
                              onClick={() => {
                                setEarnDateWindow(opt.value);
                                setEarnDateDropdownOpen(false);
                              }}
                            >
                              <Calendar size={12} />
                              <span>{opt.label}</span>
                            </button>
                          ))}
                        </div>
                      </Popover>
                    </div>
                  </>
                )}

                <div className="earn-toolbar-right">
                  {earnView === 'list' && (
                    <>
                      {/* Search inside Earn List */}
                      <div
                        className={`profile-header-search ${earnMobileSearchOpen || Boolean(earnSearch) ? 'expanded' : ''}`}
                      >
                        <Tooltip title="Search Releases">
                          <button
                            type="button"
                            className="profile-header-search-toggle"
                            onClick={() => {
                              setEarnMobileSearchOpen((prev) => {
                                const next = !prev;
                                if (next) {
                                  setTimeout(() => earnSearchInputRef.current?.focus(), 0);
                                }
                                return next;
                              });
                            }}
                            aria-label="Search published tracks"
                          >
                            <Search size={12} />
                          </button>
                        </Tooltip>
                        <input
                          ref={earnSearchInputRef}
                          type="text"
                          className="profile-header-search-input"
                          placeholder="Search releases..."
                          value={earnSearch}
                          onChange={(e) => setEarnSearch(e.target.value)}
                        />
                        {(earnSearch || earnMobileSearchOpen) && (
                          <button
                            type="button"
                            className="profile-header-search-clear"
                            onClick={() => {
                              setEarnSearch('');
                              setEarnMobileSearchOpen(false);
                            }}
                            aria-label="Clear search"
                          >
                            <X size={11} />
                          </button>
                        )}
                      </div>

                      {/* Sort Dropdown (PROFIT | SOLD | PLAYS | RECENT) */}
                      <div className="market-view-select-wrap">
                        <Tooltip
                          title="Sort Releases"
                          description={
                            earnSort === 'profit'
                              ? 'PROFIT'
                              : earnSort === 'sold'
                                ? 'LICENSES SOLD'
                                : earnSort === 'plays'
                                  ? 'PLAYS'
                                  : 'RECENT'
                          }
                        >
                          <button
                            ref={earnSortRef}
                            type="button"
                            className={`profile-header-trigger ${earnSortDropdownOpen ? 'open' : ''}`}
                            onClick={() => {
                              setEarnNetDropdownOpen(false);
                              setEarnOverflowStatOpen(false);
                              setEarnMobileStatOpen(false);
                              setEarnSortDropdownOpen((prev) => !prev);
                            }}
                            aria-haspopup="listbox"
                            aria-expanded={earnSortDropdownOpen}
                            aria-label="Sort published releases"
                          >
                            {earnSort === 'profit' ? (
                              <DollarSign size={11} />
                            ) : earnSort === 'sold' ? (
                              <Disc3 size={11} />
                            ) : earnSort === 'plays' ? (
                              <Headphones size={11} />
                            ) : (
                              <Clock size={11} />
                            )}
                            <span className="profile-dropdown-label">
                              {earnSort === 'profit'
                                ? 'PROFIT'
                                : earnSort === 'sold'
                                  ? 'SOLD'
                                  : earnSort === 'plays'
                                    ? 'PLAYS'
                                    : 'RECENT'}
                            </span>
                            <ChevronDown size={11} className="market-popover-chevron" />
                          </button>
                        </Tooltip>

                        <Popover
                          open={earnSortDropdownOpen}
                          onClose={() => setEarnSortDropdownOpen(false)}
                          anchorRef={earnSortRef}
                          placement="bottom"
                          align="end"
                          mobileSheet
                          sheetTitle="SORT RELEASES"
                          className="market-popover-menu profile-header-popover"
                          role="listbox"
                          ariaLabel="Sort published releases"
                        >
                          <div className="market-popover-list">
                            <button
                              type="button"
                              role="option"
                              aria-selected={earnSort === 'profit'}
                              className={`market-popover-option ${earnSort === 'profit' ? 'selected' : ''}`}
                              onClick={() => {
                                setEarnSort('profit');
                                setEarnSortDropdownOpen(false);
                              }}
                            >
                              <DollarSign size={12} />
                              <span>PROFIT</span>
                            </button>
                            <button
                              type="button"
                              role="option"
                              aria-selected={earnSort === 'sold'}
                              className={`market-popover-option ${earnSort === 'sold' ? 'selected' : ''}`}
                              onClick={() => {
                                setEarnSort('sold');
                                setEarnSortDropdownOpen(false);
                              }}
                            >
                              <Disc3 size={12} />
                              <span>LICENSES SOLD</span>
                            </button>
                            <button
                              type="button"
                              role="option"
                              aria-selected={earnSort === 'plays'}
                              className={`market-popover-option ${earnSort === 'plays' ? 'selected' : ''}`}
                              onClick={() => {
                                setEarnSort('plays');
                                setEarnSortDropdownOpen(false);
                              }}
                            >
                              <Headphones size={12} />
                              <span>PLAYS</span>
                            </button>
                            <button
                              type="button"
                              role="option"
                              aria-selected={earnSort === 'recent'}
                              className={`market-popover-option ${earnSort === 'recent' ? 'selected' : ''}`}
                              onClick={() => {
                                setEarnSort('recent');
                                setEarnSortDropdownOpen(false);
                              }}
                            >
                              <Clock size={12} />
                              <span>RECENT</span>
                            </button>
                          </div>
                        </Popover>
                      </div>
                    </>
                  )}

                  <Tooltip title="Sync On-Chain Revenue">
                    <button
                      type="button"
                      className="profile-header-icon-btn"
                      onClick={() => void refetchEarnings()}
                      aria-label="Sync on-chain revenue"
                    >
                      <RotateCcw size={12} className={loadingEarnings ? 'spin-icon' : ''} />
                    </button>
                  </Tooltip>
                </div>
              </div>

              {/* Standalone Thin LISTS <> CHARTS View-Selector Bar Below Filters */}
              <div className="earn-view-bar" role="tablist" aria-label="Earn view mode">
                <button
                  type="button"
                  role="tab"
                  aria-selected={earnView === 'list'}
                  className={`earn-view-bar-tab ${earnView === 'list' ? 'active' : ''}`}
                  onClick={() => setEarnView('list')}
                >
                  <List size={11} />
                  <span>LISTS ({filteredEarnSongs.length})</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={earnView === 'charts'}
                  className={`earn-view-bar-tab ${earnView === 'charts' ? 'active' : ''}`}
                  onClick={() => setEarnView('charts')}
                >
                  <BarChart3 size={11} />
                  <span>CHARTS</span>
                </button>
              </div>
            </>
          )}

          {/* Published Releases Catalog Ledger / Visual Charts */}
          <div className="profile-section earn-catalog-section">
            <div className="profile-section-body">
              {publishedSongsList.length === 0 ? (
                <div className="profile-empty">
                  <span className="profile-empty-title">NO PUBLISHED RELEASES YET</span>
                  <span className="profile-empty-desc">
                    Publish a track to start earning from Streaming and Licenses.
                  </span>
                  {draftsCount > 0 && (
                    <Button variant="secondary" size="xs" onClick={() => setActiveTab('workspace')}>
                      <Briefcase size={11} />
                      <span>GO TO WORKSPACE ({draftsCount} DRAFTS)</span>
                    </Button>
                  )}
                </div>
              ) : earnView === 'charts' ? (
                <Earn
                  songs={publishedSongsList}
                  songMetrics={earnAnalytics.allSongMetrics}
                  events={earnAnalytics.events}
                  globalNetworkFilter={earnNetworkFilter}
                  onNetworkFilterChange={setEarnNetworkFilter}
                  earnView={earnView}
                  onEarnViewChange={setEarnView}
                  dateWindow={earnDateWindow}
                  onDateWindowChange={setEarnDateWindow}
                  sourceFilter={earnSourceFilter}
                  onSourceFilterChange={setEarnSourceFilter}
                  hideControlRail
                  onRefresh={() => void refetchEarnings()}
                  isRefreshing={loadingEarnings}
                  onSelectSong={(song) => {
                    const isPlayingThis = state.isPlaying && state.activeSong?.id === song.id;
                    if (isPlayingThis) {
                      void store.setPlaying(false);
                    } else {
                      void store.playSong(song, filteredEarnSongs, null, 'workspace:published', false, {
                        domain: 'workspace',
                        id: 'workspace:published',
                        label: 'Workspace · Published',
                        isPrivate: false,
                      });
                    }
                  }}
                />
              ) : filteredEarnSongs.length === 0 ? (
                <div className="profile-empty">
                  <span className="profile-empty-title">NO MATCHING RELEASES</span>
                  <span className="profile-empty-desc">
                    Try clearing your search or switching the network filter.
                  </span>
                </div>
              ) : (
                <div className="earn-list-table" role="table" aria-label="Published releases ledger">
                  <div className="earn-list-header" role="row">
                    <div className="earn-list-th earn-cell-track" role="columnheader">
                      RELEASE
                    </div>
                    <div className="earn-list-th earn-cell-network" role="columnheader">
                      NETWORK
                    </div>
                    <div className="earn-list-th earn-cell-profit" role="columnheader">
                      PROFIT
                    </div>
                    <div className="earn-list-th earn-cell-licenses" role="columnheader">
                      LICENSES
                    </div>
                    <div className="earn-list-th earn-cell-metrics" role="columnheader">
                      PLAYS
                    </div>
                    <div className="earn-list-th earn-cell-actions" role="columnheader">
                      ACTIONS
                    </div>
                  </div>
                  <div className="earn-list-body" role="rowgroup">
                    {filteredEarnSongs.map((song) => renderAssetItem(song))}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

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
          void queryClient.invalidateQueries({ queryKey: ['albums'] });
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
          void queryClient.invalidateQueries({ queryKey: ['albums'] });
        }}
      />

      {/* 1-Click Album Assignment Modal */}
      <Modal
        isOpen={Boolean(albumTargetSong)}
        onClose={() => setAlbumTargetSong(null)}
        title="ALBUM"
        size="sm"
      >
        {albumTargetSong && (
          <div className="profile-modal-body">
            <div className="market-playlist-modal-target">{albumTargetSong.title}</div>

            <div className="market-playlist-modal-list">
              {albums.length === 0 ? (
                <div className="market-playlist-modal-empty">Create an album below</div>
              ) : (
                albums.map((album) => {
                  const alreadyIn = albumTargetSong.album_id === album.id;
                  const albumTrackCount = state.songs.filter((s) => s.album_id === album.id).length;
                  return (
                    <button
                      key={album.id}
                      type="button"
                      className={`market-playlist-modal-option ${alreadyIn ? 'in-playlist' : ''}`}
                      disabled={assigningAlbumId === album.id}
                      onClick={() => void handleToggleSongInAlbum(album, albumTargetSong)}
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
              onSubmit={(e) => void handleCreateAlbum(e, albumTargetSong)}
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
        onClose={() => !deletingCatalogItem && setConfirmDeleteAlbum(null)}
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
                disabled={deletingCatalogItem}
              >
                CANCEL
              </Button>
              <Button
                variant="danger"
                size="sm"
                disabled={deletingCatalogItem}
                onClick={async () => {
                  setDeletingCatalogItem(true);
                  try {
                    await handleDeleteAlbum(confirmDeleteAlbum);
                    setConfirmDeleteAlbum(null);
                  } finally {
                    setDeletingCatalogItem(false);
                  }
                }}
              >
                {deletingCatalogItem ? 'DELETING...' : 'DELETE ALBUM'}
              </Button>
            </div>
          </div>
        )}
      </Modal>

      {/* Delete Playlist Confirmation */}
      <Modal
        isOpen={Boolean(confirmDeletePlaylist)}
        onClose={() => !deletingCatalogItem && setConfirmDeletePlaylist(null)}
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
                disabled={deletingCatalogItem}
              >
                CANCEL
              </Button>
              <Button
                variant="danger"
                size="sm"
                disabled={deletingCatalogItem}
                onClick={async () => {
                  setDeletingCatalogItem(true);
                  try {
                    await handleDeletePlaylist(confirmDeletePlaylist);
                    setConfirmDeletePlaylist(null);
                  } finally {
                    setDeletingCatalogItem(false);
                  }
                }}
              >
                {deletingCatalogItem ? 'DELETING...' : 'DELETE PLAYLIST'}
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
            const album = updated.album_id ? albumsMap.get(updated.album_id) : null;
            const payload = songToShareData(
              updated,
              nickname?.trim() || activeAddress || updated.creator,
              true,
              album?.cover || null
            );
            saveMintSuccessForShare(payload);
            setShareData(payload);
            setShowShareDialog(true);
            return true;
          }
          return false;
        }}
        pending={Boolean(publicPending)}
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
