// @vitest-environment jsdom
import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyCompanionActions,
  applyStagedOpsToStore,
  buildAssistantPayload,
  computeNextStateForOps,
  liveActionsToStagedOps,
  sanitizeOperationForApi,
  type PreparedEdit,
  type StagedOp,
} from '@/components/daw/deck/assistant';
import { Deck } from '@/components/daw/deck/deck';
import { SessionContext, type SessionContextValue } from '@/contexts/session';
import { dawEngine } from '@/lib/daw/engine';
import { dspHost, scaleAutomationPoint } from '@/lib/daw/host';
import { useDawStore } from '@/lib/daw/store';
import {
  createDefaultAuxReturns,
  createDefaultControlRoomState,
  createDefaultMeterMap,
  createDefaultTempoMap,
  createDefaultVcaGroups,
  DEFAULT_BUS,
  DEFAULT_SPATIAL,
} from '@/lib/daw/types';

function seedTracks() {
  useDawStore.setState({
    songId: 'song-companion-ui',
    bpm: 120,
    timeSignature: [4, 4],
    tempoMap: createDefaultTempoMap(120),
    meterMap: createDefaultMeterMap([4, 4]),
    vcaGroups: createDefaultVcaGroups(),
    controlRoom: createDefaultControlRoomState(),
    duration: 180,
    playhead: 12,
    loop: false,
    selection: null,
    selectedTrackId: 'master',
    dimSolo: false,
    monoMaster: false,
    automationLanes: [],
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
        devices: [
          {
            id: 'mst-lim',
            kind: 'limiter',
            name: 'Punch+Clip',
            enabled: true,
            bypassed: false,
            params: { ceilingDb: -1, driveDb: 1, clipKnee: 0.4, liftDb: 1.5 },
          },
        ],
        bus: { ...DEFAULT_BUS },
        spatial: { ...DEFAULT_SPATIAL, orbitKeyframes: [] },
      },
      {
        id: 'vox',
        name: 'Vocals',
        type: 'stem',
        stemType: 'vocals',
        color: '#ff6b9d',
        volume: Math.pow(10, -9 / 20), // -9 dB baseline for trim automation verification
        pan: 0,
        muted: false,
        solo: false,
        mixer: { volume: Math.pow(10, -9 / 20), pan: 0, muted: false, solo: false },
        clips: [],
        devices: [
          {
            id: 'vox-rev',
            kind: 'reverb',
            name: 'Reverb',
            enabled: true,
            bypassed: false,
            params: { mix: 0.2, decay: 1.8 },
          },
        ],
        bus: { ...DEFAULT_BUS, vcaIndex: 1 },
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

  it('maps stage_graph across all 14 operationSchema ops with full VCA solo/name, Control Room dimDb/monitorLevelDb/refDelta/calBands, automation curve/rampSec/trim/device, meterMap, and match_lufs parity', async () => {
    const allOps: StagedOp[] = [
      { op: 'add_device', trackId: 'vox', device: 'exciter', params: { drive: 0.4, airMix: 0.3 }, label: 'VOX EXCITER', summary: 'Air boost' },
      { op: 'set_device_param', trackId: 'vox', device: 'eq', bands: [{ index: 0, freqHz: 90, gainDb: 0, type: 'hpf' }], label: 'VOX EQ', summary: 'HPF 90 Hz' },
      { op: 'set_mixer', trackId: 'drums', volumeDb: 4.5, pan: -0.1, label: 'DRUMS MIXER', summary: '+4.5 dB' },
      { op: 'set_bus_routing', trackId: 'drums', groupId: 'group1', sendA: 0.25, label: 'DRUMS BUS', summary: 'Group 1' },
      { op: 'set_wclap_device', trackId: 'vox', pluginId: 'space.rawchunks.mtrans', params: { '0': 220, '2': 0.45 }, label: 'VOX MTRANS', summary: 'Multiband Transient insert' },
      { op: 'set_wclap_param', trackId: 'vox', pluginId: 'space.rawchunks.mtrans', params: { '1': 3600 }, label: 'VOX MTRANS XO', summary: 'High XO 3.6 kHz' },
      {
        op: 'set_tempo_map',
        points: [
          { timeSec: 0, bpm: 120, meterNumerator: 3, meterDenominator: 4 },
          { timeSec: 3, bpm: 150, curve: 'step', meterNumerator: 4, meterDenominator: 4 },
          { timeSec: 5, bpm: 150, curve: 'step' },
        ],
        label: 'TEMPO MAP',
        summary: '120 -> 150 BPM + 3/4 -> 4/4',
      },
      {
        op: 'set_vca',
        vcaId: 'vca-2',
        name: 'Drums VCA',
        gainDb: 4.0,
        mute: false,
        solo: true,
        memberTrackIds: ['drums'],
        label: 'DRUMS VCA',
        summary: '+4 dB Solo',
      },
      { op: 'set_aux_bus', trackId: 'vox', auxId: 'aux-1', sendLevel: 0.35, preFader: true, soloSafe: true, returnGainDb: -2, label: 'VOX AUX 1', summary: '35% pre-fader' },
      {
        op: 'set_control_room',
        dimEnabled: true,
        dimDb: -18,
        monoCheck: true,
        monitorLevelDb: -6,
        refSource: 'delta',
        calibrationProfile: 'car',
        label: 'CONTROL ROOM',
        summary: 'Dim -18 + Mono + Delta + Car',
      },
      {
        op: 'add_automation',
        trackId: 'vox',
        parameter: 'volumeDb',
        mode: 'trim',
        points: [
          { timeSec: 40, value: 0, curve: 'smooth' },
          { timeSec: 44, value: 2, curve: 'exp', rampSec: 1.5 },
          { timeSec: 48, value: 0, curve: 'step' },
        ],
        label: 'VOX AUTO',
        summary: '+2 dB trim swell',
      },
      {
        op: 'add_automation',
        trackId: 'vox',
        parameter: 'reverb:mix',
        mode: 'absolute',
        points: [
          { timeSec: 0, value: 0.2, curve: 'linear' },
          { timeSec: 16, value: 0.6, curve: 'smooth' },
        ],
        label: 'VOX REV MIX',
        summary: 'Reverb mix automation',
      },
      { op: 'set_spatial', trackId: 'vox', azimuthDeg: 15, spread: 0.6, roomSize: 0.3, binaural: true, label: 'VOX SPATIAL', summary: '15 deg' },
      { op: 'set_master_eq', linearPhase: true, bands: [{ index: 7, freqHz: 10000, gainDb: 1.0, type: 'highshelf' }], label: 'MASTER EQ', summary: '+1 dB @ 10 kHz' },
      { op: 'match_lufs', preset: 'STR', targetLufs: -14.0, ceilingDbtp: -1.0, makeupGainDb: 1.5, autoLevelPreview: false, label: 'LUFS MATCH', summary: '-14 LUFS' },
    ];

    const staged = liveActionsToStagedOps([
      {
        type: 'stage_graph',
        branchId: 'preview/live-test',
        title: 'FULL STUDIO GRAPH',
        operations: allOps,
      },
    ]);
    expect(staged).toHaveLength(15);
    expect(staged.every((op) => op.staged === true)).toBe(true);

    // Every op sanitizes cleanly without UI-only staged flag; match_lufs preserves `preset`, VCA caps gainDb <= 6
    for (const op of staged) {
      const clean = sanitizeOperationForApi(op);
      expect(clean.op).toBe(op.op);
      expect('staged' in clean).toBe(false);
      if (op.op === 'match_lufs') {
        expect(clean.preset).toBe('STR');
        expect('presetTarget' in clean).toBe(false);
      }
    }

    const computed = computeNextStateForOps(staged, useDawStore.getState());
    expect(computed.hasWclapUpdates).toBe(true);
    const voxDevs = computed.trackDevices.get('vox') ?? [];
    const mtransDev = voxDevs.find((d) => d.kind === 'wclap' && d.pluginId === 'space.rawchunks.mtrans');
    expect(mtransDev).toBeDefined();
    expect(mtransDev?.params['0']).toBe(220);
    expect(mtransDev?.params['1']).toBe(3600);

    // Mixer +4.5 dB is NOT clipped at 1.5 (+3.52 dB) — unified cap is 2.0 (+6 dB)
    expect(computed.trackMixers.get('drums')?.volume).toBeCloseTo(Math.pow(10, 4.5 / 20), 4);

    // Piecewise tempo integration: 0..3s @ 120 BPM = 6 beats; 3..5s @ 150 BPM = +5 beats = 11 beats
    expect(computed.tempoNodes).toHaveLength(3);
    expect(computed.tempoNodes[1].beat).toBeCloseTo(6, 6);
    expect(computed.tempoNodes[2].beat).toBeCloseTo(11, 6);
    expect(computed.primaryBpm).toBe(120);
    expect(computed.meterNodes).toEqual([
      { bar: 0, num: 3, den: 4 },
      { bar: 2, num: 4, den: 4 },
    ]);

    // VCA preserves name, solo, +4 dB gain (> 1.5), assigns drums, and unassigns removed vox
    expect(computed.vcaUpdates).toHaveLength(1);
    expect(computed.vcaUpdates[0]).toMatchObject({
      vcaIdx: 1,
      name: 'Drums VCA',
      muted: false,
      solo: true,
      removedTrackIds: ['vox'],
    });
    expect(computed.vcaUpdates[0].gain).toBeCloseTo(Math.pow(10, 4 / 20), 4);
    expect(computed.trackBuses.get('drums')?.vcaIndex).toBe(1);
    expect(computed.trackBuses.get('vox')?.vcaIndex).toBeNull();

    // Control Room preserves dimDb, monitorLevelDb, refDelta, 6-band Car cal without polluting refGainDb/dimSolo/monoMaster
    expect(computed.controlRoom).toMatchObject({
      dim: true,
      dimDb: -18,
      monitorLevelDb: -6,
      checkMode: 'mono',
      refDelta: true,
      refActive: false,
      calId: 'car',
    });
    expect(computed.controlRoom?.refGainDb).toBeUndefined();
    expect(computed.controlRoom?.calBands).toHaveLength(6);
    expect(computed.dimSolo).toBe(false);
    expect(computed.monoMaster).toBe(false);

    // Automation trim preserves -9 dB baseline (-9 dB -> -7 dB -> -9 dB), expands rampSec=1.5 into hold anchor at 42.5s, and maps curve modes
    const voxVolLane = computed.automationLanes.find((l) => l.trackId === 'vox' && l.param === 'volumeDb');
    expect(voxVolLane).toBeDefined();
    expect(voxVolLane!.points).toHaveLength(4);
    expect(voxVolLane!.points[0]).toMatchObject({ time: 40, curve: 0, curveMode: 'smoothstep' });
    expect(voxVolLane!.points[1]).toMatchObject({ time: 42.5, curve: -0.65, curveMode: 'quad' });
    expect(voxVolLane!.points[2]).toMatchObject({ time: 44, curve: -0.65, curveMode: 'quad' });
    expect(voxVolLane!.points[3]).toMatchObject({ time: 48, curve: 0, curveMode: 'step' });
    const volAt40 = scaleAutomationPoint('volume', voxVolLane!.points[0].value);
    const volAt44 = scaleAutomationPoint('volume', voxVolLane!.points[2].value);
    expect(20 * Math.log10(volAt40)).toBeCloseTo(-9, 1);
    expect(20 * Math.log10(volAt44)).toBeCloseTo(-7, 1);

    // Device automation resolves deviceId & paramKey cleanly
    const voxRevLane = computed.automationLanes.find((l) => l.trackId === 'vox' && l.deviceId === 'vox-rev');
    expect(voxRevLane).toMatchObject({
      param: 'device:vox-rev:mix',
      deviceId: 'vox-rev',
      paramKey: 'mix',
    });

    // match_lufs honors autoLevelPreview=false & skips redundant dawEngine.matchLufs when makeupGainDb is explicit
    expect(computed.matchAutoLevelPreview).toBe(false);
    expect(computed.matchHasExplicitMakeup).toBe(true);
    const matchLufsSpy = vi.spyOn(dawEngine, 'matchLufs').mockResolvedValue({ targetLufs: -14, gainDb: 0 });
    vi.spyOn(dawEngine, 'setVcaSolo').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'setTrackVca').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'setMonitorState').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'setMonitorCalBand').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'setMeterMap').mockImplementation(() => {});

    applyStagedOpsToStore(staged, useDawStore.getState());
    expect(matchLufsSpy).not.toHaveBeenCalled();
    const after = useDawStore.getState();
    expect(after.dimSolo).toBe(false);
    expect(after.monoMaster).toBe(false);
    expect(after.controlRoom.dimDb).toBe(-18);
    expect(after.controlRoom.monitorLevelDb).toBe(-6);
    expect(after.controlRoom.refDelta).toBe(true);
    expect(after.controlRoom.calId).toBe('car');
    expect(after.vcaGroups.find((g) => g.index === 1)).toMatchObject({ name: 'Drums VCA', solo: true });
    expect(after.meterMap[0]).toEqual({ bar: 0, num: 3, den: 4 });
    // Explicit makeupGainDb clears live LUFS servo (targetLufs: 0) and mirrors Rust driveDb [0..18] (seeded 1 + 1.5 = 2.5)
    const masterLimAfterExplicit = after.tracks
      .find((t) => t.id === 'master')
      ?.devices?.find((d) => d.kind === 'limiter');
    expect(masterLimAfterExplicit?.params?.targetLufs).toBe(0);
    expect(masterLimAfterExplicit?.params?.driveDb).toBeCloseTo(2.5, 4);

    // calibrationProfile: 'phone' applies phone calBands WITHOUT overriding checkMode (no double-filtering)
    const phoneComputed = computeNextStateForOps(
      [{ op: 'set_control_room', calibrationProfile: 'phone', label: 'Phone', summary: 'Phone cal' }],
      useDawStore.getState(),
    );
    expect(phoneComputed.controlRoom?.calId).toBe('phone');
    expect(phoneComputed.controlRoom?.calBands?.length).toBeGreaterThan(0);
    expect(phoneComputed.controlRoom?.checkMode).toBeUndefined();

    // Implicit match_lufs (no makeupGainDb) clears live LUFS servo and splits negative delta (-5.0 from driveDb 2.5 -> driveDb 0, trimDb -2.5)
    matchLufsSpy.mockResolvedValueOnce({ targetLufs: -16, gainDb: -5.0 });
    applyStagedOpsToStore(
      [{ op: 'match_lufs', preset: 'STR', targetLufs: -16, ceilingDbtp: -1.0, label: 'LUFS', summary: '-16' }],
      useDawStore.getState(),
    );
    await Promise.resolve();
    await Promise.resolve();
    const afterImplicit = useDawStore.getState();
    const masterAfterImplicit = afterImplicit.tracks.find((t) => t.id === 'master');
    const limAfterImplicit = masterAfterImplicit?.devices?.find((d) => d.kind === 'limiter');
    expect(limAfterImplicit?.params?.targetLufs).toBe(0);
    expect(limAfterImplicit?.params?.driveDb).toBe(0);
    expect(masterAfterImplicit?.bus?.trimDb).toBeCloseTo(-2.5, 4);
  });

  it('emits erb32 (never spectrum) on 32-band track telemetry and serializes limiters strictly as limiter (never clipper)', () => {
    const erb = new Float32Array(32).fill(-24);
    vi.spyOn(dspHost, 'getTelemetry').mockReturnValue({
      ...dspHost.getTelemetry(),
      lufsIntegrated: -14.2,
      lufsShortTerm: -13.8,
      lufsMomentary: -13.5,
      lra: 5.2,
      truePeakMax: -1.1,
      phase: 0.9,
      fftBins: new Float32Array(32).fill(-30),
    });
    vi.spyOn(dspHost, 'getAllTrackErbMasking').mockReturnValue({ vox: erb });
    const payload = buildAssistantPayload();
    const voxTele = payload.meterSnapshot?.tracks.find((t: { id: string }) => t.id === 'vox') as
      | Record<string, unknown>
      | undefined;
    expect(voxTele).toBeDefined();
    expect(Array.isArray(voxTele?.erb32)).toBe(true);
    expect((voxTele?.erb32 as number[]).length).toBe(32);
    expect('spectrum' in (voxTele ?? {})).toBe(false);

    const masterTrack = payload.tracks.find((t: { id: string }) => t.id === 'master');
    expect(masterTrack?.devices[0]?.device).toBe('limiter');
    expect(payload.activeDevices.some((d: { device: string }) => d.device === 'clipper')).toBe(false);
  });

  it('executes transport, stage_graph, and prepare_edit with separatorMode via real Deck -> Assistant onPrepareEdit prop (zero dead window events or hardcoded credits)', () => {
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
            task: 'isolate',
            prompt: 'Split drums into 5-piece kit',
            qualityTier: 'balanced',
            separatorMode: 'drum_kit',
            requiresConfirmation: true,
          },
        ],
        { onPrepareEdit: (draft) => preparedDrafts.push(draft) },
      );

      expect(dispatched.transportExecuted).toBe(3);
      expect(seekSpy).toHaveBeenCalledWith(40);
      expect(startSpy).toHaveBeenCalledTimes(1);
      expect(useDawStore.getState().playhead).toBe(40);
      expect(useDawStore.getState().selection).toBeNull();

      expect(dispatched.stageTitle).toBe('CHORUS VOCAL LIFT');
      expect(dispatched.compensationDb).toBe(-1.2);
      expect(dispatched.stagedOps).toHaveLength(1);

      expect(dispatched.preparedEdit).toMatchObject({
        task: 'isolate',
        separatorMode: 'drum_kit',
        qualityTier: 'balanced',
        requiresConfirmation: true,
      });
      // Zero hardcoded credit fabrication when backend omits estimatedCredits/priceUsd
      expect(dispatched.preparedEdit?.estimatedCredits).toBeUndefined();
      expect(dispatched.preparedEdit?.priceUsd).toBeUndefined();
      expect(preparedDrafts).toHaveLength(1);
      // Dead daw:prepare-edit window event is completely removed
      expect(windowEvents).toHaveLength(0);

      // Verify <Deck onPrepareEdit={...} /> mounts <Assistant> on assistant tab without auto-executing
      const onExecute = vi.fn();
      const onPrepareEdit = vi.fn();
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const sessionCtx = {
        refreshSession: async () => {},
        refreshCredits: async () => {},
      } as unknown as SessionContextValue;
      useDawStore.setState({ activeRightTab: 'assistant' });
      const { unmount } = render(
        React.createElement(
          QueryClientProvider,
          { client: qc },
          React.createElement(
            SessionContext.Provider,
            { value: sessionCtx },
            React.createElement(Deck, {
              parameters: {},
              onParametersChange: vi.fn(),
              task: 'edit',
              onSelectTask: vi.fn(),
              prompt: '',
              onPromptChange: vi.fn(),
              selectedQuality: 'base',
              onQualityChange: vi.fn(),
              editMode: 'balanced',
              onEditModeChange: vi.fn(),
              editStrength: 0.5,
              onEditStrengthChange: vi.fn(),
              instrument: 'guitar',
              onInstrumentChange: vi.fn(),
              remixStrength: 0.65,
              onRemixStrengthChange: vi.fn(),
              remixMode: 'style',
              onRemixModeChange: vi.fn(),
              targetDuration: 90,
              onTargetDurationChange: vi.fn(),
              stemType: 'all',
              onStemTypeChange: vi.fn(),
              onPrepareEdit,
              onExecute,
              processing: false,
              selectedTrackId: 'master',
              onClearSelection: vi.fn(),
            }),
          ),
        ),
      );
      expect(onExecute).not.toHaveBeenCalled();
      unmount();
    } finally {
      window.removeEventListener('daw:prepare-edit', listener);
    }
  });
});
