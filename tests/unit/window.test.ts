import { beforeEach, describe, expect, it } from 'vitest';
import {
  evaluateAutomationLaneNorm,
  getActiveSectionSelection,
  readScopedDevice,
  readScopedTrackBus,
  readScopedTrackMixer,
  readScopedTrackSpatial,
  upsertWindowAutomationLane,
} from '../../src/lib/daw/window';
import {
  normalizeDeviceParam,
  scaleDeviceAutomationPoint,
  scaleDeviceAutomationUiValue,
} from '../../src/lib/daw/host';
import { useDawStore } from '../../src/lib/daw/store';
import {
  addScopedDevice,
  applyScopedSculpt,
  applyScopedSpatial,
  applyScopedTrackParam,
  updateScopedDeviceParams,
} from '../../src/lib/daw/store/scope';
import { DEFAULT_DEVICE_PARAMS, isMasterLocallyModified, type Take } from '../../src/lib/daw/types';

function makeTake(overrides: Partial<Take>): Take {
  return {
    id: 'tk-1',
    song_id: 'song-1',
    stem_id: null,
    take_number: 2,
    model: 'acestep-v15-xl-base',
    task: 'edit',
    prompt: 'warm acoustic guitar',
    url: 'https://cdn.example.com/tk-1.wav',
    is_active: false,
    created_at: new Date().toISOString(),
    ...overrides,
  };
}

describe('section-window automation math', () => {
  it('detects sub-song selections and excludes full-song or degenerate spans', () => {
    expect(getActiveSectionSelection(null, 120)).toBeNull();
    expect(getActiveSectionSelection({ start: 10, end: 10.02 }, 120)).toBeNull();
    expect(getActiveSectionSelection({ start: 0, end: 120 }, 120)).toBeNull();
    expect(getActiveSectionSelection({ start: 0.02, end: 119.97 }, 120)).toBeNull();
    expect(getActiveSectionSelection({ start: 15, end: 30 }, 120)).toEqual({ start: 15, end: 30 });
    expect(getActiveSectionSelection({ start: 0, end: 15 }, 120)).toEqual({ start: 0, end: 15 });
  });

  it('writes non-overlapping multi-interval windows and restores base outside each window', () => {
    const lane1 = upsertWindowAutomationLane({
      trackId: 'master',
      param: 'device:dev-rev:wet',
      deviceId: 'dev-rev',
      paramKey: 'wet',
      start: 10,
      end: 20,
      valueNorm: 0.6,
      baseNorm: 0,
    });
    expect(evaluateAutomationLaneNorm(lane1, 0)).toBeCloseTo(0, 4);
    expect(evaluateAutomationLaneNorm(lane1, 5)).toBeCloseTo(0, 4);
    expect(evaluateAutomationLaneNorm(lane1, 15)).toBeCloseTo(0.6, 4);
    expect(evaluateAutomationLaneNorm(lane1, 25)).toBeCloseTo(0, 4);

    // Add second independent window [40, 50] without disturbing [10, 20]
    const lane2 = upsertWindowAutomationLane({
      existingLane: lane1,
      trackId: 'master',
      param: 'device:dev-rev:wet',
      deviceId: 'dev-rev',
      paramKey: 'wet',
      start: 40,
      end: 50,
      valueNorm: 0.85,
      baseNorm: 0,
    });
    expect(evaluateAutomationLaneNorm(lane2, 15)).toBeCloseTo(0.6, 4);
    expect(evaluateAutomationLaneNorm(lane2, 30)).toBeCloseTo(0, 4);
    expect(evaluateAutomationLaneNorm(lane2, 45)).toBeCloseTo(0.85, 4);
    expect(evaluateAutomationLaneNorm(lane2, 60)).toBeCloseTo(0, 4);

    // Re-edit first window [10, 20] -> [40, 50] remains intact
    const lane3 = upsertWindowAutomationLane({
      existingLane: lane2,
      trackId: 'master',
      param: 'device:dev-rev:wet',
      deviceId: 'dev-rev',
      paramKey: 'wet',
      start: 10,
      end: 20,
      valueNorm: 0.25,
      baseNorm: 0,
    });
    expect(evaluateAutomationLaneNorm(lane3, 15)).toBeCloseTo(0.25, 4);
    expect(evaluateAutomationLaneNorm(lane3, 45)).toBeCloseTo(0.85, 4);
    expect(evaluateAutomationLaneNorm(lane3, 30)).toBeCloseTo(0, 4);
  });

  it('handles start === 0 windows cleanly', () => {
    const lane = upsertWindowAutomationLane({
      trackId: 'master',
      param: 'volume',
      start: 0,
      end: 12,
      valueNorm: 0.9,
      baseNorm: 0.5,
    });
    expect(evaluateAutomationLaneNorm(lane, 0)).toBeCloseTo(0.9, 4);
    expect(evaluateAutomationLaneNorm(lane, 6)).toBeCloseTo(0.9, 4);
    expect(evaluateAutomationLaneNorm(lane, 15)).toBeCloseTo(0.5, 4);
  });

  it('converts ms-keyed device params to seconds for WASM while keeping ms for UI', () => {
    const normAttack = normalizeDeviceParam('comp', 'attackMs', 50);
    expect(scaleDeviceAutomationUiValue('comp', 'attackMs', normAttack)).toBeCloseTo(50, 2);
    expect(scaleDeviceAutomationPoint('comp', 'attackMs', normAttack)).toBeCloseTo(0.05, 4);

    const normDelay = normalizeDeviceParam('delay', 'timeMs', 500);
    expect(scaleDeviceAutomationUiValue('delay', 'timeMs', normDelay)).toBeCloseTo(500, 2);
    expect(scaleDeviceAutomationPoint('delay', 'timeMs', normDelay)).toBeCloseTo(0.5, 4);

    const normHpf0 = normalizeDeviceParam('eq', 'hpfHz', 0);
    expect(scaleDeviceAutomationPoint('eq', 'hpfHz', normHpf0)).toBeCloseTo(0, 4);
  });
});

describe('store-integrated section scoping & non-destructive Master takes', () => {
  beforeEach(() => {
    useDawStore.getState().resetDaw();
    useDawStore.getState().initProject(
      'song-1',
      'Test Song',
      120,
      'https://cdn.example.com/master.wav',
    );
  });

  it('scopes added FX, device params, mixer, bus, spatial, and sculpt strictly to selection', () => {
    const st = useDawStore.getState();
    st.setSelection({ start: 20, end: 35 });

    // 1. Add Reverb during selection -> base wet = 0 (dry outside), window wet = default (0.35) inside
    const rev = addScopedDevice('master', 'reverb');
    let state = useDawStore.getState();
    const rawRev = state.tracks.find((t) => t.id === 'master')?.devices?.find((d) => d.id === rev.id);
    expect(rawRev?.params.wet).toBe(0);

    const scopedRev = readScopedDevice('master', rawRev!, state.automationLanes, state.selection, state.duration);
    expect(Number(scopedRev.params.wet)).toBeCloseTo(Number(DEFAULT_DEVICE_PARAMS.reverb.wet), 2);

    // 2. Edit Reverb decay during selection -> base decay untouched, section decay updated
    updateScopedDeviceParams('master', rev.id, { decay: 6.5 });
    state = useDawStore.getState();
    const rawRevAfter = state.tracks.find((t) => t.id === 'master')?.devices?.find((d) => d.id === rev.id);
    const scopedRevInside = readScopedDevice('master', rawRevAfter!, state.automationLanes, { start: 20, end: 35 }, state.duration);
    const scopedRevOutside = readScopedDevice('master', rawRevAfter!, state.automationLanes, { start: 60, end: 75 }, state.duration);
    expect(Number(scopedRevInside.params.decay)).toBeCloseTo(6.5, 1);
    expect(Number(scopedRevOutside.params.decay)).toBeCloseTo(Number(rawRevAfter?.params.decay), 1);

    // 3. Mixer volume/pan & Bus width/hpfHz scoped to [20, 35]
    applyScopedTrackParam('master', 'volume', 0.5);
    applyScopedTrackParam('master', 'pan', -0.6);
    applyScopedTrackParam('master', 'width', 1.6);
    state = useDawStore.getState();
    const master = state.tracks.find((t) => t.id === 'master')!;
    expect(master.volume).toBe(1.0); // whole-track base untouched!
    expect(master.pan).toBe(0);
    expect(readScopedTrackMixer(master, state.automationLanes, { start: 20, end: 35 }, state.duration).volume).toBeCloseTo(0.5, 2);
    expect(readScopedTrackMixer(master, state.automationLanes, { start: 20, end: 35 }, state.duration).pan).toBeCloseTo(-0.6, 2);
    expect(readScopedTrackMixer(master, state.automationLanes, { start: 60, end: 75 }, state.duration).volume).toBeCloseTo(1.0, 2);
    expect(readScopedTrackBus(master, state.automationLanes, { start: 20, end: 35 }, state.duration).width).toBeCloseTo(1.6, 2);
    expect(readScopedTrackBus(master, state.automationLanes, { start: 60, end: 75 }, state.duration).width).toBeCloseTo(1.0, 2);

    // 4. Spatial scoped to [20, 35]
    applyScopedSpatial('master', { enabled: true, azimuth: 75, elevation: 25 });
    state = useDawStore.getState();
    const masterSp = state.tracks.find((t) => t.id === 'master')!;
    expect(masterSp.spatial?.azimuth ?? 0).toBe(0);
    expect(readScopedTrackSpatial(masterSp, state.automationLanes, { start: 20, end: 35 }, state.duration).azimuth).toBeCloseTo(75, 0);
    expect(readScopedTrackSpatial(masterSp, state.automationLanes, { start: 60, end: 75 }, state.duration).azimuth).toBeCloseTo(0, 0);

    // 5. Wave Sculpt scoped to [20, 35] via sectionEdits
    applyScopedSculpt('master', { crest: 0.4, drive: 0.25 });
    state = useDawStore.getState();
    expect(state.sectionEdits).toHaveLength(1);
    expect(state.sectionEdits[0].region).toEqual({ start: 20, end: 35 });
    expect(state.sectionEdits[0].sculpt?.crest).toBe(0.4);

    // 6. Master dirty flag lights up MERGE/Reset, and resetMasterEdits clears Master automation lanes
    expect(isMasterLocallyModified(state)).toBe(true);
    state.resetMasterEdits();
    const afterReset = useDawStore.getState();
    expect(afterReset.automationLanes.filter((l) => l.trackId === 'master')).toHaveLength(0);
    expect(afterReset.sectionEdits).toHaveLength(0);
    expect(isMasterLocallyModified(afterReset)).toBe(false);
  });

  it('never auto-replaces Master audio when a full-song ACCOMPANY or REMIX take arrives', () => {
    const fullSongTake = makeTake({
      id: 'tk-accompany-full',
      task: 'complete',
      url: 'https://cdn.example.com/accompany-full.wav',
      provenance: { target: 'master', region: null },
    });
    useDawStore.getState().upsertTake(fullSongTake);

    const master = useDawStore.getState().tracks.find((t) => t.id === 'master')!;
    expect(master.activeVersionTakeId).toBe('MST');
    expect(master.clips[0]?.url).toBe('https://cdn.example.com/master.wav');
  });

  it('preserves user-enabled ORG when mounting a second sibling take on the same interval (Combo d)', async () => {
    const tk1 = makeTake({
      id: 'tk-sib-1',
      take_number: 2,
      editing_start: 20,
      editing_end: 35,
      provenance: { target: 'master', region: { start: 20, end: 35 } },
    });
    const tk2 = makeTake({
      id: 'tk-sib-2',
      take_number: 3,
      editing_start: 20,
      editing_end: 35,
      provenance: { target: 'master', region: { start: 20, end: 35 } },
    });
    useDawStore.getState().setTakes([tk1, tk2]);

    // Mount TK#1 -> ORG is muted (Combo a default audition)
    await useDawStore.getState().toggleTake(tk1.id);
    expect(useDawStore.getState().originals).toEqual([{ start: 20, end: 35 }]);

    // User explicitly turns ORG back ON
    useDawStore.getState().toggleOriginal({ start: 20, end: 35 });
    expect(useDawStore.getState().originals).toEqual([]);

    // User mounts TK#2 to build TK#1 + TK#2 + ORG -> ORG MUST stay ON!
    await useDawStore.getState().toggleTake(tk2.id);
    expect(useDawStore.getState().originals).toEqual([]);
  });
});
