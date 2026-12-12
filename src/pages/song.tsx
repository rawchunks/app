import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ArrowLeft } from 'lucide-react';
import { Backdrop } from '@/components/song/backdrop';
import { SongConsole } from '@/components/song/console';
import { buildCleanLyricLines } from '@/components/song/karaoke';
import { NotesPane } from '@/components/song/notes';
import { SongStage } from '@/components/song/stage';
import { SongTopbar, type CompanionTab, type MobileStagePane } from '@/components/song/topbar';
import { ShareModal } from '@/components/share/modal';
import { useLiveTimedComment } from '@/components/songs/comments';
import { useSelectedUserAddress } from '@/hooks/use-address';
import { usePublicAlbums } from '@/hooks/use-albums';
import { useProfile } from '@/hooks/use-profile';
import { useSession } from '@/hooks/use-session';
import { useCreatorSocial, useSongComments } from '@/hooks/use-social';
import { useSongs } from '@/hooks/use-songs';
import { useMobile, useViewport } from '@/hooks/use-viewport';
import { api } from '@/lib/api/client';
import {
  extractSongMeta,
  getCachedLyrics,
  getCachedSongMeta,
  getCachedSongRecord,
  prefetchSong,
  setCachedLyrics,
  setCachedSongMeta,
  setCachedSongRecord,
  type SongMeta,
} from '@/lib/api/songs';
import { audio } from '@/lib/audio/deck';
import { address as formatAddress } from '@/lib/format';
import { fetchPublicLyrics, type PublicLyrics } from '@/lib/lyrics/api';
import { findActiveLine } from '@/lib/lyrics/sync';
import { normalizeSlugKey } from '@/lib/routes';
import type { Comment, Song } from '@/lib/schema';
import { songToShareData, type MintShareData } from '@/lib/share';
import { groupSongs, normalizeTags } from '@/lib/songs/meta';
import { readCachedProfile } from '@/lib/storage/catalog';
import { store, useStore } from '@/lib/store';
import { extractPreview } from '@/lib/store/player';

export interface Props {
  creatorSlug: string;
  songSlug: string;
  songId?: string;
  onBack: () => void;
}

interface SharedRequest<T> {
  promise: Promise<T>;
  controller: AbortController;
  subscribers: number;
}

const inFlightSongRequests = new Map<string, SharedRequest<{ song: Song; meta: SongMeta }>>();
const inFlightLyricsRequests = new Map<string, SharedRequest<PublicLyrics | null>>();

function acquireSharedRequest<T>(
  map: Map<string, SharedRequest<T>>,
  key: string,
  factory: (signal: AbortSignal) => Promise<T>,
): { promise: Promise<T>; release: () => void } {
  let entry = map.get(key);
  if (!entry) {
    const controller = new AbortController();
    const promise = factory(controller.signal).finally(() => {
      if (map.get(key)?.promise === promise) {
        map.delete(key);
      }
    });
    entry = { promise, controller, subscribers: 0 };
    map.set(key, entry);
  }
  entry.subscribers += 1;
  const activeEntry = entry;
  let released = false;
  return {
    promise: activeEntry.promise,
    release: () => {
      if (released) return;
      released = true;
      activeEntry.subscribers = Math.max(0, activeEntry.subscribers - 1);
      if (activeEntry.subscribers === 0) {
        queueMicrotask(() => {
          if (activeEntry.subscribers === 0 && map.get(key) === activeEntry) {
            activeEntry.controller.abort();
            map.delete(key);
          }
        });
      }
    },
  };
}

function matchesCreatorSlug(song: Song, creatorSlug: string): boolean {
  const targetKey = normalizeSlugKey(creatorSlug);
  if (!targetKey) return false;
  if (normalizeSlugKey(song.creator) === targetKey) return true;
  const cached = readCachedProfile(song.creator);
  if (cached?.nickname && normalizeSlugKey(cached.nickname) === targetKey) return true;
  return false;
}

export const SongPage: React.FC<Props> = ({ creatorSlug, songSlug, songId, onBack }) => {
  const queryClient = useQueryClient();
  const { readAddress, evmAddress, svmAddress } = useSelectedUserAddress();
  const { hasStreamBudget } = useSession();
  const { data: publicSongs = [] } = useSongs();
  const { data: publicAlbums = [] } = usePublicAlbums();
  const isMobileViewport = useMobile();
  const { height: viewportHeight } = useViewport();
  const isCompactHeight = viewportHeight > 0 && viewportHeight <= 680;

  const activeSong = useStore((s) => s.activeSong);
  const isPlaying = useStore((s) => s.isPlaying);
  const duration = useStore((s) => s.duration);
  const isPreview = useStore((s) => s.isPreview);
  const previewWindow = useStore((s) => s.previewWindow);
  const volume = useStore((s) => s.volume);
  const muted = useStore((s) => s.muted);
  const queue = useStore((s) => s.queue);
  const userQueue = useStore((s) => s.userQueue);
  const contextQueue = useStore((s) => s.contextQueue);
  const repeatMode = useStore((s) => s.repeatMode);
  const shuffle = useStore((s) => s.shuffle);
  const autoplay = useStore((s) => s.autoplay);
  const playbackContext = useStore((s) => s.playbackContext);

  const queueState = useMemo(
    () => ({ activeSong, isPlaying, queue, userQueue, contextQueue, autoplay, playbackContext }),
    [activeSong, isPlaying, queue, userQueue, contextQueue, autoplay, playbackContext],
  );

  const [selectedVersionId, setSelectedVersionId] = useState<string | null>(null);
  const [remoteSong, setRemoteSong] = useState<Song | null>(() =>
    songId ? getCachedSongRecord(songId) : null,
  );
  const [songMeta, setSongMeta] = useState<SongMeta | null>(() =>
    songId ? getCachedSongMeta(songId) : null,
  );
  const [lyricsData, setLyricsData] = useState<PublicLyrics | null>(() =>
    songId ? getCachedLyrics(songId) : null,
  );
  const [coldLoading, setColdLoading] = useState(false);
  const [coldError, setColdError] = useState<string | null>(null);

  const [localRatio, setLocalRatio] = useState(0);
  const [previewElapsed, setPreviewElapsed] = useState(0);
  const [lockedTimestampSec, setLockedTimestampSec] = useState<number | null>(null);
  const [commentBody, setCommentBody] = useState('');
  const [activeComment, setActiveComment] = useState<Comment | null>(null);
  const [notesPage, setNotesPage] = useState(0);
  const [notesPageSize, setNotesPageSize] = useState(4);
  const [queuePageSize, setQueuePageSize] = useState(5);
  const [shareData, setShareData] = useState<MintShareData | null>(null);

  const [desktopPane, setDesktopPane] = useState<CompanionTab | null>('lyrics');
  const [videoPaneOpen, setVideoPaneOpen] = useState<CompanionTab | null>(null);
  const [showVideoCaptions, setShowVideoCaptions] = useState(false);
  const [videoActivated, setVideoActivated] = useState(false);
  const [mobilePane, setMobilePane] = useState<MobileStagePane>('stage');

  const stageSectionRef = useRef<HTMLElement | null>(null);
  const notesListRef = useRef<HTMLDivElement | null>(null);
  const fetchedSongKeyRef = useRef<string | null>(null);
  const fetchedLyricsKeyRef = useRef<string | null>(null);

  const allKnownSongs = useMemo<Song[]>(() => {
    const map = new Map<string, Song>();
    if (activeSong?.id) map.set(activeSong.id, activeSong);
    for (const s of queue) if (s?.id && !map.has(s.id)) map.set(s.id, s);
    for (const s of publicSongs) if (s?.id && !map.has(s.id)) map.set(s.id, s);
    if (songId) {
      const prefetched = getCachedSongRecord(songId);
      if (prefetched?.id && !map.has(prefetched.id)) map.set(prefetched.id, prefetched);
    }
    if (remoteSong?.id) map.set(remoteSong.id, remoteSong);
    return Array.from(map.values());
  }, [publicSongs, activeSong, queue, songId, remoteSong]);

  const matchedBaseSong = useMemo<Song | null>(() => {
    if (songId) {
      const byId = allKnownSongs.find((s) => s.id === songId);
      if (byId) return byId;
    }
    const targetSongKey = normalizeSlugKey(songSlug);
    if (!targetSongKey) return remoteSong;
    const candidates = allKnownSongs.filter(
      (s) => s.id === songSlug || normalizeSlugKey(s.title) === targetSongKey,
    );
    if (candidates.length === 0) return remoteSong;
    return candidates.find((s) => matchesCreatorSlug(s, creatorSlug)) ?? candidates[0];
  }, [allKnownSongs, creatorSlug, songSlug, songId, remoteSong]);

  const versions = useMemo<Song[]>(() => {
    if (!matchedBaseSong) return [];
    const grouped = groupSongs(allKnownSongs);
    const family = matchedBaseSong.family ?? matchedBaseSong.id;
    const found = grouped.find(
      (group) =>
        group.some((v) => v.id === matchedBaseSong.id) ||
        (group[0]?.family ?? group[0]?.id) === family,
    );
    return found && found.length > 0 ? found : [matchedBaseSong];
  }, [allKnownSongs, matchedBaseSong]);

  const song = useMemo<Song | null>(() => {
    if (selectedVersionId) {
      const picked = versions.find((v) => v.id === selectedVersionId);
      if (picked) return picked;
    }
    if (remoteSong && matchedBaseSong && remoteSong.id === matchedBaseSong.id) return remoteSong;
    return matchedBaseSong ?? remoteSong ?? null;
  }, [selectedVersionId, versions, remoteSong, matchedBaseSong]);

  const resolvedSongId = song?.id ?? songId ?? null;
  const canonicalCreatorKey = useMemo(() => normalizeSlugKey(creatorSlug), [creatorSlug]);
  const canonicalSongSlugKey = useMemo(() => normalizeSlugKey(songSlug), [songSlug]);
  const songResetKey = resolvedSongId || `${canonicalCreatorKey}:${canonicalSongSlugKey}`;

  useEffect(() => {
    setSelectedVersionId(null);
    setColdError(null);
    setLockedTimestampSec(null);
    setActiveComment(null);
    setNotesPage(0);
    setVideoActivated(false);
    setRemoteSong(resolvedSongId ? getCachedSongRecord(resolvedSongId) : null);
    setSongMeta(resolvedSongId ? getCachedSongMeta(resolvedSongId) : null);
    setLyricsData(
      (resolvedSongId ? getCachedLyrics(resolvedSongId) : null) ??
        (songSlug ? getCachedLyrics(songSlug) : null),
    );
  }, [songResetKey]);

  useEffect(() => {
    const upcoming = store.peekNextSong();
    if (upcoming && upcoming.id !== song?.id) {
      prefetchSong(queryClient, upcoming, readAddress || undefined);
    }
  }, [song?.id, queue, readAddress, queryClient]);

  const songLookupKey = resolvedSongId || songSlug;
  const lookupCreatorParam = resolvedSongId ? '' : canonicalCreatorKey;
  const isKnownPrivateSong = song ? song.public === false : false;
  const viewerKey = readAddress?.trim().toLowerCase() || '';
  const songRequestFingerprint = `${songLookupKey}|${lookupCreatorParam}|${isKnownPrivateSong ? viewerKey : ''}`;

  useEffect(() => {
    if (!songLookupKey) return;
    if (
      resolvedSongId &&
      fetchedSongKeyRef.current === resolvedSongId &&
      getCachedSongMeta(resolvedSongId)
    ) {
      return;
    }
    let active = true;
    if (!song) setColdLoading(true);
    setColdError(null);

    const qs = lookupCreatorParam ? `?creator=${encodeURIComponent(lookupCreatorParam)}` : '';
    const path = `/api/songs/${encodeURIComponent(songLookupKey)}${qs}`;

    const req = acquireSharedRequest(inFlightSongRequests, songRequestFingerprint, async (signal) => {
      let res: Response;
      if (!isKnownPrivateSong) {
        res = await api.fetch(path, { signal });
        if ((res.status === 401 || res.status === 403 || res.status === 404) && viewerKey && !signal.aborted) {
          res = await api.fetch(path, { userAddress: viewerKey, signal });
        }
      } else {
        res = await api.fetch(path, {
          ...(viewerKey ? { userAddress: viewerKey } : {}),
          signal,
        });
      }
      let data: any = null;
      try {
        data = await res.json();
      } catch (parseErr) {
        if (!signal.aborted) {
          console.warn('[song] Failed to parse song detail JSON:', parseErr);
        }
      }
      if (!res.ok || !data?.song) throw new Error(data?.error || 'Track not found');
      const fetchedSong = data.song as Song;
      const meta = extractSongMeta(data);
      setCachedSongRecord(fetchedSong);
      setCachedSongMeta(fetchedSong.id, meta);
      return { song: fetchedSong, meta };
    });

    void req.promise
      .then(({ song: fetchedSong, meta }) => {
        if (!active) return;
        fetchedSongKeyRef.current = fetchedSong.id;
        setRemoteSong(fetchedSong);
        setSongMeta(meta);
        setColdError(null);
      })
      .catch((err: unknown) => {
        if (!active) return;
        if (err instanceof DOMException && err.name === 'AbortError') return;
        const msg = err instanceof Error ? err.message : 'Track not found';
        if (!song) setColdError(msg);
      })
      .finally(() => {
        if (active) setColdLoading(false);
      });

    return () => {
      active = false;
      req.release();
    };
  }, [songRequestFingerprint]);

  const lyricsRequestFingerprint = `${songLookupKey}|${lookupCreatorParam}|${isKnownPrivateSong ? viewerKey : ''}`;

  useEffect(() => {
    if (!songLookupKey) return;
    const cached =
      (resolvedSongId ? getCachedLyrics(resolvedSongId) : null) ??
      getCachedLyrics(songLookupKey);
    if (cached && cached.status === 'cached') {
      fetchedLyricsKeyRef.current = cached.songId || songLookupKey;
      setLyricsData(cached);
      return;
    }
    if (resolvedSongId && fetchedLyricsKeyRef.current === resolvedSongId) {
      return;
    }

    let active = true;
    let pollTimer: ReturnType<typeof setTimeout> | null = null;
    let releaseCurrent: (() => void) | null = null;
    let attempts = 0;

    const loadLyrics = (pollAttempt: number) => {
      if (!active) return;
      const params = new URLSearchParams();
      if (lookupCreatorParam && lookupCreatorParam !== 'song') {
        params.set('creator', lookupCreatorParam);
      }
      const qs = params.toString() ? `?${params.toString()}` : '';
      const path = `/api/lyrics/${encodeURIComponent(songLookupKey)}${qs}`;
      const key = `${lyricsRequestFingerprint}:${pollAttempt}`;

      const req = acquireSharedRequest(inFlightLyricsRequests, key, async (signal) => {
        if (!isKnownPrivateSong) {
          const publicRes = await api.fetch(path, { signal });
          if (publicRes.ok) {
            return (await publicRes.json()) as PublicLyrics;
          }
          if (
            !viewerKey ||
            (publicRes.status !== 401 && publicRes.status !== 403 && publicRes.status !== 404)
          ) {
            return null;
          }
        }
        if (signal.aborted) return null;
        return fetchPublicLyrics(songLookupKey, {
          creatorSlug: lookupCreatorParam || undefined,
          userAddress: viewerKey || undefined,
          isPrivate: isKnownPrivateSong,
        });
      });
      releaseCurrent = req.release;

      void req.promise
        .then((data) => {
          if (!active || !data) return;
          setLyricsData(data);
          if (data.status === 'cached' || data.status === 'none') {
            fetchedLyricsKeyRef.current = data.songId || resolvedSongId || songLookupKey;
            setCachedLyrics(songLookupKey, data);
            if (resolvedSongId && resolvedSongId !== songLookupKey) {
              setCachedLyrics(resolvedSongId, data);
            }
            if (data.songId && data.songId !== songLookupKey) {
              setCachedLyrics(data.songId, data);
            }
          }
          if (data.status === 'transcribing' && attempts < 12) {
            attempts += 1;
            pollTimer = setTimeout(() => loadLyrics(attempts), 2500);
          }
        })
        .catch((err: unknown) => {
          if (active && !(err instanceof DOMException && err.name === 'AbortError')) {
            console.warn('[song] Could not load lyrics:', err);
          }
        });
    };

    loadLyrics(0);

    return () => {
      active = false;
      releaseCurrent?.();
      if (pollTimer) clearTimeout(pollTimer);
    };
  }, [lyricsRequestFingerprint]);

  const albumCover = useMemo(() => {
    if (!song) return null;
    const ids = song.album_ids ?? [];
    return (
      publicAlbums.find((a) => ids.includes(a.id) || (a.song_ids?.includes(song.id) ?? false))
        ?.cover || null
    );
  }, [publicAlbums, song]);

  const creatorProfile = useProfile(song?.creator || creatorSlug);
  const { stats: creatorSocial, toggleFollow } = useCreatorSocial(song?.creator ?? null, readAddress);
  const isFollowing = Boolean(creatorSocial?.isFollowed);

  const isSelfCreator = useMemo(() => {
    const owner = (song?.creator || '').trim().toLowerCase();
    if (!owner) return false;
    return [readAddress, evmAddress, svmAddress]
      .filter((a): a is string => Boolean(a))
      .some((a) => a.trim().toLowerCase() === owner);
  }, [song?.creator, readAddress, evmAddress, svmAddress]);

  const { comments, addComment, isPosting, deleteComment } = useSongComments(
    song?.id ?? null,
    readAddress,
  );

  const isActiveTrack = Boolean(song?.id && activeSong?.id === song.id);
  const isPlayingThis = isActiveTrack && isPlaying;
  useEffect(() => {
    if (isPlayingThis && !videoActivated) {
      setVideoActivated(true);
    }
  }, [isPlayingThis, videoActivated]);
  const isPreviewActive = isActiveTrack && isPreview && Boolean(previewWindow);
  const canPlayFullThis = Boolean(
    song &&
      (isSelfCreator ||
        (song.public && typeof song.stream_price === 'number' && song.stream_price <= 0) ||
        hasStreamBudget),
  );
  const activePreview = useMemo(
    () => (isPreviewActive ? previewWindow : !canPlayFullThis ? extractPreview(song) : null),
    [isPreviewActive, previewWindow, canPlayFullThis, song],
  );
  const isPreviewMode = Boolean(activePreview);

  const effectiveDuration = useMemo(() => {
    if (isPreviewMode) {
      if (song?.duration && song.duration > 0) return song.duration;
      return Math.max(120, activePreview?.end ?? 180);
    }
    if (isActiveTrack && duration > 0) return duration;
    if (song?.duration && song.duration > 0) return song.duration;
    return 0;
  }, [isPreviewMode, isActiveTrack, duration, song?.duration, activePreview?.end]);

  const previewRange = useMemo(() => {
    if (!activePreview || effectiveDuration <= 0) return null;
    const start = Math.max(0, Math.min(1, activePreview.start / effectiveDuration));
    const end = Math.max(start, Math.min(1, activePreview.end / effectiveDuration));
    return end > start ? { start, end } : null;
  }, [activePreview, effectiveDuration]);

  useEffect(() => {
    if (!song?.id) {
      setLocalRatio(0);
      setPreviewElapsed(0);
      return;
    }
    const sync = () => {
      const s = store.getState();
      if (s.activeSong?.id === song.id) {
        const livePos = audio.position();
        const pos = livePos !== null ? livePos : s.playhead;
        if (s.isPreview && s.previewWindow) {
          const trackSec = Math.min(effectiveDuration, s.previewWindow.start + pos);
          setPreviewElapsed(Math.max(0, Math.min(s.previewWindow.duration, pos)));
          setLocalRatio(effectiveDuration > 0 ? Math.max(0, Math.min(1, trackSec / effectiveDuration)) : 0);
        } else if (activePreview && !canPlayFullThis && !s.isPlaying) {
          setPreviewElapsed(0);
          setLocalRatio(effectiveDuration > 0 ? Math.max(0, Math.min(1, activePreview.start / effectiveDuration)) : 0);
        } else {
          const dur = s.duration > 0 ? s.duration : song.duration || 0;
          setPreviewElapsed(0);
          setLocalRatio(dur > 0 ? Math.max(0, Math.min(1, pos / dur)) : 0);
        }
      } else if (activePreview) {
        setPreviewElapsed(0);
        setLocalRatio(effectiveDuration > 0 ? Math.max(0, Math.min(1, activePreview.start / effectiveDuration)) : 0);
      } else {
        setPreviewElapsed(0);
        setLocalRatio(0);
      }
    };
    sync();
    return store.subscribe(sync);
  }, [song?.id, song?.duration, effectiveDuration, activePreview, canPlayFullThis]);

  useEffect(() => {
    if (!isPlayingThis || effectiveDuration <= 0) return;
    const tick = () => {
      const pos = audio.position();
      if (pos === null) return;
      const s = store.getState();
      const isLivePreview = s.activeSong?.id === song?.id && s.isPreview && Boolean(s.previewWindow);
      const trackSec = isLivePreview
        ? Math.min(effectiveDuration, s.previewWindow!.start + pos)
        : pos;
      if (isLivePreview) {
        setPreviewElapsed(Math.max(0, Math.min(s.previewWindow!.duration, pos)));
      }
      setLocalRatio(Math.max(0, Math.min(1, trackSec / effectiveDuration)));
    };
    tick();
    const timer = setInterval(tick, 100);
    return () => clearInterval(timer);
  }, [isPlayingThis, effectiveDuration, song?.id]);

  const currentSec = useMemo(
    () => Math.max(0, Math.min(effectiveDuration, localRatio * effectiveDuration)),
    [localRatio, effectiveDuration],
  );

  const creatorHandle =
    creatorProfile.nickname?.trim() ||
    (creatorSlug && !creatorSlug.startsWith('0x') ? creatorSlug : song?.creator || creatorSlug);
  const creatorLabel =
    creatorProfile.nickname?.trim() ||
    (creatorSlug && !creatorSlug.startsWith('0x') && creatorSlug.length < 28
      ? creatorSlug
      : formatAddress(song?.creator || creatorSlug, 'ANON'));

  const defaultContextSongs = useMemo<Song[]>(() => {
    if (!song) return [];
    const seen = new Set<string>();
    const list: Song[] = [];
    for (const v of versions.length > 1 ? versions : [song]) {
      if (v?.id && !seen.has(v.id)) {
        seen.add(v.id);
        list.push(v);
      }
    }
    const creatorKey = (song.creator || '').trim().toLowerCase();
    if (creatorKey && song.public) {
      for (const p of publicSongs) {
        if (p?.id && p.public && (p.creator || '').trim().toLowerCase() === creatorKey && !seen.has(p.id)) {
          seen.add(p.id);
          list.push(p);
        }
      }
    }
    return list;
  }, [song, versions, publicSongs]);

  useEffect(() => {
    if (!song) return;
    const s = store.getState();
    const needsSeed =
      !s.activeSong ||
      (!s.isPlaying &&
        s.activeSong.id === song.id &&
        s.activeContextId === `song:${song.id}` &&
        s.contextQueue.length === 0 &&
        defaultContextSongs.length > 1);
    if (needsSeed) {
      store.setActiveSong(song, defaultContextSongs, null, `song:${song.id}`, false, {
        domain: 'song',
        id: `song:${song.id}`,
        label: creatorLabel,
        isPrivate: !song.public,
      });
    }
  }, [song, defaultContextSongs, creatorLabel]);

  const playContextMeta = useCallback(
    (s: Song) => ({
      domain: 'song' as const,
      id: `song:${s.id}`,
      label: creatorLabel,
      isPrivate: !s.public,
    }),
    [creatorLabel],
  );

  const handlePlayToggle = useCallback(() => {
    if (!song) return;
    const s = store.getState();
    if (s.activeSong?.id === song.id && s.isPlaying) {
      void store.setPlaying(false);
      return;
    }
    if (s.activeSong?.id === song.id && audio.hasSource()) {
      void store.setPlaying(true);
      return;
    }
    const alreadyInQueue =
      s.queue.some((q) => q.id === song.id) && (s.userQueue.length > 0 || s.contextQueue.length > 0);
    if (alreadyInQueue) {
      void store.playSong(song);
      return;
    }
    void store.playSong(song, defaultContextSongs, null, `song:${song.id}`, false, playContextMeta(song));
  }, [song, defaultContextSongs, playContextMeta]);

  const openPreviewDialog = useCallback(
    (targetSec?: number) => {
      if (!song) return;
      if (store.getState().activeSong?.id !== song.id) {
        store.setActiveSong(song, defaultContextSongs, null, `song:${song.id}`, false, playContextMeta(song));
      }
      store.openPreviewPrompt(false, targetSec);
    },
    [song, defaultContextSongs, playContextMeta],
  );

  const playAndSeek = useCallback(
    (playheadSec: number) => {
      if (!song) return;
      const s = store.getState();
      if (s.activeSong?.id !== song.id) {
        const alreadyInQueue =
          s.queue.some((q) => q.id === song.id) && (s.userQueue.length > 0 || s.contextQueue.length > 0);
        void store
          .playSong(
            song,
            alreadyInQueue ? undefined : defaultContextSongs,
            null,
            alreadyInQueue ? undefined : `song:${song.id}`,
            false,
            alreadyInQueue ? undefined : playContextMeta(song),
          )
          .then((ok) => {
            if (ok) store.setPlayhead(playheadSec);
          });
      } else {
        store.setPlayhead(playheadSec);
        if (!s.isPlaying) void store.setPlaying(true);
      }
    },
    [song, defaultContextSongs, playContextMeta],
  );

  const handleWaveformSeek = useCallback(
    (ratio: number) => {
      if (!song || effectiveDuration <= 0) return;
      const clamped = Math.max(0, Math.min(1, ratio));
      const targetSec = Number((clamped * effectiveDuration).toFixed(1));

      if (isPreviewMode && activePreview) {
        const insidePreview =
          targetSec >= activePreview.start - 0.15 && targetSec <= activePreview.end + 0.15;
        if (!insidePreview) {
          openPreviewDialog(targetSec);
          return;
        }
        const offsetSec = Number(
          Math.max(0, Math.min(activePreview.duration, targetSec - activePreview.start)).toFixed(2),
        );
        setLocalRatio(clamped);
        setPreviewElapsed(offsetSec);
        setLockedTimestampSec(targetSec);
        playAndSeek(offsetSec);
        return;
      }

      setLocalRatio(clamped);
      setLockedTimestampSec(targetSec);
      playAndSeek(targetSec);
    },
    [song, effectiveDuration, isPreviewMode, activePreview, openPreviewDialog, playAndSeek],
  );

  const handleJumpToTimestamp = useCallback(
    (sec: number) => {
      const ratio = effectiveDuration > 0 ? Math.max(0, Math.min(1, sec / effectiveDuration)) : 0;
      handleWaveformSeek(ratio);
    },
    [effectiveDuration, handleWaveformSeek],
  );

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const recalc = () => {
      const notesEl = notesListRef.current;
      if (notesEl && notesEl.clientHeight > 0) {
        const fitNotes = Math.floor((Math.max(0, notesEl.clientHeight - 4) + 6) / 60);
        const nextNotes = Math.max(2, Math.min(10, fitNotes));
        setNotesPageSize((prev) => (prev === nextNotes ? prev : nextNotes));
      }
      const stageEl = stageSectionRef.current;
      if (stageEl && stageEl.clientHeight > 0) {
        const queueAvail = Math.max(88, stageEl.clientHeight - 148);
        const nextQueue = Math.max(2, Math.min(10, Math.floor(queueAvail / 44)));
        setQueuePageSize((prev) => (prev === nextQueue ? prev : nextQueue));
      }
    };
    recalc();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(recalc) : null;
    if (ro) {
      if (notesListRef.current) ro.observe(notesListRef.current);
      if (stageSectionRef.current) ro.observe(stageSectionRef.current);
    }
    window.addEventListener('resize', recalc);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', recalc);
    };
  }, [desktopPane, videoPaneOpen, mobilePane, Boolean(song)]);

  const cleanLyricLines = useMemo(() => buildCleanLyricLines(lyricsData), [lyricsData]);
  const activeLineIndex = useMemo(
    () =>
      findActiveLine(cleanLyricLines, currentSec, {
        leadIn: 0.12,
        tailOut: 0.35,
        latestLead: 0.15,
        fallbackToLatest: true,
      }),
    [cleanLyricLines, currentSec],
  );

  const liveTimedComment = useLiveTimedComment(comments, activeComment, isPlayingThis, currentSec);
  const targetCommentSec =
    lockedTimestampSec !== null ? lockedTimestampSec : Number(currentSec.toFixed(1));

  const handleSubmitComment = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = commentBody.trim();
    if (!trimmed) return;
    try {
      const created = await addComment({ timestampSec: targetCommentSec, body: trimmed });
      setCommentBody('');
      setLockedTimestampSec(null);
      setActiveComment(created);
    } catch { }
  };

  const openShareModal = useCallback(
    (targetSong?: Song) => {
      const s = targetSong ?? song;
      if (!s) return;
      setShareData(songToShareData(s, creatorHandle, false, albumCover));
    },
    [song, creatorHandle, albumCover],
  );

  if (!song) {
    return (
      <div className="song-page song-page-empty">
        <div className="song-empty-card">
          <p className="song-empty-title">
            {coldLoading ? 'LOADING TRACK…' : (coldError || 'TRACK NOT FOUND').toUpperCase()}
          </p>
          {!coldLoading && (
            <button type="button" className="creator-back-btn" onClick={onBack}>
              <ArrowLeft size={13} />
              <span>BACK</span>
            </button>
          )}
        </div>
      </div>
    );
  }

  const coverSrc = song.image?.trim() || albumCover?.trim() || null;
  const hasSavedVideo = Boolean(song.video && song.video.trim());
  const hasLyrics = cleanLyricLines.length > 0;
  const isTranscribingLyrics = lyricsData?.status === 'transcribing' && !hasLyrics;
  const tags = normalizeTags(song.tags).slice(0, 3);
  const totalComments = Math.max(comments.length, song.comments_count ?? 0);
  const upcomingCount = userQueue.length + contextQueue.length;

  const activeCoverRightTab: CompanionTab | null =
    desktopPane === 'lyrics' && !hasLyrics && !isTranscribingLyrics ? null : desktopPane;
  const activeRightTab: CompanionTab | null = hasSavedVideo ? videoPaneOpen : activeCoverRightTab;

  const toggleDesktopTab = (tab: CompanionTab) => {
    if (hasSavedVideo) {
      setVideoPaneOpen((prev) => (prev === tab ? null : tab));
    } else {
      setDesktopPane((prev) =>
        prev === tab ? (hasLyrics || isTranscribingLyrics ? 'lyrics' : null) : tab,
      );
    }
  };

  const notesPane = (
    <NotesPane
      comments={comments}
      notesListRef={notesListRef}
      page={notesPage}
      pageSize={notesPageSize}
      onPageChange={setNotesPage}
      readAddress={readAddress}
      commentBody={commentBody}
      onCommentBodyChange={setCommentBody}
      onSubmitComment={(e) => void handleSubmitComment(e)}
      targetCommentSec={targetCommentSec}
      locked={lockedTimestampSec !== null}
      onToggleLock={() =>
        setLockedTimestampSec((prev) => (prev !== null ? null : Number(currentSec.toFixed(1))))
      }
      onAutoLock={() => setLockedTimestampSec(Number(currentSec.toFixed(1)))}
      isPosting={isPosting}
      onJump={handleJumpToTimestamp}
      onDelete={deleteComment}
    />
  );

  return (
    <div
      className={`song-page ${hasSavedVideo ? 'has-video' : ''} ${activeRightTab ? 'has-companion' : ''} ${isPlayingThis ? 'is-playing' : ''}`}
      data-mobile-pane={mobilePane}
    >
      <Backdrop
        videoUrl={videoActivated || !coverSrc ? song.video : null}
        coverSrc={coverSrc}
        currentSec={currentSec}
        isPlaying={isPlayingThis}
        previewStartSec={activePreview?.start ?? null}
      />

      <div className="song-foreground">
        <SongTopbar
          song={song}
          creatorHandle={creatorHandle}
          creatorLabel={creatorLabel}
          creatorAvatar={creatorProfile.avatar}
          isSelfCreator={isSelfCreator}
          isFollowing={isFollowing}
          onToggleFollow={toggleFollow}
          hasSavedVideo={hasSavedVideo}
          hasLyrics={hasLyrics}
          isTranscribingLyrics={isTranscribingLyrics}
          activeRightTab={activeRightTab}
          videoPaneOpen={videoPaneOpen}
          showVideoCaptions={showVideoCaptions}
          mobilePane={mobilePane}
          upcomingCount={upcomingCount}
          totalComments={totalComments}
          onBack={onBack}
          onToggleDesktopTab={toggleDesktopTab}
          onToggleVideoCaptions={() => setShowVideoCaptions((v) => !v)}
          onCloseVideoPane={() => setVideoPaneOpen(null)}
          onCloseDesktopPane={() => setDesktopPane(null)}
          onSelectMobilePane={setMobilePane}
          onShare={openShareModal}
        />

        <SongStage
          stageSectionRef={stageSectionRef}
          song={song}
          albumCover={albumCover}
          hasSavedVideo={hasSavedVideo}
          hasLyrics={hasLyrics}
          isTranscribingLyrics={isTranscribingLyrics}
          showVideoCaptions={showVideoCaptions}
          activeRightTab={activeRightTab}
          videoPaneOpen={videoPaneOpen}
          mobilePane={mobilePane}
          isPlayingThis={isPlayingThis}
          cleanLyricLines={cleanLyricLines}
          activeLineIndex={activeLineIndex}
          currentSec={currentSec}
          queuePageSize={queuePageSize}
          queueState={queueState}
          notesPane={notesPane}
          onPlayToggle={handlePlayToggle}
          onJump={handleJumpToTimestamp}
        />

        <SongConsole
          song={song}
          versions={versions}
          tags={tags}
          songMeta={songMeta}
          comments={comments}
          liveTimedComment={liveTimedComment}
          effectiveDuration={effectiveDuration}
          currentSec={currentSec}
          localRatio={localRatio}
          previewRange={previewRange}
          isPreviewMode={isPreviewMode}
          isPreviewActive={isPreviewActive}
          activePreview={activePreview}
          previewElapsed={previewElapsed}
          isPlayingThis={isPlayingThis}
          isCompactHeight={isCompactHeight}
          isMobileViewport={isMobileViewport}
          shuffle={shuffle}
          repeatMode={repeatMode}
          volume={volume}
          muted={muted}
          onSelectVersion={(ver) => {
            setSelectedVersionId(ver.id);
            if (store.getState().activeSong?.id === song.id) {
              store.setActiveSong(ver, versions, null, `song:${ver.id}`);
            }
          }}
          onWaveformSeek={handleWaveformSeek}
          onHoverComment={(c, leavingId) => {
            if (c) setActiveComment(c);
            else setActiveComment((prev) => (prev?.id === leavingId ? null : prev));
          }}
          onSelectComment={(c) => {
            setActiveComment(c);
            handleJumpToTimestamp(c.timestamp_sec);
          }}
          onJump={handleJumpToTimestamp}
          onPlayToggle={handlePlayToggle}
          onOpenPreview={() => openPreviewDialog()}
          onShare={openShareModal}
        />
      </div>

      <ShareModal
        isOpen={Boolean(shareData)}
        onClose={() => setShareData(null)}
        data={shareData}
      />
    </div>
  );
};
