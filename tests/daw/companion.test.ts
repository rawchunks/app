import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyCompanionActions,
  computeNextStateForOps,
  liveActionsToStagedOps,
  sanitizeOperationForApi,
  type PreparedEdit,
  type StagedOp,
} from '@/components/daw/deck/assistant';
import { dawEngine } from '@/lib/daw/engine';
import { useDawStore } from '@/lib/daw/store';
import { createDefaultAuxReturns, DEFAULT_BUS, DEFAULT_SPATIAL } from '@/lib/daw/types';

function seedTracks() {
  useDawStore.setState({
    songId: 'song-companion-ui',
    bpm: 120,
    duration: 180,
    playhead: 12,
    loop: false,
    selection: null,
    selectedTrackId: 'master',
    dimSolo: false,
    monoMaster: false,
    auxReturns: createDefaultAuxReturns(),
    tracks: [
      {
        id: 'master',
        name: 'Master',
        type: 'master',
        color: '#c8f135',
        volume: 1,
        pan: 0,
        muted: false,
        solo: false,
        clips: [],
        devices: [],
        bus: { ...DEFAULT_BUS },
        spatial: { ...DEFAULT_SPATIAL, orbitKeyframes: [] },
      },
      {
        id: 'vox',
        name: 'Vocals',
        type: 'stem',
        stemType: 'vocals',
        color: '#ff6b9d',
        volume: 1,
        pan: 0,
        muted: false,
        solo: false,
        clips: [],
        devices: [],
        bus: { ...DEFAULT_BUS },
        spatial: { ...DEFAULT_SPATIAL, orbitKeyframes: [] },
      },
      {
        id: 'drums',
        name: 'Drums',
        type: 'stem',
        stemType: 'drums',
        color: '#ffb84d',
        volume: 1,
        pan: 0,
        muted: false,
        solo: false,
        clips: [],
        devices: [],
        bus: { ...DEFAULT_BUS },
        spatial: { ...DEFAULT_SPATIAL, orbitKeyframes: [] },
      },
    ],
  });
}

describe('DAW Companion Client Integration (assistant.tsx)', () => {
  beforeEach(() => {
    seedTracks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('maps stage_graph across all 14 operationSchema ops and computes real DAW state cleanly', () => {
    const allOps: StagedOp[] = [
      { op: 'add_device', trackId: 'vox', device: 'exciter', params: { drive: 0.4, airMix: 0.3 }, label: 'VOX EXCITER', summary: 'Air boost' },
      { op: 'set_device_param', trackId: 'vox', device: 'eq', bands: [{ index: 0, freqHz: 90, gainDb: 0, type: 'hpf' }], label: 'VOX EQ', summary: 'HPF 90 Hz' },
      { op: 'set_mixer', trackId: 'vox', volumeDb: 1.5, pan: -0.1, label: 'VOX MIXER', summary: '+1.5 dB' },
      { op: 'set_bus_routing', trackId: 'drums', groupId: 'group1', sendA: 0.25, label: 'DRUMS BUS', summary: 'Group 1' },
      { op: 'set_wclap_device', trackId: 'vox', pluginId: 'space.rawchunks.mtrans', params: { '0': 220, '2': 0.45 }, label: 'VOX MTRANS', summary: 'Multiband Transient insert' },
      { op: 'set_wclap_param', trackId: 'vox', pluginId: 'space.rawchunks.mtrans', params: { '1': 3600 }, label: 'VOX MTRANS XO', summary: 'High XO 3.6 kHz' },
      { op: 'set_tempo_map', points: [{ timeSec: 0, bpm: 124 }, { timeSec: 32, bpm: 128, curve: 'linear' }], label: 'TEMPO MAP', summary: '124 -> 128 BPM' },
      { op: 'set_vca', vcaId: 'vca-2', name: 'Drums VCA', gainDb: -1.5, mute: false, memberTrackIds: ['drums'], label: 'DRUMS VCA', summary: '-1.5 dB' },
      { op: 'set_aux_bus', trackId: 'vox', auxId: 'aux-1', sendLevel: 0.35, preFader: true, soloSafe: true, returnGainDb: -2, label: 'VOX AUX 1', summary: '35% pre-fader' },
      { op: 'set_control_room', dimEnabled: true, monoCheck: true, monitorLevelDb: -6, refSource: 'refA', label: 'CONTROL ROOM', summary: 'Dim + Mono' },
      { op: 'add_automation', trackId: 'vox', parameter: 'volumeDb', mode: 'trim', points: [{ timeSec: 40, value: 0 }, { timeSec: 42, value: 2 }], label: 'VOX AUTO', summary: '+2 dB swell' },
      { op: 'set_spatial', trackId: 'vox', azimuthDeg: 15, spread: 0.6, roomSize: 0.3, binaural: true, label: 'VOX SPATIAL', summary: '15 deg' },
      { op: 'set_master_eq', linearPhase: true, bands: [{ index: 7, freqHz: 10000, gainDb: 1.0, type: 'highshelf' }], label: 'MASTER EQ', summary: '+1 dB @ 10 kHz' },
      { op: 'match_lufs', targetLufs: -14.0, ceilingDbtp: -1.0, makeupGainDb: 1.5, label: 'LUFS MATCH', summary: '-14 LUFS' },
    ];

    const staged = liveActionsToStagedOps([
      {
        type: 'stage_graph',
        branchId: 'preview/live-test',
        title: 'FULL STUDIO GRAPH',
        operations: allOps,
      },
    ]);
    expect(staged).toHaveLength(14);
    expect(staged.every((op) => op.staged === true)).toBe(true);

    // Every op sanitizes cleanly without UI-only staged flag
    for (const op of staged) {
      const clean = sanitizeOperationForApi(op);
      expect(clean.op).toBe(op.op);
      expect('staged' in clean).toBe(false);
    }

    const computed = computeNextStateForOps(staged, useDawStore.getState());
    expect(computed.hasWclapUpdates).toBe(true);
    const voxDevs = computed.trackDevices.get('vox') ?? [];
    const mtransDev = voxDevs.find((d) => d.kind === 'wclap' && d.pluginId === 'space.rawchunks.mtrans');
    expect(mtransDev).toBeDefined();
    expect(mtransDev?.params['0']).toBe(220);
    expect(mtransDev?.params['1']).toBe(3600);

    expect(computed.tempoNodes).toHaveLength(2);
    expect(computed.primaryBpm).toBe(124);
    expect(computed.vcaUpdates).toHaveLength(1);
    expect(computed.vcaUpdates[0].vcaIdx).toBe(1);
    expect(computed.trackBuses.get('drums')?.vcaIndex).toBe(1);

    expect(computed.auxUpdates).toHaveLength(1);
    expect(computed.auxUpdates[0]).toMatchObject({
      trackId: 'vox',
      auxIdx: 0,
      returnId: 'a',
      sendLevel: 0.35,
      preFader: true,
      soloSafe: true,
      returnGainDb: -2,
    });
    expect(computed.trackBuses.get('vox')?.sendA).toBe(0.35);

    expect(computed.controlRoom).toMatchObject({
      dim: true,
      checkMode: 'mono',
      refActive: true,
      refGainDb: -6,
    });
    expect(computed.dimSolo).toBe(true);
    expect(computed.monoMaster).toBe(true);
  });

  it('executes transport (incl. select_range), stage_graph metadata, and prepare_edit prefill live on DAW', () => {
    const startSpy = vi.spyOn(dawEngine, 'startTransport').mockResolvedValue();
    const seekSpy = vi.spyOn(dawEngine, 'seek').mockImplementation(() => {});
    const preparedDrafts: PreparedEdit[] = [];
    const windowEvents: PreparedEdit[] = [];

    const listener = (ev: Event) => {
      windowEvents.push((ev as CustomEvent<PreparedEdit>).detail);
    };
    window.addEventListener('daw:prepare-edit', listener);

    try {
      const dispatched = applyCompanionActions(
        [
          { type: 'transport', command: 'seek', positionSec: 40 },
          { type: 'transport', command: 'select_range', startSec: 40, endSec: 72, trackId: 'vox' },
          { type: 'transport', command: 'play' },
          {
            type: 'stage_graph',
            title: 'CHORUS VOCAL LIFT',
            rationale: 'Cleared low-mid mud and balanced vocals.',
            compensationDb: -1.2,
            targetLufs: -14.0,
            operations: [{ op: 'set_mixer', trackId: 'vox', hpfHz: 95, label: 'VOX HPF', summary: '95 Hz' }],
          },
          {
            type: 'prepare_edit',
            task: 'layer',
            startSec: 40,
            endSec: 72,
            prompt: 'Add bright brass stabs on Chorus 1',
            trackName: 'Vocals',
            qualityTier: 'balanced',
            estimatedCredits: 3,
            priceUsd: 0.03,
            requiresConfirmation: true,
          },
        ],
        { onPrepareEdit: (draft) => preparedDrafts.push(draft) },
      );

      expect(dispatched.transportExecuted).toBe(3);
      expect(seekSpy).toHaveBeenCalledWith(40);
      expect(startSpy).toHaveBeenCalledTimes(1);
      expect(useDawStore.getState().playhead).toBe(40);
      expect(useDawStore.getState().selection).toEqual({ start: 40, end: 72 });
      expect(useDawStore.getState().selectedTrackId).toBe('vox');

      expect(dispatched.stageTitle).toBe('CHORUS VOCAL LIFT');
      expect(dispatched.compensationDb).toBe(-1.2);
      expect(dispatched.stagedOps).toHaveLength(1);

      expect(dispatched.preparedEdit).toMatchObject({
        task: 'layer',
        startSec: 40,
        endSec: 72,
        trackId: 'vox',
        qualityTier: 'balanced',
        estimatedCredits: 3,
        requiresConfirmation: true,
      });
      expect(preparedDrafts).toHaveLength(1);
      expect(windowEvents).toHaveLength(1);
      expect(windowEvents[0].prompt).toBe('Add bright brass stabs on Chorus 1');
    } finally {
      window.removeEventListener('daw:prepare-edit', listener);
    }
  });
});
