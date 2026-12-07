// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dawEngine } from '../../src/lib/daw/engine';
import { resolveAudibleTracks } from '../../src/lib/daw/engine/graph';
import { getActiveStemWatcherCount, useDawStore } from '../../src/lib/daw/store';
import type { DAWTrack } from '../../src/lib/daw/types';

const BASE_FX = {
  eq: { enabled: true, low: 0, mid: 0, high: 0 },
  compressor: { enabled: false, threshold: -20, ratio: 4, attack: 0.005, release: 0.2 },
  reverb: { enabled: false, decay: 2.5, wet: 0.3 },
  delay: { enabled: false, delayTime: 0.35, feedback: 0.4, wet: 0.25 },
  distortion: { enabled: false, drive: 0.4, wet: 0.3 },
  chorus: { enabled: false, rate: 1.5, depth: 0.7, wet: 0.3 },
  filter: { enabled: false, cutoff: 8000, resonance: 1.0, type: 'lowpass' as const },
  spatial: { enabled: false, azimuth: 0, elevation: 0, distance: 1 },
};

describe('DAW 64-Bit Audio Engine & Store Lifecycle', () => {
  beforeEach(async () => {
    dawEngine.resetProject();
    await dawEngine.init();
    useDawStore.setState({
      tracks: [],
      sequencerSteps: {},
    });
  });

  describe('Track graph, multi-sequencer scheduling, transport race safety, and track disposal', () => {
    it('validates track numeric IDs, multi-sequencer scheduling, transport race safety, and track disposal', async () => {
      // 1. Track Graph Routing (Master = 0, dynamic tracks >= 1)
      const masterNodes = dawEngine.getOrCreateTrackNodes('master');
      expect(masterNodes.numericId).toBe(0);

      const preTrack: DAWTrack = {
        id: 'test-pre-track',
        name: 'Pre-Init Track',
        type: 'stem',
        color: '#ff0000',
        volume: 0.8,
        pan: 0,
        muted: false,
        solo: false,
        fx: BASE_FX,
        clips: [],
      };

      const preNodes = dawEngine.getOrCreateTrackNodes(preTrack);
      expect(preNodes.numericId).toBeGreaterThan(0);

      dawEngine.disposeTrack('test-pre-track');
      expect(preNodes.disposed).toBe(true);
      expect(dawEngine.graph.trackNodes.has('test-pre-track')).toBe(false);

      // 2. Multi-Sequencer Concurrent Scheduling
      const seqTrack1: DAWTrack = {
        id: 'seq-track-1',
        name: 'Sequencer 1',
        type: 'sequencer',
        color: '#0000ff',
        volume: 0.9,
        pan: -0.5,
        muted: false,
        solo: false,
        fx: BASE_FX,
        clips: [],
        sequencerVoices: [
          { name: 'KICK', steps: [true, false, false, false], velocity: [1, 0, 0, 0], muted: false },
          { name: 'SNARE', steps: [false, false, true, false], velocity: [0, 0, 1, 0], muted: false },
        ],
      };

      const seqTrack2: DAWTrack = {
        ...seqTrack1,
        id: 'seq-track-2',
        name: 'Sequencer 2',
        color: '#00ffff',
        pan: 0.5,
      };

      dawEngine.scheduleSequencer(seqTrack1);
      const sched1 = dawEngine.synths.sequencerScheduleIds.get('seq-track-1');
      expect(sched1).toBeDefined();

      dawEngine.scheduleSequencer(seqTrack2);
      const sched2 = dawEngine.synths.sequencerScheduleIds.get('seq-track-2');
      expect(sched2).toBeDefined();
      expect(sched1).not.toBe(sched2);

      dawEngine.synths.onTransportTick(0);
      expect(useDawStore.getState().sequencerSteps['seq-track-1']).toBe(0);
      expect(useDawStore.getState().sequencerSteps['seq-track-2']).toBe(0);

      dawEngine.synths.onTransportTick(0.125);
      expect(useDawStore.getState().sequencerSteps['seq-track-1']).toBe(1);
      expect(useDawStore.getState().sequencerSteps['seq-track-2']).toBe(1);

      dawEngine.disposeTrack('seq-track-1');
      expect(dawEngine.synths.sequencerScheduleIds.has('seq-track-1')).toBe(false);
      expect(dawEngine.synths.sequencerScheduleIds.get('seq-track-2')).toBe(sched2);

      dawEngine.disposeTrack('seq-track-2');
      expect(dawEngine.synths.sequencerScheduleIds.has('seq-track-2')).toBe(false);

      // 3. Transport Start/Stop Race Condition Safety (`transportOpSeq`)
      dawEngine.context.isInitialized = false;
      let resolveInitPromise: () => void = () => {};
      const initSlowPromise = new Promise<void>((resolve) => {
        resolveInitPromise = resolve;
      });

      const originalInit = dawEngine.init.bind(dawEngine);
      dawEngine.init = async () => {
        await initSlowPromise;
        dawEngine.context.isInitialized = true;
      };

      const playSpy = vi.spyOn(dawEngine.host, 'setTransport');
      const startPromise = dawEngine.startTransport();
      expect(dawEngine.context.targetTransportState).toBe('started');

      dawEngine.stopTransport();
      expect(dawEngine.context.targetTransportState).toBe('stopped');

      resolveInitPromise();
      await startPromise;
      expect(playSpy.mock.calls.some(([action]) => action === 'play')).toBe(false);

      playSpy.mockRestore();
      dawEngine.init = originalInit;
      dawEngine.context.isInitialized = true;

      // 4. removeTrack Resource Disposal
      const newSeqTrack = useDawStore.getState().addTrack('sequencer', 'Test Seq Track');
      dawEngine.getOrCreateTrackNodes(newSeqTrack);
      dawEngine.scheduleSequencer(newSeqTrack);

      const trackNodesBefore = dawEngine.graph.trackNodes.get(newSeqTrack.id);
      expect(trackNodesBefore).toBeDefined();
      expect(dawEngine.synths.sequencerScheduleIds.has(newSeqTrack.id)).toBe(true);

      useDawStore.getState().removeTrack(newSeqTrack.id);
      expect(useDawStore.getState().tracks.find((t) => t.id === newSeqTrack.id)).toBeUndefined();
      expect(dawEngine.graph.trackNodes.has(newSeqTrack.id)).toBe(false);
      expect(dawEngine.synths.sequencerScheduleIds.has(newSeqTrack.id)).toBe(false);
      expect(trackNodesBefore?.disposed).toBe(true);
    });
  });

  describe('Lazy Audio Node Instantiation & Per-Voice Synth/FX Routing', () => {
    it('lazily creates audio nodes on loadClip for uninitialized stem track', async () => {
      const stemTrack = useDawStore.getState().addTrack('stem', 'Stem Track');
      expect(dawEngine.graph.trackNodes.has(stemTrack.id)).toBe(false);

      await dawEngine.loadClip(stemTrack.id, 'clip-1', 'http://example.com/audio.mp3', 0, 0, 10);

      expect(dawEngine.graph.trackNodes.has(stemTrack.id)).toBe(true);
      const nodes = dawEngine.getOrCreateTrackNodes(stemTrack.id);
      expect(nodes.players.has('clip-1')).toBe(true);
    });

    it('lazily creates audio nodes and forwards MIDI noteOn on triggerNote', async () => {
      const prTrack = useDawStore.getState().addTrack('pianoroll', 'Piano Roll Track');
      const spy = vi.spyOn(dawEngine.host, 'triggerSynthNote');

      await dawEngine.triggerNote(prTrack.id, 'C4', '8n', 0.8);

      expect(dawEngine.graph.trackNodes.has(prTrack.id)).toBe(true);
      expect(spy).toHaveBeenCalledWith(
        prTrack.id,
        expect.objectContaining({ midi: 60, velocity: 0.8 }),
      );
      spy.mockRestore();
    });

    it('lazily creates audio nodes on updateTrackMixer and forwards to host', () => {
      const sampleTrack = useDawStore.getState().addTrack('sample', 'Sample Track');
      const spy = vi.spyOn(dawEngine.host, 'setTrackMixer');

      dawEngine.updateTrackMixer(sampleTrack.id, 0.75, 0.25, false);

      expect(dawEngine.graph.trackNodes.has(sampleTrack.id)).toBe(true);
      const nodes = dawEngine.getOrCreateTrackNodes(sampleTrack.id);
      expect(nodes.volumeLinear).toBeCloseTo(0.75, 4);
      expect(nodes.pan).toBeCloseTo(0.25, 4);
      expect(spy).toHaveBeenCalledWith(
        sampleTrack.id,
        expect.objectContaining({ pan: 0.25, mute: false }),
      );
      spy.mockRestore();
    });

    it('lazily creates audio nodes on updateTrackFx and syncs devices to host', () => {
      const strudelTrack = useDawStore.getState().addTrack('strudel', 'Strudel Track');
      const spy = vi.spyOn(dawEngine.host, 'syncTrackDevices');

      dawEngine.updateTrackFx(strudelTrack.id, 'filter', { enabled: true, cutoff: 3500, resonance: 2.5 });

      expect(dawEngine.graph.trackNodes.has(strudelTrack.id)).toBe(true);
      const nodes = dawEngine.getOrCreateTrackNodes(strudelTrack.id);
      expect(nodes.fx.filter.cutoff).toBe(3500);
      expect(nodes.fx.filter.resonance).toBe(2.5);
      expect(spy).toHaveBeenCalled();
      spy.mockRestore();
    });

    it('updates 3D binaural spatial panner state on track FX & track spatial', () => {
      const track = useDawStore.getState().addTrack('stem', 'Spatial Stem');
      useDawStore.getState().updateTrackFx(track.id, 'spatial', {
        enabled: true,
        azimuth: 60,
        elevation: 20,
        distance: 1.8,
      });
      useDawStore.getState().updateTrackSpatial(track.id, {
        enabled: true,
        azimuth: -45,
        elevation: 15,
        distance: 2.0,
        roomSize: 0.6,
        roomPreset: 'hall',
        binaural: true,
      });
      const updated = useDawStore.getState().tracks.find((t) => t.id === track.id)!;
      expect(updated.fx.spatial).toEqual({
        enabled: true,
        azimuth: 60,
        elevation: 20,
        distance: 1.8,
      });
      expect(updated.spatial?.azimuth).toBe(-45);
      expect(updated.spatial?.roomPreset).toBe('hall');
    });
  });

  describe('Edge Cases, Reset & Leak Prevention', () => {
    it('resetProject cleanly disposes all track nodes, resets host, and suspends audio', () => {
      const t1 = useDawStore.getState().addTrack('pianoroll', 'Synth');
      const nodes = dawEngine.getOrCreateTrackNodes(t1.id);
      const resetSpy = vi.spyOn(dawEngine.host, 'reset');
      const suspendSpy = vi.spyOn(dawEngine.host, 'suspendAudio');

      dawEngine.audition.auditionLayerIds = [t1.id];
      dawEngine.resetProject();

      expect(nodes.disposed).toBe(true);
      expect(dawEngine.graph.trackNodes.size).toBe(0);
      expect(dawEngine.clips.clipLoads.size).toBe(0);
      expect(dawEngine.audition.auditionLayerIds).toBeNull();
      expect(resetSpy).toHaveBeenCalled();
      expect(suspendSpy).toHaveBeenCalled();
      resetSpy.mockRestore();
      suspendSpy.mockRestore();
    });

    it('resetDaw resets provenance, Concept 1 state, and leaves zero active stem watchers', () => {
      useDawStore.getState().initProject('song-reset', 'Reset Song', 45, 'master.wav');
      useDawStore.setState({
        keyScale: 'C minor',
        stylePrompt: 'dark synthwave',
        timeSignature: [3, 4],
      });
      useDawStore.getState().setActiveWorkbenchTab('fx');
      useDawStore.getState().setActiveRightTab('assistant');
      useDawStore.getState().setMatchTargetLufs(-9);
      useDawStore.getState().setAbCompareOriginal(true);

      useDawStore.getState().resetDaw();

      const after = useDawStore.getState();
      expect(after.songId).toBe('');
      expect(after.activeWorkbenchTab).toBe('master');
      expect(after.activeRightTab).toBe('create');
      expect(after.matchTargetLufs).toBe(-14);
      expect(after.abCompareOriginal).toBe(false);
      expect(after.songScore).toBeNull();
      expect(getActiveStemWatcherCount()).toBe(0);
    });

    it('keeps master audible in resolveAudibleTracks and preserves Master -> Extract -> Layer -> Master transitions', async () => {
      const masterTrack: DAWTrack = {
        id: 'master',
        name: 'Master',
        type: 'stem',
        color: '#00ff41',
        volume: 1,
        pan: 0,
        muted: false,
        solo: false,
        mixer: { volume: 1, pan: 0, muted: false, solo: false },
        fx: BASE_FX,
        clips: [{ id: 'clip-master', name: 'Master', url: 'https://example.test/m.wav', startTime: 0, duration: 60, offset: 0 }],
      };
      const orgVocals: DAWTrack = {
        id: 'stem-vocals',
        name: 'Vocals',
        type: 'stem',
        color: '#00f0ff',
        volume: 1,
        pan: 0,
        muted: false,
        solo: false,
        mixer: { volume: 1, pan: 0, muted: false, solo: false },
        fx: BASE_FX,
        clips: [{ id: 'clip-vocals', name: 'Vocals', url: 'https://example.test/v.wav', startTime: 0, duration: 60, offset: 0 }],
      };
      const layerTrack: DAWTrack = {
        id: 'layer-guitar',
        name: 'Guitar',
        layerName: 'guitar',
        type: 'stem',
        color: '#ff9500',
        volume: 1,
        pan: 0,
        muted: false,
        solo: false,
        activeVersionTakeId: 'take-layer-1',
        mixer: { volume: 1, pan: 0, muted: false, solo: false },
        fx: BASE_FX,
        clips: [{ id: 'clip-layer-1', name: 'Guitar', url: 'https://example.test/g.wav', startTime: 0, duration: 60, offset: 0 }],
      };
      const extractTrack: DAWTrack = {
        id: 'take-extract-1',
        activeTakeId: 'take-extract-1',
        name: 'Take #1',
        type: 'sample',
        color: '#00ff41',
        volume: 1,
        pan: 0,
        muted: false,
        solo: false,
        mixer: { volume: 1, pan: 0, muted: false, solo: false },
        fx: BASE_FX,
        clips: [{ id: 'clip-ext-1', name: 'Take #1', url: 'https://example.test/e.wav', startTime: 10, duration: 10, offset: 0 }],
      };

      useDawStore.setState({
        duration: 60,
        tracks: [masterTrack, orgVocals, layerTrack, extractTrack],
        selectedTrackId: 'master',
      });

      const normal = resolveAudibleTracks(
        { tracks: [masterTrack, orgVocals, layerTrack, extractTrack], duration: 60 },
        { auditionTrackId: null, auditionLayerIds: null },
      );
      expect(normal.audibleIds.has('master')).toBe(true);
      expect(normal.mutedByTrack.get('master')).toBe(false);
      expect(normal.audibleIds.has('layer-guitar')).toBe(true);
      expect(normal.audibleIds.has('take-extract-1')).toBe(true);
      expect(normal.mutedByTrack.get('stem-vocals')).toBe(true);

      dawEngine.getOrCreateTrackNodes('master');
      dawEngine.getOrCreateTrackNodes('layer-guitar');
      dawEngine.getOrCreateTrackNodes('take-extract-1');
      await dawEngine.auditionLayer(['master', 'take-extract-1'], 10, 20);
      expect(dawEngine.audition.auditionLayerIds).toEqual(['master', 'take-extract-1']);
      expect(dawEngine.audition.auditionStart).toBe(10);
      expect(dawEngine.audition.auditionEnd).toBe(20);

      dawEngine.auditionTrack('layer-guitar', 2);
      expect(dawEngine.audition.auditionTrackId).toBe('layer-guitar');
      expect(dawEngine.audition.auditionLayerIds).toBeNull();
      expect(dawEngine.audition.auditionStart).toBeNull();
      expect(dawEngine.audition.auditionEnd).toBeNull();

      dawEngine.pauseTransport();
      await dawEngine.startTransport(false);
      expect(dawEngine.audition.auditionTrackId).toBeNull();
      expect(dawEngine.audition.auditionLayerIds).toBeNull();
      const masterNodes = dawEngine.graph.getTrackNodes('master');
      expect(masterNodes?.sourceGain).toBe(1);
    });

    it('syncAllTracks unconditionally pushes mixer, FX, and devices (even when devices === [])', () => {
      const masterTrack: DAWTrack = {
        id: 'master',
        name: 'Master',
        type: 'stem',
        color: '#00ff41',
        volume: 1,
        pan: 0,
        muted: false,
        solo: false,
        mixer: { volume: 1, pan: 0, muted: false, solo: false },
        fx: BASE_FX,
        devices: [],
        clips: [],
      };
      useDawStore.setState({ tracks: [masterTrack], duration: 60 });
      dawEngine.getOrCreateTrackNodes('master');

      const syncDevSpy = vi.spyOn(dawEngine.host, 'syncTrackDevices');
      const mixerSpy = vi.spyOn(dawEngine.host, 'setTrackMixer');

      dawEngine.syncAllTracks([masterTrack], 120);
      expect(syncDevSpy).toHaveBeenCalledWith('master', []);
      expect(mixerSpy).toHaveBeenCalled();

      syncDevSpy.mockRestore();
      mixerSpy.mockRestore();
    });
  });
});
