import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { canonical, same } from '@/lib/address';
import { api } from '@/lib/api/client';
import { generateCover, uploadCover } from '@/lib/api/media';
import { deleteSong } from '@/lib/api/songs';
import { UnpaidError } from '@/lib/api/stream';
import { sanitizeError } from '@/lib/api/voices';
import { startMicRecording, type MicRecorder } from '@/lib/audio/recorder';
import { openGate } from '@/lib/gate';
import {
  createBlock,
  parseLyricsToBlocks,
  serializeBlocksToLyrics,
  type LyricBlock,
} from '@/lib/lyrics/blocks';
import { ensureTagBrackets, type LyricCategory } from '@/lib/lyrics/tags';
import type { Song, Track, Voice, VoiceDelivery } from '@/lib/schema';
import { readSongs, writeSongs } from '@/lib/storage/catalog';
import { store, useStore } from '@/lib/store';
import { addPending, readPending, type Batch } from '@/lib/studio/pending';
import { followGenerationBatch } from '@/lib/studio/stream';
import { resizeVibeImage, runVibeStream, type VibeEvent, type VibeSnapshot } from '@/lib/studio/vibe';
import { useSelectedUserAddress } from './use-address';
import {
  createAlbumApi,
  invalidateAlbumRelatedCaches,
  useCreatorAlbums,
} from './use-albums';
import { useOptions } from './use-options';
import { useSession } from './use-session';
import { useVoices, voiceReady } from './use-voices';

export function isVoiceEligible(
  song: Song | null | undefined,
  address: string | null | undefined | readonly (string | null | undefined)[],
): boolean {
  if (!song || !song.id) return false;
  const list = Array.isArray(address) ? address : [address];
  if (!list.some((addr) => same(song.creator, addr))) return false;
  if (song.voice_eligible === false) return false;
  if (song.is_remix || song.source) return false;
  const raw = song as Song & { instrumental?: boolean };
  if (raw.instrumental === true) return false;
  if (song.voice_eligible === true) return true;
  return song.origin === 'generated';
}

export function findVoiceForSong(voices: readonly Voice[], songId: string): Voice | undefined {
  if (!songId) return undefined;
  return voices.find((voice) => {
    const metaId =
      typeof voice.metadata?.source_song_id === 'string'
        ? voice.metadata.source_song_id.trim()
        : '';
    if (metaId === songId) return true;
    const direct = (voice as Voice & { source_song_id?: string | null }).source_song_id;
    return typeof direct === 'string' && direct.trim() === songId;
  });
}

export function openVoiceInStudio(
  voiceId: string,
  preset?: {
    delivery?: VoiceDelivery;
    resemblance?: number;
    pitch?: 'auto' | number;
    harmony?: boolean;
  },
): void {
  store.setPendingVoiceId(voiceId, preset ?? null);
  if (typeof window !== 'undefined') {
    if (window.location.pathname !== '/studio') {
      window.history.pushState(null, '', '/studio');
    }
    window.dispatchEvent(new PopStateEvent('popstate'));
  }
}

export type StudioModal =
  | 'collection'
  | 'duration'
  | 'bpm'
  | 'key'
  | 'voice'
  | 'language'
  | 'lyrics'
  | 'cover'
  | 'tags'
  | null;

export type TagDimension = 'genres' | 'production' | 'mood' | 'vocal' | 'instruments';
export type TimeSignatureValue = '2' | '3' | '4' | '6' | null;

export interface StudioState {
  title: string;
  prompt: string;
  lyrics: string;
  instrumental: boolean;
  selectedLanguage: string | null;
  activeGenres: string[];
  activeProduction: string[];
  activeMoods: string[];
  activeVocals: string[];
  activeInstruments: string[];
  tagDimension: TagDimension;
  model: string;
  useVoice: boolean;
  selectedVoiceId: string;
  voiceDelivery: VoiceDelivery;
  voiceCoverStrength: number;
  voicePitch: 'auto' | number;
  voiceHarmony: boolean;
  isSubmitting: boolean;
  streamPrice: number;
  streamPriceInput: string;
  licensePrice: number;
  licensePriceInput: string;
  licenses: number;
  licensesInput: string;
  mobilePocket: 'create' | 'feed';
  coverUrl: string | null;
  isGeneratingCover: boolean;
  selectedAlbumId: string;
  showNewAlbumModal: boolean;
  newAlbumTitle: string;
  creatingAlbum: boolean;
  modelMenuOpen: boolean;
  activeSection: 'details' | 'params';
  financialsOpen: boolean;
  studioFlow: 'vibe' | 'control';
  isVibing: boolean;
  vibeStep: string | null;
  vibeImage: string | null;
  vibeImageName: string | null;
  vibeAudio: string | null;
  vibeAudioDuration: number;
  isRecordingVibeAudio: boolean;
  vibeRecordingSeconds: number;
  isPlayingVibeAudio: boolean;
  activeModal: StudioModal;
  checkReportSong: Song | null;
  audioDurationSeconds: number | null;
  bpm: number | null;
  timeSignature: TimeSignatureValue;
  keyScale: string;
  selectedRootNote: string;
  selectedScaleMode: string;
  lyricsBlocks: LyricBlock[];
  lyricsRawText: string;
  lyricsMode: 'canvas' | 'raw';
  lyricsPaletteCategory: LyricCategory | 'all' | null;
  lyricsTrayTab: LyricCategory;
  insertingSepIndex: number | null;
  addingTagBlockId: string | null;
}

const initialState: StudioState = {
  title: '',
  prompt: '',
  lyrics: '',
  instrumental: false,
  selectedLanguage: null,
  activeGenres: [],
  activeProduction: [],
  activeMoods: [],
  activeVocals: [],
  activeInstruments: [],
  tagDimension: 'genres',
  model: 'turbo',
  useVoice: false,
  selectedVoiceId: '',
  voiceDelivery: 'instant',
  voiceCoverStrength: 0.7,
  voicePitch: 'auto',
  voiceHarmony: true,
  isSubmitting: false,
  streamPrice: 0.01,
  streamPriceInput: '0.01',
  licensePrice: 5.0,
  licensePriceInput: '5',
  licenses: 20,
  licensesInput: '20',
  mobilePocket: 'create',
  coverUrl: null,
  isGeneratingCover: false,
  selectedAlbumId: '',
  showNewAlbumModal: false,
  newAlbumTitle: '',
  creatingAlbum: false,
  modelMenuOpen: false,
  activeSection: 'details',
  financialsOpen: false,
  studioFlow: 'vibe',
  isVibing: false,
  vibeStep: null,
  vibeImage: null,
  vibeImageName: null,
  vibeAudio: null,
  vibeAudioDuration: 0,
  isRecordingVibeAudio: false,
  vibeRecordingSeconds: 0,
  isPlayingVibeAudio: false,
  activeModal: null,
  checkReportSong: null,
  audioDurationSeconds: null,
  bpm: null,
  timeSignature: null,
  keyScale: '',
  selectedRootNote: '',
  selectedScaleMode: 'minor',
  lyricsBlocks: [],
  lyricsRawText: '',
  lyricsMode: 'canvas',
  lyricsPaletteCategory: null,
  lyricsTrayTab: 'structure',
  insertingSepIndex: null,
  addingTagBlockId: null,
};

type StudioAction =
  | { type: 'patch'; patch: Partial<StudioState> }
  | { type: 'appendLyrics'; delta: string }
  | { type: 'updateField'; field: keyof StudioState; updater: (prev: any) => any };

function reducer(state: StudioState, action: StudioAction): StudioState {
  switch (action.type) {
    case 'patch':
      return { ...state, ...action.patch };
    case 'appendLyrics':
      return { ...state, lyrics: state.lyrics + action.delta };
    case 'updateField':
      return { ...state, [action.field]: action.updater(state[action.field]) };
  }
}

export function isGeneratable(
  s: Pick<StudioState, 'instrumental' | 'prompt' | 'lyrics'>,
  tagCount: number,
): boolean {
  const promptTrimmed = s.prompt.trim();
  if (promptTrimmed.length > 0 && promptTrimmed.length < 3) return false;
  return s.instrumental
    ? promptTrimmed.length >= 3 || tagCount > 0
    : promptTrimmed.length >= 3 || s.lyrics.trim().length >= 3 || tagCount > 0;
}

export function useStudio() {
  const [state, dispatch] = useReducer(reducer, initialState);
  const stateRef = useRef(state);
  stateRef.current = state;

  const patch = useCallback((next: Partial<StudioState>) => {
    dispatch({ type: 'patch', patch: next });
  }, []);

  const tracks = useStore((s) => s.tracks);
  const activeSong = useStore((s) => s.activeSong);
  const isPlaying = useStore((s) => s.isPlaying);
  const pendingVoiceId = useStore((s) => s.pendingVoiceId);
  const pendingVoicePreset = useStore((s) => s.pendingVoicePreset);
  const feedState = useMemo(
    () => ({ tracks, activeSong, isPlaying }),
    [tracks, activeSong, isPlaying],
  );

  const queryClient = useQueryClient();
  const options = useOptions();
  const generation = options.data?.generation;
  const { userAddress: userAddr, readAddress, addresses } = useSelectedUserAddress();
  const addressRef = useRef(userAddr);
  addressRef.current = userAddr;

  const { data: albums = [] } = useCreatorAlbums(readAddress);
  const { refreshSession, refreshCredits } = useSession();
  const {
    voices,
    loading: loadingVoices,
    error: voicesError,
    refresh: refreshVoices,
    remember: rememberVoice,
    remove: removeVoice,
  } = useVoices(readAddress);
  const [deletingSongIds, setDeletingSongIds] = useState<ReadonlySet<string>>(() => new Set());

  const prevReadAddressRef = useRef(readAddress);
  const scopeRef = useRef(0);
  const generationStreamsRef = useRef<Map<string, AbortController>>(new Map());
  const activeGenerationsRef = useRef(0);
  const submittingRef = useRef(false);
  const latestCoverUrlRef = useRef<string | null>(null);
  const pendingCoverSongIdsRef = useRef<Set<string>>(new Set());
  const coverAbortRef = useRef<AbortController | null>(null);
  const coverReqIdRef = useRef(0);
  const vibeAudioRecRef = useRef<MicRecorder | null>(null);
  const vibeAudioPlayerRef = useRef<HTMLAudioElement | null>(null);
  const vibeAbortRef = useRef<AbortController | null>(null);
  const lyricsDeltaBufRef = useRef('');
  const lyricsRafRef = useRef<number | null>(null);
  const consumedVoiceRef = useRef<string | null>(null);

  const cancelLyricsFrame = useCallback(() => {
    if (lyricsRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(lyricsRafRef.current);
    }
    lyricsRafRef.current = null;
  }, []);

  const flushLyricsDelta = useCallback(() => {
    cancelLyricsFrame();
    const pending = lyricsDeltaBufRef.current;
    if (!pending) return;
    lyricsDeltaBufRef.current = '';
    dispatch({ type: 'appendLyrics', delta: pending });
  }, [cancelLyricsFrame]);

  const enqueueLyricsDelta = useCallback(
    (delta: string) => {
      if (!delta) return;
      lyricsDeltaBufRef.current += delta;
      if (typeof requestAnimationFrame !== 'function') {
        flushLyricsDelta();
        return;
      }
      if (lyricsRafRef.current !== null) return;
      lyricsRafRef.current = requestAnimationFrame(() => {
        lyricsRafRef.current = null;
        const pending = lyricsDeltaBufRef.current;
        if (!pending) return;
        lyricsDeltaBufRef.current = '';
        dispatch({ type: 'appendLyrics', delta: pending });
      });
    },
    [flushLyricsDelta],
  );

  const beginGeneration = useCallback(() => {
    activeGenerationsRef.current += 1;
    store.setGenerating(true);
  }, []);

  const endGeneration = useCallback(() => {
    activeGenerationsRef.current = Math.max(0, activeGenerationsRef.current - 1);
    store.setGenerating(activeGenerationsRef.current > 0);
  }, []);

  const generationModes = useMemo(
    () => (generation?.modes ?? []).filter((m) => m.id === 'turbo' || m.id === 'sft'),
    [generation?.modes],
  );

  useEffect(() => {
    if (generationModes.length > 0 && !generationModes.some((m) => m.id === state.model)) {
      patch({ model: generationModes[0].id });
    }
  }, [generationModes, state.model, patch]);

  useEffect(() => {
    scopeRef.current++;
    return () => {
      scopeRef.current++;
      for (const ctrl of generationStreamsRef.current.values()) ctrl.abort();
      generationStreamsRef.current.clear();
      activeGenerationsRef.current = 0;
      vibeAbortRef.current?.abort();
      cancelLyricsFrame();
      lyricsDeltaBufRef.current = '';
      coverAbortRef.current?.abort();
      coverAbortRef.current = null;
      if (vibeAudioRecRef.current) {
        vibeAudioRecRef.current.cancel();
        vibeAudioRecRef.current = null;
      }
      if (vibeAudioPlayerRef.current) {
        vibeAudioPlayerRef.current.pause();
        vibeAudioPlayerRef.current = null;
      }
      store.setGenerating(false);
    };
  }, [userAddr, cancelLyricsFrame]);

  useEffect(() => {
    if (prevReadAddressRef.current === readAddress) return;
    prevReadAddressRef.current = readAddress;
    patch({ selectedVoiceId: '', useVoice: false, selectedAlbumId: '' });
  }, [readAddress, patch]);

  useEffect(() => {
    if (!pendingVoiceId) {
      consumedVoiceRef.current = null;
      return;
    }
    if (consumedVoiceRef.current === pendingVoiceId) return;
    consumedVoiceRef.current = pendingVoiceId;
    const target = voices.find((v) => v.id === pendingVoiceId);
    const preset = pendingVoicePreset?.id === pendingVoiceId ? pendingVoicePreset : null;
    patch({
      selectedVoiceId: pendingVoiceId,
      voiceDelivery: preset?.delivery ?? (target?.trained_ready ? 'trained' : 'instant'),
      ...(typeof preset?.resemblance === 'number' ? { voiceCoverStrength: preset.resemblance } : {}),
      ...(preset?.pitch !== undefined ? { voicePitch: preset.pitch } : {}),
      ...(typeof preset?.harmony === 'boolean' ? { voiceHarmony: preset.harmony } : {}),
      useVoice: true,
      instrumental: false,
      studioFlow: 'control',
      activeSection: 'details',
      activeModal: null,
      mobilePocket: 'create',
    });
    store.setPendingVoiceId(null);
    toast.success(target ? `Voice loaded: ${target.name}` : 'Voice loaded');
  }, [pendingVoiceId, pendingVoicePreset, voices, patch]);

  // Resume pending generations via shared stream watcher
  useEffect(() => {
    if (!readAddress) return;
    const pending = readPending(readAddress);
    if (!pending.length) return;
    const scope = scopeRef.current;

    for (const batch of pending) {
      if (generationStreamsRef.current.has(batch.taskId)) continue;
      const existingTracks = store.getState().tracks;
      const missingPlaceholders = batch.placeholders.filter(
        (p) =>
          !existingTracks.some(
            (t) => t.id === p.id || (t.batchId === batch.taskId && t.song.id === p.song.id),
          ),
      );
      if (missingPlaceholders.length > 0) {
        store.addTracks(missingPlaceholders);
      }

      const controller = new AbortController();
      generationStreamsRef.current.set(batch.taskId, controller);
      beginGeneration();

      void followGenerationBatch({
        batch,
        address: readAddress,
        signal: controller.signal,
        isCurrent: () => scope === scopeRef.current,
        queryClient,
        withUserHeader: true,
        errorFallback: 'Could not resume generation',
      }).then((settled) => {
        if (generationStreamsRef.current.get(batch.taskId) === controller) {
          generationStreamsRef.current.delete(batch.taskId);
        }
        endGeneration();
        if (settled) {
          void refreshSession().catch(() => { });
          void refreshCredits().catch(() => { });
        }
      });
    }
  }, [readAddress, queryClient, refreshSession, refreshCredits, beginGeneration, endGeneration]);

  const handleDeleteTrack = useCallback(
    async (songId: string, status: Track['status']) => {
      if (!songId) return;
      let alreadyDeleting = false;
      setDeletingSongIds((prev) => {
        if (prev.has(songId)) {
          alreadyDeleting = true;
          return prev;
        }
        const next = new Set(prev);
        next.add(songId);
        return next;
      });
      if (alreadyDeleting) return;
      try {
        const activeAddr = addressRef.current || readAddress || undefined;
        if (status === 'ready') {
          await deleteSong(songId, activeAddr);
        } else {
          await deleteSong(songId, activeAddr).catch(() => {});
        }
        store.deleteSong(songId);
        await invalidateAlbumRelatedCaches(queryClient);
        toast.success('Song deleted');
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'Could not delete the song');
      } finally {
        setDeletingSongIds((prev) => {
          if (!prev.has(songId)) return prev;
          const next = new Set(prev);
          next.delete(songId);
          return next;
        });
      }
    },
    [queryClient, readAddress],
  );

  const applyResolvedCover = useCallback(
    (imageUrl: string | null) => {
      latestCoverUrlRef.current = imageUrl;
      patch({ coverUrl: imageUrl });
      if (!imageUrl || pendingCoverSongIdsRef.current.size === 0) return;
      const ids = Array.from(pendingCoverSongIdsRef.current);
      const patchAddr = addressRef.current || userAddr;
      for (const id of ids) {
        store.updateSong(id, { image: imageUrl });
        if (patchAddr) {
          const cached = readSongs(patchAddr);
          if (cached && cached.some((s) => s.id === id)) {
            const nextCached = cached.map((s) => (s.id === id ? { ...s, image: imageUrl } : s));
            writeSongs(nextCached, patchAddr);
            const canon = canonical(patchAddr);
            if (canon) {
              queryClient.setQueriesData<Song[]>(
                { queryKey: ['songs', 'creator', canon] },
                () => nextCached,
              );
            }
          }
          void api
            .fetch(`/api/songs/${encodeURIComponent(id)}`, {
              method: 'PATCH',
              userAddress: patchAddr,
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ image: imageUrl }),
            })
            .catch(() => { });
        }
      }
    },
    [patch, queryClient, userAddr],
  );

  const handleUploadCover = useCallback(
    async (file: File) => {
      patch({ isGeneratingCover: true });
      try {
        const imageUrl = await uploadCover(file);
        applyResolvedCover(imageUrl);
        toast.success('Cover uploaded');
      } catch (error) {
        toast.error(error instanceof Error ? error.message : 'Could not upload cover');
      } finally {
        patch({ isGeneratingCover: false });
      }
    },
    [applyResolvedCover, patch],
  );

  const requestCoverArt = useCallback(
    async (
      context: VibeSnapshot,
      opts: { silent?: boolean; retry?: boolean; userAddress?: string } = {},
    ) => {
      const cleanPrompt = context.prompt.trim();
      const cleanLyrics = !context.instrumental ? context.lyrics.trim() : '';
      const cleanTitle = context.title.trim();
      const contextTags = [
        ...context.genres,
        ...context.production,
        ...context.mood,
        ...(context.instrumental ? [] : context.vocal),
        ...(context.instruments ?? []),
      ];
      if (!cleanPrompt && !cleanLyrics && !cleanTitle && contextTags.length === 0) {
        if (!opts.silent) {
          toast.error('Enter a prompt, title, lyrics, or tags first to generate cover');
        }
        return;
      }

      if (!opts.silent) {
        const wasLoggedIn = Boolean(addressRef.current);
        if (
          !(await openGate({
            steps: wasLoggedIn ? ['terms'] : ['login', 'terms'],
          }))
        ) {
          return;
        }
      }
      const activeAddr = opts.userAddress || addressRef.current;
      if (!activeAddr) return;

      coverAbortRef.current?.abort();
      const controller = new AbortController();
      coverAbortRef.current = controller;
      const reqId = ++coverReqIdRef.current;

      pendingCoverSongIdsRef.current.clear();
      latestCoverUrlRef.current = null;
      patch({ isGeneratingCover: true });
      try {
        const imageUrl = await generateCover(
          {
            title: cleanTitle || undefined,
            prompt: cleanPrompt || undefined,
            lyrics: cleanLyrics || undefined,
            genres: context.genres,
            production: context.production,
            mood: context.mood,
            vocal: context.instrumental ? [] : context.vocal,
            instruments: context.instruments ?? [],
          },
          { userAddress: activeAddr, signal: controller.signal },
        );
        if (reqId !== coverReqIdRef.current || controller.signal.aborted) return;
        applyResolvedCover(imageUrl);
        if (!opts.silent) toast.success('Cover generated');
      } catch (err: any) {
        if (err instanceof UnpaidError) {
          if (!opts.silent && !opts.retry) {
            void openGate({
              steps: ['terms', 'funding'],
              reason: 'Out of credits. Add credits to continue.',
            }).then((ready) => {
              if (ready && reqId === coverReqIdRef.current) {
                void requestCoverArt(context, { ...opts, retry: true });
              }
            });
          }
          return;
        }
        if (err?.name === 'AbortError' || reqId !== coverReqIdRef.current) return;
        if (!opts.silent) toast.error(err?.message || 'Error generating cover');
      } finally {
        if (reqId === coverReqIdRef.current) {
          patch({ isGeneratingCover: false });
          if (coverAbortRef.current === controller) coverAbortRef.current = null;
        }
      }
    },
    [applyResolvedCover, patch],
  );

  const handleGenerateCover = useCallback(() => {
    const s = stateRef.current;
    return requestCoverArt({
      title: s.title,
      prompt: s.prompt,
      lyrics: s.lyrics,
      instrumental: s.instrumental,
      genres: s.activeGenres,
      production: s.activeProduction,
      mood: s.activeMoods,
      vocal: s.activeVocals,
      instruments: s.activeInstruments,
    });
  }, [requestCoverArt]);

  const handleCreateAlbum = useCallback(async () => {
    if (!addressRef.current) {
      if (!(await openGate({ steps: ['login'] }))) return;
    }
    const activeAddr = addressRef.current;
    const albumTitle = stateRef.current.newAlbumTitle.trim();
    if (!activeAddr || !albumTitle) return;

    patch({ creatingAlbum: true });
    try {
      const album = await createAlbumApi(
        { title: albumTitle, creator: activeAddr, public: false },
        activeAddr,
      );
      await invalidateAlbumRelatedCaches(queryClient);
      patch({ selectedAlbumId: album.id, showNewAlbumModal: false, newAlbumTitle: '' });
      toast.success('Album created');
    } catch (err: any) {
      toast.error(err?.message || 'Error creating album');
    } finally {
      patch({ creatingAlbum: false });
    }
  }, [patch, queryClient]);

  // Vibe Audio Recording & Image
  const stopVibeAudioRecording = useCallback(async () => {
    const rec = vibeAudioRecRef.current;
    if (!rec) {
      patch({ isRecordingVibeAudio: false });
      return null;
    }
    vibeAudioRecRef.current = null;
    patch({ isRecordingVibeAudio: false });
    const result = await rec.stop();
    if (!result) return null;
    patch({ vibeAudio: result.dataUrl, vibeAudioDuration: result.durationSec });
    return { dataUrl: result.dataUrl, durationSec: result.durationSec };
  }, [patch]);

  const startVibeAudioRecording = useCallback(async () => {
    if (stateRef.current.isRecordingVibeAudio) {
      await stopVibeAudioRecording();
      return;
    }
    if (vibeAudioPlayerRef.current) {
      vibeAudioPlayerRef.current.pause();
      vibeAudioPlayerRef.current = null;
      patch({ isPlayingVibeAudio: false });
    }
    try {
      patch({ vibeRecordingSeconds: 0, isRecordingVibeAudio: true });
      const recorder = await startMicRecording({
        maxSeconds: 30,
        targetSampleRate: 16000,
        onElapsed: (elapsed) => patch({ vibeRecordingSeconds: elapsed }),
        onAutoStop: (result) => {
          vibeAudioRecRef.current = null;
          patch({
            isRecordingVibeAudio: false,
            ...(result ? { vibeAudio: result.dataUrl, vibeAudioDuration: result.durationSec } : {}),
          });
        },
      });
      vibeAudioRecRef.current = recorder;
    } catch {
      patch({ isRecordingVibeAudio: false });
      toast.error('Microphone access is required to record a hum or voice prompt');
    }
  }, [patch, stopVibeAudioRecording]);

  const togglePlayVibeAudio = useCallback(() => {
    const audioData = stateRef.current.vibeAudio;
    if (!audioData) return;
    if (stateRef.current.isPlayingVibeAudio && vibeAudioPlayerRef.current) {
      vibeAudioPlayerRef.current.pause();
      vibeAudioPlayerRef.current = null;
      patch({ isPlayingVibeAudio: false });
      return;
    }
    const audioEl = new Audio(audioData);
    vibeAudioPlayerRef.current = audioEl;
    patch({ isPlayingVibeAudio: true });
    const stop = () => {
      patch({ isPlayingVibeAudio: false });
      vibeAudioPlayerRef.current = null;
    };
    audioEl.onended = stop;
    audioEl.onerror = stop;
    void audioEl.play().catch(stop);
  }, [patch]);

  const clearVibeAudio = useCallback(() => {
    if (stateRef.current.isRecordingVibeAudio && vibeAudioRecRef.current) {
      vibeAudioRecRef.current.cancel();
      vibeAudioRecRef.current = null;
    }
    if (vibeAudioPlayerRef.current) {
      vibeAudioPlayerRef.current.pause();
      vibeAudioPlayerRef.current = null;
    }
    patch({
      isRecordingVibeAudio: false,
      isPlayingVibeAudio: false,
      vibeAudio: null,
      vibeAudioDuration: 0,
      vibeRecordingSeconds: 0,
    });
  }, [patch]);

  const attachVibeImageFile = useCallback(
    async (file: File) => {
      try {
        const resized = await resizeVibeImage(file);
        patch({ vibeImage: resized.dataUrl, vibeImageName: resized.name });
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'Could not read image file');
      }
    },
    [patch],
  );

  // Lyrics Canvas handlers
  const openLyricsModal = useCallback(() => {
    const currentLyrics = stateRef.current.lyrics;
    patch({
      lyricsBlocks: parseLyricsToBlocks(currentLyrics),
      lyricsRawText: currentLyrics,
      lyricsMode: 'canvas',
      lyricsPaletteCategory: null,
      lyricsTrayTab: 'structure',
      insertingSepIndex: null,
      addingTagBlockId: null,
      activeModal: 'lyrics',
    });
  }, [patch]);

  const switchLyricsMode = useCallback(
    (mode: 'canvas' | 'raw') => {
      const s = stateRef.current;
      if (mode === 'raw') {
        patch({
          lyricsRawText: serializeBlocksToLyrics(s.lyricsBlocks, s.lyricsRawText),
          lyricsMode: mode,
        });
      } else {
        patch({
          lyricsBlocks: parseLyricsToBlocks(s.lyricsRawText),
          lyricsMode: mode,
        });
      }
    },
    [patch],
  );

  const updateBlockText = useCallback((id: string, text: string) => {
    dispatch({
      type: 'updateField',
      field: 'lyricsBlocks',
      updater: (prev: LyricBlock[]) => prev.map((b) => (b.id === id ? { ...b, text } : b)),
    });
  }, []);

  const addTagToBlock = useCallback(
    (blockId: string, rawTag: string) => {
      const tag = ensureTagBrackets(rawTag);
      dispatch({
        type: 'updateField',
        field: 'lyricsBlocks',
        updater: (prev: LyricBlock[]) =>
          prev.map((block) => {
            if (block.id !== blockId) return block;
            if (block.tags.some((t) => t.toLowerCase() === tag.toLowerCase())) return block;
            return { ...block, tags: [...block.tags, tag] };
          }),
      });
      patch({ addingTagBlockId: null });
    },
    [patch],
  );

  const removeTagFromBlock = useCallback((blockId: string, tagIndex: number) => {
    dispatch({
      type: 'updateField',
      field: 'lyricsBlocks',
      updater: (prev: LyricBlock[]) =>
        prev.map((block) => {
          if (block.id !== blockId) return block;
          const nextTags = [...block.tags];
          nextTags.splice(tagIndex, 1);
          return { ...block, tags: nextTags };
        }),
    });
  }, []);

  const insertLyricsSection = useCallback(
    (index: number, rawTag?: string) => {
      const newBlock = createBlock(rawTag ? [rawTag] : ['[Intro]'], '');
      dispatch({
        type: 'updateField',
        field: 'lyricsBlocks',
        updater: (prev: LyricBlock[]) => {
          const next = [...prev];
          const insertAt = Math.max(0, Math.min(index, next.length));
          next.splice(insertAt, 0, newBlock);
          return next;
        },
      });
      patch({ insertingSepIndex: null });
    },
    [patch],
  );

  const moveLyricsBlock = useCallback((index: number, direction: 'up' | 'down') => {
    dispatch({
      type: 'updateField',
      field: 'lyricsBlocks',
      updater: (prev: LyricBlock[]) => {
        const targetIndex = direction === 'up' ? index - 1 : index + 1;
        if (targetIndex < 0 || targetIndex >= prev.length) return prev;
        const next = [...prev];
        const [moved] = next.splice(index, 1);
        next.splice(targetIndex, 0, moved);
        return next;
      },
    });
  }, []);

  const deleteLyricsBlock = useCallback((index: number) => {
    dispatch({
      type: 'updateField',
      field: 'lyricsBlocks',
      updater: (prev: LyricBlock[]) => {
        if (prev.length <= 1) return [createBlock(['[Intro]'], '')];
        const next = [...prev];
        next.splice(index, 1);
        return next;
      },
    });
  }, []);

  const applyLyrics = useCallback(() => {
    const s = stateRef.current;
    const finalLyrics =
      s.lyricsMode === 'raw'
        ? s.lyricsRawText
        : serializeBlocksToLyrics(s.lyricsBlocks, s.lyricsRawText);
    patch({ lyrics: finalLyrics, activeModal: null });
    toast.success('Structured lyrics updated');
  }, [patch]);

  // Voice selection helpers
  const selectSavedVoice = useCallback(
    (voiceId: string) => {
      const target = voices.find((v) => v.id === voiceId);
      patch({
        selectedVoiceId: voiceId,
        useVoice: Boolean(voiceId),
        voiceDelivery: target && voiceReady(target, 'trained') ? 'trained' : 'instant',
      });
    },
    [patch, voices],
  );

  const clearVoice = useCallback(() => {
    patch({ selectedVoiceId: '', useVoice: false });
  }, [patch]);

  // Vibe Songwriter Pipeline
  const handleVibe = useCallback(
    async (retry = false) => {
      const s = stateRef.current;
      const trimmedPrompt = s.prompt.trim();
      const canSubmit =
        trimmedPrompt.length >= 2 ||
        Boolean(s.vibeImage) ||
        Boolean(s.vibeAudio) ||
        s.isRecordingVibeAudio;
      if (s.isVibing || !canSubmit) return;

      let activeAudio = s.vibeAudio;
      if (s.isRecordingVibeAudio) {
        const finalized = await stopVibeAudioRecording();
        activeAudio = finalized?.dataUrl || activeAudio;
      }
      if (trimmedPrompt.length < 2 && !s.vibeImage && !activeAudio) return;

      const wasLoggedIn = Boolean(addressRef.current);
      if (
        !(await openGate({
          steps: wasLoggedIn ? ['terms', 'funding'] : ['login', 'terms', 'funding'],
        }))
      ) {
        return;
      }
      const activeAddr = addressRef.current;
      if (!activeAddr) return;

      const controller = new AbortController();
      vibeAbortRef.current?.abort();
      vibeAbortRef.current = controller;
      cancelLyricsFrame();
      lyricsDeltaBufRef.current = '';
      coverAbortRef.current?.abort();
      coverAbortRef.current = null;
      coverReqIdRef.current += 1;
      pendingCoverSongIdsRef.current.clear();
      applyResolvedCover(null);

      const attachedImage = stateRef.current.vibeImage;
      patch({
        title: '',
        lyrics: '',
        instrumental: false,
        selectedLanguage: null,
        activeGenres: [],
        activeProduction: [],
        activeMoods: [],
        activeVocals: [],
        activeInstruments: [],
        bpm: null,
        timeSignature: null,
        keyScale: '',
        selectedRootNote: '',
        selectedScaleMode: 'minor',
        audioDurationSeconds: null,
        isVibing: true,
        vibeStep:
          attachedImage && activeAudio
            ? 'Reading image and audio...'
            : activeAudio
              ? 'Listening to your clip...'
              : attachedImage
                ? 'Reading your image...'
                : 'Shaping sound and structure...',
        studioFlow: 'control',
        activeSection: 'details',
      });

      let vibeCompleted = false;
      let vibeFailed = false;
      const vibeSnapshot: VibeSnapshot = {
        title: '',
        prompt: trimmedPrompt,
        lyrics: '',
        instrumental: false,
        genres: [],
        production: [],
        mood: [],
        vocal: [],
        instruments: [],
      };

      const applyEvent = (event: VibeEvent) => {
        if (!event || typeof event !== 'object') return;
        if (event.type === 'status') {
          patch({ vibeStep: event.step || event.message || 'Vibing...' });
          return;
        }
        if (event.type === 'lyrics_start') {
          cancelLyricsFrame();
          lyricsDeltaBufRef.current = '';
          vibeSnapshot.lyrics = '';
          patch({ lyrics: '', vibeStep: 'Writing lyrics...' });
          return;
        }
        if (event.type === 'lyrics_delta' && typeof event.delta === 'string') {
          vibeSnapshot.lyrics += event.delta;
          enqueueLyricsDelta(event.delta);
          return;
        }
        if (event.type === 'songwriter_ready') {
          flushLyricsDelta();
          patch({ isVibing: false, vibeStep: null });
          return;
        }
        if (event.type === 'field') {
          const { field, value } = event;
          if (field === 'title' && typeof value === 'string') {
            vibeSnapshot.title = value;
            patch({ title: value });
          } else if (field === 'prompt' && typeof value === 'string') {
            vibeSnapshot.prompt = value;
            patch({ prompt: value });
          } else if (field === 'instrumental') {
            const isInst = Boolean(value);
            vibeSnapshot.instrumental = isInst;
            if (isInst) {
              cancelLyricsFrame();
              lyricsDeltaBufRef.current = '';
              vibeSnapshot.vocal = [];
              vibeSnapshot.lyrics = '';
              patch({
                instrumental: true,
                lyrics: '',
                activeVocals: [],
                selectedLanguage: null,
              });
            } else {
              patch({ instrumental: false });
            }
          } else if (field === 'vocalLanguage') {
            if (vibeSnapshot.instrumental) return;
            patch({ selectedLanguage: value ? String(value) : null });
          } else if (field === 'lyrics' && typeof value === 'string') {
            cancelLyricsFrame();
            lyricsDeltaBufRef.current = '';
            vibeSnapshot.lyrics = value;
            patch({ lyrics: value });
          } else if (field === 'genres' && Array.isArray(value)) {
            const next = value.map((t) => String(t)).slice(0, generation?.limits?.genres ?? 3);
            vibeSnapshot.genres = next;
            patch({ activeGenres: next });
          } else if (field === 'production' && Array.isArray(value)) {
            const next = value.map((t) => String(t)).slice(0, generation?.limits?.production ?? 4);
            vibeSnapshot.production = next;
            patch({ activeProduction: next });
          } else if (field === 'mood' && Array.isArray(value)) {
            const next = value.map((t) => String(t)).slice(0, generation?.limits?.mood ?? 3);
            vibeSnapshot.mood = next;
            patch({ activeMoods: next });
          } else if (field === 'vocal' && Array.isArray(value)) {
            if (vibeSnapshot.instrumental) return;
            const next = value.map((t) => String(t)).slice(0, generation?.limits?.vocal ?? 4);
            vibeSnapshot.vocal = next;
            patch({ activeVocals: next });
          } else if (field === 'instruments' && Array.isArray(value)) {
            const next = value
              .map((t) => String(t))
              .slice(0, generation?.limits?.instruments ?? (generation?.instruments?.length || 3));
            vibeSnapshot.instruments = next;
            patch({ activeInstruments: next });
          } else if (field === 'bpm') {
            patch({ bpm: typeof value === 'number' && Number.isFinite(value) ? value : null });
          } else if (field === 'timeSignature') {
            const ts = value ? String(value) : null;
            patch({
              timeSignature: ts === '2' || ts === '3' || ts === '4' || ts === '6' ? ts : null,
            });
          } else if (field === 'keyScale' && typeof value === 'string') {
            const trimmed = value.trim();
            const parts = trimmed ? trimmed.split(/\s+/) : [];
            patch({
              keyScale: trimmed,
              selectedRootNote: parts[0] ?? '',
              selectedScaleMode: parts[1] ? parts[1].toLowerCase() : 'minor',
            });
          } else if (field === 'audioDuration') {
            patch({
              audioDurationSeconds:
                typeof value === 'number' && Number.isFinite(value) ? value : null,
            });
          }
          return;
        }
        if (event.type === 'error') {
          flushLyricsDelta();
          vibeFailed = true;
          toast.error(event.message || 'Could not complete song details');
          return;
        }
        if (event.type === 'done') {
          flushLyricsDelta();
          vibeCompleted = true;
          if (!vibeFailed) {
            const mediaClear: Partial<StudioState> = {};
            if (attachedImage && stateRef.current.vibeImage === attachedImage) {
              mediaClear.vibeImage = null;
              mediaClear.vibeImageName = null;
            }
            if (activeAudio && stateRef.current.vibeAudio === activeAudio) {
              if (vibeAudioPlayerRef.current) {
                vibeAudioPlayerRef.current.pause();
                vibeAudioPlayerRef.current = null;
                mediaClear.isPlayingVibeAudio = false;
              }
              mediaClear.vibeAudio = null;
              mediaClear.vibeAudioDuration = 0;
            }
            if (Object.keys(mediaClear).length > 0) {
              patch(mediaClear);
            }
            toast.success('Song details ready');
          }
        }
      };

      try {
        await runVibeStream(
          {
            prompt: trimmedPrompt || undefined,
            image: attachedImage || undefined,
            audio: activeAudio || undefined,
            modelVariant: stateRef.current.model === 'sft' ? 'sft' : 'turbo',
            userAddress: activeAddr,
            signal: controller.signal,
          },
          applyEvent,
        );

        if (vibeCompleted && !vibeFailed && !controller.signal.aborted) {
          void requestCoverArt(vibeSnapshot, { silent: true, userAddress: activeAddr });
        }
      } catch (err: any) {
        if (err instanceof UnpaidError && !retry) {
          void openGate({
            steps: ['terms', 'funding'],
            reason: 'Out of credits. Add credits to continue.',
          }).then((ready) => {
            if (ready) void handleVibe(true);
          });
          return;
        }
        if (err?.name !== 'AbortError') {
          toast.error(err?.message || 'Could not generate song details');
        }
      } finally {
        if (controller.signal.aborted) {
          cancelLyricsFrame();
          lyricsDeltaBufRef.current = '';
        } else {
          flushLyricsDelta();
        }
        patch({ isVibing: false, vibeStep: null });
        if (vibeAbortRef.current === controller) vibeAbortRef.current = null;
        void refreshSession().catch(() => { });
        void refreshCredits().catch(() => { });
      }
    },
    [
      applyResolvedCover,
      cancelLyricsFrame,
      enqueueLyricsDelta,
      flushLyricsDelta,
      generation,
      patch,
      refreshCredits,
      refreshSession,
      requestCoverArt,
      stopVibeAudioRecording,
    ],
  );

  // Music Generation Pipeline
  const executeGenerate = useCallback(
    async (retry = false, resolvedAddr?: string) => {
      const activeAddr = resolvedAddr || addressRef.current;
      if (!activeAddr) return;
      const s = stateRef.current;
      const selectedVoice = voices.find((v) => v.id === s.selectedVoiceId);
      const resolvedDelivery: VoiceDelivery =
        selectedVoice && voiceReady(selectedVoice, 'trained') ? 'trained' : 'instant';

      submittingRef.current = true;
      patch({ isSubmitting: true });
      let submitted = false;
      const releaseSubmit = () => {
        if (submitted) return;
        submitted = true;
        submittingRef.current = false;
        patch({ isSubmitting: false });
      };

      const scope = scopeRef.current;
      const genTitle = s.title.trim();
      const genAlbumId = s.selectedAlbumId || null;
      const initialCover = latestCoverUrlRef.current || s.coverUrl || '';
      const coverPendingAtStart = s.isGeneratingCover && !initialCover;
      const allTags = [
        ...s.activeGenres,
        ...s.activeProduction,
        ...s.activeMoods,
        ...(s.instrumental ? [] : s.activeVocals),
        ...s.activeInstruments,
      ];

      beginGeneration();
      let ended = false;
      const finishGeneration = () => {
        if (ended) return;
        ended = true;
        endGeneration();
      };

      try {
        if (!generation || !s.model) throw new Error('Music options are unavailable');
        let voiceId: string | undefined;

        if (!s.instrumental && s.useVoice) {
          if (
            !selectedVoice ||
            (!voiceReady(selectedVoice, resolvedDelivery) &&
              !voiceReady(selectedVoice, 'instant'))
          ) {
            throw new Error('This voice is still preparing');
          }
          voiceId = selectedVoice.id;
        }
        if (scope !== scopeRef.current) return;

        const currentCover =
          (coverPendingAtStart ? latestCoverUrlRef.current || stateRef.current.coverUrl : initialCover) ||
          undefined;
        const res = await api.fetch('/api/generation/generate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            creatorAddress: activeAddr,
            title: genTitle || undefined,
            image: currentCover,
            albumId: genAlbumId || undefined,
            prompt: s.prompt.trim() || undefined,
            lyrics: s.instrumental ? undefined : s.lyrics.trim() ? s.lyrics : undefined,
            instrumental: s.instrumental,
            vocalLanguage: s.selectedLanguage && !s.instrumental ? s.selectedLanguage : undefined,
            modelVariant: s.model === 'sft' ? 'sft' : 'turbo',
            genres: s.activeGenres,
            production: s.activeProduction,
            mood: s.activeMoods,
            vocal: s.instrumental ? [] : s.activeVocals,
            instruments: s.activeInstruments,
            tags: allTags,
            audioDuration: s.audioDurationSeconds || undefined,
            bpm: s.bpm || undefined,
            timeSignature: s.timeSignature || undefined,
            keyScale: s.keyScale.trim() || undefined,
            ...(!s.instrumental && s.useVoice && voiceId
              ? {
                  voiceId,
                  voiceMode: resolvedDelivery,
                  voiceCoverStrength: s.voiceCoverStrength,
                  voicePitch: s.voicePitch,
                  voiceHarmony: s.voiceHarmony,
                }
              : {}),
          }),
        });

        if (!res.ok) {
          if (res.status === 402) {
            releaseSubmit();
            finishGeneration();
            if (
              !retry &&
              (await openGate({
                steps: ['terms', 'funding'],
                reason: 'Out of credits. Add credits to continue.',
              }))
            ) {
              return executeGenerate(true, activeAddr);
            }
            return;
          }
          const err = await res.json().catch(() => ({ error: 'Failed to start generation' }));
          throw new Error(err.error || 'Failed to dispatch generation task');
        }

        const payload = await res.json();
        const {
          taskId,
          songId,
          songBId,
          songs: createdSlots,
          title: serverTitle,
        } = payload as {
          taskId: string;
          songId: string;
          songBId?: string;
          songs?: Array<{ id: string; variation: 1 | 2; title: string }>;
          title?: string;
        };

        const now = Date.now();
        const liveState = store.getState();
        const untitledBaseSet = new Set<string>();
        for (const item of readSongs(activeAddr) || []) {
          if (item.title?.startsWith('Untitled')) {
            untitledBaseSet.add(item.title.replace(/\s*\(#\d+\)$/, ''));
          }
        }
        for (const t of liveState.tracks || []) {
          if (t.song?.title?.startsWith('Untitled')) {
            untitledBaseSet.add(t.song.title.replace(/\s*\(#\d+\)$/, ''));
          }
        }
        const baseTitle =
          serverTitle?.trim() || genTitle || `Untitled #${untitledBaseSet.size + 1}`;
        const resolvedTrackCover =
          (coverPendingAtStart ? latestCoverUrlRef.current || stateRef.current.coverUrl : initialCover) ||
          '';

        const pairSlots: Array<{ id: string; variation: 1 | 2; title: string }> =
          Array.isArray(createdSlots) && createdSlots.length
            ? createdSlots
            : [
                { id: songId, variation: 1, title: `${baseTitle} (#1)` },
                ...(songBId ? [{ id: songBId, variation: 2 as const, title: `${baseTitle} (#2)` }] : []),
              ];

        if (coverPendingAtStart) {
          for (const slot of pairSlots) {
            if (slot.id) pendingCoverSongIdsRef.current.add(slot.id);
          }
        }

        const placeholders: Track[] = pairSlots.map((slot) => ({
          id: `trk-${now}-${Math.random().toString(36).slice(2, 6)}-${slot.variation}`,
          batchId: taskId,
          variation: slot.variation,
          status: 'generating',
          progress: 15,
          song: {
            id: slot.id,
            title: slot.title,
            origin: 'generated',
            voice_eligible: !s.instrumental,
            duration: s.audioDurationSeconds || undefined,
            tags: allTags,
            genres: s.activeGenres,
            production: s.activeProduction,
            mood: s.activeMoods,
            vocal: s.instrumental ? [] : s.activeVocals,
            instruments: s.activeInstruments,
            creator: activeAddr,
            public: false,
            image: resolvedTrackCover,
            album_ids: genAlbumId ? [genAlbumId] : [],
            licenses: null,
            stream_price: null,
            license_price: null,
            url: '',
            created_at: new Date(now).toISOString(),
          },
        }));

        store.addTracks(placeholders);
        patch({ mobilePocket: 'feed' });
        releaseSubmit();

        if (coverPendingAtStart && resolvedTrackCover) {
          for (const slot of pairSlots) {
            if (!slot.id) continue;
            void api
              .fetch(`/api/songs/${encodeURIComponent(slot.id)}`, {
                method: 'PATCH',
                userAddress: activeAddr,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ image: resolvedTrackCover }),
              })
              .catch(() => { });
          }
        }

        toast.info(activeGenerationsRef.current > 1 ? `Queued ${baseTitle}` : 'Generating tracks...');

        const batch: Batch = {
          taskId,
          songId,
          baseTitle,
          pairSlots,
          placeholders,
          genAlbumId,
          resolvedTrackCover,
          createdAt: now,
        };
        addPending(activeAddr, batch);

        const controller = new AbortController();
        generationStreamsRef.current.set(taskId, controller);

        const settled = await followGenerationBatch({
          batch,
          address: activeAddr,
          signal: controller.signal,
          isCurrent: () => scope === scopeRef.current,
          queryClient,
          coverPendingAtStart,
          resolveCover: () =>
            (coverPendingAtStart
              ? latestCoverUrlRef.current || stateRef.current.coverUrl
              : resolvedTrackCover) || '',
          onPendingCoverSongId: (id) => pendingCoverSongIdsRef.current.add(id),
        });

        if (generationStreamsRef.current.get(taskId) === controller) {
          generationStreamsRef.current.delete(taskId);
        }
        if (settled) {
          void refreshSession().catch(() => { });
          void refreshCredits().catch(() => { });
        }
      } catch (err: any) {
        if (scope !== scopeRef.current) return;
        toast.error(sanitizeError(err, 'Generation error'));
      } finally {
        releaseSubmit();
        finishGeneration();
      }
    },
    [
      beginGeneration,
      endGeneration,
      generation,
      patch,
      queryClient,
      refreshCredits,
      refreshSession,
      voices,
    ],
  );

  const handleGenerate = useCallback(async () => {
    const s = stateRef.current;
    const allTags = [
      ...s.activeGenres,
      ...s.activeProduction,
      ...s.activeMoods,
      ...(s.instrumental ? [] : s.activeVocals),
      ...s.activeInstruments,
    ];
    const canGen = isGeneratable(s, allTags.length);
    if (submittingRef.current || s.isVibing || !canGen) return;

    const wasLoggedIn = Boolean(addressRef.current);
    submittingRef.current = true;
    patch({ isSubmitting: true });
    let handedOff = false;
    try {
      if (
        !(await openGate({
          steps: wasLoggedIn ? ['terms', 'funding'] : ['login', 'terms', 'funding'],
        }))
      ) {
        return;
      }
      const activeAddr = addressRef.current;
      if (!activeAddr) return;

      const selectedVoice = voices.find((v) => v.id === s.selectedVoiceId);
      const canUseVoice = Boolean(
        selectedVoice &&
          (voiceReady(selectedVoice, s.voiceDelivery) || voiceReady(selectedVoice, 'instant')),
      );

      if (!s.instrumental && s.useVoice && !canUseVoice) {
        toast.error(
          selectedVoice ? 'This voice is still preparing' : 'Choose or verify a voice first',
        );
        return;
      }

      handedOff = true;
      void executeGenerate(false, activeAddr);
    } finally {
      if (!handedOff) {
        submittingRef.current = false;
        patch({ isSubmitting: false });
      }
    }
  }, [executeGenerate, generation, patch, voices]);

  // Derived values
  const selectedVoice = voices.find((v) => v.id === state.selectedVoiceId);
  const effectiveVoiceDelivery: VoiceDelivery =
    selectedVoice && voiceReady(selectedVoice, 'trained') ? 'trained' : 'instant';
  const canUseVoice = Boolean(
    selectedVoice &&
      (voiceReady(selectedVoice, effectiveVoiceDelivery) || voiceReady(selectedVoice, 'instant')),
  );
  const voiceName = selectedVoice?.name;

  const allSelectedTags = [
    ...state.activeGenres,
    ...state.activeProduction,
    ...state.activeMoods,
    ...(state.instrumental ? [] : state.activeVocals),
    ...state.activeInstruments,
  ];

  const canSubmitGeneration = isGeneratable(state, allSelectedTags.length);

  const canSubmitVibe =
    state.prompt.trim().length >= 2 ||
    Boolean(state.vibeImage) ||
    Boolean(state.vibeAudio) ||
    state.isRecordingVibeAudio;

  const durationMin = generation?.duration?.min ?? 5;
  const durationMax = generation?.duration?.max ?? 300;
  const durationDefault = generation?.duration?.default ?? 120;
  const bpmMin = generation?.parameters?.bpm?.min ?? 30;
  const bpmMax = generation?.parameters?.bpm?.max ?? 300;
  const bpmStep = generation?.parameters?.bpm?.step ?? 1;
  const tagLimits = {
    genres: generation?.limits?.genres ?? 3,
    production: generation?.limits?.production ?? 4,
    mood: generation?.limits?.mood ?? 3,
    vocal: generation?.limits?.vocal ?? 4,
    instruments: generation?.limits?.instruments ?? (generation?.instruments?.length || 3),
  };

  const activeModeObj = generationModes.find((m) => m.id === state.model);
  const generateCostLabel =
    typeof activeModeObj?.credits === 'number'
      ? `${activeModeObj.credits} CR`
      : activeModeObj?.label ?? null;

  return {
    state,
    stateRef,
    patch,
    dispatch,
    feedState,
    options,
    generation,
    userAddr,
    readAddress,
    addresses,
    albums,
    voices,
    loadingVoices,
    voicesError,
    refreshVoices,
    rememberVoice,
    removeVoice,
    deletingSongIds,
    handleDeleteTrack,
    effectiveVoiceDelivery,
    selectedVoice,
    canUseVoice,
    voiceName,
    allSelectedTags,
    canSubmitGeneration,
    canSubmitVibe,
    durationMin,
    durationMax,
    durationDefault,
    bpmMin,
    bpmMax,
    bpmStep,
    tagLimits,
    generateCostLabel,
    applyResolvedCover,
    handleUploadCover,
    handleGenerateCover,
    handleCreateAlbum,
    startVibeAudioRecording,
    stopVibeAudioRecording,
    togglePlayVibeAudio,
    clearVibeAudio,
    attachVibeImageFile,
    openLyricsModal,
    switchLyricsMode,
    updateBlockText,
    addTagToBlock,
    removeTagFromBlock,
    insertLyricsSection,
    moveLyricsBlock,
    deleteLyricsBlock,
    applyLyrics,
    selectSavedVoice,
    clearVoice,
    handleVibe,
    handleGenerate,
  };
}

export type StudioController = ReturnType<typeof useStudio>;
