// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('tone', async () => (await import('./tone')).toneMock);

import { resetToneMock } from './tone';
import { dawEngine } from '../../src/lib/daw/engine';
import { useDawStore } from '../../src/lib/daw/store';
import { createDefaultWaveSculpt } from '../../src/lib/daw/types';
import {
  composeWaveSculpts,
  dirtyRange,
  evaluateSculptField,
  getTrackOwnSculpt,
  sculptBipolarPeaks,
} from '../../src/lib/audio/sculpt';

describe('2D Wave-Sculpting & Two-Way Composition', () => {
  beforeEach(async () => {
    resetToneMock();
    dawEngine.resetProject();
    await dawEngine.init();
    useDawStore.setState({
      tracks: [],
      sequencerSteps: {},
    });
  });

  it('evaluates 2D peak-sculpting (vertical gain/crest/drive) and wave-design (horizontal warp/texture)', () => {
    const state = createDefaultWaveSculpt();
    state.fadeIn = 0.1;
    state.fadeOut = 0.1;
    state.crest = 0.5;
    state.drive = 0.4;
    state.texture = 0.3;
    state.nodes[1].gainDb = 6;
    state.nodes[1].warpOffset = 0.05;

    const fieldStart = evaluateSculptField(state, 0);
    expect(fieldStart.fadeMultiplier).toBeCloseTo(0, 4);

    const fieldMid = evaluateSculptField(state, state.nodes[1].position + state.nodes[1].warpOffset);
    expect(fieldMid.gainLinear).toBeGreaterThan(1.5);
    expect(fieldMid.warpedTime).toBeGreaterThan(0);
    expect(fieldMid.warpedTime).toBeLessThan(1);

    const basePeaks = {
      mins: new Float32Array([-0.5, -0.6, -0.7, -0.5]),
      maxs: new Float32Array([0.5, 0.6, 0.7, 0.5]),
      rms: new Float32Array([0.3, 0.4, 0.45, 0.3]),
      low: new Float32Array([0.4, 0.3, 0.2, 0.4]),
      mid: new Float32Array([0.3, 0.4, 0.4, 0.3]),
      high: new Float32Array([0.3, 0.3, 0.4, 0.3]),
      bins: 4,
      duration: 4,
    };
    const sculpted = sculptBipolarPeaks(basePeaks, state);
    expect(sculpted.maxs.length).toBe(4);
    expect(sculpted.maxs[0]).toBeCloseTo(0, 3);
    expect(sculpted.maxs[1]).toBeGreaterThan(0.5);
  });

  it('composes Master and Stem wave sculpts two-ways without losing stem or master deltas', () => {
    const stemTrack = useDawStore.getState().addTrack('stem', 'Vocals');
    useDawStore.setState((s) => ({
      tracks: [
        ...(s.tracks.some((t) => t.id === 'master')
          ? []
          : [
              {
                ...stemTrack,
                id: 'master',
                name: 'Master',
                clips: [],
              },
            ]),
        ...s.tracks.map((t) =>
          t.id === stemTrack.id
            ? {
                ...t,
                clips: [
                  {
                    id: 'clip-v1',
                    name: 'Vocals',
                    url: '/test-vocals.mp3',
                    startTime: 0,
                    duration: 4,
                    offset: 0,
                  },
                ],
              }
            : t
        ),
      ],
    }));

    // 1. Sculpt Master (add granular anchor at 0.25 with +6dB and node[0] +3dB)
    const masterSculpt = createDefaultWaveSculpt();
    masterSculpt.nodes[0].gainDb = 3;
    masterSculpt.anchors = [
      { id: 'm-a1', position: 0.25, radius: 0.08, gainDb: 6, timeShift: 0.02, bend: 0, smash: 0, smooth: 0, sharpen: 0, polarity: 'both' },
    ];
    masterSculpt.granularAnchors = masterSculpt.anchors;
    masterSculpt.drive = 0.2;
    useDawStore.getState().updateTrackSculpt('master', masterSculpt);

    // 2. Sculpt Stem (add granular anchor at 0.75 with -5dB and node[0] +2dB)
    const stemSculpt = createDefaultWaveSculpt();
    stemSculpt.nodes[0].gainDb = 2;
    stemSculpt.anchors = [
      { id: 's-a1', position: 0.75, radius: 0.08, gainDb: -5, timeShift: -0.01, bend: 0, smash: 0, smooth: 0, sharpen: 0, polarity: 'both' },
    ];
    stemSculpt.granularAnchors = stemSculpt.anchors;
    stemSculpt.drive = 0.3;
    useDawStore.getState().updateClipSculpt(stemTrack.id, 'clip-v1', stemSculpt);

    const updatedMaster = useDawStore.getState().tracks.find((t) => t.id === 'master')!;
    const updatedStem = useDawStore.getState().tracks.find((t) => t.id === stemTrack.id)!;

    const composed = composeWaveSculpts(
      getTrackOwnSculpt(updatedMaster),
      getTrackOwnSculpt(updatedStem),
    );

    // Nodes and global scalars compose additively
    expect(composed.nodes[0].gainDb).toBe(5);
    expect(composed.drive).toBeCloseTo(0.5, 4);
    // Both Master and Stem anchors are preserved in sorted order
    expect(composed.anchors?.length).toBe(2);
    expect(composed.anchors?.[0].id).toBe('m-a1');
    expect(composed.anchors?.[1].id).toBe('s-a1');

    // Engine resolves composed sculpt for stem clip
    const engineSculpt = dawEngine.getEffectiveClipSculpt(stemTrack.id, 'clip-v1');
    expect(engineSculpt).toBeDefined();
    expect(engineSculpt!.nodes[0].gainDb).toBe(5);
    expect(engineSculpt!.anchors?.length).toBe(2);

    // Bipolar peak array transforms cleanly with composed sculpt (5 bins -> t = 0, 0.25, 0.5, 0.75, 1.0)
    const rawPeaks = {
      mins: new Float32Array([-0.4, -0.4, -0.4, -0.4, -0.4]),
      maxs: new Float32Array([0.4, 0.4, 0.4, 0.4, 0.4]),
      rms: new Float32Array([0.25, 0.25, 0.25, 0.25, 0.25]),
      bins: 5,
      duration: 4,
    };
    const reshaped = sculptBipolarPeaks(rawPeaks, composed);
    expect(reshaped.maxs[1]).toBeGreaterThan(reshaped.maxs[2]); // boosted by Master anchor at t=0.25
    expect(reshaped.maxs[3]).toBeLessThan(reshaped.maxs[2]); // attenuated by Stem anchor at t=0.75
  });

  it('computes localized dirtyRange when only a single granular anchor moves', () => {
    const prev = createDefaultWaveSculpt();
    const next = createDefaultWaveSculpt();
    next.anchors = [
      { id: 'a1', position: 0.5, radius: 0.05, gainDb: 4, timeShift: 0, bend: 0, smash: 0, smooth: 0, sharpen: 0, polarity: 'both' },
    ];
    next.granularAnchors = next.anchors;

    const range = dirtyRange(prev, next);
    expect(range).not.toBeUndefined();
    expect(range![0]).toBeGreaterThan(0.2);
    expect(range![1]).toBeLessThan(0.8);

    // Global drive change requires full-buffer resculpt (returns undefined)
    const globalNext = { ...prev, drive: 0.4 };
    expect(dirtyRange(prev, globalNext)).toBeUndefined();
  });
});
