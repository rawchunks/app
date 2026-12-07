// @vitest-environment node
import { beforeEach, describe, expect, it } from 'vitest';
import { dawEngine } from '@/lib/daw/engine';
import { gainToDb } from '@/lib/daw/engine/graph';
import { useDawStore } from '@/lib/daw/store';

describe('DAW mixer mute/solo and target-gain retention', () => {
  beforeEach(async () => {
    for (const track of useDawStore.getState().tracks) dawEngine.disposeTrack(track.id);
    dawEngine.resetProject();
    useDawStore.getState().initProject('mixer-test', 'Mixer Test', 30, '');
    await dawEngine.init();
  });

  it('retains target gain across mute/unmute transitions', () => {
    const track = useDawStore.getState().addTrack('pianoroll', 'Lead');
    dawEngine.getOrCreateTrackNodes(track.id);

    useDawStore.getState().updateTrackMixer(track.id, { volume: 0.5, muted: true });
    const nodes = dawEngine.getOrCreateTrackNodes(track.id);

    expect(nodes.muted).toBe(true);
    expect(nodes.volumeDb).toBeCloseTo(gainToDb(0.5), 5);

    useDawStore.getState().updateTrackMixer(track.id, { muted: false });
    expect(nodes.muted).toBe(false);
    expect(nodes.volumeDb).toBeCloseTo(gainToDb(0.5), 5);
  });

  it('keeps non-soloed tracks muted and restores explicit mute state when solo clears', () => {
    const t1 = useDawStore.getState().addTrack('pianoroll', 'Keys');
    const t2 = useDawStore.getState().addTrack('sequencer', 'Drums');
    const t3 = useDawStore.getState().addTrack('strudel', 'Code');
    const n1 = dawEngine.getOrCreateTrackNodes(t1.id);
    const n2 = dawEngine.getOrCreateTrackNodes(t2.id);
    const n3 = dawEngine.getOrCreateTrackNodes(t3.id);

    useDawStore.getState().updateTrackMixer(t3.id, { muted: true });
    expect(n3.muted).toBe(true);

    useDawStore.getState().updateTrackMixer(t1.id, { solo: true });
    expect(n1.muted).toBe(false);
    expect(n2.muted).toBe(true);
    expect(n3.muted).toBe(true);

    useDawStore.getState().clearAllSolos();
    expect(n1.muted).toBe(false);
    expect(n2.muted).toBe(false);
    expect(n3.muted).toBe(true);
  });
});
