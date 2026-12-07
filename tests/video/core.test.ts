import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { purge } from '../../src/lib/storage/quota';
import {
  clearAllVideoBundles,
  clearCachedBundle,
  readCachedVideoBundle,
  writeCachedVideoBundle,
} from '../../src/lib/video/cache';
import {
  estimateDurationCr,
  estimateShotsCr,
  estimateSketchChoice,
  formatCr,
  VIDEO_COSTS,
} from '../../src/lib/video/pricing';
import {
  MAX_ASSETS,
  type Plan,
  type Score,
  type Shot,
  type Take,
} from '../../src/lib/video/types';
import {
  applySketchEventToWip,
  createClientIdleWip,
  mergeMonotonicWip,
  patchShot,
  resolveFramePrompt,
  restoreLocalStage,
  selectSketchTargetIds,
} from '../../src/lib/video/wip';

function shot(id: string, index: number, startSec: number, endSec: number, hasStartFrame = false): Shot {
  return {
    id,
    sectionId: 'sec-1',
    index,
    startSec,
    endSec,
    startFrameIdx: startSec * 24,
    endFrameIdx: endSec * 24,
    renderSec: endSec - startSec,
    primaryHitSec: null,
    prompt: 'Scene',
    camera: '35mm',
    motion: 'pan',
    mode: 'image',
    transition: 'cut',
    accent: 'none',
    assetIds: [],
    status: 'draft',
    resolution: '720p',
    editTurns: 0,
    ...(hasStartFrame
      ? { startFrame: { url: 'https://r2.test/f.jpg', key: 'f', prompt: 'p', source: 'generated' as const } }
      : {}),
  };
}

describe('Director Client Credit Estimators', () => {
  it('matches canonical backend credit formulas for sketches and video durations', () => {
    expect(VIDEO_COSTS.conceptsAll).toBe(5);
    expect(VIDEO_COSTS.conceptsSingle).toBe(2);
    expect(VIDEO_COSTS.storyboard).toBe(2);
    expect(VIDEO_COSTS.sketchUnit).toBe(0.5);
    expect(VIDEO_COSTS.renderPerMin).toBe(50);
    expect(VIDEO_COSTS.assemble).toBe(5);
    expect(VIDEO_COSTS.upscale).toBe(5);
    expect(VIDEO_COSTS.assembleUpscale).toBe(10);

    expect(formatCr(0)).toBe('0 CR');
    expect(formatCr(0.5)).toBe('0.5 CR');
    expect(formatCr(2)).toBe('2 CR');
    expect(formatCr(5)).toBe('5 CR');
    expect(formatCr(12.5)).toBe('12.5 CR');

    expect(estimateDurationCr(60)).toBe(50);
    expect(estimateDurationCr(180)).toBe(150);
    expect(estimateDurationCr(6)).toBe(5);
    expect(estimateDurationCr(3)).toBe(2.5);

    const shots = [
      shot('shot-01', 0, 0, 10, true),
      shot('shot-02', 1, 10, 20, false),
      shot('shot-03', 2, 20, 30, false),
      shot('shot-04', 3, 30, 42, false),
      shot('shot-05', 4, 42, 60, false),
    ];
    expect(estimateShotsCr(shots)).toBe(50);
    expect(estimateShotsCr([shots[3]])).toBe(10); // 12s -> 10 CR

    const plan: Plan = {
      bible: { concept: '', look: '', palette: '', lens: '', lighting: '', motif: '', assets: [] },
      sections: [{ id: 'sec-1', label: 'Verse', tags: [], startSec: 0, endSec: 60, energy: 0.6, notes: '', shots }],
    };
    // 4 unsketched shots (shot-01 already framed by concept)
    expect(estimateSketchChoice(plan)).toEqual({
      unsketchedCount: 4,
      halfCount: 2,
      allCr: 2,
      halfCr: 1,
    });
  });

  it('applies progressive sketch stream events incrementally without clobbering concurrent shot edits', () => {
    const wip = createClientIdleWip('song-sketch-live', '720p');
    wip.rev = 8;
    wip.plan = {
      bible: { concept: 'c', look: 'l', palette: 'p', lens: '35mm', lighting: 'neon', motif: 'rain', assets: [] },
      sections: [
        {
          id: 'sec-1',
          label: 'Verse',
          tags: [],
          startSec: 0,
          endSec: 12,
          energy: 0.7,
          notes: '',
          shots: [
            { ...shot('shot-01', 0, 0, 4, false), prompt: 'Edited prompt', approved: true, startFramePrompt: 'Custom frame cue' },
            shot('shot-02', 1, 4, 8, false),
            shot('shot-03', 2, 8, 12, true),
          ],
        },
      ],
    };

    const after1 = applySketchEventToWip(wip, 'shot-01', 'https://api.rawchunks.space/api/video/media/s1.jpg');
    expect(after1).not.toBe(wip);
    expect(after1?.plan?.sections[0].shots[0].startFrame?.url).toBe('https://api.rawchunks.space/api/video/media/s1.jpg');
    expect(after1?.plan?.sections[0].shots[0].startFrame?.prompt).toBe('Custom frame cue');
    expect(after1?.plan?.sections[0].shots[0].prompt).toBe('Edited prompt');
    expect(after1?.plan?.sections[0].shots[0].approved).toBe(true);
    expect(after1?.plan?.sections[0].shots[1].startFrame).toBeUndefined();
    expect(after1?.plan?.sections[0].shots[2].startFrame?.url).toBe('https://r2.test/f.jpg');

    // Second shot arrives progressively without resetting shot-01
    const after2 = applySketchEventToWip(after1, 'shot-02', 'https://api.rawchunks.space/api/video/media/s2.jpg');
    expect(after2?.plan?.sections[0].shots[0].startFrame?.url).toBe('https://api.rawchunks.space/api/video/media/s1.jpg');
    expect(after2?.plan?.sections[0].shots[1].startFrame?.url).toBe('https://api.rawchunks.space/api/video/media/s2.jpg');

    // Idempotent & referentially stable when URL already matches, shotId missing, or wip is null
    expect(applySketchEventToWip(after2, 'shot-02', 'https://api.rawchunks.space/api/video/media/s2.jpg')).toBe(after2);
    expect(applySketchEventToWip(after2, 'shot-99', 'https://api.rawchunks.space/api/video/media/s99.jpg')).toBe(after2);
    expect(applySketchEventToWip(null, 'shot-01', 'https://api.rawchunks.space/api/video/media/s1.jpg')).toBeNull();
  });

  it('patches a single shot immutably with structural sharing across untouched sections and shots', () => {
    const wip = createClientIdleWip('song-patch', '720p');
    wip.rev = 4;
    wip.plan = {
      bible: { concept: 'c', look: 'l', palette: 'p', lens: '35mm', lighting: 'neon', motif: 'rain', assets: [] },
      sections: [
        {
          id: 'sec-1',
          label: 'Verse',
          tags: [],
          startSec: 0,
          endSec: 8,
          energy: 0.6,
          notes: '',
          shots: [shot('s1', 0, 0, 4), shot('s2', 1, 4, 8)],
        },
        {
          id: 'sec-2',
          label: 'Chorus',
          tags: [],
          startSec: 8,
          endSec: 12,
          energy: 0.9,
          notes: '',
          shots: [shot('s3', 2, 8, 12)],
        },
      ],
    };

    const next = patchShot(wip, 's2', { prompt: 'Updated motion', camera: '50mm' });
    expect(next).not.toBe(wip);
    expect(next?.plan?.sections[0].shots[1].prompt).toBe('Updated motion');
    expect(next?.plan?.sections[0].shots[1].camera).toBe('50mm');
    // Structural sharing for untouched sibling shot and untouched section
    expect(next?.plan?.sections[0].shots[0]).toBe(wip.plan.sections[0].shots[0]);
    expect(next?.plan?.sections[1]).toBe(wip.plan.sections[1]);
    // No-op when shot id does not exist or wip is null
    expect(patchShot(wip, 'missing', { prompt: 'x' })).toBe(wip);
    expect(patchShot(null, 's1', { prompt: 'x' })).toBeNull();
  });

  it('resolves start and end frame prompts without appending hardcoded suffixes', () => {
    const base = {
      ...shot('shot-01', 0, 0, 5, false),
      prompt: 'Handheld tracking shot down wet alley',
    };
    expect(resolveFramePrompt(base, 'start')).toBe('Handheld tracking shot down wet alley');
    expect(resolveFramePrompt(base, 'end')).toBe('Handheld tracking shot down wet alley');
    expect(resolveFramePrompt(base, 'end')).not.toContain('Closing moment');

    const explicit = {
      ...base,
      startFramePrompt: 'Opening still: silhouette under sodium lamp',
      endFramePrompt: 'Closing still: close-up of raindrop on chrome',
    };
    expect(resolveFramePrompt(explicit, 'start')).toBe('Opening still: silhouette under sodium lamp');
    expect(resolveFramePrompt(explicit, 'end')).toBe('Closing still: close-up of raindrop on chrome');
  });

  it('selects section and chunk openers across sections for half sketch mode', () => {
    expect(MAX_ASSETS).toBe(6);
    const plan: Plan = {
      bible: { concept: '', look: '', palette: '', lens: '', lighting: '', motif: '', assets: [] },
      sections: [
        {
          id: 'sec-1',
          label: 'Verse',
          tags: [],
          startSec: 0,
          endSec: 16,
          energy: 0.5,
          notes: '',
          shots: [
            { ...shot('s1-1', 0, 0, 4, false), sectionId: 'sec-1', continuity: 'cut' },
            { ...shot('s1-2', 1, 4, 8, false), sectionId: 'sec-1', continuity: 'continue' },
            { ...shot('s1-3', 2, 8, 12, false), sectionId: 'sec-1', continuity: 'continue' },
            { ...shot('s1-4', 3, 12, 16, false), sectionId: 'sec-1', continuity: 'continue' },
          ],
        },
        {
          id: 'sec-2',
          label: 'Chorus',
          tags: [],
          startSec: 16,
          endSec: 32,
          energy: 0.9,
          notes: '',
          shots: [
            { ...shot('s2-1', 4, 16, 20, false), sectionId: 'sec-2', continuity: 'cut' },
            { ...shot('s2-2', 5, 20, 24, false), sectionId: 'sec-2', continuity: 'continue' },
            { ...shot('s2-3', 6, 24, 28, false), sectionId: 'sec-2', continuity: 'cut' },
            { ...shot('s2-4', 7, 28, 32, false), sectionId: 'sec-2', continuity: 'continue' },
          ],
        },
      ],
    };

    const half = selectSketchTargetIds(plan, { mode: 'half', onlyUnsketched: true });
    expect(half).toHaveLength(4);
    // Must include section 2 openers (s2-1 and s2-3), NOT naive first 4 shots s1-1..s1-4
    expect(half).toContain('s1-1');
    expect(half).toContain('s2-1');
    expect(half).toContain('s2-3');
    expect(half).not.toEqual(['s1-1', 's1-2', 's1-3', 's1-4']);

    expect(selectSketchTargetIds(plan, { mode: 'section', sectionId: 'sec-2' })).toEqual([
      's2-1',
      's2-2',
      's2-3',
      's2-4',
    ]);
    expect(selectSketchTargetIds(plan, { mode: 'none' })).toEqual([]);
  });
});

describe('Video Bundle Cache Invalidation', () => {
  const sampleScore: Score = {
    songId: 'song-a',
    title: 'Song A',
    prompt: '',
    genres: [],
    mood: [],
    production: [],
    vocal: [],
    durationSec: 60,
    bpm: 120,
    pulseBpm: 120,
    meter: 4,
    keyScale: 'C minor',
    vocalLanguage: 'en',
    beats: [
      { index: 0, bar: 0, beatInBar: 0, t: 0, strength: 1 },
      { index: 1, bar: 0, beatInBar: 1, t: 0.5, strength: 0.6 },
      { index: 2, bar: 0, beatInBar: 2, t: 1, strength: 0.8 },
    ],
    bars: [],
    hits: [],
    segments: [],
    sections: [],
    tags: [],
  };

  beforeEach(() => {
    clearAllVideoBundles();
    localStorage.clear();
  });

  afterEach(() => {
    clearAllVideoBundles();
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('clears a single song bundle from memory and localStorage without affecting other songs', () => {
    const wipA = { ...createClientIdleWip('song-a'), rev: 9 };
    const wipB = { ...createClientIdleWip('song-b'), rev: 4 };
    writeCachedVideoBundle('song-a', sampleScore, wipA);
    writeCachedVideoBundle('song-b', { ...sampleScore, songId: 'song-b' }, wipB);

    expect(readCachedVideoBundle('song-a')?.wip.rev).toBe(9);
    expect(localStorage.getItem('video-bundle:song-a')).not.toBeNull();

    clearCachedBundle('song-a');

    expect(readCachedVideoBundle('song-a')).toBeNull();
    expect(localStorage.getItem('video-bundle:song-a')).toBeNull();
    expect(readCachedVideoBundle('song-b')?.wip.rev).toBe(4);
    expect(localStorage.getItem('video-bundle:song-b')).not.toBeNull();
  });

  it('purges all video bundles from memory and localStorage on purge()', () => {
    writeCachedVideoBundle('song-a', sampleScore, { ...createClientIdleWip('song-a'), rev: 7 });
    writeCachedVideoBundle('song-b', { ...sampleScore, songId: 'song-b' }, { ...createClientIdleWip('song-b'), rev: 3 });

    purge();

    expect(readCachedVideoBundle('song-a')).toBeNull();
    expect(readCachedVideoBundle('song-b')).toBeNull();
    expect(localStorage.getItem('video-bundle:song-a')).toBeNull();
    expect(localStorage.getItem('video-bundle:song-b')).toBeNull();
  });

  it('refuses lower-rev or idle rev=0 wip from clobbering newer cached wip while allowing score updates and force resets', () => {
    const freshWip = { ...createClientIdleWip('song-a'), rev: 9, stage: 'review' as const };
    writeCachedVideoBundle('song-a', sampleScore, freshWip);

    // Slower background fetch returning stale rev=5 wip + fresh stems must keep rev=9 wip while updating score
    const scoreWithStems: Score = { ...sampleScore, stems: { vocals: 'https://r2.test/v.mp3' } };
    writeCachedVideoBundle('song-a', scoreWithStems, { ...createClientIdleWip('song-a'), rev: 5, stage: 'planning' });
    expect(readCachedVideoBundle('song-a')?.wip.rev).toBe(9);
    expect(readCachedVideoBundle('song-a')?.score.stems?.vocals).toBe('https://r2.test/v.mp3');

    // rev=0 idle snapshot cannot overwrite active rev=9 unless force: true
    writeCachedVideoBundle('song-a', scoreWithStems, createClientIdleWip('song-a'));
    expect(readCachedVideoBundle('song-a')?.wip.rev).toBe(9);

    writeCachedVideoBundle('song-a', scoreWithStems, createClientIdleWip('song-a'), { force: true });
    expect(readCachedVideoBundle('song-a')?.wip.rev).toBe(0);
  });
});

describe('Monotonic Wip Merging & Stage Recovery', () => {
  function makeTake(id: string, createdAt: number): Take {
    return {
      id,
      url: `https://r2.test/${id}.mp4`,
      key: `clips/${id}.mp4`,
      resolution: '720p',
      createdAt,
    };
  }

  function makePlan(shots: Shot[]): Plan {
    return {
      bible: { concept: 'c', look: 'l', palette: 'p', lens: '35mm', lighting: 'neon', motif: 'rain', assets: [] },
      sections: [{ id: 'sec-1', label: 'Verse', tags: [], startSec: 0, endSec: 20, energy: 0.7, notes: '', shots }],
    };
  }

  it('rejects rev=0 or stale rev<prev.rev unless forceReset is explicitly set', () => {
    const active = { ...createClientIdleWip('song-1'), rev: 8, stage: 'review' as const };
    const idleZero = createClientIdleWip('song-1');
    const stale = { ...createClientIdleWip('song-1'), rev: 6, stage: 'planning' as const };

    expect(mergeMonotonicWip(active, idleZero)).toBe(active);
    expect(mergeMonotonicWip(active, stale)).toBe(active);
    expect(mergeMonotonicWip(active, idleZero, { forceReset: true })).toBe(idleZero);
  });

  it('preserves local optimistic frames, clips, and unioned takes on equal rev without wiping media', () => {
    const take1 = makeTake('tk-1', 1000);
    const take2 = makeTake('tk-2', 2000);
    const prev = {
      ...createClientIdleWip('song-1'),
      rev: 10,
      stage: 'review' as const,
      plan: makePlan([
        {
          ...shot('shot-1', 0, 0, 6, true),
          endFrame: { url: 'https://r2.test/end.jpg', key: 'end', prompt: 'e', source: 'generated' },
          clipUrl: take2.url,
          clipKey: take2.key,
          status: 'ready',
          takes: [take1, take2],
          activeTakeId: 'tk-2',
        },
      ]),
    };

    const staleEqualRev = {
      ...createClientIdleWip('song-1'),
      rev: 10,
      stage: 'review' as const,
      plan: makePlan([
        {
          ...shot('shot-1', 0, 0, 6, false),
          takes: [take1],
        },
      ]),
    };

    const merged = mergeMonotonicWip(prev, staleEqualRev);
    const mergedShot = merged.plan!.sections[0].shots[0];
    expect(mergedShot.startFrame?.url).toBe('https://r2.test/f.jpg');
    expect(mergedShot.endFrame?.url).toBe('https://r2.test/end.jpg');
    expect(mergedShot.clipUrl).toBe(take2.url);
    expect(mergedShot.takes?.map((t) => t.id)).toEqual(['tk-1', 'tk-2']);
    expect(mergedShot.activeTakeId).toBe('tk-2');
    expect(mergedShot.status).toBe('ready');
  });

  it('accepts higher-rev server takes and clips while preserving optimistic streamed startFrame if missing', () => {
    const take1 = makeTake('tk-1', 1000);
    const take2 = makeTake('tk-2', 2000);
    const prev = {
      ...createClientIdleWip('song-1'),
      rev: 10,
      stage: 'review' as const,
      plan: makePlan([
        {
          ...shot('shot-1', 0, 0, 6, true),
          clipUrl: take1.url,
          takes: [take1],
          activeTakeId: 'tk-1',
        },
      ]),
    };

    const newerServer = {
      ...createClientIdleWip('song-1'),
      rev: 11,
      stage: 'review' as const,
      plan: makePlan([
        {
          ...shot('shot-1', 0, 0, 6, false),
          clipUrl: take2.url,
          clipKey: take2.key,
          status: 'ready',
          takes: [take1, take2],
          activeTakeId: 'tk-2',
        },
      ]),
    };

    const merged = mergeMonotonicWip(prev, newerServer);
    const mergedShot = merged.plan!.sections[0].shots[0];
    expect(merged.rev).toBe(11);
    expect(mergedShot.startFrame?.url).toBe('https://r2.test/f.jpg');
    expect(mergedShot.clipUrl).toBe(take2.url);
    expect(mergedShot.activeTakeId).toBe('tk-2');
  });

  it('honors explicit server invalidation startFrame: null on higher rev while preserving optimistic streamed sketches', () => {
    const prevPersisted = {
      ...createClientIdleWip('song-1'),
      rev: 10,
      stage: 'review' as const,
      plan: makePlan([
        {
          ...shot('shot-1', 0, 0, 6, true),
          startFrame: { url: 'https://r2.test/old.jpg', key: 'frames/old.jpg', prompt: 'old', source: 'generated' },
        },
        {
          ...shot('shot-2', 1, 6, 12, false),
          startFrame: { url: 'https://r2.test/live-sketch.jpg', key: '', prompt: 'live', source: 'generated' },
        },
      ]),
    };

    const serverInvalidated = {
      ...createClientIdleWip('song-1'),
      rev: 11,
      stage: 'review' as const,
      plan: makePlan([
        { ...shot('shot-1', 0, 0, 6, false), startFrame: null },
        { ...shot('shot-2', 1, 6, 12, false), startFrame: null },
      ]),
    };

    const merged = mergeMonotonicWip(prevPersisted, serverInvalidated);
    expect(merged.plan!.sections[0].shots[0].startFrame).toBeNull();
    expect(merged.plan!.sections[0].shots[1].startFrame?.url).toBe('https://r2.test/live-sketch.jpg');
  });

  it('restoreLocalStage clears stuck checking, queued, and rendering shots even when stage is already review', () => {
    const stuckInReview = {
      ...createClientIdleWip('song-1'),
      rev: 12,
      stage: 'review' as const,
      plan: makePlan([
        { ...shot('shot-1', 0, 0, 5, true), status: 'checking', clipUrl: 'https://r2.test/c1.mp4' },
        { ...shot('shot-2', 1, 5, 10, true), status: 'queued' },
        { ...shot('shot-3', 2, 10, 15, true), status: 'rendering' },
      ]),
    };

    const recovered = restoreLocalStage(stuckInReview);
    expect(recovered?.stage).toBe('review');
    expect(recovered?.plan?.sections[0].shots.map((s) => s.status)).toEqual(['ready', 'draft', 'draft']);

    const stuckInRendering = { ...stuckInReview, stage: 'rendering' as const };
    const recoveredFromRendering = restoreLocalStage(stuckInRendering);
    expect(recoveredFromRendering?.stage).toBe('review');
    expect(recoveredFromRendering?.plan?.sections[0].shots[0].status).toBe('ready');
  });
});
