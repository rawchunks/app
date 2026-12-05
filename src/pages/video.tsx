import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import {
  AlertTriangle,
  AlignLeft,
  ArrowDown,
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clapperboard,
  Copy,
  Download,
  Film,
  Image as ImageIcon,
  Keyboard,
  Layers,
  Loader2,
  Lock,
  Maximize2,
  Merge,
  Mic,
  Minimize2,
  MoreHorizontal,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Repeat,
  Save,
  Scissors,
  Send,
  ShieldCheck,
  SkipBack,
  Sliders,
  Sparkles,
  Square,
  Trash2,
  Unlock,
  Upload,
  Wand2,
  X,
} from 'lucide-react';
import { AccountChip } from '../components/account';
import { Button } from '../components/button';
import { Glitch } from '../components/glitch';
import { Modal } from '../components/modal';
import { Popover } from '../components/popover';
import { Session } from '../components/session';
import { Tooltip } from '../components/daw/tooltip';
import { Select, SelectContent, SelectItem, SelectTrigger } from '../components/ui/select';
import { Waveform } from '../components/waveform';
import { useSession } from '../hooks/use-session';
import { openGate } from '../lib/gate';
import type { Song } from '../lib/schema';
import {
  applySketchEventToWip,
  approveConcept,
  attachJobStream,
  cancelRender,
  clearCachedBundle,
  createClientIdleWip,
  Deck,
  discardProject,
  editClip,
  ensureSongStemsInBackground,
  estimateDurationCr,
  estimateShotsCr,
  estimateSketchChoice,
  formatClock,
  formatCr,
  formatTime,
  loadProject,
  MAX_ASSETS,
  mergeMonotonicWip,
  PaymentRequiredError,
  readCachedVideoBundle,
  removeAsset,
  requestFrame,
  resolveFramePrompt,
  restoreLocalStage,
  runAssemble,
  runConcepts,
  runConceptsAll,
  runConceptSingle,
  runRender,
  runSketch,
  runStoryboard,
  runUpscale,
  saveVideo,
  selectSketchTargetIds,
  updateBible,
  updateShot,
  uploadImage,
  VIDEO_COSTS,
  writeCachedVideoBundle,
  type Accent,
  type Asset,
  type Cut,
  type DeckVisualState,
  type EditKind,
  type Event as StreamEvent,
  type JobType,
  type Master,
  type Mode,
  type Quality,
  type Review,
  type Score,
  type Section,
  type Shot,
  type SketchMode,
  type TimelineSlot,
  type Transition,
  type Vocal,
  type Wip,
} from '../lib/video';

export interface Props {
  song: Song;
  onBack: () => void;
  onSongUpdated?: (song: Song) => void;
}

type CenterView = 'player' | 'storyboard';
type RailTab = 'director' | 'shot' | 'refs';
type Scope = 'song' | 'section' | 'shot';
type MobilePane = 'player' | 'storyboard' | 'director' | 'shot' | 'refs';
type HeroCta = 'plan' | 'render' | 'assemble' | 'save';

interface ActivityStep {
  id: string;
  label: string;
  detail?: string;
  status: 'running' | 'done' | 'error';
}

interface ClientOp {
  id: string;
  serverJobId?: string;
  type: JobType;
  label: string;
  detail?: string;
  status: 'running' | 'done' | 'error';
  targetIds?: string[];
  startedAt: number;
}

interface DetailPopoverState {
  title: string;
  subtitle?: string;
  badge?: { label: string; tone?: 'primary' | 'accent' | 'warning' | 'error' | 'muted' };
  sections: Array<{ label?: string; text: string; mono?: boolean }>;
  copyText: string;
  shotId?: string;
}

const QUALITIES: Array<{ value: Quality; label: string; description: string }> = [
  { value: '544p', label: '544p', description: 'Fast draft render' },
  { value: '720p', label: '720p', description: 'Balanced HD render' },
  { value: '1080p', label: '1080p', description: 'Full HD render' },
];

const EDIT_KINDS: Array<{ value: EditKind; label: string; description: string }> = [
  { value: 'restyle', label: 'Edit', description: 'Restyle colors, atmosphere, or visual look' },
  { value: 'day_to_night', label: 'Night', description: 'Relight daytime scene into night' },
  { value: 'clean_plate', label: 'Remove', description: 'Remove unwanted objects or artifacts' },
  { value: 'refine', label: 'Refine', description: 'Sharpen motion, framing, and details' },
  { value: 'retake', label: 'Retake', description: 'Regenerate action inside a time window' },
];

const VIDEO_SHORTCUT_GROUPS: Array<{ title: string; items: Array<{ label: string; keys: string }> }> = [
  {
    title: 'Playback',
    items: [
      { label: 'Play / Pause', keys: 'Space' },
      { label: 'Return to Start', keys: '0' },
      { label: 'Toggle Loop', keys: 'L' },
      { label: 'Cinema Viewer / Fullscreen', keys: 'F' },
    ],
  },
  {
    title: 'Timeline & Shots',
    items: [
      { label: 'Previous Shot', keys: '←' },
      { label: 'Next Shot', keys: '→' },
      { label: 'Split Selected Shot at Playhead', keys: 'S' },
    ],
  },
  {
    title: 'Interface',
    items: [
      { label: 'Close Modal / Cancel Frame Edit', keys: 'Esc' },
      { label: 'Keyboard Shortcuts', keys: '?' },
    ],
  },
];

const TRANSITIONS: Array<{ value: Transition; label: string }> = [
  { value: 'cut', label: 'Hard Cut' },
  { value: 'flash', label: 'White Flash' },
  { value: 'whip', label: 'Whip Pan' },
  { value: 'punch', label: 'Zoom Punch' },
  { value: 'dissolve', label: 'Dissolve' },
  { value: 'fade', label: 'Fade' },
];

const ACCENTS: Array<{ value: Accent; label: string }> = [
  { value: 'none', label: 'None' },
  { value: 'pulse', label: 'Beat Pulse' },
  { value: 'ramp', label: 'Energy Ramp' },
  { value: 'strobe', label: 'Drop Strobe' },
];

function transitionLabel(tx: Transition): string {
  return TRANSITIONS.find((t) => t.value === tx)?.label ?? tx;
}

function assetRoleLabel(role: Asset['role']): string {
  if (role === 'character') return 'Character';
  if (role === 'world') return 'Location';
  if (role === 'style') return 'Style';
  return 'Prop';
}

function assetRoleShort(role: Asset['role']): string {
  if (role === 'character') return 'CHAR';
  if (role === 'world') return 'LOC';
  if (role === 'style') return 'STYLE';
  return 'PROP';
}

function sectionTagBadge(label: string, tags: string[]): string | null {
  const norm = label.trim().toLowerCase();
  const extra = tags.find((t) => t.trim().toLowerCase() !== norm);
  return extra ?? null;
}

function cleanMessage(text: string): string {
  return text.replaceAll('**', '').replaceAll('`', '').trim();
}

function shotLyricSummary(shot: Shot): string {
  const words = shot.vocals ?? [];
  if (words.length === 0) return '';
  return words.map((w) => w.text).join(' ');
}

function sectionVisualStatus(sec: Section): 'ready' | 'rendering' | 'queued' | 'failed' | 'partial' | 'draft' {
  if (!sec.shots.length) return 'draft';
  if (sec.shots.some((s) => s.status === 'rendering' || s.status === 'checking')) return 'rendering';
  if (sec.shots.some((s) => s.status === 'queued')) return 'queued';
  if (sec.shots.some((s) => s.status === 'failed')) return 'failed';
  if (sec.shots.every((s) => Boolean(s.clipUrl))) return 'ready';
  if (sec.shots.some((s) => Boolean(s.clipUrl))) return 'partial';
  return 'draft';
}

function shortSectionCode(label: string): string {
  const clean = label.trim();
  const numMatch = clean.match(/(\d+)\s*$/);
  const num = numMatch ? numMatch[1] : '';
  const low = clean.toLowerCase();
  if (low.includes('pre-chorus') || low.includes('prechorus')) return `PC${num}`;
  if (low.includes('post-chorus') || low.includes('postchorus')) return `PO${num}`;
  if (low.includes('instrumental') || low.includes('interlude')) return `INS${num}`;
  if (low.includes('intro')) return `INT${num}`;
  if (low.includes('outro')) return `OUT${num}`;
  if (low.includes('verse')) return `V${num || '1'}`;
  if (low.includes('chorus') || low.includes('hook')) return `CH${num}`;
  if (low.includes('bridge')) return `BR${num}`;
  if (low.includes('breakdown')) return `BD${num}`;
  if (low.includes('drop')) return `DRP${num}`;
  if (low.includes('solo')) return `SOL${num}`;
  return clean.slice(0, 3).toUpperCase();
}

function shotStatusTitle(shot: Shot): string {
  const base = `Shot ${String(shot.index + 1).padStart(2, '0')} · ${formatClock(shot.startSec)}–${formatClock(shot.endSec)}`;
  if (shot.status === 'failed') return `${base} · Failed${shot.error ? `: ${shot.error}` : ''}`;
  if (shot.status === 'rendering' || shot.status === 'checking') return `${base} · Rendering`;
  if (shot.status === 'queued') return `${base} · Queued`;
  if (shot.clipUrl) return `${base} · Ready`;
  if (shot.startFrame?.url) return `${base} · Sketched`;
  return `${base} · Script`;
}

function formatQaPercent(val?: number): string | null {
  if (typeof val !== 'number' || !Number.isFinite(val)) return null;
  return `${Math.round(Math.max(0, Math.min(1, val)) * 100)}%`;
}

function qaSummaryTone(qa: Review): 'primary' | 'warning' | 'error' {
  if (qa.frozen) return 'error';
  return qa.passed ? 'primary' : 'warning';
}

function qaSummaryLabel(qa: Review): string {
  if (qa.frozen) return 'Frozen';
  return qa.passed ? 'Pass' : 'Flagged';
}

function buildQaLines(qa: Review): string[] {
  const metrics: string[] = [];
  const overall = formatQaPercent(qa.score);
  if (overall) metrics.push(`Score: ${overall}`);
  const motion = formatQaPercent(qa.hasMotion);
  if (motion) metrics.push(`Motion: ${motion}`);
  const direction = formatQaPercent(qa.followsDirection);
  if (direction) metrics.push(`Direction: ${direction}`);
  const refs = formatQaPercent(qa.matchesReferences);
  if (refs) metrics.push(`References: ${refs}`);
  const clean = formatQaPercent(qa.artifactFree);
  if (clean) metrics.push(`Cleanliness: ${clean}`);
  const anatomy = formatQaPercent(qa.anatomyIntact);
  if (anatomy) metrics.push(`Anatomy: ${anatomy}`);
  const physics = formatQaPercent(qa.physicsPlausible);
  if (physics) metrics.push(`Physics: ${physics}`);
  const energy = formatQaPercent(qa.energyFit);
  if (energy) metrics.push(`Energy Fit: ${energy}`);
  const sync = formatQaPercent(qa.lipSyncScore);
  if (sync) metrics.push(`Lip-Sync: ${sync}`);
  const durParts: string[] = [];
  if (typeof qa.durationSec === 'number' && Number.isFinite(qa.durationSec)) {
    durParts.push(`Duration: ${qa.durationSec.toFixed(2)}s`);
  }
  if (typeof qa.motionPeakSec === 'number' && Number.isFinite(qa.motionPeakSec)) {
    durParts.push(`Peak motion: ${qa.motionPeakSec.toFixed(2)}s`);
  }
  if (durParts.length > 0) metrics.push(durParts.join(' · '));
  if (typeof qa.syncOffsetMs === 'number' && Number.isFinite(qa.syncOffsetMs)) {
    metrics.push(`Sync offset: ${qa.syncOffsetMs >= 0 ? `+${qa.syncOffsetMs}` : qa.syncOffsetMs}ms`);
  }
  if (qa.frozen) metrics.push('Flag: Frozen frames detected');
  return metrics;
}

function buildQaDetail(shot: Shot): DetailPopoverState | null {
  const qa = shot.qa;
  if (!qa) return null;
  const shotLabel = `Shot ${String(shot.index + 1).padStart(2, '0')}`;
  const scorePct = formatQaPercent(qa.score);
  const durLabel =
    typeof qa.durationSec === 'number' && Number.isFinite(qa.durationSec)
      ? `${qa.durationSec.toFixed(2)}s`
      : '';
  const metricsText = buildQaLines(qa).join('\n');
  const sections: DetailPopoverState['sections'] = [{ label: 'Critic Metrics', text: metricsText, mono: true }];
  if (qa.notes?.trim()) {
    sections.push({ label: 'Critic Notes', text: cleanMessage(qa.notes) });
  }
  return {
    title: `Critic QA · ${shotLabel}`,
    subtitle: [scorePct, durLabel].filter(Boolean).join(' · ') || undefined,
    badge: { label: qaSummaryLabel(qa), tone: qaSummaryTone(qa) },
    sections,
    copyText: [`Critic QA · ${shotLabel} (${qaSummaryLabel(qa)})`, metricsText, qa.notes?.trim() ? `Notes: ${cleanMessage(qa.notes)}` : '']
      .filter(Boolean)
      .join('\n\n'),
  };
}

function buildShotDetail(shot: Shot, section?: Section | null, edlCut?: Cut | null): DetailPopoverState {
  const shotNum = String(shot.index + 1).padStart(2, '0');
  const visualStatus = shot.status === 'draft' && shot.clipUrl ? 'ready' : shot.status;
  const badgeMap: Record<string, { label: string; tone: 'primary' | 'accent' | 'warning' | 'error' | 'muted' }> = {
    ready: { label: 'Ready', tone: 'primary' },
    failed: { label: 'Failed', tone: 'error' },
    rendering: { label: 'Rendering', tone: 'warning' },
    checking: { label: 'Checking', tone: 'warning' },
    queued: { label: 'Queued', tone: 'warning' },
    draft: { label: shot.startFrame?.url ? 'Sketched' : 'Script', tone: shot.startFrame?.url ? 'accent' : 'muted' },
  };
  const sections: DetailPopoverState['sections'] = [];
  if (shot.status === 'failed' && shot.error) {
    sections.push({ label: 'Render Error', text: shot.error });
  }
  const motionPrompt = (shot.prompt ?? '').trim();
  sections.push({ label: 'Motion Prompt', text: motionPrompt || 'Direction pending…' });
  if (shot.startFramePrompt?.trim() && shot.startFramePrompt.trim() !== motionPrompt) {
    sections.push({ label: 'Start Frame', text: shot.startFramePrompt });
  }
  if (shot.endFramePrompt) {
    sections.push({ label: 'End Frame', text: shot.endFramePrompt });
  }
  const techLines = [
    shot.camera ? `Camera: ${shot.camera}` : '',
    shot.motion ? `Motion: ${shot.motion}` : '',
    `Cut: ${transitionLabel(shot.transition)} · Accent: ${ACCENTS.find((a) => a.value === shot.accent)?.label ?? shot.accent}`,
  ].filter(Boolean);
  if (techLines.length) {
    sections.push({ label: 'Camera & Cut', text: techLines.join('\n'), mono: true });
  }
  const lyrics = shotLyricSummary(shot);
  if (lyrics) {
    sections.push({ label: shot.lipSync ? 'Vocals (Lip-Sync ON)' : 'Vocals', text: `“${lyrics}”` });
  }
  if (shot.qa) {
    const scorePct = formatQaPercent(shot.qa.score);
    const qaText = [
      `${qaSummaryLabel(shot.qa)}${scorePct ? ` (${scorePct})` : ''}`,
      shot.qa.notes ? cleanMessage(shot.qa.notes) : '',
    ]
      .filter(Boolean)
      .join(' — ');
    sections.push({ label: 'Critic QA', text: qaText });
  }
  if (edlCut?.note) {
    sections.push({ label: 'Producer Cut Note', text: cleanMessage(edlCut.note) });
  }
  return {
    title: `Shot ${shotNum}`,
    subtitle: `${section?.label ? `${section.label} · ` : ''}${formatClock(shot.startSec)}–${formatClock(shot.endSec)} (${(shot.endSec - shot.startSec).toFixed(1)}s)`,
    badge: badgeMap[visualStatus] ?? { label: 'Script', tone: 'muted' },
    sections,
    copyText: [
      `Shot ${shotNum} (${formatClock(shot.startSec)}–${formatClock(shot.endSec)})`,
      ...sections.map((s) => (s.label ? `${s.label}: ${s.text}` : s.text)),
    ].join('\n\n'),
    shotId: shot.id,
  };
}

export const Video: React.FC<Props> = ({ song: initialSong, onBack, onSongUpdated }) => {
  const initialCachedBundle = useMemo(() => readCachedVideoBundle(initialSong.id), [initialSong.id]);
  const [song, setSong] = useState<Song>(initialSong);
  const [score, setScore] = useState<Score | null>(() => initialCachedBundle?.score ?? null);
  const [wip, setWip] = useState<Wip | null>(
    () => initialCachedBundle?.wip ?? createClientIdleWip(initialSong.id)
  );
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const [dismissedWipError, setDismissedWipError] = useState<string | null>(null);

  const [centerView, setCenterView] = useState<CenterView>('player');
  const [railTab, setRailTab] = useState<RailTab>('director');
  const [shotTab, setShotTab] = useState<'frames' | 'prompt' | 'timing' | 'edit'>('frames');
  const [mobilePane, setMobilePane] = useState<MobilePane>('player');
  const [scope, setScope] = useState<Scope>('song');
  const [stageView, setStageView] = useState<'full' | 'shot'>('full');
  const [selectedSectionId, setSelectedSectionId] = useState<string | null>(null);
  const [selectedShotId, setSelectedShotId] = useState<string | null>(null);
  const [storyboardPage, setStoryboardPage] = useState(0);
  const [filmstripPage, setFilmstripPage] = useState(0);
  const [isCompactViewport, setIsCompactViewport] = useState(() =>
    typeof window !== 'undefined' ? window.matchMedia('(max-width: 640px)').matches : false
  );
  const [isTabletViewport, setIsTabletViewport] = useState(() =>
    typeof window !== 'undefined' ? window.matchMedia('(max-width: 960px)').matches : false
  );
  const [isShortViewport, setIsShortViewport] = useState(() =>
    typeof window !== 'undefined' ? window.matchMedia('(max-height: 760px)').matches : false
  );
  const [cinemaOpen, setCinemaOpen] = useState(false);
  const [isNativeFullscreen, setIsNativeFullscreen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [overflowOpen, setOverflowOpen] = useState(false);
  const [detailPopover, setDetailPopover] = useState<DetailPopoverState | null>(null);
  const [detailCopied, setDetailCopied] = useState(false);
  const [promptField, setPromptField] = useState<'motion' | 'start' | 'end'>('motion');
  const [promptEditor, setPromptEditor] = useState<null | {
    kind: 'scene' | 'startFrame' | 'endFrame' | 'clipEdit';
    shotId: string;
    title: string;
    value: string;
  }>(null);
  const [frameImageSize, setFrameImageSize] = useState<'1K' | '2K'>('1K');
  const [assetImageSize, setAssetImageSize] = useState<'1K' | '2K'>('2K');
  const [editingAsset, setEditingAsset] = useState<null | {
    assetId: string;
    label: string;
    role: Asset['role'];
    url: string;
    mode: 'edit' | 'regenerate';
    prompt: string;
    savedPrompt: string;
    imageSize: '1K' | '2K';
  }>(null);
  const [showJumpLatest, setShowJumpLatest] = useState(false);

  // Playback state
  const [playing, setPlaying] = useState(false);
  const [loop, setLoop] = useState(false);
  const [displayTime, setDisplayTime] = useState(0);
  const [deckVisual, setDeckVisual] = useState<DeckVisualState>({
    activeShotId: null,
    activeSectionId: null,
    hasVideo: false,
  });

  // Live concurrent operation registry (unlimited concurrent Redos, Sketches, Edits & Refs!)
  const [ops, setOps] = useState<ClientOp[]>([]);
  const [steps, setSteps] = useState<ActivityStep[]>([]);
  const [thoughtStream, setThoughtStream] = useState('');
  const [completedSectionIds, setCompletedSectionIds] = useState<string[]>([]);
  const [sketchingIds, setSketchingIds] = useState<string[]>([]);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [discardConfirmOpen, setDiscardConfirmOpen] = useState(false);
  const [downloadingKey, setDownloadingKey] = useState<string | null>(null);
  const repairCountsRef = useRef<{ qa: number; render: number }>({ qa: 0, render: 0 });
  const latestRevRef = useRef<number>(-1);
  const chatBodyRef = useRef<HTMLDivElement | null>(null);
  const chatContentRef = useRef<HTMLDivElement | null>(null);
  const chatStickRef = useRef(true);
  const chatScrollTopRef = useRef<number | null>(null);
  const prevMessageCountRef = useRef(initialCachedBundle?.wip?.messages?.length ?? 0);
  const prevChatHeightRef = useRef(0);
  const overflowBtnRef = useRef<HTMLButtonElement | null>(null);
  const detailAnchorRef = useRef<HTMLElement | null>(null);
  const scrubPointerRef = useRef<{ active: boolean; pointerId: number | null }>({
    active: false,
    pointerId: null,
  });

  const { refreshSession, refreshCredits } = useSession();

  // Interactive form states
  const [chatInput, setChatInput] = useState('');
  const [conceptsModalOpen, setConceptsModalOpen] = useState(false);
  const [selectedConceptId, setSelectedConceptId] = useState<string | null>(null);
  const [conceptFollowUp, setConceptFollowUp] = useState('');
  const [conceptEditScope, setConceptEditScope] = useState<'single' | 'all'>('single');
  const [busyApprovingConcept, setBusyApprovingConcept] = useState(false);
  const [sketchModalOpen, setSketchModalOpen] = useState(false);
  const [sketchChoiceMode, setSketchChoiceMode] = useState<'none' | 'half' | 'all'>('half');
  const conceptsAutoOpenedRef = useRef<string | null>(null);
  const sketchAutoOpenedRevRef = useRef<number>(-1);
  const [frameEditTarget, setFrameEditTarget] = useState<'start' | 'end' | null>(null);
  const [frameEditInput, setFrameEditInput] = useState('');
  const [clipEditInput, setClipEditInput] = useState('');
  const [clipEditKind, setClipEditKind] = useState<EditKind>('restyle');
  const [retakeFrom, setRetakeFrom] = useState('1.0');
  const [retakeTo, setRetakeTo] = useState('3.0');
  const [upscaleDialog, setUpscaleDialog] = useState<null | 'assemble' | 'save'>(null);
  const [upscaleChoice, setUpscaleChoice] = useState<Master>('none');
  const [assembleNote, setAssembleNote] = useState('');
  const [newAssetLabel, setNewAssetLabel] = useState('');
  const [newAssetRole, setNewAssetRole] = useState<Asset['role']>('character');
  const [newAssetPrompt, setNewAssetPrompt] = useState('');
  const [busyFrames, setBusyFrames] = useState<Set<string>>(() => new Set());
  const [busySaving, setBusySaving] = useState(false);

  const deckRef = useRef<Deck | null>(null);
  const slotARef = useRef<HTMLVideoElement | null>(null);
  const slotBRef = useRef<HTMLVideoElement | null>(null);
  const cinemaSlotARef = useRef<HTMLVideoElement | null>(null);
  const cinemaSlotBRef = useRef<HTMLVideoElement | null>(null);
  const cinemaShellRef = useRef<HTMLDivElement | null>(null);
  const playheadRef = useRef<HTMLDivElement | null>(null);
  const railPlayheadRef = useRef<HTMLDivElement | null>(null);
  const cinemaPlayheadRef = useRef<HTMLDivElement | null>(null);
  const timelineRef = useRef<HTMLDivElement | null>(null);
  const cinemaTimelineRef = useRef<HTMLDivElement | null>(null);
  const opControllersRef = useRef<Map<string, AbortController>>(new Map());
  const pendingShotPatchesRef = useRef<Map<string, Promise<void>>>(new Map());
  const uploadInputRef = useRef<HTMLInputElement | null>(null);
  const uploadTargetRef = useRef<{ target: 'asset' | 'start' | 'end'; shotId?: string; role?: Asset['role'] }>({
    target: 'asset',
  });
  const timeSecRef = useRef(0);
  const lastUiTimeRef = useRef(0);
  const baseId = useId();

  const durationSec = score?.durationSec || song.duration || 0;

  const sections = useMemo<Section[]>(() => wip?.plan?.sections ?? [], [wip?.plan]);
  const shots = useMemo<Shot[]>(
    () => sections.flatMap((s) => (Array.isArray(s?.shots) ? s.shots : [])),
    [sections]
  );
  const bibleAssets = useMemo<Asset[]>(() => wip?.plan?.bible?.assets ?? [], [wip?.plan]);

  const selectedShot = useMemo<Shot | null>(() => {
    if (!shots.length) return null;
    return shots.find((s) => s.id === selectedShotId) ?? shots[0];
  }, [shots, selectedShotId]);

  const selectedSection = useMemo<Section | null>(() => {
    if (!sections.length) return null;
    if (selectedSectionId) {
      const exact = sections.find((s) => s.id === selectedSectionId);
      if (exact) return exact;
    }
    if (selectedShot) {
      const byShot = sections.find((s) => s.id === selectedShot.sectionId);
      if (byShot) return byShot;
    }
    return sections[0];
  }, [sections, selectedSectionId, selectedShot]);

  const scoreRef = useRef<Score | null>(score);
  scoreRef.current = score;
  const wipRef = useRef<Wip | null>(wip);

  const updateWipLocal = useCallback((updater: (prev: Wip | null) => Wip | null) => {
    setWip((prev) => {
      const next = updater(prev);
      wipRef.current = next;
      return next;
    });
  }, []);

  const applyWip = useCallback((incoming: Wip | null, opts?: { forceReset?: boolean }) => {
    if (!incoming) return;
    const rev = Number.isFinite(incoming.rev) ? incoming.rev : 0;
    const forceReset = Boolean(opts?.forceReset);
    if (!forceReset) {
      if (rev === 0 && latestRevRef.current > 0) return;
      if (rev < latestRevRef.current) return;
    }
    latestRevRef.current = forceReset ? rev : Math.max(latestRevRef.current, rev);
    const immediate = mergeMonotonicWip(wipRef.current, incoming, { forceReset });
    wipRef.current = immediate;
    setWip((prev) => {
      const merged = mergeMonotonicWip(prev, incoming, { forceReset });
      wipRef.current = merged;
      return merged;
    });
    if (scoreRef.current) {
      writeCachedVideoBundle(immediate.songId, scoreRef.current, immediate, { force: forceReset });
    }
  }, []);

  const applyShotSketch = useCallback((shotId: string, url: string) => {
    if (!shotId || !url) return;
    updateWipLocal((prev) => {
      const next = applySketchEventToWip(prev, shotId, url);
      if (next && next !== prev && scoreRef.current) {
        writeCachedVideoBundle(next.songId, scoreRef.current, next);
      }
      return next;
    });
  }, [updateWipLocal]);

  const upsertOp = useCallback((id: string, patch: Partial<ClientOp> & Pick<ClientOp, 'type' | 'label'>) => {
    setOps((prev) => {
      const idx = prev.findIndex((o) => o.id === id);
      let next: ClientOp[];
      if (idx >= 0) {
        next = [...prev];
        next[idx] = { ...next[idx], ...patch };
      } else {
        next = [
          {
            id,
            type: patch.type,
            label: patch.label,
            detail: patch.detail,
            status: patch.status ?? 'running',
            serverJobId: patch.serverJobId,
            targetIds: patch.targetIds,
            startedAt: patch.startedAt ?? Date.now(),
          },
          ...prev,
        ];
      }
      const running = next.filter((o) => o.status === 'running');
      const settled = next.filter((o) => o.status !== 'running').slice(0, 4);
      return [...running, ...settled];
    });
  }, []);

  const addBusyFrame = useCallback((key: string) => {
    setBusyFrames((prev) => {
      if (prev.has(key)) return prev;
      const next = new Set(prev);
      next.add(key);
      return next;
    });
  }, []);

  const delBusyFrame = useCallback((key: string) => {
    setBusyFrames((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
  }, []);

  const runningOps = useMemo(() => ops.filter((o) => o.status === 'running'), [ops]);
  const runningOpsCount = runningOps.length;
  const conceptOptions = wip?.concepts?.options ?? [];
  const hasPendingConcepts = Boolean(conceptOptions.length > 0 && !wip?.concepts?.approvedId);
  const hasPlan = Boolean(wip?.plan && shots.some((s) => s.prompt));
  const isConcepting = runningOps.some((o) => o.type === 'concepts') || (wip?.stage === 'concepts' && !hasPendingConcepts);
  const isPlanning = runningOps.some((o) => o.type === 'plan') || wip?.stage === 'planning';
  const isPlanningFresh = (isPlanning || isConcepting) && !hasPlan;
  const isRendering = runningOps.some((o) => o.type === 'render' || o.type === 'edit') || wip?.stage === 'rendering';
  const isAssembling = runningOps.some((o) => o.type === 'assemble' || o.type === 'upscale') || wip?.stage === 'assembling';
  const isSketchingAll = runningOps.some((o) => o.type === 'sketch');
  const hasRunningPipeline = runningOpsCount > 0 || isPlanning || isConcepting || isAssembling;

  const ensureFunded = useCallback(
    async (reason?: string) =>
      openGate({
        steps: ['login', 'terms', 'funding'],
        action: 'studio',
        ...(reason ? { reason } : {}),
      }),
    []
  );

  const syncBalances = useCallback(() => {
    void refreshSession().catch(() => { });
    void refreshCredits().catch(() => { });
  }, [refreshSession, refreshCredits]);

  // Keep selected concept aligned & auto-open 3-Concept Modal when fresh concepts arrive
  useEffect(() => {
    if (!hasPendingConcepts) {
      if (wip?.concepts?.approvedId || hasPlan) {
        setConceptsModalOpen(false);
      }
      return;
    }
    const idsKey = conceptOptions.map((c) => c.id).join('|');
    setSelectedConceptId((prev) => {
      if (prev && conceptOptions.some((c) => c.id === prev)) return prev;
      return wip?.concepts?.selectedId && conceptOptions.some((c) => c.id === wip.concepts?.selectedId)
        ? wip.concepts.selectedId
        : conceptOptions[0]?.id ?? null;
    });
    if (conceptsAutoOpenedRef.current !== idsKey) {
      conceptsAutoOpenedRef.current = idsKey;
      setConceptsModalOpen(true);
    }
  }, [hasPendingConcepts, conceptOptions, wip?.concepts?.selectedId, wip?.concepts?.approvedId, hasPlan]);

  // Auto-open Sketch Selection Modal right after storyboard creation when sketchPromptPending is set
  useEffect(() => {
    if (!wip?.sketchPromptPending || !hasPlan) return;
    if (sketchAutoOpenedRevRef.current === wip.rev) return;
    const est = estimateSketchChoice(wip.plan);
    if (est.unsketchedCount <= 0) return;
    sketchAutoOpenedRevRef.current = wip.rev;
    setSketchChoiceMode('half');
    setSketchModalOpen(true);
  }, [wip?.sketchPromptPending, wip?.rev, wip?.plan, hasPlan]);

  const busyShotIds = useMemo<Set<string>>(() => {
    const busy = new Set<string>();
    for (const sh of shots) {
      if (sh.status === 'queued' || sh.status === 'rendering' || sh.status === 'checking') {
        busy.add(sh.id);
      }
    }
    for (const op of runningOps) {
      if (op.type === 'render' || op.type === 'edit') {
        for (const tid of op.targetIds ?? []) busy.add(tid);
      }
    }
    return busy;
  }, [shots, runningOps]);

  const readyCount = useMemo(() => shots.filter((s) => Boolean(s.clipUrl)).length, [shots]);
  const failedCount = useMemo(() => shots.filter((s) => s.status === 'failed').length, [shots]);
  const sketchedCount = useMemo(() => shots.filter((s) => Boolean(s.startFrame?.url)).length, [shots]);
  const sketchEstimate = useMemo(() => estimateSketchChoice(wip?.plan ?? null), [wip?.plan]);
  const unsketchedCount = sketchEstimate.unsketchedCount;
  const targetQuality = wip?.quality ?? '720p';
  const renderBatchShots = useMemo(() => {
    const needsRender = (s: Shot) =>
      !s.approved &&
      (!s.clipUrl || s.status !== 'ready' || s.resolution !== targetQuality) &&
      !busyShotIds.has(s.id);
    return readyCount > 0 && shots.some(needsRender)
      ? shots.filter(needsRender)
      : shots.filter((s) => !s.approved && !busyShotIds.has(s.id));
  }, [shots, readyCount, targetQuality, busyShotIds]);
  const renderBatchCr = useMemo(() => estimateShotsCr(renderBatchShots), [renderBatchShots]);
  const selectedShotCr = useMemo(
    () => (selectedShot ? estimateDurationCr(Math.max(0.4, selectedShot.endSec - selectedShot.startSec)) : 0),
    [selectedShot]
  );
  const remainingRenderCount = useMemo(
    () =>
      shots.filter(
        (s) =>
          !s.approved &&
          (!s.clipUrl || s.status !== 'ready' || s.resolution !== targetQuality) &&
          !busyShotIds.has(s.id)
      ).length,
    [shots, targetQuality, busyShotIds]
  );
  const allShotsReady = shots.length > 0 && readyCount === shots.length;
  const hasAssembledMaster = Boolean(wip?.previewUrl);
  const isAssemblyStale = Boolean(wip?.previewUrl && wip?.assemblyStale);
  const downloadableUrl = wip?.previewUrl || (!hasPlan ? song.video : null) || null;

  const masterVideoUrl = useMemo<string | null>(() => {
    if (!isRendering && !isAssembling && wip?.previewUrl && !wip?.assemblyStale) return wip.previewUrl;
    if (!hasPlan && song.video) return song.video;
    return null;
  }, [isRendering, isAssembling, wip?.previewUrl, wip?.assemblyStale, hasPlan, song.video]);

  const timelineSlots = useMemo<TimelineSlot[]>(
    () =>
      shots.map((s) => ({
        id: s.id,
        sectionId: s.sectionId,
        startSec: s.startSec,
        endSec: s.endSec,
        clipUrl: s.clipUrl ?? null,
        trimInSec: s.chainedFromPrev ? 0 : (s.trimInSec ?? 0),
        syncNudgeMs: s.chainedFromPrev ? 0 : (s.syncNudgeMs ?? 0),
        startFrameUrl: s.startFrame?.url ?? null,
        status: s.status,
        transition: s.transition,
        chainedFromPrev: s.chainedFromPrev,
        lipSync: s.lipSync,
      })),
    [shots]
  );

  const stageShot = useMemo<Shot | null>(() => {
    if (playing && stageView === 'full' && deckVisual.activeShotId) {
      return shots.find((s) => s.id === deckVisual.activeShotId) ?? selectedShot;
    }
    return selectedShot;
  }, [playing, stageView, deckVisual.activeShotId, shots, selectedShot]);

  const stageSection = useMemo<Section | null>(() => {
    if (stageShot) {
      return sections.find((s) => s.id === stageShot.sectionId) ?? selectedSection;
    }
    return selectedSection;
  }, [stageShot, sections, selectedSection]);

  const hasExpandableVisual = Boolean(masterVideoUrl || readyCount > 0 || stageShot?.startFrame?.url);

  // Live elapsed timer while any operation is running
  useEffect(() => {
    if (!hasRunningPipeline) return;
    setElapsedSec(0);
    const t0 = Date.now();
    const id = window.setInterval(() => {
      setElapsedSec(Math.floor((Date.now() - t0) / 1000));
    }, 500);
    return () => window.clearInterval(id);
  }, [hasRunningPipeline]);

  const upsertStep = useCallback((step: ActivityStep) => {
    let normalized = step;
    if (step.id.startsWith('qa-repair-')) {
      if (step.status === 'done') repairCountsRef.current.qa += 1;
      const n = Math.max(1, repairCountsRef.current.qa);
      normalized = {
        id: 'qa-repairs',
        label: step.status === 'running' ? 'Refining take' : `Refined ${n} take${n === 1 ? '' : 's'}`,
        detail: step.status === 'running' ? step.label : step.detail,
        status: step.status,
      };
    } else if (step.id.startsWith('repair-')) {
      if (step.status === 'done') repairCountsRef.current.render += 1;
      const n = Math.max(1, repairCountsRef.current.render);
      normalized = {
        id: 'render-repairs',
        label: step.status === 'running' ? 'Adjusting scene' : `Adjusted ${n} scene${n === 1 ? '' : 's'}`,
        detail: step.status === 'running' ? step.label : step.detail,
        status: step.status,
      };
    }

    setSteps((prev) => {
      const cleaned = prev.filter((item) => item.id !== 'init' || normalized.id === 'init');
      const idx = cleaned.findIndex((item) => item.id === normalized.id);
      let next: ActivityStep[];
      if (idx >= 0) {
        next = [...cleaned];
        next[idx] = { ...next[idx], ...normalized };
      } else {
        next = [...cleaned, normalized];
      }
      if (next.length > 24) {
        const running = next.filter((s) => s.status === 'running');
        const settled = next.filter((s) => s.status !== 'running');
        const keepSettled = Math.max(0, 24 - running.length);
        next = [...settled.slice(-keepSettled), ...running].slice(-24);
      }
      return next;
    });
  }, []);

  const reconcileDisconnectedStream = useCallback(
    async (
      songId: string,
      serverJobId: () => string | undefined,
      onEvent: (ev: StreamEvent) => void,
      isSettled: () => boolean,
      signal: AbortSignal
    ): Promise<void> => {
      const waitBackoff = (attempt: number) =>
        new Promise<void>((resolve) => {
          if (signal.aborted) {
            resolve();
            return;
          }
          const delayMs = Math.min(3000, 500 * 2 ** attempt);
          const onAbort = () => {
            window.clearTimeout(timer);
            resolve();
          };
          const timer = window.setTimeout(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
          }, delayMs);
          signal.addEventListener('abort', onAbort, { once: true });
        });

      for (let attempt = 0; attempt < 6; attempt++) {
        if (signal.aborted || isSettled()) return;
        const bundle = await loadProject(songId).catch(() => null);
        if (signal.aborted || isSettled()) return;
        if (!bundle) {
          await waitBackoff(attempt);
          continue;
        }
        setSong(bundle.song);
        applyWip(bundle.wip);
        const targetId = serverJobId();
        const jobs = Array.isArray(bundle.wip.jobs) ? bundle.wip.jobs : [];
        const matched = targetId
          ? jobs.find((j) => j.id === targetId)
          : jobs.find((j) => j.status === 'running');
        const freshRunning =
          matched?.status === 'running' &&
          Date.now() - (matched.updatedAt || matched.startedAt || 0) < 10 * 60_000;
        if (freshRunning) {
          const t0 = Date.now();
          await attachJobStream(songId, onEvent, signal).catch(() => { });
          if (signal.aborted || isSettled()) return;
          if (Date.now() - t0 < 1500) {
            await waitBackoff(attempt);
          }
          continue;
        }
        if (matched?.status === 'cancelled') {
          onEvent({ type: 'cancelled', jobId: matched.id, wip: bundle.wip });
          return;
        }
        if (matched?.status === 'error') {
          onEvent({
            type: 'error',
            jobId: matched.id,
            message: matched.detail || bundle.wip.error || 'Operation failed. Please retry.',
            wip: bundle.wip,
          });
          return;
        }
        if (matched?.status === 'done') {
          onEvent({ type: 'done', jobId: matched.id, wip: bundle.wip, video: bundle.song.video ?? undefined });
          return;
        }
        if (attempt < 3) {
          await waitBackoff(attempt);
          continue;
        }
        if (bundle.wip.error) {
          onEvent({ type: 'error', message: bundle.wip.error, wip: bundle.wip });
        } else {
          onEvent({ type: 'error', message: 'Connection interrupted. Please retry.', wip: bundle.wip });
        }
        return;
      }
      if (!signal.aborted && !isSettled()) {
        onEvent({ type: 'error', message: 'Connection interrupted. Please retry.' });
      }
    },
    [applyWip]
  );

  // Hydrate song, musical score, and draft project (non-blocking 0ms open; auto-reattach if any background jobs are actively running)
  useEffect(() => {
    let active = true;
    const stemAbort = new AbortController();
    const cached = readCachedVideoBundle(initialSong.id);
    latestRevRef.current = cached?.wip?.rev ?? -1;
    setSong(initialSong);
    setScore(cached?.score ?? null);
    const initialWip = cached?.wip ?? createClientIdleWip(initialSong.id);
    wipRef.current = initialWip;
    setWip(initialWip);
    setLoadError(null);
    setDismissedWipError(null);
    const cachedFirstSec = cached?.wip?.plan?.sections?.[0];
    setSelectedSectionId(cachedFirstSec?.id ?? null);
    setSelectedShotId(cachedFirstSec?.shots?.[0]?.id ?? null);
    setOps([]);
    setSteps([]);

    loadProject(initialSong.id)
      .then((bundle) => {
        if (!active) return;
        setSong(bundle.song);
        setScore(bundle.score);
        applyWip(bundle.wip);
        const firstSec = bundle.wip.plan?.sections?.[0];
        if (firstSec) {
          setSelectedSectionId((prev) => prev ?? firstSec.id);
          if (firstSec.shots?.[0]) setSelectedShotId((prev) => prev ?? firstSec.shots[0].id);
        }
        if ((bundle.wip.previewUrl && !bundle.wip.assemblyStale) || bundle.song.video) {
          setStageView('full');
        }

        const hasStems = Boolean(bundle.score.stems && Object.keys(bundle.score.stems).length > 0);
        if (!hasStems && bundle.song.url) {
          void ensureSongStemsInBackground(
            bundle.song,
            bundle.song.creator,
            () => {
              if (!active) return;
              void loadProject(initialSong.id)
                .then((refreshed) => {
                  if (!active) return;
                  setScore(refreshed.score);
                })
                .catch(() => { });
            },
            stemAbort.signal
          );
        }

        // Seamless reload recovery: re-attach to ALL active server-side jobs without restarting or aborting
        const freshRunning = (Array.isArray(bundle.wip.jobs) ? bundle.wip.jobs : []).filter(
          (j) => j.status === 'running' && Date.now() - (j.updatedAt || j.startedAt || 0) < 10 * 60_000
        );
        if (freshRunning.length > 0) {
          repairCountsRef.current = { qa: 0, render: 0 };
          for (const liveJob of freshRunning) {
            upsertOp(liveJob.id, {
              serverJobId: liveJob.id,
              type: liveJob.type,
              label: liveJob.label || `Resuming ${liveJob.type}`,
              detail: liveJob.detail,
              status: 'running',
              targetIds: liveJob.targetIds,
              startedAt: liveJob.startedAt,
            });
          }
          const resumeKey = `resume-${Date.now()}`;
          const ac = new AbortController();
          opControllersRef.current.set(resumeKey, ac);
          const onResumeEvent = (ev: StreamEvent) => {
            if (!active || ac.signal.aborted) return;
            if (ev.wip) {
              applyWip(ev.wip);
              for (const j of ev.wip.jobs ?? []) {
                if (j.status === 'running' || freshRunning.some((f) => f.id === j.id)) {
                  upsertOp(j.id, {
                    serverJobId: j.id,
                    type: j.type,
                    label: j.label,
                    detail: j.detail,
                    status: j.status === 'running' ? 'running' : j.status === 'done' ? 'done' : 'error',
                    targetIds: j.targetIds,
                    startedAt: j.startedAt,
                  });
                }
              }
            }
            if (ev.type === 'sketch' && ev.shotId) {
              if (ev.url) applyShotSketch(ev.shotId, ev.url);
              setSketchingIds((prev) => prev.filter((id) => id !== ev.shotId));
            }
            if (ev.type === 'step' && ev.stepId && ev.label) {
              upsertStep({
                id: ev.stepId,
                label: ev.label,
                detail: ev.detail,
                status: ev.status === 'done' || ev.status === 'error' ? ev.status : 'running',
              });
            } else if (ev.type === 'thought' && ev.text) {
              setThoughtStream((prev) => (prev + ev.text).slice(-1400));
            } else if (ev.type === 'error' && ev.message) {
              toast.error(ev.message);
            }
            if (ev.type === 'payment' || ev.type === 'done' || ev.type === 'cancelled' || ev.type === 'error') {
              syncBalances();
            }
          };
          void attachJobStream(initialSong.id, onResumeEvent, ac.signal)
            .catch(() => { })
            .finally(() => {
              opControllersRef.current.delete(resumeKey);
              if (active) {
                syncBalances();
                void loadProject(initialSong.id)
                  .then((latest) => {
                    if (!active) return;
                    applyWip(latest.wip);
                    setOps((prev) =>
                      prev.map((o) => {
                        const match = latest.wip.jobs?.find((j) => j.id === (o.serverJobId ?? o.id));
                        if (!match) return o.status === 'running' ? { ...o, status: 'done' } : o;
                        return {
                          ...o,
                          detail: match.detail,
                          status: match.status === 'running' ? 'running' : match.status === 'done' ? 'done' : 'error',
                        };
                      })
                    );
                  })
                  .catch(() => { });
              }
            });
        }
      })
      .catch((err: any) => {
        if (!active) return;
        setLoadError(err?.message || 'Could not load video project');
      });

    return () => {
      active = false;
      stemAbort.abort();
      for (const ac of opControllersRef.current.values()) ac.abort();
      opControllersRef.current.clear();
    };
  }, [initialSong.id, reloadToken, applyWip, upsertOp, upsertStep]);

  // Keep selectedSection & selectedShot valid when plan updates
  useEffect(() => {
    if (!sections.length) return;
    if (!selectedSectionId || !sections.some((s) => s.id === selectedSectionId)) {
      setSelectedSectionId(sections[0].id);
    }
  }, [sections, selectedSectionId]);

  useEffect(() => {
    if (!shots.length) return;
    if (!selectedShotId || !shots.some((s) => s.id === selectedShotId)) {
      setSelectedShotId(shots[0].id);
    }
  }, [shots, selectedShotId]);

  // Reset storyboard & filmstrip pagination when section changes
  useEffect(() => {
    setStoryboardPage(0);
    setFilmstripPage(0);
  }, [selectedSection?.id]);

  const durationSecRef = useRef(durationSec);
  durationSecRef.current = durationSec;

  // Isolated Deck double-buffered audio/video synchronizer (stable across score.durationSec hydration)
  useEffect(() => {
    if (!song.url) return;
    const deck = new Deck(
      song.url,
      (t, isNowPlaying) => {
        timeSecRef.current = t;
        setPlaying(isNowPlaying);
        const dur = durationSecRef.current;
        if (dur > 0) {
          const pct = `${Math.max(0, Math.min(100, (t / dur) * 100))}%`;
          if (playheadRef.current) playheadRef.current.style.left = pct;
          if (railPlayheadRef.current) railPlayheadRef.current.style.left = pct;
          if (cinemaPlayheadRef.current) cinemaPlayheadRef.current.style.left = pct;
        }
        const now = performance.now();
        if (now - lastUiTimeRef.current >= 90 || !isNowPlaying) {
          lastUiTimeRef.current = now;
          setDisplayTime(t);
        }
      },
      (visual) => {
        setDeckVisual(visual);
      }
    );
    deckRef.current = deck;
    return () => {
      deck.dispose();
      deckRef.current = null;
    };
  }, [song.url]);

  // Keep Deck loop flag synced whenever song URL or loop preference changes
  useEffect(() => {
    deckRef.current?.setLoop(loop);
  }, [song.url, loop]);

  // Keep Deck source updated live as clips stream in (never interrupts audio playback!)
  useEffect(() => {
    const deck = deckRef.current;
    if (!deck) return;
    const useMaster = stageView === 'full' && Boolean(masterVideoUrl);
    deck.setSource({
      mode: useMaster ? 'master' : 'timeline',
      masterUrl: masterVideoUrl,
      timeline: timelineSlots,
      lockedShotId: stageView === 'shot' ? (selectedShot?.id ?? null) : null,
    });
  }, [song.url, stageView, masterVideoUrl, timelineSlots, selectedShot?.id]);

  // Reset dismissed error when server error changes
  useEffect(() => {
    if (!wip?.error) {
      setDismissedWipError(null);
    } else if (dismissedWipError && wip.error !== dismissedWipError) {
      setDismissedWipError(null);
    }
  }, [wip?.error, dismissedWipError]);

  const focusPane = useCallback((pane: MobilePane) => {
    setMobilePane(pane);
    if (pane === 'player' || pane === 'storyboard') {
      setCenterView(pane);
    } else {
      setRailTab(pane);
    }
  }, []);

  // Bind active double-buffered <video> pair (Cinema dialog takes priority when open; unbind when offscreen on mobile/tablet)
  const hasWip = Boolean(wip);
  useEffect(() => {
    const deck = deckRef.current;
    if (!deck) return;
    const playerVisible = centerView === 'player' && (!isTabletViewport || mobilePane === 'player');
    if (cinemaOpen) {
      deck.bindSlots(cinemaSlotARef.current, cinemaSlotBRef.current);
    } else if (playerVisible) {
      deck.bindSlots(slotARef.current, slotBRef.current);
    } else {
      deck.bindSlots(null, null);
    }
  }, [song.url, cinemaOpen, centerView, isTabletViewport, mobilePane, loadError, hasPlan, hasWip]);

  // Sync timeline playhead indicators whenever duration hydrates or the all-scenes rail mounts
  useEffect(() => {
    if (durationSec <= 0) return;
    const pct = `${Math.max(0, Math.min(100, (timeSecRef.current / durationSec) * 100))}%`;
    if (playheadRef.current) playheadRef.current.style.left = pct;
    if (railPlayheadRef.current) railPlayheadRef.current.style.left = pct;
    if (cinemaPlayheadRef.current) cinemaPlayheadRef.current.style.left = pct;
  }, [durationSec, hasPlan, centerView, mobilePane, cinemaOpen]);

  // Auto-follow active section & shot during live playback (without clobbering Edit Shot inputs)
  useEffect(() => {
    if (!playing || stageView !== 'full') return;
    if (deckVisual.activeSectionId) {
      setSelectedSectionId((prev) => (prev === deckVisual.activeSectionId ? prev : deckVisual.activeSectionId));
    }
    if (deckVisual.activeShotId && railTab !== 'shot') {
      setSelectedShotId((prev) => (prev === deckVisual.activeShotId ? prev : deckVisual.activeShotId));
    }
  }, [playing, stageView, deckVisual.activeSectionId, deckVisual.activeShotId, railTab]);

  // Exit browser fullscreen if Cinema modal closes
  useEffect(() => {
    if (!cinemaOpen && document.fullscreenElement) {
      void document.exitFullscreen().catch(() => { });
    }
  }, [cinemaOpen]);

  // Smart Director chat scroll: stick to bottom ONLY when within 32px AND message count or streaming height grows; NEVER yank on railTab switch
  const handleChatScroll = useCallback(() => {
    const el = chatBodyRef.current;
    if (!el) return;
    chatScrollTopRef.current = el.scrollTop;
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distFromBottom <= 32;
    chatStickRef.current = nearBottom;
    setShowJumpLatest(!nearBottom && el.scrollHeight > el.clientHeight + 24);
  }, []);

  const jumpChatToLatest = useCallback(() => {
    const el = chatBodyRef.current;
    if (!el) return;
    chatStickRef.current = true;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    chatScrollTopRef.current = el.scrollHeight;
    setShowJumpLatest(false);
  }, []);

  useEffect(() => {
    const el = chatBodyRef.current;
    const content = chatContentRef.current;
    if (!el || railTab !== 'director') return;

    if (chatScrollTopRef.current !== null && !chatStickRef.current) {
      el.scrollTop = chatScrollTopRef.current;
    } else if (chatStickRef.current) {
      el.scrollTop = el.scrollHeight;
    }

    const distInit = el.scrollHeight - el.scrollTop - el.clientHeight;
    setShowJumpLatest(distInit > 32 && el.scrollHeight > el.clientHeight + 24);
    prevChatHeightRef.current = content?.scrollHeight ?? el.scrollHeight;

    if (!content || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      const nextHeight = content.scrollHeight;
      const grew = nextHeight > prevChatHeightRef.current + 1;
      prevChatHeightRef.current = nextHeight;
      if (grew && chatStickRef.current) {
        el.scrollTop = el.scrollHeight;
        chatScrollTopRef.current = el.scrollTop;
        setShowJumpLatest(false);
      } else {
        const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
        setShowJumpLatest(dist > 32 && el.scrollHeight > el.clientHeight + 24);
      }
    });
    ro.observe(content);
    return () => ro.disconnect();
  }, [railTab]);

  const messageCount = wip?.messages?.length ?? 0;
  useEffect(() => {
    const prev = prevMessageCountRef.current;
    prevMessageCountRef.current = messageCount;
    const el = chatBodyRef.current;
    if (!el || railTab !== 'director' || messageCount <= prev) return;
    if (chatStickRef.current) {
      el.scrollTop = el.scrollHeight;
      chatScrollTopRef.current = el.scrollTop;
      setShowJumpLatest(false);
    } else {
      setShowJumpLatest(true);
    }
  }, [messageCount, railTab]);

  useEffect(() => {
    const onFs = () => setIsNativeFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onFs);
    return () => document.removeEventListener('fullscreenchange', onFs);
  }, []);

  const toggleNativeFullscreen = useCallback(async () => {
    const el = cinemaShellRef.current;
    if (!el) return;
    try {
      if (!document.fullscreenElement) {
        await el.requestFullscreen();
      } else {
        await document.exitFullscreen();
      }
    } catch {
      // Browser declined fullscreen; cinema dialog still fills viewport
    }
  }, []);

  const togglePlay = useCallback(() => {
    const deck = deckRef.current;
    if (!deck) return;
    if (deck.isPlaying()) deck.pause();
    else void deck.play();
  }, []);

  const handleStop = useCallback(() => {
    const deck = deckRef.current;
    if (!deck) return;
    deck.stop();
    const t = deck.getTime();
    timeSecRef.current = t;
    setDisplayTime(t);
  }, []);

  const handleReturnToZero = useCallback(() => {
    const deck = deckRef.current;
    if (!deck) return;
    deck.seek(0);
    timeSecRef.current = 0;
    setDisplayTime(0);
    if (playheadRef.current) playheadRef.current.style.left = '0%';
    if (railPlayheadRef.current) railPlayheadRef.current.style.left = '0%';
    if (cinemaPlayheadRef.current) cinemaPlayheadRef.current.style.left = '0%';
  }, []);

  const handleToggleLoop = useCallback(() => {
    setLoop((prev) => {
      const next = !prev;
      deckRef.current?.setLoop(next);
      return next;
    });
  }, []);

  const seekTo = useCallback(
    (sec: number) => {
      const deck = deckRef.current;
      if (!deck) return;
      const clamped = Math.max(0, Math.min(durationSec || sec, sec));
      deck.seek(clamped);
      timeSecRef.current = clamped;
      setDisplayTime(clamped);
      if (durationSec > 0) {
        const pct = `${(clamped / durationSec) * 100}%`;
        if (playheadRef.current) playheadRef.current.style.left = pct;
        if (railPlayheadRef.current) railPlayheadRef.current.style.left = pct;
        if (cinemaPlayheadRef.current) cinemaPlayheadRef.current.style.left = pct;
      }
    },
    [durationSec]
  );

  const selectSection = useCallback(
    (sec: Section, jumpAudio = true) => {
      setSelectedSectionId(sec.id);
      if (sec.shots[0]) setSelectedShotId(sec.shots[0].id);
      if (jumpAudio) seekTo(sec.startSec);
    },
    [seekTo]
  );

  const selectShot = useCallback(
    (shot: Shot, openInspector = false) => {
      setSelectedSectionId(shot.sectionId);
      setSelectedShotId(shot.id);
      seekTo(shot.startSec);
      if (openInspector) {
        focusPane('shot');
      }
    },
    [seekTo, focusPane]
  );

  const flushPendingShotPatches = useCallback(async (shotId?: string) => {
    if (shotId) {
      const pending = pendingShotPatchesRef.current.get(shotId);
      if (pending) await pending;
      return;
    }
    const allPending = Array.from(pendingShotPatchesRef.current.values());
    if (allPending.length > 0) {
      await Promise.allSettled(allPending);
    }
  }, []);

  const handleShotPatch = useCallback(
    (shotId: string, patch: Parameters<typeof updateShot>[2]): Promise<void> => {
      const prev = pendingShotPatchesRef.current.get(shotId) ?? Promise.resolve();
      const nextTask = prev
        .catch(() => { })
        .then(async () => {
          try {
            const next = await updateShot(song.id, shotId, patch);
            applyWip(next);
          } catch (err: any) {
            toast.error(err?.message || 'Could not save shot');
          }
        });
      const tail = nextTask.finally(() => {
        if (pendingShotPatchesRef.current.get(shotId) === tail) {
          pendingShotPatchesRef.current.delete(shotId);
        }
      });
      pendingShotPatchesRef.current.set(shotId, tail);
      return tail;
    },
    [song.id, applyWip]
  );

  const handleSplitShot = useCallback(
    (shot: Shot) => {
      if (busyShotIds.has(shot.id)) return;
      const dur = shot.endSec - shot.startSec;
      if (dur < 1.7) {
        toast.info('Shot is too short to split');
        return;
      }
      const playhead = timeSecRef.current;
      const inBounds = playhead > shot.startSec + 0.8 && playhead < shot.endSec - 0.8;
      const splitAtSec = inBounds ? playhead : (shot.startSec + shot.endSec) / 2;
      void handleShotPatch(shot.id, { splitAtSec });
    },
    [handleShotPatch, busyShotIds]
  );

  // NLE Keyboard Shortcuts: Space, 0, L, F, ArrowLeft/ArrowRight, S, Esc, ?
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) return;
      if (target?.closest('[role="menu"], [role="listbox"], [data-guide-navigation]')) return;

      const hasBlockingModal = Array.from(
        document.querySelectorAll('.modal-overlay:not([aria-hidden="true"])')
      ).some((el) => !el.querySelector('.video-cinema-modal'));
      if (hasBlockingModal) return;

      if (e.key === '?' && !cinemaOpen) {
        e.preventDefault();
        setShortcutsOpen((prev) => !prev);
      } else if (e.code === 'Space') {
        if (tag === 'A' || target?.getAttribute('role') === 'tab') return;
        e.preventDefault();
        togglePlay();
      } else if (e.code === 'Digit0' && !e.shiftKey) {
        e.preventDefault();
        handleReturnToZero();
      } else if (e.code === 'KeyL') {
        e.preventDefault();
        handleToggleLoop();
      } else if (e.code === 'KeyF') {
        if (cinemaOpen) {
          e.preventDefault();
          void toggleNativeFullscreen();
        } else if (hasExpandableVisual) {
          e.preventDefault();
          setCinemaOpen(true);
        }
      } else if (e.code === 'ArrowLeft' && shots.length > 0 && selectedShot) {
        if (target?.getAttribute('role') === 'slider') return;
        e.preventDefault();
        const idx = shots.findIndex((s) => s.id === selectedShot.id);
        if (idx > 0) selectShot(shots[idx - 1]);
      } else if (e.code === 'ArrowRight' && shots.length > 0 && selectedShot) {
        if (target?.getAttribute('role') === 'slider') return;
        e.preventDefault();
        const idx = shots.findIndex((s) => s.id === selectedShot.id);
        if (idx >= 0 && idx + 1 < shots.length) selectShot(shots[idx + 1]);
      } else if (
        e.code === 'KeyS' &&
        !cinemaOpen &&
        selectedShot &&
        !busyShotIds.has(selectedShot.id) &&
        !isPlanningFresh
      ) {
        e.preventDefault();
        handleSplitShot(selectedShot);
      } else if (e.key === 'Escape' && !cinemaOpen && frameEditTarget) {
        e.preventDefault();
        setFrameEditTarget(null);
        setFrameEditInput('');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    cinemaOpen,
    hasExpandableVisual,
    frameEditTarget,
    togglePlay,
    handleReturnToZero,
    handleToggleLoop,
    toggleNativeFullscreen,
    shots,
    selectedShot,
    selectShot,
    busyShotIds,
    isPlanningFresh,
    handleSplitShot,
  ]);

  const scrubFromClientX = useCallback(
    (clientX: number, el: HTMLDivElement | null) => {
      if (!el || durationSec <= 0) return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0) return;
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      const sec = ratio * durationSec;
      seekTo(sec);
      const matchingSec = sections.find((s) => sec >= s.startSec && sec < s.endSec);
      if (matchingSec) {
        setSelectedSectionId(matchingSec.id);
        const matchingShot = matchingSec.shots.find((sh) => sec >= sh.startSec && sec < sh.endSec);
        if (matchingShot) setSelectedShotId(matchingShot.id);
      }
    },
    [durationSec, seekTo, sections]
  );

  const handleScrubPointerDown = (
    e: React.PointerEvent<HTMLDivElement>,
    ref: React.RefObject<HTMLDivElement | null>
  ) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    scrubPointerRef.current = { active: true, pointerId: e.pointerId };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore if capture unsupported
    }
    scrubFromClientX(e.clientX, ref.current);
  };

  const handleScrubPointerMove = (
    e: React.PointerEvent<HTMLDivElement>,
    ref: React.RefObject<HTMLDivElement | null>
  ) => {
    if (!scrubPointerRef.current.active || scrubPointerRef.current.pointerId !== e.pointerId) return;
    scrubFromClientX(e.clientX, ref.current);
  };

  const handleScrubPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (scrubPointerRef.current.pointerId !== e.pointerId) return;
    scrubPointerRef.current = { active: false, pointerId: null };
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore
    }
  };

  const handleScrubKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (durationSec <= 0) return;
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      seekTo(Math.max(0, timeSecRef.current - 1));
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      seekTo(Math.min(durationSec, timeSecRef.current + 1));
    } else if (e.key === 'Home') {
      e.preventDefault();
      seekTo(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      seekTo(durationSec);
    }
  };

  const handleStartConcepts = async (overrideInstruction?: string, retry = false) => {
    if (isConcepting || isPlanningFresh) return;
    if (!await ensureFunded('Add credits or start a session to propose visual concepts (5 CR)')) return;
    const text = (overrideInstruction ?? chatInput).trim();
    const opId = `op-concepts-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const opLabel = 'Designing 3 concepts';

    setChatInput('');
    upsertOp(opId, { type: 'concepts', label: opLabel, status: 'running' });
    setSteps([{ id: 'init', label: 'Designing 3 visual concepts', status: 'running' }]);
    setThoughtStream('');
    focusPane('director');

    const ac = new AbortController();
    opControllersRef.current.set(opId, ac);

    let serverJobId: string | undefined;
    let settled = false;
    const onConceptEvent = (ev: StreamEvent) => {
      if (ac.signal.aborted) return;
      if (ev.jobId && !serverJobId) {
        serverJobId = ev.jobId;
        upsertOp(opId, { type: 'concepts', label: opLabel, serverJobId });
      }
      if (ev.wip) applyWip(ev.wip);
      if (ev.type === 'step' && ev.stepId && ev.label) {
        upsertStep({
          id: ev.stepId,
          label: ev.label,
          detail: ev.detail,
          status: ev.status === 'done' || ev.status === 'error' ? ev.status : 'running',
        });
        upsertOp(opId, { type: 'concepts', label: opLabel, detail: ev.detail || ev.label });
      } else if (ev.type === 'thought' && ev.text) {
        setThoughtStream((prev) => (prev + ev.text).slice(-1400));
      } else if (ev.type === 'done') {
        settled = true;
        upsertOp(opId, { type: 'concepts', label: opLabel, detail: 'Ready', status: 'done' });
        setSteps((prev) => prev.map((st) => (st.status === 'running' ? { ...st, status: 'done' } : st)));
        setConceptsModalOpen(true);
      } else if (ev.type === 'cancelled') {
        settled = true;
        upsertOp(opId, { type: 'concepts', label: opLabel, detail: 'Stopped', status: 'error' });
      } else if (ev.type === 'error' && ev.message) {
        settled = true;
        upsertOp(opId, { type: 'concepts', label: opLabel, detail: ev.message, status: 'error' });
        toast.error(ev.message);
      }
    };

    try {
      await runConcepts(
        {
          songId: song.id,
          instruction: text || undefined,
          quality: wip?.quality ?? '720p',
        },
        onConceptEvent,
        ac.signal
      );
      if (!settled && !ac.signal.aborted) {
        await reconcileDisconnectedStream(song.id, () => serverJobId, onConceptEvent, () => settled, ac.signal);
      }
    } catch (err: any) {
      if (err instanceof PaymentRequiredError && !retry) {
        upsertOp(opId, { type: 'concepts', label: opLabel, status: 'error' });
        const ready = await openGate({
          steps: ['terms', 'funding'],
          action: 'studio',
          reason: 'Add credits or start a session to propose concepts (5 CR)',
          force: true,
        });
        if (ready) void handleStartConcepts(text, true);
        return;
      }
      if (err?.name !== 'AbortError' && !ac.signal.aborted) {
        upsertOp(opId, { type: 'concepts', label: opLabel, detail: err?.message, status: 'error' });
        toast.error(err?.message || 'Could not generate concepts');
      }
    } finally {
      opControllersRef.current.delete(opId);
      syncBalances();
      if (!settled) {
        upsertOp(opId, { type: 'concepts', label: opLabel, status: ac.signal.aborted ? 'error' : 'done' });
      }
    }
  };

  const handleConceptIterate = async (
    targetScope: 'single' | 'all' = conceptEditScope,
    overrideInstruction?: string,
    retry = false
  ) => {
    if (isConcepting || busyApprovingConcept) return;
    const text = (overrideInstruction ?? conceptFollowUp).trim();
    if (!text) {
      toast.info('Describe what you want to adjust');
      return;
    }
    const targetConceptId = selectedConceptId ?? conceptOptions[0]?.id;
    if (targetScope === 'single' && !targetConceptId) return;

    const board = wip?.concepts;
    const freeLeft = Math.max(0, (board?.maxFreeEdits ?? 3) - (board?.editsUsed ?? 0));
    const paidCost = targetScope === 'all' ? VIDEO_COSTS.conceptsAll : VIDEO_COSTS.conceptsSingle;
    if (freeLeft === 0) {
      if (!await ensureFunded(`Free concept edits used — this follow-up costs ${formatCr(paidCost)}`)) return;
    }

    const opId = `op-concept-edit-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const opLabel = targetScope === 'all' ? 'Regenerating 3 concepts' : 'Refining concept';
    setConceptFollowUp('');
    upsertOp(opId, { type: 'concepts', label: opLabel, status: 'running' });
    setSteps([{ id: 'init', label: opLabel, status: 'running' }]);

    const ac = new AbortController();
    opControllersRef.current.set(opId, ac);
    let serverJobId: string | undefined;
    let settled = false;

    const onEvent = (ev: StreamEvent) => {
      if (ac.signal.aborted) return;
      if (ev.jobId && !serverJobId) {
        serverJobId = ev.jobId;
        upsertOp(opId, { type: 'concepts', label: opLabel, serverJobId });
      }
      if (ev.wip) applyWip(ev.wip);
      if (ev.type === 'step' && ev.stepId && ev.label) {
        upsertStep({
          id: ev.stepId,
          label: ev.label,
          detail: ev.detail,
          status: ev.status === 'done' || ev.status === 'error' ? ev.status : 'running',
        });
        upsertOp(opId, { type: 'concepts', label: opLabel, detail: ev.detail || ev.label });
      } else if (ev.type === 'done') {
        settled = true;
        upsertOp(opId, { type: 'concepts', label: opLabel, detail: 'Ready', status: 'done' });
        setSteps((prev) => prev.map((st) => (st.status === 'running' ? { ...st, status: 'done' } : st)));
        toast.success(targetScope === 'all' ? 'Concepts refreshed' : 'Concept updated');
      } else if (ev.type === 'cancelled') {
        settled = true;
        upsertOp(opId, { type: 'concepts', label: opLabel, detail: 'Stopped', status: 'error' });
      } else if (ev.type === 'error' && ev.message) {
        settled = true;
        upsertOp(opId, { type: 'concepts', label: opLabel, detail: ev.message, status: 'error' });
        toast.error(ev.message);
      }
    };

    try {
      if (targetScope === 'all') {
        await runConceptsAll(
          { songId: song.id, instruction: text, quality: wip?.quality ?? '720p' },
          onEvent,
          ac.signal
        );
      } else {
        await runConceptSingle(
          { songId: song.id, conceptId: targetConceptId!, instruction: text },
          onEvent,
          ac.signal
        );
      }
      if (!settled && !ac.signal.aborted) {
        await reconcileDisconnectedStream(song.id, () => serverJobId, onEvent, () => settled, ac.signal);
      }
    } catch (err: any) {
      if (err instanceof PaymentRequiredError && !retry) {
        upsertOp(opId, { type: 'concepts', label: opLabel, status: 'error' });
        const ready = await openGate({
          steps: ['terms', 'funding'],
          action: 'studio',
          reason: `Add credits or start a session (${formatCr(paidCost)})`,
          force: true,
        });
        if (ready) void handleConceptIterate(targetScope, text, true);
        return;
      }
      if (err?.name !== 'AbortError' && !ac.signal.aborted) {
        upsertOp(opId, { type: 'concepts', label: opLabel, detail: err?.message, status: 'error' });
        toast.error(err?.message || 'Could not update concept');
      }
    } finally {
      opControllersRef.current.delete(opId);
      syncBalances();
      if (!settled) {
        upsertOp(opId, { type: 'concepts', label: opLabel, status: ac.signal.aborted ? 'error' : 'done' });
      }
    }
  };

  const handleApproveAndBuildStoryboard = async (conceptId?: string) => {
    const chosenId = conceptId ?? selectedConceptId ?? conceptOptions[0]?.id;
    if (!chosenId || busyApprovingConcept || isConcepting) return;
    if (!await ensureFunded(`Add credits or start a session to build storyboard (${formatCr(VIDEO_COSTS.storyboard)})`)) {
      return;
    }
    setBusyApprovingConcept(true);
    try {
      const approvedWip = await approveConcept(song.id, chosenId);
      applyWip(approvedWip);
      setConceptsModalOpen(false);
      await handlePlanSubmit('', undefined, undefined, { forceStoryboard: true });
    } catch (err: any) {
      toast.error(err?.message || 'Could not approve concept');
    } finally {
      setBusyApprovingConcept(false);
    }
  };

  const handlePlanSubmit = async (
    overrideInstruction?: string,
    overrideScope?: Scope,
    overrideSectionId?: string,
    opts?: { forceStoryboard?: boolean; retry?: boolean }
  ) => {
    if (isPlanningFresh) return;
    const text = (overrideInstruction ?? chatInput).trim();

    if (!opts?.forceStoryboard && !hasPlan) {
      if (hasPendingConcepts) {
        if (text) {
          void handleConceptIterate(conceptEditScope, text);
          setChatInput('');
        } else {
          setConceptsModalOpen(true);
        }
        return;
      }
      if (!wip?.concepts?.approvedId) {
        await handleStartConcepts(text);
        return;
      }
    }

    const activeScope = overrideScope ?? scope;
    const secId = overrideSectionId ?? (activeScope === 'section' ? selectedSection?.id : undefined);
    const shId = activeScope === 'shot' ? selectedShot?.id : undefined;

    if (hasPlan && !text && !overrideScope && !overrideSectionId) {
      toast.info('Type an instruction for the Director first');
      return;
    }

    if (!await ensureFunded(`Add credits or start a session for storyboard (${formatCr(VIDEO_COSTS.storyboard)})`)) {
      return;
    }

    const opId = `op-plan-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const opLabel = shId
      ? `Revising ${shId.toUpperCase()}`
      : secId
        ? `Revising ${sections.find((s) => s.id === secId)?.label ?? 'section'}`
        : hasPlan
          ? 'Updating storyboard'
          : 'Building storyboard';

    setChatInput('');
    upsertOp(opId, { type: 'plan', label: opLabel, status: 'running', targetIds: shId ? [shId] : undefined });
    repairCountsRef.current = { qa: 0, render: 0 };
    if (!hasPlan) {
      setSteps([{ id: 'init', label: 'Building full storyboard', status: 'running' }]);
      setCompletedSectionIds([]);
    }
    setThoughtStream('');
    focusPane('director');

    const ac = new AbortController();
    opControllersRef.current.set(opId, ac);

    let serverJobId: string | undefined;
    let settled = false;
    const onPlanEvent = (ev: StreamEvent) => {
      if (ac.signal.aborted) return;
      if (ev.jobId && !serverJobId) {
        serverJobId = ev.jobId;
        upsertOp(opId, { type: 'plan', label: opLabel, serverJobId });
      }
      if (ev.wip) applyWip(ev.wip);
      if (ev.type === 'sketch' && ev.shotId) {
        if (ev.url) applyShotSketch(ev.shotId, ev.url);
        setSketchingIds((prev) => prev.filter((id) => id !== ev.shotId));
      }
      if (ev.type === 'step' && ev.stepId && ev.label) {
        upsertStep({
          id: ev.stepId,
          label: ev.label,
          detail: ev.detail,
          status: ev.status === 'done' || ev.status === 'error' ? ev.status : 'running',
        });
        upsertOp(opId, { type: 'plan', label: opLabel, detail: ev.detail || ev.label });
      } else if (ev.type === 'thought' && ev.text) {
        setThoughtStream((prev) => (prev + ev.text).slice(-1400));
      } else if (ev.type === 'section' && ev.sectionId) {
        setCompletedSectionIds((prev) => (prev.includes(ev.sectionId!) ? prev : [...prev, ev.sectionId!]));
      } else if (ev.type === 'done') {
        settled = true;
        upsertOp(opId, { type: 'plan', label: opLabel, detail: 'Ready', status: 'done' });
        setSteps((prev) => prev.map((st) => (st.status === 'running' ? { ...st, status: 'done' } : st)));
        if (!secId && !shId && !wip?.previewUrl) {
          focusPane('storyboard');
        }
      } else if (ev.type === 'cancelled') {
        settled = true;
        upsertOp(opId, { type: 'plan', label: opLabel, detail: 'Stopped', status: 'error' });
        setSteps((prev) =>
          prev.map((st) => (st.status === 'running' ? { ...st, status: 'error', detail: 'Stopped' } : st))
        );
      } else if (ev.type === 'error' && ev.message) {
        settled = true;
        upsertOp(opId, { type: 'plan', label: opLabel, detail: ev.message, status: 'error' });
        setSteps((prev) =>
          prev.map((st) => (st.status === 'running' ? { ...st, status: 'error', detail: ev.message } : st))
        );
        toast.error(ev.message);
      }
    };

    try {
      await runStoryboard(
        {
          songId: song.id,
          instruction: text || undefined,
          sectionId: secId,
          shotId: shId,
          quality: wip?.quality ?? '720p',
        },
        onPlanEvent,
        ac.signal
      );
      if (!settled && !ac.signal.aborted) {
        await reconcileDisconnectedStream(song.id, () => serverJobId, onPlanEvent, () => settled, ac.signal);
      }
    } catch (err: any) {
      if (err instanceof PaymentRequiredError && !opts?.retry) {
        upsertOp(opId, { type: 'plan', label: opLabel, status: 'error' });
        const ready = await openGate({
          steps: ['terms', 'funding'],
          action: 'studio',
          reason: `Add credits or start a session (${formatCr(VIDEO_COSTS.storyboard)})`,
          force: true,
        });
        if (ready) void handlePlanSubmit(text, overrideScope, overrideSectionId, { ...opts, retry: true });
        return;
      }
      if (err?.name !== 'AbortError' && !ac.signal.aborted) {
        upsertOp(opId, { type: 'plan', label: opLabel, detail: err?.message, status: 'error' });
        toast.error(err?.message || 'Could not update storyboard');
      }
    } finally {
      opControllersRef.current.delete(opId);
      syncBalances();
      if (!settled) {
        upsertOp(opId, { type: 'plan', label: opLabel, status: ac.signal.aborted ? 'error' : 'done' });
      }
    }
  };

  const handleSketchSection = async (sectionId?: string, mode?: SketchMode, retry = false) => {
    if (!wip?.plan) return;
    const resolvedMode: SketchMode = mode ?? (sectionId ? 'section' : 'all');

    if (resolvedMode === 'none') {
      try {
        await runSketch(song.id, { mode: 'none' }, (ev) => {
          if (ev.wip) applyWip(ev.wip);
        });
      } catch {
        // Non-blocking skip dismissal
      }
      return;
    }

    const targetIds = selectSketchTargetIds(wip.plan, {
      mode: resolvedMode,
      sectionId,
      onlyUnsketched: true,
    });

    if (targetIds.length === 0) {
      toast.info('All frames already have sketches');
      return;
    }

    const targetCount = targetIds.length;
    const sketchCr = targetCount * VIDEO_COSTS.sketchUnit;
    if (!await ensureFunded(`Add credits or start a session to sketch ${targetCount} frames (${formatCr(sketchCr)})`)) {
      return;
    }

    const opId = `op-sketch-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const opLabel = sectionId
      ? `Sketching ${sections.find((s) => s.id === sectionId)?.label ?? 'section'} (${targetCount})`
      : resolvedMode === 'half'
        ? `Sketching half (${targetCount})`
        : `Sketching all (${targetCount})`;

    upsertOp(opId, { type: 'sketch', label: opLabel, detail: `0 / ${targetCount}`, status: 'running', targetIds });
    setSketchingIds((prev) => Array.from(new Set([...prev, ...targetIds])));

    const ac = new AbortController();
    opControllersRef.current.set(opId, ac);

    let serverJobId: string | undefined;
    let completedCleanly = false;
    let settled = false;
    const onSketchEvent = (ev: StreamEvent) => {
      if (ac.signal.aborted) return;
      if (ev.jobId && !serverJobId) {
        serverJobId = ev.jobId;
        upsertOp(opId, { type: 'sketch', label: opLabel, serverJobId });
      }
      if (ev.wip) applyWip(ev.wip);
      if (ev.type === 'sketch' && ev.shotId) {
        if (ev.url) applyShotSketch(ev.shotId, ev.url);
        setSketchingIds((prev) => prev.filter((id) => id !== ev.shotId));
        const done = ev.doneCount ?? 0;
        const tot = ev.totalCount ?? targetCount;
        upsertOp(opId, {
          type: 'sketch',
          label: opLabel,
          detail: `${done} / ${tot}`,
          status: done >= tot ? 'done' : 'running',
        });
      } else if (ev.type === 'done') {
        settled = true;
        completedCleanly = true;
        upsertOp(opId, { type: 'sketch', label: opLabel, detail: 'Ready', status: 'done' });
      } else if (ev.type === 'cancelled') {
        settled = true;
        upsertOp(opId, { type: 'sketch', label: opLabel, detail: 'Stopped', status: 'error' });
      } else if (ev.type === 'error' && ev.message) {
        settled = true;
        upsertOp(opId, { type: 'sketch', label: opLabel, detail: ev.message, status: 'error' });
        toast.error(ev.message);
      }
    };
    try {
      await flushPendingShotPatches();
      await runSketch(
        song.id,
        { mode: resolvedMode, sectionId, onlyUnsketched: true },
        onSketchEvent,
        ac.signal
      );
      if (!settled && !ac.signal.aborted) {
        await reconcileDisconnectedStream(song.id, () => serverJobId, onSketchEvent, () => settled, ac.signal);
      }
      if (completedCleanly && !ac.signal.aborted) {
        toast.success('Storyboard sketches ready');
      }
    } catch (err: any) {
      if (err instanceof PaymentRequiredError && !retry) {
        upsertOp(opId, { type: 'sketch', label: opLabel, status: 'error' });
        const ready = await openGate({
          steps: ['terms', 'funding'],
          action: 'studio',
          reason: `Add credits or start a session (${formatCr(sketchCr)})`,
          force: true,
        });
        if (ready) void handleSketchSection(sectionId, resolvedMode, true);
        return;
      }
      if (err?.name !== 'AbortError' && !ac.signal.aborted) {
        upsertOp(opId, { type: 'sketch', label: opLabel, detail: err?.message, status: 'error' });
        toast.error(err?.message || 'Sketching failed');
      }
    } finally {
      opControllersRef.current.delete(opId);
      syncBalances();
      setSketchingIds((prev) => prev.filter((id) => !targetIds.includes(id)));
      if (!settled) {
        upsertOp(opId, { type: 'sketch', label: opLabel, status: ac.signal.aborted ? 'error' : 'done' });
      }
    }
  };

  const handleQualityChange = async (quality: Quality) => {
    if (!wip || wip.quality === quality || isAssembling) return;
    updateWipLocal((prev) => (prev ? { ...prev, quality } : prev));
    try {
      const next = await updateBible(song.id, { quality });
      applyWip(next);
    } catch (err: any) {
      toast.error(err?.message || 'Could not update quality');
    }
  };

  const handleRender = async (
    opts: { shotId?: string; sectionId?: string; onlyUnrendered?: boolean; retry?: boolean } = {}
  ) => {
    const activeWip = wipRef.current ?? wip;
    if (!activeWip?.plan) return;
    if (opts.shotId && busyShotIds.has(opts.shotId)) return;

    const activeQuality = activeWip.quality ?? '720p';
    const liveSections = activeWip.plan.sections ?? [];
    const liveShots = liveSections.flatMap((s) => (Array.isArray(s?.shots) ? s.shots : []));
    const targetShot = opts.shotId ? liveShots.find((s) => s.id === opts.shotId) : undefined;
    const candidateShots = targetShot
      ? [targetShot]
      : opts.sectionId
        ? (liveSections.find((s) => s.id === opts.sectionId)?.shots ?? []).filter(
          (s) =>
            !s.approved &&
            !busyShotIds.has(s.id) &&
            (!opts.onlyUnrendered || !s.clipUrl || s.resolution !== activeQuality || s.status !== 'ready')
        )
        : liveShots.filter(
          (s) =>
            !s.approved &&
            !busyShotIds.has(s.id) &&
            (!opts.onlyUnrendered || !s.clipUrl || s.resolution !== activeQuality || s.status !== 'ready')
        );
    const estCr = estimateShotsCr(candidateShots);
    if (candidateShots.length > 0) {
      if (!await ensureFunded(`Add credits or start a session to render (${formatCr(estCr)})`)) return;
    }

    const opId = `op-render-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const label = targetShot
      ? `Shot ${String(targetShot.index + 1).padStart(2, '0')} (${activeQuality})`
      : opts.sectionId
        ? `${liveSections.find((s) => s.id === opts.sectionId)?.label ?? 'Section'} (${activeQuality})`
        : `Render clips (${activeQuality})`;
    const initialTargets = candidateShots.map((s) => s.id);

    upsertOp(opId, {
      type: 'render',
      label,
      detail: opts.shotId ? 'Queued' : 'Starting',
      status: 'running',
      targetIds: initialTargets,
    });
    if (!opts.shotId) {
      focusPane('player');
    }

    const ac = new AbortController();
    opControllersRef.current.set(opId, ac);

    let serverJobId: string | undefined;
    let settled = false;
    const onRenderEvent = (ev: StreamEvent) => {
      if (ac.signal.aborted) return;
      if (ev.jobId && !serverJobId) {
        serverJobId = ev.jobId;
        upsertOp(opId, { type: 'render', label, serverJobId });
      }
      if (ev.wip) applyWip(ev.wip);
      if (ev.type === 'sketch' && ev.shotId) {
        if (ev.url) applyShotSketch(ev.shotId, ev.url);
        setSketchingIds((prev) => prev.filter((id) => id !== ev.shotId));
      } else if (ev.type === 'shot' && ev.shotId) {
        const streamShots = ev.wip?.plan?.sections?.flatMap((s) => s?.shots ?? []) ?? [];
        if (opts.shotId) {
          upsertOp(opId, {
            type: 'render',
            label,
            detail: ev.status === 'ready' ? 'Ready' : ev.status === 'failed' ? 'Failed' : 'Rendering',
            status: ev.status === 'failed' ? 'error' : 'running',
          });
        } else {
          const liveReady = streamShots.filter((s) => Boolean(s.clipUrl)).length;
          upsertOp(opId, {
            type: 'render',
            label,
            detail: `${liveReady}/${streamShots.length} ready`,
            status: 'running',
          });
        }
      } else if (ev.type === 'done') {
        settled = true;
        const streamShots = ev.wip?.plan?.sections?.flatMap((s) => s?.shots ?? []) ?? [];
        const allFailed = (ev.failed ?? 0) > 0 && (ev.completed ?? 0) === 0;
        const nothingRendered = (ev.completed ?? 0) === 0 && (ev.failed ?? 0) === 0;
        upsertOp(opId, {
          type: 'render',
          label,
          detail: allFailed
            ? 'Failed'
            : nothingRendered
              ? 'Nothing to render'
              : opts.shotId
                ? 'Ready'
                : `${streamShots.filter((s) => Boolean(s.clipUrl)).length}/${streamShots.length} ready`,
          status: allFailed ? 'error' : 'done',
        });
        if (allFailed) {
          const shotErr = opts.shotId ? streamShots.find((s) => s.id === opts.shotId)?.error : null;
          toast.error(shotErr || 'Could not render shot. Please retry.');
        } else if (nothingRendered) {
          toast.info(
            opts.shotId
              ? 'Shot could not be rendered right now — check if it is busy or retry'
              : 'No unlocked shots needed rendering'
          );
        }
      } else if (ev.type === 'cancelled') {
        settled = true;
        upsertOp(opId, { type: 'render', label, detail: 'Stopped', status: 'error' });
      } else if (ev.type === 'error' && ev.message) {
        settled = true;
        upsertOp(opId, { type: 'render', label, detail: ev.message, status: 'error' });
        toast.error(ev.message);
      }
    };

    try {
      await flushPendingShotPatches(opts.shotId);
      const latestQuality = (wipRef.current ?? activeWip)?.quality ?? activeQuality;
      await runRender(
        song.id,
        {
          quality: latestQuality,
          shotId: opts.shotId,
          sectionId: opts.sectionId,
          onlyUnrendered: opts.onlyUnrendered,
        },
        onRenderEvent,
        ac.signal
      );
      if (!settled && !ac.signal.aborted) {
        await reconcileDisconnectedStream(song.id, () => serverJobId, onRenderEvent, () => settled, ac.signal);
      }
    } catch (err: any) {
      if (err instanceof PaymentRequiredError && !opts.retry) {
        upsertOp(opId, { type: 'render', label, status: 'error' });
        const ready = await openGate({
          steps: ['terms', 'funding'],
          action: 'studio',
          reason: `Add credits or start a session to render (${formatCr(estCr)})`,
          force: true,
        });
        if (ready) void handleRender({ ...opts, retry: true });
        return;
      }
      if (err?.name !== 'AbortError' && !ac.signal.aborted) {
        upsertOp(opId, { type: 'render', label, detail: err?.message, status: 'error' });
        toast.error(err?.message || 'Render failed');
      }
    } finally {
      opControllersRef.current.delete(opId);
      syncBalances();
      if (!settled) {
        upsertOp(opId, { type: 'render', label, status: ac.signal.aborted ? 'error' : 'done' });
      }
    }
  };

  const handleAssemble = async (
    instruction?: string,
    upscale: Master = 'none',
    saveAfter = false,
    retry = false
  ) => {
    if (!wip?.plan || isAssembling || readyCount === 0) return;
    const assembleCr = upscale !== 'none' ? VIDEO_COSTS.assembleUpscale : VIDEO_COSTS.assemble;
    if (!await ensureFunded(`Add credits or start a session to assemble (${formatCr(assembleCr)})`)) return;
    const opId = `op-assemble-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const opLabel = upscale !== 'none' ? `Assemble (${upscale.toUpperCase()})` : 'Assemble master';
    upsertOp(opId, { type: 'assemble', label: opLabel, detail: 'Reviewing clips', status: 'running' });
    repairCountsRef.current = { qa: 0, render: 0 };
    setSteps([
      upscale !== 'none'
        ? { id: 'upscale', label: `Upscaling clips to ${upscale.toUpperCase()}`, status: 'running' }
        : { id: 'producer-sample', label: 'Reviewing rendered clips', status: 'running' },
    ]);
    setThoughtStream('');
    focusPane('director');

    const ac = new AbortController();
    opControllersRef.current.set(opId, ac);

    let serverJobId: string | undefined;
    let assembledOk = false;
    let settled = false;
    let savedVideoUrl: string | undefined;
    const onAssembleEvent = (ev: StreamEvent) => {
      if (ac.signal.aborted) return;
      if (ev.jobId && !serverJobId) {
        serverJobId = ev.jobId;
        upsertOp(opId, { type: 'assemble', label: opLabel, serverJobId });
      }
      if (ev.wip) applyWip(ev.wip);
      if (ev.type === 'step' && ev.stepId && ev.label) {
        upsertStep({
          id: ev.stepId,
          label: ev.label,
          detail: ev.detail,
          status: ev.status === 'done' || ev.status === 'error' ? ev.status : 'running',
        });
        upsertOp(opId, { type: 'assemble', label: opLabel, detail: ev.detail || ev.label });
      } else if (ev.type === 'thought' && ev.text) {
        setThoughtStream((prev) => (prev + ev.text).slice(-1400));
      } else if (ev.type === 'done') {
        settled = true;
        assembledOk = true;
        if (ev.video) {
          savedVideoUrl = ev.video;
          const updated = { ...song, video: ev.video };
          setSong(updated);
          onSongUpdated?.(updated);
        }
        upsertOp(opId, { type: 'assemble', label: opLabel, detail: 'Ready', status: 'done' });
        setSteps((prev) => prev.map((st) => (st.status === 'running' ? { ...st, status: 'done' } : st)));
        focusPane('player');
        setStageView('full');
      } else if (ev.type === 'cancelled') {
        settled = true;
        upsertOp(opId, { type: 'assemble', label: opLabel, detail: 'Stopped', status: 'error' });
        setSteps((prev) =>
          prev.map((st) => (st.status === 'running' ? { ...st, status: 'error', detail: 'Stopped' } : st))
        );
      } else if (ev.type === 'error' && ev.message) {
        settled = true;
        upsertOp(opId, { type: 'assemble', label: opLabel, detail: ev.message, status: 'error' });
        setSteps((prev) =>
          prev.map((st) => (st.status === 'running' ? { ...st, status: 'error', detail: ev.message } : st))
        );
        toast.error(ev.message);
      }
    };

    try {
      await runAssemble(
        song.id,
        { useProducer: true, instruction, upscale, saveAfter },
        onAssembleEvent,
        ac.signal
      );
      if (!settled && !ac.signal.aborted) {
        await reconcileDisconnectedStream(song.id, () => serverJobId, onAssembleEvent, () => settled, ac.signal);
      }
      if (assembledOk && !ac.signal.aborted) {
        toast.success(savedVideoUrl ? 'Video saved to song' : 'Master video assembled');
      }
    } catch (err: any) {
      if (err instanceof PaymentRequiredError && !retry) {
        upsertOp(opId, { type: 'assemble', label: opLabel, status: 'error' });
        const ready = await openGate({
          steps: ['terms', 'funding'],
          action: 'studio',
          reason: `Add credits or start a session (${formatCr(assembleCr)})`,
          force: true,
        });
        if (ready) void handleAssemble(instruction, upscale, saveAfter, true);
        return;
      }
      if (err?.name !== 'AbortError' && !ac.signal.aborted) {
        upsertOp(opId, { type: 'assemble', label: opLabel, detail: err?.message, status: 'error' });
        toast.error(err?.message || 'Assembly failed');
      }
    } finally {
      opControllersRef.current.delete(opId);
      syncBalances();
      if (!settled) {
        upsertOp(opId, { type: 'assemble', label: opLabel, status: ac.signal.aborted ? 'error' : 'done' });
      }
    }
  };

  const handleUpscale = async (target: '1080p' | '4k', saveAfter = false, retry = false) => {
    if (!wip?.plan || isAssembling || readyCount === 0) return;
    if (!await ensureFunded(`Add credits or start a session to upscale (${formatCr(VIDEO_COSTS.upscale)})`)) return;

    const opId = `op-upscale-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const opLabel = `Upscale (${target.toUpperCase()})`;
    upsertOp(opId, { type: 'upscale', label: opLabel, detail: `Upscaling to ${target.toUpperCase()}`, status: 'running' });
    setSteps([{ id: 'upscale-clips', label: `Upscaling cuts to ${target.toUpperCase()}`, status: 'running' }]);
    setThoughtStream('');
    focusPane('director');

    const ac = new AbortController();
    opControllersRef.current.set(opId, ac);
    let serverJobId: string | undefined;
    let ok = false;
    let settled = false;
    let savedVideoUrl: string | undefined;

    const onUpscaleEvent = (ev: StreamEvent) => {
      if (ac.signal.aborted) return;
      if (ev.jobId && !serverJobId) {
        serverJobId = ev.jobId;
        upsertOp(opId, { type: 'upscale', label: opLabel, serverJobId });
      }
      if (ev.wip) applyWip(ev.wip);
      if (ev.type === 'step' && ev.stepId && ev.label) {
        upsertStep({
          id: ev.stepId,
          label: ev.label,
          detail: ev.detail,
          status: ev.status === 'done' || ev.status === 'error' ? ev.status : 'running',
        });
        upsertOp(opId, { type: 'upscale', label: opLabel, detail: ev.detail || ev.label });
      } else if (ev.type === 'done') {
        settled = true;
        ok = true;
        if (ev.video) {
          savedVideoUrl = ev.video;
          const updated = { ...song, video: ev.video };
          setSong(updated);
          onSongUpdated?.(updated);
        }
        upsertOp(opId, { type: 'upscale', label: opLabel, detail: 'Ready', status: 'done' });
        setSteps((prev) => prev.map((st) => (st.status === 'running' ? { ...st, status: 'done' } : st)));
        focusPane('player');
        setStageView('full');
      } else if (ev.type === 'cancelled') {
        settled = true;
        upsertOp(opId, { type: 'upscale', label: opLabel, detail: 'Stopped', status: 'error' });
      } else if (ev.type === 'error' && ev.message) {
        settled = true;
        upsertOp(opId, { type: 'upscale', label: opLabel, detail: ev.message, status: 'error' });
        toast.error(ev.message);
      }
    };

    try {
      await runUpscale(song.id, { target, saveAfter }, onUpscaleEvent, ac.signal);
      if (!settled && !ac.signal.aborted) {
        await reconcileDisconnectedStream(song.id, () => serverJobId, onUpscaleEvent, () => settled, ac.signal);
      }
      if (ok && !ac.signal.aborted) {
        toast.success(savedVideoUrl ? `${target.toUpperCase()} video saved to song` : `${target.toUpperCase()} master ready`);
      }
    } catch (err: any) {
      if (err instanceof PaymentRequiredError && !retry) {
        upsertOp(opId, { type: 'upscale', label: opLabel, status: 'error' });
        const ready = await openGate({
          steps: ['terms', 'funding'],
          action: 'studio',
          reason: `Add credits or start a session (${formatCr(VIDEO_COSTS.upscale)})`,
          force: true,
        });
        if (ready) void handleUpscale(target, saveAfter, true);
        return;
      }
      if (err?.name !== 'AbortError' && !ac.signal.aborted) {
        upsertOp(opId, { type: 'upscale', label: opLabel, detail: err?.message, status: 'error' });
        toast.error(err?.message || 'Upscaling failed');
      }
    } finally {
      opControllersRef.current.delete(opId);
      syncBalances();
      if (!settled) {
        upsertOp(opId, { type: 'upscale', label: opLabel, status: ac.signal.aborted ? 'error' : 'done' });
      }
    }
  };

  const downloadMp4 = async (url: string, filename: string, key: string) => {
    if (!url || downloadingKey) return;
    setDownloadingKey(key);
    try {
      const resp = await fetch(url);
      if (!resp.ok) throw new Error('Download failed');
      const blob = await resp.blob();
      const objUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = objUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(objUrl), 10_000);
    } catch {
      window.open(url, '_blank', 'noopener,noreferrer');
    } finally {
      setDownloadingKey(null);
    }
  };

  const slugTitle = () =>
    (song.title || 'video').replace(/[^a-z0-9-_]+/gi, '-').replace(/^-+|-+$/g, '') || 'video';

  const handleDownload = async () => {
    if (!downloadableUrl) return;
    await downloadMp4(downloadableUrl, `${slugTitle()}.mp4`, 'master');
  };

  const handleDownloadShot = async (shot: Shot) => {
    if (!shot.clipUrl) return;
    const shotNum = String(shot.index + 1).padStart(2, '0');
    const takeIdx = shot.takes?.findIndex(
      (tk) => (shot.activeTakeId && tk.id === shot.activeTakeId) || tk.url === shot.clipUrl
    );
    const takeSuffix = shot.takes && shot.takes.length > 1 && takeIdx !== undefined && takeIdx >= 0 ? `-t${takeIdx + 1}` : '';
    await downloadMp4(shot.clipUrl, `${slugTitle()}-shot-${shotNum}${takeSuffix}.mp4`, shot.id);
  };

  const handleCancelOp = async (op: ClientOp) => {
    const ac = opControllersRef.current.get(op.id);
    opControllersRef.current.delete(op.id);
    ac?.abort();
    upsertOp(op.id, { type: op.type, label: op.label, detail: 'Stopped', status: 'error' });
    const cancelId = op.serverJobId ?? (op.id.startsWith('job-') ? op.id : undefined);
    try {
      const next = await cancelRender(song.id, cancelId);
      if (next) applyWip(next);
    } catch (err: any) {
      toast.error(err?.message || 'Could not stop operation');
    }
  };

  const handleStopPipeline = async () => {
    for (const ac of opControllersRef.current.values()) ac.abort();
    opControllersRef.current.clear();

    setOps((prev) =>
      prev.map((op) => (op.status === 'running' ? { ...op, status: 'error', detail: 'Stopped' } : op))
    );
    setSketchingIds([]);
    updateWipLocal(restoreLocalStage);
    setSteps((prev) =>
      prev.map((st) => (st.status === 'running' ? { ...st, status: 'error', detail: 'Stopped' } : st))
    );

    try {
      const next = await cancelRender(song.id);
      if (next) applyWip(next);
      toast.info('Stopped');
    } catch (err: any) {
      toast.error(err?.message || 'Could not stop operation');
    }
  };

  const handleGenerateFrame = async (
    shotId: string,
    target: 'start' | 'end',
    edit = false,
    retry = false,
    overrideInstruction?: string
  ) => {
    const frameKey = `${shotId}:${target}`;
    if (busyFrames.has(frameKey)) return;

    await flushPendingShotPatches(shotId);
    const liveShot = wipRef.current?.plan?.sections.flatMap((s) => s.shots).find((s) => s.id === shotId);
    if (!liveShot) return;

    const editText = (overrideInstruction ?? frameEditInput).trim();
    const prompt = edit ? editText : resolveFramePrompt(liveShot, target);
    if (!prompt) {
      toast.error(edit ? 'Describe the edit first' : 'Add a scene description first');
      return;
    }

    if (!await ensureFunded(`Add credits or start a session to generate a frame (${formatCr(VIDEO_COSTS.sketchUnit)})`)) {
      return;
    }
    const opId = `op-frame-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const opLabel = `${edit ? 'Editing' : 'Sketching'} Shot ${String(liveShot.index + 1).padStart(2, '0')}`;

    addBusyFrame(frameKey);
    upsertOp(opId, {
      type: 'frame',
      label: opLabel,
      detail: `${target === 'end' ? 'End' : 'Start'} · ${frameImageSize}`,
      status: 'running',
      targetIds: [shotId],
    });
    try {
      await flushPendingShotPatches(shotId);
      const latestShot = wipRef.current?.plan?.sections.flatMap((s) => s.shots).find((s) => s.id === shotId);
      const livePrompt = edit ? editText : latestShot ? resolveFramePrompt(latestShot, target) : prompt;
      const next = await requestFrame(song.id, {
        target,
        shotId,
        prompt: livePrompt,
        edit,
        imageSize: frameImageSize,
      });
      applyWip(next);
      upsertOp(opId, { type: 'frame', label: opLabel, detail: 'Ready', status: 'done' });
      if (edit) {
        setFrameEditTarget(null);
        setFrameEditInput('');
      }
      toast.success(edit ? 'Frame updated' : 'Sketch ready');
    } catch (err: any) {
      if (err instanceof PaymentRequiredError && !retry) {
        upsertOp(opId, { type: 'frame', label: opLabel, status: 'error' });
        delBusyFrame(frameKey);
        const ready = await openGate({
          steps: ['terms', 'funding'],
          action: 'studio',
          reason: `Add credits or start a session (${formatCr(VIDEO_COSTS.sketchUnit)})`,
          force: true,
        });
        if (ready) void handleGenerateFrame(shotId, target, edit, true, edit ? editText : undefined);
        return;
      }
      upsertOp(opId, { type: 'frame', label: opLabel, detail: err?.message, status: 'error' });
      toast.error(err?.message || 'Could not generate sketch');
    } finally {
      delBusyFrame(frameKey);
      syncBalances();
    }
  };

  const handleGenerateAsset = async (retry = false) => {
    if (!newAssetPrompt.trim() || busyFrames.has('asset')) {
      if (!newAssetPrompt.trim()) toast.error('Describe the character or location');
      return;
    }
    if (!await ensureFunded(`Add credits or start a session to generate a reference (${formatCr(VIDEO_COSTS.sketchUnit)})`)) {
      return;
    }
    const labelText = newAssetLabel.trim() || 'Reference';
    const opId = `op-asset-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    addBusyFrame('asset');
    upsertOp(opId, { type: 'frame', label: `Reference: ${labelText}`, detail: assetImageSize, status: 'running' });
    try {
      const next = await requestFrame(song.id, {
        target: 'asset',
        label: labelText,
        role: newAssetRole,
        prompt: newAssetPrompt.trim(),
        imageSize: assetImageSize,
      });
      applyWip(next);
      upsertOp(opId, { type: 'frame', label: `Reference: ${labelText}`, detail: 'Ready', status: 'done' });
      setNewAssetLabel('');
      setNewAssetPrompt('');
      toast.success('Reference sheet added');
    } catch (err: any) {
      if (err instanceof PaymentRequiredError && !retry) {
        upsertOp(opId, { type: 'frame', label: `Reference: ${labelText}`, status: 'error' });
        delBusyFrame('asset');
        const ready = await openGate({
          steps: ['terms', 'funding'],
          action: 'studio',
          reason: `Add credits or start a session (${formatCr(VIDEO_COSTS.sketchUnit)})`,
          force: true,
        });
        if (ready) void handleGenerateAsset(true);
        return;
      }
      upsertOp(opId, { type: 'frame', label: `Reference: ${labelText}`, detail: err?.message, status: 'error' });
      toast.error(err?.message || 'Reference generation failed');
    } finally {
      delBusyFrame('asset');
      syncBalances();
    }
  };

  const handleUpdateAsset = async (draft?: NonNullable<typeof editingAsset>, retry = false) => {
    const current = draft ?? editingAsset;
    if (!current) return;
    const promptText = current.prompt.trim();
    if (!promptText) {
      toast.error(current.mode === 'edit' ? 'Describe the edit first' : 'Describe the reference first');
      return;
    }
    const frameKey = `asset:${current.assetId}`;
    if (busyFrames.has(frameKey)) return;
    if (!await ensureFunded(`Add credits or start a session to update reference (${formatCr(VIDEO_COSTS.sketchUnit)})`)) {
      return;
    }
    const opId = `op-asset-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const verb = current.mode === 'edit' ? 'Editing' : 'Regenerating';
    addBusyFrame(frameKey);
    upsertOp(opId, { type: 'frame', label: `${verb}: ${current.label}`, detail: current.imageSize, status: 'running' });
    try {
      const next = await requestFrame(song.id, {
        target: 'asset',
        assetId: current.assetId,
        label: current.label,
        role: current.role,
        prompt: promptText,
        edit: current.mode === 'edit',
        imageSize: current.imageSize,
      });
      applyWip(next);
      upsertOp(opId, { type: 'frame', label: `${verb}: ${current.label}`, detail: 'Ready', status: 'done' });
      setEditingAsset(null);
      toast.success(current.mode === 'edit' ? 'Reference updated' : 'Reference regenerated');
    } catch (err: any) {
      if (err instanceof PaymentRequiredError && !retry) {
        upsertOp(opId, { type: 'frame', label: `${verb}: ${current.label}`, status: 'error' });
        delBusyFrame(frameKey);
        const ready = await openGate({
          steps: ['terms', 'funding'],
          action: 'studio',
          reason: `Add credits or start a session (${formatCr(VIDEO_COSTS.sketchUnit)})`,
          force: true,
        });
        if (ready) void handleUpdateAsset(current, true);
        return;
      }
      upsertOp(opId, { type: 'frame', label: `${verb}: ${current.label}`, detail: err?.message, status: 'error' });
      toast.error(err?.message || 'Reference update failed');
    } finally {
      delBusyFrame(frameKey);
      syncBalances();
    }
  };

  const triggerUpload = (target: 'asset' | 'start' | 'end', shotId?: string, role?: Asset['role']) => {
    uploadTargetRef.current = { target, shotId, role };
    uploadInputRef.current?.click();
  };

  const handleFileSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const cfg = uploadTargetRef.current;
    const frameKey = cfg.target === 'asset' ? 'asset' : `${cfg.shotId}:${cfg.target}`;
    addBusyFrame(frameKey);
    try {
      const next = await uploadImage(song.id, file, {
        target: cfg.target,
        shotId: cfg.shotId,
        label: cfg.target === 'asset' ? newAssetLabel.trim() || file.name.replace(/\.[^.]+$/, '') : undefined,
        role: cfg.role ?? newAssetRole,
      });
      applyWip(next);
      if (cfg.target === 'asset') setNewAssetLabel('');
      toast.success('Image uploaded');
    } catch (err: any) {
      toast.error(err?.message || 'Upload failed');
    } finally {
      delBusyFrame(frameKey);
    }
  };

  useEffect(() => {
    setFrameEditTarget(null);
    setFrameEditInput('');
  }, [selectedShotId]);

  useEffect(() => {
    if (!selectedShot) return;
    const rawDur =
      typeof selectedShot.qa?.durationSec === 'number' && Number.isFinite(selectedShot.qa.durationSec)
        ? selectedShot.qa.durationSec
        : selectedShot.endSec - selectedShot.startSec;
    const dur = Math.max(2.0, Number.isFinite(rawDur) ? rawDur : 2.0);
    const from = Math.min(1.0, Math.max(0.3, dur * 0.25));
    const to = Math.max(from + 0.7, dur - 0.3);
    setRetakeFrom(from.toFixed(1));
    setRetakeTo(to.toFixed(1));
  }, [selectedShot?.id, selectedShot?.qa?.durationSec, selectedShot?.startSec, selectedShot?.endSec]);

  const handleEditClip = async (retry = false, overrideInstruction?: string) => {
    if (!selectedShot || busyShotIds.has(selectedShot.id)) return;
    const instruction = (overrideInstruction ?? clipEditInput).trim();
    if (!instruction) return;
    const targetShot = selectedShot;
    const shotCr = estimateDurationCr(Math.max(0.4, targetShot.endSec - targetShot.startSec));
    if (!await ensureFunded(`Add credits or start a session to edit this clip (${formatCr(shotCr)})`)) return;

    const kind = clipEditKind;
    const fromSec = Number.parseFloat(retakeFrom);
    const toSec = Number.parseFloat(retakeTo);
    const opId = `op-edit-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const opLabel = `Editing Shot ${String(targetShot.index + 1).padStart(2, '0')}`;

    setClipEditInput('');
    upsertOp(opId, { type: 'edit', label: opLabel, detail: 'Queued', status: 'running', targetIds: [targetShot.id] });
    try {
      await flushPendingShotPatches(targetShot.id);
      const next = await editClip(song.id, targetShot.id, instruction, {
        quality: wip?.quality,
        editKind: kind,
        ...(kind === 'retake' && Number.isFinite(fromSec) && Number.isFinite(toSec) && toSec > fromSec
          ? { startTime: fromSec, endTime: toSec }
          : {}),
      });
      applyWip(next);
      upsertOp(opId, { type: 'edit', label: opLabel, detail: 'Ready', status: 'done' });
      toast.success('Clip updated');
    } catch (err: any) {
      if (err instanceof PaymentRequiredError && !retry) {
        upsertOp(opId, { type: 'edit', label: opLabel, status: 'error' });
        const ready = await openGate({
          steps: ['terms', 'funding'],
          action: 'studio',
          reason: `Add credits or start a session (${formatCr(shotCr)})`,
          force: true,
        });
        if (ready) void handleEditClip(true, instruction);
        return;
      }
      upsertOp(opId, { type: 'edit', label: opLabel, detail: err?.message, status: 'error' });
      toast.error(err?.message || 'Clip edit failed');
    } finally {
      syncBalances();
    }
  };

  const openUpscaleDialog = (mode: 'assemble' | 'save') => {
    if (mode === 'save' && wip?.masterResolution === '4k') {
      void handleSave();
      return;
    }
    setUpscaleChoice('none');
    setAssembleNote('');
    setUpscaleDialog(mode);
  };

  const confirmUpscaleDialog = () => {
    const mode = upscaleDialog;
    const choice = upscaleChoice;
    const note = assembleNote.trim() || undefined;
    setUpscaleDialog(null);
    if (!mode) return;
    if (mode === 'save') {
      if (choice === 'none') {
        void handleSave();
      } else {
        void handleUpscale(choice, true);
      }
      return;
    }
    void handleAssemble(note, choice, false);
  };

  const handleSave = async () => {
    if (!wip?.previewUrl || busySaving) return;
    setBusySaving(true);
    try {
      const res = await saveVideo(song.id);
      applyWip(res.wip);
      const updated = { ...song, video: res.video };
      setSong(updated);
      onSongUpdated?.(updated);
      toast.success('Video saved to song');
    } catch (err: any) {
      toast.error(err?.message || 'Could not save video');
    } finally {
      setBusySaving(false);
    }
  };

  const handleDiscard = async () => {
    if (busySaving) return;
    setBusySaving(true);
    try {
      for (const ac of opControllersRef.current.values()) ac.abort();
      opControllersRef.current.clear();
      const next = await discardProject(song.id);
      clearCachedBundle(song.id);
      latestRevRef.current = -1;
      applyWip(next, { forceReset: true });
      setSelectedSectionId(null);
      setSelectedShotId(null);
      setOps([]);
      setSteps([]);
      setThoughtStream('');
      setCompletedSectionIds([]);
      setSketchingIds([]);
      focusPane('player');
      toast.info('Draft discarded');
    } catch (err: any) {
      toast.error(err?.message || 'Could not discard draft');
    } finally {
      setBusySaving(false);
    }
  };

  const toggleAssetOnShot = (assetId: string) => {
    if (!selectedShot) return;
    const shotId = selectedShot.id;
    const curIds = Array.isArray(selectedShot.assetIds) ? selectedShot.assetIds : [];
    const has = curIds.includes(assetId);
    if (!has && curIds.length >= MAX_ASSETS) {
      toast.info(`Up to ${MAX_ASSETS} references can be attached per shot`);
      return;
    }
    const nextIds = has
      ? curIds.filter((id) => id !== assetId)
      : [...curIds, assetId].slice(0, MAX_ASSETS);

    // Optimistic local state update so rapid multi-ref toggling computes against latest pills
    updateWipLocal((prev) => {
      if (!prev?.plan) return prev;
      return {
        ...prev,
        plan: {
          ...prev.plan,
          sections: prev.plan.sections.map((sec) => ({
            ...sec,
            shots: sec.shots.map((sh) => (sh.id === shotId ? { ...sh, assetIds: nextIds } : sh)),
          })),
        },
      };
    });
    void handleShotPatch(shotId, { assetIds: nextIds });
  };

  const openDetail = useCallback((anchorEl: HTMLElement | null, payload: DetailPopoverState) => {
    detailAnchorRef.current = anchorEl;
    setDetailCopied(false);
    setDetailPopover(payload);
  }, []);

  const handleCopyDetail = useCallback(async () => {
    if (!detailPopover?.copyText) return;
    try {
      await navigator.clipboard.writeText(detailPopover.copyText);
      setDetailCopied(true);
      toast.success('Copied');
      window.setTimeout(() => setDetailCopied(false), 1800);
    } catch {
      toast.error('Could not copy text');
    }
  }, [detailPopover]);

  const handleSavePromptEditor = useCallback(() => {
    if (!promptEditor) return;
    const { kind, shotId, value } = promptEditor;
    if (kind === 'scene' || kind === 'startFrame' || kind === 'endFrame') {
      updateWipLocal((prev) => {
        if (!prev?.plan) return prev;
        const copy = structuredClone(prev);
        const hit = copy.plan!.sections.flatMap((s) => s.shots).find((s) => s.id === shotId);
        if (hit) {
          if (kind === 'scene') hit.prompt = value;
          else if (kind === 'startFrame') hit.startFramePrompt = value;
          else hit.endFramePrompt = value;
        }
        return copy;
      });
      if (kind === 'scene') void handleShotPatch(shotId, { prompt: value });
      else if (kind === 'startFrame') void handleShotPatch(shotId, { startFramePrompt: value });
      else void handleShotPatch(shotId, { endFramePrompt: value });
    } else {
      setClipEditInput(value);
    }
    setPromptEditor(null);
  }, [promptEditor, handleShotPatch, updateWipLocal]);

  useEffect(() => {
    const mqCompact = window.matchMedia('(max-width: 640px)');
    const mqTablet = window.matchMedia('(max-width: 960px)');
    const mqShort = window.matchMedia('(max-height: 760px)');
    const onCompact = (e: MediaQueryListEvent) => setIsCompactViewport(e.matches);
    const onTablet = (e: MediaQueryListEvent) => setIsTabletViewport(e.matches);
    const onShort = (e: MediaQueryListEvent) => setIsShortViewport(e.matches);
    setIsCompactViewport(mqCompact.matches);
    setIsTabletViewport(mqTablet.matches);
    setIsShortViewport(mqShort.matches);
    mqCompact.addEventListener('change', onCompact);
    mqTablet.addEventListener('change', onTablet);
    mqShort.addEventListener('change', onShort);
    return () => {
      mqCompact.removeEventListener('change', onCompact);
      mqTablet.removeEventListener('change', onTablet);
      mqShort.removeEventListener('change', onShort);
    };
  }, []);

  const sectionShots = selectedSection?.shots ?? [];
  const filmstripPerPage = isCompactViewport ? 2 : isTabletViewport ? 3 : 6;
  const filmstripPageCount = Math.max(1, Math.ceil(sectionShots.length / filmstripPerPage));
  const clampedFilmstripPage = Math.min(filmstripPage, filmstripPageCount - 1);
  const pagedFilmstripShots = sectionShots.slice(
    clampedFilmstripPage * filmstripPerPage,
    (clampedFilmstripPage + 1) * filmstripPerPage
  );

  // Keep the active playing/selected shot visible in the paginated filmstrip automatically
  useEffect(() => {
    const focusId = playing && stageView === 'full' ? (deckVisual.activeShotId ?? selectedShotId) : selectedShotId;
    if (!focusId || sectionShots.length <= filmstripPerPage) return;
    const idx = sectionShots.findIndex((s) => s.id === focusId);
    if (idx >= 0) {
      const targetPage = Math.floor(idx / filmstripPerPage);
      setFilmstripPage((prev) => (prev === targetPage ? prev : targetPage));
    }
  }, [playing, stageView, deckVisual.activeShotId, selectedShotId, sectionShots, filmstripPerPage]);

  const storyboardPerPage = isCompactViewport ? 2 : isTabletViewport || isShortViewport ? 4 : 6;
  const storyboardPageCount = Math.max(1, Math.ceil(sectionShots.length / storyboardPerPage));
  const clampedStoryboardPage = Math.min(storyboardPage, storyboardPageCount - 1);
  const pagedSectionShots = sectionShots.slice(
    clampedStoryboardPage * storyboardPerPage,
    (clampedStoryboardPage + 1) * storyboardPerPage
  );
  const unsketchedInSection = sectionShots.filter((sh) => !sh.startFrame?.url).length;
  const allMessages = wip?.messages ?? [];

  const edlCutByShotId = useMemo(() => {
    const map = new Map<string, Cut>();
    for (const c of wip?.edl?.cuts ?? []) {
      if (c?.shotId) map.set(c.shotId, c);
    }
    return map;
  }, [wip?.edl?.cuts]);

  const selectedEdlCut = selectedShot ? edlCutByShotId.get(selectedShot.id) ?? null : null;

  const heroCta: HeroCta = !hasPlan
    ? 'plan'
    : readyCount === 0 || remainingRenderCount > 0
      ? 'render'
      : !hasAssembledMaster || isAssemblyStale
        ? 'assemble'
        : 'save';

  const hasOverflowActions = hasPlan || Boolean(downloadableUrl) || isCompactViewport;
  const activeWipError = wip?.error && wip.error !== dismissedWipError ? wip.error : null;

  const { visibleSteps, hiddenStepCount } = useMemo(() => {
    if (steps.length <= 4) return { visibleSteps: steps, hiddenStepCount: 0 };
    const running = steps.filter((s) => s.status === 'running');
    const settled = steps.filter((s) => s.status !== 'running');
    const keepSettled = Math.max(0, 4 - running.length);
    const visible = [...settled.slice(-keepSettled), ...running].slice(-4);
    return { visibleSteps: visible, hiddenStepCount: Math.max(0, steps.length - visible.length) };
  }, [steps]);

  const sectionUnsketchedOrReadyLabel = (sec: Section) => {
    const ready = sec.shots.filter((sh) => Boolean(sh.clipUrl)).length;
    const sketched = sec.shots.filter((sh) => Boolean(sh.startFrame?.url)).length;
    if (ready > 0) return `${ready}/${sec.shots.length}`;
    if (sketched > 0) return `${sketched}/${sec.shots.length}`;
    return `${sec.shots.length}`;
  };

  const renderTakePills = (shot: Shot, showSingleBadge = false) => {
    const takes = Array.isArray(shot.takes) ? shot.takes : [];
    if (takes.length === 0) return null;
    if (takes.length === 1) {
      if (!showSingleBadge) return null;
      return (
        <span className="video-take-badge" title={`Take 1 · ${takes[0].resolution}`}>
          T1
        </span>
      );
    }
    return (
      <div
        className="video-take-group is-compact"
        role="group"
        aria-label={`Shot ${String(shot.index + 1).padStart(2, '0')} takes`}
      >
        {takes.map((tk, idx) => {
          const isActive =
            (shot.activeTakeId ?? shot.clipKey) === tk.id ||
            (!shot.activeTakeId && shot.clipUrl === tk.url);
          return (
            <Tooltip
              key={tk.id}
              title={`Take ${idx + 1}`}
              description={`${tk.resolution}${isActive ? ' · Active' : ' · Switch cut'}`}
            >
              <button
                type="button"
                className={`video-seg-btn ${isActive ? 'active' : ''}`}
                aria-pressed={isActive}
                onClick={(e) => {
                  e.stopPropagation();
                  void handleShotPatch(shot.id, { activeTakeId: tk.id });
                }}
              >
                T{idx + 1}
              </button>
            </Tooltip>
          );
        })}
      </div>
    );
  };

  return (
    <div className="video-studio" data-mobile-pane={mobilePane}>
      <input
        ref={uploadInputRef}
        name="uploadImage"
        type="file"
        accept="image/jpeg,image/png,image/webp"
        className="video-hidden-input"
        onChange={handleFileSelected}
      />

      {/* Row 1: Exact Rawchunks Editor Header + Master Transport Deck (100% DRY Reuse) */}
      <header className="editor-header-bar">
        <div className="editor-header-left">
          <Tooltip title="Return to Workspace" description="Back to your songs">
            <Button variant="ghost" size="sm" onClick={onBack} className="editor-back-btn" aria-label="Return to Workspace">
              <ArrowLeft size={14} /> <span className="editor-btn-label">WORKSPACE</span>
            </Button>
          </Tooltip>
          <div className="editor-header-text">
            <div className="editor-title-row">
              <Tooltip title={song.title} description="Active track">
                <Glitch text={song.title} className="editor-track-title" />
              </Tooltip>
            </div>
            <div className="editor-track-sub">
              {score ? (
                <>
                  <span>{score.bpm} BPM</span>
                  <span>•</span>
                  <span>{score.meter}/4</span>
                  {hasPlan && (
                    <>
                      <span>•</span>
                      <span>
                        {readyCount > 0
                          ? `${readyCount}/${shots.length} CLIPS`
                          : `${sketchedCount}/${shots.length} SKETCHES`}
                      </span>
                    </>
                  )}
                </>
              ) : (
                <span>Analyzing…</span>
              )}
            </div>
          </div>
        </div>

        {/* Exact Rawchunks Transport Deck — Play/Pause is center-stage and unmistakable */}
        <div className={`editor-transport-deck ${playing ? 'is-playing' : ''}`} role="group" aria-label="Playback Transport">
          <div className="editor-transport-controls">
            <Tooltip title="Back to Start" description="Jump to 0:00" shortcut="0">
              <button
                type="button"
                className="editor-transport-btn"
                onClick={handleReturnToZero}
                aria-label="Back to start"
              >
                <SkipBack size={12} />
              </button>
            </Tooltip>

            <Tooltip title={playing ? 'Pause' : 'Play'} description={playing ? 'Pause playback' : 'Play video and audio'} shortcut="Space">
              <button
                type="button"
                className={`editor-transport-play-btn ${playing ? 'active' : ''}`}
                onClick={togglePlay}
                aria-label={playing ? 'Pause' : 'Play'}
              >
                {playing ? <Pause size={13} /> : <Play size={13} />}
                <span className="editor-transport-play-label">{playing ? 'PAUSE' : 'PLAY'}</span>
              </button>
            </Tooltip>

            <Tooltip title="Stop" description="Stop and return to start">
              <button type="button" className="editor-transport-btn" onClick={handleStop} aria-label="Stop">
                <Square size={11} />
              </button>
            </Tooltip>

            <Tooltip title="Loop" description="Loop playback" shortcut="L">
              <button
                type="button"
                className={`editor-transport-btn ${loop ? 'active' : ''}`}
                onClick={handleToggleLoop}
                aria-label="Toggle loop"
                aria-pressed={loop}
              >
                <Repeat size={12} />
              </button>
            </Tooltip>
          </div>

          <div className={`editor-header-time ${playing ? 'playing' : ''}`} aria-label="Playback time">
            <span className="editor-header-time-current">{formatClock(displayTime)}</span>
            <span className="editor-header-time-sep">/</span>
            <span className="editor-header-time-total">{formatClock(durationSec)}</span>
          </div>
        </div>

        <div className="editor-header-actions">
          <Tooltip title="Keyboard Shortcuts" description="View video editor shortcuts" shortcut="?">
            <button
              type="button"
              className="editor-transport-btn editor-shortcuts-btn"
              onClick={() => setShortcutsOpen(true)}
              aria-label="Keyboard shortcuts"
            >
              <Keyboard size={13} />
            </button>
          </Tooltip>
          <Session />
          <AccountChip />
        </div>
      </header>

      {/* Main NLE Studio Shell */}
      {loadError ? (
        <div className="video-center-state">
          <div className="alert alert-error video-load-alert" role="alert">
            <AlertTriangle size={15} aria-hidden="true" />
            <span className="video-alert-body">{loadError}</span>
          </div>
          <div className="video-load-actions">
            <Button
              variant="primary"
              size="sm"
              onClick={() => {
                setLoadError(null);
                setReloadToken((n) => n + 1);
              }}
            >
              <RefreshCw size={13} /> Retry
            </Button>
            <Button variant="ghost" size="sm" onClick={onBack}>
              Return to Workspace
            </Button>
          </div>
        </div>
      ) : (
        <>
          {/* Lifted Workspace Toolbar — always accessible across desktop & all 5 mobile panes */}
          <div className="video-toolbar" role="toolbar" aria-label="Workspace Controls">
            <div className="video-view-tabs" role="tablist" aria-label="Canvas View">
              <Tooltip title="Cinema Player" description="Preview synced video against audio timeline">
                <button
                  type="button"
                  role="tab"
                  id={`${baseId}-tab-player`}
                  aria-selected={centerView === 'player'}
                  className="video-view-tab"
                  onClick={() => focusPane('player')}
                >
                  <Film size={13} aria-hidden="true" />
                  <span>Player</span>
                </button>
              </Tooltip>
              <Tooltip title="Storyboard Grid" description="Review section script, keyframes, and per-shot status">
                <button
                  type="button"
                  role="tab"
                  id={`${baseId}-tab-storyboard`}
                  aria-selected={centerView === 'storyboard'}
                  className="video-view-tab"
                  onClick={() => focusPane('storyboard')}
                >
                  <Layers size={13} aria-hidden="true" />
                  <span>Storyboard{hasPlan ? ` (${sections.length})` : ''}</span>
                </button>
              </Tooltip>
            </div>

            <div className="video-toolbar-mobile-meta" aria-live="polite">
              <span className="video-toolbar-quality-tag">{wip?.quality ?? '720p'}</span>
              {hasPlan ? (
                <span className="video-dim">
                  {readyCount > 0
                    ? `${readyCount}/${shots.length} clips`
                    : `${sketchedCount}/${shots.length} sketches`}
                </span>
              ) : (
                <span className="video-dim">{score ? `${score.bpm} BPM` : 'Analyzing…'}</span>
              )}
            </div>

            <div className="video-toolbar-right" role="group" aria-label="Output & Actions">
              <div className="video-quality-group" role="group" aria-label="Video Quality">
                {QUALITIES.map((q) => (
                  <Tooltip key={q.value} title={q.label} description={q.description}>
                    <button
                      type="button"
                      className="video-seg-btn"
                      aria-pressed={(wip?.quality ?? '720p') === q.value}
                      disabled={isAssembling}
                      onClick={() => void handleQualityChange(q.value)}
                    >
                      {q.label}
                    </button>
                  </Tooltip>
                ))}
              </div>

              {!hasPlan ? (
                <>
                  {isPlanningFresh ? (
                    <Tooltip title="Stop Planning" description="Cancel concept or storyboard generation">
                      <button
                        type="button"
                        className="video-stop-btn"
                        onClick={() => void handleStopPipeline()}
                        aria-label="Stop planning"
                      >
                        <Square size={12} aria-hidden="true" />
                        <span className="video-hero-label">Stop</span>
                      </button>
                    </Tooltip>
                  ) : hasPendingConcepts ? (
                    <Tooltip
                      title="Choose Concept"
                      description="Review your 3 visual concepts, refine, or approve to build the storyboard (2 CR)"
                    >
                      <button
                        type="button"
                        className="video-primary-btn is-hero"
                        onClick={() => setConceptsModalOpen(true)}
                        aria-label="Choose visual concept"
                      >
                        <Sparkles size={13} aria-hidden="true" />
                        <span className="video-hero-label">Concepts</span>
                        <span className="video-btn-count">{conceptOptions.length}</span>
                      </button>
                    </Tooltip>
                  ) : (
                    <Tooltip
                      title={`Start Concepts (${formatCr(VIDEO_COSTS.conceptsAll)})`}
                      description="Propose 3 visual concepts with opening frames and references"
                    >
                      <button
                        type="button"
                        className="video-primary-btn is-hero"
                        onClick={() => void handlePlanSubmit()}
                        aria-label={`Start Concepts (${formatCr(VIDEO_COSTS.conceptsAll)})`}
                      >
                        <Sparkles size={13} aria-hidden="true" />
                        <span className="video-hero-label">Plan</span>
                        <span className="video-btn-count">{formatCr(VIDEO_COSTS.conceptsAll)}</span>
                      </button>
                    </Tooltip>
                  )}
                  {downloadableUrl && (
                    <Tooltip title="Download MP4" description="Download saved video with audio">
                      <button
                        type="button"
                        className="video-icon-btn video-download-btn video-toolbar-secondary"
                        disabled={downloadingKey !== null}
                        onClick={() => void handleDownload()}
                        aria-label="Download MP4"
                      >
                        {downloadingKey === 'master' ? <Loader2 size={13} className="video-spin" /> : <Download size={13} />}
                      </button>
                    </Tooltip>
                  )}
                </>
              ) : (
                <>
                  {unsketchedCount > 0 && (
                    <Tooltip
                      title={`Sketch Frames (${formatCr(sketchEstimate.halfCr)} – ${formatCr(sketchEstimate.allCr)})`}
                      description="Choose half or all remaining storyboard opening frames"
                    >
                      <button
                        type="button"
                        className="video-mini-btn video-sketch-all-btn video-toolbar-secondary"
                        disabled={isSketchingAll}
                        onClick={() => {
                          setSketchChoiceMode('half');
                          setSketchModalOpen(true);
                        }}
                        aria-label={`Choose sketch option for ${unsketchedCount} missing frames`}
                      >
                        {isSketchingAll ? (
                          <Loader2 size={13} className="video-spin" />
                        ) : (
                          <ImageIcon size={13} aria-hidden="true" />
                        )}
                        <span className="video-btn-label">Sketch</span>
                        <span className="video-btn-count">{unsketchedCount}</span>
                      </button>
                    </Tooltip>
                  )}

                  <Tooltip
                    title={
                      readyCount === 0
                        ? `Render Clips (${formatCr(renderBatchCr)})`
                        : remainingRenderCount > 0
                          ? `Render Left (${remainingRenderCount} · ${formatCr(renderBatchCr)})`
                          : `Re-render Clips (${formatCr(renderBatchCr)})`
                    }
                    description="Render unlocked shots at 50 CR ($0.5) per generated minute"
                  >
                    <button
                      type="button"
                      className={
                        heroCta === 'render'
                          ? 'video-primary-btn is-hero'
                          : 'video-mini-btn video-toolbar-secondary'
                      }
                      disabled={isPlanningFresh || isAssembling}
                      onClick={() => void handleRender({ onlyUnrendered: readyCount > 0 && remainingRenderCount > 0 })}
                      aria-label={
                        readyCount === 0
                          ? 'Render Clips'
                          : remainingRenderCount > 0
                            ? `Render Left (${remainingRenderCount})`
                            : 'Re-render Clips'
                      }
                    >
                      <Clapperboard size={13} aria-hidden="true" />
                      <span className={heroCta === 'render' ? 'video-hero-label' : 'video-btn-label'}>
                        {readyCount === 0 ? 'Render' : remainingRenderCount > 0 ? 'Render' : 'Re-render'}
                      </span>
                      {remainingRenderCount > 0 && (
                        <span className="video-btn-count">{remainingRenderCount}</span>
                      )}
                    </button>
                  </Tooltip>

                  {readyCount > 0 && (
                    <Tooltip
                      title={
                        hasAssembledMaster
                          ? `Re-assemble Master (${formatCr(VIDEO_COSTS.assemble)})`
                          : `Assemble Master (${formatCr(VIDEO_COSTS.assemble)})`
                      }
                      description={
                        isAssemblyStale
                          ? 'Shots changed since last assembly — re-assemble final video'
                          : 'Combine rendered clips into your final video'
                      }
                    >
                      <button
                        type="button"
                        className={
                          heroCta === 'assemble'
                            ? `video-primary-btn is-hero${isAssemblyStale ? ' is-stale' : ''}`
                            : `video-mini-btn video-toolbar-secondary${isAssemblyStale ? ' is-stale' : ''}`
                        }
                        disabled={isAssembling}
                        onClick={() => openUpscaleDialog('assemble')}
                        aria-label={hasAssembledMaster ? 'Re-assemble Master' : 'Assemble Master'}
                      >
                        {isAssembling ? <Loader2 size={13} className="video-spin" /> : <Film size={13} aria-hidden="true" />}
                        <span className={heroCta === 'assemble' ? 'video-hero-label' : 'video-btn-label'}>
                          {hasAssembledMaster ? 'Re-assemble' : 'Assemble'}
                        </span>
                      </button>
                    </Tooltip>
                  )}

                  {hasAssembledMaster && (
                    <Tooltip title="Save to Song" description="Attach assembled video to this song">
                      <button
                        type="button"
                        className={
                          heroCta === 'save'
                            ? 'video-primary-btn is-hero'
                            : 'video-mini-btn video-toolbar-secondary'
                        }
                        disabled={busySaving || isAssembling}
                        onClick={() => openUpscaleDialog('save')}
                        aria-label="Save video to song"
                      >
                        {busySaving ? <Loader2 size={13} className="video-spin" /> : <Save size={13} />}
                        <span className={heroCta === 'save' ? 'video-hero-label' : 'video-btn-label'}>Save</span>
                      </button>
                    </Tooltip>
                  )}

                  {runningOpsCount > 0 && (
                    <Tooltip
                      title={runningOpsCount > 1 ? `Stop All (${runningOpsCount})` : 'Stop Active Task'}
                      description="Cancel all running operations"
                    >
                      <button
                        type="button"
                        className="video-stop-btn"
                        onClick={() => void handleStopPipeline()}
                        aria-label="Stop running tasks"
                      >
                        <Square size={11} aria-hidden="true" />
                        <span className="video-hero-label">Stop</span>
                        {runningOpsCount > 1 && <span className="video-btn-count">{runningOpsCount}</span>}
                      </button>
                    </Tooltip>
                  )}

                  {downloadableUrl && (
                    <Tooltip title="Download MP4" description="Download assembled video with master audio">
                      <button
                        type="button"
                        className="video-icon-btn video-download-btn video-toolbar-secondary"
                        disabled={downloadingKey !== null}
                        onClick={() => void handleDownload()}
                        aria-label="Download MP4"
                      >
                        {downloadingKey === 'master' ? <Loader2 size={13} className="video-spin" /> : <Download size={13} />}
                      </button>
                    </Tooltip>
                  )}

                  <Tooltip title="Discard Draft" description="Clear storyboard and start fresh">
                    <button
                      type="button"
                      className="video-icon-btn is-danger video-toolbar-secondary"
                      disabled={busySaving}
                      onClick={() => setDiscardConfirmOpen(true)}
                      aria-label="Discard draft"
                    >
                      <Trash2 size={13} />
                    </button>
                  </Tooltip>
                </>
              )}

              {hasOverflowActions && (
                <button
                  ref={overflowBtnRef}
                  type="button"
                  className="video-icon-btn video-overflow-btn"
                  aria-haspopup="dialog"
                  aria-expanded={overflowOpen}
                  aria-label="More project actions"
                  onClick={() => setOverflowOpen((prev) => !prev)}
                >
                  <MoreHorizontal size={15} aria-hidden="true" />
                </button>
              )}
            </div>
          </div>

          {activeWipError && (
            <div className="alert alert-error video-wip-alert" role="alert">
              <AlertTriangle size={14} aria-hidden="true" />
              <span className="video-alert-body">{activeWipError}</span>
              <button
                type="button"
                className="video-alert-dismiss"
                onClick={() => setDismissedWipError(activeWipError)}
                aria-label="Dismiss error"
              >
                <X size={13} />
              </button>
            </div>
          )}

          <div className="video-body">
            {/* LEFT WORKSPACE: Player or Storyboard */}
            <main className="video-main">
              {/* VIEW A: PURE CINEMA PLAYER + FULL-SONG ALL-SCENES MICRO-BALL RAIL + ACTIVE FILMSTRIP */}
              {centerView === 'player' && (
                <div className="video-player-view" role="tabpanel" aria-labelledby={`${baseId}-tab-player`}>
                  {/* Unobstructed 16:9 Stage with Double-Buffered Progressive Multi-Shot Playback */}
                  <div className="video-stage-shell">
                    <div
                      className="video-stage-media"
                      onClick={togglePlay}
                      role="button"
                      tabIndex={0}
                      aria-label={playing ? 'Pause video' : 'Play video'}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          togglePlay();
                        }
                      }}
                    >
                      {stageShot?.startFrame?.url ? (
                        <img
                          src={stageShot.startFrame.url}
                          alt={stageShot.prompt || 'Opening sketch'}
                          className="video-player-backdrop"
                        />
                      ) : (
                        <div className="video-stage-empty">
                          <img
                            src={song.image || '/branding/mark.svg'}
                            alt={song.title}
                            className="video-stage-cover"
                          />
                          {!hasPlan && !isPlanning && (
                            <div className="video-stage-cta">
                              <span className="video-stage-cta-title">{song.title}</span>
                              <span className="video-stage-cta-sub">
                                {score ? `${score.bpm} BPM · ${score.sections?.length ?? 0} sections ready` : 'Analyzing track…'}
                              </span>
                            </div>
                          )}
                        </div>
                      )}

                      {/* Double-Buffered Video Slots (Zero-Flicker Progressive Playback, Zero Overlays) */}
                      <video
                        ref={slotARef}
                        playsInline
                        muted
                        preload="auto"
                        data-active="false"
                        className="video-player-slot"
                      />
                      <video
                        ref={slotBRef}
                        playsInline
                        muted
                        preload="auto"
                        data-active="false"
                        className="video-player-slot"
                      />
                    </div>

                    {/* Clean Attached Bottom Player Bar */}
                    <div className="video-player-bar">
                      <div className="video-player-bar-left">
                        {(readyCount > 0 || masterVideoUrl) && selectedShot?.clipUrl && (
                          <div className="video-source-toggle" role="group" aria-label="Playback Source">
                            <Tooltip
                              title={allShotsReady && masterVideoUrl ? 'Full Video' : 'Live Preview'}
                              description="Play full song timeline"
                            >
                              <button
                                type="button"
                                className="video-seg-btn"
                                aria-pressed={stageView === 'full'}
                                onClick={() => setStageView('full')}
                              >
                                <Layers size={11} aria-hidden="true" />
                                <span>{allShotsReady && masterVideoUrl ? 'Full' : 'Mix'}</span>
                              </button>
                            </Tooltip>
                            <Tooltip
                              title={`Shot ${String(selectedShot.index + 1).padStart(2, '0')}`}
                              description="Preview selected shot only"
                            >
                              <button
                                type="button"
                                className="video-seg-btn"
                                aria-pressed={stageView === 'shot'}
                                onClick={() => {
                                  setStageView('shot');
                                  seekTo(selectedShot.startSec);
                                }}
                              >
                                <Clapperboard size={11} aria-hidden="true" />
                                <span>#{String(selectedShot.index + 1).padStart(2, '0')}</span>
                              </button>
                            </Tooltip>
                          </div>
                        )}

                        {stageShot && renderTakePills(stageShot, false)}

                        {stageShot && (
                          <div className="video-player-meta">
                            <span
                              className={`video-micro-ball is-${stageShot.clipUrl && stageShot.status === 'draft' ? 'ready' : stageShot.status}`}
                              aria-hidden="true"
                            />
                            <span className="video-shot-code">
                              {stageSection?.label ?? 'Section'} · Shot {String(stageShot.index + 1).padStart(2, '0')}
                            </span>
                            <span className="video-shot-compact-pill">
                              S{String(stageShot.index + 1).padStart(2, '0')} · {formatTime(stageShot.startSec)}
                            </span>
                            <span className="video-shot-span">
                              {formatClock(stageShot.startSec)}–{formatClock(stageShot.endSec)}
                            </span>
                            {stageShot.lipSync && (
                              <span className="video-sync-chip">
                                <Mic size={10} /> SYNC
                              </span>
                            )}
                          </div>
                        )}
                      </div>

                      <div className="video-player-bar-right">
                        {failedCount > 0 && (
                          <Tooltip title={`Retry Failed (${failedCount})`} description="Re-render failed shots">
                            <button
                              type="button"
                              className="video-mini-btn video-retry-btn"
                              onClick={() => void handleRender({ onlyUnrendered: true })}
                              aria-label={`Retry ${failedCount} failed shots`}
                            >
                              <RefreshCw size={12} />
                              <span className="video-btn-label">Retry</span>
                              <span className="video-btn-count">{failedCount}</span>
                            </button>
                          </Tooltip>
                        )}
                        {stageShot?.clipUrl && railTab !== 'shot' && (
                          <Tooltip
                            title={`Download Shot ${String(stageShot.index + 1).padStart(2, '0')}`}
                            description="Download this shot's rendered MP4 clip"
                          >
                            <button
                              type="button"
                              className="video-icon-btn"
                              disabled={downloadingKey !== null}
                              onClick={() => void handleDownloadShot(stageShot)}
                              aria-label={`Download Shot ${String(stageShot.index + 1).padStart(2, '0')} MP4`}
                            >
                              {downloadingKey === stageShot.id ? (
                                <Loader2 size={12} className="video-spin" />
                              ) : (
                                <Download size={12} />
                              )}
                            </button>
                          </Tooltip>
                        )}
                        {selectedShot && (
                          <Tooltip title="Edit Shot" description="Open shot inspector">
                            <button
                              type="button"
                              className="video-mini-btn"
                              onClick={() => focusPane('shot')}
                              aria-label="Edit selected shot"
                            >
                              <Sliders size={12} />
                              <span className="video-btn-label">Edit</span>
                            </button>
                          </Tooltip>
                        )}
                        <Tooltip title="Expand Cinema" description="Open cinema viewer" shortcut="F">
                          <button
                            type="button"
                            className="video-mini-btn video-expand-btn"
                            disabled={!hasExpandableVisual}
                            onClick={() => setCinemaOpen(true)}
                            aria-label="Expand video fullscreen"
                          >
                            <Maximize2 size={12} />
                            <span className="video-btn-label">Expand</span>
                          </button>
                        </Tooltip>
                      </div>
                    </div>
                  </div>

                  {/* 4-Track Synchronized DAW Timeline: Sections + Waveform + All-Scenes Rail + Active Section Filmstrip */}
                  <section className="video-timeline" aria-label="Song Timeline">
                    {/* Track 1: Clickable Song Sections with Section Status Micro-Balls */}
                    <div className="video-track-sections">
                      {!hasPlan && !score ? (
                        <div className="video-sec-loading" aria-live="polite">
                          Analyzing sections…
                        </div>
                      ) : (
                        (hasPlan ? sections : score?.sections ?? []).map((sec) => {
                          const pct = durationSec > 0 ? ((sec.endSec - sec.startSec) / durationSec) * 100 : 12.5;
                          const active = selectedSection?.id === sec.id;
                          const justDone = completedSectionIds.includes(sec.id);
                          const secStatus = hasPlan ? sectionVisualStatus(sec as Section) : 'draft';
                          return (
                            <Tooltip
                              key={sec.id}
                              title={sec.label}
                              description={`${formatTime(sec.startSec)}–${formatTime(sec.endSec)}`}
                              style={{ width: `${pct}%`, display: 'flex' }}
                            >
                              <button
                                type="button"
                                className={`video-sec-tab ${active ? 'is-active' : ''} ${justDone ? 'is-done' : ''}`}
                                style={{ width: '100%' }}
                                aria-label={sec.label}
                                onClick={() => {
                                  if (hasPlan) {
                                    selectSection(sec as Section, true);
                                  } else {
                                    seekTo(sec.startSec);
                                  }
                                }}
                              >
                                {hasPlan && <span className={`video-sec-ball is-${secStatus}`} aria-hidden="true" />}
                                <span className="video-sec-tab-full">{sec.label}</span>
                                <span className="video-sec-tab-short" aria-hidden="true">
                                  {shortSectionCode(sec.label)}
                                </span>
                              </button>
                            </Tooltip>
                          );
                        })
                      )}
                    </div>

                    {/* Track 2: Master Waveform + Energy Shifts + Playhead (Pointer-Capture Drag Scrubbing) */}
                    <div
                      ref={timelineRef}
                      className="video-wave-track"
                      role="slider"
                      tabIndex={0}
                      aria-label="Timeline scrubber"
                      aria-valuemin={0}
                      aria-valuemax={Math.round(durationSec)}
                      aria-valuenow={Math.round(displayTime)}
                      aria-valuetext={formatClock(displayTime)}
                      onPointerDown={(e) => handleScrubPointerDown(e, timelineRef)}
                      onPointerMove={(e) => handleScrubPointerMove(e, timelineRef)}
                      onPointerUp={handleScrubPointerUp}
                      onPointerCancel={handleScrubPointerUp}
                      onKeyDown={handleScrubKeyDown}
                    >
                      <Waveform
                        audioUrl={song.url}
                        height={isCompactViewport ? 30 : 46}
                        interactive={false}
                        showSelection={false}
                        className="video-wave-canvas"
                      />
                      {score && durationSec > 0 && (
                        <div className="video-markers" aria-hidden="true">
                          {(score.segments ?? []).filter((t) => t > 0).map((segT, i) => (
                            <span
                              key={`seg-${i}`}
                              className="video-shift-line is-drop"
                              style={{ left: `${(segT / durationSec) * 100}%` }}
                            />
                          ))}
                        </div>
                      )}
                      <div ref={playheadRef} className="video-playhead" aria-hidden="true" />
                    </div>

                    {/* Track 3: Full-Song All-Scenes Rail (1:1 Locked Under Waveform across Desktop & Mobile) */}
                    {hasPlan && shots.length > 0 && durationSec > 0 && (
                      <div className="video-all-shots-rail" role="group" aria-label="All Song Scenes">
                        {shots.map((shot) => {
                          const pct = Math.max(0.6, ((shot.endSec - shot.startSec) / durationSec) * 100);
                          const isPlayingHere = playing && stageView === 'full' && deckVisual.activeShotId === shot.id;
                          const isSelectedHere = selectedShot?.id === shot.id;
                          const visualStatus = shot.status === 'draft' && shot.clipUrl ? 'ready' : shot.status;
                          return (
                            <Tooltip
                              key={shot.id}
                              title={shot.approved ? `${shotStatusTitle(shot)} · Locked` : shotStatusTitle(shot)}
                              style={{ width: `${pct}%`, display: 'flex' }}
                            >
                              <button
                                type="button"
                                className={`video-rail-shot is-${visualStatus} ${shot.approved ? 'is-approved' : ''} ${shot.startFrame?.url ? 'has-sketch' : ''} ${isSelectedHere ? 'is-selected' : ''} ${isPlayingHere ? 'is-playing' : ''}`}
                                style={{ width: '100%' }}
                                onClick={() => {
                                  selectShot(shot);
                                  if (stageView === 'shot') setStageView('full');
                                }}
                                aria-label={shot.approved ? `${shotStatusTitle(shot)} · Locked` : shotStatusTitle(shot)}
                              >
                                <span className={`video-micro-ball is-${visualStatus}`} aria-hidden="true" />
                                <span className="video-rail-shot-num">{String(shot.index + 1).padStart(2, '0')}</span>
                              </button>
                            </Tooltip>
                          );
                        })}
                        <div ref={railPlayheadRef} className="video-playhead" aria-hidden="true" />
                      </div>
                    )}

                    {/* Track 4: Active Section Filmstrip (Paginated; zero nested Tooltips; consolidated top-right badge cluster) */}
                    {hasPlan && selectedSection ? (
                      <div className="video-filmstrip-wrap">
                        <div className="video-filmstrip-head">
                          <div className="video-filmstrip-title">
                            <strong>{selectedSection.label}</strong>
                            <span className="video-dim">
                              {formatTime(selectedSection.startSec)}–{formatTime(selectedSection.endSec)}
                            </span>
                            {sectionTagBadge(selectedSection.label, selectedSection.tags) && (
                              <span className="video-tag-chip">
                                [{sectionTagBadge(selectedSection.label, selectedSection.tags)}]
                              </span>
                            )}
                            {filmstripPageCount > 1 && (
                              <div className="video-pager">
                                <Tooltip title="Previous page" description="Earlier shots in section">
                                  <button
                                    type="button"
                                    className="video-icon-btn"
                                    disabled={clampedFilmstripPage === 0}
                                    onClick={() => setFilmstripPage(Math.max(0, clampedFilmstripPage - 1))}
                                    aria-label="Previous section shots"
                                  >
                                    <ChevronLeft size={12} />
                                  </button>
                                </Tooltip>
                                <span className="video-dim">
                                  {clampedFilmstripPage + 1}/{filmstripPageCount}
                                </span>
                                <Tooltip title="Next page" description="More shots in section">
                                  <button
                                    type="button"
                                    className="video-icon-btn"
                                    disabled={clampedFilmstripPage >= filmstripPageCount - 1}
                                    onClick={() => setFilmstripPage(Math.min(filmstripPageCount - 1, clampedFilmstripPage + 1))}
                                    aria-label="Next section shots"
                                  >
                                    <ChevronRight size={12} />
                                  </button>
                                </Tooltip>
                              </div>
                            )}
                          </div>
                          <div className="video-filmstrip-actions">
                            {unsketchedInSection > 0 && (
                              <Tooltip
                                title={`Sketch Section (${unsketchedInSection})`}
                                description={`Generate opening frames for ${selectedSection.label}`}
                              >
                                <button
                                  type="button"
                                  className="video-mini-btn"
                                  disabled={isSketchingAll}
                                  onClick={() => void handleSketchSection(selectedSection.id)}
                                  aria-label={`Sketch ${unsketchedInSection} shots in ${selectedSection.label}`}
                                >
                                  <ImageIcon size={12} />
                                  <span className="video-btn-label">Sketch</span>
                                  <span className="video-btn-count">{unsketchedInSection}</span>
                                </button>
                              </Tooltip>
                            )}
                            <Tooltip
                              title={`Render ${selectedSection.label}`}
                              description="Render all unlocked shots in this section"
                            >
                              <button
                                type="button"
                                className="video-mini-btn"
                                disabled={isPlanningFresh}
                                onClick={() => void handleRender({ sectionId: selectedSection.id })}
                                aria-label={`Render ${selectedSection.label}`}
                              >
                                <Clapperboard size={12} />
                                <span className="video-btn-label">Render</span>
                              </button>
                            </Tooltip>
                            <Tooltip
                              title="Storyboard View"
                              description="Open section script & storyboard grid"
                              className="video-filmstrip-board-wrap"
                            >
                              <button
                                type="button"
                                className="video-mini-btn"
                                onClick={() => focusPane('storyboard')}
                                aria-label="Open storyboard view"
                              >
                                <Layers size={12} />
                                <span className="video-btn-label">Board</span>
                              </button>
                            </Tooltip>
                          </div>
                        </div>

                        <div
                          className="video-filmstrip-grid"
                          style={{ gridTemplateColumns: `repeat(${Math.max(1, pagedFilmstripShots.length)}, minmax(0, 1fr))` }}
                        >
                          {pagedFilmstripShots.map((shot) => {
                            const active = selectedShot?.id === shot.id;
                            const isPlayingHere = playing && stageView === 'full' && deckVisual.activeShotId === shot.id;
                            const isSketching = sketchingIds.includes(shot.id) || busyFrames.has(`${shot.id}:start`);
                            const visualStatus = shot.status === 'draft' && shot.clipUrl ? 'ready' : shot.status;
                            const hasTopRightCluster =
                              shot.approved || shot.lipSync || (visualStatus === 'failed' && !busyShotIds.has(shot.id));
                            return (
                              <Tooltip key={shot.id} title={shotStatusTitle(shot)}>
                                <div
                                  role="button"
                                  tabIndex={0}
                                  className={`video-strip-card ${active ? 'is-active' : ''} ${isPlayingHere ? 'is-playing' : ''} is-${visualStatus}`}
                                  onClick={() => selectShot(shot)}
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter' || e.key === ' ') {
                                      e.preventDefault();
                                      selectShot(shot);
                                    }
                                  }}
                                >
                                  <div className="video-strip-thumb">
                                    {shot.startFrame?.url ? (
                                      <img src={shot.startFrame.url} alt="" className="video-strip-img" />
                                    ) : shot.clipUrl ? (
                                      <video
                                        src={`${shot.clipUrl}#t=0.5`}
                                        muted
                                        playsInline
                                        preload="metadata"
                                        className="video-strip-img"
                                      />
                                    ) : isSketching ? (
                                      <div className="video-shimmer">
                                        <Loader2 size={14} className="video-spin" />
                                      </div>
                                    ) : (
                                      <div className="video-strip-empty">
                                        <span>{String(shot.index + 1).padStart(2, '0')}</span>
                                      </div>
                                    )}
                                    <span className="video-strip-num">{String(shot.index + 1).padStart(2, '0')}</span>
                                    <span className="video-strip-dur">{(shot.endSec - shot.startSec).toFixed(1)}s</span>
                                    {hasTopRightCluster && (
                                      <div className="video-strip-top-right">
                                        {shot.approved && (
                                          <span className="video-strip-lock" aria-label="Locked shot">
                                            <Lock size={9} aria-hidden="true" />
                                          </span>
                                        )}
                                        {shot.lipSync && (
                                          <span className="video-strip-sync" aria-label="Lip-synced vocals">
                                            <Mic size={10} aria-hidden="true" />
                                          </span>
                                        )}
                                        {visualStatus === 'failed' && !busyShotIds.has(shot.id) && (
                                          <button
                                            type="button"
                                            className="video-strip-retry"
                                            onClick={(e) => {
                                              e.stopPropagation();
                                              void handleRender({ shotId: shot.id });
                                            }}
                                            aria-label={`Retry Shot ${String(shot.index + 1).padStart(2, '0')}`}
                                          >
                                            <RefreshCw size={10} />
                                          </button>
                                        )}
                                      </div>
                                    )}
                                    <span className={`video-strip-dot is-${visualStatus}`} aria-hidden="true" />
                                  </div>
                                  <div className="video-strip-foot">
                                    <span className="video-strip-caption">
                                      {visualStatus === 'failed' && shot.error ? shot.error : shot.prompt || 'Waiting for direction…'}
                                    </span>
                                    <button
                                      type="button"
                                      className="video-detail-trigger"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        openDetail(
                                          e.currentTarget,
                                          buildShotDetail(shot, selectedSection, edlCutByShotId.get(shot.id) ?? null)
                                        );
                                      }}
                                      aria-label={`Inspect Shot ${String(shot.index + 1).padStart(2, '0')} details`}
                                    >
                                      <Maximize2 size={10} aria-hidden="true" />
                                    </button>
                                  </div>
                                </div>
                              </Tooltip>
                            );
                          })}
                        </div>
                      </div>
                    ) : (
                      <div className="video-idle-strip">
                        <span>Click Plan above or describe a visual concept in the Director panel to map every section.</span>
                      </div>
                    )}
                  </section>
                </div>
              )}

              {/* VIEW B: STORYBOARD — Readable Section-by-Section Scripts, Lyrics & Sketches */}
              {centerView === 'storyboard' && (
                <div className="video-storyboard-view" role="tabpanel" aria-labelledby={`${baseId}-tab-storyboard`}>
                  {!hasPlan ? (
                    <div className="video-center-state">
                      <span>No storyboard yet.</span>
                      <button
                        type="button"
                        className="video-primary-btn is-hero"
                        disabled={isPlanningFresh}
                        onClick={() => void handlePlanSubmit()}
                      >
                        <Sparkles size={13} />
                        <span>Plan Storyboard</span>
                      </button>
                    </div>
                  ) : (
                    <>
                      {/* Progressive-disclosure Visual World summary (<details> with explicit chevron + full concept & motif) */}
                      {wip?.plan?.bible.concept && (
                        <details className="video-world-disclosure">
                          <summary className="video-world-summary">
                            <ChevronRight size={13} className="video-world-chevron" aria-hidden="true" />
                            <span className="video-world-label">Visual World</span>
                            <span className="video-world-preview">{wip.plan.bible.concept}</span>
                            <button
                              type="button"
                              className="video-detail-trigger"
                              aria-label="Inspect full Visual World"
                              onClick={(e) => {
                                e.preventDefault();
                                e.stopPropagation();
                                const b = wip.plan!.bible;
                                const detailSections: DetailPopoverState['sections'] = [
                                  { label: 'Concept', text: b.concept },
                                  ...(b.motif ? [{ label: 'Motif', text: b.motif }] : []),
                                  ...(b.look ? [{ label: 'Look', text: b.look }] : []),
                                  ...(b.palette ? [{ label: 'Palette', text: b.palette }] : []),
                                  ...(b.lens ? [{ label: 'Lens', text: b.lens }] : []),
                                  ...(b.lighting ? [{ label: 'Lighting', text: b.lighting }] : []),
                                ];
                                openDetail(e.currentTarget, {
                                  title: 'Visual World',
                                  subtitle: song.title,
                                  sections: detailSections,
                                  copyText: detailSections.map((s) => `${s.label}: ${s.text}`).join('\n\n'),
                                });
                              }}
                            >
                              <Maximize2 size={11} aria-hidden="true" />
                            </button>
                          </summary>
                          <div className="video-world-expanded">
                            <p className="video-world-concept">{wip.plan.bible.concept}</p>
                            {wip.plan.bible.motif && (
                              <div className="video-world-motif">
                                <strong>Motif:</strong> {wip.plan.bible.motif}
                              </div>
                            )}
                            <div className="video-world-grid">
                              <div><strong>Look:</strong> {wip.plan.bible.look}</div>
                              <div><strong>Palette:</strong> {wip.plan.bible.palette}</div>
                              <div><strong>Lens:</strong> {wip.plan.bible.lens}</div>
                              <div><strong>Lighting:</strong> {wip.plan.bible.lighting}</div>
                            </div>
                          </div>
                        </details>
                      )}

                      {/* Section Switcher Pills + Per-Section Actions */}
                      <div className="video-sb-head">
                        <div className="video-sb-sections" role="tablist" aria-label="Song Sections">
                          {sections.map((sec) => {
                            const active = selectedSection?.id === sec.id;
                            return (
                              <Tooltip
                                key={sec.id}
                                title={sec.label}
                                description={`${formatTime(sec.startSec)}–${formatTime(sec.endSec)} · ${sec.shots.length} shots`}
                              >
                                <button
                                  type="button"
                                  role="tab"
                                  aria-selected={active}
                                  className="video-sb-sec-pill"
                                  onClick={() => selectSection(sec, false)}
                                >
                                  <span>{sec.label}</span>
                                  <span className="video-sb-sec-count">{sectionUnsketchedOrReadyLabel(sec)}</span>
                                </button>
                              </Tooltip>
                            );
                          })}
                        </div>

                        {selectedSection && (
                          <div className="video-sb-actions">
                            {unsketchedInSection > 0 && (
                              <Tooltip
                                title={`Sketch Section (${unsketchedInSection})`}
                                description={`Sketch missing frames in ${selectedSection.label}`}
                              >
                                <button
                                  type="button"
                                  className="video-mini-btn"
                                  disabled={isSketchingAll}
                                  onClick={() => void handleSketchSection(selectedSection.id)}
                                  aria-label={`Sketch ${unsketchedInSection} missing frames`}
                                >
                                  <ImageIcon size={12} />
                                  <span className="video-btn-label">Sketch</span>
                                  <span className="video-btn-count">{unsketchedInSection}</span>
                                </button>
                              </Tooltip>
                            )}
                            <Tooltip
                              title={`Render ${selectedSection.label}`}
                              description="Render unlocked shots in this section"
                            >
                              <button
                                type="button"
                                className="video-mini-btn"
                                disabled={isPlanningFresh}
                                onClick={() => void handleRender({ sectionId: selectedSection.id })}
                                aria-label={`Render ${selectedSection.label}`}
                              >
                                <Clapperboard size={12} />
                                <span className="video-btn-label">Render</span>
                              </button>
                            </Tooltip>
                            <Tooltip
                              title={`Re-plan ${selectedSection.label}`}
                              description="Re-imagine shots for this section"
                            >
                              <button
                                type="button"
                                className="video-mini-btn"
                                disabled={isPlanning}
                                onClick={() =>
                                  void handlePlanSubmit('', 'section', selectedSection.id)
                                }
                                aria-label={`Re-plan ${selectedSection.label}`}
                              >
                                <RefreshCw size={12} />
                                <span className="video-btn-label">Re-plan</span>
                              </button>
                            </Tooltip>
                          </div>
                        )}
                      </div>

                      {/* Section Note & Pagination (zero silent clipping via Maximize2 section note expansion) */}
                      {selectedSection && (
                        <div className="video-sb-subbar">
                          <div className="video-sb-note-wrap">
                            <span className="video-sb-note">
                              <strong>{selectedSection.label}</strong> · {formatTime(selectedSection.startSec)}–{formatTime(selectedSection.endSec)}
                              {selectedSection.location ? ` · ${selectedSection.location}` : ''}
                              {selectedSection.notes ? ` — ${selectedSection.notes}` : ''}
                            </span>
                            {(selectedSection.notes || selectedSection.location || selectedSection.tags.length > 0) && (
                              <Tooltip title="Section Notes" description="Read full section notes, location & tags">
                                <button
                                  type="button"
                                  className="video-detail-trigger"
                                  aria-label={`Inspect ${selectedSection.label} notes`}
                                  onClick={(e) => {
                                    const detailSections: DetailPopoverState['sections'] = [];
                                    if (selectedSection.location) {
                                      detailSections.push({ label: 'Location', text: selectedSection.location });
                                    }
                                    if (selectedSection.tags.length > 0) {
                                      detailSections.push({ label: 'Tags', text: selectedSection.tags.join(' · '), mono: true });
                                    }
                                    if (selectedSection.notes) {
                                      detailSections.push({ label: 'Direction Notes', text: selectedSection.notes });
                                    }
                                    openDetail(e.currentTarget, {
                                      title: selectedSection.label,
                                      subtitle: `${formatTime(selectedSection.startSec)}–${formatTime(selectedSection.endSec)} · ${selectedSection.shots.length} shots`,
                                      sections: detailSections,
                                      copyText: [
                                        `${selectedSection.label} (${formatTime(selectedSection.startSec)}–${formatTime(selectedSection.endSec)})`,
                                        ...detailSections.map((s) => `${s.label}: ${s.text}`),
                                      ].join('\n\n'),
                                    });
                                  }}
                                >
                                  <Maximize2 size={11} aria-hidden="true" />
                                </button>
                              </Tooltip>
                            )}
                          </div>
                          {storyboardPageCount > 1 && (
                            <div className="video-pager">
                              <Tooltip title="Previous page" description="Earlier shots in section">
                                <button
                                  type="button"
                                  className="video-icon-btn"
                                  disabled={clampedStoryboardPage === 0}
                                  onClick={() => setStoryboardPage(Math.max(0, clampedStoryboardPage - 1))}
                                  aria-label="Previous shots"
                                >
                                  <ChevronLeft size={13} />
                                </button>
                              </Tooltip>
                              <span className="video-dim">
                                {clampedStoryboardPage + 1}/{storyboardPageCount}
                              </span>
                              <Tooltip title="Next page" description="More shots in section">
                                <button
                                  type="button"
                                  className="video-icon-btn"
                                  disabled={clampedStoryboardPage >= storyboardPageCount - 1}
                                  onClick={() => setStoryboardPage(Math.min(storyboardPageCount - 1, clampedStoryboardPage + 1))}
                                  aria-label="Next shots"
                                >
                                  <ChevronRight size={13} />
                                </button>
                              </Tooltip>
                            </div>
                          )}
                        </div>
                      )}

                      {/* Adaptive Shot Card Grid (6 on tall desktop, 4 on <=760px height/tablet, 2 on compact mobile) */}
                      <div className="video-sb-grid" data-per-page={storyboardPerPage}>
                        {pagedSectionShots.map((shot) => {
                          const active = selectedShot?.id === shot.id;
                          const isSketching = sketchingIds.includes(shot.id) || busyFrames.has(`${shot.id}:start`);
                          const isShotBusy = busyShotIds.has(shot.id);
                          const lyrics = shotLyricSummary(shot);
                          const visualStatus = shot.status === 'draft' && shot.clipUrl ? 'ready' : shot.status;
                          return (
                            <article
                              key={shot.id}
                              className={`video-sb-card ${active ? 'is-active' : ''}`}
                              onClick={() => selectShot(shot)}
                            >
                              <div className="video-sb-media">
                                {shot.clipUrl ? (
                                  <video
                                    src={shot.startFrame?.url ? shot.clipUrl : `${shot.clipUrl}#t=0.5`}
                                    poster={shot.startFrame?.url}
                                    muted
                                    playsInline
                                    preload="metadata"
                                    className="video-sb-img"
                                  />
                                ) : shot.startFrame?.url ? (
                                  <img src={shot.startFrame.url} alt={shot.prompt} className="video-sb-img" />
                                ) : isSketching ? (
                                  <div className="video-shimmer">
                                    <Loader2 size={16} className="video-spin" />
                                    <span>Sketching frame…</span>
                                  </div>
                                ) : (
                                  <div className="video-sb-placeholder">
                                    <button
                                      type="button"
                                      className="video-mini-btn"
                                      disabled={isSketching}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        void handleGenerateFrame(shot.id, 'start', false);
                                      }}
                                    >
                                      <ImageIcon size={12} />
                                      <span>Sketch Frame</span>
                                    </button>
                                  </div>
                                )}

                                {(isSketching || isShotBusy) && (shot.clipUrl || shot.startFrame?.url) && (
                                  <div className="video-sb-busy-badge" aria-live="polite">
                                    <Loader2 size={11} className="video-spin" />
                                    <span>
                                      {isSketching
                                        ? 'Sketching…'
                                        : shot.status === 'queued'
                                          ? 'Queued…'
                                          : shot.status === 'checking'
                                            ? 'Reviewing…'
                                            : 'Rendering…'}
                                    </span>
                                  </div>
                                )}

                                <div className="video-sb-badges">
                                  <span className="video-sb-id">SHOT {String(shot.index + 1).padStart(2, '0')}</span>
                                  <span className="video-sb-time">
                                    {formatClock(shot.startSec)}–{formatClock(shot.endSec)}
                                  </span>
                                  {(shot.takes?.length ?? 0) > 1 && (
                                    <span className="video-take-badge" title={`${shot.takes!.length} cuts available`}>
                                      {shot.takes!.length}T
                                    </span>
                                  )}
                                  {shot.lipSync && (
                                    <span className="video-sync-chip">
                                      <Mic size={10} /> SYNC
                                    </span>
                                  )}
                                </div>
                              </div>

                              <div className="video-sb-body">
                                {lyrics && <p className="video-sb-lyrics">“{lyrics}”</p>}
                                <p className="video-sb-prompt">{shot.prompt || 'Direction pending…'}</p>
                                <div className="video-sb-meta-row">
                                  <span className="video-sb-chip">{transitionLabel(shot.transition)}</span>
                                  <div className="video-sb-meta-right">
                                    <Tooltip title={shot.error || (shot.status === 'failed' ? 'Render failed' : 'Shot status')}>
                                      <span className={`video-sb-status is-${visualStatus}`}>
                                        <span className={`video-micro-ball is-${visualStatus}`} aria-hidden="true" />
                                        <span>
                                          {shot.status === 'failed'
                                            ? 'Failed'
                                            : shot.status === 'rendering' || shot.status === 'checking'
                                              ? 'Rendering'
                                              : shot.status === 'queued'
                                                ? 'Queued'
                                                : shot.clipUrl
                                                  ? 'Ready'
                                                  : shot.startFrame?.url
                                                    ? 'Sketched'
                                                    : 'Script'}
                                        </span>
                                      </span>
                                    </Tooltip>
                                    <Tooltip title="Full Shot Details" description="Read prompt, QA & Producer notes">
                                      <button
                                        type="button"
                                        className="video-detail-trigger"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          openDetail(
                                            e.currentTarget,
                                            buildShotDetail(shot, selectedSection, edlCutByShotId.get(shot.id) ?? null)
                                          );
                                        }}
                                        aria-label={`Inspect Shot ${String(shot.index + 1).padStart(2, '0')} details`}
                                      >
                                        <Maximize2 size={11} aria-hidden="true" />
                                      </button>
                                    </Tooltip>
                                  </div>
                                </div>
                                <div className="video-sb-card-actions" onClick={(e) => e.stopPropagation()}>
                                  <Tooltip title={shot.startFrame?.url ? 'Re-sketch Frame' : 'Sketch Frame'}>
                                    <button
                                      type="button"
                                      className="video-mini-btn"
                                      disabled={isSketching}
                                      onClick={() => void handleGenerateFrame(shot.id, 'start', false)}
                                      aria-label={shot.startFrame?.url ? 'Re-sketch Frame' : 'Sketch Frame'}
                                    >
                                      {isSketching ? <Loader2 size={11} className="video-spin" /> : <ImageIcon size={11} />}
                                      <span className="video-btn-label">{shot.startFrame?.url ? 'Re-sketch' : 'Sketch'}</span>
                                    </button>
                                  </Tooltip>
                                  <Tooltip title="Edit Shot">
                                    <button
                                      type="button"
                                      className="video-mini-btn"
                                      onClick={() => selectShot(shot, true)}
                                      aria-label="Edit Shot"
                                    >
                                      <Sliders size={11} />
                                      <span className="video-btn-label">Edit</span>
                                    </button>
                                  </Tooltip>
                                  <Tooltip title={shot.clipUrl ? 'Re-render Shot' : 'Render Shot'}>
                                    <button
                                      type="button"
                                      className="video-mini-btn"
                                      disabled={isShotBusy}
                                      onClick={() => void handleRender({ shotId: shot.id })}
                                      aria-label={shot.clipUrl ? 'Re-render Shot' : 'Render Shot'}
                                    >
                                      {isShotBusy ? <Loader2 size={11} className="video-spin" /> : <Clapperboard size={11} />}
                                      <span className="video-btn-label">
                                        {isShotBusy
                                          ? shot.status === 'queued'
                                            ? 'Queued'
                                            : 'Busy'
                                          : shot.clipUrl
                                            ? 'Re-render'
                                            : 'Render'}
                                      </span>
                                    </button>
                                  </Tooltip>
                                </div>
                              </div>
                            </article>
                          );
                        })}
                      </div>
                    </>
                  )}
                </div>
              )}
            </main>

            {/* RIGHT STUDIO RAIL: Director Chat & Activity | Edit Shot | References */}
            <aside className="video-rail" aria-label="Director & Shot Inspector">
              <div className="video-rail-tabs" role="tablist" aria-label="Studio Panels">
                <Tooltip title="Director" description="Plan scenes, monitor tasks & chat with Director">
                  <button
                    type="button"
                    role="tab"
                    id={`${baseId}-rail-director`}
                    aria-selected={railTab === 'director'}
                    className="video-rail-tab"
                    onClick={() => focusPane('director')}
                  >
                    <Sparkles size={13} aria-hidden="true" />
                    <span>Director</span>
                  </button>
                </Tooltip>
                <Tooltip title="Edit Shot" description="Edit keyframes, prompt, timing, and rendered clip">
                  <button
                    type="button"
                    role="tab"
                    id={`${baseId}-rail-shot`}
                    aria-selected={railTab === 'shot'}
                    className="video-rail-tab"
                    onClick={() => focusPane('shot')}
                  >
                    <Sliders size={13} aria-hidden="true" />
                    <span>Edit Shot</span>
                  </button>
                </Tooltip>
                <Tooltip title="References" description="Manage shared characters, locations & style refs">
                  <button
                    type="button"
                    role="tab"
                    id={`${baseId}-rail-refs`}
                    aria-selected={railTab === 'refs'}
                    className="video-rail-tab"
                    onClick={() => focusPane('refs')}
                  >
                    <ImageIcon size={13} aria-hidden="true" />
                    <span>Refs ({bibleAssets.length}/{MAX_ASSETS})</span>
                  </button>
                </Tooltip>
              </div>

              {/* RAIL TAB 1: DIRECTOR (Live Transparent Progress + Smart Chat) */}
              {railTab === 'director' && (
                <div className="video-rail-panel" role="tabpanel" aria-labelledby={`${baseId}-rail-director`}>
                  {/* Live Concurrent Activity Queue Card */}
                  {(ops.length > 0 || steps.length > 0) && (
                    <div className={`video-activity-card ${hasRunningPipeline ? 'is-live' : ''}`}>
                      <div className="video-activity-head">
                        <span className="video-activity-title">
                          {hasRunningPipeline ? (
                            <>
                              <Loader2 size={12} className="video-spin" />
                              <span>
                                {runningOpsCount > 1 ? `${runningOpsCount} Tasks` : 'Working'} · {formatTime(elapsedSec)}
                              </span>
                            </>
                          ) : ops.some((o) => o.status === 'error') || steps.some((st) => st.status === 'error') ? (
                            <>
                              <X size={12} />
                              <span>
                                {ops.some((o) => o.detail === 'Stopped') ? 'Stopped' : 'Attention'}
                              </span>
                            </>
                          ) : (
                            <>
                              <Check size={12} />
                              <span>Completed</span>
                            </>
                          )}
                        </span>
                        {hasRunningPipeline ? (
                          <button
                            type="button"
                            className="video-stop-btn"
                            onClick={() => void handleStopPipeline()}
                          >
                            <Square size={11} />
                            <span>{runningOpsCount > 1 ? 'Stop all' : 'Stop'}</span>
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="video-clear-btn"
                            onClick={() => {
                              setOps([]);
                              setSteps([]);
                              setThoughtStream('');
                            }}
                            aria-label="Dismiss activity log"
                          >
                            <X size={12} />
                          </button>
                        )}
                      </div>

                      {ops.length > 0 && !(ops.length === 1 && (ops[0].type === 'concepts' || ops[0].type === 'plan' || ops[0].type === 'assemble') && steps.length > 0) ? (
                        <ul className="video-step-list">
                          {ops.slice(0, 4).map((op) => (
                            <li key={op.id} className={`video-step-row is-${op.status}`}>
                              {op.status === 'running' ? (
                                <Loader2 size={11} className="video-spin" />
                              ) : op.status === 'done' ? (
                                <Check size={11} />
                              ) : (
                                <X size={11} />
                              )}
                              <span className="video-step-label">{op.label}</span>
                              {op.detail && <span className="video-step-detail">{op.detail}</span>}
                              {op.detail && (
                                <button
                                  type="button"
                                  className="video-detail-trigger"
                                  onClick={(e) =>
                                    openDetail(e.currentTarget, {
                                      title: op.label,
                                      badge: {
                                        label: op.status === 'running' ? 'Running' : op.status === 'done' ? 'Done' : 'Error',
                                        tone: op.status === 'running' ? 'warning' : op.status === 'done' ? 'primary' : 'error',
                                      },
                                      sections: [{ label: 'Details', text: op.detail! }],
                                      copyText: `${op.label}\n${op.detail}`,
                                    })
                                  }
                                  aria-label={`Inspect ${op.label} details`}
                                >
                                  <Maximize2 size={10} aria-hidden="true" />
                                </button>
                              )}
                              {op.status === 'running' && (
                                <Tooltip title={`Stop ${op.label}`}>
                                  <button
                                    type="button"
                                    className="video-op-cancel"
                                    onClick={() => void handleCancelOp(op)}
                                    aria-label={`Stop ${op.label}`}
                                  >
                                    <X size={10} />
                                  </button>
                                </Tooltip>
                              )}
                            </li>
                          ))}
                          {ops.length > 4 && (
                            <li className="video-step-row video-step-overflow">
                              <button
                                type="button"
                                className="video-overflow-expand-btn"
                                onClick={(e) => {
                                  const lines = ops.map(
                                    (o) => `[${o.status.toUpperCase()}] ${o.label}${o.detail ? ` — ${o.detail}` : ''}`
                                  );
                                  openDetail(e.currentTarget, {
                                    title: `Active Queue (${ops.length})`,
                                    sections: [{ label: 'All Tasks', text: lines.join('\n'), mono: true }],
                                    copyText: lines.join('\n'),
                                  });
                                }}
                              >
                                <span>+{ops.length - 4} more in queue</span>
                                <Maximize2 size={10} aria-hidden="true" />
                              </button>
                            </li>
                          )}
                        </ul>
                      ) : (
                        <ul className="video-step-list">
                          {visibleSteps.map((st) => (
                            <li key={st.id} className={`video-step-row is-${st.status}`}>
                              {st.status === 'running' ? (
                                <Loader2 size={11} className="video-spin" />
                              ) : st.status === 'done' ? (
                                <Check size={11} />
                              ) : (
                                <X size={11} />
                              )}
                              <span className="video-step-label">{st.label}</span>
                              {st.detail && <span className="video-step-detail">{st.detail}</span>}
                              {st.detail && (
                                <button
                                  type="button"
                                  className="video-detail-trigger"
                                  onClick={(e) =>
                                    openDetail(e.currentTarget, {
                                      title: st.label,
                                      badge: {
                                        label: st.status === 'running' ? 'Running' : st.status === 'done' ? 'Done' : 'Error',
                                        tone: st.status === 'running' ? 'warning' : st.status === 'done' ? 'primary' : 'error',
                                      },
                                      sections: [{ label: 'Details', text: st.detail! }],
                                      copyText: `${st.label}\n${st.detail}`,
                                    })
                                  }
                                  aria-label={`Inspect ${st.label} details`}
                                >
                                  <Maximize2 size={10} aria-hidden="true" />
                                </button>
                              )}
                            </li>
                          ))}
                          {hiddenStepCount > 0 && (
                            <li className="video-step-row video-step-overflow">
                              <button
                                type="button"
                                className="video-overflow-expand-btn"
                                onClick={(e) => {
                                  const lines = steps.map(
                                    (s) => `[${s.status.toUpperCase()}] ${s.label}${s.detail ? ` — ${s.detail}` : ''}`
                                  );
                                  openDetail(e.currentTarget, {
                                    title: `Activity Log (${steps.length})`,
                                    sections: [{ label: 'All Steps', text: lines.join('\n'), mono: true }],
                                    copyText: lines.join('\n'),
                                  });
                                }}
                              >
                                <span>+{hiddenStepCount} more in log</span>
                                <Maximize2 size={10} aria-hidden="true" />
                              </button>
                            </li>
                          )}
                        </ul>
                      )}

                      {isPlanning && sections.length > 0 && (
                        <div className="video-sec-pills-live">
                          {sections.map((sec) => {
                            const done = completedSectionIds.includes(sec.id) || sec.shots.some((sh) => Boolean(sh.prompt));
                            return (
                              <span key={sec.id} className={`video-sec-live-pill ${done ? 'is-done' : ''}`}>
                                {sec.label}
                              </span>
                            );
                          })}
                        </div>
                      )}

                      {thoughtStream && (
                        <details className="video-thought-box">
                          <summary className="video-thought-summary">
                            <ChevronRight size={12} className="video-world-chevron" aria-hidden="true" />
                            <span>Director notes</span>
                            <button
                              type="button"
                              className="video-detail-trigger"
                              aria-label="Inspect full Director notes"
                              onClick={(e) => {
                                e.preventDefault();
                                e.stopPropagation();
                                openDetail(e.currentTarget, {
                                  title: 'Director Notes',
                                  sections: [{ text: thoughtStream }],
                                  copyText: thoughtStream,
                                });
                              }}
                            >
                              <Maximize2 size={10} aria-hidden="true" />
                            </button>
                          </summary>
                          <p className="video-thought-text">{thoughtStream}</p>
                        </details>
                      )}
                    </div>
                  )}

                  {/* Producer EDL Summary Card (with full summary + per-shot cut notes popover) */}
                  {wip?.edl?.summary && !hasRunningPipeline && (
                    <div className={`video-edl-card ${isAssemblyStale ? 'is-stale' : ''}`}>
                      <div className="video-edl-head">
                        <span className="video-edl-badge">
                          <Film size={11} aria-hidden="true" />
                          <span>Producer · Cut #{wip.edl.rev}</span>
                        </span>
                        <div className="video-edl-head-right">
                          {isAssemblyStale && <span className="video-edl-stale">Changes pending</span>}
                          <Tooltip title="Full Cut Notes" description="Read Producer summary & per-shot cut notes">
                            <button
                              type="button"
                              className="video-detail-trigger"
                              aria-label="Inspect full Producer cut notes"
                              onClick={(e) => {
                                const edl = wip.edl!;
                                const summaryText = cleanMessage(edl.summary);
                                const cutLines = (edl.cuts ?? [])
                                  .map((c, idx) => {
                                    const matchedShot = shots.find((sh) => sh.id === c.shotId);
                                    const label = matchedShot
                                      ? `Shot ${String(matchedShot.index + 1).padStart(2, '0')}`
                                      : `Cut ${String(idx + 1).padStart(2, '0')}`;
                                    const meta = [
                                      transitionLabel(c.transition),
                                      c.accent !== 'none' ? c.accent : '',
                                      c.trimInSec > 0 ? `in ${c.trimInSec.toFixed(2)}s` : '',
                                    ]
                                      .filter(Boolean)
                                      .join(' · ');
                                    return `${label} (${meta})${c.note ? `: ${cleanMessage(c.note)}` : ''}`;
                                  })
                                  .filter(Boolean);
                                const detailSections: DetailPopoverState['sections'] = [
                                  { label: 'Cut Summary', text: summaryText },
                                  ...(cutLines.length > 0
                                    ? [{ label: `Shot Cuts (${cutLines.length})`, text: cutLines.join('\n'), mono: true }]
                                    : []),
                                ];
                                openDetail(e.currentTarget, {
                                  title: `Producer · Cut #${edl.rev}`,
                                  badge: isAssemblyStale ? { label: 'Changes pending', tone: 'warning' } : { label: 'Current', tone: 'primary' },
                                  sections: detailSections,
                                  copyText: [`Producer Cut #${edl.rev}`, summaryText, ...cutLines].join('\n\n'),
                                });
                              }}
                            >
                              <Maximize2 size={11} aria-hidden="true" />
                            </button>
                          </Tooltip>
                        </div>
                      </div>
                      <p className="video-edl-summary">{cleanMessage(wip.edl.summary)}</p>
                    </div>
                  )}

                  {/* Smart Scrollable Chat History (sticks only when near bottom & growing; never yanks on tab switch) */}
                  <div className="video-chat-wrap">
                    <div
                      ref={chatBodyRef}
                      className="video-chat-body scrollable"
                      aria-live="polite"
                      onScroll={handleChatScroll}
                    >
                      <div ref={chatContentRef} className="video-chat-messages">
                        {allMessages.length === 0 ? (
                          <div className="video-chat-empty">
                            <strong>Direct your music video</strong>
                            <p>
                              Describe a visual concept, mood, or story below — or click Plan to pitch beat-locked scenes and opening sketches across every section.
                            </p>
                          </div>
                        ) : (
                          allMessages.map((m) => (
                            <div key={m.id} className={`video-msg is-${m.role}`}>
                              <span className="video-msg-role">{m.role === 'user' ? 'You' : 'Director'}</span>
                              <p className="video-msg-text">{cleanMessage(m.text)}</p>
                            </div>
                          ))
                        )}
                      </div>
                    </div>

                    {showJumpLatest && (
                      <button
                        type="button"
                        className="video-chat-latest-btn"
                        onClick={jumpChatToLatest}
                        aria-label="Scroll to latest messages"
                      >
                        <ArrowDown size={11} aria-hidden="true" />
                        <span>Latest</span>
                      </button>
                    )}
                  </div>

                  {/* Unmistakable Chat Composer */}
                  <form
                    className="video-chat-composer"
                    onSubmit={(e) => {
                      e.preventDefault();
                      const fd = new FormData(e.currentTarget);
                      const raw = String(fd.get('direction') ?? chatInput);
                      void handlePlanSubmit(raw);
                    }}
                  >
                    {hasPlan && (
                      <div className="video-scope-row" role="group" aria-label="Chat Target">
                        <span className="video-scope-label">Target:</span>
                        <Tooltip title="Whole Song" description="Apply direction across the entire storyboard">
                          <button
                            type="button"
                            className="video-seg-btn"
                            aria-pressed={scope === 'song'}
                            onClick={() => setScope('song')}
                          >
                            Whole Song
                          </button>
                        </Tooltip>
                        {selectedSection && (
                          <Tooltip title={selectedSection.label} description="Revise shots in the selected section only">
                            <button
                              type="button"
                              className="video-seg-btn"
                              aria-pressed={scope === 'section'}
                              onClick={() => setScope('section')}
                            >
                              {selectedSection.label}
                            </button>
                          </Tooltip>
                        )}
                        {selectedShot && (
                          <Tooltip
                            title={`Shot ${String(selectedShot.index + 1).padStart(2, '0')}`}
                            description="Revise the selected shot only"
                          >
                            <button
                              type="button"
                              className="video-seg-btn"
                              aria-pressed={scope === 'shot'}
                              onClick={() => setScope('shot')}
                            >
                              Shot {String(selectedShot.index + 1).padStart(2, '0')}
                            </button>
                          </Tooltip>
                        )}
                      </div>
                    )}

                    <div className="video-composer-row">
                      <textarea
                        name="direction"
                        rows={2}
                        className="video-textarea"
                        value={chatInput}
                        disabled={isPlanningFresh}
                        onChange={(e) => setChatInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && !e.shiftKey) {
                            e.preventDefault();
                            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                            void handlePlanSubmit(e.currentTarget.value);
                          }
                        }}
                        placeholder={
                          hasPlan
                            ? `Chat with Director about ${scope === 'shot' && selectedShot
                              ? `Shot ${String(selectedShot.index + 1).padStart(2, '0')}`
                              : scope === 'section' && selectedSection
                                ? selectedSection.label
                                : 'this song'
                            }…`
                            : 'Describe a style, setting, or story (optional)…'
                        }
                      />
                      <Tooltip title={hasPlan ? 'Send to Director' : 'Plan Storyboard'} shortcut="Enter">
                        <button
                          type="submit"
                          className="video-send-btn"
                          disabled={isPlanningFresh}
                          aria-label={hasPlan ? 'Send message to Director' : 'Plan Storyboard'}
                        >
                          {isPlanning ? (
                            <Loader2 size={14} className="video-spin" />
                          ) : hasPlan ? (
                            <Send size={14} />
                          ) : (
                            <Sparkles size={14} />
                          )}
                        </button>
                      </Tooltip>
                    </div>
                  </form>
                </div>
              )}

              {/* RAIL TAB 2: EDIT SHOT (Scroll-safe on 720p/Mobile + Critic QA + Expandable Prompt Editors) */}
              {railTab === 'shot' && (
                <div className="video-rail-panel is-scrollable scrollable" role="tabpanel" aria-labelledby={`${baseId}-rail-shot`}>
                  {selectedShot ? (
                    <div className="video-inspector">
                      <div className="video-inspector-head">
                        <div className="video-inspector-title">
                          <strong className="video-shot-code">
                            <span className="video-shot-code-full">
                              Shot {String(selectedShot.index + 1).padStart(2, '0')}
                            </span>
                            <span className="video-shot-code-short" aria-hidden="true">
                              S{String(selectedShot.index + 1).padStart(2, '0')}
                            </span>
                          </strong>
                          <span className="video-inspector-sep" aria-hidden="true">·</span>
                          <span className="video-dim">
                            {(selectedShot.endSec - selectedShot.startSec).toFixed(2)}s
                          </span>
                          {renderTakePills(selectedShot, true)}
                        </div>
                        <div className="video-inspector-actions">
                          <Tooltip
                            title={selectedShot.approved ? 'Unlock Shot' : 'Lock Shot'}
                            description={
                              selectedShot.approved
                                ? 'Allow batch renders and Producer to modify this shot'
                                : 'Keep this shot intact during batch renders and assembly'
                            }
                          >
                            <button
                              type="button"
                              className={`video-icon-btn video-lock-btn ${selectedShot.approved ? 'is-locked' : ''}`}
                              aria-pressed={Boolean(selectedShot.approved)}
                              aria-label={selectedShot.approved ? 'Unlock shot' : 'Lock shot'}
                              onClick={() =>
                                void handleShotPatch(selectedShot.id, { approved: !selectedShot.approved })
                              }
                            >
                              {selectedShot.approved ? <Lock size={11} /> : <Unlock size={11} />}
                            </button>
                          </Tooltip>
                          <Tooltip title="Split at Playhead" description="Split this shot at playhead or midpoint" shortcut="S">
                            <button
                              type="button"
                              className="video-icon-btn"
                              disabled={busyShotIds.has(selectedShot.id) || selectedShot.endSec - selectedShot.startSec < 1.7}
                              onClick={() => handleSplitShot(selectedShot)}
                              aria-label="Split shot at playhead"
                            >
                              <Scissors size={11} />
                            </button>
                          </Tooltip>
                          {(() => {
                            const pos = sectionShots.findIndex((s) => s.id === selectedShot.id);
                            const nextInSec = pos >= 0 ? sectionShots[pos + 1] : undefined;
                            const canMerge = Boolean(
                              nextInSec &&
                              !busyShotIds.has(nextInSec.id) &&
                              nextInSec.endSec - selectedShot.startSec <= 15.0
                            );
                            return (
                              <>
                                <Tooltip title="Merge Next" description="Merge with the next shot in this section">
                                  <button
                                    type="button"
                                    className="video-icon-btn"
                                    disabled={busyShotIds.has(selectedShot.id) || !canMerge}
                                    onClick={() => void handleShotPatch(selectedShot.id, { mergeWithNext: true })}
                                    aria-label="Merge with next shot"
                                  >
                                    <Merge size={11} />
                                  </button>
                                </Tooltip>
                                <Tooltip title="Delete Shot" description="Remove shot and extend adjacent shot">
                                  <button
                                    type="button"
                                    className="video-icon-btn is-danger"
                                    disabled={busyShotIds.has(selectedShot.id) || sectionShots.length <= 1}
                                    onClick={() => void handleShotPatch(selectedShot.id, { delete: true })}
                                    aria-label="Delete shot"
                                  >
                                    <Trash2 size={11} />
                                  </button>
                                </Tooltip>
                              </>
                            );
                          })()}
                          {selectedShot.clipUrl && (
                            <Tooltip
                              title={`Download Shot ${String(selectedShot.index + 1).padStart(2, '0')}`}
                              description="Download active take as MP4"
                            >
                              <button
                                type="button"
                                className="video-icon-btn"
                                disabled={downloadingKey !== null}
                                onClick={() => void handleDownloadShot(selectedShot)}
                                aria-label={`Download Shot ${String(selectedShot.index + 1).padStart(2, '0')} MP4`}
                              >
                                {downloadingKey === selectedShot.id ? (
                                  <Loader2 size={11} className="video-spin" />
                                ) : (
                                  <Download size={11} />
                                )}
                              </button>
                            </Tooltip>
                          )}
                          <Tooltip
                            title={
                              selectedShot.clipUrl
                                ? `Re-render Shot (${formatCr(selectedShotCr)})`
                                : `Render Shot (${formatCr(selectedShotCr)})`
                            }
                            description="Render this shot clip at 50 CR ($0.5) per generated minute"
                          >
                            <button
                              type="button"
                              className="video-mini-btn"
                              disabled={busyShotIds.has(selectedShot.id)}
                              onClick={() => void handleRender({ shotId: selectedShot.id })}
                              aria-label={selectedShot.clipUrl ? 'Re-render shot' : 'Render shot'}
                            >
                              {busyShotIds.has(selectedShot.id) ? (
                                <Loader2 size={11} className="video-spin" />
                              ) : (
                                <Clapperboard size={11} aria-hidden="true" />
                              )}
                              <span className="video-btn-label">
                                {busyShotIds.has(selectedShot.id)
                                  ? selectedShot.status === 'queued'
                                    ? 'Queued'
                                    : 'Rendering'
                                  : selectedShot.clipUrl
                                    ? 'Re-render'
                                    : 'Render'}
                              </span>
                            </button>
                          </Tooltip>
                        </div>
                      </div>

                      {/* Compact Critic QA Status Chip + Expandable Notes Popover */}
                      {selectedShot.qa && (() => {
                        const qa = selectedShot.qa!;
                        const tone = qaSummaryTone(qa);
                        const scorePct = formatQaPercent(qa.score);
                        return (
                          <div className={`video-qa-bar is-${tone}`}>
                            <span className="video-qa-badge">
                              {tone === 'primary' ? (
                                <ShieldCheck size={12} aria-hidden="true" />
                              ) : (
                                <AlertTriangle size={12} aria-hidden="true" />
                              )}
                              <span>QA {qaSummaryLabel(qa)}</span>
                              {scorePct && <span className="video-qa-score">{scorePct}</span>}
                            </span>
                            {qa.notes && <span className="video-qa-note">{cleanMessage(qa.notes)}</span>}
                            <Tooltip title="Critic QA Details" description="Inspect full quality metrics & notes">
                              <button
                                type="button"
                                className="video-detail-trigger"
                                onClick={(e) => {
                                  const payload = buildQaDetail(selectedShot);
                                  if (payload) openDetail(e.currentTarget, payload);
                                }}
                                aria-label="Inspect Critic QA notes"
                              >
                                <Maximize2 size={11} aria-hidden="true" />
                              </button>
                            </Tooltip>
                          </div>
                        );
                      })()}

                      {/* 4-Tab Shot Inspector with Visible 1-Word Labels (Frames | Prompt | Cut | Edit) */}
                      <div className="video-shot-subtabs" role="tablist" aria-label="Shot inspector sections">
                        <Tooltip title="Frames & Refs" description="Start/end keyframes and attached references">
                          <button
                            type="button"
                            role="tab"
                            className="video-shot-subtab"
                            aria-selected={shotTab === 'frames'}
                            onClick={() => setShotTab('frames')}
                            aria-label="Frames"
                          >
                            <ImageIcon size={12} aria-hidden="true" />
                            <span className="video-shot-subtab-label">Frames</span>
                          </button>
                        </Tooltip>
                        <Tooltip title="Prompt & Motion" description="Scene, camera, motion, and lip-sync cues">
                          <button
                            type="button"
                            role="tab"
                            className="video-shot-subtab"
                            aria-selected={shotTab === 'prompt'}
                            onClick={() => setShotTab('prompt')}
                            aria-label="Prompt"
                          >
                            <AlignLeft size={12} aria-hidden="true" />
                            <span className="video-shot-subtab-label">Prompt</span>
                          </button>
                        </Tooltip>
                        <Tooltip title="Cut & Timing" description="Takes, trim-in, lip-sync nudge, transition & beat">
                          <button
                            type="button"
                            role="tab"
                            className="video-shot-subtab"
                            aria-selected={shotTab === 'timing'}
                            onClick={() => setShotTab('timing')}
                            aria-label="Cut"
                          >
                            <Sliders size={12} aria-hidden="true" />
                            <span className="video-shot-subtab-label">Cut</span>
                          </button>
                        </Tooltip>
                        <Tooltip title="Clip Edit" description="Restyle, relight, or retake rendered clip">
                          <button
                            type="button"
                            role="tab"
                            className="video-shot-subtab"
                            aria-selected={shotTab === 'edit'}
                            onClick={() => setShotTab('edit')}
                            aria-label="Edit"
                          >
                            <Wand2 size={12} aria-hidden="true" />
                            <span className="video-shot-subtab-label">Edit</span>
                          </button>
                        </Tooltip>
                      </div>

                      {selectedShot.status === 'failed' && selectedShot.error && (
                        <div className="alert alert-error video-shot-error-alert" role="alert">
                          <AlertTriangle size={14} aria-hidden="true" />
                          <span className="video-alert-body">{selectedShot.error}</span>
                          <button
                            type="button"
                            className="video-mini-btn video-retry-btn"
                            disabled={busyShotIds.has(selectedShot.id)}
                            onClick={() => void handleRender({ shotId: selectedShot.id })}
                          >
                            <RefreshCw size={11} />
                            <span>Retry</span>
                          </button>
                        </div>
                      )}

                      {/* SUBTAB 1: FRAMES & ATTACHED REFS */}
                      {shotTab === 'frames' && (
                        <div className="video-shot-pane">
                          <div className="video-frames-head">
                            <span className="video-field-label">Keyframes</span>
                            <div className="video-quality-group" role="group" aria-label="Keyframe resolution">
                              {(['1K', '2K'] as const).map((sz) => (
                                <Tooltip
                                  key={sz}
                                  title={sz === '1K' ? '1K Keyframe' : '2K Keyframe'}
                                  description={sz === '1K' ? 'Fast 1360×768 preview' : 'High-detail 1920×1088 frame'}
                                >
                                  <button
                                    type="button"
                                    className={`video-seg-btn ${frameImageSize === sz ? 'active' : ''}`}
                                    aria-pressed={frameImageSize === sz}
                                    onClick={() => setFrameImageSize(sz)}
                                  >
                                    {sz}
                                  </button>
                                </Tooltip>
                              ))}
                            </div>
                          </div>

                          <div className="video-frames-row">
                            {(['start', 'end'] as const).map((slot) => {
                              const frame = slot === 'start' ? selectedShot.startFrame : selectedShot.endFrame;
                              const slotKey = `${selectedShot.id}:${slot}`;
                              const busy = busyFrames.has(slotKey) || (slot === 'start' && sketchingIds.includes(selectedShot.id));
                              return (
                                <div key={slot} className="video-frame-card">
                                  <div className="video-frame-box">
                                    {frame?.url ? (
                                      <img src={frame.url} alt={`${slot} keyframe`} className="video-frame-img" />
                                    ) : (
                                      <span className="video-frame-empty">
                                        {slot === 'start' ? 'Start' : 'End'}
                                      </span>
                                    )}
                                  </div>
                                  <div className="video-frame-btns">
                                    <Tooltip
                                      title={
                                        frame
                                          ? `New ${slot} frame (${formatCr(VIDEO_COSTS.sketchUnit)})`
                                          : `Sketch ${slot} frame (${formatCr(VIDEO_COSTS.sketchUnit)})`
                                      }
                                      description="Generate fresh frame from frame prompt & refs"
                                    >
                                      <button
                                        type="button"
                                        className="video-mini-btn video-frame-act-btn"
                                        disabled={busy}
                                        onClick={() => void handleGenerateFrame(selectedShot.id, slot, false)}
                                        aria-label={frame ? `New ${slot} frame` : `Sketch ${slot} frame`}
                                      >
                                        {busy ? <Loader2 size={11} className="video-spin" /> : <Sparkles size={11} />}
                                        <span>{frame ? 'New' : 'Sketch'}</span>
                                      </button>
                                    </Tooltip>
                                    {frame && (
                                      <Tooltip
                                        title={`Edit ${slot} image (${formatCr(VIDEO_COSTS.sketchUnit)})`}
                                        description="Modify current image with an instruction"
                                      >
                                        <button
                                          type="button"
                                          className={`video-mini-btn video-frame-act-btn ${frameEditTarget === slot ? 'active' : ''}`}
                                          disabled={busy}
                                          onClick={() => {
                                            setFrameEditTarget((cur) => (cur === slot ? null : slot));
                                            setFrameEditInput('');
                                          }}
                                          aria-label={`Edit ${slot} image`}
                                        >
                                          <Wand2 size={11} />
                                          <span>Edit</span>
                                        </button>
                                      </Tooltip>
                                    )}
                                    <Tooltip title="Upload Image" description="Use a custom keyframe">
                                      <button
                                        type="button"
                                        className="video-mini-btn"
                                        disabled={busy}
                                        onClick={() => triggerUpload(slot, selectedShot.id)}
                                        aria-label={`Upload ${slot} frame`}
                                      >
                                        <Upload size={11} />
                                      </button>
                                    </Tooltip>
                                  </div>
                                </div>
                              );
                            })}
                          </div>

                          {frameEditTarget ? (
                            <form
                              className="video-inline-form"
                              onSubmit={(e) => {
                                e.preventDefault();
                                void handleGenerateFrame(selectedShot.id, frameEditTarget, true);
                              }}
                            >
                              <input
                                name="frameEdit"
                                className="video-input"
                                value={frameEditInput}
                                onChange={(e) => setFrameEditInput(e.target.value)}
                                placeholder={`Edit ${frameEditTarget} image (lighting, pose, prop)…`}
                              />
                              <button
                                type="submit"
                                className="video-mini-btn"
                                disabled={busyFrames.has(`${selectedShot.id}:${frameEditTarget}`)}
                              >
                                Apply
                              </button>
                            </form>
                          ) : (
                            <div className="video-frame-prompt-bar">
                              <span className="video-frame-prompt-preview">
                                {resolveFramePrompt(selectedShot, 'start') || 'No frame prompt yet'}
                              </span>
                              <div className="video-frame-prompt-btns">
                                <Tooltip title="Start Frame Prompt" description="Edit the start keyframe visual prompt">
                                  <button
                                    type="button"
                                    className="video-mini-btn"
                                    onClick={() =>
                                      setPromptEditor({
                                        kind: 'startFrame',
                                        shotId: selectedShot.id,
                                        title: `Shot ${String(selectedShot.index + 1).padStart(2, '0')} · Start Frame`,
                                        value: selectedShot.startFramePrompt ?? selectedShot.prompt,
                                      })
                                    }
                                    aria-label="Edit start frame prompt"
                                  >
                                    <span>Start</span>
                                  </button>
                                </Tooltip>
                                <Tooltip title="End Frame Prompt" description="Edit the end keyframe visual prompt">
                                  <button
                                    type="button"
                                    className="video-mini-btn"
                                    onClick={() =>
                                      setPromptEditor({
                                        kind: 'endFrame',
                                        shotId: selectedShot.id,
                                        title: `Shot ${String(selectedShot.index + 1).padStart(2, '0')} · End Frame`,
                                        value: selectedShot.endFramePrompt ?? '',
                                      })
                                    }
                                    aria-label="Edit end frame prompt"
                                  >
                                    <span>End</span>
                                  </button>
                                </Tooltip>
                              </div>
                            </div>
                          )}

                          {bibleAssets.length > 0 && (() => {
                            const shotAssetIds = Array.isArray(selectedShot.assetIds) ? selectedShot.assetIds : [];
                            return (
                              <div className="video-ref-row">
                                <span className="video-field-label">
                                  Refs ({shotAssetIds.length}/{bibleAssets.length})
                                </span>
                                <div className="video-ref-pills">
                                  {bibleAssets.map((asset) => {
                                    const bound = shotAssetIds.includes(asset.id);
                                    return (
                                      <Tooltip key={asset.id} title={asset.label} description={bound ? 'Remove ref from shot' : 'Attach ref to shot'}>
                                        <button
                                          type="button"
                                          className="video-ref-pill video-ref-thumb-chip"
                                          aria-pressed={bound}
                                          onClick={() => toggleAssetOnShot(asset.id)}
                                        >
                                          <img src={asset.url} alt="" className="video-ref-mini" />
                                          <span>{asset.label}</span>
                                        </button>
                                      </Tooltip>
                                    );
                                  })}
                                </div>
                              </div>
                            );
                          })()}
                        </div>
                      )}

                      {/* SUBTAB 2: SCENE PROMPT, CAMERA, MOTION & VOCAL SYNC */}
                      {shotTab === 'prompt' && (
                        <div className="video-shot-pane">
                          {(selectedShot.vocals?.length ?? 0) > 0 && (
                            <div className={`video-lipsync-box ${selectedShot.lipSync ? 'is-on' : ''}`}>
                              <div className="video-lipsync-head">
                                <Tooltip
                                  title="Lip-Sync Vocals"
                                  description={
                                    selectedShot.lipSync
                                      ? 'Vocal lip-sync enabled for this shot'
                                      : 'Sync character mouth movement to vocal lyrics'
                                  }
                                >
                                  <button
                                    type="button"
                                    className="video-lipsync-toggle"
                                    aria-pressed={Boolean(selectedShot.lipSync)}
                                    onClick={() =>
                                      void handleShotPatch(selectedShot.id, { lipSync: !selectedShot.lipSync })
                                    }
                                  >
                                    <Mic size={12} />
                                    <span>Sync: {selectedShot.lipSync ? 'ON' : 'OFF'}</span>
                                  </button>
                                </Tooltip>
                                {selectedShot.lipSync && selectedShot.syncOffsetMs !== undefined && (
                                  <span className="video-dim">
                                    Lock {selectedShot.syncOffsetMs >= 0 ? `+${selectedShot.syncOffsetMs}` : selectedShot.syncOffsetMs}ms
                                  </span>
                                )}
                              </div>
                              <div className="video-vocal-chips">
                                {(selectedShot.vocals ?? []).slice(0, 5).map((v: Vocal, idx: number) => (
                                  <span key={`${v.songStartMs}-${idx}`} className="video-vocal-chip">
                                    <span className="video-vocal-ms">{(v.localStartMs / 1000).toFixed(2)}s</span>
                                    <span>{v.text}</span>
                                  </span>
                                ))}
                                {(selectedShot.vocals?.length ?? 0) > 5 && (
                                  <Tooltip title="All Vocal Cues" description="Inspect every lyric timestamp in this shot">
                                    <button
                                      type="button"
                                      className="video-vocal-more-btn"
                                      onClick={(e) => {
                                        const allVocals = selectedShot.vocals ?? [];
                                        const fullLine = allVocals.map((v) => v.text).join(' ');
                                        const timed = allVocals
                                          .map((v) => `${(v.localStartMs / 1000).toFixed(2)}s  ${v.text}`)
                                          .join('\n');
                                        openDetail(e.currentTarget, {
                                          title: `Vocals · Shot ${String(selectedShot.index + 1).padStart(2, '0')}`,
                                          subtitle: `${allVocals.length} vocal cues`,
                                          badge: selectedShot.lipSync
                                            ? { label: 'Sync ON', tone: 'accent' }
                                            : { label: 'Sync OFF', tone: 'muted' },
                                          sections: [
                                            { label: 'Lyric Line', text: `“${fullLine}”` },
                                            { label: 'Timestamps', text: timed, mono: true },
                                          ],
                                          copyText: `${fullLine}\n\n${timed}`,
                                        });
                                      }}
                                      aria-label={`View all ${selectedShot.vocals!.length} vocal cues`}
                                    >
                                      <span>+{(selectedShot.vocals?.length ?? 0) - 5}</span>
                                      <Maximize2 size={10} aria-hidden="true" />
                                    </button>
                                  </Tooltip>
                                )}
                              </div>
                              {selectedShot.lipSync && (
                                <input
                                  name="vocalCue"
                                  className="video-input"
                                  value={selectedShot.vocalCue ?? ''}
                                  placeholder="Vocal delivery (e.g. shouts into mic, jaw tense)…"
                                  onChange={(e) => {
                                    const val = e.target.value;
                                    updateWipLocal((prev) => {
                                      if (!prev?.plan) return prev;
                                      const copy = structuredClone(prev);
                                      const hit = copy.plan!.sections.flatMap((s) => s.shots).find((s) => s.id === selectedShot.id);
                                      if (hit) hit.vocalCue = val;
                                      return copy;
                                    });
                                  }}
                                  onBlur={(e) => void handleShotPatch(selectedShot.id, { vocalCue: e.target.value })}
                                />
                              )}
                            </div>
                          )}

                          <div className="video-field video-field-grow">
                            <div className="video-field-head">
                              <div className="video-source-toggle" role="tablist" aria-label="Prompt field">
                                {(
                                  [
                                    { id: 'motion', label: 'Motion' },
                                    { id: 'start', label: 'Start' },
                                    { id: 'end', label: 'End' },
                                  ] as const
                                ).map((tab) => (
                                  <button
                                    key={tab.id}
                                    type="button"
                                    role="tab"
                                    aria-selected={promptField === tab.id}
                                    className={`video-seg-btn ${promptField === tab.id ? 'active' : ''}`}
                                    onClick={() => setPromptField(tab.id)}
                                  >
                                    {tab.label}
                                  </button>
                                ))}
                              </div>
                              <Tooltip
                                title={
                                  promptField === 'motion'
                                    ? 'Expand Motion Prompt'
                                    : promptField === 'start'
                                      ? 'Expand Start Frame Prompt'
                                      : 'Expand End Frame Prompt'
                                }
                                description="Edit in a larger dialog"
                              >
                                <button
                                  type="button"
                                  className="video-detail-trigger"
                                  aria-label="Expand prompt editor"
                                  onClick={() => {
                                    const shotNum = String(selectedShot.index + 1).padStart(2, '0');
                                    if (promptField === 'start') {
                                      setPromptEditor({
                                        kind: 'startFrame',
                                        shotId: selectedShot.id,
                                        title: `Shot ${shotNum} · Start Frame`,
                                        value: selectedShot.startFramePrompt ?? selectedShot.prompt,
                                      });
                                    } else if (promptField === 'end') {
                                      setPromptEditor({
                                        kind: 'endFrame',
                                        shotId: selectedShot.id,
                                        title: `Shot ${shotNum} · End Frame`,
                                        value: selectedShot.endFramePrompt ?? '',
                                      });
                                    } else {
                                      setPromptEditor({
                                        kind: 'scene',
                                        shotId: selectedShot.id,
                                        title: `Shot ${shotNum} · Motion Prompt`,
                                        value: selectedShot.prompt,
                                      });
                                    }
                                  }}
                                >
                                  <Maximize2 size={11} aria-hidden="true" />
                                </button>
                              </Tooltip>
                            </div>
                            <textarea
                              id={`${baseId}-shot-prompt`}
                              name={
                                promptField === 'start'
                                  ? 'startFramePrompt'
                                  : promptField === 'end'
                                    ? 'endFramePrompt'
                                    : 'shotPrompt'
                              }
                              aria-label={
                                promptField === 'start'
                                  ? 'Start frame prompt'
                                  : promptField === 'end'
                                    ? 'End frame prompt'
                                    : 'Motion prompt'
                              }
                              rows={4}
                              className="video-textarea"
                              value={
                                promptField === 'start'
                                  ? (selectedShot.startFramePrompt ?? selectedShot.prompt)
                                  : promptField === 'end'
                                    ? (selectedShot.endFramePrompt ?? '')
                                    : selectedShot.prompt
                              }
                              placeholder={
                                promptField === 'start'
                                  ? 'Opening still frame visual composition, subject, lighting…'
                                  : promptField === 'end'
                                    ? 'Optional closing keyframe visual composition…'
                                    : 'Describe the scene action, camera movement, and atmosphere…'
                              }
                              onChange={(e) => {
                                const val = e.target.value;
                                updateWipLocal((prev) => {
                                  if (!prev?.plan) return prev;
                                  const copy = structuredClone(prev);
                                  const hit = copy.plan!.sections.flatMap((s) => s.shots).find((s) => s.id === selectedShot.id);
                                  if (hit) {
                                    if (promptField === 'start') hit.startFramePrompt = val;
                                    else if (promptField === 'end') hit.endFramePrompt = val;
                                    else hit.prompt = val;
                                  }
                                  return copy;
                                });
                              }}
                              onBlur={(e) => {
                                const val = e.target.value;
                                if (promptField === 'start') {
                                  void handleShotPatch(selectedShot.id, { startFramePrompt: val });
                                } else if (promptField === 'end') {
                                  void handleShotPatch(selectedShot.id, { endFramePrompt: val });
                                } else {
                                  void handleShotPatch(selectedShot.id, { prompt: val });
                                }
                              }}
                            />
                          </div>

                          <div className="video-two-col">
                            <label className="video-field">
                              <span>Camera</span>
                              <input
                                name="shotCamera"
                                className="video-input"
                                value={selectedShot.camera}
                                onChange={(e) => {
                                  const val = e.target.value;
                                  updateWipLocal((prev) => {
                                    if (!prev?.plan) return prev;
                                    const copy = structuredClone(prev);
                                    const hit = copy.plan!.sections.flatMap((s) => s.shots).find((s) => s.id === selectedShot.id);
                                    if (hit) hit.camera = val;
                                    return copy;
                                  });
                                }}
                                onBlur={(e) => void handleShotPatch(selectedShot.id, { camera: e.target.value })}
                              />
                            </label>
                            <label className="video-field">
                              <span>Motion</span>
                              <input
                                name="shotMotion"
                                className="video-input"
                                value={selectedShot.motion}
                                onChange={(e) => {
                                  const val = e.target.value;
                                  updateWipLocal((prev) => {
                                    if (!prev?.plan) return prev;
                                    const copy = structuredClone(prev);
                                    const hit = copy.plan!.sections.flatMap((s) => s.shots).find((s) => s.id === selectedShot.id);
                                    if (hit) hit.motion = val;
                                    return copy;
                                  });
                                }}
                                onBlur={(e) => void handleShotPatch(selectedShot.id, { motion: e.target.value })}
                              />
                            </label>
                          </div>
                        </div>
                      )}

                      {/* SUBTAB 3: TIMING, TAKES, CUT & BEAT ACCENT */}
                      {shotTab === 'timing' && (
                        <div className="video-shot-pane">
                          {(selectedShot.clipUrl || (selectedShot.takes?.length ?? 0) > 1) && (
                            <div className="video-nle-strip">
                              {(selectedShot.takes?.length ?? 0) > 1 && (
                                <div className="video-take-group" role="group" aria-label="Shot Takes">
                                  {selectedShot.takes!.map((tk, idx) => (
                                    <Tooltip key={tk.id} title={`Take ${idx + 1}`} description={tk.resolution}>
                                      <button
                                        type="button"
                                        className="video-seg-btn"
                                        aria-pressed={(selectedShot.activeTakeId ?? selectedShot.clipKey) === tk.id || selectedShot.clipUrl === tk.url}
                                        onClick={() => void handleShotPatch(selectedShot.id, { activeTakeId: tk.id })}
                                      >
                                        T{idx + 1}
                                      </button>
                                    </Tooltip>
                                  ))}
                                </div>
                              )}

                              <div className="video-nudge-group" role="group" aria-label="Trim In">
                                <span className="video-nudge-label">In</span>
                                <Tooltip title="Trim In −0.1s" description="Start clip 0.1s earlier">
                                  <button
                                    type="button"
                                    className="video-nudge-btn"
                                    aria-label="Decrease trim in"
                                    onClick={() =>
                                      void handleShotPatch(selectedShot.id, {
                                        trimInSec: Math.max(0, Math.round(((selectedShot.trimInSec ?? 0) - 0.1) * 100) / 100),
                                      })
                                    }
                                  >
                                    −
                                  </button>
                                </Tooltip>
                                <span className="video-nudge-val">{(selectedShot.trimInSec ?? 0).toFixed(2)}s</span>
                                <Tooltip title="Trim In +0.1s" description="Start clip 0.1s later">
                                  <button
                                    type="button"
                                    className="video-nudge-btn"
                                    aria-label="Increase trim in"
                                    onClick={() =>
                                      void handleShotPatch(selectedShot.id, {
                                        trimInSec: Math.min(10, Math.round(((selectedShot.trimInSec ?? 0) + 0.1) * 100) / 100),
                                      })
                                    }
                                  >
                                    +
                                  </button>
                                </Tooltip>
                              </div>

                              {selectedShot.lipSync && (
                                <div className="video-nudge-group" role="group" aria-label="Lip-Sync Nudge">
                                  <span className="video-nudge-label">Sync</span>
                                  <Tooltip title="Sync −50ms" description="Shift vocal lip-sync earlier by 50ms">
                                    <button
                                      type="button"
                                      className="video-nudge-btn"
                                      aria-label="Shift sync earlier by 50ms"
                                      onClick={() =>
                                        void handleShotPatch(selectedShot.id, {
                                          syncNudgeMs: Math.max(-500, (selectedShot.syncNudgeMs ?? 0) - 50),
                                        })
                                      }
                                    >
                                      −
                                    </button>
                                  </Tooltip>
                                  <span className="video-nudge-val">
                                    {(selectedShot.syncNudgeMs ?? 0) >= 0
                                      ? `+${selectedShot.syncNudgeMs ?? 0}`
                                      : selectedShot.syncNudgeMs}
                                    ms
                                  </span>
                                  <Tooltip title="Sync +50ms" description="Shift vocal lip-sync later by 50ms">
                                    <button
                                      type="button"
                                      className="video-nudge-btn"
                                      aria-label="Shift sync later by 50ms"
                                      onClick={() =>
                                        void handleShotPatch(selectedShot.id, {
                                          syncNudgeMs: Math.min(500, (selectedShot.syncNudgeMs ?? 0) + 50),
                                        })
                                      }
                                    >
                                      +
                                    </button>
                                  </Tooltip>
                                </div>
                              )}
                            </div>
                          )}

                          {selectedEdlCut?.note && (
                            <div className="video-edl-cut-row">
                              <span className="video-edl-cut-badge">Producer</span>
                              <span className="video-edl-cut-note">{cleanMessage(selectedEdlCut.note)}</span>
                              <Tooltip title="Producer Cut Note" description="Inspect full cut note for this shot">
                                <button
                                  type="button"
                                  className="video-detail-trigger"
                                  aria-label="Inspect Producer cut note"
                                  onClick={(e) => {
                                    const cut = selectedEdlCut!;
                                    const meta = [
                                      `Transition: ${transitionLabel(cut.transition)} (${cut.transitionFrames}f)`,
                                      `Accent: ${ACCENTS.find((a) => a.value === cut.accent)?.label ?? cut.accent}`,
                                      `Trim In: ${cut.trimInSec.toFixed(2)}s · Speed: ${cut.speedFactor.toFixed(2)}×`,
                                    ].join('\n');
                                    openDetail(e.currentTarget, {
                                      title: `Producer Cut · Shot ${String(selectedShot.index + 1).padStart(2, '0')}`,
                                      sections: [
                                        { label: 'Cut Settings', text: meta, mono: true },
                                        { label: 'Note', text: cleanMessage(cut.note!) },
                                      ],
                                      copyText: `${meta}\n\n${cleanMessage(cut.note!)}`,
                                    });
                                  }}
                                >
                                  <Maximize2 size={11} aria-hidden="true" />
                                </button>
                              </Tooltip>
                            </div>
                          )}

                          <div className="video-three-col">
                            <div className="video-field">
                              <span>Source</span>
                              <Select
                                value={selectedShot.mode}
                                onValueChange={(v) => void handleShotPatch(selectedShot.id, { mode: v as Mode })}
                              >
                                <SelectTrigger className="video-select select-field-trigger" aria-label="Shot source">
                                  <span className="select-field-label">
                                    {selectedShot.mode === 'image' ? 'Keyframe' : selectedShot.mode === 'refs' ? 'Refs' : 'Prompt'}
                                  </span>
                                  <ChevronDown size={11} aria-hidden="true" />
                                </SelectTrigger>
                                <SelectContent sheetTitle="SHOT SOURCE">
                                  <SelectItem value="image">Keyframe</SelectItem>
                                  <SelectItem value="refs">Refs</SelectItem>
                                  <SelectItem value="text">Prompt</SelectItem>
                                </SelectContent>
                              </Select>
                            </div>
                            <div className="video-field">
                              <span>Cut</span>
                              <Select
                                value={selectedShot.transition}
                                onValueChange={(v) =>
                                  void handleShotPatch(selectedShot.id, { transition: v as Transition })
                                }
                              >
                                <SelectTrigger className="video-select select-field-trigger" aria-label="Shot transition">
                                  <span className="select-field-label">
                                    {TRANSITIONS.find((tx) => tx.value === selectedShot.transition)?.label ?? selectedShot.transition}
                                  </span>
                                  <ChevronDown size={11} aria-hidden="true" />
                                </SelectTrigger>
                                <SelectContent sheetTitle="SHOT TRANSITION">
                                  {TRANSITIONS.map((tx) => (
                                    <SelectItem key={tx.value} value={tx.value}>
                                      {tx.label}
                                    </SelectItem>
                                  ))}
                                </SelectContent>
                              </Select>
                            </div>
                            <div className="video-field">
                              <span>Beat</span>
                              <Select
                                value={selectedShot.accent}
                                onValueChange={(v) =>
                                  void handleShotPatch(selectedShot.id, { accent: v as Accent })
                                }
                              >
                                <SelectTrigger className="video-select select-field-trigger" aria-label="Beat accent">
                                  <span className="select-field-label">
                                    {ACCENTS.find((ac) => ac.value === selectedShot.accent)?.label ?? selectedShot.accent}
                                  </span>
                                  <ChevronDown size={11} aria-hidden="true" />
                                </SelectTrigger>
                                <SelectContent sheetTitle="BEAT ACCENT" align="end">
                                  {ACCENTS.map((ac) => (
                                    <SelectItem key={ac.value} value={ac.value}>
                                      {ac.label}
                                    </SelectItem>
                                  ))}
                                </SelectContent>
                              </Select>
                            </div>
                          </div>
                        </div>
                      )}

                      {/* SUBTAB 4: SURGICAL CLIP EDIT */}
                      {shotTab === 'edit' && (
                        <div className="video-shot-pane">
                          {selectedShot.clipUrl ? (
                            <form
                              className="video-clip-edit-stack"
                              onSubmit={(e) => {
                                e.preventDefault();
                                void handleEditClip();
                              }}
                            >
                              <div className="video-edit-mode-grid" role="radiogroup" aria-label="Edit mode">
                                {EDIT_KINDS.map((k) => (
                                  <Tooltip key={k.value} title={k.label} description={k.description}>
                                    <button
                                      type="button"
                                      role="radio"
                                      aria-checked={clipEditKind === k.value}
                                      className={`video-seg-btn ${clipEditKind === k.value ? 'active' : ''}`}
                                      disabled={busyShotIds.has(selectedShot.id)}
                                      onClick={() => setClipEditKind(k.value as EditKind)}
                                    >
                                      {k.label}
                                    </button>
                                  </Tooltip>
                                ))}
                              </div>
                              {clipEditKind === 'retake' && (() => {
                                const rawMax =
                                  typeof selectedShot.qa?.durationSec === 'number' && Number.isFinite(selectedShot.qa.durationSec)
                                    ? selectedShot.qa.durationSec
                                    : typeof selectedShot.renderSec === 'number' && Number.isFinite(selectedShot.renderSec)
                                      ? selectedShot.renderSec
                                      : Math.max(1, selectedShot.endSec - selectedShot.startSec);
                                const retakeMax = Math.max(1, Number((Number.isFinite(rawMax) ? rawMax : 5).toFixed(1)));
                                return (
                                  <div className="video-retake-bounds" aria-label="Retake window in seconds">
                                    <span className="video-dim">Window</span>
                                    <input
                                      type="number"
                                      step="0.1"
                                      min="0"
                                      max={retakeMax}
                                      className="video-input video-retake-num"
                                      aria-label="Retake start seconds"
                                      value={retakeFrom}
                                      disabled={busyShotIds.has(selectedShot.id)}
                                      onChange={(e) => setRetakeFrom(e.target.value)}
                                    />
                                    <span className="video-dim">–</span>
                                    <input
                                      type="number"
                                      step="0.1"
                                      min="0.5"
                                      max={retakeMax}
                                      className="video-input video-retake-num"
                                      aria-label="Retake end seconds"
                                      value={retakeTo}
                                      disabled={busyShotIds.has(selectedShot.id)}
                                      onChange={(e) => setRetakeTo(e.target.value)}
                                    />
                                    <span className="video-dim">s</span>
                                  </div>
                                );
                              })()}
                              <div className="video-field video-field-grow">
                                <div className="video-field-head">
                                  <label htmlFor={`${baseId}-clip-edit`} className="video-field-label">
                                    Instruction
                                  </label>
                                  <Tooltip title="Expand Edit Prompt" description="Write clip edit instruction in a larger dialog">
                                    <button
                                      type="button"
                                      className="video-detail-trigger"
                                      aria-label="Expand clip edit prompt editor"
                                      onClick={() =>
                                        setPromptEditor({
                                          kind: 'clipEdit',
                                          shotId: selectedShot.id,
                                          title: `Shot ${String(selectedShot.index + 1).padStart(2, '0')} · Clip Edit`,
                                          value: clipEditInput,
                                        })
                                      }
                                    >
                                      <Maximize2 size={11} aria-hidden="true" />
                                    </button>
                                  </Tooltip>
                                </div>
                                <textarea
                                  id={`${baseId}-clip-edit`}
                                  name="clipEdit"
                                  rows={3}
                                  className="video-textarea"
                                  value={clipEditInput}
                                  disabled={busyShotIds.has(selectedShot.id)}
                                  onChange={(e) => setClipEditInput(e.target.value)}
                                  placeholder={
                                    clipEditKind === 'retake'
                                      ? 'Describe action for this window…'
                                      : 'Edit clip (style, lighting, props)…'
                                  }
                                />
                              </div>
                              <button
                                type="submit"
                                className="video-primary-btn"
                                disabled={busyShotIds.has(selectedShot.id) || !clipEditInput.trim()}
                              >
                                {busyShotIds.has(selectedShot.id) ? <Loader2 size={12} className="video-spin" /> : <Wand2 size={12} />}
                                <span>Apply · {formatCr(selectedShotCr)}</span>
                              </button>
                            </form>
                          ) : (
                            <div className="video-clip-edit-empty">
                              <strong>Render shot first</strong>
                              <p>Render this shot to unlock restyle, relight, and windowed retakes.</p>
                              <button
                                type="button"
                                className="video-primary-btn"
                                disabled={busyShotIds.has(selectedShot.id) || isPlanningFresh}
                                onClick={() => void handleRender({ shotId: selectedShot.id })}
                              >
                                {busyShotIds.has(selectedShot.id) ? (
                                  <Loader2 size={12} className="video-spin" />
                                ) : (
                                  <Clapperboard size={12} aria-hidden="true" />
                                )}
                                <span>{busyShotIds.has(selectedShot.id) ? 'Rendering…' : 'Render Shot'}</span>
                              </button>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="video-chat-empty">
                      <strong>No shot selected</strong>
                      <p>Plan your storyboard first, then click any shot to edit its sketch, lyrics sync, camera, or cut.</p>
                    </div>
                  )}
                </div>
              )}

              {/* RAIL TAB 3: REFERENCES (Scroll-safe on 720p/Mobile, Primary Generate vs Ghost Upload) */}
              {railTab === 'refs' && (
                <div className="video-rail-panel is-scrollable scrollable" role="tabpanel" aria-labelledby={`${baseId}-rail-refs`}>
                  <div className="video-assets-grid">
                    {bibleAssets.map((asset) => {
                      const bound = Boolean(Array.isArray(selectedShot?.assetIds) && selectedShot.assetIds.includes(asset.id));
                      const isUserRef = Boolean(asset.userProvided || asset.source === 'uploaded');
                      const busyAsset = busyFrames.has(`asset:${asset.id}`);
                      return (
                        <div key={asset.id} className={`video-asset-card ${bound ? 'is-bound' : ''}`}>
                          <Tooltip
                            title={asset.label}
                            description={
                              selectedShot
                                ? bound
                                  ? 'Attached to selected shot — click to remove'
                                  : 'Click to attach to selected shot'
                                : 'Visual reference'
                            }
                          >
                            <button
                              type="button"
                              className="video-asset-img-btn"
                              onClick={() => selectedShot && toggleAssetOnShot(asset.id)}
                              aria-label={bound ? `Unbind ${asset.label} from shot` : `Attach ${asset.label} to shot`}
                              aria-pressed={bound}
                            >
                              <img
                                src={asset.url}
                                alt={asset.label}
                                className="video-asset-img"
                              />
                              <span className={`video-ref-role-badge ${isUserRef ? 'is-user' : ''}`}>
                                {assetRoleLabel(asset.role)}
                              </span>
                            </button>
                          </Tooltip>
                          <div className="video-asset-meta">
                            <Tooltip title={asset.label}>
                              <span className="video-asset-label">{asset.label}</span>
                            </Tooltip>
                            <div className="video-asset-meta-actions">
                              <Tooltip
                                title={`Edit ${asset.label} (${formatCr(VIDEO_COSTS.sketchUnit)})`}
                                description="Edit or regenerate this reference"
                              >
                                <button
                                  type="button"
                                  className="video-clear-btn"
                                  disabled={busyAsset}
                                  onClick={() =>
                                    setEditingAsset({
                                      assetId: asset.id,
                                      label: asset.label,
                                      role: asset.role,
                                      url: asset.url,
                                      mode: 'edit',
                                      prompt: '',
                                      savedPrompt: asset.prompt ?? '',
                                      imageSize: assetImageSize,
                                    })
                                  }
                                  aria-label={`Edit ${asset.label}`}
                                >
                                  {busyAsset ? <Loader2 size={11} className="video-spin" /> : <Wand2 size={11} />}
                                </button>
                              </Tooltip>
                              <Tooltip title={`Remove ${asset.label}`}>
                                <button
                                  type="button"
                                  className="video-clear-btn is-danger"
                                  disabled={busyAsset}
                                  onClick={async () => {
                                    try {
                                      const next = await removeAsset(song.id, asset.id);
                                      applyWip(next);
                                    } catch (err: any) {
                                      toast.error(err?.message || 'Could not remove reference');
                                    }
                                  }}
                                  aria-label={`Remove ${asset.label}`}
                                >
                                  <Trash2 size={11} />
                                </button>
                              </Tooltip>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  {bibleAssets.length < MAX_ASSETS && (
                    <div className="video-asset-form">
                      <div className="video-two-col">
                        <input
                          name="assetLabel"
                          className="video-input"
                          value={newAssetLabel}
                          onChange={(e) => setNewAssetLabel(e.target.value)}
                          placeholder="Name (e.g. Lead Singer)"
                        />
                        <Select
                          value={newAssetRole}
                          onValueChange={(v) => setNewAssetRole(v as Asset['role'])}
                        >
                          <SelectTrigger className="video-select select-field-trigger" aria-label="Reference role">
                            <span className="select-field-label">
                              {assetRoleLabel(newAssetRole)}
                            </span>
                            <ChevronDown size={11} aria-hidden="true" />
                          </SelectTrigger>
                          <SelectContent sheetTitle="REFERENCE ROLE" align="end">
                            <SelectItem value="character">Character</SelectItem>
                            <SelectItem value="world">Location</SelectItem>
                            <SelectItem value="style">Style</SelectItem>
                            <SelectItem value="prop">Prop</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                      <textarea
                        name="assetPrompt"
                        rows={2}
                        className="video-textarea"
                        value={newAssetPrompt}
                        onChange={(e) => setNewAssetPrompt(e.target.value)}
                        placeholder="Describe reference sheet to generate…"
                      />
                      <div className="video-asset-actions">
                        <Tooltip title={`Generate Reference (${formatCr(VIDEO_COSTS.sketchUnit)})`} description="Create a consistent visual reference from prompt">
                          <button
                            type="button"
                            className="video-primary-btn"
                            disabled={busyFrames.has('asset') || !newAssetPrompt.trim()}
                            onClick={() => void handleGenerateAsset()}
                          >
                            {busyFrames.has('asset') ? <Loader2 size={12} className="video-spin" /> : <Plus size={12} />}
                            <span>Generate · {formatCr(VIDEO_COSTS.sketchUnit)}</span>
                          </button>
                        </Tooltip>
                        <div className="video-quality-group" role="group" aria-label="Reference resolution">
                          {(['1K', '2K'] as const).map((sz) => (
                            <Tooltip
                              key={sz}
                              title={sz === '2K' ? '2K Reference' : '1K Reference'}
                              description={sz === '2K' ? 'High-detail 1920×1088 sheet' : 'Fast 1360×768 sheet'}
                            >
                              <button
                                type="button"
                                className={`video-seg-btn ${assetImageSize === sz ? 'active' : ''}`}
                                aria-pressed={assetImageSize === sz}
                                onClick={() => setAssetImageSize(sz)}
                              >
                                {sz}
                              </button>
                            </Tooltip>
                          ))}
                        </div>
                        <Tooltip title="Upload Reference" description="Upload a custom character, location, or style image">
                          <button
                            type="button"
                            className="video-ghost-btn"
                            disabled={busyFrames.has('asset')}
                            onClick={() => triggerUpload('asset', undefined, newAssetRole)}
                          >
                            <Upload size={12} />
                            <span>Upload</span>
                          </button>
                        </Tooltip>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </aside>
          </div>
        </>
      )}

      {/* Mobile Bottom Focus Switcher (5-button nav preserved intact; unified via focusPane) */}
      <nav className="video-mobile-nav" aria-label="Studio Views">
        {(
          [
            { id: 'player', label: 'Player', icon: Film },
            { id: 'storyboard', label: 'Board', icon: Layers },
            { id: 'director', label: 'Director', icon: Sparkles },
            { id: 'shot', label: 'Shot', icon: Sliders },
            { id: 'refs', label: 'Refs', icon: ImageIcon },
          ] as const
        ).map((item) => {
          const Icon = item.icon;
          const active = mobilePane === item.id;
          return (
            <button
              key={item.id}
              type="button"
              className={`video-mobile-btn ${active ? 'is-active' : ''}`}
              aria-current={active ? 'page' : undefined}
              onClick={() => focusPane(item.id)}
            >
              <Icon size={14} aria-hidden="true" />
              <span>{item.label}</span>
            </button>
          );
        })}
      </nav>

      {/* Gated Overflow Project Actions Popover / Mobile Sheet (role="dialog", plain action buttons) */}
      <Popover
        open={overflowOpen && hasOverflowActions}
        onClose={() => setOverflowOpen(false)}
        anchorRef={overflowBtnRef}
        placement="bottom"
        align="end"
        mobileSheet
        sheetTitle="Project Actions"
        role="dialog"
        ariaLabel="Project actions"
        className="video-overflow-menu"
      >
        <div className="video-menu-quality-row">
          <span className="video-field-label">Quality</span>
          <div className="video-quality-group" role="group" aria-label="Video Quality">
            {QUALITIES.map((q) => (
              <button
                key={q.value}
                type="button"
                className="video-seg-btn"
                aria-pressed={(wip?.quality ?? '720p') === q.value}
                disabled={isAssembling}
                onClick={() => void handleQualityChange(q.value)}
              >
                {q.label}
              </button>
            ))}
          </div>
        </div>

        {hasPlan && unsketchedCount > 0 && (
          <button
            type="button"
            className="video-menu-item"
            disabled={isSketchingAll}
            onClick={() => {
              setOverflowOpen(false);
              setSketchChoiceMode('half');
              setSketchModalOpen(true);
            }}
          >
            <ImageIcon size={14} aria-hidden="true" />
            <span>Sketch Frames ({unsketchedCount} · {formatCr(sketchEstimate.halfCr)}–{formatCr(sketchEstimate.allCr)})</span>
          </button>
        )}

        {hasPlan && heroCta !== 'render' && (
          <button
            type="button"
            className="video-menu-item"
            disabled={isPlanningFresh || isAssembling}
            onClick={() => {
              setOverflowOpen(false);
              void handleRender({ onlyUnrendered: readyCount > 0 && remainingRenderCount > 0 });
            }}
          >
            <Clapperboard size={14} aria-hidden="true" />
            <span>{remainingRenderCount > 0 ? `Render Left (${remainingRenderCount})` : 'Re-render Clips'}</span>
          </button>
        )}

        {hasPlan && readyCount > 0 && heroCta !== 'assemble' && (
          <button
            type="button"
            className={`video-menu-item ${isAssemblyStale ? 'is-warning' : ''}`}
            disabled={isAssembling}
            onClick={() => {
              setOverflowOpen(false);
              openUpscaleDialog('assemble');
            }}
          >
            <Film size={14} aria-hidden="true" />
            <span>{hasAssembledMaster ? 'Re-assemble Master' : 'Assemble Master'}</span>
          </button>
        )}

        {hasPlan && hasAssembledMaster && heroCta !== 'save' && (
          <button
            type="button"
            className="video-menu-item"
            disabled={busySaving || isAssembling}
            onClick={() => {
              setOverflowOpen(false);
              openUpscaleDialog('save');
            }}
          >
            <Save size={14} aria-hidden="true" />
            <span>Save to Song</span>
          </button>
        )}

        {downloadableUrl && (
          <button
            type="button"
            className="video-menu-item"
            disabled={downloadingKey !== null}
            onClick={() => {
              setOverflowOpen(false);
              void handleDownload();
            }}
          >
            <Download size={14} aria-hidden="true" />
            <span>Download MP4</span>
          </button>
        )}

        {hasPlan && (
          <button
            type="button"
            className="video-menu-item is-danger"
            disabled={busySaving}
            onClick={() => {
              setOverflowOpen(false);
              setDiscardConfirmOpen(true);
            }}
          >
            <Trash2 size={14} aria-hidden="true" />
            <span>Discard Draft</span>
          </button>
        )}
      </Popover>

      {/* Reusable Read-Only Click/Tap Detail Popover / Mobile Sheet (Selectable text + Copy + Edit Shot jump) */}
      <Popover
        open={Boolean(detailPopover)}
        onClose={() => setDetailPopover(null)}
        anchorRef={detailAnchorRef}
        placement="bottom"
        align="end"
        mobileSheet
        sheetTitle={detailPopover?.title}
        role="dialog"
        ariaLabel={detailPopover?.title ?? 'Details'}
        className="video-detail-popover"
      >
        {detailPopover && (
          <div className="video-detail-content">
            <div className="video-detail-head">
              <div className="video-detail-titles">
                <strong className="video-detail-title">{detailPopover.title}</strong>
                {detailPopover.subtitle && <span className="video-detail-sub">{detailPopover.subtitle}</span>}
              </div>
              {detailPopover.badge && (
                <span className={`video-detail-badge is-${detailPopover.badge.tone ?? 'muted'}`}>
                  {detailPopover.badge.label}
                </span>
              )}
              <button
                type="button"
                className="video-clear-btn video-detail-close"
                onClick={() => setDetailPopover(null)}
                aria-label="Close details"
              >
                <X size={13} />
              </button>
            </div>

            {detailPopover.subtitle && (
              <div className="video-detail-sheet-meta">
                <span className="video-detail-sub">{detailPopover.subtitle}</span>
                {detailPopover.badge && (
                  <span className={`video-detail-badge is-${detailPopover.badge.tone ?? 'muted'}`}>
                    {detailPopover.badge.label}
                  </span>
                )}
              </div>
            )}

            <div className="video-detail-body scrollable">
              {detailPopover.sections.map((sec, idx) => (
                <div key={idx} className="video-detail-section">
                  {sec.label && <span className="video-detail-label">{sec.label}</span>}
                  <p className={`video-detail-text ${sec.mono ? 'is-mono' : ''}`}>{sec.text}</p>
                </div>
              ))}
            </div>

            <div className="video-detail-actions">
              <button type="button" className="video-mini-btn" onClick={() => void handleCopyDetail()}>
                {detailCopied ? <Check size={12} /> : <Copy size={12} />}
                <span>{detailCopied ? 'Copied' : 'Copy'}</span>
              </button>
              {detailPopover.shotId && (
                <button
                  type="button"
                  className="video-primary-btn"
                  onClick={() => {
                    const target = shots.find((sh) => sh.id === detailPopover.shotId);
                    setDetailPopover(null);
                    if (target) selectShot(target, true);
                  }}
                >
                  <Sliders size={12} />
                  <span>Edit Shot</span>
                </button>
              )}
            </div>
          </div>
        )}
      </Popover>

      {/* Expandable Scene, Frame & Clip Edit Prompt Modal */}
      <Modal
        isOpen={Boolean(promptEditor)}
        onClose={() => setPromptEditor(null)}
        title={promptEditor?.title ?? 'Edit Prompt'}
        size="md"
      >
        {promptEditor && (
          <div className="video-prompt-modal-body">
            <textarea
              rows={10}
              className="video-textarea video-modal-textarea"
              value={promptEditor.value}
              onChange={(e) => setPromptEditor((prev) => (prev ? { ...prev, value: e.target.value } : null))}
              placeholder={
                promptEditor.kind === 'scene'
                  ? 'Describe the scene action, camera movement, lighting, and atmosphere…'
                  : promptEditor.kind === 'startFrame'
                    ? 'Describe the opening keyframe composition, subject, lighting, and palette…'
                    : promptEditor.kind === 'endFrame'
                      ? 'Describe the closing keyframe composition, subject, and lighting…'
                      : 'Describe how to transform or retake this rendered clip…'
              }
            />
            <div className="modal-footer-row">
              <Button variant="ghost" size="sm" onClick={() => setPromptEditor(null)}>
                Cancel
              </Button>
              <Button variant="primary" size="sm" onClick={handleSavePromptEditor}>
                {promptEditor.kind === 'clipEdit' ? 'Done' : 'Save Prompt'}
              </Button>
            </div>
          </div>
        )}
      </Modal>

      {/* Edit / Regenerate Visual Reference Modal */}
      <Modal
        isOpen={Boolean(editingAsset)}
        onClose={() => setEditingAsset(null)}
        title={editingAsset ? `Reference · ${editingAsset.label}` : 'Edit Reference'}
        size="sm"
      >
        {editingAsset && (
          <form
            className="video-asset-edit-modal"
            onSubmit={(e) => {
              e.preventDefault();
              void handleUpdateAsset();
            }}
          >
            <div className="video-asset-edit-head">
              <div className="video-asset-edit-thumb-wrap">
                <img src={editingAsset.url} alt={editingAsset.label} className="video-asset-edit-thumb" />
                <span className="video-ref-role-badge">{assetRoleLabel(editingAsset.role)}</span>
              </div>
              <div className="video-asset-edit-controls">
                <div className="video-source-toggle" role="group" aria-label="Reference update mode">
                  {(
                    [
                      { id: 'edit', label: 'Edit' },
                      { id: 'regenerate', label: 'Regenerate' },
                    ] as const
                  ).map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      className={`video-seg-btn ${editingAsset.mode === m.id ? 'active' : ''}`}
                      aria-pressed={editingAsset.mode === m.id}
                      onClick={() =>
                        setEditingAsset((prev) => {
                          if (!prev || prev.mode === m.id) return prev;
                          const nextPrompt =
                            m.id === 'regenerate'
                              ? prev.prompt.trim() || prev.savedPrompt
                              : prev.prompt === prev.savedPrompt
                                ? ''
                                : prev.prompt;
                          return { ...prev, mode: m.id, prompt: nextPrompt };
                        })
                      }
                    >
                      {m.label}
                    </button>
                  ))}
                </div>
                <div className="video-quality-group" role="group" aria-label="Reference output size">
                  {(['1K', '2K'] as const).map((sz) => (
                    <button
                      key={sz}
                      type="button"
                      className={`video-seg-btn ${editingAsset.imageSize === sz ? 'active' : ''}`}
                      aria-pressed={editingAsset.imageSize === sz}
                      onClick={() => setEditingAsset((prev) => (prev ? { ...prev, imageSize: sz } : null))}
                    >
                      {sz}
                    </button>
                  ))}
                </div>
              </div>
            </div>
            <textarea
              rows={4}
              className="video-textarea"
              value={editingAsset.prompt}
              onChange={(e) =>
                setEditingAsset((prev) => (prev ? { ...prev, prompt: e.target.value } : null))
              }
              placeholder={
                editingAsset.mode === 'edit'
                  ? 'Describe what to change (lighting, outfit, pose, angle)…'
                  : 'Describe the reference sheet to generate fresh…'
              }
              aria-label="Reference prompt"
            />
            <div className="modal-footer-row">
              <Button variant="ghost" size="sm" onClick={() => setEditingAsset(null)}>
                Cancel
              </Button>
              <Button
                type="submit"
                variant="primary"
                size="sm"
                disabled={busyFrames.has(`asset:${editingAsset.assetId}`) || !editingAsset.prompt.trim()}
              >
                {busyFrames.has(`asset:${editingAsset.assetId}`) ? (
                  <Loader2 size={12} className="video-spin" />
                ) : (
                  <Wand2 size={12} />
                )}
                <span>
                  {editingAsset.mode === 'edit' ? 'Apply' : 'Regenerate'} · {formatCr(VIDEO_COSTS.sketchUnit)}
                </span>
              </Button>
            </div>
          </form>
        )}
      </Modal>

      {/* 3-Concept Visual Selection & Iteration Modal (Zero-Scroll Desktop + Mobile) */}
      <Modal
        isOpen={conceptsModalOpen && hasPendingConcepts}
        onClose={() => setConceptsModalOpen(false)}
        title="Choose Visual Concept"
        headerMeta={(() => {
          const board = wip?.concepts;
          const freeLeft = Math.max(0, (board?.maxFreeEdits ?? 3) - (board?.editsUsed ?? 0));
          return (
            <span className={`video-concept-quota ${freeLeft === 0 ? 'is-paid' : ''}`}>
              {freeLeft > 0
                ? `${freeLeft} free edit${freeLeft === 1 ? '' : 's'} left`
                : `Edits paid · ${formatCr(conceptEditScope === 'all' ? VIDEO_COSTS.conceptsAll : VIDEO_COSTS.conceptsSingle)}`}
            </span>
          );
        })()}
        size="xl"
        className="video-concepts-modal"
      >
        {(() => {
          const board = wip?.concepts;
          const freeLeft = Math.max(0, (board?.maxFreeEdits ?? 3) - (board?.editsUsed ?? 0));
          const activeConceptId = selectedConceptId ?? conceptOptions[0]?.id ?? null;
          const paidFollowUpCr =
            conceptEditScope === 'all' ? VIDEO_COSTS.conceptsAll : VIDEO_COSTS.conceptsSingle;
          const busyConceptAction = isConcepting || busyApprovingConcept;

          return (
            <div className="video-concepts-shell">
              {/* Mobile-only compact 3-concept tab switcher */}
              <div className="video-concepts-tabs" role="tablist" aria-label="Visual concepts">
                {conceptOptions.map((c, idx) => {
                  const selected = c.id === activeConceptId;
                  return (
                    <button
                      key={c.id}
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      className={`video-concepts-tab ${selected ? 'is-selected' : ''}`}
                      onClick={() => setSelectedConceptId(c.id)}
                    >
                      <span className="video-concepts-tab-num">{idx + 1}</span>
                      <span className="video-concepts-tab-title">{c.title}</span>
                    </button>
                  );
                })}
              </div>

              {/* Desktop 3-column grid / Mobile active single-card stage */}
              <div className="video-concepts-grid" role="radiogroup" aria-label="Select a visual concept">
                {conceptOptions.map((c, idx) => {
                  const selected = c.id === activeConceptId;
                  const conceptAssets = Array.isArray(c.assets) ? c.assets : [];
                  const plannedRefs = Array.isArray(c.plannedRefs) ? c.plannedRefs : [];
                  const isDense = conceptAssets.length > 2 || plannedRefs.length > 0;
                  return (
                    <button
                      key={c.id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      className={`video-concept-card ${selected ? 'is-selected' : ''}`}
                      data-dense={isDense ? 'true' : undefined}
                      onClick={() => setSelectedConceptId(c.id)}
                      disabled={busyConceptAction}
                    >
                      <div className="video-concept-head">
                        <span className="video-concept-index">0{idx + 1}</span>
                        <span className="video-concept-title">{c.title}</span>
                        <span className={`video-concept-check ${selected ? 'is-on' : ''}`} aria-hidden="true">
                          {selected && <Check size={11} />}
                        </span>
                      </div>

                      <div className="video-concept-opener">
                        {c.openingFrame?.url ? (
                          <img
                            src={c.openingFrame.url}
                            alt={`${c.title} opening scene`}
                            className="video-concept-opener-img"
                          />
                        ) : (
                          <div className="video-concept-placeholder">
                            <ImageIcon size={18} aria-hidden="true" />
                          </div>
                        )}
                        <span className="video-concept-chip">SHOT 01</span>
                      </div>

                      {conceptAssets.length > 0 && (
                        <div
                          className="video-concept-refs"
                          data-count={Math.min(MAX_ASSETS, conceptAssets.length)}
                        >
                          {conceptAssets.map((ref) => {
                            const isUserRef = Boolean(ref.userProvided || ref.source === 'uploaded');
                            return (
                              <div key={ref.id} className="video-concept-ref">
                                <div className="video-concept-ref-box">
                                  <img src={ref.url} alt={ref.label} className="video-concept-ref-img" />
                                  <span className={`video-ref-role-badge ${isUserRef ? 'is-user' : ''}`}>
                                    {isUserRef ? 'Yours' : assetRoleShort(ref.role)}
                                  </span>
                                </div>
                                <span className="video-concept-ref-label">{ref.label}</span>
                              </div>
                            );
                          })}
                        </div>
                      )}

                      {plannedRefs.length > 0 && (
                        <div className="video-concept-planned" aria-label="Additional planned references">
                          {plannedRefs.map((pr, pIdx) => (
                            <span
                              key={`${c.id}-planned-${pIdx}`}
                              className="video-concept-planned-chip"
                              title={`${assetRoleLabel(pr.role)}: ${pr.prompt}`}
                            >
                              +{assetRoleShort(pr.role)} · {pr.label}
                            </span>
                          ))}
                        </div>
                      )}

                      <p className="video-concept-tagline">{c.tagline}</p>
                    </button>
                  );
                })}
              </div>

              {/* Compact Follow-up + Approve Bar */}
              <form
                className="video-concepts-footer"
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleConceptIterate(conceptEditScope);
                }}
              >
                <div className="video-concepts-refine-row">
                  <div className="video-concepts-scope" role="group" aria-label="Edit scope">
                    <button
                      type="button"
                      className={`video-seg-btn ${conceptEditScope === 'single' ? 'active' : ''}`}
                      aria-pressed={conceptEditScope === 'single'}
                      disabled={busyConceptAction}
                      onClick={() => setConceptEditScope('single')}
                    >
                      This
                    </button>
                    <button
                      type="button"
                      className={`video-seg-btn ${conceptEditScope === 'all' ? 'active' : ''}`}
                      aria-pressed={conceptEditScope === 'all'}
                      disabled={busyConceptAction}
                      onClick={() => setConceptEditScope('all')}
                    >
                      All 3
                    </button>
                  </div>

                  <input
                    type="text"
                    className="video-input video-concepts-input"
                    value={conceptFollowUp}
                    onChange={(e) => setConceptFollowUp(e.target.value)}
                    disabled={busyConceptAction}
                    placeholder={
                      freeLeft > 0
                        ? `Adjust ${conceptEditScope === 'all' ? 'all 3 concepts' : 'selected concept, refs, or Shot 1'} (${freeLeft} free left)…`
                        : `Adjust ${conceptEditScope === 'all' ? 'all 3' : 'selected'} (${formatCr(paidFollowUpCr)})…`
                    }
                    aria-label="Follow-up instructions for visual concepts"
                  />

                  <Button
                    type="submit"
                    variant="secondary"
                    size="sm"
                    disabled={busyConceptAction || !conceptFollowUp.trim()}
                    className="video-concepts-refine-btn"
                  >
                    {isConcepting ? <Loader2 size={13} className="video-spin" /> : <Send size={13} />}
                    <span>{freeLeft > 0 ? 'Refine' : `Refine · ${formatCr(paidFollowUpCr)}`}</span>
                  </Button>
                </div>

                <div className="video-concepts-approve-row">
                  {freeLeft === 0 && (
                    <span className="video-concept-paid-note" role="status">
                      3 free edits used — follow-ups now cost {formatCr(VIDEO_COSTS.conceptsSingle)} (single) or {formatCr(VIDEO_COSTS.conceptsAll)} (all 3)
                    </span>
                  )}
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    disabled={busyConceptAction || !activeConceptId}
                    onClick={() => void handleApproveAndBuildStoryboard(activeConceptId ?? undefined)}
                    className="video-concepts-approve-btn"
                  >
                    {busyApprovingConcept ? <Loader2 size={13} className="video-spin" /> : <Check size={13} />}
                    <span>Storyboard · {formatCr(VIDEO_COSTS.storyboard)}</span>
                  </Button>
                </div>
              </form>
            </div>
          );
        })()}
      </Modal>

      {/* Post-Storyboard Sketch Selection Modal (NO SKETCHES / HALF / ALL with dynamic CR) */}
      <Modal
        isOpen={sketchModalOpen && hasPlan && unsketchedCount > 0}
        onClose={() => {
          setSketchModalOpen(false);
          if (wip?.sketchPromptPending) {
            void handleSketchSection(undefined, 'none');
          }
        }}
        title="Opening Sketches"
        size="sm"
        className="video-sketch-modal"
      >
        {(() => {
          const { unsketchedCount: allCnt, halfCount: halfCnt, allCr, halfCr } = sketchEstimate;
          const options: Array<{ value: 'none' | 'half' | 'all'; label: string; badge: string; detail: string }> = [
            {
              value: 'none',
              label: 'NO SKETCHES',
              badge: '0 CR',
              detail: 'Skip frame sketches and review or render directly',
            },
            {
              value: 'half',
              label: `HALF (${formatCr(halfCr)})`,
              badge: `${halfCnt} FRAMES`,
              detail: 'Sketch key section and chunk opening frames first',
            },
            {
              value: 'all',
              label: `ALL (${formatCr(allCr)})`,
              badge: `${allCnt} FRAMES`,
              detail: 'Sketch every remaining unsketched shot opening frame',
            },
          ];
          return (
            <div className="video-upscale-body">
              <div className="video-upscale-options" role="radiogroup" aria-label="Sketch coverage">
                {options.map((opt) => {
                  const active = sketchChoiceMode === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      className={`video-upscale-opt ${active ? 'is-selected' : ''}`}
                      onClick={() => setSketchChoiceMode(opt.value)}
                    >
                      <span className="video-upscale-opt-head">
                        <span className="video-upscale-opt-title">{opt.label}</span>
                        <span className="video-upscale-badge">{opt.badge}</span>
                      </span>
                      <span className="video-upscale-opt-detail">{opt.detail}</span>
                    </button>
                  );
                })}
              </div>
              <div className="modal-footer-row video-upscale-actions">
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setSketchModalOpen(false);
                    if (wip?.sketchPromptPending) {
                      void handleSketchSection(undefined, 'none');
                    }
                  }}
                >
                  Skip
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={isSketchingAll}
                  onClick={() => {
                    const chosen = sketchChoiceMode;
                    setSketchModalOpen(false);
                    void handleSketchSection(undefined, chosen);
                  }}
                >
                  {sketchChoiceMode === 'none'
                    ? 'Continue'
                    : sketchChoiceMode === 'half'
                      ? `Sketch Half · ${formatCr(halfCr)}`
                      : `Sketch All · ${formatCr(allCr)}`}
                </Button>
              </div>
            </div>
          );
        })()}
      </Modal>

      {/* Pre-Assemble / Pre-Save Master Resolution Modal (+ Optional Assembly Note) */}
      <Modal
        isOpen={Boolean(upscaleDialog)}
        onClose={() => setUpscaleDialog(null)}
        title={upscaleDialog === 'save' ? 'Save Master' : 'Assemble Master'}
        size="sm"
      >
        {(() => {
          const rawRes = wip?.masterResolution ?? wip?.quality ?? '720p';
          const currentRes = rawRes === '4k' ? '4K' : rawRes;
          const show1080 = rawRes !== '1080p' && rawRes !== '4k';
          const isSave = upscaleDialog === 'save';
          const options: Array<{ value: Master; label: string; badge: string; detail: string }> = [
            {
              value: 'none',
              label: `Keep ${currentRes}`,
              badge: isSave ? 'FREE' : formatCr(VIDEO_COSTS.assemble),
              detail: isSave ? 'Save current master immediately' : 'Assemble cuts at current resolution',
            },
            ...(show1080
              ? [
                {
                  value: '1080p' as const,
                  label: 'Upscale to 1080p',
                  badge: isSave ? formatCr(VIDEO_COSTS.upscale) : formatCr(VIDEO_COSTS.assembleUpscale),
                  detail: 'Upscale master to 1080p without changing shots',
                },
              ]
              : []),
            {
              value: '4k',
              label: 'Upscale to 4K',
              badge: isSave ? formatCr(VIDEO_COSTS.upscale) : formatCr(VIDEO_COSTS.assembleUpscale),
              detail: 'Upscale master to 4K without changing shots',
            },
          ];
          const confirmCr = isSave
            ? upscaleChoice === 'none'
              ? 0
              : VIDEO_COSTS.upscale
            : upscaleChoice === 'none'
              ? VIDEO_COSTS.assemble
              : VIDEO_COSTS.assembleUpscale;
          return (
            <div className="video-upscale-body">
              <div className="video-upscale-options" role="radiogroup" aria-label="Output resolution">
                {options.map((opt) => {
                  const active = upscaleChoice === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      className={`video-upscale-opt ${active ? 'is-selected' : ''}`}
                      onClick={() => setUpscaleChoice(opt.value)}
                    >
                      <span className="video-upscale-opt-head">
                        <span className="video-upscale-opt-title">{opt.label}</span>
                        <span className="video-upscale-badge">{opt.badge}</span>
                      </span>
                      <span className="video-upscale-opt-detail">{opt.detail}</span>
                    </button>
                  );
                })}
              </div>
              {upscaleDialog === 'assemble' && (
                <label className="video-field">
                  <span>Assembly Note (optional)</span>
                  <input
                    name="assembleNote"
                    className="video-input"
                    value={assembleNote}
                    onChange={(e) => setAssembleNote(e.target.value)}
                    placeholder="Pacing, cut transitions, or color grade direction…"
                  />
                </label>
              )}
              <div className="modal-footer-row video-upscale-actions">
                <Button variant="ghost" size="sm" onClick={() => setUpscaleDialog(null)}>
                  Cancel
                </Button>
                <Button variant="primary" size="sm" onClick={confirmUpscaleDialog}>
                  {isSave
                    ? upscaleChoice === 'none'
                      ? 'Save'
                      : `Upscale & Save · ${formatCr(confirmCr)}`
                    : upscaleChoice === 'none'
                      ? `Assemble · ${formatCr(confirmCr)}`
                      : `Upscale & Assemble · ${formatCr(confirmCr)}`}
                </Button>
              </div>
            </div>
          );
        })()}
      </Modal>

      {/* Destructive Discard Draft Confirmation Modal */}
      <Modal
        isOpen={discardConfirmOpen}
        onClose={() => setDiscardConfirmOpen(false)}
        title="DISCARD VIDEO DRAFT"
        size="sm"
        role="alertdialog"
      >
        <div className="modal-confirm-body">
          <p className="modal-confirm-text">
            Clear the current storyboard, sketches, and unsaved video cuts for{' '}
            <strong>{song.title}</strong>? This cannot be undone.
          </p>
          <div className="modal-footer-row">
            <Button variant="ghost" size="sm" onClick={() => setDiscardConfirmOpen(false)} disabled={busySaving}>
              CANCEL
            </Button>
            <Button
              variant="danger"
              size="sm"
              disabled={busySaving}
              onClick={() => {
                setDiscardConfirmOpen(false);
                void handleDiscard();
              }}
            >
              DISCARD DRAFT
            </Button>
          </div>
        </div>
      </Modal>

      {/* Standardized Cinema Expand Viewer Modal (Fullscreen in headerMeta, Loop toggle, Pointer-capture scrub) */}
      <Modal
        isOpen={cinemaOpen}
        onClose={() => setCinemaOpen(false)}
        title={`${song.title}${selectedShot && stageView === 'shot' ? ` · Shot ${String(selectedShot.index + 1).padStart(2, '0')}` : ''}`}
        headerMeta={
          <Tooltip title={isNativeFullscreen ? 'Exit Fullscreen' : 'Enter Fullscreen'} shortcut="F">
            <button
              type="button"
              className="video-mini-btn"
              onClick={() => void toggleNativeFullscreen()}
              aria-label={isNativeFullscreen ? 'Exit fullscreen' : 'Enter fullscreen'}
            >
              {isNativeFullscreen ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
              <span>{isNativeFullscreen ? 'Window' : 'Fullscreen'}</span>
            </button>
          </Tooltip>
        }
        size="xl"
        className="video-cinema-modal"
      >
        <div ref={cinemaShellRef} className="video-cinema-shell">
          <div
            className="video-cinema-stage"
            role="button"
            tabIndex={0}
            aria-label={playing ? 'Pause cinema playback' : 'Play cinema playback'}
            onClick={togglePlay}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                togglePlay();
              }
            }}
          >
            {stageShot?.startFrame?.url ? (
              <img src={stageShot.startFrame.url} alt={song.title} className="video-player-backdrop" />
            ) : (
              <img src={song.image || '/branding/mark.svg'} alt={song.title} className="video-stage-cover" />
            )}

            <video
              ref={cinemaSlotARef}
              playsInline
              muted
              preload="auto"
              data-active="false"
              className="video-player-slot"
            />
            <video
              ref={cinemaSlotBRef}
              playsInline
              muted
              preload="auto"
              data-active="false"
              className="video-player-slot"
            />
          </div>

          <div className="video-cinema-foot">
            <div className={`editor-transport-deck ${playing ? 'is-playing' : ''}`}>
              <div className="editor-transport-controls">
                <Tooltip title="Back to Start" shortcut="0">
                  <button type="button" className="editor-transport-btn" onClick={handleReturnToZero} aria-label="Back to start">
                    <SkipBack size={12} />
                  </button>
                </Tooltip>
                <Tooltip title={playing ? 'Pause' : 'Play'} shortcut="Space">
                  <button
                    type="button"
                    className={`editor-transport-play-btn ${playing ? 'active' : ''}`}
                    onClick={togglePlay}
                    aria-label={playing ? 'Pause' : 'Play'}
                  >
                    {playing ? <Pause size={13} /> : <Play size={13} />}
                    <span className="editor-transport-play-label">{playing ? 'PAUSE' : 'PLAY'}</span>
                  </button>
                </Tooltip>
                <Tooltip title="Stop">
                  <button type="button" className="editor-transport-btn" onClick={handleStop} aria-label="Stop">
                    <Square size={11} />
                  </button>
                </Tooltip>
                <Tooltip title="Loop" description="Loop playback" shortcut="L">
                  <button
                    type="button"
                    className={`editor-transport-btn ${loop ? 'active' : ''}`}
                    onClick={handleToggleLoop}
                    aria-label="Toggle loop"
                    aria-pressed={loop}
                  >
                    <Repeat size={12} />
                  </button>
                </Tooltip>
              </div>
              <div className={`editor-header-time ${playing ? 'playing' : ''}`}>
                <span className="editor-header-time-current">{formatClock(displayTime)}</span>
                <span className="editor-header-time-sep">/</span>
                <span className="editor-header-time-total">{formatClock(durationSec)}</span>
              </div>
            </div>

            <div
              ref={cinemaTimelineRef}
              className="video-cinema-scrub"
              role="slider"
              tabIndex={0}
              aria-label="Cinema timeline scrubber"
              aria-valuemin={0}
              aria-valuemax={Math.round(durationSec)}
              aria-valuenow={Math.round(displayTime)}
              aria-valuetext={formatClock(displayTime)}
              onPointerDown={(e) => handleScrubPointerDown(e, cinemaTimelineRef)}
              onPointerMove={(e) => handleScrubPointerMove(e, cinemaTimelineRef)}
              onPointerUp={handleScrubPointerUp}
              onPointerCancel={handleScrubPointerUp}
              onKeyDown={handleScrubKeyDown}
            >
              <Waveform
                audioUrl={song.url}
                height={36}
                interactive={false}
                showSelection={false}
                className="video-wave-canvas"
              />
              <div ref={cinemaPlayheadRef} className="video-playhead" aria-hidden="true" />
            </div>
          </div>
        </div>
      </Modal>

      {/* Keyboard Shortcuts Reference Modal (DRY reuse of .editor-shortcuts-* classes) */}
      <Modal
        isOpen={shortcutsOpen}
        onClose={() => setShortcutsOpen(false)}
        title="KEYBOARD SHORTCUTS"
        size="md"
      >
        <div className="editor-shortcuts-sheet">
          {VIDEO_SHORTCUT_GROUPS.map((group) => (
            <div key={group.title} className="editor-shortcuts-group">
              <div className="editor-shortcuts-group-title">{group.title}</div>
              <div className="editor-shortcuts-list">
                {group.items.map((item) => (
                  <div key={item.keys} className="editor-shortcuts-row">
                    <span className="editor-shortcuts-label">{item.label}</span>
                    <kbd className="editor-shortcuts-kbd">{item.keys}</kbd>
                  </div>
                ))}
              </div>
            </div>
          ))}
          <div className="modal-footer-row">
            <Button size="sm" variant="primary" onClick={() => setShortcutsOpen(false)}>
              DONE
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
};

export default Video;
