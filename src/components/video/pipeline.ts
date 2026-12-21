import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { useSession } from '@/hooks/use-session';
import { UnpaidError } from '@/lib/api/stream';
import { openGate } from '@/lib/gate';
import type { Song } from '@/lib/schema';
import {
  approveConcept,
  attachJobStream,
  cancelRender,
  discardProject,
  editClip,
  loadProject,
  removeAsset,
  requestFrame,
  runAssemble,
  runConcepts,
  runConceptsAll,
  runConceptSingle,
  runRender,
  runSketch,
  runStoryboard,
  runUpscale,
  saveVideo,
  updateBible,
  updateShot,
  uploadImage,
} from '@/lib/video/api';
import { clearCachedBundle, readCachedVideoBundle, writeCachedVideoBundle } from '@/lib/video/cache';
import {
  estimateDurationCr,
  estimateShotsCr,
  estimateSketchChoice,
  formatCr,
  VIDEO_COSTS,
} from '@/lib/video/pricing';
import {
  MAX_ASSETS,
  type Asset,
  type Cut,
  type EditKind,
  type Event as StreamEvent,
  type JobType,
  type Master,
  type Quality,
  type Score,
  type Section,
  type Shot,
  type SketchMode,
  type Status,
  type Wip,
} from '@/lib/video/types';
import {
  applySketchEventToWip,
  createClientIdleWip,
  mergeMonotonicWip,
  patchShot,
  resolveFramePrompt,
  restoreLocalStage,
  selectSketchTargetIds,
} from '@/lib/video/wip';
import {
  SHOT_LIMITS,
  shotNumber,
  type ActivityStep,
  type AssetDraft,
  type ClientOp,
  type HeroCta,
  type ImageScale,
  type MobilePane,
  type Scope,
} from './meta';

interface PipelineOptions {
  initialSong: Song;
  onSongUpdated?: (song: Song) => void;
  focusPane: (pane: MobilePane) => void;
  setStageView: (view: 'full' | 'shot') => void;
  openConceptsModal: () => void;
  closeConceptsModal: () => void;
  onHydrateSelection: (sectionId: string | null, shotId: string | null, replace: boolean) => void;
  onClearSelection: () => void;
}

interface StreamContext {
  opId: string;
  markSettled: () => void;
  setDetail: (detail: string, status?: ClientOp['status']) => void;
  completeSteps: () => void;
  failSteps: (detail: string) => void;
}

interface StreamRunConfig {
  type: JobType;
  label: string;
  initialDetail?: string;
  targetIds?: string[];
  fundReason?: string;
  retryReason: string;
  focusOnStart?: MobilePane;
  resetSteps?: ActivityStep[];
  resetThought?: boolean;
  resetCompletedSections?: boolean;
  resetRepairCounts?: boolean;
  errorFallback: string;
  beforeStart?: () => Promise<void>;
  execute: (onEvent: (ev: StreamEvent) => void, signal: AbortSignal) => Promise<void>;
  onEvent?: (ev: StreamEvent, ctx: StreamContext) => boolean | void;
  onSettledOk?: () => void;
  onFinally?: () => void;
}

interface PaidRunConfig<T> {
  type: JobType;
  label: string;
  detail?: string;
  targetIds?: string[];
  busyKey?: string;
  fundReason: string;
  retryReason: string;
  errorFallback: string;
  execute: () => Promise<T>;
  onSuccess: (result: T) => void;
}

function normalizeSelectedStyles(styles?: readonly string[] | null, fallback?: string | null): string[] {
  const raw = Array.isArray(styles) ? styles : fallback && fallback !== 'auto' ? [fallback] : [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const clean = item.trim();
    if (!clean || clean === 'auto' || out.includes(clean)) continue;
    out.push(clean);
    if (out.length >= 3) break;
  }
  return out;
}

function makeOpId(prefix: string): string {
  return `op-${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

function sanitizeSlug(title: string): string {
  let out = '';
  let prevDash = true;
  for (const ch of title || 'video') {
    const isAlnum =
      (ch >= 'a' && ch <= 'z') ||
      (ch >= 'A' && ch <= 'Z') ||
      (ch >= '0' && ch <= '9') ||
      ch === '_';
    if (isAlnum) {
      out += ch;
      prevDash = false;
    } else if (!prevDash) {
      out += '-';
      prevDash = true;
    }
  }
  while (out.endsWith('-')) out = out.slice(0, -1);
  return out || 'video';
}

function stripExtension(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}

export function usePipeline(opts: PipelineOptions) {
  const {
    initialSong,
    onSongUpdated,
    focusPane,
    setStageView,
    openConceptsModal,
    closeConceptsModal,
    onHydrateSelection,
    onClearSelection,
  } = opts;

  const initialCachedBundle = useMemo(() => readCachedVideoBundle(initialSong.id), [initialSong.id]);
  const [song, setSong] = useState<Song>(initialSong);
  const [score, setScore] = useState<Score | null>(() => initialCachedBundle?.score ?? null);
  const [wip, setWip] = useState<Wip | null>(
    () => initialCachedBundle?.wip ?? createClientIdleWip(initialSong.id),
  );
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const [dismissedWipError, setDismissedWipError] = useState<string | null>(null);

  const [ops, setOps] = useState<ClientOp[]>([]);
  const [steps, setSteps] = useState<ActivityStep[]>([]);
  const [thoughtStream, setThoughtStream] = useState('');
  const [completedSectionIds, setCompletedSectionIds] = useState<string[]>([]);
  const [sketchingIds, setSketchingIds] = useState<string[]>([]);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [downloadingKey, setDownloadingKey] = useState<string | null>(null);
  const [busyFrames, setBusyFrames] = useState<Set<string>>(() => new Set());
  const [busySaving, setBusySaving] = useState(false);
  const [busyApprovingConcept, setBusyApprovingConcept] = useState(false);

  const repairCountsRef = useRef<{ qa: number; render: number }>({ qa: 0, render: 0 });
  const latestRevRef = useRef<number>(-1);
  const opControllersRef = useRef<Map<string, AbortController>>(new Map());
  const pendingShotPatchesRef = useRef<Map<string, Promise<void>>>(new Map());
  const uploadInputRef = useRef<HTMLInputElement | null>(null);
  const uploadTargetRef = useRef<{
    target: 'asset' | 'start' | 'end';
    shotId?: string;
    role?: Asset['role'];
    label?: string;
  }>({ target: 'asset' });

  const scoreRef = useRef<Score | null>(score);
  scoreRef.current = score;
  const wipRef = useRef<Wip | null>(wip);
  const songRef = useRef<Song>(song);
  songRef.current = song;
  const onSongUpdatedRef = useRef(onSongUpdated);
  onSongUpdatedRef.current = onSongUpdated;
  const callbacksRef = useRef({
    focusPane,
    setStageView,
    openConceptsModal,
    closeConceptsModal,
    onHydrateSelection,
    onClearSelection,
  });
  callbacksRef.current = {
    focusPane,
    setStageView,
    openConceptsModal,
    closeConceptsModal,
    onHydrateSelection,
    onClearSelection,
  };

  const { refreshSession, refreshCredits } = useSession();

  const sections = useMemo<Section[]>(() => wip?.plan?.sections ?? [], [wip?.plan]);
  const shots = useMemo<Shot[]>(
    () => sections.flatMap((s) => (Array.isArray(s?.shots) ? s.shots : [])),
    [sections],
  );
  const bibleAssets = useMemo<Asset[]>(() => wip?.plan?.bible?.assets ?? [], [wip?.plan]);

  const updateWipLocal = useCallback((updater: (prev: Wip | null) => Wip | null) => {
    setWip((prev) => {
      const next = updater(prev);
      wipRef.current = next;
      return next;
    });
  }, []);

  const patchShotLocal = useCallback(
    (shotId: string, patch: Partial<Shot> | ((shot: Shot) => Shot)) => {
      updateWipLocal((prev) => patchShot(prev, shotId, patch));
    },
    [updateWipLocal],
  );

  const applyWip = useCallback((incoming: Wip | null, mergeOpts?: { forceReset?: boolean }) => {
    if (!incoming) return;
    const rev = Number.isFinite(incoming.rev) ? incoming.rev : 0;
    const forceReset = Boolean(mergeOpts?.forceReset);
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

  const applyShotSketch = useCallback(
    (shotId: string, url: string) => {
      if (!shotId || !url) return;
      updateWipLocal((prev) => {
        const next = applySketchEventToWip(prev, shotId, url);
        if (next && next !== prev && scoreRef.current) {
          writeCachedVideoBundle(next.songId, scoreRef.current, next);
        }
        return next;
      });
    },
    [updateWipLocal],
  );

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

  const ensureFunded = useCallback(
    async (reason?: string) =>
      openGate({
        steps: ['login', 'terms', 'funding'],
        action: 'studio',
        ...(reason ? { reason } : {}),
      }),
    [],
  );

  const syncBalances = useCallback(() => {
    void refreshSession().catch(() => {});
    void refreshCredits().catch(() => {});
  }, [refreshSession, refreshCredits]);
  const syncBalancesRef = useRef(syncBalances);
  syncBalancesRef.current = syncBalances;

  const runningOps = useMemo(() => ops.filter((o) => o.status === 'running'), [ops]);
  const runningOpsCount = runningOps.length;
  const conceptOptions = wip?.concepts?.options ?? [];
  const hasPendingConcepts = Boolean(conceptOptions.length > 0 && !wip?.concepts?.approvedId);
  const hasApprovedConcept = Boolean(wip?.concepts?.approvedId);
  const hasPlan = Boolean(wip?.plan && shots.some((s) => s.prompt));
  const isConcepting =
    runningOps.some((o) => o.type === 'concepts') || (wip?.stage === 'concepts' && !hasPendingConcepts);
  const isPlanning = runningOps.some((o) => o.type === 'plan') || wip?.stage === 'planning';
  const isPlanningFresh = (isPlanning || isConcepting) && !hasPlan;
  const isRendering =
    runningOps.some((o) => o.type === 'render' || o.type === 'edit') || wip?.stage === 'rendering';
  const isAssembling =
    runningOps.some((o) => o.type === 'assemble' || o.type === 'upscale') || wip?.stage === 'assembling';
  const isSketchingAll = runningOps.some((o) => o.type === 'sketch');
  const hasRunningPipeline = runningOpsCount > 0 || isPlanning || isConcepting || isAssembling;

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
  const remainingRenderCount = useMemo(
    () =>
      shots.filter(
        (s) =>
          !s.approved &&
          (!s.clipUrl || s.status !== 'ready' || s.resolution !== targetQuality) &&
          !busyShotIds.has(s.id),
      ).length,
    [shots, targetQuality, busyShotIds],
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

  const edlCutByShotId = useMemo(() => {
    const map = new Map<string, Cut>();
    for (const c of wip?.edl?.cuts ?? []) {
      if (c?.shotId) map.set(c.shotId, c);
    }
    return map;
  }, [wip?.edl?.cuts]);

  const heroCta: HeroCta = !hasPlan
    ? 'plan'
    : readyCount === 0 || remainingRenderCount > 0
      ? 'render'
      : !hasAssembledMaster || isAssemblyStale
        ? 'assemble'
        : 'save';

  const activeWipError = wip?.error && wip.error !== dismissedWipError ? wip.error : null;

  const { visibleSteps, hiddenStepCount } = useMemo(() => {
    if (steps.length <= 4) return { visibleSteps: steps, hiddenStepCount: 0 };
    const running = steps.filter((s) => s.status === 'running');
    const settled = steps.filter((s) => s.status !== 'running');
    const keepSettled = Math.max(0, 4 - running.length);
    const visible = [...settled.slice(-keepSettled), ...running].slice(-4);
    return { visibleSteps: visible, hiddenStepCount: Math.max(0, steps.length - visible.length) };
  }, [steps]);

  useEffect(() => {
    if (!hasRunningPipeline) return;
    setElapsedSec(0);
    const t0 = Date.now();
    const id = window.setInterval(() => {
      setElapsedSec(Math.floor((Date.now() - t0) / 1000));
    }, 500);
    return () => window.clearInterval(id);
  }, [hasRunningPipeline]);

  useEffect(() => {
    if (!wip?.error) {
      setDismissedWipError(null);
    } else if (dismissedWipError && wip.error !== dismissedWipError) {
      setDismissedWipError(null);
    }
  }, [wip?.error, dismissedWipError]);

  const reconcileDisconnectedStream = useCallback(
    async (
      songId: string,
      serverJobId: () => string | undefined,
      onEvent: (ev: StreamEvent) => void,
      isSettled: () => boolean,
      signal: AbortSignal,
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
          await attachJobStream(songId, onEvent, signal).catch(() => {});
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
    [applyWip],
  );

  // Hydrate song, musical score, and draft project + auto-reattach to active server jobs
  useEffect(() => {
    let active = true;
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
    callbacksRef.current.onHydrateSelection(
      cachedFirstSec?.id ?? null,
      cachedFirstSec?.shots?.[0]?.id ?? null,
      true,
    );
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
          callbacksRef.current.onHydrateSelection(firstSec.id, firstSec.shots?.[0]?.id ?? null, false);
        }
        if ((bundle.wip.previewUrl && !bundle.wip.assemblyStale) || bundle.song.video) {
          callbacksRef.current.setStageView('full');
        }

        const freshRunning = (Array.isArray(bundle.wip.jobs) ? bundle.wip.jobs : []).filter(
          (j) => j.status === 'running' && Date.now() - (j.updatedAt || j.startedAt || 0) < 10 * 60_000,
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
            if (!ev.wip && ev.type === 'shot' && ev.shotId && ev.status) {
              if (
                ev.status === 'draft' ||
                ev.status === 'queued' ||
                ev.status === 'rendering' ||
                ev.status === 'checking' ||
                ev.status === 'ready' ||
                ev.status === 'failed'
              ) {
                patchShotLocal(ev.shotId, {
                  status: ev.status,
                  ...(ev.status === 'failed' && ev.message ? { error: ev.message } : {}),
                });
              }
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
              syncBalancesRef.current();
            }
          };
          void attachJobStream(initialSong.id, onResumeEvent, ac.signal)
            .catch(() => {})
            .finally(() => {
              opControllersRef.current.delete(resumeKey);
              if (active) {
                syncBalancesRef.current();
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
                          status:
                            match.status === 'running' ? 'running' : match.status === 'done' ? 'done' : 'error',
                        };
                      }),
                    );
                  })
                  .catch(() => {});
              }
            });
        }
      })
      .catch((err: unknown) => {
        if (!active) return;
        setLoadError(err instanceof Error ? err.message : 'Could not load video project');
      });

    return () => {
      active = false;
      for (const ac of opControllersRef.current.values()) ac.abort();
      opControllersRef.current.clear();
    };
  }, [initialSong.id, reloadToken, applyWip, applyShotSketch, patchShotLocal, upsertOp, upsertStep]);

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
        .catch(() => {})
        .then(async () => {
          try {
            const next = await updateShot(songRef.current.id, shotId, patch);
            applyWip(next);
          } catch (err: unknown) {
            toast.error(err instanceof Error ? err.message : 'Could not save shot');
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
    [applyWip],
  );

  const handleSplitShot = useCallback(
    (shot: Shot, playheadSec: number) => {
      if (busyShotIds.has(shot.id)) return;
      const dur = shot.endSec - shot.startSec;
      if (dur < SHOT_LIMITS.minSplitDurationSec) {
        toast.info('Shot is too short to split');
        return;
      }
      const inBounds =
        playheadSec > shot.startSec + SHOT_LIMITS.minSplitMarginSec &&
        playheadSec < shot.endSec - SHOT_LIMITS.minSplitMarginSec;
      const splitAtSec = inBounds ? playheadSec : (shot.startSec + shot.endSec) / 2;
      void handleShotPatch(shot.id, { splitAtSec });
    },
    [handleShotPatch, busyShotIds],
  );

  // Unified NDJSON stream runner (replaces 7 duplicated operation/402-retry handlers)
  const runStream = useCallback(
    async (cfg: StreamRunConfig, retry = false): Promise<boolean> => {
      if (!retry && cfg.fundReason) {
        if (!(await ensureFunded(cfg.fundReason))) return false;
      }

      const opId = makeOpId(cfg.type);
      upsertOp(opId, {
        type: cfg.type,
        label: cfg.label,
        detail: cfg.initialDetail,
        status: 'running',
        targetIds: cfg.targetIds,
      });
      if (cfg.resetRepairCounts) repairCountsRef.current = { qa: 0, render: 0 };
      if (cfg.resetSteps) setSteps(cfg.resetSteps);
      if (cfg.resetCompletedSections) setCompletedSectionIds([]);
      if (cfg.resetThought) setThoughtStream('');
      if (cfg.focusOnStart) callbacksRef.current.focusPane(cfg.focusOnStart);

      const ac = new AbortController();
      opControllersRef.current.set(opId, ac);

      let serverJobId: string | undefined;
      let settled = false;
      let completedOk = false;

      const ctx: StreamContext = {
        opId,
        markSettled: () => {
          settled = true;
        },
        setDetail: (detail, status) => {
          upsertOp(opId, { type: cfg.type, label: cfg.label, detail, ...(status ? { status } : {}) });
        },
        completeSteps: () => {
          setSteps((prev) => prev.map((st) => (st.status === 'running' ? { ...st, status: 'done' } : st)));
        },
        failSteps: (detail) => {
          setSteps((prev) =>
            prev.map((st) => (st.status === 'running' ? { ...st, status: 'error', detail } : st)),
          );
        },
      };

      const onEvent = (ev: StreamEvent) => {
        if (ac.signal.aborted) return;
        if (ev.jobId && !serverJobId) {
          serverJobId = ev.jobId;
          upsertOp(opId, { type: cfg.type, label: cfg.label, serverJobId });
        }
        if (ev.wip) applyWip(ev.wip);
        if (!ev.wip && ev.type === 'shot' && ev.shotId && ev.status) {
          if (
            ev.status === 'draft' ||
            ev.status === 'queued' ||
            ev.status === 'rendering' ||
            ev.status === 'checking' ||
            ev.status === 'ready' ||
            ev.status === 'failed'
          ) {
            patchShotLocal(ev.shotId, {
              status: ev.status as Status,
              ...(ev.status === 'failed' && ev.message ? { error: ev.message } : {}),
            });
          }
        }
        if (ev.type === 'sketch' && ev.shotId) {
          if (ev.url) applyShotSketch(ev.shotId, ev.url);
          setSketchingIds((prev) => prev.filter((id) => id !== ev.shotId));
        }
        if (cfg.onEvent?.(ev, ctx) === true) return;

        if (ev.type === 'step' && ev.stepId && ev.label) {
          upsertStep({
            id: ev.stepId,
            label: ev.label,
            detail: ev.detail,
            status: ev.status === 'done' || ev.status === 'error' ? ev.status : 'running',
          });
          ctx.setDetail(ev.detail || ev.label);
        } else if (ev.type === 'thought' && ev.text) {
          setThoughtStream((prev) => (prev + ev.text).slice(-1400));
        } else if (ev.type === 'section' && ev.sectionId) {
          setCompletedSectionIds((prev) => (prev.includes(ev.sectionId!) ? prev : [...prev, ev.sectionId!]));
        } else if (ev.type === 'done') {
          settled = true;
          completedOk = true;
          ctx.setDetail('Ready', 'done');
          ctx.completeSteps();
        } else if (ev.type === 'cancelled') {
          settled = true;
          ctx.setDetail('Stopped', 'error');
          ctx.failSteps('Stopped');
        } else if (ev.type === 'error' && ev.message) {
          settled = true;
          ctx.setDetail(ev.message, 'error');
          ctx.failSteps(ev.message);
          toast.error(ev.message);
        }
      };

      try {
        if (cfg.beforeStart) await cfg.beforeStart();
        await cfg.execute(onEvent, ac.signal);
        if (!settled && !ac.signal.aborted) {
          await reconcileDisconnectedStream(
            songRef.current.id,
            () => serverJobId,
            onEvent,
            () => settled,
            ac.signal,
          );
        }
        if (completedOk && !ac.signal.aborted) {
          cfg.onSettledOk?.();
        }
        return completedOk;
      } catch (err: unknown) {
        if (err instanceof UnpaidError && !retry) {
          upsertOp(opId, { type: cfg.type, label: cfg.label, status: 'error' });
          const ready = await openGate({
            steps: ['terms', 'funding'],
            action: 'studio',
            reason: cfg.retryReason,
            force: true,
          });
          if (ready) return runStream(cfg, true);
          return false;
        }
        const isAbort = err instanceof Error && err.name === 'AbortError';
        if (!isAbort && !ac.signal.aborted) {
          const msg = err instanceof Error ? err.message : cfg.errorFallback;
          upsertOp(opId, { type: cfg.type, label: cfg.label, detail: msg, status: 'error' });
          toast.error(msg || cfg.errorFallback);
        }
        return false;
      } finally {
        opControllersRef.current.delete(opId);
        syncBalances();
        cfg.onFinally?.();
        if (!settled) {
          upsertOp(opId, { type: cfg.type, label: cfg.label, status: ac.signal.aborted ? 'error' : 'done' });
        }
      }
    },
    [ensureFunded, upsertOp, applyWip, applyShotSketch, patchShotLocal, upsertStep, reconcileDisconnectedStream, syncBalances],
  );

  // Unified synchronous paid action runner (replaces 4 duplicated 402-retry handlers)
  const runPaid = useCallback(
    async <T,>(cfg: PaidRunConfig<T>, retry = false): Promise<boolean> => {
      if (!retry) {
        if (!(await ensureFunded(cfg.fundReason))) return false;
      }
      const opId = makeOpId(cfg.type);
      if (cfg.busyKey) addBusyFrame(cfg.busyKey);
      upsertOp(opId, {
        type: cfg.type,
        label: cfg.label,
        detail: cfg.detail,
        status: 'running',
        targetIds: cfg.targetIds,
      });
      try {
        const res = await cfg.execute();
        upsertOp(opId, { type: cfg.type, label: cfg.label, detail: 'Ready', status: 'done' });
        cfg.onSuccess(res);
        return true;
      } catch (err: unknown) {
        if (err instanceof UnpaidError && !retry) {
          upsertOp(opId, { type: cfg.type, label: cfg.label, status: 'error' });
          if (cfg.busyKey) delBusyFrame(cfg.busyKey);
          const ready = await openGate({
            steps: ['terms', 'funding'],
            action: 'studio',
            reason: cfg.retryReason,
            force: true,
          });
          if (ready) return runPaid(cfg, true);
          return false;
        }
        const msg = err instanceof Error ? err.message : cfg.errorFallback;
        upsertOp(opId, { type: cfg.type, label: cfg.label, detail: msg, status: 'error' });
        toast.error(msg || cfg.errorFallback);
        return false;
      } finally {
        if (cfg.busyKey) delBusyFrame(cfg.busyKey);
        syncBalances();
      }
    },
    [ensureFunded, addBusyFrame, delBusyFrame, upsertOp, syncBalances],
  );

  const startConcepts = useCallback(
    async (instruction?: string) => {
      if (isConcepting || isPlanningFresh) return;
      const text = (instruction ?? '').trim();
      const costText = formatCr(VIDEO_COSTS.conceptsAll);
      await runStream({
        type: 'concepts',
        label: 'Designing 3 concepts',
        fundReason: `Add credits to propose visual concepts (${costText})`,
        retryReason: `Add credits to propose concepts (${costText})`,
        focusOnStart: 'director',
        resetSteps: [{ id: 'init', label: 'Designing 3 visual concepts', status: 'running' }],
        resetThought: true,
        errorFallback: 'Could not generate concepts',
        execute: (onEvent, signal) => {
          const selectedStyles = normalizeSelectedStyles(wipRef.current?.styles, wipRef.current?.style);
          return runConcepts(
            {
              songId: songRef.current.id,
              instruction: text || undefined,
              quality: wipRef.current?.quality ?? '720p',
              style: selectedStyles[0] ?? 'auto',
              styles: selectedStyles,
            },
            onEvent,
            signal,
          );
        },
        onEvent: (ev, ctx) => {
          if (ev.type === 'done') {
            ctx.markSettled();
            ctx.setDetail('Ready', 'done');
            ctx.completeSteps();
            callbacksRef.current.openConceptsModal();
            return true;
          }
          return false;
        },
      });
    },
    [isConcepting, isPlanningFresh, runStream],
  );

  const iterateConcepts = useCallback(
    async (
      targetScope: 'single' | 'all',
      instruction: string,
      selectedConceptId: string | null,
      singleStyleOverride?: string,
    ) => {
      if (isConcepting || busyApprovingConcept) return false;
      const text = instruction.trim();
      if (!text) {
        toast.info('Describe what you want to adjust');
        return false;
      }
      const targetConceptId = selectedConceptId ?? conceptOptions[0]?.id;
      if (targetScope === 'single' && !targetConceptId) return false;

      const board = wipRef.current?.concepts;
      const freeLeft = Math.max(0, (board?.maxFreeEdits ?? 3) - (board?.editsUsed ?? 0));
      const paidCost = targetScope === 'all' ? VIDEO_COSTS.conceptsAll : VIDEO_COSTS.conceptsSingle;
      const label = targetScope === 'all' ? 'Regenerating 3 concepts' : 'Refining concept';

      return runStream({
        type: 'concepts',
        label,
        fundReason: freeLeft === 0 ? `Free concept edits used — this follow-up costs ${formatCr(paidCost)}` : undefined,
        retryReason: `Add credits (${formatCr(paidCost)})`,
        resetSteps: [{ id: 'init', label, status: 'running' }],
        errorFallback: 'Could not update concept',
        execute: (onEvent, signal) => {
          if (targetScope === 'all') {
            const selectedStyles = normalizeSelectedStyles(wipRef.current?.styles, wipRef.current?.style);
            return runConceptsAll(
              {
                songId: songRef.current.id,
                instruction: text,
                quality: wipRef.current?.quality ?? '720p',
                style: selectedStyles[0] ?? 'auto',
                styles: selectedStyles,
              },
              onEvent,
              signal,
            );
          }
          const activeConcept = wipRef.current?.concepts?.options.find((c) => c.id === targetConceptId);
          return runConceptSingle(
            {
              songId: songRef.current.id,
              conceptId: targetConceptId!,
              instruction: text,
              style: singleStyleOverride ?? activeConcept?.style ?? wipRef.current?.style,
            },
            onEvent,
            signal,
          );
        },
        onEvent: (ev, ctx) => {
          if (ev.type === 'done') {
            ctx.markSettled();
            ctx.setDetail('Ready', 'done');
            ctx.completeSteps();
            toast.success(targetScope === 'all' ? 'Concepts refreshed' : 'Concept updated');
            return true;
          }
          return false;
        },
      });
    },
    [isConcepting, busyApprovingConcept, conceptOptions, runStream],
  );

  const submitPlan = useCallback(
    async (params: {
      instruction?: string;
      scope: Scope;
      sectionId?: string;
      shotId?: string;
      conceptScope?: 'single' | 'all';
      selectedConceptId?: string | null;
      forceStoryboard?: boolean;
      overrideScope?: Scope;
      overrideSectionId?: string;
    }): Promise<boolean> => {
      if (isPlanningFresh) return false;
      const text = (params.instruction ?? '').trim();

      if (!params.forceStoryboard && !hasPlan) {
        if (hasPendingConcepts) {
          if (text) {
            void iterateConcepts(params.conceptScope ?? 'single', text, params.selectedConceptId ?? null);
            return true;
          }
          callbacksRef.current.openConceptsModal();
          return false;
        }
        if (!wipRef.current?.concepts?.approvedId) {
          await startConcepts(text);
          return true;
        }
      }

      const activeScope = params.overrideScope ?? params.scope;
      const secId = params.overrideSectionId ?? (activeScope === 'section' ? params.sectionId : undefined);
      const shId = activeScope === 'shot' ? params.shotId : undefined;

      if (hasPlan && !text && !params.overrideScope && !params.overrideSectionId) {
        toast.info('Type an instruction for the Director first');
        return false;
      }

      const opLabel = shId
        ? `Revising ${shId.toUpperCase()}`
        : secId
          ? `Revising ${sections.find((s) => s.id === secId)?.label ?? 'section'}`
          : hasPlan
            ? 'Updating storyboard'
            : 'Building storyboard';
      const costText = formatCr(VIDEO_COSTS.storyboard);

      return runStream({
        type: 'plan',
        label: opLabel,
        targetIds: shId ? [shId] : undefined,
        fundReason: `Add credits for storyboard (${costText})`,
        retryReason: `Add credits (${costText})`,
        focusOnStart: 'director',
        resetRepairCounts: true,
        resetSteps: !hasPlan ? [{ id: 'init', label: 'Building full storyboard', status: 'running' }] : undefined,
        resetCompletedSections: !hasPlan,
        resetThought: true,
        errorFallback: 'Could not update storyboard',
        execute: (onEvent, signal) =>
          runStoryboard(
            {
              songId: songRef.current.id,
              instruction: text || undefined,
              sectionId: secId,
              shotId: shId,
              quality: wipRef.current?.quality ?? '720p',
              style: wipRef.current?.style,
            },
            onEvent,
            signal,
          ),
        onEvent: (ev, ctx) => {
          if (ev.type === 'done') {
            ctx.markSettled();
            ctx.setDetail('Ready', 'done');
            ctx.completeSteps();
            if (!secId && !shId && !wipRef.current?.previewUrl) {
              callbacksRef.current.focusPane('storyboard');
            }
            return true;
          }
          return false;
        },
      });
    },
    [isPlanningFresh, hasPlan, hasPendingConcepts, sections, iterateConcepts, startConcepts, runStream],
  );

  const approveAndBuildStoryboard = useCallback(
    async (conceptId?: string | null) => {
      const chosenId = conceptId ?? conceptOptions[0]?.id;
      if (!chosenId || busyApprovingConcept || isConcepting) return;
      if (
        !(await ensureFunded(
          `Add credits to build storyboard (${formatCr(VIDEO_COSTS.storyboard)})`,
        ))
      ) {
        return;
      }
      setBusyApprovingConcept(true);
      try {
        const approvedWip = await approveConcept(songRef.current.id, chosenId);
        applyWip(approvedWip);
        callbacksRef.current.closeConceptsModal();
        await submitPlan({ instruction: '', scope: 'song', forceStoryboard: true });
      } catch (err: unknown) {
        toast.error(err instanceof Error ? err.message : 'Could not approve concept');
      } finally {
        setBusyApprovingConcept(false);
      }
    },
    [conceptOptions, busyApprovingConcept, isConcepting, ensureFunded, applyWip, submitPlan],
  );

  const sketchSection = useCallback(
    async (sectionId?: string, mode?: SketchMode) => {
      const activePlan = wipRef.current?.plan;
      if (!activePlan) return;
      const resolvedMode: SketchMode = mode ?? (sectionId ? 'section' : 'all');

      if (resolvedMode === 'none') {
        try {
          await runSketch(songRef.current.id, { mode: 'none' }, (ev) => {
            if (ev.wip) applyWip(ev.wip);
          });
        } catch {
          // Non-blocking skip dismissal
        }
        return;
      }

      const targetIds = selectSketchTargetIds(activePlan, {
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
      const opLabel = sectionId
        ? `Sketching ${sections.find((s) => s.id === sectionId)?.label ?? 'section'} (${targetCount})`
        : resolvedMode === 'half'
          ? `Sketching half (${targetCount})`
          : `Sketching all (${targetCount})`;

      setSketchingIds((prev) => Array.from(new Set([...prev, ...targetIds])));

      await runStream({
        type: 'sketch',
        label: opLabel,
        initialDetail: `0 / ${targetCount}`,
        targetIds,
        fundReason: `Add credits to sketch ${targetCount} frames (${formatCr(sketchCr)})`,
        retryReason: `Add credits (${formatCr(sketchCr)})`,
        errorFallback: 'Sketching failed',
        beforeStart: () => flushPendingShotPatches(),
        execute: (onEvent, signal) =>
          runSketch(songRef.current.id, { mode: resolvedMode, sectionId, onlyUnsketched: true }, onEvent, signal),
        onEvent: (ev, ctx) => {
          if (ev.type === 'sketch' && ev.shotId) {
            const done = ev.doneCount ?? 0;
            const tot = ev.totalCount ?? targetCount;
            ctx.setDetail(`${done} / ${tot}`, done >= tot ? 'done' : 'running');
            return true;
          }
          return false;
        },
        onSettledOk: () => toast.success('Storyboard sketches ready'),
        onFinally: () => setSketchingIds((prev) => prev.filter((id) => !targetIds.includes(id))),
      });
    },
    [applyWip, sections, flushPendingShotPatches, runStream],
  );

  const changeQuality = useCallback(
    async (quality: Quality) => {
      if (!wipRef.current || wipRef.current.quality === quality || isAssembling) return;
      updateWipLocal((prev) => (prev ? { ...prev, quality } : prev));
      try {
        const next = await updateBible(songRef.current.id, { quality });
        applyWip(next);
      } catch (err: unknown) {
        toast.error(err instanceof Error ? err.message : 'Could not update quality');
      }
    },
    [isAssembling, updateWipLocal, applyWip],
  );

  const changeStyles = useCallback(
    async (styles: string[]) => {
      const normalized = normalizeSelectedStyles(styles);
      const nextStyle = normalized[0] ?? 'auto';
      const curStyles = normalizeSelectedStyles(wipRef.current?.styles, wipRef.current?.style);
      const unchanged =
        curStyles.length === normalized.length && curStyles.every((s, idx) => s === normalized[idx]);
      if (!wipRef.current || unchanged) return;
      updateWipLocal((prev) => (prev ? { ...prev, style: nextStyle, styles: normalized } : prev));
      try {
        const next = await updateBible(songRef.current.id, { style: nextStyle, styles: normalized });
        applyWip(next);
      } catch (err: unknown) {
        toast.error(err instanceof Error ? err.message : 'Could not update visual styles');
      }
    },
    [updateWipLocal, applyWip],
  );

  const changeStyle = useCallback(
    async (style: string) => {
      await changeStyles(style && style !== 'auto' ? [style] : []);
    },
    [changeStyles],
  );

  const renderShots = useCallback(
    async (params: { shotId?: string; sectionId?: string; onlyUnrendered?: boolean } = {}) => {
      const activeWip = wipRef.current;
      if (!activeWip?.plan) return;
      if (params.shotId && busyShotIds.has(params.shotId)) return;

      const activeQuality = activeWip.quality ?? '720p';
      const liveSections = activeWip.plan.sections ?? [];
      const liveShots = liveSections.flatMap((s) => (Array.isArray(s?.shots) ? s.shots : []));
      const targetShot = params.shotId ? liveShots.find((s) => s.id === params.shotId) : undefined;
      const candidateShots = targetShot
        ? [targetShot]
        : params.sectionId
          ? (liveSections.find((s) => s.id === params.sectionId)?.shots ?? []).filter(
              (s) =>
                !s.approved &&
                !busyShotIds.has(s.id) &&
                (!params.onlyUnrendered || !s.clipUrl || s.resolution !== activeQuality || s.status !== 'ready'),
            )
          : liveShots.filter(
              (s) =>
                !s.approved &&
                !busyShotIds.has(s.id) &&
                (!params.onlyUnrendered || !s.clipUrl || s.resolution !== activeQuality || s.status !== 'ready'),
            );
      const estCr = estimateShotsCr(candidateShots);
      const label = targetShot
        ? `Shot ${shotNumber(targetShot)} (${activeQuality})`
        : params.sectionId
          ? `${liveSections.find((s) => s.id === params.sectionId)?.label ?? 'Section'} (${activeQuality})`
          : `Render clips (${activeQuality})`;

      await runStream({
        type: 'render',
        label,
        initialDetail: params.shotId ? 'Queued' : 'Starting',
        targetIds: candidateShots.map((s) => s.id),
        fundReason:
          candidateShots.length > 0
            ? `Add credits to render (${formatCr(estCr)})`
            : undefined,
        retryReason: `Add credits to render (${formatCr(estCr)})`,
        focusOnStart: !params.shotId ? 'player' : undefined,
        errorFallback: 'Render failed',
        beforeStart: () => flushPendingShotPatches(params.shotId),
        execute: (onEvent, signal) => {
          const latestQuality = (wipRef.current ?? activeWip)?.quality ?? activeQuality;
          return runRender(
            songRef.current.id,
            {
              quality: latestQuality,
              shotId: params.shotId,
              sectionId: params.sectionId,
              onlyUnrendered: params.onlyUnrendered,
            },
            onEvent,
            signal,
          );
        },
        onEvent: (ev, ctx) => {
          if (ev.type === 'shot' && ev.shotId) {
            const currentWip = ev.wip ?? wipRef.current;
            const streamShots = currentWip?.plan?.sections?.flatMap((s) => s?.shots ?? []) ?? [];
            if (params.shotId) {
              ctx.setDetail(
                ev.status === 'ready' ? 'Ready' : ev.status === 'failed' ? 'Failed' : 'Rendering',
                ev.status === 'failed' ? 'error' : 'running',
              );
            } else {
              const liveReady = streamShots.filter((s) => Boolean(s.clipUrl)).length;
              ctx.setDetail(`${liveReady}/${streamShots.length} ready`, 'running');
            }
            return true;
          }
          if (ev.type === 'done') {
            ctx.markSettled();
            const streamShots = ev.wip?.plan?.sections?.flatMap((s) => s?.shots ?? []) ?? [];
            const allFailed = (ev.failed ?? 0) > 0 && (ev.completed ?? 0) === 0;
            const nothingRendered = (ev.completed ?? 0) === 0 && (ev.failed ?? 0) === 0;
            ctx.setDetail(
              allFailed
                ? 'Failed'
                : nothingRendered
                  ? 'Nothing to render'
                  : params.shotId
                    ? 'Ready'
                    : `${streamShots.filter((s) => Boolean(s.clipUrl)).length}/${streamShots.length} ready`,
              allFailed ? 'error' : 'done',
            );
            if (allFailed) {
              const shotErr = params.shotId ? streamShots.find((s) => s.id === params.shotId)?.error : null;
              toast.error(shotErr || 'Could not render shot. Please retry.');
            } else if (nothingRendered) {
              toast.info(
                params.shotId
                  ? 'Shot could not be rendered right now — check if it is busy or retry'
                  : 'No unlocked shots needed rendering',
              );
            }
            return true;
          }
          return false;
        },
      });
    },
    [busyShotIds, flushPendingShotPatches, runStream],
  );

  const assembleMaster = useCallback(
    async (instruction?: string, upscale: Master = 'none', saveAfter = false) => {
      if (!wipRef.current?.plan || isAssembling || readyCount === 0) return;
      const assembleCr = upscale !== 'none' ? VIDEO_COSTS.assembleUpscale : VIDEO_COSTS.assemble;
      const opLabel = upscale !== 'none' ? `Assemble (${upscale.toUpperCase()})` : 'Assemble master';
      let savedVideoUrl: string | undefined;

      await runStream({
        type: 'assemble',
        label: opLabel,
        initialDetail: 'Reviewing clips',
        fundReason: `Add credits to assemble (${formatCr(assembleCr)})`,
        retryReason: `Add credits (${formatCr(assembleCr)})`,
        focusOnStart: 'director',
        resetRepairCounts: true,
        resetSteps: [
          upscale !== 'none'
            ? { id: 'upscale', label: `Upscaling clips to ${upscale.toUpperCase()}`, status: 'running' }
            : { id: 'assemble-sample', label: 'Reviewing rendered clips', status: 'running' },
        ],
        resetThought: true,
        errorFallback: 'Assembly failed',
        execute: (onEvent, signal) =>
          runAssemble(songRef.current.id, { useProducer: true, instruction, upscale, saveAfter }, onEvent, signal),
        onEvent: (ev, ctx) => {
          if (ev.type === 'done') {
            ctx.markSettled();
            if (ev.video) {
              savedVideoUrl = ev.video;
              const updated = { ...songRef.current, video: ev.video };
              setSong(updated);
              onSongUpdatedRef.current?.(updated);
            }
            ctx.setDetail('Ready', 'done');
            ctx.completeSteps();
            callbacksRef.current.focusPane('player');
            callbacksRef.current.setStageView('full');
            toast.success(savedVideoUrl ? 'Video saved to song' : 'Master video assembled');
            return true;
          }
          return false;
        },
      });
    },
    [isAssembling, readyCount, runStream],
  );

  const upscaleMaster = useCallback(
    async (target: '1080p' | '4k', saveAfter = false) => {
      if (!wipRef.current?.plan || isAssembling || readyCount === 0) return;
      const costText = formatCr(VIDEO_COSTS.upscale);
      let savedVideoUrl: string | undefined;

      await runStream({
        type: 'upscale',
        label: `Upscale (${target.toUpperCase()})`,
        initialDetail: `Upscaling to ${target.toUpperCase()}`,
        fundReason: `Add credits to upscale (${costText})`,
        retryReason: `Add credits (${costText})`,
        focusOnStart: 'director',
        resetSteps: [{ id: 'upscale-clips', label: `Upscaling cuts to ${target.toUpperCase()}`, status: 'running' }],
        resetThought: true,
        errorFallback: 'Upscaling failed',
        execute: (onEvent, signal) => runUpscale(songRef.current.id, { target, saveAfter }, onEvent, signal),
        onEvent: (ev, ctx) => {
          if (ev.type === 'done') {
            ctx.markSettled();
            if (ev.video) {
              savedVideoUrl = ev.video;
              const updated = { ...songRef.current, video: ev.video };
              setSong(updated);
              onSongUpdatedRef.current?.(updated);
            }
            ctx.setDetail('Ready', 'done');
            ctx.completeSteps();
            callbacksRef.current.focusPane('player');
            callbacksRef.current.setStageView('full');
            toast.success(
              savedVideoUrl ? `${target.toUpperCase()} video saved to song` : `${target.toUpperCase()} master ready`,
            );
            return true;
          }
          return false;
        },
      });
    },
    [isAssembling, readyCount, runStream],
  );

  const generateFrame = useCallback(
    async (
      shotId: string,
      target: 'start' | 'end',
      options: { edit?: boolean; instruction?: string; imageSize: ImageScale },
    ): Promise<boolean> => {
      const frameKey = `${shotId}:${target}`;
      if (busyFrames.has(frameKey)) return false;

      await flushPendingShotPatches(shotId);
      const liveShot = wipRef.current?.plan?.sections.flatMap((s) => s.shots).find((s) => s.id === shotId);
      if (!liveShot) return false;

      const edit = Boolean(options.edit);
      const editText = (options.instruction ?? '').trim();
      const prompt = edit ? editText : resolveFramePrompt(liveShot, target);
      if (!prompt) {
        toast.error(edit ? 'Describe the edit first' : 'Add a scene description first');
        return false;
      }

      const costText = formatCr(VIDEO_COSTS.sketchUnit);
      return runPaid({
        type: 'frame',
        label: `${edit ? 'Editing' : 'Sketching'} Shot ${shotNumber(liveShot)}`,
        detail: `${target === 'end' ? 'End' : 'Start'} · ${options.imageSize}`,
        targetIds: [shotId],
        busyKey: frameKey,
        fundReason: `Add credits to generate a frame (${costText})`,
        retryReason: `Add credits (${costText})`,
        errorFallback: 'Could not generate sketch',
        execute: async () => {
          await flushPendingShotPatches(shotId);
          const latestShot = wipRef.current?.plan?.sections.flatMap((s) => s.shots).find((s) => s.id === shotId);
          const livePrompt = edit ? editText : latestShot ? resolveFramePrompt(latestShot, target) : prompt;
          return requestFrame(songRef.current.id, {
            target,
            shotId,
            prompt: livePrompt,
            edit,
            imageSize: options.imageSize,
          });
        },
        onSuccess: (next) => {
          applyWip(next);
          toast.success(edit ? 'Frame updated' : 'Sketch ready');
        },
      });
    },
    [busyFrames, flushPendingShotPatches, runPaid, applyWip],
  );

  const submitAssetDraft = useCallback(
    async (draft: AssetDraft): Promise<boolean> => {
      const promptText = draft.prompt.trim();
      if (!promptText) {
        toast.error(
          draft.mode === 'edit'
            ? 'Describe the edit first'
            : draft.mode === 'create'
              ? 'Describe the character or location'
              : 'Describe the reference first',
        );
        return false;
      }
      const frameKey = draft.assetId ? `asset:${draft.assetId}` : 'asset';
      if (busyFrames.has(frameKey)) return false;

      const labelText = draft.label.trim() || 'Reference';
      const costText = formatCr(VIDEO_COSTS.sketchUnit);
      const isCreate = draft.mode === 'create';
      const verb = draft.mode === 'edit' ? 'Editing' : draft.mode === 'regenerate' ? 'Regenerating' : 'Reference';

      return runPaid({
        type: 'frame',
        label: `${verb}: ${labelText}`,
        detail: draft.imageSize,
        busyKey: frameKey,
        fundReason: isCreate
          ? `Add credits to generate a reference (${costText})`
          : `Add credits to update reference (${costText})`,
        retryReason: `Add credits (${costText})`,
        errorFallback: isCreate ? 'Reference generation failed' : 'Reference update failed',
        execute: () =>
          requestFrame(songRef.current.id, {
            target: 'asset',
            ...(draft.assetId ? { assetId: draft.assetId } : {}),
            label: labelText,
            role: draft.role,
            prompt: promptText,
            ...(isCreate ? {} : { edit: draft.mode === 'edit' }),
            imageSize: draft.imageSize,
          }),
        onSuccess: (next) => {
          applyWip(next);
          toast.success(
            isCreate
              ? 'Reference sheet added'
              : draft.mode === 'edit'
                ? 'Reference updated'
                : 'Reference regenerated',
          );
        },
      });
    },
    [busyFrames, runPaid, applyWip],
  );

  const deleteAsset = useCallback(
    async (assetId: string) => {
      try {
        const next = await removeAsset(songRef.current.id, assetId);
        applyWip(next);
      } catch (err: unknown) {
        toast.error(err instanceof Error ? err.message : 'Could not remove reference');
      }
    },
    [applyWip],
  );

  const submitClipEdit = useCallback(
    async (
      shot: Shot,
      params: { instruction: string; kind: EditKind; fromSec: number; toSec: number },
    ): Promise<boolean> => {
      if (busyShotIds.has(shot.id)) return false;
      const instruction = params.instruction.trim();
      if (!instruction) return false;

      const shotCr = estimateDurationCr(Math.max(0.4, shot.endSec - shot.startSec));
      const costText = formatCr(shotCr);

      return runPaid({
        type: 'edit',
        label: `Editing Shot ${shotNumber(shot)}`,
        detail: 'Queued',
        targetIds: [shot.id],
        fundReason: `Add credits to edit this clip (${costText})`,
        retryReason: `Add credits (${costText})`,
        errorFallback: 'Clip edit failed',
        execute: async () => {
          await flushPendingShotPatches(shot.id);
          return editClip(songRef.current.id, shot.id, instruction, {
            quality: wipRef.current?.quality,
            editKind: params.kind,
            ...(params.kind === 'retake' &&
            Number.isFinite(params.fromSec) &&
            Number.isFinite(params.toSec) &&
            params.toSec > params.fromSec
              ? { startTime: params.fromSec, endTime: params.toSec }
              : {}),
          });
        },
        onSuccess: (next) => {
          applyWip(next);
          toast.success('Clip updated');
        },
      });
    },
    [busyShotIds, flushPendingShotPatches, runPaid, applyWip],
  );

  const triggerUpload = useCallback(
    (target: 'asset' | 'start' | 'end', shotId?: string, role?: Asset['role'], label?: string) => {
      uploadTargetRef.current = { target, shotId, role, label };
      uploadInputRef.current?.click();
    },
    [],
  );

  const handleFileSelected = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (!file) return;
      const cfg = uploadTargetRef.current;
      const frameKey = cfg.target === 'asset' ? 'asset' : `${cfg.shotId}:${cfg.target}`;
      addBusyFrame(frameKey);
      try {
        const next = await uploadImage(songRef.current.id, file, {
          target: cfg.target,
          shotId: cfg.shotId,
          label: cfg.target === 'asset' ? (cfg.label?.trim() || stripExtension(file.name)) : undefined,
          role: cfg.role ?? 'character',
        });
        applyWip(next);
        toast.success('Image uploaded');
      } catch (err: unknown) {
        toast.error(err instanceof Error ? err.message : 'Upload failed');
      } finally {
        delBusyFrame(frameKey);
      }
    },
    [addBusyFrame, delBusyFrame, applyWip],
  );

  const toggleAssetOnShot = useCallback(
    (shot: Shot, assetId: string) => {
      const curIds = Array.isArray(shot.assetIds) ? shot.assetIds : [];
      const has = curIds.includes(assetId);
      if (!has && curIds.length >= MAX_ASSETS) {
        toast.info(`Up to ${MAX_ASSETS} references can be attached per shot`);
        return;
      }
      const nextIds = has ? curIds.filter((id) => id !== assetId) : [...curIds, assetId].slice(0, MAX_ASSETS);
      patchShotLocal(shot.id, { assetIds: nextIds });
      void handleShotPatch(shot.id, { assetIds: nextIds });
    },
    [patchShotLocal, handleShotPatch],
  );

  const downloadMp4 = useCallback(
    async (url: string, filename: string, key: string) => {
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
        toast.error('Could not download video');
      } finally {
        setDownloadingKey(null);
      }
    },
    [downloadingKey],
  );

  const downloadMaster = useCallback(async () => {
    if (!downloadableUrl) return;
    await downloadMp4(downloadableUrl, `${sanitizeSlug(songRef.current.title)}.mp4`, 'master');
  }, [downloadableUrl, downloadMp4]);

  const downloadShot = useCallback(
    async (shot: Shot) => {
      if (!shot.clipUrl) return;
      const takeIdx = shot.takes?.findIndex(
        (tk) => (shot.activeTakeId && tk.id === shot.activeTakeId) || tk.url === shot.clipUrl,
      );
      const takeSuffix =
        shot.takes && shot.takes.length > 1 && takeIdx !== undefined && takeIdx >= 0 ? `-t${takeIdx + 1}` : '';
      await downloadMp4(
        shot.clipUrl,
        `${sanitizeSlug(songRef.current.title)}-shot-${shotNumber(shot)}${takeSuffix}.mp4`,
        shot.id,
      );
    },
    [downloadMp4],
  );

  const cancelOp = useCallback(
    async (op: ClientOp) => {
      const ac = opControllersRef.current.get(op.id);
      opControllersRef.current.delete(op.id);
      ac?.abort();
      upsertOp(op.id, { type: op.type, label: op.label, detail: 'Stopped', status: 'error' });
      const cancelId = op.serverJobId ?? (op.id.startsWith('job-') ? op.id : undefined);
      try {
        const next = await cancelRender(songRef.current.id, cancelId);
        if (next) applyWip(next);
      } catch (err: unknown) {
        toast.error(err instanceof Error ? err.message : 'Could not stop operation');
      }
    },
    [upsertOp, applyWip],
  );

  const stopPipeline = useCallback(async () => {
    for (const ac of opControllersRef.current.values()) ac.abort();
    opControllersRef.current.clear();

    setOps((prev) =>
      prev.map((op) => (op.status === 'running' ? { ...op, status: 'error', detail: 'Stopped' } : op)),
    );
    setSketchingIds([]);
    updateWipLocal(restoreLocalStage);
    setSteps((prev) =>
      prev.map((st) => (st.status === 'running' ? { ...st, status: 'error', detail: 'Stopped' } : st)),
    );

    try {
      const next = await cancelRender(songRef.current.id);
      if (next) applyWip(next);
      toast.info('Stopped');
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : 'Could not stop operation');
    }
  }, [updateWipLocal, applyWip]);

  const save = useCallback(async () => {
    if (!wipRef.current?.previewUrl || busySaving) return;
    setBusySaving(true);
    try {
      const res = await saveVideo(songRef.current.id);
      applyWip(res.wip);
      const updated = { ...songRef.current, video: res.video };
      setSong(updated);
      onSongUpdatedRef.current?.(updated);
      toast.success('Video saved to song');
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : 'Could not save video');
    } finally {
      setBusySaving(false);
    }
  }, [busySaving, applyWip]);

  const discard = useCallback(async () => {
    if (busySaving) return;
    setBusySaving(true);
    try {
      for (const ac of opControllersRef.current.values()) ac.abort();
      opControllersRef.current.clear();
      const next = await discardProject(songRef.current.id);
      clearCachedBundle(songRef.current.id);
      latestRevRef.current = -1;
      applyWip(next, { forceReset: true });
      callbacksRef.current.onClearSelection();
      setOps([]);
      setSteps([]);
      setThoughtStream('');
      setCompletedSectionIds([]);
      setSketchingIds([]);
      callbacksRef.current.focusPane('player');
      toast.info('Draft discarded');
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : 'Could not discard draft');
    } finally {
      setBusySaving(false);
    }
  }, [busySaving, applyWip]);

  const retryLoad = useCallback(() => {
    setLoadError(null);
    setReloadToken((n) => n + 1);
  }, []);

  const clearActivity = useCallback(() => {
    setOps([]);
    setSteps([]);
    setThoughtStream('');
  }, []);

  return {
    song,
    score,
    wip,
    loadError,
    retryLoad,
    activeWipError,
    dismissWipError: () => setDismissedWipError(activeWipError),
    sections,
    shots,
    bibleAssets,
    conceptOptions,
    hasPendingConcepts,
    hasApprovedConcept,
    hasPlan,
    ops,
    steps,
    visibleSteps,
    hiddenStepCount,
    thoughtStream,
    completedSectionIds,
    sketchingIds,
    elapsedSec,
    clearActivity,
    runningOpsCount,
    isConcepting,
    isPlanning,
    isPlanningFresh,
    isRendering,
    isAssembling,
    isSketchingAll,
    hasRunningPipeline,
    busyShotIds,
    busyFrames,
    busySaving,
    busyApprovingConcept,
    downloadingKey,
    readyCount,
    failedCount,
    sketchedCount,
    sketchEstimate,
    unsketchedCount,
    renderBatchCr,
    remainingRenderCount,
    allShotsReady,
    hasAssembledMaster,
    isAssemblyStale,
    downloadableUrl,
    masterVideoUrl,
    edlCutByShotId,
    heroCta,
    uploadInputRef,
    handleFileSelected,
    triggerUpload,
    patchShotLocal,
    handleShotPatch,
    handleSplitShot,
    toggleAssetOnShot,
    startConcepts,
    iterateConcepts,
    approveAndBuildStoryboard,
    submitPlan,
    sketchSection,
    changeQuality,
    changeStyle,
    changeStyles,
    renderShots,
    assembleMaster,
    upscaleMaster,
    generateFrame,
    submitAssetDraft,
    deleteAsset,
    submitClipEdit,
    downloadMaster,
    downloadShot,
    cancelOp,
    stopPipeline,
    save,
    discard,
  };
}
