import { describe, expect, it } from 'vitest';
import {
  clips,
  isBase,
  isFullSongTake,
  isMasterTargetTake,
  masterArrangement,
  mounted,
  pending,
  preview,
  pruneStaleTakeLanes,
  retained,
  source,
  sourceInterval,
} from '../../src/lib/daw/takes';
import { DEFAULT_FX, type DAWClip, type DAWTrack, type Take } from '../../src/lib/daw/types';

function makeTake(overrides: Partial<Take> & Pick<Take, 'id' | 'url' | 'is_active'>): Take {
  return {
    song_id: 'song-1',
    take_number: 1,
    model: 'acestep',
    task: 'edit',
    created_at: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

function makeClip(overrides: Partial<DAWClip> & Pick<DAWClip, 'url'>): DAWClip {
  return {
    id: 'clip-1',
    name: 'Clip',
    startTime: 0,
    duration: 30,
    offset: 0,
    ...overrides,
  };
}

function makeTrack(overrides: Partial<DAWTrack> & Pick<DAWTrack, 'id' | 'clips'>): DAWTrack {
  return {
    name: overrides.id,
    type: 'stem',
    color: '#00ff9d',
    volume: 1,
    pan: 0,
    muted: false,
    solo: false,
    fx: DEFAULT_FX,
    ...overrides,
  };
}

const take = makeTake({ id: 'take', stem_id: 'vocals', url: 'vocals.wav', is_active: true });
const tracks: DAWTrack[] = [
  makeTrack({ id: 'master', stemId: 'stem-master', clips: [makeClip({ url: 'master.wav' })] }),
  makeTrack({ id: 'vocals', clips: [makeClip({ url: 'vocals.wav' })] }),
];

describe('editor versions', () => {
  it('keeps only pending sections in Extracted and drops consumed mounts during restore', () => {
    const candidate = makeTake({
      ...take,
      id: 'candidate',
      is_active: false,
      provenance: { region: { start: 5, end: 10 } },
    });
    expect(pending(candidate)).toBe(true);
    expect(pending({ ...candidate, is_active: true })).toBe(false);
    expect(pending({ ...candidate, is_active: true, provenance: undefined, editing_start: 5, editing_end: 10 })).toBe(false);
    expect(pending({ ...candidate, model: 'demucs-htdemucs' })).toBe(false);
    expect(pending({ ...candidate, task: 'text2music', is_active: false })).toBe(false);
    expect(pending({ ...candidate, provenance: { mergedInto: 'master' } })).toBe(false);
    const mountedTracks: DAWTrack[] = [
      ...tracks,
      makeTrack({ id: 'candidate', activeTakeId: 'candidate', clips: [] }),
      makeTrack({ id: 'deleted', activeTakeId: 'deleted', clips: [] }),
    ];
    expect(retained(mountedTracks, [candidate])).toEqual(mountedTracks.slice(0, -1));
    expect(retained(mountedTracks, [])).toEqual(tracks);
  });

  it('marks only the take supplying the current lane audio as its base', () => {
    const older = makeTake({ ...take, id: 'older', url: 'older.wav' });
    const versions = [take, older];
    expect(isBase(take, tracks, versions)).toBe(true);
    expect(isBase(older, tracks, versions)).toBe(false);
    expect(isBase({ ...take, is_active: false }, tracks, versions)).toBe(false);
  });

  it('recognizes the master when its persisted stem ID differs from the editor ID', () => {
    const master = makeTake({ ...take, stem_id: 'stem-master', url: 'master.wav' });
    expect(isBase(master, tracks, [master])).toBe(true);
  });

  it('recognizes one active version stored under a separate audio object key', () => {
    const version = makeTake({ ...take, url: 'versions/vocals.wav' });
    expect(isBase(version, tracks, [version])).toBe(true);
  });

  it('does not mark an unloaded take as base', () => {
    expect(isBase(take, [], [take])).toBe(false);
    expect(isBase({ ...take, stem_id: 'unloaded', url: 'master.wav' }, tracks, [take])).toBe(false);
  });

  it('previews a compact extracted segment from its source offset', () => {
    expect(preview({ ...take, editing_start: 10, editing_end: 20, provenance: { audioOffset: 0 } })).toEqual({
      start: 0,
      end: 10,
      timelineStart: 10,
    });
  });

  it('previews a section in a full arrangement at its original interval', () => {
    expect(preview({ ...take, editing_start: 10, editing_end: 20 })).toEqual({
      start: 10,
      end: 20,
      timelineStart: 10,
    });
  });

  it('previews a full version without imposing a section boundary', () => {
    expect(preview(take)).toEqual({ start: 0, end: undefined, timelineStart: 0 });
  });

  it('clears the base check when its lane is muted', () => {
    const muted = tracks.map((track) => ({ ...track, muted: true }));
    expect(mounted(take, muted, [take])).toBe(false);
    expect(isBase(take, muted, [take])).toBe(true);
  });

  it('marks independent mounted versions without changing the persisted active take', () => {
    const version = makeTake({ ...take, id: 'mounted', is_active: false });
    const track = makeTrack({
      id: 'mounted',
      activeTakeId: 'mounted',
      muted: false,
      clips: [makeClip({ url: version.url })],
    });
    expect(mounted(version, [...tracks, track], [take, version])).toBe(true);
    expect(mounted(version, [...tracks, { ...track, muted: true }], [take, version])).toBe(true);
    expect(isBase(version, [...tracks, track], [take, version])).toBe(false);
  });

  it('resolves a candidate to its recorded source rather than its take ID', () => {
    expect(source({ ...take, id: 'candidate' }, tracks)).toBe('vocals');
    expect(source({ ...take, provenance: { target: 'master' } }, tracks)).toBe('master');
    expect(
      source(
        { ...take, stem_id: 'stm-master-1', task: 'edit' },
        [makeTrack({ id: 'master', clips: [makeClip({ url: 'master.wav' })] })],
      ),
    ).toBe('master');
    expect(source({ ...take, stem_id: 'missing' }, tracks)).toBeNull();
  });

  it('treats an edit take with a master stem_id as a master section candidate rather than a full-song remix', () => {
    const sectionEdit = makeTake({
      ...take,
      id: 'edit-1',
      stem_id: 'stm-master-1',
      task: 'edit',
      is_active: false,
      editing_start: 4,
      editing_end: 8,
      provenance: { target: 'master', region: { start: 4, end: 8 } },
    });
    expect(isMasterTargetTake(sectionEdit)).toBe(true);
    expect(isFullSongTake(sectionEdit)).toBe(false);
    expect(pending(sectionEdit)).toBe(true);
    const fullRemix = makeTake({
      ...take,
      id: 'remix-1',
      stem_id: 'stm-master-1',
      task: 'remix',
      is_active: false,
      provenance: { target: 'master' },
    });
    expect(isFullSongTake(fullRemix)).toBe(true);
    const fullAccompany = makeTake({
      ...take,
      id: 'complete-1',
      stem_id: 'stm-master-1',
      task: 'complete',
      is_active: false,
      provenance: { target: 'master' },
    });
    expect(isFullSongTake(fullAccompany)).toBe(true);
  });

  it('resolves edits of a moved take to the recorded source interval', () => {
    const moved = makeTrack({
      id: take.id,
      activeTakeId: take.id,
      clips: [makeClip({ url: take.url, startTime: 25, origin: 5, duration: 10 })],
    });
    expect(sourceInterval(take, [moved], { start: 27, end: 32 })).toEqual({ start: 7, end: 12 });
    expect(sourceInterval(take, [], { start: 7, end: 12 })).toEqual({ start: 7, end: 12 });
  });

  it('resolves a selection spanning the remaining clips of a moved take', () => {
    const moved = makeTrack({
      id: take.id,
      activeTakeId: take.id,
      clips: [
        makeClip({ id: 'clip-1', url: take.url, startTime: 25, origin: 5, duration: 5 }),
        makeClip({ id: 'clip-2', url: take.url, startTime: 40, origin: 20, duration: 5 }),
      ],
    });
    expect(sourceInterval(take, [moved], { start: 25, end: 45 })).toEqual({ start: 5, end: 25 });
  });

  it('clips remaining candidate intervals at the matching audio offsets', () => {
    const candidate = makeTake({
      ...take,
      editing_start: 5,
      editing_end: 25,
      provenance: {
        audioOffset: 0,
        regions: [
          { start: 5, end: 10 },
          { start: 20, end: 25 },
        ],
      },
    });
    expect(clips(candidate, 30).map(({ startTime, offset, duration }) => ({ startTime, offset, duration }))).toEqual([
      { startTime: 5, offset: 0, duration: 5 },
      { startTime: 20, offset: 15, duration: 5 },
    ]);
    expect(clips({ ...candidate, provenance: { ...candidate.provenance, audioOffset: 5 } }, 30)[1].offset).toBe(20);
  });

  it('computes master arrangement separation and extension segments for mounted extend clips', () => {
    expect(masterArrangement(30, [])).toEqual({
      segments: [{ startTime: 0, offset: 0, duration: 30 }],
      duration: 30,
    });
    expect(masterArrangement(30, [{ startTime: 30, duration: 30 }])).toEqual({
      segments: [{ startTime: 0, offset: 0, duration: 30 }],
      duration: 60,
    });
    expect(masterArrangement(30, [{ startTime: 10, duration: 15 }])).toEqual({
      segments: [
        { startTime: 0, offset: 0, duration: 10 },
        { startTime: 25, offset: 10, duration: 20 },
      ],
      duration: 45,
    });
  });

  it('excludes all clean separator models, active takes, and stem extractions from pending() and self-heals polluted Master takeLanes', () => {
    for (const model of ['msst-mimo-6stem', 'msst-drum-kit', 'msst-dereverb', 'msst-debleed']) {
      expect(
        pending(
          makeTake({
            id: `sep-active-${model}`,
            stem_id: 'stem-vocals',
            task: 'extract',
            model,
            url: 'vocals.wav',
            is_active: true,
            provenance: { target: 'stem', region: null },
          }),
        ),
      ).toBe(false);
      expect(
        pending(
          makeTake({
            id: `sep-inactive-${model}`,
            stem_id: 'stem-vocals',
            task: 'extract',
            model,
            url: 'vocals-old.wav',
            is_active: false,
            provenance: { target: 'stem', region: null },
          }),
        ),
      ).toBe(false);
    }
    // Any future separator model producing stem extraction rows (active or historical) must never leak
    expect(
      pending(
        makeTake({
          id: 'sep-future',
          stem_id: 'stem-drums',
          task: 'extract',
          model: 'future-separator-v9',
          url: 'drums.wav',
          is_active: false,
          provenance: { target: 'stem', region: null },
        }),
      ),
    ).toBe(false);
    // Any active take regardless of region must never be pending
    expect(
      pending(makeTake({ id: 'active-no-region', task: 'extract', model: 'acestep', url: 'x.wav', is_active: true })),
    ).toBe(false);
    // Full-song Master remix with stem_id: null matches backend isFullSongVersion
    expect(
      isFullSongTake(
        makeTake({
          id: 'rmx-null-stem',
          stem_id: null,
          task: 'remix',
          url: 'rmx.wav',
          is_active: false,
        }),
      ),
    ).toBe(true);

    // pruneStaleTakeLanes heals Master polluted with section take-lanes or merged takes while preserving full-song vtake comping
    const pendingEdit = makeTake({
      id: 'edit-pending',
      stem_id: 'stm-master',
      task: 'edit',
      url: 'edit.wav',
      is_active: false,
      editing_start: 8,
      editing_end: 16,
      provenance: { target: 'master', region: { start: 8, end: 16 } },
    });
    const pollutedMaster = makeTrack({
      id: 'master',
      originalUrl: 'master.wav',
      takeLanesExpanded: true,
      takeLanes: [
        { id: 'orig-master', name: 'Original', clipIds: ['clip-master'], compRanges: [{ start: 0, end: 8 }], sourceUrl: 'master.wav' },
        { id: 'take-lane-edit-pending', name: 'Take 1', clipIds: ['clip-edit-pending-0'], compRanges: [{ start: 8, end: 16 }], sourceUrl: 'edit.wav' },
        { id: 'take-lane-merged-gone', name: 'Take 2', clipIds: ['clip-merged-gone-0'], compRanges: [], sourceUrl: 'old.wav' },
      ],
      clips: [
        makeClip({ id: 'clip-master', url: 'master.wav', takeLaneId: 'orig-master', duration: 8 }),
        makeClip({ id: 'clip-edit-pending-0', url: 'edit.wav', takeLaneId: 'take-lane-edit-pending', startTime: 8, duration: 8 }),
      ],
    });
    const healed = pruneStaleTakeLanes([pollutedMaster], [pendingEdit], 30)[0];
    expect(healed.takeLanes).toEqual([]);
    expect(healed.takeLanesExpanded).toBe(false);
    expect(healed.clips).toHaveLength(1);
    expect(healed.clips[0].id).toBe('clip-master');
    expect(healed.clips[0].url).toBe('master.wav');
    expect(healed.clips[0].duration).toBe(30);
  });
});
