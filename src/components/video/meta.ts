import { clock as formatClock, duration as formatTime } from '@/lib/format';
import type { ShortcutSection } from '@/components/ui/shortcuts';
import type {
  Accent,
  Asset,
  Cut,
  EditKind,
  JobType,
  Quality,
  Review,
  Score,
  Section,
  Shot,
  Transition,
  Wip,
} from '@/lib/video/types';

export type Board = NonNullable<Wip['concepts']>;
export type Concept = Board['options'][number];
export type PlannedRef = NonNullable<Concept['plannedRefs']>[number];
export type Edl = NonNullable<Wip['edl']>;
export type Message = Wip['messages'][number];
export type Job = Wip['jobs'][number];
export type ScoreSection = Score['sections'][number];

export type CenterView = 'player' | 'storyboard';
export type RailTab = 'director' | 'shot' | 'refs';
export type Scope = 'song' | 'section' | 'shot';
export type MobilePane = 'player' | 'storyboard' | 'director' | 'shot' | 'refs';
export type HeroCta = 'plan' | 'render' | 'assemble' | 'save';
export type ShotTab = 'frames' | 'prompt' | 'timing' | 'edit';
export type ImageScale = '1K' | '2K';

export interface ActivityStep {
  id: string;
  label: string;
  detail?: string;
  status: 'running' | 'done' | 'error';
}

export interface ClientOp {
  id: string;
  serverJobId?: string;
  type: JobType;
  label: string;
  detail?: string;
  status: 'running' | 'done' | 'error';
  targetIds?: string[];
  startedAt: number;
}

export interface DetailSection {
  label?: string;
  text: string;
  mono?: boolean;
}

export interface DetailState {
  title: string;
  subtitle?: string;
  badge?: { label: string; tone?: 'primary' | 'accent' | 'warning' | 'error' | 'muted' };
  sections: DetailSection[];
  copyText: string;
  shotId?: string;
  liveThoughts?: boolean;
}

export interface PromptDraft {
  kind: 'scene' | 'startFrame' | 'endFrame' | 'clipEdit';
  shotId: string;
  title: string;
  value: string;
}

export interface AssetDraft {
  mode: 'create' | 'edit' | 'regenerate';
  assetId?: string;
  label: string;
  role: Asset['role'];
  url?: string;
  prompt: string;
  savedPrompt: string;
  imageSize: ImageScale;
}

export const QUALITIES: ReadonlyArray<{ value: Quality; label: string; description: string }> = [
  { value: '544p', label: '544p', description: 'Fast draft render' },
  { value: '720p', label: '720p', description: 'Balanced HD render' },
  { value: '1080p', label: '1080p', description: 'Full HD render' },
];

export const EDIT_KINDS: ReadonlyArray<{ value: EditKind; label: string; description: string }> = [
  { value: 'restyle', label: 'Edit', description: 'Restyle colors, atmosphere, or visual look' },
  { value: 'day_to_night', label: 'Night', description: 'Relight daytime scene into night' },
  { value: 'clean_plate', label: 'Remove', description: 'Remove unwanted objects or artifacts' },
  { value: 'refine', label: 'Refine', description: 'Sharpen motion, framing, and details' },
  { value: 'retake', label: 'Retake', description: 'Regenerate action inside a time window' },
];

export const VIDEO_SHORTCUT_GROUPS: readonly ShortcutSection[] = [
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

export const TRANSITIONS: ReadonlyArray<{ value: Transition; label: string }> = [
  { value: 'cut', label: 'Hard Cut' },
  { value: 'flash', label: 'White Flash' },
  { value: 'whip', label: 'Whip Pan' },
  { value: 'punch', label: 'Zoom Punch' },
  { value: 'dissolve', label: 'Dissolve' },
  { value: 'fade', label: 'Fade' },
  { value: 'blur', label: 'Blur' },
  { value: 'iris', label: 'Iris' },
  { value: 'radial', label: 'Radial' },
  { value: 'zoom', label: 'Zoom' },
];

export const ACCENTS: ReadonlyArray<{ value: Accent; label: string }> = [
  { value: 'none', label: 'None' },
  { value: 'pulse', label: 'Beat Pulse' },
  { value: 'ramp', label: 'Energy Ramp' },
  { value: 'strobe', label: 'Drop Strobe' },
];

export const SHOT_LIMITS = {
  minSplitDurationSec: 1.7,
  minSplitMarginSec: 0.8,
  maxMergeDurationSec: 15.0,
  maxTrimInSec: 10,
  trimStepSec: 0.1,
  minSyncNudgeMs: -500,
  maxSyncNudgeMs: 500,
  syncNudgeStepMs: 50,
} as const;

export function shotNumber(shot: Pick<Shot, 'index'>): string {
  return String(shot.index + 1).padStart(2, '0');
}

export function shotVisualStatus(shot: Pick<Shot, 'status' | 'clipUrl'>): Shot['status'] {
  return shot.status === 'draft' && shot.clipUrl ? 'ready' : shot.status;
}

export function shotStatusLabel(shot: Pick<Shot, 'status' | 'clipUrl' | 'startFrame'>): string {
  if (shot.status === 'failed') return 'Failed';
  if (shot.status === 'rendering' || shot.status === 'checking') return 'Rendering';
  if (shot.status === 'queued') return 'Queued';
  if (shot.clipUrl) return 'Ready';
  if (shot.startFrame?.url) return 'Sketched';
  return 'Script';
}

export function transitionLabel(tx: Transition): string {
  return TRANSITIONS.find((t) => t.value === tx)?.label ?? tx;
}

export function accentLabel(accent: Accent): string {
  return ACCENTS.find((a) => a.value === accent)?.label ?? accent;
}

export function assetRoleLabel(role: Asset['role']): string {
  if (role === 'character') return 'Character';
  if (role === 'world') return 'Location';
  if (role === 'style') return 'Style';
  return 'Prop';
}

export function assetRoleShort(role: Asset['role']): string {
  if (role === 'character') return 'CHAR';
  if (role === 'world') return 'LOC';
  if (role === 'style') return 'STYLE';
  return 'PROP';
}

export function sectionTagBadge(label: string, tags: string[]): string | null {
  const norm = label.trim().toLowerCase();
  const extra = tags.find((t) => t.trim().toLowerCase() !== norm);
  return extra ?? null;
}

export function cleanMessage(text: string): string {
  return text.replaceAll('**', '').replaceAll('`', '').trim();
}

export function shotLyricSummary(shot: Shot): string {
  const words = shot.vocals ?? [];
  if (words.length === 0) return '';
  return words.map((w) => w.text).join(' ');
}

export function sectionVisualStatus(sec: Section): 'ready' | 'rendering' | 'queued' | 'failed' | 'partial' | 'draft' {
  if (!sec.shots.length) return 'draft';
  if (sec.shots.some((s) => s.status === 'rendering' || s.status === 'checking')) return 'rendering';
  if (sec.shots.some((s) => s.status === 'queued')) return 'queued';
  if (sec.shots.some((s) => s.status === 'failed')) return 'failed';
  if (sec.shots.every((s) => Boolean(s.clipUrl))) return 'ready';
  if (sec.shots.some((s) => Boolean(s.clipUrl))) return 'partial';
  return 'draft';
}

export function sectionProgressLabel(sec: Section): string {
  const ready = sec.shots.filter((sh) => Boolean(sh.clipUrl)).length;
  const sketched = sec.shots.filter((sh) => Boolean(sh.startFrame?.url)).length;
  if (ready > 0) return `${ready}/${sec.shots.length}`;
  if (sketched > 0) return `${sketched}/${sec.shots.length}`;
  return `${sec.shots.length}`;
}

export function shortSectionCode(label: string): string {
  const clean = label.trim();
  let digits = '';
  for (let i = clean.length - 1; i >= 0; i--) {
    const ch = clean[i];
    if (ch >= '0' && ch <= '9') {
      digits = ch + digits;
    } else {
      break;
    }
  }
  const low = clean.toLowerCase();
  if (low.includes('pre-chorus') || low.includes('prechorus')) return `PC${digits}`;
  if (low.includes('post-chorus') || low.includes('postchorus')) return `PO${digits}`;
  if (low.includes('instrumental') || low.includes('interlude')) return `INS${digits}`;
  if (low.includes('intro')) return `INT${digits}`;
  if (low.includes('outro')) return `OUT${digits}`;
  if (low.includes('verse')) return `V${digits || '1'}`;
  if (low.includes('chorus') || low.includes('hook')) return `CH${digits}`;
  if (low.includes('bridge')) return `BR${digits}`;
  if (low.includes('breakdown')) return `BD${digits}`;
  if (low.includes('drop')) return `DRP${digits}`;
  if (low.includes('solo')) return `SOL${digits}`;
  return clean.slice(0, 3).toUpperCase();
}

export function shotStatusTitle(shot: Shot): string {
  const base = `Shot ${shotNumber(shot)} · ${formatClock(shot.startSec)}–${formatClock(shot.endSec)}`;
  if (shot.status === 'failed') return `${base} · Failed${shot.error ? `: ${shot.error}` : ''}`;
  return `${base} · ${shotStatusLabel(shot)}`;
}

export function formatQaPercent(val?: number): string | null {
  if (typeof val !== 'number' || !Number.isFinite(val)) return null;
  return `${Math.round(Math.max(0, Math.min(1, val)) * 100)}%`;
}

export function qaSummaryTone(qa: Review): 'primary' | 'warning' | 'error' {
  if (qa.frozen) return 'error';
  return qa.passed ? 'primary' : 'warning';
}

export function qaSummaryLabel(qa: Review): string {
  if (qa.frozen) return 'Frozen';
  return qa.passed ? 'Pass' : 'Flagged';
}

export function buildQaLines(qa: Review): string[] {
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

export function buildQaDetail(shot: Shot): DetailState | null {
  const qa = shot.qa;
  if (!qa) return null;
  const shotLabel = `Shot ${shotNumber(shot)}`;
  const scorePct = formatQaPercent(qa.score);
  const durLabel =
    typeof qa.durationSec === 'number' && Number.isFinite(qa.durationSec)
      ? `${qa.durationSec.toFixed(2)}s`
      : '';
  const metricsText = buildQaLines(qa).join('\n');
  const sections: DetailSection[] = [{ label: 'Quality Metrics', text: metricsText, mono: true }];
  if (qa.notes?.trim()) {
    sections.push({ label: 'Quality Notes', text: cleanMessage(qa.notes) });
  }
  return {
    title: `Quality · ${shotLabel}`,
    subtitle: [scorePct, durLabel].filter(Boolean).join(' · ') || undefined,
    badge: { label: qaSummaryLabel(qa), tone: qaSummaryTone(qa) },
    sections,
    copyText: [`Quality · ${shotLabel} (${qaSummaryLabel(qa)})`, metricsText, qa.notes?.trim() ? `Notes: ${cleanMessage(qa.notes)}` : '']
      .filter(Boolean)
      .join('\n\n'),
  };
}

export function buildShotDetail(shot: Shot, section?: Section | null, edlCut?: Cut | null): DetailState {
  const num = shotNumber(shot);
  const visualStatus = shotVisualStatus(shot);
  const badgeMap: Record<string, { label: string; tone: 'primary' | 'accent' | 'warning' | 'error' | 'muted' }> = {
    ready: { label: 'Ready', tone: 'primary' },
    failed: { label: 'Failed', tone: 'error' },
    rendering: { label: 'Rendering', tone: 'warning' },
    checking: { label: 'Checking', tone: 'warning' },
    queued: { label: 'Queued', tone: 'warning' },
    draft: { label: shot.startFrame?.url ? 'Sketched' : 'Script', tone: shot.startFrame?.url ? 'accent' : 'muted' },
  };
  const sections: DetailSection[] = [];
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
    `Cut: ${transitionLabel(shot.transition)} · Accent: ${accentLabel(shot.accent)}`,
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
    sections.push({ label: 'Quality', text: qaText });
  }
  if (edlCut?.note) {
    sections.push({ label: 'Cut Note', text: cleanMessage(edlCut.note) });
  }
  return {
    title: `Shot ${num}`,
    subtitle: `${section?.label ? `${section.label} · ` : ''}${formatClock(shot.startSec)}–${formatClock(shot.endSec)} (${(shot.endSec - shot.startSec).toFixed(1)}s)`,
    badge: badgeMap[visualStatus] ?? { label: 'Script', tone: 'muted' },
    sections,
    copyText: [
      `Shot ${num} (${formatClock(shot.startSec)}–${formatClock(shot.endSec)})`,
      ...sections.map((s) => (s.label ? `${s.label}: ${s.text}` : s.text)),
    ].join('\n\n'),
    shotId: shot.id,
  };
}

export function buildWorldDetail(bible: NonNullable<Wip['plan']>['bible'], songTitle: string): DetailState {
  const sections: DetailSection[] = [
    { label: 'Concept', text: bible.concept },
    ...(bible.motif ? [{ label: 'Motif', text: bible.motif }] : []),
    ...(bible.look ? [{ label: 'Look', text: bible.look }] : []),
    ...(bible.palette ? [{ label: 'Palette', text: bible.palette }] : []),
    ...(bible.lens ? [{ label: 'Lens', text: bible.lens }] : []),
    ...(bible.lighting ? [{ label: 'Lighting', text: bible.lighting }] : []),
  ];
  return {
    title: 'Visual World',
    subtitle: songTitle,
    sections,
    copyText: sections.map((s) => `${s.label}: ${s.text}`).join('\n\n'),
  };
}

export function buildSectionDetail(section: Section): DetailState {
  const sections: DetailSection[] = [];
  if (section.location) sections.push({ label: 'Location', text: section.location });
  if (section.tags.length > 0) sections.push({ label: 'Tags', text: section.tags.join(' · '), mono: true });
  if (section.notes) sections.push({ label: 'Direction Notes', text: section.notes });
  return {
    title: section.label,
    subtitle: `${formatTime(section.startSec)}–${formatTime(section.endSec)} · ${section.shots.length} shots`,
    sections,
    copyText: [
      `${section.label} (${formatTime(section.startSec)}–${formatTime(section.endSec)})`,
      ...sections.map((s) => `${s.label}: ${s.text}`),
    ].join('\n\n'),
  };
}

export function buildEdlDetail(edl: Edl, shots: Shot[], stale: boolean): DetailState {
  const summaryText = cleanMessage(edl.summary);
  const cutLines = (edl.cuts ?? [])
    .map((c, idx) => {
      const matched = shots.find((sh) => sh.id === c.shotId);
      const label = matched ? `Shot ${shotNumber(matched)}` : `Cut ${String(idx + 1).padStart(2, '0')}`;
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
  const sections: DetailSection[] = [
    { label: 'Cut Summary', text: summaryText },
    ...(cutLines.length > 0 ? [{ label: `Shot Cuts (${cutLines.length})`, text: cutLines.join('\n'), mono: true }] : []),
  ];
  return {
    title: `Final Cut #${edl.rev}`,
    badge: stale ? { label: 'Changes pending', tone: 'warning' } : { label: 'Current', tone: 'primary' },
    sections,
    copyText: [`Final Cut #${edl.rev}`, summaryText, ...cutLines].join('\n\n'),
  };
}

export function buildCutNoteDetail(shot: Shot, cut: Cut): DetailState {
  const meta = [
    `Transition: ${transitionLabel(cut.transition)} (${cut.transitionFrames}f)`,
    `Accent: ${accentLabel(cut.accent)}`,
    `Trim In: ${cut.trimInSec.toFixed(2)}s · Speed: ${cut.speedFactor.toFixed(2)}×`,
  ].join('\n');
  const note = cleanMessage(cut.note ?? '');
  return {
    title: `Cut Note · Shot ${shotNumber(shot)}`,
    sections: [
      { label: 'Cut Settings', text: meta, mono: true },
      { label: 'Note', text: note },
    ],
    copyText: `${meta}\n\n${note}`,
  };
}

export function buildThoughtsDetail(thoughtStream: string): DetailState {
  return {
    title: 'Director Notes',
    sections: [{ text: thoughtStream }],
    copyText: thoughtStream,
    liveThoughts: true,
  };
}
