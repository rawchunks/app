// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useDawStore } from '../src/lib/daw/store';
import type { Take, DAWTrack } from '../src/lib/daw/types';
import { dawEngine } from '../src/lib/daw/engine';

const initial = useDawStore.getInitialState();
afterEach(() => useDawStore.setState(initial, true));

describe('project initialization', () => {
  it('uses only chosen lanes when adding a part', () => {
    useDawStore.getState().initProject('song', 'Session', 10, 'master.wav');
    useDawStore.getState().toggleLegoContext('bass');
    useDawStore.getState().toggleLegoContext('keys');
    expect(useDawStore.getState().legoContextTrackIds).toEqual(['bass', 'keys']);
    useDawStore.getState().toggleLegoContext('bass');
    expect(useDawStore.getState().legoContextTrackIds).toEqual(['keys']);
  });
  it('does not display versions from the previously opened song', () => {
    useDawStore.setState({ takes: [{ id: 'old' } as Take], commits: [{ id: 'old' } as any] });
    useDawStore.getState().initProject('next', 'Next', 10, 'next.wav');
    expect(useDawStore.getState().takes).toEqual([]);
    expect(useDawStore.getState().commits).toEqual([]);
  });
  it('restores cached lanes and takes during initialization', () => {
    const take = { id: 'take', song_id: 'song', take_number: 1, task: 'extract', url: 'take.wav', is_active: false } as Take;
    useDawStore.getState().initProject('song', 'Session', 10, 'master.wav', {
      stems: [{ id: 'bass', song_id: 'song', name: 'Bass', type: 'bass', url: '', volume: .5, pan: 0, is_muted: false, is_solo: false }],
      takes: [take], commits: [],
    });
    expect(useDawStore.getState().tracks.map(track => track.id)).toEqual(['master', 'bass']);
    expect(useDawStore.getState().tracks[1].volume).toBe(.5);
    expect(useDawStore.getState().takes).toEqual([take]);
  });
  it('restores pending jobs, muted mounts, original section choices and tempo from the cache', () => {
    vi.spyOn(dawEngine, 'loadClip').mockResolvedValue();
    useDawStore.getState().initProject('song', 'Session', 30, 'master.wav');
    const master = useDawStore.getState().tracks[0];
    const overlay = { ...master, id: 'part', activeTakeId: 'part', muted: true, clips: [{ ...master.clips[0], id: 'part:5:10', startTime: 8, origin: 5, duration: 5 }] };
    const operation = { id: 'edit-job', task: 'edit', status: 'processing' } as const;
    useDawStore.getState().initProject('song', 'Session', 30, 'master.wav', {
      stems: [], takes: [{ id: 'part', task: 'extract' } as Take], commits: [],
      session: { tracks: [master, overlay], originals: [{ start: 8, end: 13 }], operations: [operation], bpm: 100 },
    });
    expect(useDawStore.getState()).toMatchObject({ bpm: 100, originals: [{ start: 8, end: 13 }], operations: [operation] });
    expect(useDawStore.getState().tracks[1]).toMatchObject({ muted: true, clips: [{ startTime: 8, origin: 5 }] });
  });
  it('restores saved notes, patterns, mixer settings and tempo without replacing current stem audio', () => {
    useDawStore.getState().initProject('song', 'Session', 10, 'master.wav');
    const master = useDawStore.getState().tracks[0];
    const keys = {
      ...master, id: 'keys', name: 'Keys', type: 'pianoroll', clips: [], volume: .4,
      pianoRollNotes: [{ id: 'note', pitch: 'C4', midi: 60, startTime: 0, duration: 1, velocity: .8 }]
    } as DAWTrack;
    const drums = {
      ...master, id: 'drums', name: 'Drums', type: 'sequencer', clips: [],
      sequencerVoices: [{ name: 'KICK', steps: [true, false], velocity: [.8, .8], muted: false }]
    } as DAWTrack;
    useDawStore.getState().initProject('song', 'Session', 10, 'current.wav', {
      stems: [], takes: [], commits: [{ id: 'snapshot', timeline_snapshot: { tracks: [master, keys, drums], bpm: 96 } } as any],
    });
    const state = useDawStore.getState();
    expect(state.tracks.map(track => track.id)).toEqual(['master', 'synth-pianoroll', 'synth-sequencer']);
    expect(state.tracks[0].clips[0].url).toBe('current.wav');
    expect(state.tracks[1]).toMatchObject({ volume: .4, pianoRollNotes: keys.pianoRollNotes });
    expect(state.tracks[2].sequencerVoices).toEqual(drums.sequencerVoices);
    expect(state.bpm).toBe(96);
  });
});

describe('mounted takes', () => {
  const takes = [
    { id: 'first', take_number: 2, url: 'first.wav', task: 'extract', editing_start: 4, editing_end: 7, provenance: { audioOffset: 0 } },
    { id: 'second', take_number: 3, url: 'second.wav', task: 'cover' },
  ] as Take[];

  beforeEach(() => {
    vi.spyOn(dawEngine, 'loadClip').mockResolvedValue();
    vi.spyOn(dawEngine, 'updateTrackMixer').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'disposeTrack').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'stopAuditionTake').mockImplementation(() => { });
    useDawStore.getState().initProject('song', 'Session', 10, 'master.wav');
    useDawStore.getState().setTakes(takes);
  });

  it('mounts several takes without replacing the saved master', () => {
    useDawStore.getState().toggleTake('first');
    useDawStore.getState().toggleTake('second');
    const state = useDawStore.getState();
    expect(state.tracks.filter(track => track.activeTakeId).map(track => track.activeTakeId)).toEqual(['first', 'second']);
    expect(state.tracks[0].clips[0].url).toBe('master.wav');
    expect(state.takes).toEqual(takes);
    expect(state.commits).toEqual([]);
    expect(dawEngine.loadClip).toHaveBeenCalledWith('first', 'first:4:7', 'first.wav', 4, 0, 3);
  });

  it('unmounts one take without removing another', () => {
    useDawStore.getState().toggleTake('first');
    useDawStore.getState().toggleTake('second');
    useDawStore.getState().toggleTake('first');
    expect(useDawStore.getState().tracks.map(track => track.id)).toEqual(['master', 'second']);
    expect(dawEngine.disposeTrack).toHaveBeenCalledWith('first');
  });
  it('reconciles deleted merged mounts without discarding other pending layers', () => {
    useDawStore.getState().toggleTake('first');
    useDawStore.getState().toggleTake('second');
    useDawStore.getState().setTakes([takes[1]]);
    expect(useDawStore.getState().tracks.map(track => track.id)).toEqual(['master', 'second']);
    expect(dawEngine.disposeTrack).toHaveBeenCalledWith('first');
  });

  it('toggles a stem extract on its existing lane', () => {
    const state = useDawStore.getState();
    state.setTracks([...state.tracks, { ...state.tracks[0], id: 'bass', stemId: 'bass', name: 'Bass', clips: [{ ...state.tracks[0].clips[0], url: 'bass.wav' }] }]);
    state.setTakes([{ id: 'bass-take', stem_id: 'bass', task: 'extract', is_active: true, url: 'bass.wav' } as Take]);
    state.toggleTake('bass-take');
    expect(useDawStore.getState().tracks.find(track => track.id === 'bass')).toMatchObject({ muted: true, solo: false });
    state.toggleTake('bass-take');
    expect(useDawStore.getState().tracks.find(track => track.id === 'bass')).toMatchObject({ muted: false });
    expect(useDawStore.getState().tracks).toHaveLength(2);
    expect(useDawStore.getState().tracks[0].clips[0].url).toBe('master.wav');
  });

  it('restores independent mounts from the existing session snapshot', () => {
    useDawStore.getState().toggleTake('first');
    useDawStore.getState().toggleTake('second');
    const tracks = useDawStore.getState().tracks;
    useDawStore.getState().initProject('song', 'Session', 10, 'master.wav', {
      takes, stems: [], commits: [{ id: 'commit', timeline_snapshot: { tracks } } as any],
    });
    expect(useDawStore.getState().tracks.filter(track => track.activeTakeId).map(track => track.activeTakeId)).toEqual(['first', 'second']);
  });

  it('unmounts a silenced take when its mount button is clicked again', () => {
    useDawStore.getState().toggleTake('first');
    useDawStore.getState().updateTrackMixer('first', { muted: true });
    useDawStore.getState().toggleTake('first');
    expect(useDawStore.getState().tracks.some(track => track.id === 'first')).toBe(false);
  });

  it('does not remove an existing lane that stores its active take ID', () => {
    const state = useDawStore.getState();
    const bass = { ...state.tracks[0], id: 'bass', stemId: 'bass', activeTakeId: 'bass-take', name: 'Bass', clips: [{ ...state.tracks[0].clips[0], url: 'bass.wav' }] };
    state.setTracks([...state.tracks, bass]);
    state.setTakes([{ id: 'bass-take', stem_id: 'bass', task: 'extract', is_active: true, url: 'bass.wav' } as Take]);
    state.toggleTake('bass-take');
    expect(useDawStore.getState().tracks.find(track => track.id === 'bass')).toMatchObject({ muted: true });
    expect(dawEngine.disposeTrack).not.toHaveBeenCalledWith('bass');
  });

  it('does not consume an enabled layer excluded by another lane solo', async () => {
    await useDawStore.getState().toggleTake('first');
    useDawStore.getState().updateTrackMixer('master', { solo: true });
    const render = vi.spyOn(dawEngine, 'render');
    await useDawStore.getState().mergeTakes(['first']);
    expect(render).not.toHaveBeenCalled();
    expect(useDawStore.getState().tracks.some(track => track.id === 'first')).toBe(true);
  });
  it('removes a failed mount without affecting other tracks', async () => {
    await useDawStore.getState().toggleTake('second');
    vi.mocked(dawEngine.loadClip).mockRejectedValueOnce(new Error('Audio unavailable'));
    await useDawStore.getState().toggleTake('first');
    expect(useDawStore.getState().tracks.map(track => track.id)).toEqual(['master', 'second']);
  });
});

describe('lane audition', () => {
  it('keeps the saved arrangement unchanged during an isolated audition', () => {
    vi.spyOn(dawEngine, 'startTransport').mockResolvedValue();
    vi.spyOn(dawEngine, 'updateTrackMixer').mockImplementation(() => { });
    useDawStore.getState().initProject('song', 'Session', 30, 'master.wav');
    const master = useDawStore.getState().tracks[0];
    useDawStore.getState().setTracks([master, { ...master, id: 'vocals', muted: true, mixer: { ...master.mixer!, muted: true } }]);
    const before = structuredClone(useDawStore.getState().tracks);
    dawEngine.auditionTrack('vocals');
    expect(useDawStore.getState().tracks).toEqual(before);
    dawEngine.stopAuditionTake();
    expect(useDawStore.getState().tracks).toEqual(before);
  });
});

describe('candidate placement', () => {
  beforeEach(async () => {
    vi.spyOn(dawEngine, 'loadClip').mockResolvedValue();
    vi.spyOn(dawEngine, 'disposeTrack').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'pauseTransport').mockImplementation(() => { });
    useDawStore.getState().initProject('song', 'Session', 30, 'master.wav');
    useDawStore.getState().setTakes([{
      id: 'part', take_number: 2, url: 'part.wav', task: 'extract', is_active: false,
      provenance: { region: { start: 5, end: 15 }, audioOffset: 0, regions: [{ start: 5, end: 8 }, { start: 12, end: 15 }] }
    } as Take]);
    await useDawStore.getState().toggleTake('part');
  });
  it('moves all remaining regions together without changing source offsets or committed duration', async () => {
    await useDawStore.getState().moveTake('part', 4);
    const state = useDawStore.getState();
    expect(state.tracks.find(track => track.id === 'part')?.clips.map(clip => [clip.startTime, clip.offset, clip.duration])).toEqual([[9, 0, 3], [16, 7, 3]]);
    expect(state.duration).toBe(30);
    expect(state.takes[0].provenance?.region).toEqual({ start: 5, end: 15 });
  });
  it('resets the placement and clamps movement before timeline zero', async () => {
    await useDawStore.getState().moveTake('part', -10);
    expect(useDawStore.getState().tracks.find(track => track.id === 'part')?.clips[0].startTime).toBe(0);
    await useDawStore.getState().moveTake('part', 0);
    expect(useDawStore.getState().tracks.find(track => track.id === 'part')?.clips.map(clip => clip.startTime)).toEqual([5, 12]);
  });
  it('silences ORG when mounting a master rework take with a master stem_id and updates master audio on merge even when stems are empty', async () => {
    const { api: sdk } = await import('../src/lib/api/client');
    vi.spyOn(dawEngine, 'syncOriginals').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'render').mockResolvedValue(new Blob(['wav'], { type: 'audio/wav' }));
    const rework = {
      id: 'rework-1',
      song_id: 'song',
      stem_id: 'stm-master-song',
      take_number: 2,
      task: 'edit',
      url: 'rework.wav',
      is_active: false,
      editing_start: 4,
      editing_end: 8,
      provenance: { target: 'master', region: { start: 4, end: 8 }, audioOffset: 4, outputDuration: 30 },
    } as Take;
    useDawStore.getState().initProject('song', 'Session', 30, 'master.wav');
    useDawStore.getState().setTakes([rework]);
    await useDawStore.getState().toggleTake('rework-1');
    expect(useDawStore.getState().originals).toEqual([{ start: 4, end: 8 }]);
    expect(dawEngine.syncOriginals).toHaveBeenCalled();

    const mergedTake = {
      id: 'take-merge-1',
      song_id: 'song',
      stem_id: 'stm-master-song',
      take_number: 3,
      task: 'merge',
      url: 'merged-master.wav',
      is_active: true,
      provenance: { target: 'master', region: { start: 4, end: 8 }, outputDuration: 30 },
    } as Take;
    vi.spyOn(sdk, 'fetch').mockImplementation((async (url: string) => {
      if (url.startsWith('/api/editing/source')) {
        return { ok: true, json: async () => ({ url: 'uploaded-render.wav' }) } as any;
      }
      if (url === '/api/editing/activate') {
        return { ok: true, json: async () => ({ success: true, activeTakeId: mergedTake.id, take: mergedTake, versionState: 'merged' }) } as any;
      }
      if (url.startsWith('/api/editing/history/')) {
        return { ok: true, json: async () => ({ stems: [], takes: [mergedTake], commits: [{ id: 'commit-merge-1', timeline_snapshot: { action: 'merge', activeTakeId: mergedTake.id, provenance: mergedTake.provenance } }] }) } as any;
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as any);

    await useDawStore.getState().activateTake('rework-1', 'merge');
    expect(dawEngine.render).toHaveBeenCalledWith(['rework-1'], 8, true, 4);
    const after = useDawStore.getState();
    expect(after.tracks.map(t => t.id)).toEqual(['master']);
    expect(after.tracks[0].clips[0].url).toBe('merged-master.wav');
    expect(after.originalMasterUrl).toBe('merged-master.wav');
    expect(after.originals).toEqual([]);
    expect(after.takes).toEqual([mergedTake]);
  });

  it('merges a CODE (strudel) or KEYS/DRUMS lane directly into Master and unmounts the baked lane afterward', async () => {
    const { api: sdk } = await import('../src/lib/api/client');
    vi.spyOn(dawEngine, 'syncOriginals').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'scheduleStrudel').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'updateTrackFx').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'updateTrackMixer').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'render').mockResolvedValue(new Blob(['wav'], { type: 'audio/wav' }));

    useDawStore.getState().initProject('song', 'Session', 20, 'master.wav');
    const master = useDawStore.getState().tracks[0];
    const codeLane: DAWTrack = {
      ...master,
      id: 'synth-strudel',
      name: 'Code',
      type: 'strudel',
      color: '#00ff66',
      muted: true,
      mounted: false,
      clips: [],
      strudelCode: 'note("c3 e3 g3 b3").s("sawtooth")',
    };
    useDawStore.getState().setTracks([master, codeLane]);

    const mergedTake = {
      id: 'take-merge-code',
      song_id: 'song',
      stem_id: 'stm-master-song',
      take_number: 2,
      model: 'base',
      task: 'merge',
      url: 'merged-with-code.wav',
      is_active: true,
      created_at: '2026-10-09T00:00:00Z',
      provenance: { target: 'master', region: { start: 0, end: 20 }, outputDuration: 20, layerNames: ['code'] },
    } as Take;

    let capturedBody: any = null;
    vi.spyOn(sdk, 'fetch').mockImplementation((async (url: string, init?: RequestInit) => {
      if (url.startsWith('/api/editing/source')) {
        return { ok: true, json: async () => ({ url: 'uploaded-code-master.wav' }) } as any;
      }
      if (url === '/api/editing/activate') {
        capturedBody = JSON.parse(String(init?.body ?? '{}'));
        return { ok: true, json: async () => ({ success: true, activeTakeId: mergedTake.id, take: mergedTake, versionState: 'merged' }) } as any;
      }
      if (url.startsWith('/api/editing/history/')) {
        return { ok: true, json: async () => ({ stems: [], takes: [mergedTake], commits: [{ id: 'commit-code-1', timeline_snapshot: { action: 'merge', activeTakeId: mergedTake.id, provenance: mergedTake.provenance } }] }) } as any;
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as any);

    await useDawStore.getState().mergeTakes(['synth-strudel']);
    expect(dawEngine.render).toHaveBeenCalledWith(['master', 'synth-strudel'], 20, true, 0);
    expect(capturedBody?.action).toBe('merge');
    expect(capturedBody?.composition?.layerNames).toEqual(['code']);
    const after = useDawStore.getState();
    expect(after.tracks.find(t => t.id === 'master')?.clips[0].url).toBe('merged-with-code.wav');
    expect(after.tracks.find(t => t.id === 'synth-strudel')).toMatchObject({ mounted: false, muted: true });
  });

  it('merges a soloed CODE/KEYS/DRUMS lane into Master by clearing solo before offline render', async () => {
    const { api: sdk } = await import('../src/lib/api/client');
    vi.spyOn(dawEngine, 'syncOriginals').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'scheduleStrudel').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'updateTrackFx').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'updateTrackMixer').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'render').mockResolvedValue(new Blob(['wav'], { type: 'audio/wav' }));

    useDawStore.getState().initProject('song', 'Session', 20, 'master.wav');
    const master = useDawStore.getState().tracks[0];
    const codeLane: DAWTrack = {
      ...master,
      id: 'synth-strudel',
      name: 'Code',
      type: 'strudel',
      color: '#00ff66',
      muted: false,
      solo: true,
      mounted: true,
      mixer: { ...master.mixer!, muted: false, solo: true },
      clips: [],
      strudelCode: 'note("c3 e3 g3 b3").s("sawtooth")',
    };
    useDawStore.getState().setTracks([master, codeLane]);

    const mergedTake = {
      id: 'take-merge-solo-code',
      song_id: 'song',
      stem_id: 'stm-master-song',
      take_number: 2,
      model: 'base',
      task: 'merge',
      url: 'merged-solo-code.wav',
      is_active: true,
      created_at: '2026-10-09T00:00:00Z',
      provenance: { target: 'master', region: { start: 0, end: 20 }, outputDuration: 20, layerNames: ['code'] },
    } as Take;

    vi.spyOn(sdk, 'fetch').mockImplementation((async (url: string) => {
      if (url.startsWith('/api/editing/source')) {
        return { ok: true, json: async () => ({ url: 'uploaded-solo-code.wav' }) } as any;
      }
      if (url === '/api/editing/activate') {
        return { ok: true, json: async () => ({ success: true, activeTakeId: mergedTake.id, take: mergedTake, versionState: 'merged' }) } as any;
      }
      if (url.startsWith('/api/editing/history/')) {
        return { ok: true, json: async () => ({ stems: [], takes: [mergedTake], commits: [{ id: 'commit-solo-code', timeline_snapshot: { action: 'merge', activeTakeId: mergedTake.id, provenance: mergedTake.provenance } }] }) } as any;
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as any);

    await useDawStore.getState().mergeTakes(['synth-strudel']);
    expect(dawEngine.render).toHaveBeenCalledWith(['master', 'synth-strudel'], 20, true, 0);
    expect(useDawStore.getState().tracks.find(t => t.id === 'synth-strudel')?.solo).toBe(false);
  });

  it('sends explicit audioOffset: 0 when merging a non-zero-start section in mergeTakes and mergeMasterEdits', async () => {
    const { api: sdk } = await import('../src/lib/api/client');
    vi.spyOn(dawEngine, 'syncOriginals').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'syncSectionEdits').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'syncTrackClips').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'applyTrackSculpt').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'updateTrackFx').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'updateTrackMixer').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'render').mockResolvedValue(new Blob(['wav'], { type: 'audio/wav' }));

    useDawStore.getState().initProject('song', 'Session', 30, 'master.wav');
    const take: Take = {
      id: 'edit-mid',
      song_id: 'song',
      stem_id: 'stm-master',
      take_number: 2,
      task: 'edit',
      url: 'edit-mid.wav',
      is_active: false,
      editing_start: 10,
      editing_end: 20,
      provenance: { target: 'master', region: { start: 10, end: 20 }, outputDuration: 30 },
    } as Take;
    useDawStore.getState().setTakes([take]);
    await useDawStore.getState().toggleTake('edit-mid');

    const capturedPayloads: any[] = [];
    const mergedTake = { ...take, id: 'take-merge-mid', task: 'merge', url: 'merged-mid.wav', is_active: true };
    vi.spyOn(sdk, 'fetch').mockImplementation((async (url: string, init?: RequestInit) => {
      if (url.startsWith('/api/editing/source')) {
        return { ok: true, json: async () => ({ url: 'https://r2.test/versions/slice.wav' }) } as any;
      }
      if (url === '/api/editing/activate') {
        capturedPayloads.push(JSON.parse(String(init?.body ?? '{}')));
        return { ok: true, json: async () => ({ success: true, activeTakeId: mergedTake.id, take: mergedTake, versionState: 'merged' }) } as any;
      }
      if (url.startsWith('/api/editing/history/')) {
        return { ok: true, json: async () => ({ stems: [], takes: [mergedTake], commits: [{ id: 'commit-mid', timeline_snapshot: { action: 'merge', activeTakeId: mergedTake.id, provenance: mergedTake.provenance } }] }) } as any;
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as any);

    await useDawStore.getState().mergeTakes(['edit-mid']);
    expect(dawEngine.render).toHaveBeenCalledWith(['edit-mid'], 20, true, 10);
    expect(capturedPayloads[0]?.composition).toMatchObject({
      region: { start: 10, end: 20 },
      audioOffset: 0,
    });

    // Single-section Master edit with non-zero region.start via mergeMasterEdits
    useDawStore.getState().setSelection({ start: 12, end: 18 });
    useDawStore.getState().updateSectionMixer({ volume: 0.7 });
    await useDawStore.getState().mergeMasterEdits();
    expect(dawEngine.render).toHaveBeenLastCalledWith(['master'], 18, true, 12);
    expect(capturedPayloads[1]?.composition).toMatchObject({
      region: { start: 12, end: 18 },
      audioOffset: 0,
    });
  });

  it('updates isolated stem waveforms via stemRefreshTasks after merge and disposes stale muted stem players', async () => {
    const { api: sdk } = await import('../src/lib/api/client');
    vi.spyOn(dawEngine, 'syncOriginals').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'syncSectionEdits').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'syncTrackClips').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'applyTrackSculpt').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'updateTrackFx').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'updateTrackMixer').mockImplementation(() => { });
    const disposeSpy = vi.spyOn(dawEngine, 'disposeTrack').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'render').mockResolvedValue(new Blob(['wav'], { type: 'audio/wav' }));

    useDawStore.getState().initProject('song', 'Session', 30, 'master-v1.wav');
    useDawStore.getState().syncStems([
      { id: 'stem-master-song', name: 'master', url: 'master-v1.wav', is_muted: false, is_solo: false, volume: 1, pan: 0 },
      { id: 'stem-song-vocals', name: 'vocals', url: 'vocals-v1.wav', is_muted: true, is_solo: false, volume: 1, pan: 0 },
      { id: 'stem-song-drums', name: 'drums', url: 'drums-v1.wav', is_muted: true, is_solo: false, volume: 1, pan: 0 },
    ]);
    expect(useDawStore.getState().tracks.find(t => t.id === 'stem-song-vocals')?.clips[0]?.url).toBe('vocals-v1.wav');

    const take: Take = {
      id: 'edit-refresh',
      song_id: 'song',
      stem_id: 'stem-master-song',
      take_number: 2,
      task: 'edit',
      url: 'edit-refresh.wav',
      is_active: false,
      editing_start: 10,
      editing_end: 20,
      provenance: { target: 'master', region: { start: 10, end: 20 }, outputDuration: 30 },
    } as Take;
    useDawStore.getState().setTakes([take]);
    await useDawStore.getState().toggleTake('edit-refresh');

    const mergedTake = { ...take, id: 'take-merge-refresh', task: 'merge', url: 'master-v2.wav', is_active: true };
    const refreshedStems = [
      { id: 'stem-song-vocals', name: 'vocals', url: 'vocals-v2.wav', is_muted: true, is_solo: false, volume: 1, pan: 0 },
      { id: 'stem-song-drums', name: 'drums', url: 'drums-v2.wav', is_muted: true, is_solo: false, volume: 1, pan: 0 },
    ];
    vi.spyOn(sdk, 'fetch').mockImplementation((async (url: string) => {
      if (url.startsWith('/api/editing/source')) {
        return { ok: true, json: async () => ({ url: 'https://r2.test/versions/slice.wav' }) } as any;
      }
      if (url === '/api/editing/activate') {
        return {
          ok: true,
          json: async () => ({
            success: true,
            activeTakeId: mergedTake.id,
            take: mergedTake,
            versionState: 'merged',
            stemRefreshTasks: [
              { taskId: 'sep-live-1', task: 'extract', stemType: 'all', status: 'processing', userAddress: '0x1234567890' },
            ],
          }),
        } as any;
      }
      if (url.startsWith('/api/editing/history/')) {
        return {
          ok: true,
          json: async () => ({
            stems: [
              { id: 'stem-master-song', name: 'master', url: 'master-v2.wav', is_muted: false, is_solo: false, volume: 1, pan: 0 },
              { id: 'stem-song-vocals', name: 'vocals', url: 'vocals-v1.wav', is_muted: true, is_solo: false, volume: 1, pan: 0 },
              { id: 'stem-song-drums', name: 'drums', url: 'drums-v1.wav', is_muted: true, is_solo: false, volume: 1, pan: 0 },
            ],
            takes: [mergedTake],
            commits: [{ id: 'commit-refresh', timeline_snapshot: { action: 'merge', activeTakeId: mergedTake.id, provenance: mergedTake.provenance } }],
          }),
        } as any;
      }
      if (url.startsWith('/api/editing/events/sep-live-1')) {
        const encoder = new TextEncoder();
        const payload = `${JSON.stringify({ status: 'ready', progress: 100, stems: refreshedStems })}\n`;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(payload));
            controller.close();
          },
        });
        return { ok: true, body } as any;
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as any);

    disposeSpy.mockClear();
    await useDawStore.getState().mergeTakes(['edit-refresh']);
    await vi.waitFor(() => {
      expect(useDawStore.getState().tracks.find(t => t.id === 'stem-song-vocals')?.clips[0]?.url).toBe('vocals-v2.wav');
      expect(useDawStore.getState().tracks.find(t => t.id === 'stem-song-drums')?.clips[0]?.url).toBe('drums-v2.wav');
      expect(useDawStore.getState().operations.some(op => op.id === 'sep-live-1')).toBe(false);
    });
    expect(disposeSpy).toHaveBeenCalledWith('stem-song-vocals');
    expect(disposeSpy).toHaveBeenCalledWith('stem-song-drums');
  });

  it('hydrateWipSnapshot keeps freshly refreshed stem and master URLs instead of regressing to stale WIP clips', () => {
    useDawStore.getState().initProject('song-wip', 'Song WIP', 60, 'master-v2.wav');
    useDawStore.setState({
      takes: [
        { id: 'take-m1', song_id: 'song-wip', stem_id: 'stm-master-1', take_number: 1, task: 'text2music', model: 'm', url: 'master-v1.wav', is_active: false } as any,
        { id: 'take-m2', song_id: 'song-wip', stem_id: 'stm-master-1', take_number: 2, task: 'merge', url: 'master-v2.wav', is_active: true } as any,
        { id: 'take-v1', song_id: 'song-wip', stem_id: 'stem-vocals', take_number: 3, task: 'extract', url: 'vocals-v1.wav', is_active: false } as any,
        { id: 'take-v2', song_id: 'song-wip', stem_id: 'stem-vocals', take_number: 4, task: 'extract', url: 'vocals-v2.wav', is_active: true } as any,
      ],
    });
    useDawStore.getState().syncStems([
      { id: 'stm-master-1', name: 'master', url: 'master-v2.wav', volume: 1, pan: 0, is_muted: false, is_solo: false },
      { id: 'stem-vocals', name: 'vocals', url: 'vocals-v2.wav', volume: 1, pan: 0, is_muted: true, is_solo: false },
    ]);

    useDawStore.getState().hydrateWipSnapshot({
      trackEdits: {
        master: {
          volume: 0.9,
          clips: [{ id: 'clip-master', name: 'Master Output', url: 'master-v1.wav', startTime: 0, offset: 0, duration: 55 }],
        },
        vocals: {
          volume: 0.8,
          muted: false,
          clips: [
            { id: 'clip-stem-vocals', name: 'Vocals', url: 'vocals-v1.wav', startTime: 0, offset: 0, duration: 55 },
            { id: 'clip-stem-vocals-split', name: 'Vocals Split', url: 'vocals-v1.wav', startTime: 10, offset: 10, duration: 20 },
          ],
        },
      },
    });

    const master = useDawStore.getState().tracks.find((t) => t.id === 'master');
    const vocals = useDawStore.getState().tracks.find((t) => t.id === 'stem-vocals');
    expect(master?.volume).toBe(0.9);
    expect(master?.clips[0]?.url).toBe('master-v2.wav');
    expect(master?.clips[0]?.duration).toBe(60);
    expect(vocals?.volume).toBe(0.8);
    expect(vocals?.clips[0]?.url).toBe('vocals-v2.wav');
    expect(vocals?.clips[1]?.url).toBe('vocals-v2.wav');
  });

  it('watchStemRefreshTasks deduplicates concurrent watchers for the same taskId', async () => {
    const { api: sdk } = await import('../src/lib/api/client');
    useDawStore.getState().initProject('song-dedupe', 'Song Dedupe', 40, 'master-v2.wav');
    useDawStore.getState().syncStems([
      { id: 'stem-vocals', name: 'vocals', url: 'vocals-v1.wav', volume: 1, pan: 0, is_muted: true, is_solo: false },
    ]);
    let streamCalls = 0;
    let releaseStream!: () => void;
    const gate = new Promise<void>((resolve) => { releaseStream = resolve; });
    vi.spyOn(sdk, 'fetch').mockImplementation((async (url: string) => {
      if (url.startsWith('/api/editing/events/sep-dedupe-1')) {
        streamCalls += 1;
        const encoder = new TextEncoder();
        const body = new ReadableStream({
          async start(controller) {
            await gate;
            controller.enqueue(encoder.encode(`${JSON.stringify({
              status: 'ready',
              stems: [{ id: 'stem-vocals', name: 'vocals', url: 'vocals-v2.wav', volume: 1, pan: 0, is_muted: true, is_solo: false }],
            })}\n`));
            controller.close();
          },
        });
        return { ok: true, body } as any;
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as any);

    const task = [{ taskId: 'sep-dedupe-1', task: 'extract' as const, stemType: 'all', status: 'pending', userAddress: '0xUser' }];
    useDawStore.getState().watchStemRefreshTasks('song-dedupe', task);
    useDawStore.getState().watchStemRefreshTasks('song-dedupe', task);
    releaseStream();

    await vi.waitFor(() => {
      expect(useDawStore.getState().tracks.find((t) => t.id === 'stem-vocals')?.clips[0]?.url).toBe('vocals-v2.wav');
      expect(useDawStore.getState().operations).toHaveLength(0);
    });
    expect(streamCalls).toBe(1);
  });

  it('clears master takeLanes on merge/reset/delete, disposes consumed same-interval siblings, sends latest master commitId, and self-heals polluted WIPs', async () => {
    const { api: sdk } = await import('../src/lib/api/client');
    vi.spyOn(dawEngine, 'render').mockResolvedValue(new Blob(['wav'], { type: 'audio/wav' }));
    vi.spyOn(dawEngine, 'loadClip').mockResolvedValue();
    vi.spyOn(dawEngine, 'syncTrackClips').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncOriginals').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncSectionEdits').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'applyTrackSculpt').mockImplementation(() => {});
    const disposeSpy = vi.spyOn(dawEngine, 'disposeTrack').mockImplementation(() => {});

    const tk1 = {
      id: 'edit-a',
      song_id: 'song-clean',
      stem_id: 'stm-master',
      take_number: 2,
      task: 'edit',
      model: 'acestep-v15-xl-base',
      url: 'edit-a.wav',
      is_active: false,
      editing_start: 10,
      editing_end: 20,
      provenance: { target: 'master', region: { start: 10, end: 20 }, audioOffset: 10, outputDuration: 60 },
    } as any;
    const tk2 = {
      id: 'edit-b',
      song_id: 'song-clean',
      stem_id: 'stm-master',
      take_number: 3,
      task: 'edit',
      model: 'acestep-v15-xl-base',
      url: 'edit-b.wav',
      is_active: false,
      editing_start: 10,
      editing_end: 20,
      provenance: { target: 'master', region: { start: 10, end: 20 }, audioOffset: 10, outputDuration: 60 },
    } as any;
    const mergedMaster = {
      id: 'take-merge-clean',
      song_id: 'song-clean',
      stem_id: 'stm-master',
      take_number: 4,
      task: 'merge',
      url: 'master-merged.wav',
      is_active: true,
      provenance: { target: 'master', region: { start: 10, end: 20 }, outputDuration: 60 },
    } as any;

    useDawStore.getState().initProject('song-clean', 'Clean Song', 60, 'master-v1.wav');
    useDawStore.getState().setTakes([tk1, tk2]);
    useDawStore.getState().setCommits([
      { id: 'commit-sep-99', song_id: 'song-clean', created_at: '2026-12-15T00:02:00Z', message: 'Separated', timeline_snapshot: { stemsCount: 6 } } as any,
      { id: 'commit-master-1', song_id: 'song-clean', created_at: '2026-12-15T00:01:00Z', message: 'Init', timeline_snapshot: { action: 'init', activeTakeId: 'take-1' } } as any,
    ]);

    // Mount both same-interval takes, mute tk2, and simulate legacy polluted master.takeLanes
    await useDawStore.getState().toggleTake('edit-a');
    await useDawStore.getState().toggleTake('edit-b');
    useDawStore.getState().updateTrackMixer('edit-b', { muted: true });
    useDawStore.setState((s) => ({
      tracks: s.tracks.map((t) =>
        t.id === 'master'
          ? {
              ...t,
              takeLanesExpanded: true,
              takeLanes: [{ id: 'take-lane-edit-a', name: 'Take 1', clipIds: ['c1'], compRanges: [{ start: 10, end: 20 }] }],
            }
          : t,
      ),
    }));

    let activateBody: any = null;
    vi.spyOn(sdk, 'fetch').mockImplementation((async (url: string, init?: any) => {
      if (url.startsWith('/api/editing/source')) {
        return { ok: true, json: async () => ({ url: 'uploaded.wav' }) } as any;
      }
      if (url === '/api/editing/activate') {
        activateBody = JSON.parse(init.body);
        return { ok: true, json: async () => ({ success: true, activeTakeId: mergedMaster.id, take: mergedMaster, versionState: 'merged' }) } as any;
      }
      if (url.startsWith('/api/editing/history/')) {
        // Backend consumed BOTH edit-a AND same-interval sibling edit-b
        return {
          ok: true,
          json: async () => ({
            stems: [{ id: 'stm-master', name: 'Master', url: mergedMaster.url }],
            takes: [mergedMaster],
            commits: [{ id: 'commit-merge-clean', timeline_snapshot: { action: 'merge', activeTakeId: mergedMaster.id } }],
          }),
        } as any;
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as any);

    disposeSpy.mockClear();
    await useDawStore.getState().mergeTakes(['edit-a'], { start: 10, end: 20 });

    // 1. Sent latest master-mutating commitId instead of non-master separation commit
    expect(activateBody.composition.commitId).toBe('commit-master-1');
    // 2. Master takeLanes & expanded state completely cleared
    const masterAfter = useDawStore.getState().tracks.find((t) => t.id === 'master')!;
    expect(masterAfter.takeLanes).toEqual([]);
    expect(masterAfter.takeLanesExpanded).toBe(false);
    // 3. Consumed sibling overlay track edit-b was ALSO removed & disposed
    expect(useDawStore.getState().tracks.some((t) => t.id === 'edit-b')).toBe(false);
    expect(disposeSpy).toHaveBeenCalledWith('edit-b');

    // 4. Hydrating a legacy polluted WIP self-heals master.takeLanes & clips immediately
    useDawStore.getState().hydrateWipSnapshot({
      trackEdits: {
        master: {
          takeLanesExpanded: true,
          takeLanes: [
            { id: 'orig-master', name: 'Original', clipIds: ['clip-master'], compRanges: [{ start: 0, end: 10 }], sourceUrl: 'master-merged.wav' },
            { id: 'take-lane-edit-a', name: 'Take 1', clipIds: ['clip-edit-a-0'], compRanges: [{ start: 10, end: 20 }], sourceUrl: 'edit-a.wav' },
          ],
          clips: [
            { id: 'clip-master', name: 'Master', url: 'master-merged.wav', startTime: 0, offset: 0, duration: 10, takeLaneId: 'orig-master' },
            { id: 'clip-edit-a-0', name: 'Take 1', url: 'edit-a.wav', startTime: 10, offset: 10, duration: 10, takeLaneId: 'take-lane-edit-a' },
          ],
        },
      },
    });
    const healedMaster = useDawStore.getState().tracks.find((t) => t.id === 'master')!;
    expect(healedMaster.takeLanes).toEqual([]);
    expect(healedMaster.takeLanesExpanded).toBe(false);
    expect(healedMaster.clips).toHaveLength(1);
    expect(healedMaster.clips[0].url).toBe('master-merged.wav');
  });

  it('routes single stem-targeted section merge cleanly through activateTake instead of master mergeCandidates', async () => {
    const { api: sdk } = await import('../src/lib/api/client');
    vi.spyOn(dawEngine, 'loadClip').mockResolvedValue();
    useDawStore.getState().initProject('song-stem-edit', 'Stem Song', 40, 'master.wav');
    useDawStore.getState().syncStems([
      { id: 'stm-master', name: 'Master', url: 'master.wav' },
      { id: 'stm-voc', name: 'vocals', url: 'vocals.wav' },
    ]);
    const stemEdit = {
      id: 'stem-edit-1',
      song_id: 'song-stem-edit',
      stem_id: 'stm-voc',
      take_number: 2,
      task: 'edit',
      model: 'acestep-v15-xl-base',
      url: 'vocals-edit.wav',
      is_active: false,
      editing_start: 4,
      editing_end: 12,
      provenance: { target: 'stem', targetStemId: 'stm-voc', region: { start: 4, end: 12 } },
    } as any;
    useDawStore.getState().setTakes([stemEdit]);

    let capturedBody: any = null;
    vi.spyOn(sdk, 'fetch').mockImplementation((async (url: string, init?: any) => {
      if (url === '/api/editing/activate') {
        capturedBody = JSON.parse(init.body);
        return { ok: true, json: async () => ({ success: true, activeTakeId: stemEdit.id, take: { ...stemEdit, is_active: true } }) } as any;
      }
      if (url.startsWith('/api/editing/history/')) {
        return {
          ok: true,
          json: async () => ({
            stems: [
              { id: 'stm-master', name: 'Master', url: 'master.wav' },
              { id: 'stm-voc', name: 'vocals', url: 'vocals-edit.wav' },
            ],
            takes: [{ ...stemEdit, is_active: true }],
            commits: [],
          }),
        } as any;
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as any);

    await useDawStore.getState().mergeTakes(['stem-edit-1']);
    expect(capturedBody).toEqual({
      songId: 'song-stem-edit',
      stemId: 'stm-voc',
      takeId: 'stem-edit-1',
      action: 'merge',
    });
  });
});
