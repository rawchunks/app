// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('tone', async () => (await import('./tone')).toneMock);

import { resetToneMock, toneEvents, toneMock } from './tone';
import { dawEngine } from '@/lib/daw/engine';
import { useDawStore } from '@/lib/daw/store';

describe('DAW mixer rampTo-before-mute invariant', () => {
  beforeEach(async () => {
    resetToneMock();
    for (const track of useDawStore.getState().tracks) dawEngine.disposeTrack(track.id);
    dawEngine.resetProject();
    useDawStore.getState().initProject('mixer-test', 'Mixer Test', 30, '');
    await dawEngine.init();
  });

  it('calls volume.rampTo before assigning volume.mute so muted tracks stay muted and retain target gain on unmute', () => {
    const track = useDawStore.getState().addTrack('pianoroll', 'Lead');
    dawEngine.getOrCreateTrackNodes(track.id);
    toneEvents.length = 0;

    useDawStore.getState().updateTrackMixer(track.id, { volume: 0.5, muted: true });
    const nodes = dawEngine.getOrCreateTrackNodes(track.id);

    const lastRamp = toneEvents.lastIndexOf('rampTo');
    const lastMuteTrue = toneEvents.lastIndexOf('mute:true');
    expect(lastRamp).toBeGreaterThanOrEqual(0);
    expect(lastMuteTrue).toBeGreaterThan(lastRamp);
    expect(nodes.volume.mute).toBe(true);

    const expectedDb = toneMock.gainToDb(0.5);
    expect(nodes.volume.volume.value).toBeCloseTo(expectedDb, 5);

    useDawStore.getState().updateTrackMixer(track.id, { muted: false });
    expect(nodes.volume.mute).toBe(false);
    expect(nodes.volume.volume.value).toBeCloseTo(expectedDb, 5);
  });

  it('keeps non-soloed tracks muted after volume ramp and restores explicit mute state when solo clears', () => {
    const t1 = useDawStore.getState().addTrack('pianoroll', 'Keys');
    const t2 = useDawStore.getState().addTrack('sequencer', 'Drums');
    const t3 = useDawStore.getState().addTrack('strudel', 'Code');
    const n1 = dawEngine.getOrCreateTrackNodes(t1.id);
    const n2 = dawEngine.getOrCreateTrackNodes(t2.id);
    const n3 = dawEngine.getOrCreateTrackNodes(t3.id);

    useDawStore.getState().updateTrackMixer(t3.id, { muted: true });
    expect(n3.volume.mute).toBe(true);

    useDawStore.getState().updateTrackMixer(t1.id, { solo: true });
    expect(n1.volume.mute).toBe(false);
    expect(n2.volume.mute).toBe(true);
    expect(n3.volume.mute).toBe(true);

    useDawStore.getState().updateTrackMixer(t1.id, { solo: false });
    expect(n1.volume.mute).toBe(false);
    expect(n2.volume.mute).toBe(false);
    expect(n3.volume.mute).toBe(true);
  });
});
