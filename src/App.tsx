import React, { useState, useEffect, useRef } from 'react';
import { ArrowLeft, AlertTriangle } from 'lucide-react';
import { Layout, Route } from './components/layout';
import { Button } from './components/button';
import { Studio } from './pages/studio';
import { Profile } from './pages/profile';
import { Dashboard } from './pages/dashboard';
import { Market } from './pages/market';
import { Editor } from './pages/editor';
import { Video } from './pages/video';
import { SongPage } from './pages/song';
import { store } from './lib/store';
import { bus } from './lib/bus';
import { Song } from './lib/schema';
import { api } from './lib/api';
import { useSelectedUserAddress } from './hooks/use-address';
import { useSongs } from './hooks/use-songs';
import { readProject, readSongs, writeProject, readCachedProfile } from './lib/cache';
import {
  parseRoute,
  editorId,
  editorPath,
  videoId,
  videoPath,
  marketCreator,
  marketSong,
  navigateToCreator,
  replaceSongUrl,
  normalizeSlugKey,
} from './lib/routes';
import { GuideProvider } from './components/guide/tour';
import './styles/styles.css';

function readCachedSong(id: string | null, readAddress?: string | null): Song | null {
  if (!id) return null;
  if (readAddress) {
    const project = readProject(id, readAddress);
    if (project?.song) return project.song;
    const mySongs = readSongs(readAddress);
    const hit = mySongs?.find((s) => s.id === id);
    if (hit) return hit;
  }
  const fromStore = store.getState().songs.find((s) => s.id === id);
  if (fromStore) return fromStore;
  if (store.getState().editingSong?.id === id) return store.getState().editingSong;
  try {
    const saved = sessionStorage.getItem('rawchunks_video_song') || sessionStorage.getItem('rawchunks_editing_song');
    if (saved) {
      const parsed = JSON.parse(saved);
      if (parsed?.id === id) return parsed;
    }
  } catch { }
  return null;
}

export const App: React.FC = () => {
  useSongs();
  const { readAddress, accountId, isReconnecting } = useSelectedUserAddress();

  const [editorError, setEditorError] = useState<string | null>(null);
  const [videoError, setVideoError] = useState<string | null>(null);

  const readSongTarget = (pathname: string): { creator: string; slug: string; songId?: string } | null => {
    const creator = marketCreator(pathname);
    const slug = marketSong(pathname);
    if (!creator || !slug) return null;
    const state = window.history.state as { songId?: unknown } | null;
    const stateSongId = typeof state?.songId === 'string' && state.songId.trim() ? state.songId.trim() : undefined;
    return { creator, slug, songId: stateSongId };
  };

  const [route, setRoute] = useState<Route>(() => parseRoute(window.location.pathname));
  const [songId, setSongId] = useState(() => editorId(window.location.pathname));
  const [videoSongId, setVideoSongId] = useState(() => videoId(window.location.pathname));
  const [viewSong, setViewSong] = useState(() => readSongTarget(window.location.pathname));
  const lastNonSongRouteRef = useRef<Route>(route === 'song' ? 'market' : route);
  const lastNonWorkstationRouteRef = useRef<Route>(
    route === 'editor' || route === 'video' || route === 'song' ? 'profile' : route
  );

  const [editingSong, setEditingSong] = useState<Song | null>(() => {
    const id = editorId(window.location.pathname);
    return readCachedSong(id, readAddress);
  });

  const [videoSong, setVideoSong] = useState<Song | null>(() => {
    const id = videoId(window.location.pathname);
    return readCachedSong(id, readAddress);
  });

  const prevAccountIdRef = useRef<string | null>(accountId);

  useEffect(() => {
    const prev = prevAccountIdRef.current;
    if (prev && ((!accountId && !isReconnecting) || (accountId && prev !== accountId))) {
      setEditingSong(null);
      setEditorError(null);
      setVideoSong(null);
      setVideoError(null);
      if (route === 'editor' || route === 'video') {
        setRoute('studio');
        setSongId(null);
        setVideoSongId(null);
        window.history.replaceState(null, '', '/studio');
      }
    }
    prevAccountIdRef.current = accountId;
  }, [accountId, isReconnecting, route]);

  useEffect(() => {
    const exitWorkstations = () => {
      setEditingSong(null);
      setEditorError(null);
      setVideoSong(null);
      setVideoError(null);
      setRoute((current) => {
        if (current === 'editor' || current === 'video') {
          setSongId(null);
          setVideoSongId(null);
          window.history.replaceState(null, '', '/studio');
          return 'studio';
        }
        return current;
      });
    };
    const unsubLogout = bus.onRemoteLogout(exitWorkstations);
    const unsubSwitch = bus.onRemoteAccountSwitch(exitWorkstations);
    return () => {
      unsubLogout();
      unsubSwitch();
    };
  }, []);

  useEffect(() => {
    if (route !== 'song') {
      lastNonSongRouteRef.current = route;
    }
    if (route !== 'editor' && route !== 'video' && route !== 'song') {
      lastNonWorkstationRouteRef.current = route;
    }
    if (route === 'editor' || route === 'video') {
      void store.setPlaying(false);
    }
  }, [route]);

  useEffect(() => {
    const handlePopState = () => {
      const next = parseRoute(window.location.pathname);
      setRoute(next);
      const edId = editorId(window.location.pathname);
      const vidId = videoId(window.location.pathname);
      setSongId(edId);
      setVideoSongId(vidId);
      const target = readSongTarget(window.location.pathname);
      const active = store.getState().activeSong;
      if (target && !target.songId && active) {
        const matchesActive =
          active.id === target.slug ||
          normalizeSlugKey(active.title) === normalizeSlugKey(target.slug);
        setViewSong({ ...target, songId: matchesActive ? active.id : undefined });
      } else {
        setViewSong(target);
      }
      setEditorError(null);
      setVideoError(null);
      setEditingSong((current) => (current?.id === edId ? current : readCachedSong(edId, readAddress)));
      setVideoSong((current) => (current?.id === vidId ? current : readCachedSong(vidId, readAddress)));
    };

    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [readAddress]);

  useEffect(() => {
    if (route === 'editor' && editingSong && editingSong.id !== songId) {
      setSongId(editingSong.id);
      window.history.replaceState(null, '', editorPath(editingSong.id));
    }
  }, [route, editingSong, songId]);

  useEffect(() => {
    if (route === 'video' && videoSong && videoSong.id !== videoSongId) {
      setVideoSongId(videoSong.id);
      window.history.replaceState(null, '', videoPath(videoSong.id));
    }
  }, [route, videoSong, videoSongId]);

  const routeRef = useRef<Route>(route);
  routeRef.current = route;
  const viewSongRef = useRef(viewSong);
  viewSongRef.current = viewSong;
  const lastSyncedSongIdRef = useRef<string | null>(store.getState().activeSong?.id ?? null);

  useEffect(() => {
    return store.subscribe((s) => {
      const nextActive = s.activeSong;
      const prevSyncedId = lastSyncedSongIdRef.current;
      if (!nextActive?.id) {
        lastSyncedSongIdRef.current = null;
        return;
      }
      if (prevSyncedId === nextActive.id) return;
      lastSyncedSongIdRef.current = nextActive.id;

      if (routeRef.current !== 'song') return;
      const currentView = viewSongRef.current;
      const isViewingSyncedSong =
        !currentView ||
        !prevSyncedId ||
        currentView.songId === prevSyncedId ||
        s.transitionDirection !== 'direct';
      if (!isViewingSyncedSong) return;

      const cachedProfile = readCachedProfile(nextActive.creator);
      const nextCreator = cachedProfile?.nickname?.trim() || nextActive.creator?.trim() || 'rawchunks';
      const nextSlug = nextActive.title?.trim() || nextActive.id;

      const applySwitch = () => {
        setViewSong({ creator: nextCreator, slug: nextSlug, songId: nextActive.id });
        replaceSongUrl(nextCreator, nextSlug, nextActive.id);
      };

      const prefersReduced =
        typeof window !== 'undefined' &&
        window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      const doc = document as Document & { startViewTransition?: (cb: () => void) => { finished: Promise<void> } };
      if (!prefersReduced && typeof doc.startViewTransition === 'function') {
        try {
          document.documentElement.dataset.songTransition = s.transitionDirection;
          const vt = doc.startViewTransition(applySwitch);
          vt?.finished?.finally(() => {
            delete document.documentElement.dataset.songTransition;
          });
          return;
        } catch {
          delete document.documentElement.dataset.songTransition;
        }
      }
      applySwitch();
    });
  }, []);

  useEffect(() => {
    if (route === 'editor' && !editingSong) {
      if (!songId) {
        setEditorError('Choose a song from Workspace to open the editor');
        return;
      }
      if (!readAddress) {
        if (!isReconnecting) setEditorError('Connect the creator wallet to open this song');
        return;
      }
      let mounted = true;
      setEditorError(null);
      const loadTargetSong = async () => {
        try {
          const response = await api.fetch(`/api/songs/${encodeURIComponent(songId)}`, { userAddress: readAddress });
          const data = await response.json();
          if (!response.ok) throw new Error(data.error || 'Could not open this song');
          if (!mounted) return;
          const target = Array.isArray(data) ? data[0] : (data?.song || data);
          if (target && target.id) {
            setEditingSong(target);
            store.setEditingSong(target);
            try { sessionStorage.setItem('rawchunks_editing_song', JSON.stringify(target)); } catch { }
            if (Array.isArray(data?.stems) && Array.isArray(data?.takes)) {
              writeProject({ song: target, stems: data.stems, takes: data.takes, commits: [] }, readAddress);
            }
          } else {
            setEditorError('Song not found');
          }
        } catch (error: any) {
          if (mounted) setEditorError(error?.message || 'Could not open this song');
        }
      };

      loadTargetSong();
      return () => { mounted = false; };
    }
    return undefined;
  }, [route, editingSong, readAddress, isReconnecting, songId]);

  useEffect(() => {
    if (route === 'video' && !videoSong) {
      if (!videoSongId) {
        setVideoError('Choose a song from Workspace to open Video Studio');
        return undefined;
      }
      if (!readAddress) {
        if (!isReconnecting) setVideoError('Connect the creator wallet to direct this video');
        return undefined;
      }
      let mounted = true;
      setVideoError(null);
      const loadVideoTarget = async () => {
        try {
          const response = await api.fetch(`/api/songs/${encodeURIComponent(videoSongId)}`, { userAddress: readAddress });
          const data = await response.json();
          if (!response.ok) throw new Error(data.error || 'Could not open this song');
          if (!mounted) return;
          const target = Array.isArray(data) ? data[0] : (data?.song || data);
          if (target && target.id) {
            setVideoSong(target);
            try { sessionStorage.setItem('rawchunks_video_song', JSON.stringify(target)); } catch { }
          } else {
            setVideoError('Song not found');
          }
        } catch (error: any) {
          if (mounted) setVideoError(error?.message || 'Could not open this song');
        }
      };
      loadVideoTarget();
      return () => { mounted = false; };
    }
    return undefined;
  }, [route, videoSong, readAddress, isReconnecting, videoSongId]);

  useEffect(() => {
    if (route !== 'editor' || !editingSong?.metadata_cid || !readAddress) return;
    let current = true;
    setEditorError(null);
    api.fetch(`/api/songs/${encodeURIComponent(editingSong.id)}/version`, { method: 'POST', userAddress: readAddress })
      .then(async response => {
        const song = await response.json();
        if (!response.ok) throw new Error(song.error || 'Could not open a song version');
        if (!current) return;
        setEditingSong(song);
        store.setEditingSong(song);
        if (!store.getState().songs.some(item => item.id === song.id)) store.addSong(song);
        sessionStorage.setItem('rawchunks_editing_song', JSON.stringify(song));
        setSongId(song.id);
        window.history.replaceState(null, '', editorPath(song.id));
      })
      .catch(error => { if (current) setEditorError(error.message); });
    return () => { current = false; };
  }, [route, editingSong, readAddress]);

  const navigate = (nextRoute: Route, id?: string) => {
    setRoute(nextRoute);
    const path = nextRoute === 'profile' ? 'profile' : nextRoute;
    const url =
      nextRoute === 'editor' && id
        ? editorPath(id)
        : nextRoute === 'video' && id
          ? videoPath(id)
          : `/${path}`;
    window.history.pushState(null, '', url);
    if (nextRoute === 'market') {
      window.dispatchEvent(new PopStateEvent('popstate'));
    }
  };

  const handleEditSong = (song: Song, initialSelection?: { start: number; end: number }) => {
    setSongId(song.id);
    setEditingSong(song);
    store.setEditingSong(song);
    try {
      sessionStorage.setItem('rawchunks_editing_song', JSON.stringify(song));
      if (initialSelection && Number.isFinite(initialSelection.start) && Number.isFinite(initialSelection.end)) {
        sessionStorage.setItem(
          'rawchunks_editor_selection',
          JSON.stringify({
            songId: song.id,
            family: song.family ?? song.id,
            start: initialSelection.start,
            end: initialSelection.end,
          }),
        );
      } else {
        sessionStorage.removeItem('rawchunks_editor_selection');
      }
    } catch { }
    navigate('editor', song.id);
  };

  const handleDirectVideo = (song: Song) => {
    setVideoSongId(song.id);
    setVideoSong(song);
    try {
      sessionStorage.setItem('rawchunks_video_song', JSON.stringify(song));
    } catch { }
    navigate('video', song.id);
  };

  const resolveWorkstationReturnRoute = (): Route => {
    const prev = lastNonWorkstationRouteRef.current;
    if (prev === 'dashboard' || prev === 'profile' || prev === 'studio' || prev === 'market') {
      return prev;
    }
    return 'profile';
  };

  const handleBackFromEditor = () => {
    setEditingSong(null);
    store.setEditingSong(null);
    try {
      sessionStorage.removeItem('rawchunks_editing_song');
    } catch { }
    navigate(resolveWorkstationReturnRoute());
  };

  const handleBackFromVideo = () => {
    setVideoSong(null);
    setVideoSongId(null);
    try {
      sessionStorage.removeItem('rawchunks_video_song');
    } catch { }
    navigate(resolveWorkstationReturnRoute());
  };

  return (
    <GuideProvider activePage={route === 'song' ? 'market' : route === 'video' ? 'editor' : route}>
      <Layout current={route} onNavigate={navigate}>
        {route === 'studio' && <Studio onEditSong={handleEditSong} />}
        {route === 'profile' && <Profile onEditSong={handleEditSong} onDirectVideo={handleDirectVideo} onNavigate={navigate} />}
        {route === 'dashboard' && <Dashboard onEditSong={handleEditSong} onDirectVideo={handleDirectVideo} onNavigate={navigate} />}
        {route === 'market' && <Market />}
        {route === 'song' && viewSong && (
          <SongPage
            creatorSlug={viewSong.creator}
            songSlug={viewSong.slug}
            songId={viewSong.songId}
            onBack={() => {
              const fallback = lastNonSongRouteRef.current;
              if (fallback && fallback !== 'song' && fallback !== 'editor' && fallback !== 'video') {
                navigate(fallback);
              } else {
                navigateToCreator(viewSong.creator);
              }
            }}
          />
        )}
        {route === 'editor' && editingSong && !editingSong.metadata_cid && (
          <Editor song={editingSong} onBack={handleBackFromEditor} />
        )}
        {route === 'editor' && (!editingSong || editingSong.metadata_cid) && (
          <div className="editor-status-screen">
            <div className="workstation-status-topbar">
              <Button variant="ghost" size="xs" data-guide="editor.back" onClick={handleBackFromEditor}>
                <ArrowLeft size={12} />
                <span>BACK</span>
              </Button>
              <span className="workstation-status-title">AUDIO EDITOR</span>
            </div>
            <div className="workstation-status-body">
              {editorError ? (
                <div className="alert alert-error" role="alert">
                  <AlertTriangle size={14} aria-hidden="true" />
                  <span>{editorError}</span>
                </div>
              ) : (
                <span>Opening song…</span>
              )}
            </div>
          </div>
        )}
        {route === 'video' && videoSong && (
          <Video
            song={videoSong}
            onBack={handleBackFromVideo}
            onSongUpdated={(updated) => {
              setVideoSong(updated);
              store.updateSong(updated.id, { video: updated.video ?? null });
              try {
                sessionStorage.setItem('rawchunks_video_song', JSON.stringify(updated));
              } catch { }
            }}
          />
        )}
        {route === 'video' && !videoSong && (
          <div className="editor-status-screen">
            <div className="workstation-status-topbar">
              <Button variant="ghost" size="xs" data-guide="editor.back" onClick={handleBackFromVideo}>
                <ArrowLeft size={12} />
                <span>BACK</span>
              </Button>
              <span className="workstation-status-title">VIDEO STUDIO</span>
            </div>
            <div className="workstation-status-body">
              {videoError ? (
                <div className="alert alert-error" role="alert">
                  <AlertTriangle size={14} aria-hidden="true" />
                  <span>{videoError}</span>
                </div>
              ) : (
                <span>Opening Video Studio…</span>
              )}
            </div>
          </div>
        )}
      </Layout>
    </GuideProvider>
  );
};
