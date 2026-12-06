import { useGuideOwner, prepareViews, draftCanLeave } from '../components/guide/owners';
import { api, watch } from '@/lib/api';
import React, { useState, useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Glitch } from '../components/glitch';
import { Button } from '../components/button';
import { Badge } from '../components/badge';
import { store, State } from '../lib/store';
import { Song, Track, Album } from '../lib/schema';
import { canonicalAddress, readSongs, setStorageItemWithEviction, writeSongs } from '../lib/cache';
import { useSelectedUserAddress } from '../hooks/use-address';
import { usePublic } from '../hooks/use-public';
import { useSession } from '../components/session';
import { openGate } from '@/lib/gate';
import { toast } from 'sonner';
import { Modal } from '../components/modal';
import { Popover } from '../components/popover';
import { PublishModal } from '../components/songs/publish';
import { Report } from '../components/songs/check';
import { GenresModal, formatTagSummary } from '../components/options';
import { Languages } from '../components/languages';
import { Tooltip } from '../components/daw/tooltip';
import { Mic2, UploadCloud, FileAudio, Play, Pause, Sliders, Globe, Lock, ListStart, ChevronLeft, ChevronRight, FolderOpen, Check, X, Loader2, Sparkles, ShieldCheck, ShieldAlert } from 'lucide-react';
import { useOptions } from '@/hooks/use-options';
import { useVoices, voiceReady, voiceStatus } from '@/hooks/use-voices';
import { checkStatusLabel, useCheck } from '@/hooks/use-check';
import {
  parseLyricsToBlocks,
  serializeBlocksToLyrics,
  createBlock,
  ensureTagBrackets,
  getTagCategory,
  getTagDescription,
  STRUCTURED_TAGS,
  CATEGORY_METADATA,
  LyricBlock,
  LyricCategory,
} from '../lib/lyrics';

interface PendingBatch {
  taskId: string;
  songId: string;
  baseTitle: string;
  pairSlots: Array<{ id: string; variation: 1 | 2; title: string }>;
  placeholders: Track[];
  genAlbumId: string | null;
  resolvedTrackCover: string;
  createdAt: number;
}

const PENDING_GEN_TTL_MS = 15 * 60_000;

function pendingGenKey(addr: string): string {
  return `pending-gen:${canonicalAddress(addr) || addr}`;
}

function readPendingGenerations(addr: string): PendingBatch[] {
  if (typeof localStorage === 'undefined' || !addr) return [];
  try {
    const raw = localStorage.getItem(pendingGenKey(addr));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const cutoff = Date.now() - PENDING_GEN_TTL_MS;
    return parsed.filter(
      (item): item is PendingBatch =>
        Boolean(item && typeof item.taskId === 'string' && typeof item.songId === 'string' && typeof item.createdAt === 'number' && item.createdAt > cutoff && Array.isArray(item.placeholders) && item.placeholders.length > 0)
    );
  } catch {
    return [];
  }
}

function writePendingGenerations(addr: string, items: PendingBatch[]): void {
  if (typeof localStorage === 'undefined' || !addr) return;
  try {
    if (items.length === 0) {
      localStorage.removeItem(pendingGenKey(addr));
    } else {
      setStorageItemWithEviction(localStorage, pendingGenKey(addr), JSON.stringify(items));
    }
  } catch {
    // Storage persistence is best-effort
  }
}

const FeedCheckAction: React.FC<{
  song: Song;
  onOpen: (song: Song) => void;
}> = ({ song, onOpen }) => {
  const { check, isChecking, isEnabled } = useCheck(song.id, true, song.creator);
  if (!isEnabled) return null;

  const toneClass = isChecking
    ? 'is-checking'
    : check?.status === 'ready'
      ? `is-${check.risk ?? 'clear'}`
      : '';
  const title = isChecking
    ? 'Checking Similarity'
    : check?.status === 'ready'
      ? check.risk === 'clear'
        ? 'Similarity Clear'
        : `Similarity · ${checkStatusLabel(check)}`
      : 'Check Similarity';
  const description = isChecking
    ? 'Scanning commercial catalog…'
    : check?.status === 'ready'
      ? check.risk === 'clear'
        ? 'No matches found · View report'
        : `${check.matches.length} ${check.matches.length === 1 ? 'match' : 'matches'} · Compare & inspect`
      : 'Compare against commercial releases';

  return (
    <Tooltip title={title} description={description}>
      <Button
        variant="ghost"
        size="xs"
        className={`variation-check-btn ${toneClass}`.trim()}
        aria-label="ORIGINALITY CHECK"
        onClick={() => onOpen(song)}
      >
        {isChecking ? (
          <Loader2 size={12} className="song-spin" />
        ) : check?.status === 'ready' && check.risk !== 'clear' ? (
          <ShieldAlert size={12} />
        ) : (
          <ShieldCheck size={12} />
        )}
      </Button>
    </Tooltip>
  );
};

export interface Props {
  onEditSong?: (song: Song, initialSelection?: { start: number; end: number }) => void;
  className?: string;
}

export const Studio: React.FC<Props> = ({ onEditSong, className = '' }) => {
  const [state, setState] = useState<State>(store.getState());
  const [title, setTitle] = useState('');
  const [prompt, setPrompt] = useState('');
  const [lyrics, setLyrics] = useState('');
  const [instrumental, setInstrumental] = useState(false);
  const [selectedLanguage, setSelectedLanguage] = useState<string | null>(null);
  const [activeGenres, setActiveGenres] = useState<string[]>([]);
  const [activeProduction, setActiveProduction] = useState<string[]>([]);
  const [activeMoods, setActiveMoods] = useState<string[]>([]);
  const [activeVocals, setActiveVocals] = useState<string[]>([]);
  const [tagDimension, setTagDimension] = useState<'genres' | 'production' | 'mood' | 'vocal'>('genres');
  const [model, setModel] = useState('turbo');
  const queryClient = useQueryClient();
  const options = useOptions();
  const generation = options.data?.generation;
  useEffect(() => { if (generation && !generation.modes.some(mode => mode.id === model)) setModel(generation.modes[0].id); }, [generation, model]);
  const [useVoice, setUseVoice] = useState(false);
  const [voiceFile, setVoiceFile] = useState<File | null>(null);
  const currentVoiceFile = useRef<File | null>(null);
  const [voiceMode, setVoiceMode] = useState<'reference' | 'trained'>('reference');
  const [selectedVoiceId, setSelectedVoiceId] = useState('');
  const [voiceTab, setVoiceTab] = useState<'saved' | 'upload'>('saved');
  const [isDraggingVoice, setIsDraggingVoice] = useState(false);
  const uploadedVoice = useRef<{ file: File; creator: string; id: string } | null>(null);
  const [, setUploadedVoiceId] = useState<string | null>(null);
  const scopeRef = useRef(0);
  const generationStreamsRef = useRef<Map<string, AbortController>>(new Map());
  const activeGenerationsRef = useRef(0);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const beginGeneration = () => {
    activeGenerationsRef.current += 1;
    store.setGenerating(true);
  };
  const endGeneration = () => {
    activeGenerationsRef.current = Math.max(0, activeGenerationsRef.current - 1);
    store.setGenerating(activeGenerationsRef.current > 0);
  };
  const [streamPrice, setStreamPrice] = useState(0.01);
  const [streamPriceInput, setStreamPriceInput] = useState('0.01');
  const [licensePrice, setLicensePrice] = useState(5.0);
  const [licensePriceInput, setLicensePriceInput] = useState('5');
  const [licenses, setLicenses] = useState(20);
  const [licensesInput, setLicensesInput] = useState('20');
  const [mobilePocket, setMobilePocket] = useState<'create' | 'feed'>('create');
  const [feedPage, setFeedPage] = useState(0);
  const [feedPageSize, setFeedPageSize] = useState(4);
  const feedPanelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = feedPanelRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      const h = el.getBoundingClientRect().height;
      if (h <= 0) return;
      const availH = h - 76;
      const nextSize = availH < 430 ? 3 : 4;
      setFeedPageSize((prev) => (prev === nextSize ? prev : nextSize));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [mobilePocket]);

  // Cover generation & Album association
  const [coverUrl, setCoverUrl] = useState<string | null>(null);
  const [isGeneratingCover, setIsGeneratingCover] = useState(false);
  const latestCoverUrlRef = useRef<string | null>(null);
  const pendingCoverSongIdsRef = useRef<Set<string>>(new Set());
  const coverAbortRef = useRef<AbortController | null>(null);
  const coverReqIdRef = useRef(0);
  const [albums, setAlbums] = useState<Album[]>([]);
  const [selectedAlbumId, setSelectedAlbumId] = useState<string>('');
  const [showNewAlbumModal, setShowNewAlbumModal] = useState(false);
  const [newAlbumTitle, setNewAlbumTitle] = useState('');
  const [creatingAlbum, setCreatingAlbum] = useState(false);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const modelTriggerRef = useRef<HTMLButtonElement>(null);

  // Accordion sections: primary workspace ('details' | 'params') + compact financials drawer
  const [activeSection, setActiveSection] = useState<'details' | 'params'>('details');
  const [financialsOpen, setFinancialsOpen] = useState(false);
  const [studioFlow, setStudioFlow] = useState<'vibe' | 'control'>('vibe');
  const [isVibing, setIsVibing] = useState(false);
  const [vibeStep, setVibeStep] = useState<string | null>(null);
  const [vibeImage, setVibeImage] = useState<string | null>(null);
  const [vibeImageName, setVibeImageName] = useState<string | null>(null);
  const [isDraggingVibeImage, setIsDraggingVibeImage] = useState(false);
  const vibeFileInputRef = useRef<HTMLInputElement>(null);
  const [vibeAudio, setVibeAudio] = useState<string | null>(null);
  const [vibeAudioDuration, setVibeAudioDuration] = useState<number>(0);
  const [isRecordingVibeAudio, setIsRecordingVibeAudio] = useState(false);
  const [vibeRecordingSeconds, setVibeRecordingSeconds] = useState(0);
  const [isPlayingVibeAudio, setIsPlayingVibeAudio] = useState(false);
  const vibeAudioRecRef = useRef<{
    stream: MediaStream;
    ctx: AudioContext;
    processor: ScriptProcessorNode;
    source: MediaStreamAudioSourceNode;
    chunks: Float32Array[];
    sampleRate: number;
    timer: number;
    startedAt: number;
  } | null>(null);
  const vibeAudioPlayerRef = useRef<HTMLAudioElement | null>(null);
  const vibeAbortRef = useRef<AbortController | null>(null);


  // Selectable parameters modal state
  const [activeModal, setActiveModal] = useState<'collection' | 'duration' | 'bpm' | 'key' | 'voice' | 'language' | 'lyrics' | 'cover' | 'tags' | null>(null);
  const [publishConfirmSong, setPublishConfirmSong] = useState<Song | null>(null);
  const [checkReportSong, setCheckReportSong] = useState<Song | null>(null);
  const [audioDurationSeconds, setAudioDurationSeconds] = useState<number | null>(null);
  const [bpm, setBpm] = useState<number | null>(null);
  const [timeSignature, setTimeSignature] = useState<'2' | '3' | '4' | '6' | null>(null);
  const [keyScale, setKeyScale] = useState<string>('');
  const [selectedRootNote, setSelectedRootNote] = useState<string>('');
  const [selectedScaleMode, setSelectedScaleMode] = useState<string>('minor');
  const [voiceCoverStrength, setVoiceCoverStrength] = useState<number>(0.65);
  const coverFileInputRef = useRef<HTMLInputElement>(null);
  const voiceFileInputRef = useRef<HTMLInputElement>(null);

  // Structured Lyrics Canvas state
  const [lyricsBlocks, setLyricsBlocks] = useState<LyricBlock[]>([]);
  const [lyricsRawText, setLyricsRawText] = useState('');
  const [lyricsMode, setLyricsMode] = useState<'canvas' | 'raw'>('canvas');
  const [lyricsPaletteCategory, setLyricsPaletteCategory] = useState<LyricCategory | 'all' | null>(null);
  const [lyricsTrayTab, setLyricsTrayTab] = useState<LyricCategory>('structure');
  const [insertingSepIndex, setInsertingSepIndex] = useState<number | null>(null);
  const [addingTagBlockId, setAddingTagBlockId] = useState<string | null>(null);

  const handleOpenLyricsModal = () => {
    const blocks = parseLyricsToBlocks(lyrics);
    setLyricsBlocks(blocks);
    setLyricsRawText(lyrics);
    setLyricsMode('canvas');
    setLyricsPaletteCategory(null);
    setLyricsTrayTab('structure');
    setInsertingSepIndex(null);
    setAddingTagBlockId(null);
    setActiveModal('lyrics');
  };

  const { userAddress: userAddr, readAddress } = useSelectedUserAddress();
  const addressRef = useRef(userAddr);
  addressRef.current = userAddr;
  const durationMin = generation?.duration?.min ?? 5;
  const durationMax = generation?.duration?.max ?? 300;
  const bpmMin = generation?.parameters?.bpm?.min ?? 30;
  const bpmMax = generation?.parameters?.bpm?.max ?? 300;
  const bpmStep = generation?.parameters?.bpm?.step ?? 1;
  const guideView = { mobilePocket, studioFlow, activeSection, financialsOpen, activeModal, modelMenuOpen, voiceTab, showNewAlbumModal, lyricsPaletteCategory, insertingSepIndex, addingTagBlockId };
  const guideViewRef = useRef(guideView); guideViewRef.current = guideView;
  const modalForStep = (id: string): typeof activeModal => {
    if (id === 'S4' || id.startsWith('L')) return 'lyrics';
    return ({ P2: 'language', P3: 'duration', P4: 'bpm', P5: 'key', P6: 'tags', O1: 'voice', O2: 'voice', O3: 'voice', C2: 'collection', C5: 'cover' } as const)[id as 'P2'] ?? null;
  };
  const guideInputs = { instrumental, busy: isVibing || isRecordingVibeAudio, lyricsBlocks, tracks: state.tracks, coverUrl, voiceSelected: !!(voiceFile || selectedVoiceId) };
  const guideInputsRef = useRef(guideInputs); guideInputsRef.current = guideInputs;
  useGuideOwner({
    id: 'studio', scope: userAddr ?? 'guest', handles: step => step.owner === 'studio',
    prepare: ({ step, bind }) => {
      const id = step.id;
      if (isVibing || isRecordingVibeAudio) return { retry: () => !guideInputsRef.current.busy, target: isVibing ? 'studio.songwriter-progress' : 'studio.vibe-audio', description: 'Wait for the current task to finish before changing views.' };
      const feed = ['S8', 'O4', 'C6'].includes(id);
      const vibe = ['S2', 'V1', 'V2', 'V3', 'V4'].includes(id);
      const wantsLyrics = id === 'S4' || id.startsWith('L') || id === 'P2';
      const blockedLyrics = wantsLyrics && instrumental;
      const modal = blockedLyrics ? null : modalForStep(id);
      const previousModal = bind('studio.previous-modal', activeModal ?? 'none');
      const lyricId = ['L4', 'L5'].includes(id) ? bind('lyric-section', lyricsBlocks[0]?.id) : undefined;
      const patch: Partial<typeof guideView> = {
        mobilePocket: feed ? 'feed' : 'create', modelMenuOpen: id === 'S6',
        studioFlow: id === 'S1' ? studioFlow : vibe ? 'vibe' : 'control', activeSection: ['S5', 'P3', 'P4', 'P5', 'P6', 'C2'].includes(id) ? 'params' : 'details', financialsOpen: id === 'C4',
        activeModal: modal, showNewAlbumModal: id === 'C3'
      };
      if (id === 'O1') patch.voiceTab = 'saved';
      if (id === 'O2') patch.voiceTab = 'upload';
      if (modal === 'lyrics') {
        if (activeModal !== 'lyrics') handleOpenLyricsModal();
        if (id === 'L2') patch.insertingSepIndex = -1;
        if (id === 'L3') patch.lyricsPaletteCategory = lyricsPaletteCategory ?? 'structure';
        if (id === 'L4' && lyricId) patch.addingTagBlockId = lyricId;
        if (id === 'L5') { patch.insertingSepIndex = null; patch.addingTagBlockId = null; }
        if (id === 'L6' && lyricsMode !== 'raw') handleSwitchLyricsMode('raw');
        else if (['L2', 'L3', 'L4', 'L5'].includes(id) && lyricsMode !== 'canvas') handleSwitchLyricsMode('canvas');
      }
      const view = prepareViews(guideView, () => guideViewRef.current, {
        mobilePocket: setMobilePocket, studioFlow: setStudioFlow, activeSection: setActiveSection,
        financialsOpen: setFinancialsOpen, activeModal: setActiveModal, modelMenuOpen: setModelMenuOpen, voiceTab: setVoiceTab,
        showNewAlbumModal: setShowNewAlbumModal, lyricsPaletteCategory: setLyricsPaletteCategory, insertingSepIndex: setInsertingSepIndex, addingTagBlockId: setAddingTagBlockId
      }, patch);
      const result = {
        ...view, canLeave: (next?: { id: string }) => modal && modalForStep(next?.id ?? '') === modal || draftCanLeave('studio'),
        leave: (next?: { id: string }) => {
          if (modal && modalForStep(next?.id ?? '') === modal) return;
          if (draftCanLeave('studio')) { view.leave?.(); if (guideViewRef.current.activeModal === modal && previousModal === 'none') setActiveModal(null); }
        },
        focus: id === 'S3' || id === 'V5' ? 'textarea' : id === 'P2' ? 'input' : id === 'P6' ? '.studio-tags-core-grid button' : id === 'P5' ? '.studio-param-presets-grid.keys button' : id === 'L2' || id === 'L4' ? '.studio-lyrics-tray-card' : id === 'L5' ? 'self' : id === 'O1' ? '.studio-voice-list button' : ['P3', 'P4', 'C4', 'C3'].includes(id) ? 'input' : id === 'S6' ? '[aria-selected="true"]' : id === 'L7' ? '[data-guide="lyrics.done"]' : undefined
      };
      if (blockedLyrics) return { ...result, retry: () => !guideInputsRef.current.instrumental, target: 'studio.instrumental', description: 'Turn off INSTRUMENTAL to use lyrics and a vocal language.' };
      if (id === 'O3' && !voiceFile && !selectedVoiceId) return { ...result, target: 'voice.selection-status', focus: 'self', description: 'Choose a saved voice or reference recording to adjust resemblance.', retry: () => guideInputsRef.current.voiceSelected };
      if (id === 'V5') return { ...result, target: 'studio.details' };
      if (id === 'C5' && !coverUrl) return { ...result, retry: () => !!guideInputsRef.current.coverUrl, target: 'studio.artwork-actions', description: 'Choose cover artwork before opening its preview.' };
      if (['L4', 'L5'].includes(id) && !lyricId) return { ...result, retry: () => guideInputsRef.current.lyricsBlocks.length > 0, target: 'lyrics.add-section', description: 'Use ADD SECTION to write your first section.' };
      if (['L4', 'L5'].includes(id) && !lyricsBlocks.some(block => block.id === lyricId)) return { ...result, target: 'lyrics.add-section', description: 'This section was removed. Reopen the Lyrics guide for the current canvas.' };
      if (['L4', 'L5'].includes(id)) return { ...result, entity: lyricId };
      if (feed) {
        const trackId = bind('variation', state.tracks.find(track => track.status === 'ready' && track.song.url)?.id);
        const track = state.tracks.find(track => track.id === trackId);
        if (!track) return { ...result, retry: () => guideInputsRef.current.tracks.some(track => track.status === 'ready' && !!track.song.url), target: 'studio.feed-empty', description: 'Your generated tracks appear here. Return to CREATE to prepare one.' };
        return { ...result, entity: trackId, description: id === 'C6' ? track.song.public ? 'MAKE PRIVATE hides the track’s Market listing.' : 'MAKE PUBLIC mints the track if needed and lists it on Market.' : undefined };
      }
      return result;
    },
  });

  const handleTogglePaletteCategory = (cat: LyricCategory | 'all') => {
    setLyricsPaletteCategory((prev) => (prev === cat ? null : cat));
  };

  const handleSwitchLyricsMode = (mode: 'canvas' | 'raw') => {
    if (mode === 'raw') {
      setLyricsRawText(serializeBlocksToLyrics(lyricsBlocks, lyricsRawText));
    } else {
      setLyricsBlocks(parseLyricsToBlocks(lyricsRawText));
    }
    setLyricsMode(mode);
  };

  const handleUpdateBlockText = (id: string, text: string) => {
    setLyricsBlocks((prev) =>
      prev.map((block) => (block.id === id ? { ...block, text } : block))
    );
  };

  const handleAddTagToBlock = (blockId: string, rawTag: string) => {
    const tag = ensureTagBrackets(rawTag);
    setLyricsBlocks((prev) =>
      prev.map((block) => {
        if (block.id !== blockId) return block;
        if (block.tags.some((t) => t.toLowerCase() === tag.toLowerCase())) return block;
        return { ...block, tags: [...block.tags, tag] };
      })
    );
    setAddingTagBlockId(null);
  };

  const handleRemoveTag = (blockId: string, tagIndex: number) => {
    setLyricsBlocks((prev) =>
      prev.map((block) => {
        if (block.id !== blockId) return block;
        const nextTags = [...block.tags];
        nextTags.splice(tagIndex, 1);
        return { ...block, tags: nextTags };
      })
    );
  };

  const handleInsertSection = (index: number, rawTag?: string) => {
    const newBlock = createBlock(rawTag ? [rawTag] : ['[Intro]'], '');
    setLyricsBlocks((prev) => {
      const next = [...prev];
      const insertAt = Math.max(0, Math.min(index, next.length));
      next.splice(insertAt, 0, newBlock);
      return next;
    });
    setInsertingSepIndex(null);
  };

  const handleMoveBlock = (index: number, direction: 'up' | 'down') => {
    setLyricsBlocks((prev) => {
      const targetIndex = direction === 'up' ? index - 1 : index + 1;
      if (targetIndex < 0 || targetIndex >= prev.length) return prev;
      const next = [...prev];
      const [moved] = next.splice(index, 1);
      next.splice(targetIndex, 0, moved);
      return next;
    });
  };

  const handleDeleteBlock = (index: number) => {
    setLyricsBlocks((prev) => {
      if (prev.length <= 1) {
        return [createBlock(['[Intro]'], '')];
      }
      const next = [...prev];
      next.splice(index, 1);
      return next;
    });
  };

  const handleApplyLyrics = () => {
    const finalLyrics =
      lyricsMode === 'raw'
        ? lyricsRawText
        : serializeBlocksToLyrics(lyricsBlocks, lyricsRawText);
    setLyrics(finalLyrics);
    setActiveModal(null);
    toast.success('Structured lyrics updated');
  };



  const applyResolvedCover = (imageUrl: string | null) => {
    latestCoverUrlRef.current = imageUrl;
    setCoverUrl(imageUrl);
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
          const canon = canonicalAddress(patchAddr);
          if (canon) queryClient.setQueriesData<Song[]>({ queryKey: ['songs', 'creator', canon] }, () => nextCached);
        }
        void api.fetch(`/api/songs/${encodeURIComponent(id)}`, {
          method: 'PATCH',
          userAddress: patchAddr,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ image: imageUrl }),
        }).catch(() => { });
      }
    }
  };

  const handleCoverFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setIsGeneratingCover(true);
    try {
      const data = new FormData();
      data.append('file', file);
      const response = await api.fetch('/api/generation/cover', { method: 'POST', body: data });
      const result = await response.json();
      if (!response.ok || !result.imageUrl) throw new Error(result.error || 'Could not upload cover');
      applyResolvedCover(result.imageUrl);
      toast.success('Cover uploaded');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not upload cover');
    } finally {
      setIsGeneratingCover(false);
    }
  };

  const { refreshSession, refreshCredits } = useSession();
  const { voices, loading: loadingVoices, error: voicesError, refresh: refreshVoices, remember: rememberVoice } = useVoices(readAddress);
  const voiceOutput = model === 'sft' ? 'sft' : 'turbo';
  const selectedVoice = voices.find(voice => voice.id === selectedVoiceId);
  const canUseVoice = voiceMode === 'reference' ? Boolean(voiceFile) : Boolean(selectedVoice && voiceReady(selectedVoice, voiceOutput));
  const voiceName = voiceMode === 'reference' ? voiceFile?.name : selectedVoice?.name;
  useEffect(() => {
    scopeRef.current++;
    return () => {
      scopeRef.current++;
      for (const ctrl of generationStreamsRef.current.values()) ctrl.abort();
      generationStreamsRef.current.clear();
      activeGenerationsRef.current = 0;
      vibeAbortRef.current?.abort();
      coverAbortRef.current?.abort();
      coverAbortRef.current = null;
      if (vibeAudioRecRef.current) {
        window.clearInterval(vibeAudioRecRef.current.timer);
        try {
          vibeAudioRecRef.current.processor.disconnect();
          vibeAudioRecRef.current.source.disconnect();
        } catch {
          // ignore
        }
        vibeAudioRecRef.current.stream.getTracks().forEach((t) => t.stop());
        void vibeAudioRecRef.current.ctx.close().catch(() => { });
        vibeAudioRecRef.current = null;
      }
      if (vibeAudioPlayerRef.current) {
        vibeAudioPlayerRef.current.pause();
        vibeAudioPlayerRef.current = null;
      }
      store.setGenerating(false);
    };
  }, [userAddr]);
  useEffect(() => {
    uploadedVoice.current = null;
    setUploadedVoiceId(null);
    setSelectedVoiceId('');
    setUseVoice(false);
  }, [readAddress]);

  useEffect(() => {
    if (!readAddress) return;
    const pending = readPendingGenerations(readAddress);
    if (!pending.length) return;
    const scope = scopeRef.current;
    for (const batch of pending) {
      if (generationStreamsRef.current.has(batch.taskId)) continue;
      const existingTracks = store.getState().tracks;
      const missingPlaceholders = batch.placeholders.filter(
        (p) => !existingTracks.some((t) => t.id === p.id || (t.batchId === batch.taskId && t.song.id === p.song.id))
      );
      if (missingPlaceholders.length > 0) {
        store.addTracks(missingPlaceholders);
      }
      const controller = new AbortController();
      generationStreamsRef.current.set(batch.taskId, controller);
      beginGeneration();
      let settled = false;
      void (async () => {
        try {
          await watch(
            `/api/generation/events/${encodeURIComponent(batch.taskId)}?songId=${encodeURIComponent(batch.songId)}`,
            controller.signal,
            async (result) => {
              if (scope !== scopeRef.current) return true;
              if (!result.status) return false;
              if (result.status === 'ready') {
                settled = true;
                writePendingGenerations(readAddress, readPendingGenerations(readAddress).filter((item) => item.taskId !== batch.taskId));
                const returnedSongs: Array<{ id: string; variation: 1 | 2; title: string; url: string; duration?: number }> =
                  Array.isArray(result.songs) && result.songs.length
                    ? result.songs
                    : Array.isArray(result.audioUrls)
                      ? result.audioUrls.map((url: string, idx: number) => ({
                        id: idx === 0 ? result.songAId : result.songBId,
                        variation: (idx + 1) as 1 | 2,
                        title: batch.pairSlots[idx]?.title || `${batch.baseTitle} (#${idx + 1})`,
                        url,
                        duration: result.durations?.[idx],
                      }))
                      : [];
                if (!returnedSongs.length || returnedSongs.some((item) => !item.id || typeof item.url !== 'string' || !item.url)) {
                  throw new Error('Generation returned no audio');
                }
                const finalizedSongs: Song[] = [];
                for (let index = 0; index < returnedSongs.length; index++) {
                  const item = returnedSongs[index];
                  const targetPlaceholder = batch.placeholders[index];
                  const song: Song = {
                    ...(targetPlaceholder?.song ?? batch.placeholders[0].song),
                    id: item.id,
                    url: item.url,
                    duration: item.duration ?? result.durations?.[index],
                    title: item.title || `${batch.baseTitle} (#${index + 1})`,
                    image: batch.resolvedTrackCover || targetPlaceholder?.song.image || '',
                    album_ids: batch.genAlbumId ? [batch.genAlbumId] : [],
                  };
                  store.addSong(song);
                  finalizedSongs.push(song);
                  if (targetPlaceholder) {
                    store.updateTrack(targetPlaceholder.id, { status: 'ready', progress: 100, song });
                  }
                }
                const cached = readSongs(readAddress) ?? [];
                const nextSongs = [...finalizedSongs, ...cached.filter((s) => !finalizedSongs.some((done) => done.id === s.id))];
                writeSongs(nextSongs, readAddress);
                const canon = canonicalAddress(readAddress);
                if (canon) {
                  queryClient.setQueriesData<Song[]>({ queryKey: ['songs', 'creator', canon] }, () => nextSongs);
                  void queryClient.invalidateQueries({ queryKey: ['songs', 'creator', canon] });
                }
                toast.success(`${batch.baseTitle} ready`);
                return true;
              } else if (result.status === 'error') {
                settled = true;
                writePendingGenerations(readAddress, readPendingGenerations(readAddress).filter((item) => item.taskId !== batch.taskId));
                throw new Error(result.error || 'Generation failed');
              } else {
                for (const p of batch.placeholders) {
                  store.updateTrack(p.id, { progress: result.progress ?? 0 });
                }
              }
              return false;
            },
            { userAddress: readAddress }
          );
        } catch (error) {
          if (scope !== scopeRef.current || controller.signal.aborted) return;
          settled = true;
          writePendingGenerations(readAddress, readPendingGenerations(readAddress).filter((item) => item.taskId !== batch.taskId));
          for (const p of batch.placeholders) {
            store.updateTrack(p.id, { status: 'error', progress: 0 });
          }
          toast.error(error instanceof Error ? error.message : 'Could not resume generation');
        } finally {
          if (generationStreamsRef.current.get(batch.taskId) === controller) {
            generationStreamsRef.current.delete(batch.taskId);
          }
          endGeneration();
          if (settled) {
            void refreshSession().catch(() => { });
            void refreshCredits().catch(() => { });
          }
        }
      })();
    }
  }, [readAddress, queryClient, refreshSession, refreshCredits]);

  const { toggle: togglePublic, pending: publicPending } = usePublic();

  useEffect(() => {
    return store.subscribe(setState);
  }, []);

  useEffect(() => {
    if (!readAddress) {
      setAlbums([]);
      setSelectedAlbumId('');
      return;
    }
    api.fetch(`/api/albums?creator=${encodeURIComponent(readAddress)}`)
      .then((res) => res.json())
      .then((data) => {
        if (Array.isArray(data)) {
          setAlbums(data);
        }
      })
      .catch((err) => console.error('Failed to fetch albums:', err));
  }, [readAddress]);

  const allSelectedTags = [
    ...activeGenres,
    ...activeProduction,
    ...activeMoods,
    ...(instrumental ? [] : activeVocals),
  ];

  const openTagModal = (dim: 'genres' | 'production' | 'mood' | 'vocal') => {
    setTagDimension(dim);
    setActiveModal('tags');
  };

  const requestCoverArt = async (
    context: {
      title: string;
      prompt: string;
      lyrics: string;
      instrumental: boolean;
      genres: string[];
      production: string[];
      mood: string[];
      vocal: string[];
    },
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
    ];
    if (!cleanPrompt && !cleanLyrics && !cleanTitle && contextTags.length === 0) {
      if (!opts.silent) {
        toast.error('Enter a prompt, title, lyrics, or tags first to generate cover');
      }
      return;
    }

    if (!opts.silent) {
      const wasLoggedIn = Boolean(addressRef.current);
      if (!await openGate({ steps: wasLoggedIn ? ['terms', 'funding'] : ['login', 'terms', 'funding'] })) return;
    }
    const activeAddr = opts.userAddress || addressRef.current;
    if (!activeAddr) return;

    coverAbortRef.current?.abort();
    const controller = new AbortController();
    coverAbortRef.current = controller;
    const reqId = ++coverReqIdRef.current;

    pendingCoverSongIdsRef.current.clear();
    latestCoverUrlRef.current = null;
    setIsGeneratingCover(true);
    try {
      const res = await api.fetch('/api/generation/cover', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        userAddress: activeAddr,
        signal: controller.signal,
        body: JSON.stringify({
          title: cleanTitle || undefined,
          prompt: cleanPrompt || undefined,
          lyrics: cleanLyrics || undefined,
          genres: context.genres,
          production: context.production,
          mood: context.mood,
          vocal: context.instrumental ? [] : context.vocal,
        }),
      });
      if (reqId !== coverReqIdRef.current || controller.signal.aborted) return;
      if (res.status === 402) {
        if (!opts.silent) {
          void openGate({ steps: ['terms', 'funding'], reason: 'Session budget exhausted' })
            .then(ready => { if (ready && !opts.retry && reqId === coverReqIdRef.current) void requestCoverArt(context, { ...opts, retry: true }); });
        }
        return;
      }
      const data = await res.json();
      if (reqId !== coverReqIdRef.current || controller.signal.aborted) return;
      if (!res.ok) throw new Error(data.error || 'Failed to generate cover');
      applyResolvedCover(data.imageUrl);
      if (!opts.silent) {
        toast.success('Cover generated');
      }
    } catch (err: any) {
      if (err?.name === 'AbortError' || reqId !== coverReqIdRef.current) return;
      if (!opts.silent) {
        toast.error(err.message || 'Error generating cover');
      }
    } finally {
      if (reqId === coverReqIdRef.current) {
        setIsGeneratingCover(false);
        if (coverAbortRef.current === controller) coverAbortRef.current = null;
      }
    }
  };

  const handleGenerateCover = async (retry = false) =>
    requestCoverArt(
      {
        title,
        prompt,
        lyrics,
        instrumental,
        genres: activeGenres,
        production: activeProduction,
        mood: activeMoods,
        vocal: activeVocals,
      },
      { retry },
    );

  const handleCreateAlbum = async () => {
    if (!addressRef.current) {
      if (!await openGate({ steps: ['login'] })) return;
    }
    const activeAddr = addressRef.current;
    if (!activeAddr) return;
    if (!newAlbumTitle.trim()) return;
    setCreatingAlbum(true);
    try {
      const res = await api.fetch('/api/albums', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: newAlbumTitle.trim(),
          creator: activeAddr,
        }),
      });
      const album: Album = await res.json();
      if (!res.ok) throw new Error((album as any).error || 'Failed to create album');
      setAlbums((prev) => [album, ...prev]);
      setSelectedAlbumId(album.id);
      setShowNewAlbumModal(false);
      setNewAlbumTitle('');
      toast.success('Album created');
    } catch (err: any) {
      toast.error(err.message || 'Error creating album');
    } finally {
      setCreatingAlbum(false);
    }
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (files && files[0]) {
      uploadedVoice.current = null;
      setUploadedVoiceId(null);
      setVoiceFile(files[0]);
      currentVoiceFile.current = files[0];
      setVoiceMode('reference');
    }
  };

  const canSubmitGeneration = instrumental
    ? prompt.trim().length >= 3 || allSelectedTags.length > 0
    : prompt.trim().length >= 3 || lyrics.trim().length >= 3 || allSelectedTags.length > 0;

  const canSubmitVibe =
    prompt.trim().length >= 2 || Boolean(vibeImage) || Boolean(vibeAudio) || isRecordingVibeAudio;

  const encodeWav16kMonoDataUrl = (chunks: Float32Array[], sourceRate: number): { dataUrl: string; durationSec: number } => {
    const totalLength = chunks.reduce((acc, c) => acc + c.length, 0);
    const merged = new Float32Array(totalLength);
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.length;
    }

    const targetRate = 16000;
    const ratio = sourceRate / targetRate;
    const outLength = Math.max(1, Math.round(totalLength / ratio));
    const resampled = new Float32Array(outLength);
    for (let i = 0; i < outLength; i++) {
      const srcIdx = i * ratio;
      const idx0 = Math.floor(srcIdx);
      const idx1 = Math.min(totalLength - 1, idx0 + 1);
      const frac = srcIdx - idx0;
      resampled[i] = merged[idx0] * (1 - frac) + merged[idx1] * frac;
    }

    const buffer = new ArrayBuffer(44 + outLength * 2);
    const view = new DataView(buffer);
    const writeAscii = (pos: number, str: string) => {
      for (let i = 0; i < str.length; i++) view.setUint8(pos + i, str.charCodeAt(i));
    };

    writeAscii(0, 'RIFF');
    view.setUint32(4, 36 + outLength * 2, true);
    writeAscii(8, 'WAVE');
    writeAscii(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); // PCM
    view.setUint16(22, 1, true); // Mono
    view.setUint32(24, targetRate, true);
    view.setUint32(28, targetRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeAscii(36, 'data');
    view.setUint32(40, outLength * 2, true);

    for (let i = 0; i < outLength; i++) {
      const s = Math.max(-1, Math.min(1, resampled[i]));
      view.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    }

    const bytes = new Uint8Array(buffer);
    let binary = '';
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
    }
    const base64 = btoa(binary);
    return {
      dataUrl: `data:audio/wav;base64,${base64}`,
      durationSec: Math.max(1, Math.round(outLength / targetRate)),
    };
  };

  const stopVibeAudioRecording = (): { dataUrl: string; durationSec: number } | null => {
    const rec = vibeAudioRecRef.current;
    if (!rec) {
      setIsRecordingVibeAudio(false);
      return null;
    }
    vibeAudioRecRef.current = null;
    window.clearInterval(rec.timer);
    try {
      rec.processor.disconnect();
      rec.source.disconnect();
    } catch {
      // ignore
    }
    rec.stream.getTracks().forEach((t) => t.stop());
    void rec.ctx.close().catch(() => { });
    setIsRecordingVibeAudio(false);

    if (rec.chunks.length === 0) return null;
    const encoded = encodeWav16kMonoDataUrl(rec.chunks, rec.sampleRate);
    setVibeAudio(encoded.dataUrl);
    setVibeAudioDuration(encoded.durationSec);
    return encoded;
  };

  const startVibeAudioRecording = async () => {
    if (isRecordingVibeAudio) {
      stopVibeAudioRecording();
      return;
    }
    if (vibeAudioPlayerRef.current) {
      vibeAudioPlayerRef.current.pause();
      vibeAudioPlayerRef.current = null;
      setIsPlayingVibeAudio(false);
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: true,
        },
      });
      const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
      const ctx: AudioContext = new AudioCtx();
      const source = ctx.createMediaStreamSource(stream);
      const processor = ctx.createScriptProcessor(4096, 1, 1);
      const chunks: Float32Array[] = [];

      processor.onaudioprocess = (ev) => {
        const input = ev.inputBuffer.getChannelData(0);
        chunks.push(new Float32Array(input));
      };

      source.connect(processor);
      processor.connect(ctx.destination);

      const startedAt = Date.now();
      setVibeRecordingSeconds(0);
      setIsRecordingVibeAudio(true);

      const timer = window.setInterval(() => {
        const elapsed = Math.floor((Date.now() - startedAt) / 1000);
        setVibeRecordingSeconds(elapsed);
        if (elapsed >= 30) {
          stopVibeAudioRecording();
        }
      }, 250);

      vibeAudioRecRef.current = {
        stream,
        ctx,
        processor,
        source,
        chunks,
        sampleRate: ctx.sampleRate || 44100,
        timer,
        startedAt,
      };
    } catch {
      toast.error('Microphone access is required to record a hum or voice prompt');
    }
  };

  const togglePlayVibeAudio = () => {
    if (!vibeAudio) return;
    if (isPlayingVibeAudio && vibeAudioPlayerRef.current) {
      vibeAudioPlayerRef.current.pause();
      vibeAudioPlayerRef.current = null;
      setIsPlayingVibeAudio(false);
      return;
    }
    const audioEl = new Audio(vibeAudio);
    vibeAudioPlayerRef.current = audioEl;
    setIsPlayingVibeAudio(true);
    audioEl.onended = () => {
      setIsPlayingVibeAudio(false);
      vibeAudioPlayerRef.current = null;
    };
    audioEl.onerror = () => {
      setIsPlayingVibeAudio(false);
      vibeAudioPlayerRef.current = null;
    };
    void audioEl.play().catch(() => {
      setIsPlayingVibeAudio(false);
      vibeAudioPlayerRef.current = null;
    });
  };

  const clearVibeAudio = () => {
    if (isRecordingVibeAudio) {
      stopVibeAudioRecording();
    }
    if (vibeAudioPlayerRef.current) {
      vibeAudioPlayerRef.current.pause();
      vibeAudioPlayerRef.current = null;
    }
    setIsPlayingVibeAudio(false);
    setVibeAudio(null);
    setVibeAudioDuration(0);
    setVibeRecordingSeconds(0);
  };

  const formatShortSec = (sec: number) => {
    const s = Math.max(0, Math.floor(sec));
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return `${m}:${rem < 10 ? '0' : ''}${rem}`;
  };

  const attachVibeImageFile = (file: File) => {
    if (!file.type.startsWith('image/')) {
      toast.error('Please select a valid image file');
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => toast.error('Could not read image file');
    reader.onload = () => {
      const dataUrl = typeof reader.result === 'string' ? reader.result : '';
      if (!dataUrl) return;
      const img = new Image();
      img.onload = () => {
        try {
          const maxEdge = 768;
          let { width, height } = img;
          if (width > maxEdge || height > maxEdge) {
            if (width >= height) {
              height = Math.max(1, Math.round((height * maxEdge) / width));
              width = maxEdge;
            } else {
              width = Math.max(1, Math.round((width * maxEdge) / height));
              height = maxEdge;
            }
          }
          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext('2d');
          if (!ctx) {
            setVibeImage(dataUrl);
            setVibeImageName(file.name);
            return;
          }
          ctx.drawImage(img, 0, 0, width, height);
          setVibeImage(canvas.toDataURL('image/jpeg', 0.82));
          setVibeImageName(file.name);
        } catch {
          setVibeImage(dataUrl);
          setVibeImageName(file.name);
        }
      };
      img.onerror = () => {
        setVibeImage(dataUrl);
        setVibeImageName(file.name);
      };
      img.src = dataUrl;
    };
    reader.readAsDataURL(file);
  };

  const handleVibeImageChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      attachVibeImageFile(file);
    }
    e.target.value = '';
  };

  const handleVibe = async (retry = false) => {
    const trimmedPrompt = prompt.trim();
    if (isVibing || !canSubmitVibe) return;

    let activeAudio = vibeAudio;
    if (isRecordingVibeAudio) {
      const finalized = stopVibeAudioRecording();
      activeAudio = finalized?.dataUrl || activeAudio;
    }

    if (trimmedPrompt.length < 2 && !vibeImage && !activeAudio) return;

    const wasLoggedIn = Boolean(addressRef.current);
    if (!await openGate({ steps: wasLoggedIn ? ['terms', 'funding'] : ['login', 'terms', 'funding'] })) return;
    const activeAddr = addressRef.current;
    if (!activeAddr) return;

    const controller = new AbortController();
    vibeAbortRef.current?.abort();
    vibeAbortRef.current = controller;
    coverAbortRef.current?.abort();
    coverAbortRef.current = null;
    coverReqIdRef.current += 1;
    pendingCoverSongIdsRef.current.clear();
    applyResolvedCover(null);

    const attachedImage = vibeImage;
    setIsVibing(true);
    setVibeStep(
      attachedImage && activeAudio
        ? 'Analyzing image and voice/hum vibe...'
        : activeAudio
          ? 'Analyzing voice/hum rhythm, mood, and words...'
          : attachedImage
            ? 'Translating image into song prompt...'
            : 'Composing song details...'
    );
    setStudioFlow('control');
    setActiveSection('details');

    try {
      const res = await api.fetch('/api/vibe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        userAddress: activeAddr,
        signal: controller.signal,
        body: JSON.stringify({
          prompt: trimmedPrompt || undefined,
          image: attachedImage || undefined,
          audio: activeAudio || undefined,
          modelVariant: model === 'sft' ? 'sft' : 'turbo',
        }),
      });

      if (!res.ok) {
        if (res.status === 402) {
          void openGate({ steps: ['terms', 'funding'], reason: 'Session budget exhausted' })
            .then(ready => { if (ready && !retry) void handleVibe(true); });
          return;
        }
        const errData = await res.json().catch(() => ({ error: 'Could not generate song details' }));
        throw new Error(errData.error || 'Could not generate song details');
      }

      // Clear one-shot vibe attachments once accepted so they never bleed into subsequent songs
      if (attachedImage) {
        setVibeImage(null);
        setVibeImageName(null);
      }
      if (activeAudio) {
        setVibeAudio(null);
        setVibeAudioDuration(0);
      }

      if (!res.body) {
        throw new Error('Song composition stream is unavailable');
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let vibeCompleted = false;
      let vibeFailed = false;
      const vibeSnapshot = {
        title: '',
        prompt: trimmedPrompt,
        lyrics: '',
        instrumental: false,
        genres: [] as string[],
        production: [] as string[],
        mood: [] as string[],
        vocal: [] as string[],
      };

      const applyEvent = (event: any) => {
        if (!event || typeof event !== 'object') return;
        if (event.type === 'status') {
          setVibeStep(event.step || event.message || 'Vibing...');
          return;
        }
        if (event.type === 'lyrics_start') {
          vibeSnapshot.lyrics = '';
          setLyrics('');
          setVibeStep('Writing lyrics...');
          return;
        }
        if (event.type === 'lyrics_delta' && typeof event.delta === 'string') {
          vibeSnapshot.lyrics += event.delta;
          setLyrics((prev) => prev + event.delta);
          return;
        }
        if (event.type === 'songwriter_ready') {
          setIsVibing(false);
          setVibeStep(null);
          return;
        }
        if (event.type === 'field') {
          const { field, value } = event;
          if (field === 'title' && typeof value === 'string') {
            vibeSnapshot.title = value;
            setTitle(value);
          } else if (field === 'prompt' && typeof value === 'string') {
            vibeSnapshot.prompt = value;
            setPrompt(value);
          } else if (field === 'instrumental') {
            const isInst = Boolean(value);
            vibeSnapshot.instrumental = isInst;
            if (isInst) {
              vibeSnapshot.vocal = [];
              vibeSnapshot.lyrics = '';
            }
            setInstrumental(isInst);
          } else if (field === 'vocalLanguage') {
            setSelectedLanguage(value ? String(value) : null);
          } else if (field === 'lyrics' && typeof value === 'string') {
            vibeSnapshot.lyrics = value;
            setLyrics(value);
          } else if (field === 'genres' && Array.isArray(value)) {
            const next = value.map((t: unknown) => String(t)).slice(0, 3);
            vibeSnapshot.genres = next;
            setActiveGenres(next);
          } else if (field === 'production' && Array.isArray(value)) {
            const next = value.map((t: unknown) => String(t)).slice(0, 4);
            vibeSnapshot.production = next;
            setActiveProduction(next);
          } else if (field === 'mood' && Array.isArray(value)) {
            const next = value.map((t: unknown) => String(t)).slice(0, 3);
            vibeSnapshot.mood = next;
            setActiveMoods(next);
          } else if (field === 'vocal' && Array.isArray(value)) {
            const next = value.map((t: unknown) => String(t)).slice(0, 4);
            vibeSnapshot.vocal = next;
            setActiveVocals(next);
          } else if (field === 'bpm') {
            setBpm(typeof value === 'number' && Number.isFinite(value) ? value : null);
          } else if (field === 'timeSignature') {
            const ts = value ? String(value) : null;
            setTimeSignature(ts === '2' || ts === '3' || ts === '4' || ts === '6' ? ts : null);
          } else if (field === 'keyScale' && typeof value === 'string') {
            setKeyScale(value);
            const parts = value.trim().split(/\s+/);
            if (parts[0]) setSelectedRootNote(parts[0]);
            if (parts[1]) setSelectedScaleMode(parts[1].toLowerCase());
          } else if (field === 'audioDuration') {
            setAudioDurationSeconds(typeof value === 'number' && Number.isFinite(value) ? value : null);
          }
          return;
        }
        if (event.type === 'error') {
          vibeFailed = true;
          toast.error(event.message || 'Could not complete song details');
          return;
        }
        if (event.type === 'done') {
          vibeCompleted = true;
          toast.success('Song details ready');
        }
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let newlineIdx: number;
        while ((newlineIdx = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newlineIdx).trim();
          buffer = buffer.slice(newlineIdx + 1);
          if (line) {
            try {
              applyEvent(JSON.parse(line));
            } catch {
              // ignore malformed partial line
            }
          }
        }
      }

      const trailing = buffer.trim();
      if (trailing) {
        try {
          applyEvent(JSON.parse(trailing));
        } catch {
          // ignore
        }
      }

      if (vibeCompleted && !vibeFailed && !controller.signal.aborted) {
        // Hand off full completed song context (including lyrics) to standalone cover upsampler non-blocking
        void requestCoverArt(vibeSnapshot, { silent: true, userAddress: activeAddr });
      }
    } catch (err: any) {
      if (err?.name !== 'AbortError') {
        toast.error(err?.message || 'Could not generate song details');
      }
    } finally {
      setIsVibing(false);
      setVibeStep(null);
      if (vibeAbortRef.current === controller) {
        vibeAbortRef.current = null;
      }
      void refreshSession().catch(() => { });
      void refreshCredits().catch(() => { });
    }
  };

  const handleGenerate = async () => {
    if (submittingRef.current || isVibing || !canSubmitGeneration) return;

    const wasLoggedIn = Boolean(addressRef.current);
    submittingRef.current = true;
    setIsSubmitting(true);
    let handedOff = false;
    try {
      if (!await openGate({ steps: wasLoggedIn ? ['terms', 'funding'] : ['login', 'terms', 'funding'] })) return;
      const activeAddr = addressRef.current;
      if (!activeAddr) return;

      if (useVoice && !canUseVoice) {
        const modeLabel = generation?.modes.find((m) => m.id === voiceOutput)?.label ?? voiceOutput;
        toast.error(voiceMode === 'trained' ? `This voice is not ready for ${modeLabel}` : 'Choose a voice sample');
        return;
      }

      handedOff = true;
      void executeGenerate(false, activeAddr);
    } finally {
      if (!handedOff) {
        submittingRef.current = false;
        setIsSubmitting(false);
      }
    }
  };

  const executeGenerate = async (retry = false, resolvedAddr?: string) => {
    const activeAddr = resolvedAddr || addressRef.current;
    if (!activeAddr) return;
    submittingRef.current = true;
    setIsSubmitting(true);
    let submitted = false;
    const releaseSubmit = () => {
      if (submitted) return;
      submitted = true;
      submittingRef.current = false;
      setIsSubmitting(false);
    };
    const scope = scopeRef.current;
    const genTitle = title.trim();
    const genAlbumId = selectedAlbumId || null;
    const initialCover = latestCoverUrlRef.current || coverUrl || '';
    const coverPendingAtStart = isGeneratingCover && !initialCover;
    beginGeneration();
    let ended = false;
    const finishGeneration = () => {
      if (ended) return;
      ended = true;
      endGeneration();
    };

    try {
      if (!generation || !model) throw new Error('Music options are unavailable');
      const modelVariant = model;

      let voiceId: string | undefined;
      if (useVoice) {
        if (voiceMode === 'trained') {
          const modeLabel = generation.modes.find((m) => m.id === voiceOutput)?.label ?? voiceOutput;
          if (!selectedVoice || !voiceReady(selectedVoice, voiceOutput)) throw new Error(`This voice is not ready for ${modeLabel}`);
          voiceId = selectedVoice.id;
        } else {
          if (!voiceFile) throw new Error('Choose a voice sample');
          const saved = uploadedVoice.current;
          if (saved?.file === voiceFile && saved.creator === activeAddr) {
            voiceId = saved.id;
          } else {
            const formData = new FormData();
            formData.append('creator', activeAddr);
            formData.append('name', voiceFile.name.replace(/\.[^/.]+$/, ''));
            formData.append('file', voiceFile);
            const response = await api.fetch('/api/voices/upload', { method: 'POST', body: formData, userAddress: activeAddr });
            if (response.status === 402) {
              releaseSubmit();
              finishGeneration();
              if (!retry && await openGate({ steps: ['terms', 'funding'], reason: 'Session budget exhausted' })) return executeGenerate(true, activeAddr);
              return;
            }
            const result = await response.json();
            if (!response.ok || !result.voice?.id) throw new Error(result.error || 'Could not upload voice sample');
            if (scope !== scopeRef.current) return;
            const savedVoice = rememberVoice(result.voice);
            if (!savedVoice.sample_url) throw new Error('Voice sample is unavailable');
            if (currentVoiceFile.current === voiceFile) {
              uploadedVoice.current = { file: voiceFile, creator: activeAddr, id: savedVoice.id };
              setUploadedVoiceId(savedVoice.id);
            }
            voiceId = savedVoice.id;
            void refreshVoices();
          }
        }
      }
      if (scope !== scopeRef.current) return;

      const currentCover = (coverPendingAtStart ? (latestCoverUrlRef.current || coverUrl) : initialCover) || undefined;
      const res = await api.fetch('/api/generation/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          creatorAddress: activeAddr,
          title: genTitle || undefined,
          image: currentCover,
          albumId: genAlbumId || undefined,
          prompt,
          lyrics: instrumental ? undefined : (lyrics.trim() ? lyrics : undefined),
          instrumental,
          vocalLanguage: selectedLanguage && !instrumental ? selectedLanguage : undefined,
          modelVariant,
          genres: activeGenres,
          production: activeProduction,
          mood: activeMoods,
          vocal: instrumental ? [] : activeVocals,
          tags: allSelectedTags,
          licenses,
          stream_price: streamPrice,
          license_price: licensePrice,
          audioDuration: audioDurationSeconds || undefined,
          bpm: bpm || undefined,
          timeSignature: timeSignature || undefined,
          keyScale: keyScale.trim() || undefined,
          ...(useVoice ? { voiceId, voiceMode, voiceCoverStrength } : {}),
        }),
      });

      if (!res.ok) {
        if (res.status === 402) {
          releaseSubmit();
          finishGeneration();
          if (!retry && await openGate({ steps: ['terms', 'funding'], reason: 'Session budget exhausted' })) return executeGenerate(true, activeAddr);
          return;
        }
        const err = await res.json().catch(() => ({ error: 'Failed to start generation' }));
        throw new Error(err.error || 'Failed to dispatch generation task');
      }

      const payload = await res.json();
      const { taskId, songId, songBId, songs: createdSlots, title: serverTitle } = payload as {
        taskId: string;
        songId: string;
        songBId?: string;
        songs?: Array<{ id: string; variation: 1 | 2; title: string }>;
        title?: string;
      };
      const now = Date.now();
      const liveState = store.getState();
      const untitledBaseSet = new Set<string>();
      for (const s of liveState.songs || []) if (s.title?.startsWith('Untitled')) untitledBaseSet.add(s.title.replace(/\s*\(#\d+\)$/, ''));
      for (const t of liveState.tracks || []) if (t.song?.title?.startsWith('Untitled')) untitledBaseSet.add(t.song.title.replace(/\s*\(#\d+\)$/, ''));
      const baseTitle = serverTitle?.trim() || genTitle || `Untitled #${untitledBaseSet.size + 1}`;
      const resolvedTrackCover = (coverPendingAtStart ? (latestCoverUrlRef.current || coverUrl) : initialCover) || '';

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

      const placeholders: Track[] = pairSlots.map((slot) => {
        const draftSong: Song = {
          id: slot.id,
          title: slot.title,
          duration: audioDurationSeconds || undefined,
          tags: allSelectedTags,
          genres: activeGenres,
          production: activeProduction,
          mood: activeMoods,
          vocal: instrumental ? [] : activeVocals,
          creator: activeAddr,
          public: false,
          image: resolvedTrackCover,
          album_ids: genAlbumId ? [genAlbumId] : [],
          licenses,
          stream_price: streamPrice,
          license_price: licensePrice,
          url: '',
          created_at: new Date(now).toISOString(),
        };
        return {
          id: `trk-${now}-${Math.random().toString(36).slice(2, 6)}-${slot.variation}`,
          batchId: taskId,
          song: draftSong,
          variation: slot.variation,
          status: 'generating',
          progress: 15,
        };
      });

      store.addTracks(placeholders);
      setFeedPage(0);
      releaseSubmit();
      if (coverPendingAtStart && resolvedTrackCover) {
        for (const slot of pairSlots) {
          if (!slot.id) continue;
          void api.fetch(`/api/songs/${encodeURIComponent(slot.id)}`, {
            method: 'PATCH',
            userAddress: activeAddr,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ image: resolvedTrackCover }),
          }).catch(() => { });
        }
      }
      setMobilePocket('feed');

      toast.info(activeGenerationsRef.current > 1 ? `Queued ${baseTitle}` : 'Generating tracks...');

      const pendingEntry: PendingBatch = {
        taskId,
        songId,
        baseTitle,
        pairSlots,
        placeholders,
        genAlbumId,
        resolvedTrackCover,
        createdAt: now,
      };
      writePendingGenerations(activeAddr, [
        pendingEntry,
        ...readPendingGenerations(activeAddr).filter((item) => item.taskId !== taskId),
      ]);

      const controller = new AbortController();
      generationStreamsRef.current.set(taskId, controller);
      let settled = false;
      try {
        await watch(`/api/generation/events/${encodeURIComponent(taskId)}?songId=${encodeURIComponent(songId)}`, controller.signal, async result => {
          if (scope !== scopeRef.current) return true;
          if (!result.status) return false;
          if (result.status === 'ready') {
            settled = true;
            writePendingGenerations(activeAddr, readPendingGenerations(activeAddr).filter((item) => item.taskId !== taskId));
            const returnedSongs: Array<{ id: string; variation: 1 | 2; title: string; url: string; duration?: number }> =
              Array.isArray(result.songs) && result.songs.length
                ? result.songs
                : Array.isArray(result.audioUrls)
                  ? result.audioUrls.map((url: string, idx: number) => ({
                    id: idx === 0 ? result.songAId : result.songBId,
                    variation: (idx + 1) as 1 | 2,
                    title: pairSlots[idx]?.title || `${baseTitle} (#${idx + 1})`,
                    url,
                    duration: result.durations?.[idx],
                  }))
                  : [];
            if (!returnedSongs.length || returnedSongs.some((item) => !item.id || typeof item.url !== 'string' || !item.url)) {
              throw new Error('Generation returned no audio');
            }
            const finalCover = (coverPendingAtStart ? (latestCoverUrlRef.current || coverUrl) : resolvedTrackCover) || '';
            const finalizedSongs: Song[] = [];
            for (let index = 0; index < returnedSongs.length; index++) {
              const item = returnedSongs[index];
              if (coverPendingAtStart && !finalCover) {
                pendingCoverSongIdsRef.current.add(item.id);
              }
              const targetPlaceholder = placeholders[index];
              const song: Song = {
                ...(targetPlaceholder?.song ?? placeholders[0].song),
                id: item.id,
                url: item.url,
                duration: item.duration ?? result.durations?.[index],
                title: item.title || `${baseTitle} (#${index + 1})`,
                image: finalCover,
                album_ids: genAlbumId ? [genAlbumId] : [],
              };
              store.addSong(song);
              finalizedSongs.push(song);
              if (targetPlaceholder) {
                store.updateTrack(targetPlaceholder.id, { status: 'ready', progress: 100, song });
              } else {
                store.addTracks([{
                  id: `${placeholders[0].id}-${index + 1}`,
                  batchId: taskId,
                  song,
                  variation: (index + 1) as 1 | 2,
                  status: 'ready',
                  progress: 100,
                }]);
              }
              if (coverPendingAtStart && finalCover) {
                void api.fetch(`/api/songs/${encodeURIComponent(item.id)}`, {
                  method: 'PATCH',
                  userAddress: activeAddr,
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ image: finalCover }),
                }).catch(() => { });
              }
            }
            const cached = readSongs(activeAddr) ?? [];
            const nextSongs = [...finalizedSongs, ...cached.filter(song => !finalizedSongs.some(done => done.id === song.id))];
            writeSongs(nextSongs, activeAddr);
            const canon = canonicalAddress(activeAddr);
            if (canon) {
              queryClient.setQueriesData<Song[]>({ queryKey: ['songs', 'creator', canon] }, () => nextSongs);
              void queryClient.invalidateQueries({ queryKey: ['songs', 'creator', canon] });
            }
            toast.success(`${baseTitle} ready`);
            return true;
          } else if (result.status === 'error') {
            settled = true;
            writePendingGenerations(activeAddr, readPendingGenerations(activeAddr).filter((item) => item.taskId !== taskId));
            throw new Error(result.error || 'Generation failed');
          } else {
            for (const p of placeholders) {
              store.updateTrack(p.id, { progress: result.progress ?? 0 });
            }
          }
          return false;
        });
      } catch (error) {
        if (scope !== scopeRef.current || controller.signal.aborted) return;
        settled = true;
        writePendingGenerations(activeAddr, readPendingGenerations(activeAddr).filter((item) => item.taskId !== taskId));
        for (const p of placeholders) {
          store.updateTrack(p.id, { status: 'error', progress: 0 });
        }
        toast.error(error instanceof Error ? error.message : 'Could not follow generation');
      } finally {
        if (generationStreamsRef.current.get(taskId) === controller) {
          generationStreamsRef.current.delete(taskId);
        }
        if (settled) {
          void refreshSession().catch(() => { });
          void refreshCredits().catch(() => { });
        }
      }

    } catch (err: any) {
      if (scope !== scopeRef.current) return;
      toast.error(err.message || 'Generation error');
    } finally {
      releaseSubmit();
      finishGeneration();
    }
  };

  const handleSaveVoice = async (track: Track, retry = false) => {
    const wasLoggedIn = Boolean(addressRef.current);
    if (!await openGate({ steps: wasLoggedIn ? ['terms', 'funding'] : ['login', 'terms', 'funding'] })) return;
    const activeAddr = addressRef.current;
    if (!activeAddr) return;
    const scope = scopeRef.current;
    try {
      toast.info('Saving voice...');
      const res = await api.fetch('/api/voices', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        userAddress: activeAddr,
        body: JSON.stringify({
          songId: track.song.id,
          creator: activeAddr,
          name: `${track.song.title.slice(0, 20)} Voice`,
        }),
      });
      if (res.status === 402) {
        if (!retry && await openGate({ steps: ['terms', 'funding'], reason: 'Session budget exhausted' })) return handleSaveVoice(track, true);
        return;
      }
      const result = await res.json();
      if (!res.ok) throw new Error(result.error || 'Failed to save voice');
      if (scope !== scopeRef.current) return;
      const savedVoice = rememberVoice(result.voice);
      toast.info(`${savedVoice.name}: ${voiceStatus(savedVoice).toLowerCase()}`);
      void refreshVoices();
      if (savedVoice.status !== 'extracting') {
        void refreshSession().catch(() => { });
        void refreshCredits().catch(() => { });
      }
    } catch (err: any) {
      if (scope !== scopeRef.current) return;
      toast.error(err.message || 'Error saving voice');
    }
  };

  const activeModeObj = (generation?.modes ?? []).find((m) => m.id === model);
  const generateCostLabel =
    typeof activeModeObj?.credits === 'number'
      ? `${activeModeObj.credits} CR`
      : activeModeObj?.label ?? null;

  const renderLyricsTagTray = (
    trayTitle: string,
    onSelectTag: (token: string) => void,
    onCloseTray: () => void,
    guideAnchor?: string,
  ) => (
    <div data-guide={guideAnchor} className="studio-lyrics-tray">
      <div className="studio-lyrics-tray-head">
        <span className="studio-lyrics-tray-title">{trayTitle}</span>
        <button
          type="button"
          className="studio-lang-search-clear"
          aria-label="Close tag tray"
          onClick={onCloseTray}
        >
          ✕
        </button>
      </div>
      <div className="studio-lyrics-palette-tabs" role="tablist" aria-label="Lyric tag categories">
        {(['structure', 'intensity', 'solo', 'vocal'] as const).map((cat) => {
          const isActive = lyricsTrayTab === cat;
          return (
            <button
              key={cat}
              type="button"
              role="tab"
              aria-selected={isActive}
              className={`studio-lyrics-cat-tab ${cat} ${isActive ? 'active' : ''}`}
              onClick={() => setLyricsTrayTab(cat)}
            >
              <span>{CATEGORY_METADATA[cat].label}</span>
            </button>
          );
        })}
      </div>
      <div className="studio-lyrics-tray-grid">
        {STRUCTURED_TAGS.filter((t) => t.category === lyricsTrayTab).map((tag) => (
          <button
            key={tag.token}
            type="button"
            className={`studio-lyrics-tray-card ${tag.category}`}
            data-guide-draft-action
            onClick={() => onSelectTag(tag.token)}
          >
            <span className="studio-lyrics-tray-token">{tag.token}</span>
            <span className="studio-lyrics-tray-desc">{tag.description}</span>
          </button>
        ))}
      </div>
    </div>
  );

  return (
    <div
      className={`studio-container ${className}`}
      data-pocket={mobilePocket}
    >
      {/* Mobile Full-Width Workspace Switcher (CREATE | TAKES) */}
      <nav className="studio-mobile-switcher" aria-label="Studio workspace view">
        <button
          type="button"
          className={`studio-mobile-switch-btn ${mobilePocket === 'create' ? 'active' : ''}`}
          aria-pressed={mobilePocket === 'create'}
          onClick={() => setMobilePocket('create')}
        >
          CREATE
        </button>
        <button
          type="button"
          className={`studio-mobile-switch-btn ${mobilePocket === 'feed' ? 'active' : ''}`}
          aria-pressed={mobilePocket === 'feed'}
          onClick={() => setMobilePocket('feed')}
        >
          TAKES ({state.tracks.length})
        </button>
      </nav>

      {/* Control Configuration Panel */}
      <div className="studio-panel-config panel">
        <div className="studio-panel-header">
          <div className="studio-mode-badge-switch" role="group" aria-label="Studio Flow" data-guide="studio.workflow">
            <button
              type="button"
              className={`studio-mode-badge-btn mode-vibe ${studioFlow === 'vibe' ? 'active' : ''}`}
              onClick={() => setStudioFlow('vibe')}
            >
              VIBE
            </button>
            <button
              type="button"
              className={`studio-mode-badge-btn mode-control ${studioFlow === 'control' ? 'active' : ''}`}
              onClick={() => setStudioFlow('control')}
            >
              CONTROL
            </button>
          </div>

          <div className="studio-panel-header-right">
            {(() => {
              const availableModes = (generation?.modes ?? [])
                .slice()
                .sort((a, b) => Number(b.id === 'turbo') - Number(a.id === 'turbo'));
              const activeModeObj = availableModes.find((m) => m.id === model);
              if (!activeModeObj) return null;
              return (
                <div className="studio-model-dropdown" data-guide="studio-modes">
                  <button
                    ref={modelTriggerRef}
                    type="button"
                    className={`studio-model-trigger ${model === 'turbo' ? 'mode-fast' : 'mode-master'}`}
                    aria-haspopup="listbox"
                    aria-expanded={modelMenuOpen}
                    onClick={() => setModelMenuOpen((v) => !v)}
                  >
                    <span className="studio-model-trigger-name">{activeModeObj.label}</span>
                    {typeof activeModeObj.credits === 'number' && (
                      <span className="studio-model-trigger-meta">· {activeModeObj.credits} CR</span>
                    )}
                    <span className="studio-model-trigger-caret">▾</span>
                  </button>
                  <Popover
                    open={modelMenuOpen}
                    onClose={() => setModelMenuOpen(false)}
                    anchorRef={modelTriggerRef}
                    placement="bottom"
                    align="end"
                    mobileSheet
                    sheetTitle="GENERATION MODE"
                    guideAnchor="studio.model-menu"
                    className="studio-dropdown-popover studio-model-popover"
                    role="listbox"
                    ariaLabel="Generation model"
                    ignoreSelectors={['.guide-card', '.guide-portal-root']}
                  >
                    {availableModes.map((mode) => {
                      const isFast = mode.id === 'turbo';
                      const isActive = model === mode.id;
                      const detailParts = [
                        mode.eta,
                        typeof mode.credits === 'number' ? `${mode.credits} credits` : null,
                      ].filter(Boolean);
                      const detailLine = mode.description || (detailParts.length > 0 ? detailParts.join(' · ') : '');
                      return (
                        <button
                          key={mode.id}
                          type="button"
                          role="option"
                          aria-selected={isActive}
                          className={`studio-model-option ${isFast ? 'mode-fast' : 'mode-master'} ${isActive ? 'selected' : ''}`}
                          onClick={() => {
                            setModel(mode.id);
                            setModelMenuOpen(false);
                          }}
                        >
                          <div className="studio-model-option-head">
                            <span className="studio-model-option-title">{mode.label}</span>
                            {isActive && <span className="studio-model-option-check">✓</span>}
                          </div>
                          {detailLine && <span className="studio-model-option-sub">{detailLine}</span>}
                        </button>
                      );
                    })}
                  </Popover>
                </div>
              );
            })()}
          </div>
        </div>
        {options.error && <span role="alert">{options.error.message}</span>}
        {isVibing && vibeStep && (
          <div data-guide="studio.songwriter-progress" className="studio-vibe-live-banner" role="status" aria-live="polite">
            <span className="studio-vibe-live-dot" />
            <span className="studio-vibe-live-text">{vibeStep}</span>
          </div>
        )}

        {/* Self-Contained Unified Form (VIBE or CONTROL) */}
        <div className="studio-accordion">
          {studioFlow === 'vibe' ? (
            <div className="studio-card-section details active">
              <div className="studio-card-body">
                <div className="studio-field-group studio-field-group-vibe-prompt">
                  <label className="studio-field-label">
                    <span>PROMPT</span>
                    <span className="studio-field-optional">
                    </span>
                  </label>
                  <textarea
                    data-guide="studio.vibe-prompt" aria-label="Song idea" className="cyber-input-field studio-vibe-textarea"
                    placeholder="Describe your song idea/vibe/story — or attach an image or record a hum/voice below..."
                    value={prompt}
                    onChange={(e) => setPrompt(e.target.value)}
                  />
                </div>

                <div className="studio-vibe-media-grid">
                  <div className="studio-field-group studio-vibe-image-group">
                    <label className="studio-field-label">
                      <span>IMAGE PROMPT</span>
                    </label>
                    <input
                      type="file"
                      ref={vibeFileInputRef}
                      accept="image/*"
                      className="hidden-file-input"
                      onChange={handleVibeImageChange}
                    />
                    {vibeImage ? (
                      <div data-guide="studio.vibe-image" className="studio-vibe-image-card">
                        <div
                          className="studio-vibe-image-info"
                          onClick={() => vibeFileInputRef.current?.click()}
                        >
                          <img
                            src={vibeImage}
                            alt="Visual vibe prompt"
                            className="studio-vibe-image-thumb"
                          />
                          <div className="studio-vibe-image-meta">
                            <span className="studio-vibe-image-name">
                              {vibeImageName || 'IMAGE'}
                            </span>
                          </div>
                        </div>
                        <div className="studio-vibe-image-actions">
                          <Tooltip title="Remove image prompt">
                            <button
                              type="button"
                              className="daw-ui-btn studio-vibe-image-clear"
                              onClick={() => {
                                setVibeImage(null);
                                setVibeImageName(null);
                              }}
                              aria-label="Remove image prompt"
                            >
                              ✕
                            </button>
                          </Tooltip>
                        </div>
                      </div>
                    ) : (
                      <div
                        data-guide="studio.vibe-image" role="button" tabIndex={0} aria-label="Upload image" onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); vibeFileInputRef.current?.click(); } }} className={`studio-vibe-dropzone ${isDraggingVibeImage ? 'drag-over' : ''}`}
                        onClick={() => vibeFileInputRef.current?.click()}
                        onDragOver={(e) => {
                          e.preventDefault();
                          setIsDraggingVibeImage(true);
                        }}
                        onDragLeave={() => setIsDraggingVibeImage(false)}
                        onDrop={(e) => {
                          e.preventDefault();
                          setIsDraggingVibeImage(false);
                          const file = e.dataTransfer.files?.[0];
                          if (file) void attachVibeImageFile(file);
                        }}
                      >
                        <svg
                          width="15"
                          height="15"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="2"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          className="studio-vibe-dropzone-icon"
                        >
                          <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
                          <circle cx="8.5" cy="8.5" r="1.5" />
                          <polyline points="21 15 16 10 5 21" />
                        </svg>
                        <span className="studio-vibe-dropzone-text">
                          UPLOAD IMAGE
                        </span>
                      </div>
                    )}
                  </div>

                  <div className="studio-field-group studio-vibe-image-group">
                    <label className="studio-field-label">
                      <span>HUM / VOICE</span>
                    </label>
                    {isRecordingVibeAudio ? (
                      <button
                        type="button"
                        data-guide="studio.vibe-audio" className="studio-vibe-dropzone studio-vibe-audio-recording"
                        onClick={() => stopVibeAudioRecording()}
                      >
                        <span className="studio-vibe-rec-dot" />
                        <span className="studio-vibe-dropzone-text">
                          STOP · {formatShortSec(vibeRecordingSeconds)}
                        </span>
                      </button>
                    ) : vibeAudio ? (
                      <div data-guide="studio.vibe-audio" className="studio-vibe-image-card studio-vibe-audio-card">
                        <Tooltip
                          title={isPlayingVibeAudio ? 'Pause preview' : 'Play preview'}
                          className="studio-vibe-info-wrap"
                        >
                          <div
                            className="studio-vibe-image-info" role="button" tabIndex={0} aria-label={isPlayingVibeAudio ? 'Pause hum preview' : 'Play hum preview'} onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); togglePlayVibeAudio(); } }}
                            onClick={togglePlayVibeAudio}
                          >
                            <span className="studio-vibe-audio-play-badge">
                              {isPlayingVibeAudio ? '❚❚' : '▶'}
                            </span>
                            <div className="studio-vibe-image-meta">
                              <span className="studio-vibe-image-name">
                                HUM · {formatShortSec(vibeAudioDuration)}
                              </span>
                            </div>
                          </div>
                        </Tooltip>
                        <div className="studio-vibe-image-actions">
                          <Tooltip title="Re-record hum or voice">
                            <button
                              type="button"
                              className="daw-ui-btn"
                              onClick={() => void startVibeAudioRecording()}
                            >
                              MIC
                            </button>
                          </Tooltip>
                          <Tooltip title="Remove voice/hum prompt">
                            <button
                              type="button"
                              className="daw-ui-btn studio-vibe-image-clear"
                              onClick={clearVibeAudio}
                              aria-label="Remove voice/hum prompt"
                            >
                              ✕
                            </button>
                          </Tooltip>
                        </div>
                      </div>
                    ) : (
                      <button
                        type="button"
                        data-guide="studio.vibe-audio" className="studio-vibe-dropzone studio-vibe-audio-trigger"
                        onClick={() => void startVibeAudioRecording()}
                      >
                        <svg
                          width="15"
                          height="15"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="2"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          className="studio-vibe-dropzone-icon"
                        >
                          <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
                          <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
                          <line x1="12" y1="19" x2="12" y2="22" />
                        </svg>
                        <span className="studio-vibe-dropzone-text">
                          HUM / SPEAK
                        </span>
                      </button>
                    )}
                  </div>
                </div>
              </div>
            </div>
          ) : (
            <>
              {/* 1. DETAILS Section */}
              <div className={`studio-card-section details ${activeSection === 'details' ? 'active' : ''}`}>
                <button
                  type="button"
                  className="studio-card-header"
                  aria-expanded={activeSection === 'details'}
                  onClick={() => setActiveSection('details')}
                >
                  <div className="studio-card-header-left">
                    <span className="studio-card-icon">
                      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#00ccff" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <rect x="4" y="4" width="16" height="16" rx="2" />
                        <rect x="9" y="9" width="6" height="6" />
                        <line x1="9" y1="1" x2="9" y2="4" />
                        <line x1="15" y1="1" x2="15" y2="4" />
                        <line x1="9" y1="20" x2="9" y2="23" />
                        <line x1="15" y1="20" x2="15" y2="23" />
                        <line x1="20" y1="9" x2="23" y2="9" />
                        <line x1="20" y1="14" x2="23" y2="14" />
                        <line x1="1" y1="9" x2="4" y2="9" />
                        <line x1="1" y1="14" x2="4" y2="14" />
                      </svg>
                    </span>
                    <span className="studio-card-title">DETAILS</span>
                    <span className="studio-card-badge">CORE</span>
                  </div>
                  <span className="studio-card-chevron">▲</span>
                </button>

                {activeSection === 'details' && (
                  <div className="studio-card-body">
                    {/* Aligned Identity Inputs & Avatar Upload Frame */}
                    <div className="studio-identity-grid">
                      <div data-guide="studio.artwork-actions" className={`studio-avatar-box ${coverUrl ? 'has-image' : ''} ${isGeneratingCover ? 'is-generating' : ''}`}>
                        <input
                          type="file"
                          ref={coverFileInputRef}
                          accept="image/*"
                          className="hidden-file-input"
                          onChange={handleCoverFileUpload}
                        />
                        {coverUrl ? (
                          <>
                            <Tooltip title="Expand cover" className="studio-avatar-preview-wrap">
                              <img
                                src={coverUrl}
                                alt="Cover preview"
                                className="studio-avatar-preview"
                                onClick={() => setActiveModal('cover')}
                              />
                            </Tooltip>
                            <Tooltip title="Remove cover" className="studio-avatar-remove-wrap">
                              <button
                                type="button"
                                className="studio-avatar-remove"
                                aria-label="Remove cover"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  applyResolvedCover(null);
                                  if (coverFileInputRef.current) {
                                    coverFileInputRef.current.value = '';
                                  }
                                }}
                              >
                                ✕
                              </button>
                            </Tooltip>
                            <Tooltip title="Regenerate Cover with AI" className="studio-avatar-sparkle-wrap">
                              <button
                                type="button"
                                className="studio-avatar-sparkle-btn"
                                aria-label="Regenerate cover with AI"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleGenerateCover();
                                }}
                                disabled={isGeneratingCover || (!prompt.trim() && !lyrics.trim() && !title.trim())}
                              >
                                {isGeneratingCover ? '...' : (
                                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#ffffff" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
                                    <path d="m12 3-1.912 5.813a2 2 0 0 1-1.275 1.275L3 12l5.813 1.912a2 2 0 0 1 1.275 1.275L12 21l1.912-5.813a2 2 0 0 1 1.275-1.275L21 12l-5.813-1.912a2 2 0 0 1-1.275-1.275L12 3Z" />
                                  </svg>
                                )}
                              </button>
                            </Tooltip>
                          </>
                        ) : (
                          <>
                            <div
                              className="studio-avatar-upload-trigger"
                              onClick={() => coverFileInputRef.current?.click()}
                            >
                              {isGeneratingCover ? (
                                <>
                                  <span className="studio-avatar-spinner" aria-hidden="true" />
                                  <span className="studio-avatar-label">ART...</span>
                                </>
                              ) : (
                                <>
                                  <span className="studio-avatar-upload-icon">
                                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#00ccff" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                                      <polyline points="17 8 12 3 7 8" />
                                      <line x1="12" y1="3" x2="12" y2="15" />
                                    </svg>
                                  </span>
                                  <span className="studio-avatar-label">COVER</span>
                                </>
                              )}
                            </div>
                            <Tooltip title="Generate Cover with AI" className="studio-avatar-sparkle-wrap">
                              <button
                                type="button"
                                className="studio-avatar-sparkle-btn"
                                aria-label="Generate cover with AI"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleGenerateCover();
                                }}
                                disabled={isGeneratingCover || (!prompt.trim() && !lyrics.trim() && !title.trim())}
                              >
                                {isGeneratingCover ? '...' : (
                                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#ffffff" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
                                    <path d="m12 3-1.912 5.813a2 2 0 0 1-1.275 1.275L3 12l5.813 1.912a2 2 0 0 1 1.275 1.275L12 21l1.912-5.813a2 2 0 0 0 1.275-1.275L21 12l-5.813-1.912a2 2 0 0 1-1.275-1.275L12 3Z" />
                                  </svg>
                                )}
                              </button>
                            </Tooltip>
                          </>
                        )}
                      </div>

                      <div className="studio-identity-inputs">
                        <div className="studio-field-group">
                          <label className="studio-field-label">
                            <span>TITLE</span>
                            <span className="studio-field-optional">OPTIONAL</span>
                          </label>
                          <input
                            type="text"
                            className="cyber-input-field"
                            placeholder="Untitled"
                            value={title}
                            onChange={(e) => setTitle(e.target.value)}
                          />
                        </div>
                      </div>
                    </div>

                    {/* Prompt Input */}
                    <div data-guide="studio.details" className="studio-field-group studio-field-group-prompt">
                      <label className="studio-field-label">
                        <span>PROMPT</span>
                        <span className="studio-field-optional">
                          {instrumental ? 'REQUIRED' : lyrics.trim().length >= 3 ? 'OPTIONAL' : 'OR LYRICS'}
                        </span>
                      </label>
                      <textarea
                        className="cyber-input-field"
                        placeholder="Describe style, rhythm, soundscapes, instruments..."
                        value={prompt}
                        onChange={(e) => setPrompt(e.target.value)}
                      />
                    </div>

                    {/* Lyrics Input */}
                    <div className="studio-field-group studio-field-group-lyrics">
                      <div className="studio-lyrics-row">
                        <label className="studio-field-label studio-field-label-flush">
                          <span>LYRICS</span>
                          <span className="studio-field-optional">
                            {instrumental ? '(MUTED)' : prompt.trim().length >= 3 ? '(OPTIONAL)' : '(OR PROMPT)'}
                          </span>
                        </label>
                        <div className="studio-lyrics-toggles">
                          <label className={`studio-checkbox-label ${instrumental ? 'active' : ''}`}>
                            <input
                              type="checkbox"
                              data-guide="studio.instrumental" aria-label="Instrumental" checked={instrumental}
                              onChange={(e) => {
                                const checked = e.target.checked;
                                setInstrumental(checked);
                              }}
                              className="cyber-checkbox"
                            />
                            <span>INSTRUMENTAL</span>
                          </label>

                          <Tooltip title="Vocal Language" description={instrumental ? 'Muted in instrumental mode' : selectedLanguage ? `Language: ${selectedLanguage.toUpperCase()}` : 'Auto-detect language'}>
                            <button
                              type="button"
                              disabled={instrumental}
                              className={`studio-param-pill-mini ${selectedLanguage ? 'configured' : ''}`}
                              onClick={() => setActiveModal('language')}
                              aria-label="Configure vocal language"
                            >
                              <Globe size={11} className="studio-param-pill-icon" aria-hidden="true" />
                              <span className="studio-param-pill-val">
                                {instrumental ? 'OFF' : selectedLanguage ? selectedLanguage.toUpperCase() : 'AUTO'}
                              </span>
                            </button>
                          </Tooltip>

                          <Tooltip title="Voice Profile" description={instrumental ? 'Muted in instrumental mode' : useVoice && voiceName ? `Voice: ${voiceName}` : 'Default vocal synthesis'}>
                            <button
                              type="button"
                              disabled={instrumental}
                              className={`studio-param-pill-mini ${useVoice && voiceName ? 'configured' : ''}`}
                              onClick={() => setActiveModal('voice')}
                              aria-label="Configure voice profile"
                            >
                              <Mic2 size={11} className="studio-param-pill-icon" aria-hidden="true" />
                              <span className="studio-param-pill-val">
                                {instrumental ? 'OFF' : useVoice && voiceName ? voiceName.toUpperCase() : 'DEFAULT'}
                              </span>
                            </button>
                          </Tooltip>
                        </div>
                      </div>
                      {instrumental ? (
                        <div className="studio-instrumental-strip">
                          INSTRUMENTAL ONLY — VOCAL SYNTHESIS MUTED
                        </div>
                      ) : (
                        <div className="studio-lyrics-box-wrap">
                          <textarea
                            className="cyber-input-field studio-lyrics-box-textarea"
                            placeholder="Enter custom lyrics or leave empty for auto-generated lyrics..."
                            value={lyrics}
                            onChange={(e) => setLyrics(e.target.value)}
                          />
                          <Tooltip title="Expand Structured Lyrics Canvas" className="studio-lyrics-expand-wrap">
                            <button
                              type="button"
                              className={`studio-lyrics-box-expand-btn ${lyrics.trim() ? 'configured' : ''}`}
                              onClick={handleOpenLyricsModal}
                              aria-label="Expand Structured Lyrics Canvas"
                            >
                              <svg
                                width="12"
                                height="12"
                                viewBox="0 0 24 24"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="2.2"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                              >
                                <polyline points="15 3 21 3 21 9" />
                                <polyline points="9 21 3 21 3 15" />
                                <line x1="21" y1="3" x2="14" y2="10" />
                                <line x1="3" y1="21" x2="10" y2="14" />
                              </svg>
                            </button>
                          </Tooltip>
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>

              {/* 2. PARAMETERS Section */}
              <div className={`studio-card-section params ${activeSection === 'params' ? 'active' : ''}`}>
                <button
                  type="button"
                  className="studio-card-header"
                  aria-expanded={activeSection === 'params'}
                  onClick={() => setActiveSection('params')}
                >
                  <div className="studio-card-header-left">
                    <span className="studio-card-icon">
                      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#00ff41" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <line x1="4" y1="21" x2="4" y2="14" />
                        <line x1="4" y1="10" x2="4" y2="3" />
                        <line x1="12" y1="21" x2="12" y2="12" />
                        <line x1="12" y1="8" x2="12" y2="3" />
                        <line x1="20" y1="21" x2="20" y2="16" />
                        <line x1="20" y1="12" x2="20" y2="3" />
                        <line x1="1" y1="14" x2="7" y2="14" />
                        <line x1="9" y1="8" x2="15" y2="8" />
                        <line x1="17" y1="16" x2="23" y2="16" />
                      </svg>
                    </span>
                    <span className="studio-card-title">MORE OPTIONS</span>
                    <span className="studio-card-badge">{allSelectedTags.length} TAGS</span>
                  </div>
                  <span className="studio-card-chevron">▲</span>
                </button>

                {activeSection === 'params' && (
                  <div className="studio-card-body">
                    {/* 2x4 Parameter Trigger Cards (Genres + Production + Mood + Vocal + Duration + Tempo + Key + Collection) */}
                    <div className="studio-params-pills-grid">
                      <Tooltip title="Select up to 3 genres and sub-genres">
                        <button
                          type="button"
                          className={`studio-param-pill ${activeGenres.length > 0 ? 'configured' : ''}`}
                          onClick={() => openTagModal('genres')}
                        >
                          <div className="studio-param-pill-header">
                            <span className="studio-param-pill-label">GENRES ({activeGenres.length}/3)</span>
                            <span className="studio-param-pill-icon">⚙</span>
                          </div>
                          <div className="studio-param-pill-val">
                            {formatTagSummary(activeGenres)}
                          </div>
                        </button>
                      </Tooltip>

                      <Tooltip title="Select up to 1 tag per section: Timbre, Production, Mix, and Era">
                        <button
                          type="button"
                          className={`studio-param-pill ${activeProduction.length > 0 ? 'configured' : ''}`}
                          onClick={() => openTagModal('production')}
                        >
                          <div className="studio-param-pill-header">
                            <span className="studio-param-pill-label">PRODUCTION ({activeProduction.length}/4)</span>
                            <span className="studio-param-pill-icon">⚙</span>
                          </div>
                          <div className="studio-param-pill-val">
                            {formatTagSummary(activeProduction)}
                          </div>
                        </button>
                      </Tooltip>

                      <Tooltip title="Select up to 3 emotional tones and sonic atmospheres">
                        <button
                          type="button"
                          className={`studio-param-pill ${activeMoods.length > 0 ? 'configured' : ''}`}
                          onClick={() => openTagModal('mood')}
                        >
                          <div className="studio-param-pill-header">
                            <span className="studio-param-pill-label">MOOD ({activeMoods.length}/3)</span>
                            <span className="studio-param-pill-icon">⚙</span>
                          </div>
                          <div className="studio-param-pill-val">
                            {formatTagSummary(activeMoods)}
                          </div>
                        </button>
                      </Tooltip>

                      <Tooltip title="Select up to 1 tag per section: Type, Register, Timbre, and Delivery">
                        <button
                          type="button"
                          disabled={instrumental}
                          className={`studio-param-pill ${!instrumental && activeVocals.length > 0 ? 'configured' : ''}`}
                          onClick={() => openTagModal('vocal')}
                        >
                          <div className="studio-param-pill-header">
                            <span className="studio-param-pill-label">VOCAL ({instrumental ? 0 : activeVocals.length}/4)</span>
                            <span className="studio-param-pill-icon">⚙</span>
                          </div>
                          <div className="studio-param-pill-val">
                            {instrumental ? 'MUTED' : formatTagSummary(activeVocals)}
                          </div>
                        </button>
                      </Tooltip>

                      <Tooltip title={`Configure target track length from ${durationMin}s to ${durationMax}s`}>
                        <button
                          type="button"
                          className={`studio-param-pill ${audioDurationSeconds ? 'configured' : ''}`}
                          data-guide="studio.options" onClick={() => setActiveModal('duration')}
                        >
                          <div className="studio-param-pill-header">
                            <span className="studio-param-pill-label">DURATION</span>
                            <span className="studio-param-pill-icon">⚙</span>
                          </div>
                          <div className="studio-param-pill-val">
                            {audioDurationSeconds ? `${audioDurationSeconds}s` : '120s (DEFAULT)'}
                          </div>
                        </button>
                      </Tooltip>

                      <Tooltip title={`Configure beats per minute (${bpmMin}–${bpmMax} BPM) and time signature`}>
                        <button
                          type="button"
                          className={`studio-param-pill ${bpm || timeSignature ? 'configured' : ''}`}
                          onClick={() => setActiveModal('bpm')}
                        >
                          <div className="studio-param-pill-header">
                            <span className="studio-param-pill-label">TEMPO & METER</span>
                            <span className="studio-param-pill-icon">⚙</span>
                          </div>
                          <div className="studio-param-pill-val">
                            {(() => {
                              const tsLabel = timeSignature
                                ? (generation?.timeSignatures ?? []).find((ts) => ts.id === timeSignature)?.label ?? timeSignature
                                : null;
                              if (bpm && tsLabel) return `${bpm} BPM · ${tsLabel}`;
                              if (bpm) return `${bpm} BPM`;
                              if (tsLabel) return tsLabel;
                              return 'AUTO';
                            })()}
                          </div>
                        </button>
                      </Tooltip>

                      <Tooltip title="Configure musical root note and major/minor scale mode">
                        <button
                          type="button"
                          className={`studio-param-pill ${keyScale ? 'configured' : ''}`}
                          onClick={() => setActiveModal('key')}
                        >
                          <div className="studio-param-pill-header">
                            <span className="studio-param-pill-label">KEY & SCALE</span>
                            <span className="studio-param-pill-icon">⚙</span>
                          </div>
                          <div className="studio-param-pill-val">
                            {keyScale ? keyScale.toUpperCase() : 'AUTO'}
                          </div>
                        </button>
                      </Tooltip>

                      <Tooltip title="Assign generated tracks to Workspace or a custom Album">
                        <button
                          type="button"
                          className={`studio-param-pill ${selectedAlbumId ? 'configured' : ''}`}
                          onClick={() => setActiveModal('collection')}
                        >
                          <div className="studio-param-pill-header">
                            <span className="studio-param-pill-label">COLLECTION</span>
                            <span className="studio-param-pill-icon">⚙</span>
                          </div>
                          <div className="studio-param-pill-val">
                            {albums.find((a) => a.id === selectedAlbumId)?.title.toUpperCase() ||
                              'WORKSPACE'}
                          </div>
                        </button>
                      </Tooltip>
                    </div>
                  </div>
                )}
              </div>

              {/* 3. FINANCIALS Section */}
              <div className={`studio-card-section financials ${financialsOpen ? 'active' : ''}`}>
                <button
                  type="button"
                  className="studio-card-header"
                  aria-expanded={financialsOpen}
                  onClick={() => setFinancialsOpen((v) => !v)}
                >
                  <div className="studio-card-header-left">
                    <span className="studio-card-icon">
                      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#ff00a0" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <circle cx="12" cy="12" r="10" />
                        <line x1="12" y1="8" x2="12" y2="12" />
                        <line x1="12" y1="16" x2="12.01" y2="16" />
                      </svg>
                    </span>
                    <span className="studio-card-title">FINANCIALS</span>
                    <span className="studio-card-badge">RATES</span>
                  </div>
                  <span className="studio-card-chevron">▲</span>
                </button>

                {financialsOpen && (
                  <div className="studio-card-body">
                    <div data-guide="studio.financials" className="studio-pricing-grid">
                      <div className="studio-pricing-input-wrap">
                        <label className="studio-field-label">
                          STREAM ($/M)
                        </label>
                        <input
                          type="number"
                          step="0.01"
                          min="0.01"
                          value={streamPriceInput}
                          onChange={(e) => {
                            const raw = e.target.value;
                            setStreamPriceInput(raw);
                            const parsed = parseFloat(raw);
                            if (Number.isFinite(parsed) && parsed > 0) setStreamPrice(parsed);
                          }}
                          onBlur={() => {
                            const parsed = parseFloat(streamPriceInput);
                            const next = Number.isFinite(parsed) && parsed > 0 ? parsed : 0.01;
                            setStreamPrice(next);
                            setStreamPriceInput(String(next));
                          }}
                          className="cyber-input-field"
                        />
                      </div>
                      <div className="studio-pricing-input-wrap">
                        <label className="studio-field-label">
                          LICENSE ($)
                        </label>
                        <input
                          type="number"
                          step="1"
                          min="1"
                          value={licensePriceInput}
                          onChange={(e) => {
                            const raw = e.target.value;
                            setLicensePriceInput(raw);
                            const parsed = parseFloat(raw);
                            if (Number.isFinite(parsed) && parsed > 0) setLicensePrice(parsed);
                          }}
                          onBlur={() => {
                            const parsed = parseFloat(licensePriceInput);
                            const next = Number.isFinite(parsed) && parsed > 0 ? parsed : 5;
                            setLicensePrice(next);
                            setLicensePriceInput(String(next));
                          }}
                          className="cyber-input-field"
                        />
                      </div>
                      <div className="studio-pricing-input-wrap">
                        <label className="studio-field-label">
                          LICENSES
                        </label>
                        <input
                          type="number"
                          step="1"
                          min="0"
                          value={licensesInput}
                          onChange={(e) => {
                            const raw = e.target.value;
                            setLicensesInput(raw);
                            const parsed = parseInt(raw, 10);
                            if (Number.isFinite(parsed) && parsed >= 0) setLicenses(parsed);
                          }}
                          onBlur={() => {
                            const parsed = parseInt(licensesInput, 10);
                            const next = Number.isFinite(parsed) && parsed >= 0 ? parsed : 20;
                            setLicenses(next);
                            setLicensesInput(String(next));
                          }}
                          className="cyber-input-field"
                        />
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </>
          )}
        </div>

        {/* Main Action Button */}
        <div className="studio-main-action-wrap" role="group" aria-label={studioFlow === 'vibe' ? 'VIBE' : 'GENERATE'} tabIndex={-1}>
          {studioFlow === 'vibe' ? (
            <Button
              variant="primary"
              size="lg"
              disabled={isVibing || !canSubmitVibe}
              onClick={() => handleVibe()}
              data-guide="studio.vibe-submit" className="studio-generate-btn studio-vibe-btn"
            >
              {isVibing ? 'VIBING...' : 'VIBE'}
            </Button>
          ) : (
            <Button
              variant="primary"
              size="lg"
              disabled={isSubmitting || isVibing || !canSubmitGeneration || !generation || !model}
              onClick={() => handleGenerate()}
              data-guide="studio.generate" className="studio-generate-btn"
            >
              <span>{isVibing ? 'VIBING...' : 'GENERATE'}</span>
              {!isVibing && generateCostLabel && (
                <span className="studio-generate-cost">· {generateCostLabel}</span>
              )}
            </Button>
          )}
        </div>
      </div>

      {/* Generated Variations List (Zero-Scroll Paginated) */}
      {(() => {
        const feedTotalPages = Math.max(1, Math.ceil(state.tracks.length / feedPageSize));
        const clampedFeedPage = Math.min(feedPage, feedTotalPages - 1);
        const visibleFeedTracks = state.tracks.slice(
          clampedFeedPage * feedPageSize,
          (clampedFeedPage + 1) * feedPageSize,
        );
        return (
          <div ref={feedPanelRef} className="studio-panel-feed panel">
            <div className="studio-feed-header">
              <Glitch text="VARIATIONS_FEED" />
              <div className="studio-feed-header-right">
                {feedTotalPages > 1 && (
                  <div className="studio-feed-pager">
                    <button
                      type="button"
                      className="queue-icon-btn"
                      disabled={clampedFeedPage <= 0}
                      onClick={() => setFeedPage((p) => Math.max(0, p - 1))}
                      aria-label="Previous variations page"
                    >
                      <ChevronLeft size={13} />
                    </button>
                    <span className="queue-pager-info">
                      {clampedFeedPage + 1}/{feedTotalPages}
                    </span>
                    <button
                      type="button"
                      className="queue-icon-btn"
                      disabled={clampedFeedPage >= feedTotalPages - 1}
                      onClick={() => setFeedPage((p) => Math.min(feedTotalPages - 1, p + 1))}
                      aria-label="Next variations page"
                    >
                      <ChevronRight size={13} />
                    </button>
                  </div>
                )}
                <span className="studio-feed-count">{state.tracks.length}</span>
              </div>
            </div>

            {state.tracks.length === 0 ? (
              <div data-guide="studio.feed-empty" tabIndex={-1} aria-label="Variations feed" className="studio-empty-state">
                <span className="studio-empty-title">NO VARIATIONS YET</span>
                <span className="studio-empty-desc">
                  Configure instructions and synthesize your first track.
                </span>
              </div>
            ) : (
              <div className="studio-variations-list">
                {visibleFeedTracks.map((t) => {
                  const isPlayingThis = state.activeSong?.id === t.song.id && state.isPlaying;
                  return (
                    <div
                      key={t.id}
                      data-guide-entity={t.id} data-guide="studio.feed-actions" className={`variation-card ${state.activeSong?.id === t.song.id ? 'active' : ''}`}
                    >
                      <div className="variation-card-row-top">
                        <div className="variation-card-track-info">
                          <Tooltip title={isPlayingThis ? 'Pause' : 'Play'} description="Preview generated track">
                            <button
                              type="button"
                              className={`variation-cover-play ${isPlayingThis ? 'active' : ''}`}
                              aria-label={isPlayingThis ? 'PAUSE' : 'PLAY'}
                              disabled={t.status !== 'ready' || !t.song.url}
                              onClick={() => {
                                if (isPlayingThis) {
                                  void store.setPlaying(false);
                                } else {
                                  const readySongs = state.tracks
                                    .filter((item) => item.status === 'ready' && item.song.url)
                                    .map((item) => item.song);
                                  void store.playSong(t.song, readySongs, null, 'studio:feed', false, {
                                    domain: 'studio',
                                    id: 'studio:feed',
                                    label: 'Studio · Variations',
                                    isPrivate: true,
                                  });
                                }
                              }}
                            >
                              <img
                                src={t.song.image || '/branding/mark.svg'}
                                alt={t.song.title}
                                className="variation-card-cover"
                                loading="lazy"
                                decoding="async"
                              />
                              <span className="variation-cover-overlay" aria-hidden="true">
                                {isPlayingThis ? <Pause size={13} /> : <Play size={13} />}
                              </span>
                            </button>
                          </Tooltip>
                          <div className="variation-card-text">
                            <Tooltip title={t.song.title}>
                              <div className="variation-card-title">{t.song.title}</div>
                            </Tooltip>
                            <Tooltip
                              title="Track Tags"
                              description={`${t.song.tags.join(' · ')}${t.song.duration ? ` • ${t.song.duration}s` : ''}`}
                            >
                              <div className="variation-card-meta">
                                {t.song.tags.slice(0, 2).join(' · ')}
                                {t.song.tags.length > 2 ? ` +${t.song.tags.length - 2}` : ''}
                                {t.song.duration ? ` • ${t.song.duration}s` : ''}
                              </div>
                            </Tooltip>
                          </div>
                        </div>

                        <Tooltip
                          title={
                            t.status === 'ready'
                              ? 'Ready'
                              : t.status === 'error'
                                ? 'Synthesis Error'
                                : `Synthesizing (${t.progress}%)`
                          }
                        >
                          <Badge variant={t.status === 'ready' ? 'primary' : t.status === 'error' ? 'muted' : 'warning'}>
                            {t.status === 'ready' ? (
                              <Check size={11} />
                            ) : t.status === 'error' ? (
                              <X size={11} />
                            ) : (
                              <>
                                <Loader2 size={11} className="song-spin" />
                                <span>{t.progress}%</span>
                              </>
                            )}
                          </Badge>
                        </Tooltip>
                      </div>

                      <div className="variation-card-row-bottom">
                        <div className="variation-card-pricing">
                          <Tooltip
                            title="Stream Rate"
                            description={`$${t.song.stream_price.toFixed(2)} per minute`}
                          >
                            <span className="variation-rate-pill">
                              <Play size={10} />
                              <span>${t.song.stream_price.toFixed(2)}/m</span>
                            </span>
                          </Tooltip>
                          <Tooltip
                            title="License Price"
                            description={`$${t.song.license_price.toFixed(2)} commercial license`}
                          >
                            <span className="variation-rate-pill">
                              <Sparkles size={10} />
                              <span>${t.song.license_price.toFixed(2)}</span>
                            </span>
                          </Tooltip>
                        </div>

                        <div className="variation-card-actions">
                          {t.status === 'ready' && (
                            <>
                              <Tooltip title="Play Next" description="Insert next in queue">
                                <Button
                                  variant="ghost"
                                  size="xs"
                                  aria-label="PLAY NEXT"
                                  onClick={() => store.playNext(t.song)}
                                >
                                  <ListStart size={12} />
                                </Button>
                              </Tooltip>
                              {onEditSong && (
                                <Tooltip title="Edit in DAW" description="Open multitrack workstation">
                                  <Button
                                    variant="ghost"
                                    size="xs"
                                    aria-label="EDIT"
                                    onClick={() => onEditSong(t.song)}
                                  >
                                    <Sliders size={12} />
                                  </Button>
                                </Tooltip>
                              )}
                              <Tooltip title="Save Voice" description="Extract vocal timbre profile from track">
                                <Button
                                  variant="ghost"
                                  size="xs"
                                  data-guide="studio.feed-save-voice" aria-label="SAVE VOICE"
                                  onClick={() => handleSaveVoice(t)}
                                >
                                  <Mic2 size={12} />
                                </Button>
                              </Tooltip>
                              <FeedCheckAction song={t.song} onOpen={setCheckReportSong} />
                              <Tooltip
                                title={t.song.public ? 'Make Private' : 'Make Public'}
                                description={t.song.public ? 'Hide from public Market' : 'Publish to public Market'}
                              >
                                <Button
                                  variant={t.song.public ? 'secondary' : 'ghost'}
                                  size="xs"
                                  data-guide="studio.feed-visibility" aria-label={t.song.public ? 'MAKE PRIVATE' : 'MAKE PUBLIC'}
                                  disabled={Boolean(publicPending)}
                                  onClick={() => (t.song.public ? togglePublic(t.song) : setPublishConfirmSong(t.song))}
                                >
                                  {t.song.public ? <Globe size={12} /> : <Lock size={12} />}
                                </Button>
                              </Tooltip>
                            </>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        );
      })()}



      {/* Collection Modal */}
      <Modal
        guideOwner="studio" guideAnchor="studio.collection-list"
        isOpen={activeModal === 'collection'}
        onClose={() => setActiveModal(null)}
        title="COLLECTION"
        size="sm"
      >
        <div className="studio-param-modal-content">
          <div data-guide="studio.collection-options" className="studio-voice-list">
            <button
              type="button"
              className={`studio-voice-card ${!selectedAlbumId ? 'active' : ''}`}
              onClick={() => {
                setSelectedAlbumId('');
                setActiveModal(null);
              }}
            >
              <div className="studio-voice-card-header">
                <div className="studio-voice-card-title-wrap">
                  <FolderOpen size={13} className="studio-voice-card-icon" />
                  <span className="studio-voice-card-name">WORKSPACE</span>
                </div>
                <div className="studio-voice-card-badges">
                  <Badge variant={!selectedAlbumId ? 'primary' : 'muted'}>DEFAULT</Badge>
                  {!selectedAlbumId && <span className="studio-voice-card-check">✓</span>}
                </div>
              </div>
            </button>

            {albums.map((a) => {
              const isSelected = selectedAlbumId === a.id;
              return (
                <button
                  key={a.id}
                  type="button"
                  className={`studio-voice-card ${isSelected ? 'active' : ''}`}
                  onClick={() => {
                    setSelectedAlbumId(a.id);
                    setActiveModal(null);
                  }}
                >
                  <div className="studio-voice-card-header">
                    <div className="studio-voice-card-title-wrap">
                      <FolderOpen size={13} className="studio-voice-card-icon" />
                      <span className="studio-voice-card-name">{a.title.toUpperCase()}</span>
                    </div>
                    <div className="studio-voice-card-badges">
                      <Badge variant={isSelected ? 'primary' : 'muted'}>ALBUM</Badge>
                      {isSelected && <span className="studio-voice-card-check">✓</span>}
                    </div>
                  </div>
                </button>
              );
            })}
          </div>

          <div className="studio-param-actions-row">
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                setActiveModal(null);
                setShowNewAlbumModal(true);
              }}
            >
              + CREATE NEW
            </Button>
            <Button
              variant="primary"
              size="sm"
              onClick={() => setActiveModal(null)}
            >
              DONE
            </Button>
          </div>
        </div>
      </Modal>

      {/* New Album Modal */}
      <Modal
        guideOwner="studio" guideDraft
        isOpen={showNewAlbumModal}
        onClose={() => {
          setShowNewAlbumModal(false);
          setNewAlbumTitle('');
        }}
        title="NEW ALBUM"
      >
        <div data-guide="studio.new-album" className="studio-new-album-body">
          <div className="studio-field-group">
            <label className="studio-field-label">TITLE</label>
            <input
              type="text"
              className="cyber-input-field"
              placeholder="Album title"
              value={newAlbumTitle}
              onChange={(e) => setNewAlbumTitle(e.target.value)}
              autoFocus
            />
          </div>
          <div className="studio-new-album-actions">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setShowNewAlbumModal(false);
                setNewAlbumTitle('');
              }}
            >
              CANCEL
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={creatingAlbum || !newAlbumTitle.trim()}
              onClick={handleCreateAlbum}
            >
              {creatingAlbum ? 'CREATING...' : 'CREATE'}
            </Button>
          </div>
        </div>
      </Modal>

      {/* Duration Modal */}
      <Modal
        guideOwner="studio" guideAnchor="studio.duration-editor"
        isOpen={activeModal === 'duration'}
        onClose={() => setActiveModal(null)}
        title="DURATION"
      >
        <div className="studio-param-modal-content">
          <div className="studio-param-presets-grid">
            {(generation?.durationPresets ?? []).map((p) => (
              <Tooltip
                key={p.val}
                title={p.label}
                description={p.desc}
              >
                <Button
                  variant={audioDurationSeconds === p.val ? 'primary' : 'ghost'}
                  size="sm"
                  onClick={() => setAudioDurationSeconds(p.val)}
                >
                  {p.label}
                </Button>
              </Tooltip>
            ))}
          </div>

          <div className="studio-param-slider-wrap">
            <div className="studio-field-label">
              <span>DURATION</span>
              <span className="studio-highlight">{audioDurationSeconds ? `${audioDurationSeconds}s` : '120s'}</span>
            </div>
            <input
              type="range"
              aria-label="Track duration in seconds"
              min={durationMin}
              max={durationMax}
              step={5}
              value={audioDurationSeconds ?? 120}
              onChange={(e) => setAudioDurationSeconds(parseInt(e.target.value, 10))}
              className="cyber-slider"
            />
          </div>

          <div className="studio-param-actions-row">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setAudioDurationSeconds(null);
                setActiveModal(null);
              }}
            >
              RESET
            </Button>
            <Button
              variant="primary"
              size="sm"
              onClick={() => setActiveModal(null)}
            >
              DONE
            </Button>
          </div>
        </div>
      </Modal>

      {/* BPM / Tempo & Meter Modal */}
      <Modal
        guideOwner="studio" guideAnchor="studio.tempo-editor"
        isOpen={activeModal === 'bpm'}
        onClose={() => setActiveModal(null)}
        title="TEMPO & METER"
      >
        <div className="studio-param-modal-content">
          <div className="studio-field-label">TEMPO PRESETS</div>
          <div className="studio-param-presets-grid">
            {(generation?.tempoPresets ?? []).map((p) => (
              <Tooltip key={p.val} title={p.label} description={p.desc}>
                <Button
                  variant={bpm === p.val ? 'primary' : 'ghost'}
                  size="sm"
                  onClick={() => setBpm(p.val)}
                >
                  {p.label}
                </Button>
              </Tooltip>
            ))}
          </div>

          <div className="studio-param-slider-wrap">
            <div className="studio-field-label">
              <span>TEMPO</span>
              <span className="studio-highlight">{bpm ? `${bpm} BPM` : 'AUTO'}</span>
            </div>
            <input
              type="range"
              aria-label="Tempo in BPM"
              min={bpmMin}
              max={bpmMax}
              step={bpmStep}
              value={bpm ?? 120}
              onChange={(e) => setBpm(parseInt(e.target.value, 10))}
              className="cyber-slider"
            />
          </div>

          <div className="studio-field-label studio-field-label-spaced">TIME SIGNATURE</div>
          <div className="studio-param-presets-grid meter">
            {(generation?.timeSignatures ?? []).map((ts) => (
              <Tooltip key={ts.id} title={ts.label} description={ts.desc}>
                <Button
                  variant={timeSignature === ts.id ? 'primary' : 'ghost'}
                  size="sm"
                  onClick={() => setTimeSignature(timeSignature === ts.id ? null : ts.id)}
                >
                  {ts.label}
                </Button>
              </Tooltip>
            ))}
          </div>

          <div className="studio-param-actions-row">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setBpm(null);
                setTimeSignature(null);
                setActiveModal(null);
              }}
            >
              AUTO
            </Button>
            <Button
              variant="primary"
              size="sm"
              onClick={() => setActiveModal(null)}
            >
              DONE
            </Button>
          </div>
        </div>
      </Modal>

      {/* Key & Scale Modal */}
      <Modal
        guideOwner="studio" guideAnchor="studio.key-editor"
        isOpen={activeModal === 'key'}
        onClose={() => setActiveModal(null)}
        title="KEY & SCALE"
      >
        <div className="studio-param-modal-content">
          <div className="studio-field-label">ROOT</div>
          <div className="studio-param-presets-grid keys">
            {(generation?.roots ?? []).map((n) => (
              <Button
                key={n}
                variant={selectedRootNote === n ? 'primary' : 'ghost'}
                size="sm"
                onClick={() => {
                  setSelectedRootNote(n);
                  setKeyScale(`${n} ${selectedScaleMode}`);
                }}
              >
                {n}
              </Button>
            ))}
          </div>

          <div className="studio-field-label studio-field-label-spaced">SCALE</div>
          <div className="studio-param-presets-grid">
            {(generation?.scales ?? []).map((m) => (
              <Tooltip key={m.id} title={m.label.toUpperCase()} description={m.desc}>
                <Button
                  variant={selectedScaleMode === m.id ? 'primary' : 'ghost'}
                  size="sm"
                  onClick={() => {
                    setSelectedScaleMode(m.id);
                    if (selectedRootNote) {
                      setKeyScale(`${selectedRootNote} ${m.id}`);
                    }
                  }}
                >
                  {m.label.toUpperCase()}
                </Button>
              </Tooltip>
            ))}
          </div>

          <div className="studio-param-slider-wrap">
            <div className="studio-field-label">
              <span>KEY</span>
              <span className="studio-highlight">{keyScale ? keyScale.toUpperCase() : 'AUTO'}</span>
            </div>
          </div>

          <div className="studio-param-actions-row">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setSelectedRootNote('');
                setKeyScale('');
                setActiveModal(null);
              }}
            >
              AUTO
            </Button>
            <Button
              variant="primary"
              size="sm"
              onClick={() => setActiveModal(null)}
            >
              DONE
            </Button>
          </div>
        </div>
      </Modal>

      {/* Voice Modal */}
      <Modal
        guideOwner="studio" guideAnchor="voice.dialog"
        isOpen={activeModal === 'voice'}
        onClose={() => setActiveModal(null)}
        title="VOICE"
        size="md"
      >
        <div className="studio-param-modal-content">
          <input
            type="file"
            ref={voiceFileInputRef}
            accept="audio/*"
            className="hidden-file-input"
            onChange={handleFileChange}
          />

          {/* Mode Switcher Tabs */}
          <div className="studio-voice-mode-switch">
            <button
              type="button"
              className={`studio-voice-mode-btn ${voiceTab === 'saved' ? 'active' : ''}`}
              onClick={() => setVoiceTab('saved')}
            >
              <Mic2 size={13} />
              <span>SAVED</span>
              <span className="studio-voice-count-badge">{voices.length}</span>
            </button>
            <button
              type="button"
              className={`studio-voice-mode-btn ${voiceTab === 'upload' ? 'active' : ''}`}
              onClick={() => setVoiceTab('upload')}
            >
              <UploadCloud size={13} />
              <span>UPLOAD</span>
            </button>
          </div>

          {/* Tab 1: Saved Voices */}
          {voiceTab === 'saved' && (
            <>
              {voicesError && (
                <div className="studio-voice-status-box error" role="alert">
                  <span className="studio-voice-status-title">{voicesError}</span>
                  <Button variant="ghost" size="xs" onClick={() => { void refreshVoices(); }}>
                    RETRY
                  </Button>
                </div>
              )}

              {loadingVoices && (
                <div className="studio-voice-status-box" role="status">
                  <span className="studio-voice-status-title">LOADING VOICES...</span>
                </div>
              )}

              {!loadingVoices && !voicesError && !readAddress && (
                <div className="studio-voice-status-box">
                  <span className="studio-voice-status-title">DISCONNECTED</span>
                  <span className="studio-voice-status-desc">Log in to access your saved custom vocal profiles.</span>
                </div>
              )}

              {!loadingVoices && !voicesError && readAddress && voices.length === 0 && (
                <div data-guide="voice.saved-list" tabIndex={-1} aria-label="Saved voices" className="studio-voice-empty-state">
                  <Mic2 size={24} className="studio-voice-empty-icon" />
                  <span className="studio-voice-empty-title">NO VOICES</span>
                  <span className="studio-voice-empty-desc">
                    Upload an audio sample to use as a vocal reference, or save a vocal profile from one of your generated songs.
                  </span>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setVoiceTab('upload')}
                  >
                    UPLOAD
                  </Button>
                </div>
              )}

              {!loadingVoices && !voicesError && voices.length > 0 && (
                <div data-guide="voice.saved-list" className="studio-voice-list">
                  {voices.map((voice) => {
                    const isSelected = voiceMode === 'trained' && selectedVoiceId === voice.id;
                    const isReady = voiceReady(voice, voiceOutput);
                    return (
                      <button
                        type="button"
                        key={voice.id}
                        disabled={!isReady}
                        className={`studio-voice-card ${isSelected ? 'active' : ''}`}
                        onClick={() => {
                          if (isReady) {
                            setSelectedVoiceId(voice.id);
                            setVoiceMode('trained');
                            setVoiceFile(null);
                            currentVoiceFile.current = null;
                          }
                        }}
                      >
                        <div className="studio-voice-card-header">
                          <div className="studio-voice-card-title-wrap">
                            <Mic2 size={13} className="studio-voice-card-icon" />
                            <span className="studio-voice-card-name">{voice.name}</span>
                          </div>
                          <div className="studio-voice-card-badges">
                            {voice.status !== 'ready' && (
                              <Badge variant={voice.status === 'error' ? 'warning' : 'default'}>
                                {voiceStatus(voice).toUpperCase()}
                              </Badge>
                            )}
                            {isSelected && <span className="studio-voice-card-check">✓</span>}
                          </div>
                        </div>

                        {(() => {
                          const availability = voice.availability.sft;
                          const active = ['queued', 'training'].includes(availability.status);
                          if (!active && !availability.error) return null;
                          const hasSteps = availability.total_steps != null && availability.total_steps > 0;
                          return (
                            <span className="studio-voice-detail">
                              Master:{' '}
                              {availability.error ||
                                (hasSteps
                                  ? `Training · ${availability.step ?? 0} / ${availability.total_steps}`
                                  : availability.status === 'training'
                                    ? 'Preparing'
                                    : 'Queued')}
                            </span>
                          );
                        })()}
                        {voice.error && <span className="studio-voice-detail" role="alert">{voice.error}</span>}
                      </button>
                    );
                  })}
                </div>
              )}
            </>
          )}

          {/* Tab 2: Upload Sample */}
          {voiceTab === 'upload' && (
            <div data-guide="voice.upload" className="studio-voice-upload-container">
              <div
                role="button" tabIndex={0} aria-label="Choose voice sample" onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); voiceFileInputRef.current?.click(); } }}
                className={`studio-voice-upload-zone ${isDraggingVoice ? 'drag-over' : ''} ${voiceMode === 'reference' && voiceFile ? 'has-file' : ''}`}
                onClick={() => voiceFileInputRef.current?.click()}
                onDragOver={(e) => {
                  e.preventDefault();
                  setIsDraggingVoice(true);
                }}
                onDragLeave={() => setIsDraggingVoice(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setIsDraggingVoice(false);
                  const file = e.dataTransfer.files?.[0];
                  if (file && file.type.startsWith('audio/')) {
                    uploadedVoice.current = null;
                    setUploadedVoiceId(null);
                    setVoiceFile(file);
                    currentVoiceFile.current = file;
                    setVoiceMode('reference');
                    setSelectedVoiceId('');
                  } else if (file) {
                    toast.error('Please drop a valid audio file');
                  }
                }}
              >
                <UploadCloud size={24} className="studio-voice-upload-icon" />
                <span className="studio-voice-upload-title">
                  DROP OR SELECT AUDIO SAMPLE
                </span>
                <span className="studio-voice-upload-sub">
                  WAV, MP3, FLAC, OGG, WebM
                </span>
              </div>

              {voiceMode === 'reference' && voiceFile && (
                <div className="studio-voice-file-card">
                  <div className="studio-voice-file-info">
                    <FileAudio size={18} className="studio-voice-file-icon" />
                    <div className="studio-voice-file-meta">
                      <span className="studio-voice-file-name">{voiceFile.name}</span>
                      <span className="studio-voice-file-size">
                        {(voiceFile.size / 1024 / 1024).toFixed(2)} MB
                      </span>
                    </div>
                  </div>
                  <div className="studio-voice-file-actions">
                    <Button
                      variant="ghost"
                      size="xs"
                      onClick={() => {
                        voiceFileInputRef.current?.click();
                      }}
                    >
                      REPLACE
                    </Button>
                    <Button
                      variant="ghost"
                      size="xs"
                      onClick={() => {
                        setVoiceFile(null);
                        currentVoiceFile.current = null;
                        if (voiceFileInputRef.current) voiceFileInputRef.current.value = '';
                      }}
                    >
                      REMOVE
                    </Button>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Currently Selected Strip */}
          <div data-guide="voice.selection-status" tabIndex={-1} className="studio-voice-active-strip">
            <div className="studio-field-label studio-field-label-flush">
              <span>VOICE</span>
              <span className="studio-highlight">
                {voiceMode === 'reference' && voiceFile
                  ? voiceFile.name
                  : voiceMode === 'trained' && selectedVoice
                    ? selectedVoice.name.toUpperCase()
                    : 'NONE'}
              </span>
            </div>
          </div>

          {/* Clone Strength / Vocal Resemblance Slider */}
          {(voiceFile || selectedVoice) && (
            <div className="studio-param-slider-wrap">
              <div className="studio-field-label">
                <span>RESEMBLANCE</span>
                <span className="studio-highlight">{Math.round(voiceCoverStrength * 100)}%</span>
              </div>
              <input
                type="range"
                aria-label="Vocal resemblance"
                min="0.1"
                max="1.0"
                step="0.05"
                data-guide="voice.resemblance" value={voiceCoverStrength}
                onChange={(e) => setVoiceCoverStrength(parseFloat(e.target.value))}
                className="cyber-slider"
              />
              <div className="studio-voice-slider-hint">
                <span>LOOSE</span>
                <span>EXACT</span>
              </div>
            </div>
          )}

          {/* Modal Actions Footer */}
          <div className="studio-param-actions-row">
            {(useVoice || voiceFile || selectedVoice) && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setVoiceFile(null);
                  currentVoiceFile.current = null;
                  setSelectedVoiceId('');
                  setUploadedVoiceId(null);
                  uploadedVoice.current = null;
                  if (voiceFileInputRef.current) voiceFileInputRef.current.value = '';
                  setUseVoice(false);
                }}
              >
                CLEAR
              </Button>
            )}
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setActiveModal(null)}
            >
              CANCEL
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={!canUseVoice}
              onClick={() => {
                setUseVoice(true);
                setActiveModal(null);
              }}
            >
              DONE
            </Button>
          </div>
        </div>
      </Modal>

      {/* 5. Vocal Language Modal */}
      <Languages
        isOpen={activeModal === 'language'}
        onClose={() => setActiveModal(null)}
        value={selectedLanguage}
        onChange={setSelectedLanguage}
        languages={generation?.languages}
        allowAuto={true}
      />

      {/* 6. Structured Lyrics Canvas Modal */}
      <Modal
        guideOwner="studio" guideAnchor="lyrics.dialog" guideDraft
        isOpen={activeModal === 'lyrics'}
        onClose={() => setActiveModal(null)}
        title="LYRICS CANVAS"
        size="xl"
        className="studio-lyrics-modal-dialog"
      >
        <div className="studio-lyrics-modal-content">
          {/* Top Bar: Stats & Mode Switcher */}
          <div className="studio-lyrics-head">
            <div className="studio-lyrics-stats">
              <span className="studio-lyrics-stat-chip highlight">
                {lyricsBlocks.length} {lyricsBlocks.length === 1 ? 'SECTION' : 'SECTIONS'}
              </span>
              <span className="studio-lyrics-stat-chip">
                {lyricsBlocks.reduce((acc, b) => acc + b.tags.length, 0)} TAGS
              </span>
              <span className="studio-lyrics-stat-chip">
                {lyricsMode === 'raw'
                  ? `${lyricsRawText.trim().split(/\s+/).filter(Boolean).length} WORDS`
                  : `${lyricsBlocks.reduce((acc, b) => acc + b.text.trim().split(/\s+/).filter(Boolean).length, 0)} WORDS`}
              </span>
            </div>

            <div data-guide="lyrics.mode-switch" className="studio-lyrics-mode-switch">
              <button
                type="button"
                className={`studio-lyrics-mode-btn ${lyricsMode === 'canvas' ? 'active' : ''}`}
                onClick={() => handleSwitchLyricsMode('canvas')}
              >
                CANVAS
              </button>
              <button
                type="button"
                className={`studio-lyrics-mode-btn ${lyricsMode === 'raw' ? 'active' : ''}`}
                onClick={() => handleSwitchLyricsMode('raw')}
              >
                RAW [TAGS]
              </button>
            </div>
          </div>

          {lyricsMode === 'canvas' ? (
            <>
              {/* Quick Tag Palette Bar */}
              <div className="studio-lyrics-palette">
                <div className="studio-lyrics-palette-tabs">
                  <span className="studio-field-label studio-field-label-compact">
                    TAG PALETTE:
                  </span>
                  {(['all', 'structure', 'intensity', 'solo', 'vocal'] as const).map((cat) => {
                    const isSelected = lyricsPaletteCategory === cat;
                    return (
                      <Tooltip
                        key={cat}
                        title={
                          isSelected
                            ? 'Click to collapse sub-tags'
                            : `Click to reveal ${cat === 'all' ? 'ALL' : CATEGORY_METADATA[cat].label} tags`
                        }
                      >
                        <button
                          type="button"
                          className={`studio-lyrics-cat-tab ${cat} ${isSelected ? 'active' : ''}`}
                          onClick={() => handleTogglePaletteCategory(cat)}
                        >
                          <span>{cat === 'all' ? 'ALL' : CATEGORY_METADATA[cat].label}</span>
                          <span className="studio-lyrics-cat-arrow">{isSelected ? '▲' : '▼'}</span>
                        </button>
                      </Tooltip>
                    );
                  })}
                </div>

                {lyricsPaletteCategory !== null && (
                  <div data-guide="lyrics.category-palette" className="studio-lyrics-palette-chips">
                    {STRUCTURED_TAGS.filter(
                      (t) => lyricsPaletteCategory === 'all' || t.category === lyricsPaletteCategory
                    ).map((tag) => (
                      <Tooltip key={tag.token} title={tag.description}>
                        <button
                          type="button"
                          className={`studio-lyrics-chip ${tag.category}`}
                          data-guide-draft-action onClick={() => handleInsertSection(lyricsBlocks.length, tag.token)}
                        >
                          <span>{tag.token}</span>
                        </button>
                      </Tooltip>
                    ))}
                  </div>
                )}
              </div>

              {/* Scrollable Canvas */}
              <div data-guide="lyrics.canvas" className="studio-lyrics-canvas">
                {/* Top Separator for inserting before first section */}
                <div className="studio-lyrics-separator">
                  <Tooltip title="Insert section at start">
                    <button
                      type="button"
                      data-guide="lyrics.add-section" className="studio-lyrics-add-sep-btn"
                      onClick={() => setInsertingSepIndex(insertingSepIndex === -1 ? null : -1)}
                    >
                      <span className="studio-lyrics-add-plus">+</span>
                      <span>ADD SECTION</span>
                    </button>
                  </Tooltip>
                </div>

                {insertingSepIndex === -1 &&
                  renderLyricsTagTray(
                    'SELECT STRUCTURED TAG TO INSERT AT START',
                    (token) => handleInsertSection(0, token),
                    () => setInsertingSepIndex(null),
                    'lyrics.section-tray',
                  )}

                {/* Blocks List */}
                {lyricsBlocks.map((block, index) => {
                  const primaryTag = block.tags[0];
                  const primaryCategory = primaryTag ? getTagCategory(primaryTag) : 'structure';

                  return (
                    <React.Fragment key={block.id}>
                      <div data-guide-entity={block.id} className={`studio-lyrics-block ${primaryCategory}`}>
                        <div className="studio-lyrics-block-header">
                          <div className="studio-lyrics-block-header-left">
                            <span className="studio-lyrics-block-idx">
                              {String(index + 1).padStart(2, '0')}
                            </span>

                            <div className="studio-lyrics-badges-wrap">
                              {block.tags.map((tag, tIdx) => {
                                const cat = getTagCategory(tag);
                                return (
                                  <span key={`${tag}-${tIdx}`} className={`studio-lyrics-badge ${cat}`}>
                                    <Tooltip title={getTagDescription(tag)}>
                                      <span>{tag}</span>
                                    </Tooltip>
                                    <button
                                      type="button"
                                      className="studio-lyrics-badge-close"
                                      aria-label={`Remove ${tag}`} data-guide-draft-action onClick={() => handleRemoveTag(block.id, tIdx)}
                                    >
                                      ✕
                                    </button>
                                  </span>
                                );
                              })}

                              <Tooltip title="Add structured tag to this section">
                                <button
                                  type="button"
                                  className="studio-lyrics-add-tag-btn"
                                  onClick={() =>
                                    setAddingTagBlockId(addingTagBlockId === block.id ? null : block.id)
                                  }
                                >
                                  + TAG
                                </button>
                              </Tooltip>
                            </div>
                          </div>

                          <div data-guide="lyrics.section-controls" className="studio-lyrics-block-actions">
                            <Tooltip title="Move section up">
                              <button
                                type="button"
                                className="studio-lyrics-icon-btn"
                                disabled={index === 0}
                                aria-label="Move section up" data-guide-draft-action onClick={() => handleMoveBlock(index, 'up')}
                              >
                                ▲
                              </button>
                            </Tooltip>
                            <Tooltip title="Move section down">
                              <button
                                type="button"
                                className="studio-lyrics-icon-btn"
                                disabled={index === lyricsBlocks.length - 1}
                                aria-label="Move section down" data-guide-draft-action onClick={() => handleMoveBlock(index, 'down')}
                              >
                                ▼
                              </button>
                            </Tooltip>
                            <Tooltip title="Delete section">
                              <button
                                type="button"
                                className="studio-lyrics-icon-btn danger"
                                aria-label="Delete section" data-guide-draft-action onClick={() => handleDeleteBlock(index)}
                              >
                                ✕
                              </button>
                            </Tooltip>
                          </div>
                        </div>

                        {/* Dropdown tray for adding tags to this block */}
                        {addingTagBlockId === block.id &&
                          renderLyricsTagTray(
                            `APPEND STRUCTURED TAG TO SECTION ${index + 1}`,
                            (token) => handleAddTagToBlock(block.id, token),
                            () => setAddingTagBlockId(null),
                            'lyrics.tag-tray',
                          )}

                        <textarea
                          className="studio-lyrics-block-textarea"
                          placeholder={
                            block.tags.some((t) =>
                              [
                                '[Instrumental]',
                                '[inst]',
                                '[Guitar Solo]',
                                '[Piano Interlude]',
                                '[Drum Break]',
                                '[Silence]',
                              ].includes(t)
                            )
                              ? '(Instrumental section — no vocal synthesis required)'
                              : 'Type lyrics for this section...'
                          }
                          value={block.text}
                          onChange={(e) => handleUpdateBlockText(block.id, e.target.value)}
                        />
                      </div>

                      {/* + Separator Between Blocks */}
                      <div className="studio-lyrics-separator">
                        <Tooltip title="Split and add a new section">
                          <button
                            type="button"
                            data-guide="lyrics.add-section" className="studio-lyrics-add-sep-btn"
                            onClick={() =>
                              setInsertingSepIndex(insertingSepIndex === index ? null : index)
                            }
                          >
                            <span className="studio-lyrics-add-plus">+</span>
                            <span>ADD SECTION</span>
                          </button>
                        </Tooltip>
                      </div>

                      {insertingSepIndex === index &&
                        renderLyricsTagTray(
                          'SELECT STRUCTURED TAG FOR NEW SECTION',
                          (token) => handleInsertSection(index + 1, token),
                          () => setInsertingSepIndex(null),
                        )}
                    </React.Fragment>
                  );
                })}
              </div>
            </>
          ) : (
            <div className="studio-lyrics-raw-wrap">
              <div className="studio-lyrics-raw-hint">
                STRUCTURED TAGS — EDIT DIRECTLY OR PASTE FULL SONG:
              </div>
              <textarea
                data-guide="lyrics.raw-editor" aria-label="Raw lyrics and tags" className="studio-lyrics-raw-textarea"
                value={lyricsRawText}
                onChange={(e) => setLyricsRawText(e.target.value)}
                placeholder="[Intro]&#10;Atmospheric chords...&#10;&#10;[Verse 1]&#10;[whispered]&#10;Neon light flickering...&#10;&#10;[Chorus]&#10;Energy release..."
                autoFocus
              />
            </div>
          )}

          {/* Modal Actions Footer */}
          <div data-guide="lyrics.footer" className="studio-param-actions-row studio-lyrics-modal-actions">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setLyricsBlocks([createBlock(['[Intro]'], '')]);
                setLyricsRawText('');
              }}
            >
              CLEAR CANVAS
            </Button>
            <div className="studio-lyrics-modal-actions-right">
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setActiveModal(null)}
              >
                CANCEL
              </Button>
              <Button
                variant="primary"
                size="sm"
                data-guide="lyrics.done" onClick={handleApplyLyrics}
              >
                DONE
              </Button>
            </div>
          </div>
        </div>
      </Modal>

      {/* Expanding UI Tags Modal (Genres / Production / Mood / Vocal) */}
      <GenresModal
        guideOwner="studio"
        guideAnchor="studio.tags-editor"
        isOpen={activeModal === 'tags'}
        onClose={() => setActiveModal(null)}
        title={
          tagDimension === 'genres'
            ? `GENRES (${activeGenres.length}/3)`
            : tagDimension === 'production'
              ? `PRODUCTION (${activeProduction.length}/4)`
              : tagDimension === 'mood'
                ? `MOOD (${activeMoods.length}/3)`
                : `VOCAL (${activeVocals.length}/4)`
        }
        categories={
          tagDimension === 'genres'
            ? generation?.genres ?? []
            : tagDimension === 'production'
              ? generation?.production ?? []
              : tagDimension === 'mood'
                ? generation?.moods ?? []
                : generation?.vocals ?? []
        }
        selected={
          tagDimension === 'genres'
            ? activeGenres
            : tagDimension === 'production'
              ? activeProduction
              : tagDimension === 'mood'
                ? activeMoods
                : activeVocals
        }
        onChange={
          tagDimension === 'genres'
            ? setActiveGenres
            : tagDimension === 'production'
              ? setActiveProduction
              : tagDimension === 'mood'
                ? setActiveMoods
                : setActiveVocals
        }
        maxTotal={tagDimension === 'production' || tagDimension === 'vocal' ? 4 : 3}
        isSegmented={tagDimension === 'production' || tagDimension === 'vocal'}
      />

      {/* Cover Art Expand Modal */}
      <Modal
        guideOwner="studio" guideAnchor="studio.cover-preview"
        isOpen={activeModal === 'cover' && Boolean(coverUrl)}
        onClose={() => setActiveModal(null)}
        title={title.trim() || 'COVER ART'}
        size="sm"
      >
        {coverUrl && (
          <img
            src={coverUrl}
            alt={title.trim() || 'Cover art'}
            className="studio-cover-expanded-img"
          />
        )}
      </Modal>

      <PublishModal
        isOpen={Boolean(publishConfirmSong)}
        onClose={() => setPublishConfirmSong(null)}
        song={publishConfirmSong}
        activeAddress={readAddress}
        formattedAddress={readAddress ? `${readAddress.slice(0, 6)}...${readAddress.slice(-4)}` : undefined}
        albums={albums}
        onConfirm={async (song: Song) => {
          const updated = await togglePublic(song);
          return Boolean(updated && updated.public);
        }}
        onEditSection={
          onEditSong
            ? (target, range) => {
                setPublishConfirmSong(null);
                onEditSong(target, range);
              }
            : undefined
        }
        pending={Boolean(publicPending)}
      />

      <Report
        isOpen={Boolean(checkReportSong)}
        onClose={() => setCheckReportSong(null)}
        song={checkReportSong}
        onEditSection={
          onEditSong
            ? (target, range) => {
                setCheckReportSong(null);
                onEditSong(target, range);
              }
            : undefined
        }
      />
    </div>
  );
};
