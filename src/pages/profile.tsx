import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { ChevronDown, Disc3, Layers, ListMusic, Lock, Mic2, User } from 'lucide-react';
import { CreatorCard } from '@/components/creator/card';
import { sanitizeCreatorNickname } from '@/components/creator/catalog';
import { closeProfileModal, openProfileModal } from '@/components/creator/modal';
import { CreatorTrigger } from '@/components/dashboard/withdraw';
import { draftCanLeave, prepareViews, useGuideOwner } from '@/components/guide/owners';
import { Albums } from '@/components/profile/albums';
import { Browser } from '@/components/profile/browser';
import { Playlists } from '@/components/profile/playlists';
import { Voices } from '@/components/profile/voices';
import { ShareModal } from '@/components/share/modal';
import { AlbumModal } from '@/components/songs/album';
import { MultiAlbumModal } from '@/components/songs/albums';
import { Report } from '@/components/songs/check';
import { EditSongModal } from '@/components/songs/edit';
import { PublishModal } from '@/components/songs/publish';
import { TracklistModal } from '@/components/songs/tracklist';
import { Button } from '@/components/ui/button';
import { Confirm } from '@/components/ui/confirm';
import { Deck, type DeckStage } from '@/components/ui/deck';
import { Glitch } from '@/components/ui/glitch';
import { Tabs, type TabItem } from '@/components/ui/tabs';
import { useSelectedUserAddress } from '@/hooks/use-address';
import {
  invalidateAlbumRelatedCaches,
  resolveAlbumSongs,
  resolveSongAlbumSummary,
  useCreatorAlbums,
} from '@/hooks/use-albums';
import { useCatalog } from '@/hooks/use-catalog';
import { useLicensedSongs } from '@/hooks/use-license';
import {
  deletePlaylistApi,
  removeSongFromPlaylistApi,
  useCreatorPlaylists,
} from '@/hooks/use-playlists';
import { usePayouts } from '@/hooks/use-payouts';
import { useProfile } from '@/hooks/use-profile';
import { usePublic } from '@/hooks/use-public';
import { useLikes } from '@/hooks/use-social';
import { useCreatorSongs, useSongs } from '@/hooks/use-songs';
import { useMobile } from '@/hooks/use-viewport';
import { useVoices } from '@/hooks/use-voices';
import { canonical } from '@/lib/address';
import { keys } from '@/lib/api/keys';
import { openGate } from '@/lib/gate';
import { navigateToCreator, type Route } from '@/lib/routes';
import type { Album, Playlist, Song } from '@/lib/schema';
import {
  clearMintSuccessShare,
  getMintSuccessForShare,
  saveMintSuccessForShare,
  songToShareData,
  type MintShareData,
} from '@/lib/share';
import { groupSongs } from '@/lib/songs/meta';
import {
  readWorkspaceView,
  resolveAccountStorageKey,
  writeWorkspaceView,
} from '@/lib/storage/account';
import { readSongs } from '@/lib/storage/catalog';
import { store, useStore } from '@/lib/store';

type Stage = 'songs' | 'library';
type LibraryTab = 'albums' | 'playlists' | 'voices';
type TracklistTarget = { kind: 'album'; id: string } | { kind: 'playlist'; id: string } | { kind: 'liked' };
type DeleteTarget =
  | { kind: 'album'; item: Album }
  | { kind: 'playlist'; item: Playlist }
  | { kind: 'songs'; ids: string[] };

const PAGE_LIMIT = 100;
const LIBRARY_TABS: TabItem<LibraryTab>[] = [
  { id: 'albums', icon: <Disc3 size={11} />, label: <span className="workspace-library-tab-label">ALBUMS</span> },
  { id: 'playlists', icon: <ListMusic size={11} />, label: <span className="workspace-library-tab-label">PLAYLISTS</span> },
  { id: 'voices', icon: <Mic2 size={11} />, label: <span className="workspace-library-tab-label">VOICES</span> },
];

export interface Props {
  onEditSong: (song: Song, initialSelection?: { start: number; end: number }) => void;
  onDirectVideo: (song: Song) => void;
  onNavigate?: (route: Route) => void;
  className?: string;
}

export const Profile: React.FC<Props> = ({ onEditSong, onDirectVideo, onNavigate, className = '' }) => {
  const { readAddress, isReconnecting } = useSelectedUserAddress();
  const activeAddress = readAddress ? canonical(readAddress) : null;
  const queryClient = useQueryClient();
  const isMobile = useMobile();

  const activeSongId = useStore((s) => s.activeSong?.id ?? null);
  const isPlaying = useStore((s) => s.isPlaying);
  const activePlaylistId = useStore((s) => s.activePlaylistId);
  const activeContextId = useStore((s) => s.activeContextId);

  const [workspaceStage, setWorkspaceStage] = useState<Stage>(() => {
    if (typeof window === 'undefined') return 'songs';
    return new URLSearchParams(window.location.search).get('stage') === 'library'
      ? 'library'
      : 'songs';
  });
  const [libraryMobileTab, setLibraryMobileTab] = useState<LibraryTab>(() => {
    if (typeof window === 'undefined') return 'albums';
    const tab = new URLSearchParams(window.location.search).get('tab');
    return tab === 'voices' || tab === 'playlists' || tab === 'albums' ? tab : 'albums';
  });

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const syncFromSearch = () => {
      const params = new URLSearchParams(window.location.search);
      const stage = params.get('stage');
      const tab = params.get('tab');
      if (stage === 'library') setWorkspaceStage('library');
      if (tab === 'voices' || tab === 'playlists' || tab === 'albums') {
        setLibraryMobileTab(tab);
      }
    };
    window.addEventListener('popstate', syncFromSearch);
    return () => window.removeEventListener('popstate', syncFromSearch);
  }, []);
  const accountKey = resolveAccountStorageKey(activeAddress);
  const hydratedAccountRef = useRef(accountKey);
  const [columnFolder, setColumnFolder] = useState(
    () => readWorkspaceView(activeAddress)?.folder || 'all',
  );
  const [mobileInspectorOpen, setMobileInspectorOpen] = useState(false);
  const [activeSongsCount, setActiveSongsCount] = useState<number | null>(null);

  useEffect(() => {
    if (hydratedAccountRef.current === accountKey) return;
    hydratedAccountRef.current = accountKey;
    setColumnFolder(readWorkspaceView(activeAddress)?.folder || 'all');
  }, [accountKey, activeAddress]);

  useEffect(() => {
    if (!accountKey || hydratedAccountRef.current !== accountKey) return;
    writeWorkspaceView(activeAddress, { folder: columnFolder });
  }, [accountKey, activeAddress, columnFolder]);

  const [editingDetailsSong, setEditingDetailsSong] = useState<Song | null>(null);
  const [publishConfirmSong, setPublishConfirmSong] = useState<Song | null>(null);
  const [checkReportSong, setCheckReportSong] = useState<Song | null>(null);
  const [albumTargetSongs, setAlbumTargetSongs] = useState<Song[]>([]);
  const [albumStudioOpen, setAlbumStudioOpen] = useState(false);
  const [editingAlbum, setEditingAlbum] = useState<Album | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null);
  const [tracklist, setTracklist] = useState<TracklistTarget | null>(null);
  const [shareData, setShareData] = useState<MintShareData | null>(null);

  useEffect(() => {
    const data = getMintSuccessForShare();
    if (data) setShareData(data);
  }, []);

  const creatorSongsQuery = useCreatorSongs(activeAddress, PAGE_LIMIT);
  const songs = useMemo<Song[]>(() => {
    if (!activeAddress && !isReconnecting) return [];
    if (creatorSongsQuery.data) return creatorSongsQuery.data;
    return activeAddress ? readSongs(activeAddress) ?? [] : [];
  }, [activeAddress, isReconnecting, creatorSongsQuery.data]);

  const loading = Boolean(activeAddress) && !creatorSongsQuery.data && !creatorSongsQuery.isError && creatorSongsQuery.isPending;
  const error = activeAddress && creatorSongsQuery.isError
    ? (creatorSongsQuery.error instanceof Error ? creatorSongsQuery.error.message : 'Could not load your songs')
    : null;

  const { data: publicSongs = [], error: publicSongsError } = useSongs();
  const { data: albums = [], isLoading: loadingAlbums } = useCreatorAlbums(activeAddress);
  const { data: myPlaylists = [], isLoading: loadingPlaylists } = useCreatorPlaylists(activeAddress);
  const licensed = useLicensedSongs(publicSongs, Boolean(activeAddress));
  const { voices, loading: loadingVoices, error: voicesError, refresh: refreshVoices } = useVoices(activeAddress);
  const { nickname, avatar, bio, banner, socials, isCreator: profileIsCreator } = useProfile(activeAddress);
  const payouts = usePayouts(Boolean(activeAddress));
  const { toggle: togglePublic, pending: publicPending } = usePublic();
  const { likedSongIds, toggleLike } = useLikes(activeAddress);

  const catalog = useCatalog({
    activeAddress,
    albums,
    songs,
    onSongUpdated: useCallback((songId: string, updates: Partial<Song>) => {
      setAlbumTargetSongs((prev) =>
        prev.map((item) => (item.id === songId ? { ...item, ...updates } : item)),
      );
    }, []),
    onSongDeleted: useCallback(() => setMobileInspectorOpen(false), []),
    onAlbumDeleted: useCallback((album: Album) => {
      setColumnFolder((prev) => (prev === `album:${album.id}` ? 'all' : prev));
      setTracklist((prev) => (prev?.kind === 'album' && prev.id === album.id ? null : prev));
    }, []),
  });

  const formattedAddress = activeAddress ? `${activeAddress.slice(0, 6)}...${activeAddress.slice(-4)}` : '';
  const sanitizedNickname = useMemo(() => sanitizeCreatorNickname(nickname, activeAddress) || '', [nickname, activeAddress]);

  const allKnownSongsById = useMemo(() => {
    const map = new Map<string, Song>();
    for (const s of publicSongs) map.set(s.id, s);
    for (const s of songs) map.set(s.id, s);
    return map;
  }, [publicSongs, songs]);

  const likedSongs = useMemo(
    () => likedSongIds.map((id) => allKnownSongsById.get(id)).filter((s): s is Song => Boolean(s)),
    [likedSongIds, allKnownSongsById],
  );
  const workspaceFamilies = useMemo(
    () =>
      groupSongs(songs.filter((s) => !s.is_remix && !s.source))
        .map((versions) => versions.filter((s) => !s.public && !s.chain_song_id))
        .filter((versions) => versions.length > 0),
    [songs],
  );
  const publishedSongsList = useMemo(() => songs.filter((s) => Boolean(s.public || s.chain_song_id)), [songs]);
  const allUserRemixSongs = useMemo(() => songs.filter((s) => Boolean(s.is_remix || s.source)), [songs]);
  const remixSongs = useMemo(() => allUserRemixSongs.filter((s) => !s.public && !s.chain_song_id), [allUserRemixSongs]);
  const unforkedLicensedSongs = useMemo(() => {
    const forkedIds = new Set(allUserRemixSongs.map((s) => s.source).filter((id): id is string => Boolean(id)));
    return licensed.songs.filter((s) => !s.source && !s.is_remix && !forkedIds.has(s.id));
  }, [licensed.songs, allUserRemixSongs]);
  const totalLicensesCount = remixSongs.length + unforkedLicensedSongs.length;

  const guideView = { workspaceStage, libraryMobileTab, columnFolder, editingDetailsSong, publishConfirmSong, mobileInspectorOpen };
  const guideViewRef = useRef(guideView);
  guideViewRef.current = guideView;

  useGuideOwner({
    id: 'workspace',
    scope: activeAddress ?? 'guest',
    handles: (step) => ['W1', 'W2', 'W3', 'W4', 'K1', 'K2', 'K3', 'K4', 'K5', 'K6', 'K7'].includes(step.id),
    prepare: ({ step, bind }) => {
      const candidate = workspaceFamilies.map((v) => v[0])[0] ?? songs.find((s) => !s.public && !s.tx_hash) ?? songs[0];
      const songId = bind('song', candidate?.id);
      const song = songs.find((s) => s.id === songId);
      const patch: Partial<typeof guideView> = {};

      if (['W1', 'W2', 'W3', 'W4', 'K1', 'K5', 'K7'].includes(step.id)) {
        patch.columnFolder = 'all';
        patch.workspaceStage = 'songs';
      }
      if (step.id === 'K2') {
        patch.columnFolder = 'licenses';
        patch.workspaceStage = 'songs';
      }
      if (step.id === 'K3') {
        patch.libraryMobileTab = 'albums';
        patch.workspaceStage = 'library';
      }
      if (step.id === 'K4') {
        patch.libraryMobileTab = 'voices';
        patch.workspaceStage = 'library';
      }
      if (step.id === 'K6') openProfileModal(activeAddress);
      const privateSong = song && !song.public && !song.tx_hash;
      if (step.id === 'W2' && privateSong) patch.editingDetailsSong = song;
      if (step.id === 'W4' && song && !song.public) patch.publishConfirmSong = song;
      if (['W3', 'K5', 'K7'].includes(step.id) && song && isMobile) patch.mobileInspectorOpen = true;

      const view = prepareViews(
        guideView,
        () => guideViewRef.current,
        {
          workspaceStage: setWorkspaceStage,
          libraryMobileTab: setLibraryMobileTab,
          columnFolder: setColumnFolder,
          editingDetailsSong: setEditingDetailsSong,
          publishConfirmSong: setPublishConfirmSong,
          mobileInspectorOpen: setMobileInspectorOpen,
        },
        patch,
      );
      const canLeave = () => draftCanLeave('song-details') && draftCanLeave('profile');
      const result = {
        ...view,
        canLeave,
        leave: () => {
          if (step.id === 'K6' && draftCanLeave('profile')) closeProfileModal();
          if (canLeave()) view.leave?.();
        },
      };
      if ((step.id === 'W2' && !privateSong) || (step.id === 'W4' && (!song || song.public))) {
        return { ...result, target: 'workspace.songs-heading', description: 'This step needs a private draft in MY SONGS.' };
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

  const handlePlayMyAlbum = useCallback(
    (album: Album) => {
      if (isPlaying && activeContextId === `album:${album.id}`) {
        void store.setPlaying(false);
        return;
      }
      const resolved = resolveAlbumSongs(album, songs);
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
    },
    [isPlaying, activeContextId, songs],
  );

  const handleRemovePlaylistSong = async (playlistId: string, songId: string) => {
    if (!activeAddress) return;
    try {
      await removeSongFromPlaylistApi(playlistId, songId, activeAddress);
      await queryClient.invalidateQueries({ queryKey: keys.playlists.all });
      toast.success('Track removed from playlist');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not remove track');
    }
  };

  const handleDeletePlaylist = async (playlist: Playlist) => {
    if (!activeAddress) return;
    try {
      await deletePlaylistApi(playlist.id, activeAddress);
      setTracklist((prev) => (prev?.kind === 'playlist' && prev.id === playlist.id ? null : prev));
      await queryClient.invalidateQueries({ queryKey: keys.playlists.all });
      toast.success(`Deleted playlist "${playlist.title}"`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not delete playlist');
    }
  };

  const activeSongsForAlbumModal = useMemo(
    () => albumTargetSongs.map((target) => songs.find((s) => s.id === target.id) ?? target),
    [albumTargetSongs, songs],
  );

  const modalTracklist = useMemo(() => {
    if (!tracklist) return null;
    if (tracklist.kind === 'album') {
      const album = catalog.albumsMap.get(tracklist.id);
      if (!album) return null;
      const list = resolveAlbumSongs(album, songs);
      const ctxId = `album:${album.id}`;
      return {
        title: album.title,
        subtitle: album.description || album.concept || undefined,
        cover: album.cover?.trim() || list[0]?.image || null,
        songs: list,
        ctxId,
        playlistId: null as string | null,
        album,
        playlist: null as Playlist | null,
      };
    }
    if (tracklist.kind === 'liked') {
      return {
        title: 'LIKED TRACKS',
        subtitle: undefined,
        cover: null,
        songs: likedSongs,
        ctxId: 'liked-crate',
        playlistId: null as string | null,
        album: null as Album | null,
        playlist: null as Playlist | null,
      };
    }
    const playlist = myPlaylists.find((p) => p.id === tracklist.id);
    if (!playlist) return null;
    const list = (playlist.song_ids || []).map((id) => allKnownSongsById.get(id)).filter((s): s is Song => Boolean(s));
    return {
      title: playlist.title,
      subtitle: playlist.description || undefined,
      cover: playlist.cover?.trim() || list[0]?.image || null,
      songs: list,
      ctxId: `playlist:${playlist.id}`,
      playlistId: playlist.id,
      album: null as Album | null,
      playlist,
    };
  }, [tracklist, catalog.albumsMap, songs, likedSongs, myPlaylists, allKnownSongsById]);

  const libraryCount = albums.length + myPlaylists.length + voices.length;
  const totalSongsCount = workspaceFamilies.length + totalLicensesCount;

  const stages: DeckStage<Stage>[] = [
    {
      id: 'songs',
      label: 'My Songs',
      content: (
        <Browser
          activeAddress={activeAddress}
          isReconnecting={isReconnecting}
          songs={songs}
          pageLimit={PAGE_LIMIT}
          fetchedSongsCount={creatorSongsQuery.data?.length ?? 0}
          workspaceFamilies={workspaceFamilies}
          publishedSongsCount={publishedSongsList.length}
          remixSongs={remixSongs}
          unforkedLicensedSongs={unforkedLicensedSongs}
          totalLicensesCount={totalLicensesCount}
          albums={albums}
          albumsMap={catalog.albumsMap}
          nickname={nickname}
          loading={loading}
          error={error}
          licensesLoading={licensed.loading}
          licensesError={publicSongsError || licensed.error || null}
          columnFolder={columnFolder}
          onSelectFolder={setColumnFolder}
          mobileInspectorOpen={mobileInspectorOpen}
          onMobileInspectorOpenChange={setMobileInspectorOpen}
          isMobile={isMobile}
          publicPending={Boolean(publicPending)}
          libraryCount={libraryCount}
          onOpenLibrary={() => setWorkspaceStage('library')}
          onNavigate={onNavigate}
          onAddToAlbum={(s) => setAlbumTargetSongs([s])}
          onBatchAddToAlbum={setAlbumTargetSongs}
          onEditDetails={setEditingDetailsSong}
          onEditSong={(s) => onEditSong(s)}
          onDirectVideo={onDirectVideo}
          onShare={(s, albumCover) =>
            setShareData(songToShareData(s, nickname?.trim() || activeAddress || s.creator, false, albumCover))
          }
          onDownload={(s) => void catalog.downloadTrack(s)}
          onDelete={(id) => void catalog.removeTrack(id)}
          onBatchDelete={(ids) => setDeleteTarget({ kind: 'songs', ids })}
          batchBusy={catalog.batchDeleting}
          onPublishClick={setPublishConfirmSong}
          onCheckOriginality={setCheckReportSong}
          onActiveCountChange={setActiveSongsCount}
        />
      ),
    },
    {
      id: 'library',
      label: 'Library and Voices',
      content: (
        <div className="profile-section workspace-stage-panel workspace-library-stage">
          <div className="board-section-separator workspace-stage-header">
            <div className="board-section-left">
              <span className="market-stage-num">02</span>
              <Layers size={12} />
              <span className="profile-section-title">LIBRARY</span>
              <span className="board-section-badge">{libraryCount}</span>
            </div>
            <Tabs
              value={libraryMobileTab}
              items={LIBRARY_TABS}
              onChange={setLibraryMobileTab}
              ariaLabel="Library sections"
              className="market-pulse-mobile-tabs workspace-library-mobile-tabs"
              tabClassName="market-pulse-mobile-tab"
            />
          </div>

          <div className="workspace-library-rack">
            <Albums
              activeAddress={activeAddress}
              albums={albums}
              songs={songs}
              loading={loadingAlbums}
              togglingAlbumId={catalog.togglingAlbumId}
              mobileActive={libraryMobileTab === 'albums'}
              onCreateAlbum={() => {
                setEditingAlbum(null);
                setAlbumStudioOpen(true);
              }}
              onEditAlbum={(alb) => {
                setEditingAlbum(alb);
                setAlbumStudioOpen(true);
              }}
              onTogglePublic={(alb) => void catalog.toggleAlbumPublic(alb)}
              onDeleteAlbum={(item) => setDeleteTarget({ kind: 'album', item })}
              onOpenTracklist={(id) => setTracklist({ kind: 'album', id })}
              onPlayAlbum={handlePlayMyAlbum}
            />
            <Playlists
              activeAddress={activeAddress}
              playlists={myPlaylists}
              likedSongs={likedSongs}
              allKnownSongsById={allKnownSongsById}
              loading={loadingPlaylists}
              mobileActive={libraryMobileTab === 'playlists'}
              onOpenTracklist={(id) => setTracklist(id === 'liked-tracks' ? { kind: 'liked' } : { kind: 'playlist', id })}
              onDeletePlaylist={(item) => setDeleteTarget({ kind: 'playlist', item })}
            />
            <Voices
              activeAddress={activeAddress}
              voices={voices}
              songs={songs}
              allKnownSongsById={allKnownSongsById}
              loading={loadingVoices}
              error={voicesError}
              mobileActive={libraryMobileTab === 'voices'}
              onRefresh={() => void refreshVoices()}
            />
          </div>

          <button type="button" className="market-stage-peek-cue" onClick={() => setWorkspaceStage('songs')}>
            <span className="market-stage-peek-num">01 //</span>
            <span className="market-stage-peek-label">
              RETURN TO MY SONGS ({activeSongsCount ?? totalSongsCount})
            </span>
            <ChevronDown size={11} className="is-flipped" />
          </button>
        </div>
      ),
    },
  ];

  return (
    <div className={`profile-container ${className}`.trim()}>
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
            onClick={() => setWorkspaceStage('songs')}
            aria-label={`01 Songs (${totalSongsCount})`}
          >
            <span className="market-stage-num">01</span>
            <Lock size={11} className="market-stage-icon" />
            <span className="market-stage-label">SONGS</span>
            <span className="workspace-stage-pill-count">{totalSongsCount}</span>
          </button>
          <button
            type="button"
            className={`market-stage-pill ${workspaceStage === 'library' ? 'active' : ''}`}
            onClick={() => setWorkspaceStage('library')}
            aria-label={`02 Library (${libraryCount})`}
          >
            <span className="market-stage-num">02</span>
            <Layers size={11} className="market-stage-icon" />
            <span className="market-stage-label">LIBRARY</span>
            <span className="workspace-stage-pill-count">{libraryCount}</span>
          </button>
        </nav>
      </div>

      {activeAddress ? (
        <div className="profile-profile-bar">
          <CreatorCard
            variant="profile"
            address={activeAddress}
            songs={publishedSongsList}
            nickname={nickname}
            avatar={avatar}
            bio={bio}
            banner={banner}
            socials={socials}
            badgeSlot={
              <CreatorTrigger
                variant="profile"
                payouts={payouts}
                isVerifiedOverride={Boolean(profileIsCreator)}
              />
            }
            onEdit={() => openProfileModal(activeAddress)}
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
              <Button variant="primary" size="sm" onClick={() => void openGate({ steps: ['login'], force: true })}>
                SIGN IN
              </Button>
            </div>
          )}
        </div>
      )}

      <Deck
        active={workspaceStage}
        stages={stages}
        onChange={setWorkspaceStage}
        className="workspace-snap-deck"
        stageClassName="workspace-snap-stage"
        ariaLabel="Workspace stages"
        dataGuide="profile-sections"
      />

      <TracklistModal
        open={Boolean(modalTracklist)}
        title={modalTracklist?.title || ''}
        subtitle={modalTracklist?.subtitle}
        cover={modalTracklist?.cover}
        songs={modalTracklist?.songs ?? []}
        activeSongId={
          modalTracklist &&
          (activeContextId === modalTracklist.ctxId ||
            (modalTracklist.playlistId && activePlaylistId === modalTracklist.playlistId))
            ? activeSongId
            : null
        }
        isPlaying={Boolean(
          modalTracklist &&
            isPlaying &&
            (activeContextId === modalTracklist.ctxId ||
              (modalTracklist.playlistId && activePlaylistId === modalTracklist.playlistId)),
        )}
        onPlayAll={
          modalTracklist
            ? () => {
                if (modalTracklist.album) {
                  handlePlayMyAlbum(modalTracklist.album);
                } else if (
                  isPlaying &&
                  (activeContextId === modalTracklist.ctxId ||
                    (modalTracklist.playlistId && activePlaylistId === modalTracklist.playlistId))
                ) {
                  void store.setPlaying(false);
                } else if (modalTracklist.songs.length > 0) {
                  void store.playCollection(
                    modalTracklist.songs,
                    modalTracklist.ctxId,
                    modalTracklist.playlistId,
                    modalTracklist.playlist
                      ? {
                          domain: 'playlist',
                          id: modalTracklist.ctxId,
                          label: modalTracklist.playlist.title,
                          isPrivate:
                            !modalTracklist.playlist.public &&
                            modalTracklist.songs.every((s) => !s.public),
                        }
                      : undefined,
                  );
                }
              }
            : undefined
        }
        onPlaySong={(song) => {
          if (!modalTracklist) return;
          if (isPlaying && activeSongId === song.id && activeContextId === modalTracklist.ctxId) {
            void store.setPlaying(false);
          } else if (modalTracklist.album) {
            void store.playSong(song, modalTracklist.songs, null, modalTracklist.ctxId, false, {
              domain: 'album',
              id: modalTracklist.ctxId,
              label: modalTracklist.album.title,
              isPrivate: modalTracklist.songs.every((item) => !item.public),
            });
          } else {
            void store.playSong(song, modalTracklist.songs, modalTracklist.playlistId, modalTracklist.ctxId);
          }
        }}
        onRemoveSong={(song) => {
          if (!tracklist) return;
          if (tracklist.kind === 'album') void catalog.removeSongFromAlbum(tracklist.id, song.id);
          else if (tracklist.kind === 'liked') toggleLike(song.id);
          else void handleRemovePlaylistSong(tracklist.id, song.id);
        }}
        onEdit={
          modalTracklist?.album
            ? () => {
                const target = modalTracklist.album;
                setTracklist(null);
                setEditingAlbum(target);
                setAlbumStudioOpen(true);
              }
            : undefined
        }
        onClose={() => setTracklist(null)}
      />

      <AlbumModal
        isOpen={albumStudioOpen}
        onClose={() => {
          setAlbumStudioOpen(false);
          setEditingAlbum(null);
        }}
        album={editingAlbum}
        activeAddress={activeAddress}
        songs={songs}
        onSaved={() => void invalidateAlbumRelatedCaches(queryClient)}
      />

      <EditSongModal
        isOpen={Boolean(editingDetailsSong)}
        onClose={() => setEditingDetailsSong(null)}
        song={editingDetailsSong}
        activeAddress={activeAddress}
        albums={albums}
        onAlbumsChanged={() => void invalidateAlbumRelatedCaches(queryClient)}
      />

      <MultiAlbumModal
        open={activeSongsForAlbumModal.length > 0}
        songs={activeSongsForAlbumModal}
        albums={albums}
        onToggle={(albumId) => {
          const alb = catalog.albumsMap.get(albumId);
          if (alb && activeSongsForAlbumModal.length > 0) {
            void catalog.toggleSongsInAlbum(alb, activeSongsForAlbumModal);
          }
        }}
        onCreateAlbum={async (title) => {
          if (activeSongsForAlbumModal.length > 0) {
            await catalog.createAlbumAndAttachSongs(title, activeSongsForAlbumModal);
          }
        }}
        onClose={() => setAlbumTargetSongs([])}
        busy={Boolean(catalog.assigningAlbumId || catalog.creatingAlbum)}
      />

      <Confirm
        isOpen={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        onConfirm={async () => {
          if (!deleteTarget) return;
          if (deleteTarget.kind === 'album') await catalog.removeAlbum(deleteTarget.item);
          else if (deleteTarget.kind === 'playlist') await handleDeletePlaylist(deleteTarget.item);
          else await catalog.removeTracks(deleteTarget.ids);
          setDeleteTarget(null);
        }}
        title={
          deleteTarget?.kind === 'album'
            ? 'DELETE ALBUM'
            : deleteTarget?.kind === 'playlist'
              ? 'DELETE PLAYLIST'
              : deleteTarget
                ? `DELETE ${deleteTarget.ids.length} ${deleteTarget.ids.length === 1 ? 'TRACK' : 'TRACKS'}`
                : 'DELETE'
        }
        description={
          deleteTarget?.kind === 'album' ? (
            <>
              Delete album <strong>{deleteTarget.item.title}</strong>? Tracks inside will remain in your workspace.
            </>
          ) : deleteTarget?.kind === 'playlist' ? (
            <>
              Permanently delete playlist <strong>{deleteTarget.item.title}</strong>?
            </>
          ) : deleteTarget ? (
            <>
              Permanently delete{' '}
              <strong>
                {deleteTarget.ids.length} {deleteTarget.ids.length === 1 ? 'selected track' : 'selected tracks'}
              </strong>
              ? This cannot be undone.
            </>
          ) : null
        }
        confirmLabel={
          deleteTarget?.kind === 'album'
            ? 'DELETE ALBUM'
            : deleteTarget?.kind === 'playlist'
              ? 'DELETE PLAYLIST'
              : 'DELETE'
        }
        busyLabel="DELETING…"
      />

      <PublishModal
        isOpen={Boolean(publishConfirmSong)}
        onClose={() => setPublishConfirmSong(null)}
        song={publishConfirmSong}
        activeAddress={activeAddress}
        formattedAddress={formattedAddress}
        albums={albums}
        onConfirm={async (song, pricing) => {
          const updated = await togglePublic(song, pricing);
          if (updated && updated.public) {
            const summary = resolveSongAlbumSummary(updated, catalog.albumsMap, albums);
            const payload = songToShareData(
              updated,
              nickname?.trim() || activeAddress || updated.creator,
              true,
              summary.primaryAlbum?.cover || null,
            );
            saveMintSuccessForShare(payload);
            setShareData(payload);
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

      <Report
        isOpen={Boolean(checkReportSong)}
        onClose={() => setCheckReportSong(null)}
        song={checkReportSong}
        onEditSection={(target, range) => {
          setCheckReportSong(null);
          onEditSong(target, range);
        }}
      />

      <ShareModal
        isOpen={Boolean(shareData)}
        onClose={() => {
          clearMintSuccessShare();
          setShareData(null);
        }}
        data={shareData}
      />
    </div>
  );
};
