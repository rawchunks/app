import type { Plan, Quality, Shot, SketchMode, Stage, Take, Wip } from './types';

export function resolveFramePrompt(
  shot: Pick<Shot, 'prompt' | 'startFramePrompt' | 'endFramePrompt'>,
  target: 'start' | 'end',
): string {
  if (target === 'end') {
    return (shot.endFramePrompt || shot.prompt || '').trim();
  }
  return (shot.startFramePrompt || shot.prompt || '').trim();
}

function partitionSketchChunks(shots: Shot[]): Shot[][] {
  const chunks: Shot[][] = [];
  let cur: Shot[] = [];
  for (let i = 0; i < shots.length; i++) {
    const sh = shots[i];
    const hasExplicitFrame = sh.mode !== 'text' && Boolean(sh.startFrame?.url);
    const isIndependent = i > 0 && (sh.continuity === 'cut' || hasExplicitFrame || sh.mode === 'text');
    const hitHardCap = cur.length >= 10 && shots.length - i >= 2;
    if (cur.length > 0 && (isIndependent || hitHardCap)) {
      chunks.push(cur);
      cur = [];
    }
    cur.push(sh);
  }
  if (cur.length > 0) chunks.push(cur);
  return chunks;
}

export function selectSketchTargetIds(
  plan: Plan | null,
  opts: { mode?: SketchMode; sectionId?: string; shotIds?: string[]; onlyUnsketched?: boolean } = {},
): string[] {
  if (!plan) return [];
  const mode: SketchMode =
    opts.mode ??
    (opts.shotIds?.length ? 'shots' : opts.sectionId ? 'section' : 'all');
  if (mode === 'none') return [];

  const onlyUnsketched = opts.onlyUnsketched !== false;
  const filterEligible = (list: Shot[]) =>
    onlyUnsketched ? list.filter((sh) => !sh.startFrame?.url) : list;
  const all = plan.sections.flatMap((sec) => sec.shots);

  if (mode === 'shots') {
    const wanted = new Set(opts.shotIds ?? []);
    return filterEligible(all.filter((sh) => wanted.has(sh.id))).map((sh) => sh.id);
  }

  if (mode === 'section') {
    const pool = opts.sectionId
      ? plan.sections.find((sec) => sec.id === opts.sectionId)?.shots ?? []
      : [];
    return filterEligible(pool).map((sh) => sh.id);
  }

  const candidates = filterEligible(all);
  if (mode === 'all' || candidates.length <= 1) {
    return candidates.map((sh) => sh.id);
  }

  const targetCount = Math.ceil(candidates.length / 2);
  const candidateIds = new Set(candidates.map((sh) => sh.id));
  const picked = new Set<string>();
  const ordered: string[] = [];

  const add = (sh: Shot | undefined) => {
    if (!sh || ordered.length >= targetCount) return;
    if (!candidateIds.has(sh.id) || picked.has(sh.id)) return;
    picked.add(sh.id);
    ordered.push(sh.id);
  };

  for (const sec of plan.sections) {
    for (const chunk of partitionSketchChunks(sec.shots)) {
      add(chunk[0]);
    }
  }
  for (const sh of candidates) {
    if (sh.continuity === 'cut') add(sh);
  }
  if (ordered.length < targetCount) {
    const remaining = candidates.filter((sh) => !picked.has(sh.id));
    const need = targetCount - ordered.length;
    for (let i = 0; i < need && i < remaining.length; i++) {
      const idx = Math.floor((i * remaining.length) / need);
      add(remaining[idx]);
    }
    for (const sh of remaining) {
      if (ordered.length >= targetCount) break;
      add(sh);
    }
  }
  return ordered;
}

export function patchShot(
  wip: Wip | null,
  shotId: string,
  patch: Partial<Shot> | ((shot: Shot) => Shot),
): Wip | null {
  if (!wip?.plan || !shotId) return wip;
  let changed = false;
  const sections = wip.plan.sections.map((sec) => {
    let secChanged = false;
    const shots = sec.shots.map((sh) => {
      if (sh.id !== shotId) return sh;
      const next = typeof patch === 'function' ? patch(sh) : { ...sh, ...patch };
      if (next === sh) return sh;
      secChanged = true;
      return next;
    });
    if (!secChanged) return sec;
    changed = true;
    return { ...sec, shots };
  });
  if (!changed) return wip;
  return {
    ...wip,
    plan: {
      ...wip.plan,
      sections,
    },
  };
}

export function applySketchEventToWip(wip: Wip | null, shotId: string, url: string): Wip | null {
  if (!wip?.plan || !shotId || !url) return wip;
  return patchShot(wip, shotId, (sh) => {
    if (sh.startFrame?.url === url) return sh;
    return {
      ...sh,
      startFrame: {
        ...(sh.startFrame ?? {
          key: '',
          prompt: sh.startFramePrompt || sh.prompt || '',
          source: 'generated' as const,
        }),
        url,
      },
    };
  });
}

export function mergeMonotonicWip(
  prev: Wip | null,
  incoming: Wip,
  opts?: { forceReset?: boolean },
): Wip {
  if (opts?.forceReset || !prev || prev.songId !== incoming.songId) {
    return incoming;
  }

  const prevRev = Number.isFinite(prev.rev) ? prev.rev : 0;
  const nextRev = Number.isFinite(incoming.rev) ? incoming.rev : 0;

  if (nextRev === 0 && prevRev > 0) return prev;
  if (nextRev < prevRev) return prev;

  if (!prev.plan || !incoming.plan) {
    const keepStyle = incoming.style === undefined && prev.style !== undefined;
    const keepStyles = incoming.styles === undefined && prev.styles !== undefined;
    if (!keepStyle && !keepStyles) return incoming;
    return {
      ...incoming,
      ...(keepStyle ? { style: prev.style } : {}),
      ...(keepStyles ? { styles: prev.styles } : {}),
    };
  }

  const prevShots = new Map<string, Shot>();
  for (const sec of prev.plan.sections ?? []) {
    for (const sh of sec?.shots ?? []) {
      if (sh?.id) prevShots.set(sh.id, sh);
    }
  }
  if (prevShots.size === 0) return incoming;

  const sameRev = nextRev === prevRev;
  let planChanged = false;
  const sections = (incoming.plan.sections ?? []).map((sec) => {
    let secChanged = false;
    const shots = (sec?.shots ?? []).map((sh) => {
      const old = prevShots.get(sh.id);
      if (!old) return sh;

      let nextShot = sh;
      const preserveStart =
        !sh.startFrame?.url &&
        Boolean(old.startFrame?.url) &&
        (sameRev || sh.startFrame === undefined || old.startFrame?.key === '');
      const preserveEnd = !sh.endFrame?.url && Boolean(old.endFrame?.url) && (sameRev || sh.endFrame === undefined);

      let mergedTakes = sh.takes;
      let takesChanged = false;
      if (sameRev) {
        const oldTakes = Array.isArray(old.takes) ? old.takes : [];
        const incTakes = Array.isArray(sh.takes) ? sh.takes : [];
        if (oldTakes.length > 0) {
          const byId = new Map<string, Take>();
          for (const tk of oldTakes) {
            if (tk?.id) byId.set(tk.id, tk);
          }
          for (const tk of incTakes) {
            if (tk?.id) byId.set(tk.id, tk);
          }
          if (byId.size > incTakes.length) {
            mergedTakes = Array.from(byId.values()).sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
            takesChanged = true;
          }
        }
      }

      const preserveClip = sameRev && !sh.clipUrl && Boolean(old.clipUrl);
      const preserveActiveTake =
        sameRev && !sh.activeTakeId && Boolean(old.activeTakeId) && (takesChanged || preserveClip);

      if (preserveStart || preserveEnd || takesChanged || preserveClip || preserveActiveTake) {
        secChanged = true;
        nextShot = {
          ...sh,
          ...(preserveStart ? { startFrame: old.startFrame } : {}),
          ...(preserveEnd ? { endFrame: old.endFrame } : {}),
          ...(takesChanged ? { takes: mergedTakes } : {}),
          ...(preserveClip
            ? {
                clipUrl: old.clipUrl,
                clipKey: old.clipKey,
                resolution: old.resolution,
                qa: sh.qa ?? old.qa,
                status: sh.status === 'draft' ? old.status : sh.status,
              }
            : {}),
          ...(preserveActiveTake ? { activeTakeId: old.activeTakeId } : {}),
        };
      }
      return nextShot;
    });
    if (!secChanged) return sec;
    planChanged = true;
    return { ...sec, shots };
  });

  if (!planChanged) {
    const keepStyle = incoming.style === undefined && prev.style !== undefined;
    const keepStyles = incoming.styles === undefined && prev.styles !== undefined;
    if (!keepStyle && !keepStyles) return incoming;
    return {
      ...incoming,
      ...(keepStyle ? { style: prev.style } : {}),
      ...(keepStyles ? { styles: prev.styles } : {}),
    };
  }
  return {
    ...incoming,
    ...(incoming.style === undefined && prev.style !== undefined ? { style: prev.style } : {}),
    ...(incoming.styles === undefined && prev.styles !== undefined ? { styles: prev.styles } : {}),
    plan: {
      ...incoming.plan,
      sections,
    },
  };
}

export function restoreLocalStage(prev: Wip | null): Wip | null {
  if (!prev) return prev;
  const isBusyStage =
    prev.stage === 'concepts' ||
    prev.stage === 'planning' ||
    prev.stage === 'rendering' ||
    prev.stage === 'assembling';
  const hasStuckShot = Boolean(
    prev.plan?.sections?.some((sec) =>
      sec?.shots?.some(
        (sh) => sh.status === 'queued' || sh.status === 'rendering' || sh.status === 'checking',
      ),
    ),
  );
  if (!isBusyStage && !hasStuckShot) return prev;

  const plan = prev.plan
    ? {
        ...prev.plan,
        sections: (prev.plan.sections ?? []).map((sec) => ({
          ...sec,
          shots: (sec?.shots ?? []).map((sh) =>
            sh.status === 'queued' || sh.status === 'rendering' || sh.status === 'checking'
              ? { ...sh, status: sh.clipUrl ? ('ready' as const) : ('draft' as const) }
              : sh,
          ),
        })),
      }
    : null;
  const hasDirected = Boolean(
    plan && (plan.sections ?? []).some((sec) => (sec?.shots ?? []).some((sh) => Boolean(sh.prompt))),
  );
  const nextStage: Stage = isBusyStage
    ? prev.previewUrl
      ? 'ready'
      : hasDirected
        ? 'review'
        : 'idle'
    : prev.stage;
  return {
    ...prev,
    plan,
    stage: nextStage,
  };
}

export function createClientIdleWip(songId: string, quality: Quality = '720p'): Wip {
  return {
    songId,
    rev: 0,
    stage: 'idle',
    quality,
    style: 'auto',
    styles: [],
    updatedAt: 0,
    plan: null,
    messages: [],
    previewUrl: null,
    previewKey: null,
    previewRev: 0,
    masterResolution: null,
    edl: null,
    assemblyStale: false,
    jobs: [],
    error: null,
  };
}
