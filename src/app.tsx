import React, { Suspense, lazy, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, ArrowLeft } from 'lucide-react';
import { GuideProvider } from '@/components/guide/tour';
import { Layout } from '@/components/layout';
import { Button } from '@/components/ui/button';
import { useSelectedUserAddress } from '@/hooks/use-address';
import { useSongs } from '@/hooks/use-songs';
import { useWorkstation } from '@/hooks/use-workstation';
import { bus } from '@/lib/bus';
import {
  editorId,
  editorPath,
  marketCreator,
  marketPath,
  marketSong,
  navigateToCreator,
  normalizeSlugKey,
  parseRoute,
  replaceSongUrl,
  videoId,
  videoPath,
  type Route,
} from '@/lib/routes';
import type { Song } from '@/lib/schema';
import { readCachedProfile } from '@/lib/storage/catalog';
import { registerQueryClient, store, useStore } from '@/lib/store';
import { Dashboard } from './pages/dashboard';
import { Market } from './pages/market';
import { Profile } from './pages/profile';
import { SongPage } from './pages/song';
import { Studio } from './pages/studio';
import './styles/styles.css';

const Editor = lazy(() => import('./pages/editor').then((m) => ({ default: m.Editor })));
const Video = lazy(() => import('./pages/video').then((m) => ({ default: m.Video })));
const Verify = lazy(() => import('./pages/verify').then((m) => ({ default: m.Verify })));

function teardownDawEngine(): void {
  bus.release('daw');
  void import('@/lib/daw/engine')
    .then(({ dawEngine }) => {
      dawEngine.stopTransport();
      dawEngine.resetProject();
    })
    .catch((err) => {
      console.warn('[app] Failed to tear down audio editor engine:', err);
    });
}

const EDITOR_DIP_ATTEMPT_KEY = 'rc:editor:dip-attempt';
const EDITOR_RETURN_HANDOFF_KEY = 'rc:editor:return';

interface EditorReturnHandoff {
  route: Route;
  path: string | null;
  song: { creator: string; slug: string; songId?: string } | null;
}

/**
 * Determines whether transitioning to `nextRoute` must perform a full document navigation
 * so the `/editor(.*)` `Document-Isolation-Policy: isolate-and-credentialless` response header
 * establishes `crossOriginIsolated === true` (enabling `SharedArrayBuffer`).
 * Guarded by `lastAttemptUrl` so browsers without DIP never enter a reload loop.
 */
export function shouldUseIsolatedEditorNavigation(
  nextRoute: Route,
  url: string,
  crossOriginIsolated: boolean,
  lastAttemptUrl: string | null,
): boolean {
  return nextRoute === 'editor' && !crossOriginIsolated && lastAttemptUrl !== url;
}

function readEditorReturnHandoff(): EditorReturnHandoff | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.sessionStorage.getItem(EDITOR_RETURN_HANDOFF_KEY);
    if (!raw) return null;
    window.sessionStorage.removeItem(EDITOR_RETURN_HANDOFF_KEY);
    const parsed = JSON.parse(raw) as Partial<EditorReturnHandoff>;
    if (!parsed || typeof parsed.route !== 'string') return null;
    return {
      route: parsed.route as Route,
      path: typeof parsed.path === 'string' ? parsed.path : null,
      song: parsed.song && typeof parsed.song.creator === 'string' && typeof parsed.song.slug === 'string'
        ? parsed.song
        : null,
    };
  } catch {
    return null;
  }
}

function writeEditorReturnHandoff(handoff: EditorReturnHandoff): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(EDITOR_RETURN_HANDOFF_KEY, JSON.stringify(handoff));
  } catch {
    /* ignore storage quota errors */
  }
}

function readDipAttemptUrl(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.sessionStorage.getItem(EDITOR_DIP_ATTEMPT_KEY);
  } catch {
    return null;
  }
}

function writeDipAttemptUrl(url: string | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (url) {
      window.sessionStorage.setItem(EDITOR_DIP_ATTEMPT_KEY, url);
    } else {
      window.sessionStorage.removeItem(EDITOR_DIP_ATTEMPT_KEY);
    }
  } catch {
    /* ignore storage quota errors */
  }
}

function readHistoryDepth(): number {
  if (typeof window === 'undefined') return 0;
  const state = window.history.state as { appDepth?: unknown } | null;
  return typeof state?.appDepth === 'number' && Number.isFinite(state.appDepth)
    ? Math.max(0, state.appDepth)
    : 0;
}

function readSongTarget(pathname: string): { creator: string; slug: string; songId?: string } | null {
  const creator = marketCreator(pathname);
  const slug = marketSong(pathname);
  if (!creator || !slug) return null;
  const state = window.history.state as { songId?: unknown } | null;
  const stateSongId = typeof state?.songId === 'string' && state.songId.trim() ? state.songId.trim() : undefined;
  return { creator, slug, songId: stateSongId };
}

function WorkstationStatus({
  title,
  label,
  error,
  onBack,
}: {
  title: string;
  label: string;
  error?: string | null;
  onBack: () => void;
}) {
  return (
    <div className="editor-status-screen">
      <div className="workstation-status-topbar">
        <Button variant="ghost" size="xs" data-guide="editor.back" onClick={onBack}>
          <ArrowLeft size={12} />
          <span>BACK</span>
        </Button>
        <span className="workstation-status-title">{title}</span>
      </div>
      <div className="workstation-status-body">
        {error ? (
          <div className="alert alert-error" role="alert">
            <AlertTriangle size={14} aria-hidden="true" />
            <span>{error}</span>
          </div>
        ) : (
          <span>{label}</span>
        )}
      </div>
    </div>
  );
}

export const App: React.FC = () => {
  const queryClient = useQueryClient();
  useEffect(() => {
    registerQueryClient(queryClient);
  }, [queryClient]);
  useSongs();
  const { readAddress, accountId, isReconnecting } = useSelectedUserAddress();

  const [route, setRoute] = useState<Route>(() => parseRoute(window.location.pathname));
  const [songId, setSongId] = useState(() => editorId(window.location.pathname));
  const [videoSongId, setVideoSongId] = useState(() => videoId(window.location.pathname));
  const [viewSong, setViewSong] = useState(() => readSongTarget(window.location.pathname));

  const initialReturnHandoff = useRef<EditorReturnHandoff | null>(
    route === 'editor' ? readEditorReturnHandoff() : null,
  );
  const lastNonSongRouteRef = useRef<Route>(route === 'song' ? 'market' : route);
  const lastNonWorkstationRouteRef = useRef<Route>(
    route === 'editor'
      ? (initialReturnHandoff.current?.route ?? 'profile')
      : route === 'video'
        ? 'profile'
        : route,
  );
  const lastWorkstationSongRef = useRef<{ creator: string; slug: string; songId?: string } | null>(
    route === 'song' ? viewSong : (initialReturnHandoff.current?.song ?? null),
  );
  const lastWorkstationPathRef = useRef<string | null>(
    route === 'market' ? window.location.pathname : (initialReturnHandoff.current?.path ?? null),
  );
  const appHistoryDepthRef = useRef<number>(readHistoryDepth());

  useEffect(() => {
    if (typeof window !== 'undefined' && window.crossOriginIsolated) {
      writeDipAttemptUrl(null);
    }
  }, []);

  const editor = useWorkstation({
    kind: 'editing',
    active: route === 'editor',
    songId,
    setSongId,
    readAddress,
    isReconnecting,
  });

  const video = useWorkstation({
    kind: 'video',
    active: route === 'video',
    songId: videoSongId,
    setSongId: setVideoSongId,
    readAddress,
    isReconnecting,
  });

  const { reset: resetEditor, syncFromHistory: syncEditorHistory } = editor;
  const { reset: resetVideo, syncFromHistory: syncVideoHistory } = video;

  const prevAccountIdRef = useRef<string | null>(accountId);
  useEffect(() => {
    const prev = prevAccountIdRef.current;
    if (prev && ((!accountId && !isReconnecting) || (accountId && prev !== accountId))) {
      resetEditor();
      resetVideo();
      if (route === 'editor' || route === 'video') {
        setRoute('studio');
        setSongId(null);
        setVideoSongId(null);
        window.history.replaceState(null, '', '/studio');
      }
    }
    prevAccountIdRef.current = accountId;
  }, [accountId, isReconnecting, route, resetEditor, resetVideo]);

  useEffect(() => {
    const exitWorkstations = () => {
      resetEditor();
      resetVideo();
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
  }, [resetEditor, resetVideo]);

  const prevRouteRef = useRef<Route>(route);
  useEffect(() => {
    if (prevRouteRef.current === 'editor' && route !== 'editor') {
      teardownDawEngine();
    }
    prevRouteRef.current = route;
    if (route !== 'song' && route !== 'editor' && route !== 'video') {
      lastNonSongRouteRef.current = route;
    }
    if (route !== 'editor' && route !== 'video') {
      lastNonWorkstationRouteRef.current = route;
      if (route === 'market') {
        lastWorkstationPathRef.current = window.location.pathname;
      }
    }
    if (route === 'editor' || route === 'video') {
      void store.setPlaying(false);
    }
  }, [route]);

  useEffect(() => {
    const handlePopState = () => {
      const state = window.history.state as { appDepth?: unknown } | null;
      appHistoryDepthRef.current =
        typeof state?.appDepth === 'number' && Number.isFinite(state.appDepth)
          ? Math.max(0, state.appDepth)
          : Math.max(0, appHistoryDepthRef.current - 1);
      const next = parseRoute(window.location.pathname);
      const currentPath = `${window.location.pathname}${window.location.search}`;
      if (
        shouldUseIsolatedEditorNavigation(
          next,
          currentPath,
          Boolean(window.crossOriginIsolated),
          readDipAttemptUrl(),
        )
      ) {
        writeDipAttemptUrl(currentPath);
        window.location.assign(currentPath);
        return;
      }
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
      syncEditorHistory(edId);
      syncVideoHistory(vidId);
    };

    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [syncEditorHistory, syncVideoHistory]);

  const routeRef = useRef<Route>(route);
  routeRef.current = route;
  const viewSongRef = useRef(viewSong);
  viewSongRef.current = viewSong;
  if (route === 'song' && viewSong) {
    lastWorkstationSongRef.current = viewSong;
  }
  const lastSyncedSongIdRef = useRef<string | null>(store.getState().activeSong?.id ?? null);
  const viewTransitionActiveRef = useRef(false);

  useEffect(() => {
    return useStore.subscribe(
      (s) => s.activeSong,
      (nextActive) => {
        const s = useStore.getState();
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

        if (
          currentView &&
          (currentView.songId === nextActive.id ||
            (normalizeSlugKey(currentView.creator) === normalizeSlugKey(nextCreator) &&
              normalizeSlugKey(currentView.slug) === normalizeSlugKey(nextSlug)))
        ) {
          return;
        }

        const applySwitch = () => {
          setViewSong({ creator: nextCreator, slug: nextSlug, songId: nextActive.id });
          replaceSongUrl(nextCreator, nextSlug, nextActive.id);
        };

        const prefersReduced =
          typeof window !== 'undefined' &&
          window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
        const hasActiveVideo = Boolean(
          nextActive.video?.trim() ||
            document.querySelector('.song-bg-video'),
        );
        const doc = document as Document & { startViewTransition?: (cb: () => void) => { finished: Promise<void> } };
        if (
          !prefersReduced &&
          !viewTransitionActiveRef.current &&
          !hasActiveVideo &&
          typeof doc.startViewTransition === 'function'
        ) {
          try {
            viewTransitionActiveRef.current = true;
            document.documentElement.dataset.songTransition = s.transitionDirection;
            const vt = doc.startViewTransition(() => {
              flushSync(applySwitch);
            });
            if (vt?.finished) {
              void vt.finished
                .catch((err) => {
                  console.warn('[app] Song view transition ended early:', err);
                })
                .finally(() => {
                  viewTransitionActiveRef.current = false;
                  delete document.documentElement.dataset.songTransition;
                });
            } else {
              viewTransitionActiveRef.current = false;
              delete document.documentElement.dataset.songTransition;
            }
            return;
          } catch (err) {
            console.warn('[app] Failed to start song view transition:', err);
            viewTransitionActiveRef.current = false;
            delete document.documentElement.dataset.songTransition;
          }
        }
        applySwitch();
      },
    );
  }, []);

  const navigate = (nextRoute: Route, id?: string) => {
    const previousRoute = routeRef.current;
    const path = nextRoute === 'profile' ? 'workspace' : nextRoute;
    const url =
      nextRoute === 'editor' && id
        ? editorPath(id)
        : nextRoute === 'video' && id
          ? videoPath(id)
          : `/${path}`;
    if (
      typeof window !== 'undefined' &&
      shouldUseIsolatedEditorNavigation(
        nextRoute,
        url,
        Boolean(window.crossOriginIsolated),
        readDipAttemptUrl(),
      )
    ) {
      writeEditorReturnHandoff({
        route: lastNonWorkstationRouteRef.current,
        path: lastWorkstationPathRef.current,
        song: lastWorkstationSongRef.current,
      });
      writeDipAttemptUrl(url);
      window.location.assign(url);
      return;
    }
    setRoute(nextRoute);
    const nextDepth = appHistoryDepthRef.current + 1;
    appHistoryDepthRef.current = nextDepth;
    window.history.pushState({ fromApp: true, appDepth: nextDepth }, '', url);
    if (nextRoute === 'market' && previousRoute === 'market') {
      window.dispatchEvent(new PopStateEvent('popstate'));
    }
  };

  const handleEditSong = (song: Song, initialSelection?: { start: number; end: number }) => {
    if (routeRef.current === 'market') {
      lastWorkstationPathRef.current = window.location.pathname;
    } else if (routeRef.current === 'song' && viewSongRef.current) {
      lastWorkstationSongRef.current = viewSongRef.current;
    }
    editor.open(song, initialSelection);
    navigate('editor', song.id);
  };

  const handleDirectVideo = (song: Song) => {
    if (routeRef.current === 'market') {
      lastWorkstationPathRef.current = window.location.pathname;
    } else if (routeRef.current === 'song' && viewSongRef.current) {
      lastWorkstationSongRef.current = viewSongRef.current;
    }
    video.open(song);
    navigate('video', song.id);
  };

  const resolveWorkstationReturnRoute = (): Route => {
    const prev = lastNonWorkstationRouteRef.current;
    if (
      prev === 'dashboard' ||
      prev === 'profile' ||
      prev === 'studio' ||
      prev === 'market' ||
      (prev === 'song' && Boolean(lastWorkstationSongRef.current))
    ) {
      return prev;
    }
    return 'profile';
  };

  const returnFromWorkstation = () => {
    const targetRoute = resolveWorkstationReturnRoute();
    if (targetRoute === 'song') {
      const target = lastWorkstationSongRef.current;
      if (target) {
        setViewSong(target);
        setRoute('song');
        appHistoryDepthRef.current = 0;
        window.history.pushState(
          { fromApp: true, appDepth: 0, ...(target.songId ? { songId: target.songId } : {}) },
          '',
          marketPath(target.creator, target.slug),
        );
        return;
      }
    }
    if (targetRoute === 'market') {
      const savedPath = lastWorkstationPathRef.current;
      if (savedPath && savedPath.startsWith('/') && parseRoute(savedPath) === 'market') {
        setRoute('market');
        const nextDepth = appHistoryDepthRef.current + 1;
        appHistoryDepthRef.current = nextDepth;
        window.history.pushState({ fromApp: true, appDepth: nextDepth }, '', savedPath);
        return;
      }
    }
    navigate(targetRoute);
  };

  const canNavigateBackInApp = (): boolean => appHistoryDepthRef.current > 0;

  const handleBackFromEditor = () => {
    teardownDawEngine();
    editor.close();
    setSongId(null);
    returnFromWorkstation();
  };

  const handleBackFromVideo = () => {
    video.close();
    setVideoSongId(null);
    returnFromWorkstation();
  };

  return (
    <GuideProvider activePage={route === 'song' ? 'market' : route === 'video' ? 'editor' : route === 'verify' ? 'studio' : route}>
      <Layout current={route} onNavigate={navigate}>
        {route === 'studio' && <Studio onEditSong={handleEditSong} />}
        {route === 'profile' && <Profile onEditSong={handleEditSong} onDirectVideo={handleDirectVideo} onNavigate={navigate} />}
        {route === 'dashboard' && <Dashboard onEditSong={handleEditSong} onDirectVideo={handleDirectVideo} onNavigate={navigate} />}
        {route === 'market' && <Market onEditSong={handleEditSong} />}
        {route === 'verify' && (
          <Suspense
            fallback={
              <WorkstationStatus title="VERIFY AUDIO" label="Loading verifier…" onBack={() => navigate('studio')} />
            }
          >
            <Verify onBack={() => navigate('studio')} />
          </Suspense>
        )}
        {route === 'song' && viewSong && (
          <SongPage
            creatorSlug={viewSong.creator}
            songSlug={viewSong.slug}
            songId={viewSong.songId}
            onEditSong={handleEditSong}
            onOpenVerify={() => navigate('verify')}
            onBack={() => {
              if (canNavigateBackInApp()) {
                window.history.back();
                return;
              }
              const fallback = lastNonSongRouteRef.current;
              if (fallback && fallback !== 'song' && fallback !== 'editor' && fallback !== 'video') {
                navigate(fallback);
              } else {
                navigateToCreator(viewSong.creator);
              }
            }}
          />
        )}
        {route === 'editor' && editor.song && (!editor.song.metadata_cid || !readAddress) && (
          <Suspense
            fallback={
              <WorkstationStatus title="AUDIO EDITOR" label="Opening song…" onBack={handleBackFromEditor} />
            }
          >
            <Editor song={editor.song} onBack={handleBackFromEditor} />
          </Suspense>
        )}
        {route === 'editor' && (!editor.song || (editor.song.metadata_cid && readAddress)) && (
          <WorkstationStatus
            title="AUDIO EDITOR"
            label="Opening song…"
            error={editor.error}
            onBack={handleBackFromEditor}
          />
        )}
        {route === 'video' && video.song && (
          <Suspense
            fallback={
              <WorkstationStatus title="VIDEO STUDIO" label="Opening Video Studio…" onBack={handleBackFromVideo} />
            }
          >
            <Video
              song={video.song}
              onBack={handleBackFromVideo}
              onSongUpdated={(updated) => {
                video.update(updated);
                store.updateSong(updated.id, { video: updated.video ?? null });
              }}
            />
          </Suspense>
        )}
        {route === 'video' && !video.song && (
          <WorkstationStatus
            title="VIDEO STUDIO"
            label="Opening Video Studio…"
            error={video.error}
            onBack={handleBackFromVideo}
          />
        )}
      </Layout>
    </GuideProvider>
  );
};
