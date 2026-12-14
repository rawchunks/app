// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dawEngine } from '../../src/lib/daw/engine';
import { dspHost } from '../../src/lib/daw/host';
import { useDawStore } from '../../src/lib/daw/store';
import { setCachedDecodedAudioBuffer } from '../../src/lib/audio/fetch';
import { createStereoAudioBuffer } from '../../src/lib/daw/logger';
import {
  DEFAULT_SYNTH_PLUGIN_PARAMS,
  createDefaultWaveSculpt,
  encodeSynthWave,
  isIdentityWaveSculpt,
} from '../../src/lib/daw/types';
import {
  applyWaveSculptToAudioBuffer,
  canUseNativeWasmSculpt,
  composeWaveSculpts,
  dirtyRange,
  evaluateSculptField,
  getTrackOwnSculpt,
  resolveCurveNodePositions,
  sculptBipolarPeaks,
  sculptWaveLod,
} from '../../src/lib/audio/sculpt';
import { computeClipWindowFracs } from '../../src/components/daw/clip/stage';
import type { WaveLod } from '../../src/lib/daw/render/wave';

function makeSineAudioBuffer(durationSec: number, sampleRate = 8000, freqHz = 220, amp = 0.25): AudioBuffer {
  const frames = Math.round(durationSec * sampleRate);
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    const v = amp * Math.sin((2 * Math.PI * freqHz * i) / sampleRate);
    left[i] = v;
    right[i] = v * 0.8;
  }
  return createStereoAudioBuffer(left, right, sampleRate);
}

function rmsSlice(data: Float32Array, start: number, end: number): number {
  let sum = 0;
  const n = Math.max(1, end - start);
  for (let i = start; i < end; i++) {
    sum += data[i] * data[i];
  }
  return Math.sqrt(sum / n);
}

describe('2D Wave-Sculpting & Two-Way Composition', () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    dawEngine.resetProject();
    await dawEngine.init();
    useDawStore.setState({
      tracks: [],
      sequencerSteps: {},
      sectionEdits: [],
      abCompareOriginal: false,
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

    // Dragged curve node handle sits strictly on evaluated warp inflection
    const resolved = resolveCurveNodePositions(state.nodes);
    const fieldAtNode = evaluateSculptField(state, resolved[1].x);
    expect(fieldAtNode.gainDb).toBeCloseTo(6, 3);
    expect(fieldAtNode.gainLinear).toBeGreaterThan(1.9);
    expect(fieldAtNode.warpedTime).toBeCloseTo(state.nodes[1].position, 4);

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

  it('sculptWaveLod short-circuits by reference on identity and scopes deformation strictly to windowRange', () => {
    const bins = 100;
    const lod: WaveLod = {
      bins,
      minsL: new Float32Array(bins).fill(-0.4),
      maxsL: new Float32Array(bins).fill(0.4),
      rmsL: new Float32Array(bins).fill(0.25),
      minsR: new Float32Array(bins).fill(-0.35),
      maxsR: new Float32Array(bins).fill(0.35),
      rmsR: new Float32Array(bins).fill(0.2),
    };

    // Identity short-circuit returns exact same object reference (zero allocations)
    expect(sculptWaveLod(lod, undefined)).toBe(lod);
    expect(sculptWaveLod(lod, createDefaultWaveSculpt())).toBe(lod);

    // Sculpt with an anchor centered at local t = 0.5 and fadeIn = 0.1 scoped to [0.25, 0.75]
    const sculpt = createDefaultWaveSculpt();
    sculpt.fadeIn = 0.1;
    sculpt.anchors = [
      { id: 'w1', position: 0.5, radius: 0.08, gainDb: 6, timeShift: 0, bend: 0, smash: 0, smooth: 0, sharpen: 0, polarity: 'both' },
    ];
    const deformed = sculptWaveLod(lod, sculpt, [0.25, 0.75]);
    expect(deformed).not.toBe(lod);

    // Out-of-window bins [0..24] and [75..99] remain verbatim untouched
    for (let i = 0; i < 25; i++) {
      expect(deformed.maxsL[i]).toBeCloseTo(0.4, 5);
      expect(deformed.maxsR![i]).toBeCloseTo(0.35, 5);
    }
    for (let i = 75; i < 100; i++) {
      expect(deformed.maxsL[i]).toBeCloseTo(0.4, 5);
      expect(deformed.maxsR![i]).toBeCloseTo(0.35, 5);
    }

    // Window start (bin 25 -> local t = 0) is faded to 0; window center (bin 50 -> local t = 0.5) is boosted on L & R
    expect(deformed.maxsL[25]).toBeCloseTo(0, 4);
    expect(deformed.maxsR![25]).toBeCloseTo(0, 4);
    expect(deformed.maxsL[50]).toBeGreaterThan(0.65);
    expect(deformed.maxsR![50]).toBeGreaterThan(0.55);
  });

  it('computeClipWindowFracs respects full vs pre-sliced pyramids without offset blanking', () => {
    const full = computeClipWindowFracs(
      { id: 'c1', name: 'C1', url: '/a.wav', startTime: 0, offset: 20, duration: 20 },
      60,
    );
    expect(full.effOffset).toBe(20);
    expect(full.startFrac).toBeCloseTo(1 / 3, 5);
    expect(full.endFrac).toBeCloseTo(2 / 3, 5);

    const preSliced = computeClipWindowFracs(
      { id: 'c2', name: 'C2', url: '/a.wav', startTime: 0, offset: 20, duration: 20 },
      20,
    );
    expect(preSliced.effOffset).toBe(0);
    expect(preSliced.startFrac).toBe(0);
    expect(preSliced.endFrac).toBe(1);
  });

  it('canUseNativeWasmSculpt accurately gates native Placement::anchors eligibility', () => {
    expect(canUseNativeWasmSculpt(null)).toBe(false);
    expect(canUseNativeWasmSculpt(createDefaultWaveSculpt())).toBe(false);

    const nativeEligible = createDefaultWaveSculpt();
    nativeEligible.anchors = [
      { id: 'a1', position: 0.4, radius: 0.04, gainDb: 6, timeShift: 0.15, bend: 0.3, smash: 0.2, smooth: 0, sharpen: 0.3, polarity: 'both' },
    ];
    expect(canUseNativeWasmSculpt(nativeEligible)).toBe(true);

    // Omitted polarity defaults to symmetric 'both' -> eligible
    const noPolarity = createDefaultWaveSculpt();
    noPolarity.anchors = [
      { id: 'a2', position: 0.5, radius: 0.04, gainDb: -12, timeShift: -0.25, bend: 0, smash: 0, smooth: 0.4, sharpen: 0 },
    ];
    expect(canUseNativeWasmSculpt(noPolarity)).toBe(true);

    // Asymmetric lobe -> ineligible
    const upperOnly = createDefaultWaveSculpt();
    upperOnly.anchors = [{ ...nativeEligible.anchors[0], polarity: 'upper' }];
    expect(canUseNativeWasmSculpt(upperOnly)).toBe(false);

    // |timeShift| > 0.25 -> ineligible
    const wideShift = createDefaultWaveSculpt();
    wideShift.anchors = [{ ...nativeEligible.anchors[0], timeShift: 0.35 }];
    expect(canUseNativeWasmSculpt(wideShift)).toBe(false);

    // gainDb outside [-24, 24] -> ineligible
    const hugeGain = createDefaultWaveSculpt();
    hugeGain.anchors = [{ ...nativeEligible.anchors[0], gainDb: 26 }];
    expect(canUseNativeWasmSculpt(hugeGain)).toBe(false);

    // Active 4-node curve -> ineligible
    const withCurve = createDefaultWaveSculpt();
    withCurve.anchors = [...nativeEligible.anchors];
    withCurve.nodes[1].gainDb = 3;
    expect(canUseNativeWasmSculpt(withCurve)).toBe(false);

    // Active region mask -> ineligible
    const withRegion = createDefaultWaveSculpt();
    withRegion.anchors = [...nativeEligible.anchors];
    withRegion.region = [0.2, 0.8];
    expect(canUseNativeWasmSculpt(withRegion)).toBe(false);

    // Macro drive/crest/texture/fades -> ineligible
    expect(canUseNativeWasmSculpt({ ...nativeEligible, drive: 0.2 })).toBe(false);
    expect(canUseNativeWasmSculpt({ ...nativeEligible, crest: 0.2 })).toBe(false);
    expect(canUseNativeWasmSculpt({ ...nativeEligible, texture: -0.2 })).toBe(false);
    expect(canUseNativeWasmSculpt({ ...nativeEligible, fadeIn: 0.05 })).toBe(false);
    expect(canUseNativeWasmSculpt({ ...nativeEligible, fadeOut: 0.05 })).toBe(false);
  });

  it('applyWaveSculptToAudioBuffer never silences out-of-range samples when dirtyRange is passed without targetBuffer and aligns clipWindow', () => {
    const sr = 8000;
    const src = makeSineAudioBuffer(3.0, sr, 220, 0.25);
    const srcL = src.getChannelData(0);

    // 1. Zero-silence bug proof: dirtyRange passed while targetBuffer is undefined
    const sculpt = createDefaultWaveSculpt();
    sculpt.anchors = [
      { id: 'a1', position: 0.5, radius: 0.04, gainDb: 6, timeShift: 0, bend: 0, smash: 0, smooth: 0, sharpen: 0, polarity: 'upper' },
    ];
    const outNoTarget = applyWaveSculptToAudioBuffer(src, sculpt, undefined, [0.44, 0.56]);
    const outL = outNoTarget.getChannelData(0);

    // Samples at 0.1 (far before dirtyRange) and 0.9 (far after dirtyRange) must NEVER be 0.0!
    const earlyRms = rmsSlice(outL, Math.round(0.2 * sr), Math.round(0.4 * sr));
    const lateRms = rmsSlice(outL, Math.round(2.5 * sr), Math.round(2.7 * sr));
    const srcEarlyRms = rmsSlice(srcL, Math.round(0.2 * sr), Math.round(0.4 * sr));
    const srcLateRms = rmsSlice(srcL, Math.round(2.5 * sr), Math.round(2.7 * sr));
    expect(earlyRms).toBeGreaterThan(0.1);
    expect(lateRms).toBeGreaterThan(0.1);
    expect(earlyRms).toBeCloseTo(srcEarlyRms, 2);
    expect(lateRms).toBeCloseTo(srcLateRms, 2);

    // Symmetric dirtyRange without targetBuffer preserves exact out-of-range RMS to 5 decimals
    const symSculpt = createDefaultWaveSculpt();
    symSculpt.anchors = [
      { id: 's1', position: 0.5, radius: 0.04, gainDb: 6, timeShift: 0, bend: 0, smash: 0, smooth: 0, sharpen: 0, polarity: 'both' },
    ];
    const symOut = applyWaveSculptToAudioBuffer(src, symSculpt, undefined, [0.44, 0.56]);
    expect(rmsSlice(symOut.getChannelData(0), Math.round(0.2 * sr), Math.round(0.4 * sr))).toBeCloseTo(srcEarlyRms, 5);

    // 2. clipWindow offset alignment proof: clip spans [1.0s..2.0s] of a 3.0s source buffer
    const winSculpt = createDefaultWaveSculpt();
    winSculpt.anchors = [
      { id: 'w1', position: 0.5, radius: 0.08, gainDb: 9, timeShift: 0, bend: 0, smash: 0, smooth: 0, sharpen: 0, polarity: 'both' },
    ];
    const windowed = applyWaveSculptToAudioBuffer(src, winSculpt, undefined, undefined, {
      offsetSec: 1.0,
      durationSec: 1.0,
    });
    const winL = windowed.getChannelData(0);

    // Samples outside [1.0s..2.0s] are copied verbatim from source
    for (let i = 0; i < sr; i += 97) {
      expect(winL[i]).toBe(srcL[i]);
    }
    for (let i = 2 * sr; i < 3 * sr; i += 97) {
      expect(winL[i]).toBe(srcL[i]);
    }
    // Center of clipWindow (1.5s) is strongly boosted relative to source
    const midWindowRms = rmsSlice(winL, Math.round(1.48 * sr), Math.round(1.52 * sr));
    const srcMidRms = rmsSlice(srcL, Math.round(1.48 * sr), Math.round(1.52 * sr));
    expect(midWindowRms).toBeGreaterThan(srcMidRms * 1.8);

    // 3. In-place dirtyRange patch into cached targetBuffer updates modified anchor without zeroing rest
    const updatedSculpt = createDefaultWaveSculpt();
    updatedSculpt.anchors = [
      { id: 'w1', position: 0.5, radius: 0.08, gainDb: -9, timeShift: 0, bend: 0, smash: 0, smooth: 0, sharpen: 0, polarity: 'both' },
    ];
    const patched = applyWaveSculptToAudioBuffer(src, updatedSculpt, windowed, [0.35, 0.65], {
      offsetSec: 1.0,
      durationSec: 1.0,
    });
    expect(patched).toBe(windowed);
    const patchedMidRms = rmsSlice(patched.getChannelData(0), Math.round(1.48 * sr), Math.round(1.52 * sr));
    expect(patchedMidRms).toBeLessThan(srcMidRms * 0.6);
    expect(rmsSlice(patched.getChannelData(0), Math.round(0.2 * sr), Math.round(0.4 * sr))).toBeCloseTo(srcEarlyRms, 4);
  });

  it('routes native-eligible sculpt anchors via <1ms WASM placement.anchors with zero PCM re-upload and restores raw PCM on undo-to-flat', () => {
    vi.useFakeTimers();
    try {
      const stemTrack = useDawStore.getState().addTrack('stem', 'Vocals');
      const url = 'memory://test-vocals-wasm-fast.wav';
      const rawBuf = makeSineAudioBuffer(2.0, 8000, 330, 0.25);
      setCachedDecodedAudioBuffer(url, rawBuf);

      useDawStore.setState((s) => ({
        tracks: s.tracks.map((t) =>
          t.id === stemTrack.id
            ? {
                ...t,
                clips: [
                  {
                    id: 'clip-v1',
                    name: 'Vocals',
                    url,
                    startTime: 0,
                    offset: 0,
                    duration: 2.0,
                    buffer: rawBuf,
                  },
                ],
              }
            : t,
        ),
      }));

      // Initial raw upload via syncTrackClips
      const syncedStem = useDawStore.getState().tracks.find((t) => t.id === stemTrack.id)!;
      dawEngine.syncTrackClips(syncedStem);

      const uploadSpy = vi.spyOn(dspHost, 'uploadClip');
      const placementSpy = vi.spyOn(dspHost, 'setTrackPlacements');

      // Apply native-eligible granular sculpt -> instant synchronous placement.anchors push, ZERO uploadClip calls!
      const nativeAnchor = {
        id: 'na1',
        position: 0.5,
        radius: 0.05,
        gainDb: 6,
        timeShift: 0.05,
        bend: 0.2,
        smash: 0,
        smooth: 0,
        sharpen: 0.1,
        polarity: 'both' as const,
      };
      useDawStore.getState().pushHistory();
      useDawStore.getState().updateTrackSculpt(stemTrack.id, {
        mode: 'granular',
        anchors: [nativeAnchor],
      });

      // Zero timers advanced — native WASM path bypassed 40ms debounce and uploaded 0 PCM!
      expect(uploadSpy).not.toHaveBeenCalled();
      expect(placementSpy).toHaveBeenCalled();
      const lastWasmCall = placementSpy.mock.calls[placementSpy.mock.calls.length - 1];
      expect(lastWasmCall[0]).toBe(stemTrack.id);
      expect(lastWasmCall[1][0]?.anchors?.length).toBe(1);
      expect(lastWasmCall[1][0]?.anchors?.[0]?.gainDb).toBe(6);

      // Undo back to flat -> syncAllTracks triggers applyTrackSculpt and clears native placement.anchors immediately!
      placementSpy.mockClear();
      useDawStore.getState().undo();
      const afterUndoTrack = useDawStore.getState().tracks.find((t) => t.id === stemTrack.id)!;
      expect(isIdentityWaveSculpt(afterUndoTrack.sculpt)).toBe(true);
      expect(placementSpy).toHaveBeenCalled();
      const flatPlacements = placementSpy.mock.calls
        .filter((c) => c[0] === stemTrack.id)
        .pop()?.[1];
      expect(flatPlacements?.[0]?.anchors).toBeUndefined();

      // Extended JS sculpt (4-node curve) -> debounced 40ms, uploads sculpted PCM; Undo-to-flat restores raw PCM cleanly!
      uploadSpy.mockClear();
      useDawStore.getState().pushHistory();
      const jsSculpt = createDefaultWaveSculpt();
      jsSculpt.nodes[1].gainDb = 6;
      useDawStore.getState().updateTrackSculpt(stemTrack.id, jsSculpt);
      vi.advanceTimersByTime(50);
      expect(uploadSpy).toHaveBeenCalledTimes(1);
      expect(uploadSpy.mock.calls[0][3]).not.toContain('|flat|');

      uploadSpy.mockClear();
      useDawStore.getState().undo();
      expect(uploadSpy).toHaveBeenCalledTimes(1);
      expect(uploadSpy.mock.calls[0][3]).toContain('|flat|');
    } finally {
      vi.useRealTimers();
    }
  });

  it('mirrors granularAnchors on anchor deletion, prevents multi-clip contamination, and persists synthTracks sculpt in WIP', () => {
    const track = useDawStore.getState().addTrack('stem', 'Guitar');
    useDawStore.setState((s) => ({
      tracks: s.tracks.map((t) =>
        t.id === track.id
          ? {
              ...t,
              clips: [
                { id: 'c1', name: 'Intro', url: '/g.wav', startTime: 0, offset: 0, duration: 4 },
                { id: 'c2', name: 'Verse', url: '/g.wav', startTime: 4, offset: 4, duration: 4 },
              ],
            }
          : t,
      ),
    }));

    // Multi-clip edit on c1 must NOT contaminate t.sculpt or sibling c2
    const anchor = {
      id: 'g1',
      position: 0.3,
      radius: 0.04,
      gainDb: 5,
      timeShift: 0,
      bend: 0,
      smash: 0,
      smooth: 0,
      sharpen: 0,
      polarity: 'both' as const,
    };
    useDawStore.getState().updateClipSculpt(track.id, 'c1', { mode: 'granular', anchors: [anchor] });

    let tNow = useDawStore.getState().tracks.find((t) => t.id === track.id)!;
    expect(isIdentityWaveSculpt(tNow.sculpt)).toBe(true);
    expect(isIdentityWaveSculpt(tNow.clips.find((c) => c.id === 'c1')!.sculpt)).toBe(false);
    expect(isIdentityWaveSculpt(tNow.clips.find((c) => c.id === 'c2')!.sculpt)).toBe(true);

    // Deleting the final anchor clears BOTH anchors and granularAnchors -> returns identity!
    useDawStore.getState().updateClipSculpt(track.id, 'c1', { mode: 'granular', anchors: [] });
    tNow = useDawStore.getState().tracks.find((t) => t.id === track.id)!;
    const c1AfterDel = tNow.clips.find((c) => c.id === 'c1')!;
    expect(c1AfterDel.sculpt?.anchors).toEqual([]);
    expect(c1AfterDel.sculpt?.granularAnchors).toEqual([]);
    expect(isIdentityWaveSculpt(c1AfterDel.sculpt)).toBe(true);

    // Edit both clips, then reset only c1 -> c2 stays sculpted!
    useDawStore.getState().updateClipSculpt(track.id, 'c1', { mode: 'granular', anchors: [anchor] });
    useDawStore.getState().updateClipSculpt(track.id, 'c2', { mode: 'granular', anchors: [{ ...anchor, id: 'g2', gainDb: -4 }] });
    useDawStore.getState().resetTrackSculpt(track.id, 'c1');
    tNow = useDawStore.getState().tracks.find((t) => t.id === track.id)!;
    expect(isIdentityWaveSculpt(tNow.clips.find((c) => c.id === 'c1')!.sculpt)).toBe(true);
    expect(isIdentityWaveSculpt(tNow.clips.find((c) => c.id === 'c2')!.sculpt)).toBe(false);

    // Reset whole track without clipId resets both track and all clips
    useDawStore.getState().resetTrackSculpt(track.id);
    tNow = useDawStore.getState().tracks.find((t) => t.id === track.id)!;
    expect(isIdentityWaveSculpt(tNow.sculpt)).toBe(true);
    expect(tNow.clips.every((c) => isIdentityWaveSculpt(c.sculpt))).toBe(true);

    // WIP snapshot persists sculpt on synthTracks
    const synth = useDawStore.getState().addTrack('pianoroll', 'Keys');
    useDawStore.setState((s) => ({
      tracks: s.tracks.map((t) =>
        t.id === synth.id
          ? {
              ...t,
              instrumentKind: 'synth',
              pianoRollNotes: [{ id: 'n1', pitch: 60, start: 0, duration: 1, velocity: 100 }],
              sculpt: { ...createDefaultWaveSculpt(), drive: 0.35 },
            }
          : t,
      ),
    }));
    const snap = useDawStore.getState().buildWipSnapshot();
    const savedSynth = (snap.synthTracks as Array<{ id: string; sculpt?: { drive?: number } }>).find(
      (st) => st.id === synth.id,
    );
    expect(savedSynth?.sculpt?.drive).toBeCloseTo(0.35, 4);
  });

  it('exports @rawchunks/dsp@0.4.1 synth wave encodings (0..5) and default note-override params (28/29/30)', () => {
    expect(encodeSynthWave('sine')).toBe(0);
    expect(encodeSynthWave('triangle')).toBe(1);
    expect(encodeSynthWave('saw')).toBe(2);
    expect(encodeSynthWave('square')).toBe(3);
    expect(encodeSynthWave('rhodes')).toBe(4);
    expect(encodeSynthWave('supersaw')).toBe(5);
    expect(encodeSynthWave(4)).toBe(4);
    expect(encodeSynthWave(5)).toBe(5);
    expect(encodeSynthWave(6)).toBe(-1);
    expect(DEFAULT_SYNTH_PLUGIN_PARAMS['28']).toBe(-1);
    expect(DEFAULT_SYNTH_PLUGIN_PARAMS['29']).toBe(20000);
    expect(DEFAULT_SYNTH_PLUGIN_PARAMS['30']).toBe(20);
  });
});
