// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyWaveSculptToAudioBuffer,
  evaluateGranularField,
  evaluateRegionMask,
} from '@/lib/audio/sculpt';
import {
  getCachedDecodedAudioBuffer,
  setCachedDecodedAudioBuffer,
} from '@/lib/audio/fetch';
import { computeTakeMakeupGain, dawEngine } from '@/lib/daw/engine';
import {
  isMasterLocallyModified,
  useDawStore,
} from '@/lib/daw/store';
import {
  DEFAULT_FX,
  createDefaultWaveSculpt,
  findSectionEditForRegion,
  isRangeCoveredByIntervals,
  isSectionEditFxModified,
  isSectionEditMixerModified,
  isSectionEditModified,
  mergeIntervals,
  subtractInterval,
  type WaveSculptState,
} from '@/lib/daw/types';
import { api, isPublicRead } from '@/lib/api/client';
import { canonical } from '@/lib/address';
import { readSongs, readSongsWithTimestamp, writeSongs } from '@/lib/storage/catalog';
import { readTimed, writeTimed } from '@/lib/storage/quota';

function makeFakeAudioBuffer(channels: Float32Array[], sampleRate = 44100): AudioBuffer {
  const length = channels[0]?.length ?? 0;
  return {
    sampleRate,
    length,
    duration: length / sampleRate,
    numberOfChannels: channels.length,
    getChannelData: (ch: number) => channels[ch],
    copyFromChannel: () => {},
    copyToChannel: () => {},
  } as unknown as AudioBuffer;
}

describe('Granular acoustic wave sculpting physics (Issue #4)', () => {
  it('confines a picked crest strictly to its localized C2 cos^4 neighborhood without bleeding into distant peaks', () => {
    const sculpt: WaveSculptState = {
      ...createDefaultWaveSculpt(),
      mode: 'granular',
      anchors: [
        {
          id: 'pk-1',
          position: 0.5,
          radius: 0.01,
          polarity: 'both',
          gainDb: 12,
          timeShift: 0.35,
          bend: 0.5,
          smash: 0,
          smooth: 0,
          sharpen: 0.6,
        },
      ],
    };

    // Displaced crest center sits at position + timeShift * radius * 0.55 = 0.501925
    const peak = evaluateGranularField(sculpt, 0.501925);
    const halfRadius = evaluateGranularField(sculpt, 0.506);
    const justOutside = evaluateGranularField(sculpt, 0.511);
    const farNeighbor = evaluateGranularField(sculpt, 0.55);

    expect(peak.upperGainLinear).toBeGreaterThan(3.9);
    expect(peak.lowerGainLinear).toBeGreaterThan(3.9);
    expect(peak.sharpen).toBeCloseTo(0.6, 2);
    expect(halfRadius.upperGainLinear).toBeGreaterThan(1.05);
    expect(halfRadius.upperGainLinear).toBeLessThan(peak.upperGainLinear * 0.5);
    // Zero bleed outside radius
    expect(justOutside.upperGainLinear).toBeCloseTo(1.0, 5);
    expect(justOutside.lowerGainLinear).toBeCloseTo(1.0, 5);
    expect(justOutside.timeShift).toBeCloseTo(0, 5);
    expect(justOutside.bend).toBeCloseTo(0, 5);
    expect(farNeighbor.upperGainLinear).toBeCloseTo(1.0, 5);
  });

  it('produces genuine acoustic physics changes (harmonics, damping, all-pass dispersion) beyond pure volume scaling', () => {
    const sr = 8000;
    const n = 4000; // 0.5s
    const sine = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      sine[i] = 0.4 * Math.sin((2 * Math.PI * 220 * i) / sr);
    }
    const src = makeFakeAudioBuffer([sine], sr);

    // 1. Lifting a crest with horizontal bend applies nonlinear wavefront steepening + all-pass phase dispersion
    const liftSculpt: WaveSculptState = {
      ...createDefaultWaveSculpt(),
      mode: 'granular',
      anchors: [
        {
          id: 'pk-lift',
          position: 0.5,
          radius: 0.08,
          polarity: 'both',
          gainDb: 6,
          timeShift: 0.4,
          bend: 0.8,
          smash: 0,
          smooth: 0,
          sharpen: 0.8,
        },
      ],
    };
    const outLift = makeFakeAudioBuffer([new Float32Array(n)], sr);
    applyWaveSculptToAudioBuffer(src, liftSculpt, outLift);
    const liftData = outLift.getChannelData(0);

    // Measure ratio across center window: if it were pure volume scaling, out[i] / src[i] would be constant!
    const ratios: number[] = [];
    for (let i = 1900; i < 2100; i++) {
      if (Math.abs(sine[i]) > 0.2) {
        ratios.push(liftData[i] / sine[i]);
      }
    }
    const minR = Math.min(...ratios);
    const maxR = Math.max(...ratios);
    expect(maxR - minR).toBeGreaterThan(0.25);

    // Distant samples outside the anchor radius remain bit-exact untouched
    expect(liftData[100]).toBeCloseTo(sine[100], 5);
    expect(liftData[3900]).toBeCloseTo(sine[3900], 5);

    // 2. Pressing a crest down applies 2-pole viscothermal low-pass damping (attenuates high freq > low freq)
    const highFreq = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      highFreq[i] = 0.4 * Math.sin((2 * Math.PI * 2200 * i) / sr);
    }
    const dampSculpt: WaveSculptState = {
      ...createDefaultWaveSculpt(),
      mode: 'granular',
      anchors: [
        {
          id: 'pk-damp',
          position: 0.5,
          radius: 0.1,
          polarity: 'both',
          gainDb: 0,
          timeShift: 0,
          bend: 0,
          smash: 0,
          smooth: 0.9,
          sharpen: 0,
        },
      ],
    };
    const outLow = makeFakeAudioBuffer([new Float32Array(n)], sr);
    const outHigh = makeFakeAudioBuffer([new Float32Array(n)], sr);
    applyWaveSculptToAudioBuffer(src, dampSculpt, outLow);
    applyWaveSculptToAudioBuffer(makeFakeAudioBuffer([highFreq], sr), dampSculpt, outHigh);
    const rmsWindow = (arr: Float32Array) => {
      let s = 0;
      for (let i = 1900; i < 2100; i++) s += arr[i] * arr[i];
      return Math.sqrt(s / 200);
    };
    // High-frequency sine is damped substantially more than 220 Hz sine even at gainDb=0!
    expect(rmsWindow(outHigh.getChannelData(0))).toBeLessThan(rmsWindow(outLow.getChannelData(0)) * 0.75);
  });

  it('scopes macro WAV sculpt parameters strictly to sculpt.region with smooth tapers', () => {
    expect(evaluateRegionMask([0.2, 0.4], 0.1)).toBe(0);
    expect(evaluateRegionMask([0.2, 0.4], 0.3)).toBe(1);
    expect(evaluateRegionMask([0.2, 0.4], 0.5)).toBe(0);
    const edge = evaluateRegionMask([0.2, 0.4], 0.203);
    expect(edge).toBeGreaterThan(0);
    expect(edge).toBeLessThan(1);
  });
});

describe('Pinned regional Master FX, Mixer, Volume, DAW Actions & Playback Tracking', () => {
  beforeEach(() => {
    useDawStore.getState().resetDaw();
    useDawStore.getState().initProject('song-1', 'Test Track', 120, 'https://example.test/master.wav');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('pins volume, pan, FX, and sculpt to edited audio regions and NEVER moves or wipes them when selector moves or clears', () => {
    const store = useDawStore.getState();
    store.setSelection({ start: 10, end: 25 });
    store.updateSectionMixer({ volume: 1.45, pan: -0.35 });
    store.updateSectionFx('reverb', { enabled: true, wet: 0.55, decay: 3.5 });
    store.updateSectionSculpt({ drive: 0.4 });

    const afterEdit1 = useDawStore.getState();
    const master = afterEdit1.tracks.find((t) => t.id === 'master')!;
    // Whole Master track stays completely untouched at unity
    expect(master.volume).toBe(1.0);
    expect(master.pan).toBe(0);
    expect(master.fx.reverb.enabled).toBe(false);
    expect(master.sculpt).toBeUndefined();

    // Pinned edit 1 captures exact bounds [10, 25]
    expect(afterEdit1.sectionEdits).toHaveLength(1);
    const edit1 = afterEdit1.sectionEdits[0];
    expect(edit1.region).toEqual({ start: 10, end: 25 });
    expect(edit1.volume).toBe(1.45);
    expect(edit1.pan).toBe(-0.35);
    expect(edit1.fx.reverb.enabled).toBe(true);
    expect(edit1.sculpt?.region).toEqual([10 / 120, 25 / 120]);
    expect(isSectionEditMixerModified(edit1)).toBe(true);
    expect(isSectionEditFxModified(edit1)).toBe(true);
    expect(isSectionEditModified(edit1)).toBe(true);

    // Moving the selector to an unedited area [40, 55] MUST NOT move [10, 25]
    afterEdit1.setSelection({ start: 40, end: 55 });
    const afterMove = useDawStore.getState();
    expect(afterMove.sectionEdits).toHaveLength(1);
    expect(afterMove.sectionEdits[0].region).toEqual({ start: 10, end: 25 });
    expect(findSectionEditForRegion(afterMove.sectionEdits, { start: 40, end: 55 })).toBeNull();
    expect(findSectionEditForRegion(afterMove.sectionEdits, { start: 10, end: 25 })?.volume).toBe(1.45);

    // Editing [40, 55] creates a second independent pinned region
    afterMove.updateSectionMixer({ volume: 0.5 });
    const afterEdit2 = useDawStore.getState();
    expect(afterEdit2.sectionEdits).toHaveLength(2);
    expect(afterEdit2.sectionEdits[0].region).toEqual({ start: 10, end: 25 });
    expect(afterEdit2.sectionEdits[0].volume).toBe(1.45);
    expect(afterEdit2.sectionEdits[1].region).toEqual({ start: 40, end: 55 });
    expect(afterEdit2.sectionEdits[1].volume).toBe(0.5);

    // Clearing selection (Escape) preserves BOTH pinned edits
    afterEdit2.setSelection(null);
    expect(useDawStore.getState().sectionEdits).toHaveLength(2);

    // Overlapping edit [20, 45] cleanly partitions into non-overlapping sorted regions
    useDawStore.getState().setSelection({ start: 20, end: 45 });
    useDawStore.getState().updateSectionMixer({ volume: 1.8 });
    const partitioned = useDawStore.getState().sectionEdits;
    expect(partitioned.map((e) => [e.region.start, e.region.end, e.volume])).toEqual([
      [10, 20, 1.45],
      [20, 45, 1.8],
      [45, 55, 0.5],
    ]);

    // Reset clears sectionEdits and pushes undo history so Cmd+Z restores them
    useDawStore.getState().resetSectionEdit();
    expect(useDawStore.getState().sectionEdits).toHaveLength(0);
    expect(useDawStore.getState().undo()).toBe(true);
    expect(useDawStore.getState().sectionEdits).toHaveLength(3);
    expect(useDawStore.getState().redo()).toBe(true);
    expect(useDawStore.getState().sectionEdits).toHaveLength(0);
  });

  it('records passive undo/redo history across volume, EQ, sculpt, BPM, and resets all Master edits in 1 step', () => {
    // Wire passive history recorder the same way editor.tsx does
    const unsub = useDawStore.subscribe((state, previous) => {
      if (
        state.tracks !== previous.tracks ||
        state.bpm !== previous.bpm ||
        state.originals !== previous.originals ||
        state.sectionEdits !== previous.sectionEdits
      ) {
        useDawStore.getState().recordPassiveHistory(previous);
      }
    });

    try {
      let fakeNow = 1000;
      vi.spyOn(performance, 'now').mockImplementation(() => fakeNow);

      const store = useDawStore.getState();
      store.setSelection({ start: 5, end: 15 });
      store.updateSectionMixer({ volume: 1.6 });
      // Advance coalesce window so next distinct edit creates its own undo step
      fakeNow += 2000;
      useDawStore.getState().updateTrackFx('master', 'reverb', { enabled: true, wet: 0.4 });
      fakeNow += 2000;
      useDawStore.getState().updateTrackSculpt('master', { drive: 0.5 });
      fakeNow += 2000;
      useDawStore.getState().setBpm(140);

      expect(useDawStore.getState().past.length).toBeGreaterThanOrEqual(3);
      expect(isMasterLocallyModified(useDawStore.getState())).toBe(true);

      // Undo BPM -> 128
      expect(useDawStore.getState().undo()).toBe(true);
      expect(useDawStore.getState().bpm).toBe(128);
      // Redo BPM -> 140
      expect(useDawStore.getState().redo()).toBe(true);
      expect(useDawStore.getState().bpm).toBe(140);

      // Reset Master Edits resets sectionEdits, Master FX, Master sculpt, and clips in 1 undoable step
      useDawStore.getState().resetMasterEdits();
      const afterReset = useDawStore.getState();
      expect(afterReset.sectionEdits).toHaveLength(0);
      expect(afterReset.tracks.find((t) => t.id === 'master')?.fx.reverb.enabled).toBe(false);
      expect(isMasterLocallyModified(afterReset)).toBe(false);

      // Undo restores all Master edits cleanly
      expect(useDawStore.getState().undo()).toBe(true);
      expect(useDawStore.getState().sectionEdits).toHaveLength(1);
      expect(useDawStore.getState().tracks.find((t) => t.id === 'master')?.fx.reverb.enabled).toBe(true);
    } finally {
      unsub();
    }
  });

  it('reverts to an original text2music take (provenance: null) and restores a single clean Master clip', async () => {
    const originalTake = {
      id: 'tk-orig',
      song_id: 'song-1',
      take_number: 1,
      task: 'text2music',
      url: 'https://example.test/original.mp3',
      is_active: false,
      provenance: null,
      created_at: '2026-06-01T00:00:00Z',
    } as any;
    const mergedTake = {
      id: 'tk-merged',
      song_id: 'song-1',
      take_number: 2,
      task: 'merge',
      url: 'https://example.test/merged.wav',
      is_active: true,
      provenance: { target: 'master', outputDuration: 135 },
      created_at: '2026-06-01T00:05:00Z',
    } as any;

    useDawStore.setState((s) => ({
      takes: [originalTake, mergedTake],
      duration: 135,
      tracks: s.tracks.map((t) =>
        t.id === 'master'
          ? {
              ...t,
              activeTakeId: 'tk-merged',
              originalUrl: mergedTake.url,
              clips: [
                { id: 'clip-1', name: 'A', url: mergedTake.url, startTime: 0, offset: 0, duration: 50 },
                { id: 'clip-2', name: 'B', url: mergedTake.url, startTime: 60, offset: 60, duration: 75 },
              ],
            }
          : t,
      ),
    }));

    const fetchMock = vi.spyOn(api, 'fetch').mockImplementation(async (input: URL | RequestInfo) => {
      const url = String(input);
      if (url.includes('/api/editing/activate')) {
        return new Response(
          JSON.stringify({ success: true, take: { ...originalTake, is_active: true } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/api/editing/history/')) {
        return new Response(
          JSON.stringify({
            takes: [{ ...originalTake, is_active: true }, { ...mergedTake, is_active: false }],
            commits: [],
            stems: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 200 });
    });

    await useDawStore.getState().revertToOriginalMaster();
    expect(fetchMock).toHaveBeenCalled();

    const afterRevert = useDawStore.getState();
    const master = afterRevert.tracks.find((t) => t.id === 'master')!;
    expect(master.activeTakeId).toBe('tk-orig');
    expect(master.originalUrl).toBe(originalTake.url);
    expect(master.clips).toHaveLength(1);
    expect(master.clips[0].url).toBe(originalTake.url);
    expect(master.clips[0].startTime).toBe(0);
    expect(afterRevert.sectionEdits).toHaveLength(0);
    expect(afterRevert.originals).toHaveLength(0);
  });

  it('restores clips, bpm, originals, and sectionEdits in restoreSession(commits, true) and pushes Undo history', () => {
    const store = useDawStore.getState();
    const savedMaster = {
      ...store.tracks[0],
      fx: { ...structuredClone(DEFAULT_FX), reverb: { decay: 4, wet: 0.6, enabled: true } },
      clips: [
        { id: 'clip-a', name: 'A', url: 'https://example.test/master.wav', startTime: 0, offset: 0, duration: 30 },
        { id: 'clip-b', name: 'B', url: 'https://example.test/master.wav', startTime: 40, offset: 40, duration: 80 },
      ],
    };
    const commit = {
      id: 'cmt-1',
      song_id: 'song-1',
      message: 'Carved intro',
      created_at: '2026-06-01T00:00:00Z',
      timeline_snapshot: {
        tracks: [savedMaster],
        bpm: 112,
        originals: [{ start: 10, end: 20 }],
        sectionEdits: [
          {
            id: 'sec-snap-1',
            region: { start: 5, end: 12 },
            volume: 1.5,
            pan: 0,
            fx: structuredClone(DEFAULT_FX),
          },
        ],
      },
    } as any;

    store.restoreSession([commit], true);
    const restored = useDawStore.getState();
    expect(restored.bpm).toBe(112);
    expect(restored.tracks.find((t) => t.id === 'master')?.clips).toHaveLength(2);
    expect(restored.tracks.find((t) => t.id === 'master')?.fx.reverb.enabled).toBe(true);
    expect(restored.sectionEdits).toHaveLength(1);
    expect(restored.sectionEdits[0].volume).toBe(1.5);
    expect(restored.past.length).toBeGreaterThan(0);

    // Undo restores previous clean state
    expect(restored.undo()).toBe(true);
    expect(useDawStore.getState().tracks.find((t) => t.id === 'master')?.clips).toHaveLength(1);
    expect(useDawStore.getState().sectionEdits).toHaveLength(0);
  });

  it('toggles ORG/TK#* layers live without seeking/restarting and never kills playhead tracking while transport is running', () => {
    const seekSpy = vi.spyOn(dawEngine, 'seek');
    const startSpy = vi.spyOn(dawEngine, 'startTransport');

    dawEngine.audition.auditionLayerIds = ['master', 'tk-6'];
    dawEngine.updateAuditionLayers(['tk-6']);
    expect(dawEngine.audition.auditionLayerIds).toEqual(['tk-6']);
    expect(seekSpy).not.toHaveBeenCalled();
    expect(startSpy).not.toHaveBeenCalled();

    // Seeking beyond an active audition window clears stale auditionEnd & layer filters
    dawEngine.context.loopEnabled = false;
    dawEngine.audition.auditionStart = 0;
    dawEngine.audition.auditionEnd = 15;
    dawEngine.audition.auditionLayerIds = ['master', 'tk-6'];
    dawEngine.seek(22);
    expect(dawEngine.audition.auditionEnd).toBeNull();
    expect(dawEngine.audition.auditionStart).toBeNull();
    expect(dawEngine.audition.auditionLayerIds).toBeNull();

    // clearAuditionFilter clears filters cleanly without error
    dawEngine.audition.auditionLayerIds = ['tk-6'];
    dawEngine.audition.auditionStart = 0;
    dawEngine.audition.auditionEnd = 15;
    dawEngine.clearAuditionFilter();
    expect(dawEngine.audition.auditionLayerIds).toBeNull();
    expect(dawEngine.audition.auditionEnd).toBeNull();
  });

  it('never reuses or poisons AudioBuffer cache when syncTrackClips swaps clip-master to a newly merged URL', () => {
    const oldBuf = makeFakeAudioBuffer([new Float32Array([0.1, 0.2, 0.3, 0.4])], 44100);
    const loadClipSpy = vi.spyOn(dawEngine, 'loadClip').mockResolvedValue();

    setCachedDecodedAudioBuffer('https://example.test/old-master.wav', oldBuf);
    dawEngine.clips.clipLoads.set('master:clip-master', {
      trackId: 'master',
      clipId: 'clip-master',
      url: 'https://example.test/old-master.wav',
      startTime: 0,
      offset: 0,
      duration: 120,
      signature: JSON.stringify(['https://example.test/old-master.wav', 0, 0, 120]),
      buffer: oldBuf,
      promise: Promise.resolve(),
    });

    const mergedMasterTrack = {
      ...useDawStore.getState().tracks[0],
      originalUrl: 'https://example.test/merged-master.wav',
      clips: [
        {
          id: 'clip-master',
          name: 'Master Output',
          url: 'https://example.test/merged-master.wav',
          startTime: 0,
          offset: 0,
          duration: 120,
        },
      ],
    };

    dawEngine.syncTrackClips(mergedMasterTrack);

    expect(getCachedDecodedAudioBuffer('https://example.test/merged-master.wav')).toBeNull();
    expect(loadClipSpy).toHaveBeenCalledWith(
      'master',
      'clip-master',
      'https://example.test/merged-master.wav',
      0,
      0,
      120,
    );
  });

  it('handles overlapping/nested ORG intervals cleanly and moves originals with pasted layers', async () => {
    expect(mergeIntervals([{ start: 0, end: 15 }, { start: 10, end: 30 }])).toEqual([{ start: 0, end: 30 }]);
    expect(subtractInterval([{ start: 0, end: 180 }], { start: 10, end: 25 })).toEqual([
      { start: 0, end: 10 },
      { start: 25, end: 180 },
    ]);
    expect(isRangeCoveredByIntervals([{ start: 0, end: 15 }], 0, 15)).toBe(true);
    expect(isRangeCoveredByIntervals([{ start: 0, end: 15 }], 0, 30)).toBe(false);

    // Nested ORG toggles never get stuck OFF
    const store = useDawStore.getState();
    store.toggleOriginal({ start: 0, end: 180 });
    expect(isRangeCoveredByIntervals(useDawStore.getState().originals, 0, 180)).toBe(true);
    expect(isRangeCoveredByIntervals(useDawStore.getState().originals, 10, 25)).toBe(true);
    // Turning ORG ON for [10, 25] splits [0, 180] cleanly
    useDawStore.getState().toggleOriginal({ start: 10, end: 25 });
    expect(isRangeCoveredByIntervals(useDawStore.getState().originals, 10, 25)).toBe(false);
    expect(isRangeCoveredByIntervals(useDawStore.getState().originals, 0, 180)).toBe(false);
    // Turning ORG OFF again for [0, 180] cleanly merges back to [0, 180]
    useDawStore.getState().toggleOriginal({ start: 0, end: 180 });
    expect(useDawStore.getState().originals).toEqual([{ start: 0, end: 180 }]);

    // Moving a pasted sample layer with ORG muted shifts originals to the new timestamp
    useDawStore.setState({ originals: [{ start: 10, end: 25 }] });
    useDawStore.setState((s) => ({
      takes: [
        ...s.takes,
        {
          id: 'paste-1',
          song_id: 'song-1',
          take_number: 2,
          model: 'sample',
          task: 'sample' as any,
          url: 'https://example.test/sample.wav',
          is_active: false,
          created_at: '2026-06-01T00:00:00Z',
          editing_start: 10,
          editing_end: 25,
          provenance: { target: 'master', region: { start: 10, end: 25 }, audioOffset: 0 },
        },
      ],
      tracks: [
        ...s.tracks,
        {
          id: 'paste-1',
          activeTakeId: 'paste-1',
          name: 'Take #2',
          type: 'sample',
          color: '#ff00a0',
          volume: 1,
          pan: 0,
          muted: false,
          solo: false,
          mixer: { volume: 1, pan: 0, muted: false, solo: false },
          fx: structuredClone(DEFAULT_FX),
          clips: [{ id: 'clip-p1', name: 'Take #2', url: 'https://example.test/sample.wav', startTime: 10, origin: 10, offset: 0, duration: 15 }],
        },
      ],
    }));

    await useDawStore.getState().moveTake('paste-1', 20);
    expect(useDawStore.getState().originals).toEqual([{ start: 30, end: 45 }]);
  });

  it('respects ORG OFF/ON and multi-layer selection during mergeTakes and cleanly undoes/redoes Master base without ghost tracks', async () => {
    const origTake = {
      id: 'tk-orig',
      song_id: 'song-1',
      take_number: 1,
      task: 'text2music',
      url: 'https://example.test/master.wav',
      is_active: true,
      provenance: null,
      created_at: '2026-06-01T00:00:00Z',
    } as any;
    const tk6 = {
      id: 'tk-6',
      song_id: 'song-1',
      take_number: 6,
      task: 'edit',
      url: 'https://example.test/tk6.wav',
      is_active: false,
      editing_start: 0,
      editing_end: 15,
      provenance: { target: 'master', region: { start: 0, end: 15 }, audioOffset: 0 },
      created_at: '2026-06-01T00:01:00Z',
    } as any;
    const tk7 = {
      id: 'tk-7',
      song_id: 'song-1',
      take_number: 7,
      task: 'edit',
      url: 'https://example.test/tk7.wav',
      is_active: false,
      editing_start: 0,
      editing_end: 15,
      provenance: { target: 'master', region: { start: 0, end: 15 }, audioOffset: 0 },
      created_at: '2026-06-01T00:02:00Z',
    } as any;
    const mergedTake = {
      id: 'tk-merged',
      song_id: 'song-1',
      take_number: 8,
      task: 'merge',
      url: 'https://example.test/merged-only-tk6.wav',
      is_active: true,
      provenance: { target: 'master', region: { start: 0, end: 15 }, outputDuration: 120, original: false },
      created_at: '2026-06-01T00:03:00Z',
    } as any;

    useDawStore.setState((s) => ({
      takes: [origTake, tk6, tk7],
      originals: [{ start: 0, end: 15 }], // ORG explicitly UNSELECTED
      tracks: [
        { ...s.tracks[0], activeTakeId: 'tk-orig' },
        {
          id: 'tk-6',
          activeTakeId: 'tk-6',
          name: 'Take #6',
          type: 'sample',
          color: '#00ff41',
          volume: 1,
          pan: 0,
          muted: false,
          solo: false,
          mixer: { volume: 1, pan: 0, muted: false, solo: false },
          fx: structuredClone(DEFAULT_FX),
          clips: [{ id: 'c6', name: 'Take #6', url: tk6.url, startTime: 0, origin: 0, offset: 0, duration: 15 }],
        },
        {
          id: 'tk-7',
          activeTakeId: 'tk-7',
          name: 'Take #7',
          type: 'sample',
          color: '#ffaa00',
          volume: 1,
          pan: 0,
          muted: true, // tk-7 unselected
          solo: false,
          mixer: { volume: 1, pan: 0, muted: true, solo: false },
          fx: structuredClone(DEFAULT_FX),
          clips: [{ id: 'c7', name: 'Take #7', url: tk7.url, startTime: 0, origin: 0, offset: 0, duration: 15 }],
        },
      ],
    }));

    const renderSpy = vi.spyOn(dawEngine, 'render').mockResolvedValue(new Blob(['wav'], { type: 'audio/wav' }));
    const loadClipSpy = vi.spyOn(dawEngine, 'loadClip').mockResolvedValue();
    let capturedActivateBody: any = null;
    let currentBase = mergedTake;

    vi.spyOn(api, 'fetch').mockImplementation(async (input: URL | RequestInfo, init?: any) => {
      const url = String(input);
      if (url.includes('/api/editing/source')) {
        return new Response(JSON.stringify({ url: 'https://example.test/rendered-slice.wav' }), { status: 200 });
      }
      if (url.includes('/api/editing/activate')) {
        capturedActivateBody = JSON.parse(init.body);
        if (capturedActivateBody.action === 'base') {
          currentBase = capturedActivateBody.takeId === 'tk-orig' ? { ...origTake, is_active: true } : { ...mergedTake, is_active: true };
        } else {
          currentBase = { ...mergedTake, is_active: true };
        }
        return new Response(JSON.stringify({ success: true, take: currentBase }), { status: 200 });
      }
      if (url.includes('/api/editing/history/')) {
        return new Response(
          JSON.stringify({
            takes: [
              { ...origTake, is_active: currentBase.id === 'tk-orig' },
              tk7,
              { ...mergedTake, is_active: currentBase.id === 'tk-merged' },
            ],
            commits: [],
            stems: [],
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 200 });
    });

    await useDawStore.getState().mergeTakes(['tk-6'], { start: 0, end: 15 });

    // 1. Master MUST be omitted from render when ORG is unselected across [0, 15]!
    expect(renderSpy).toHaveBeenCalledWith(['tk-6'], 15, true, 0);
    expect(capturedActivateBody.composition.original).toBe(false);
    expect(capturedActivateBody.composition.takeIds).toEqual(['tk-6']);
    expect(loadClipSpy).toHaveBeenCalledWith('master', 'clip-master', mergedTake.url, 0, 0, 120);

    const afterMerge = useDawStore.getState();
    expect(afterMerge.tracks.find((t) => t.id === 'master')?.clips[0].url).toBe(mergedTake.url);
    expect(afterMerge.tracks.some((t) => t.id === 'tk-6')).toBe(false);
    // Clean single server-base undo entry (pointing to tk-orig)
    expect(afterMerge.past).toHaveLength(1);
    expect(afterMerge.past[0].serverMasterTakeId).toBe('tk-orig');

    // 2. Pressing Cmd+Z (undo) cleanly switches back to tk-orig on server with ZERO ghost tk-6 track!
    expect(useDawStore.getState().undo()).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    const afterUndo = useDawStore.getState();
    expect(afterUndo.tracks.find((t) => t.id === 'master')?.activeTakeId).toBe('tk-orig');
    expect(afterUndo.tracks.find((t) => t.id === 'master')?.clips[0].url).toBe(origTake.url);
    expect(afterUndo.tracks.some((t) => t.id === 'tk-6')).toBe(false);
    expect(afterUndo.originals).toEqual([]);

    // 3. Pressing Cmd+Shift+Z (redo) cleanly switches forward to tk-merged!
    expect(useDawStore.getState().redo()).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(useDawStore.getState().tracks.find((t) => t.id === 'master')?.activeTakeId).toBe('tk-merged');
  });
});

describe('AI Extracted layer loudness calibration (Issue #3)', () => {
  it('computes peak-safe makeup gain for quieter AI takes and unity for already-matched takes', () => {
    const sr = 1000;
    const master = new Float32Array(sr * 10);
    const quietTake = new Float32Array(sr * 10);
    const matchedTake = new Float32Array(sr * 10);
    for (let i = 0; i < master.length; i++) {
      const s = Math.sin((2 * Math.PI * 20 * i) / sr);
      master[i] = 0.4 * s;
      quietTake[i] = 0.2 * s; // -6 dB quieter
      matchedTake[i] = 0.39 * s; // within 0.2 dB
    }
    const masterBuf = makeFakeAudioBuffer([master], sr);
    const quietBuf = makeFakeAudioBuffer([quietTake], sr);
    const matchedBuf = makeFakeAudioBuffer([matchedTake], sr);

    const boost = computeTakeMakeupGain(quietBuf, masterBuf, 2, 2, 4);
    expect(boost).toBeCloseTo(2.0, 2);

    const unity = computeTakeMakeupGain(matchedBuf, masterBuf, 2, 2, 4);
    expect(unity).toBe(1.0);
  });
});

describe('App-wide caching, canonical EVM keys, and preflight-free public GETs (Issue #5)', () => {
  afterEach(() => {
    localStorage.clear();
  });

  it('canonicalizes mixed-case EVM addresses while keeping base58 Solana addresses intact', () => {
    const mixed = '0xe396121f1dFcA456D816A132Bd7639689f920794';
    const sol = 'J62vBhiY1skwoXLmh3VG7jpgu6nrwczXh7NAfZgZn2tz';
    expect(canonical(mixed)).toBe(mixed.toLowerCase());
    expect(canonical(sol)).toBe(sol);

    writeSongs([{ id: 'sng-1', title: 'Track' } as any], mixed);
    expect(readSongs(mixed.toLowerCase())?.[0].id).toBe('sng-1');
    const stamped = readSongsWithTimestamp(mixed);
    expect(stamped?.updatedAt).toBeGreaterThan(0);
    expect(localStorage.getItem(`songs:${mixed}`)).toBeNull();
  });

  it('reads and writes timestamped cache entries for instant SWR hydration', () => {
    writeTimed('market:folds:50:60', { count: 42 });
    const entry = readTimed<{ count: number }>('market:folds:50:60');
    expect(entry?.data.count).toBe(42);
    expect(entry?.updatedAt).toBeGreaterThan(0);
  });

  it('classifies public read GETs as header-less simple CORS requests while preserving auth on private/write requests', () => {
    expect(isPublicRead(new URL('https://api.rawchunks.space/api/songs'))).toBe(true);
    expect(isPublicRead(new URL('https://api.rawchunks.space/api/market/folds?limit=50'))).toBe(true);
    expect(isPublicRead(new URL('https://api.rawchunks.space/api/albums?public=true'))).toBe(true);
    expect(isPublicRead(new URL('https://api.rawchunks.space/api/playlists?limit=50'))).toBe(true);
    expect(isPublicRead(new URL('https://api.rawchunks.space/api/users?addresses=0x1'))).toBe(true);
    expect(isPublicRead(new URL('https://api.rawchunks.space/api/user/0x1'))).toBe(true);
    expect(isPublicRead(new URL('https://api.rawchunks.space/api/options'))).toBe(true);
    expect(isPublicRead(new URL('https://api.rawchunks.space/api/genres/covers?genres=pop'))).toBe(true);

    // Private creator endpoints and mutations must NEVER bypass auth headers
    expect(isPublicRead(new URL('https://api.rawchunks.space/api/songs?creator=0x1'))).toBe(false);
    expect(isPublicRead(new URL('https://api.rawchunks.space/api/albums?creator=0x1'))).toBe(false);
    expect(isPublicRead(new URL('https://api.rawchunks.space/api/playlists?creator=0x1'))).toBe(false);
    expect(isPublicRead(new URL('https://api.rawchunks.space/api/earnings?creator=0x1'))).toBe(false);
    expect(isPublicRead(new URL('https://api.rawchunks.space/api/songs'), { method: 'POST' })).toBe(false);
    expect(isPublicRead(new URL('https://api.rawchunks.space/api/songs'), { userAddress: '0x1' })).toBe(false);
  });
});
