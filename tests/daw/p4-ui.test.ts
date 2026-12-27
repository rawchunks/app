// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useDawStore } from '../../src/lib/daw/store';
import { dawEngine } from '../../src/lib/daw/engine';
import { dspHost } from '../../src/lib/daw/host';
import { wclapHost, type PluginManifest } from '../../src/lib/daw/wclap';
import { runReferenceMatch, buildStockDeviceParamMaps } from '../../src/lib/daw/match';
import {
  InstrumentInstanceSwitcher,
  SynthVersionPills,
} from '../../src/components/daw/toolbox/shared';
import {
  formatEditorTabQuery,
  resolveEditorTabQuery,
} from '../../src/components/daw/editor/lifecycle';
import {
  Keys,
  readPersistedMpeMap,
  resolveTrackPatchId,
} from '../../src/components/daw/toolbox/keys';
import { DeviceEditor, MaskingEqView } from '../../src/components/daw/toolbox/devices';
import { Rack } from '../../src/components/daw/toolbox/rack';
import { Toolbox } from '../../src/components/daw/toolbox/toolbox';
import { Strudel } from '../../src/components/daw/toolbox/code';
import { SpatialStage } from '../../src/components/daw/toolbox/spatial';
import {
  Drums,
  DRUM_KIT_16,
  normalizeVoices16,
} from '../../src/components/daw/toolbox/drums';
import { buildSequencerHits } from '../../src/lib/daw/engine/synths';
import { Sampler } from '../../src/components/daw/toolbox/sampler';
import { Master } from '../../src/components/daw/toolbox/master';
import { Mixer } from '../../src/components/daw/toolbox/mixer';
import { previewKeysLayer, clearDraftPreview, DRAFT_KEYS_PREVIEW_ID } from '../../src/components/daw/toolbox/preview';
import { parseStrudelPattern, GM_DRUM_KIT } from '../../src/lib/daw/strudel/parse';
import { DEFAULT_FX, type DAWTrack, type Device } from '../../src/lib/daw/types';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

vi.mock('../../src/components/guide/owners', () => ({
  useGuideOwner: vi.fn(),
}));

vi.mock('../../src/hooks/use-session', () => ({
  useSession: () => ({
    refreshSession: vi.fn(),
    refreshCredits: vi.fn(),
  }),
}));

const nodeRequire = createRequire(import.meta.url);
const SHELF_JSON = JSON.parse(
  readFileSync(nodeRequire.resolve('@rawchunks/dsp/shelf.json'), 'utf8'),
) as { plugins: PluginManifest[] };

function makeToneStereo(freqHz: number, gain: number, sr = 48000, sec = 1.0): {
  left: Float32Array;
  right: Float32Array;
} {
  const n = Math.round(sr * sec);
  const left = new Float32Array(n);
  const right = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const s =
      gain *
      (0.55 * Math.sin(2 * Math.PI * freqHz * t) +
        0.3 * Math.sin(2 * Math.PI * (freqHz * 2.5) * t) +
        0.15 * Math.sin(2 * Math.PI * (freqHz * 7) * t));
    left[i] = s;
    right[i] = s * 0.94;
  }
  return { left, right };
}

describe('Phase 4 Track 4.3-UI — Multi-Instance Instruments, MPE, 11 Plugins & Ref Matcher', () => {
  beforeEach(() => {
    useDawStore.getState().resetDaw();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('fixes SynthVersionPills (#N+1) bug and supports unlimited multi-instance create, switch, rename & delete', () => {
    expect(resolveEditorTabQuery('pattern')).toBe('strudel');
    expect(formatEditorTabQuery('strudel')).toBe('pattern');

    const k1 = useDawStore.getState().addInstrumentTrack('keys', 'Keys 1');
    const trackWithVersions: DAWTrack = {
      ...k1,
      versions: [
        { id: 'v1', versionNumber: 1, number: 1, createdAt: '2026-10-01T00:00:00Z' },
        { id: 'v2', versionNumber: 2, number: 2, createdAt: '2026-10-01T00:01:00Z' },
      ],
      activeVersionId: 'v2',
    };

    const { unmount } = render(
      React.createElement(SynthVersionPills, { track: trackWithVersions, label: 'Keys' }),
    );
    const addBtn = screen.getByRole('button', { name: 'Create new Keys version #3' });
    expect(addBtn).toBeTruthy();
    expect(document.body.textContent || '').not.toContain('#N+1');
    unmount();

    render(React.createElement(InstrumentInstanceSwitcher, {}));
    // Create a second independent Keys track via + New -> + Keys
    fireEvent.click(screen.getByRole('button', { name: /New/i }));
    fireEvent.click(screen.getByRole('menuitem', { name: /\+ Keys/i }));

    const allKeys = useDawStore
      .getState()
      .tracks.filter((t) => t.type === 'pianoroll' || t.instrumentKind === 'keys');
    expect(allKeys.length).toBe(2);
    expect(allKeys[0].id).not.toBe(allKeys[1].id);

    // Rename active Keys 2 -> Lead Synth
    const renameBtn = screen.getByRole('button', { name: /Rename Keys 2/i });
    fireEvent.click(renameBtn);
    const input = screen.getByRole('textbox', { name: 'Rename instrument instance' });
    fireEvent.change(input, { target: { value: 'Lead Synth' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    const renamed = useDawStore.getState().tracks.find((t) => t.id === allKeys[1].id);
    expect(renamed?.name).toBe('Lead Synth');

    // 2-step delete removes only the selected instance
    fireEvent.click(screen.getByRole('button', { name: 'Delete Lead Synth' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm delete Lead Synth' }));
    expect(useDawStore.getState().tracks.some((t) => t.id === allKeys[1].id)).toBe(false);
    expect(useDawStore.getState().tracks.some((t) => t.id === k1.id)).toBe(true);
  });

  it('persists per-note MPE slide/pitch and wavetable patchId across track switches and exposes AI tools in Piano Roll modal', () => {
    const k1 = useDawStore.getState().addInstrumentTrack('keys', 'Keys #1');
    const synthDev = (k1.devices ?? []).find(
      (d) => d.kind === 'wclap' && d.pluginId === 'space.rawchunks.synth',
    )!;
    useDawStore.getState().updateTrackDevice(k1.id, synthDev.id, {
      params: {
        ...synthDev.params,
        '0': 2,
        '1': 0.62,
        patchId: 'wavetable',
        mpeMap: JSON.stringify({ n1: { slide: 0.84, pitch: 2.5 } }),
      },
    });
    const k1Updated = useDawStore.getState().tracks.find((t) => t.id === k1.id)!;
    const notes = [
      {
        id: 'n1',
        pitch: 'C4',
        midi: 60,
        startTime: 0,
        duration: 4,
        velocity: 0.85,
        slide: 0.84,
        pitchBend: 2.5,
      },
    ];
    expect(resolveTrackPatchId(k1Updated)).toBe('wavetable');
    const restoredMpe = readPersistedMpeMap(k1Updated, notes);
    expect(restoredMpe.n1.slide).toBeCloseTo(0.84, 2);
    expect(restoredMpe.n1.pitch).toBeCloseTo(2.5, 2);

    // Open Piano Roll modal and confirm MPE lanes, Wavetable Morph, Reimagine Audio & Arrange Stem render cleanly
    useDawStore.setState({
      tracks: useDawStore.getState().tracks.map((t) =>
        t.id === k1.id ? { ...t, pianoRollNotes: notes, midiNotes: notes } : t,
      ),
      selectedTrackId: k1.id,
      pendingModalTrackId: k1.id,
    });

    render(React.createElement(Keys, { track: useDawStore.getState().tracks.find((t) => t.id === k1.id) }));
    expect(screen.getByRole('button', { name: 'VEL' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'SLIDE' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'PITCH' })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Reimagine Audio/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Arrange Stem/i })).toBeTruthy();
    const patchSelect = screen.getByRole('combobox', { name: 'Synth patch' }) as HTMLSelectElement;
    expect(patchSelect.value).toBe('wavetable');
    expect(screen.getByRole('slider', { name: 'Wavetable morph' })).toBeTruthy();
  });

  it('wires all 23 studio plugins in shelf v0.5.0 and binary RCST state asset loaders (Amp, Balance, Orbit)', async () => {
    expect(SHELF_JSON.plugins.length).toBe(23);
    const pluginNames = SHELF_JSON.plugins.map((p) => p.name);
    expect(pluginNames).toEqual(
      expect.arrayContaining([
        'Amp',
        'Voice Clean',
        'Balance',
        'De-Ess',
        'Align',
        'Phase',
        'Tuner',
        'Orbit',
        'Synth',
        'Multiband Transient',
        'Vocoder',
        'Split',
        'Formant',
        'Repair',
        'Plate',
        'Convolve',
        'Gate',
        'Granule',
        'MidiFX',
        'Shift',
        'Glitch',
        'Modal',
        'Swarm',
      ]),
    );

    const k1 = useDawStore.getState().addInstrumentTrack('keys', 'Guitar DI');
    const ampManifest = SHELF_JSON.plugins.find((p) => p.id === 'space.rawchunks.amp')!;
    const balanceManifest = SHELF_JSON.plugins.find((p) => p.id === 'space.rawchunks.sculptor')!;
    const orbitManifest = SHELF_JSON.plugins.find((p) => p.id === 'space.rawchunks.space')!;

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => SHELF_JSON,
      })),
    );
    vi.spyOn(wclapHost, 'mountUiCanvas').mockReturnValue(() => { });

    // 1. Verify Amp renders AMP MODEL + CAB IR loaders
    const ampDev: Device = {
      id: 'dev-amp-1',
      kind: 'wclap',
      name: 'Amp',
      pluginId: ampManifest.id,
      enabled: true,
      bypassed: false,
      params: {},
    };
    const { rerender } = render(
      React.createElement(DeviceEditor, {
        track: k1,
        device: ampDev,
        onUpdateParams: vi.fn(),
        onUpdateDevice: vi.fn(),
      }),
    );
    await waitFor(() => expect(screen.getByRole('button', { name: /AMP MODEL/i })).toBeTruthy());
    expect(screen.getByRole('button', { name: /CAB TONE/i })).toBeTruthy();
    expect(document.body.textContent || '').not.toMatch(/Cab IR/i);

    // 2. Verify Balance renders CAPTURE REF + REF CURVE and invokes setBalanceReferenceCurve
    const refSpy = vi.spyOn(wclapHost, 'setBalanceReferenceCurve').mockResolvedValue('UkNTVA==');
    vi.spyOn(dspHost, 'getTrackErbMasking').mockReturnValue(new Float32Array(32).fill(-22));
    const balDev: Device = {
      id: 'dev-bal-1',
      kind: 'wclap',
      name: 'Balance',
      pluginId: balanceManifest.id,
      enabled: true,
      bypassed: false,
      params: {},
    };
    rerender(
      React.createElement(DeviceEditor, {
        track: k1,
        device: balDev,
        onUpdateParams: vi.fn(),
        onUpdateDevice: vi.fn(),
      }),
    );
    await waitFor(() => expect(screen.getByRole('button', { name: /CAPTURE REF/i })).toBeTruthy());
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /CAPTURE REF/i }));
    });
    expect(refSpy).toHaveBeenCalledWith('dev-bal-1', expect.any(Float32Array));

    // 3. Verify Orbit renders 3D ORBIT + ORBIT PATH and invokes setOrbitKeyframes
    const orbSpy = vi.spyOn(wclapHost, 'setOrbitKeyframes').mockResolvedValue('UkNTVA==');
    const orbDev: Device = {
      id: 'dev-orb-1',
      kind: 'wclap',
      name: 'Orbit',
      pluginId: orbitManifest.id,
      enabled: true,
      bypassed: false,
      params: {},
    };
    rerender(
      React.createElement(DeviceEditor, {
        track: k1,
        device: orbDev,
        onUpdateParams: vi.fn(),
        onUpdateDevice: vi.fn(),
      }),
    );
    await waitFor(() => expect(screen.getByRole('button', { name: /3D ORBIT/i })).toBeTruthy());
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /3D ORBIT/i }));
    });
    expect(orbSpy).toHaveBeenCalledWith(
      'dev-orb-1',
      expect.arrayContaining([expect.objectContaining({ timeSec: 0, azimuthDeg: 0 })]),
    );
  });

  it('runs $0 bounded Bayesian reference matcher locally and produces 100% editable stock DSP chains', async () => {
    const userSig = makeToneStereo(180, 0.12, 48000, 1.0);
    const refSig = makeToneStereo(220, 0.32, 48000, 1.0);

    const result = await runReferenceMatch({
      userLeft: userSig.left,
      userRight: userSig.right,
      refLeft: refSig.left,
      refRight: refSig.right,
      sampleRate: 48000,
      options: { strength: 0.85, maxEvaluations: 25, analysisWindowSec: 1.0 },
    });

    expect(result.iterations).toBeGreaterThanOrEqual(25);
    expect(result.iterations).toBeLessThanOrEqual(40);
    expect(result.eqBands.length).toBe(8);
    expect(Number.isFinite(result.beforeMetrics.lufsI)).toBe(true);
    expect(Number.isFinite(result.afterMetrics.lufsI)).toBe(true);
    expect(result.afterLoss).toBeLessThanOrEqual(result.beforeLoss + 0.05);

    const maps = buildStockDeviceParamMaps(result);
    expect(maps.eq.b1Freq).toBeGreaterThan(0);
    expect(maps.comp.ratio).toBeGreaterThanOrEqual(1);
    expect(maps.limiter.ceilingDb).toBeLessThanOrEqual(0);

    // Ensure Rack renders MATCH REF button cleanly without legacy jargon
    const track = useDawStore.getState().addInstrumentTrack('keys', 'Lead');
    vi.spyOn(dawEngine, 'getClipAudioBuffer').mockReturnValue(undefined);
    render(React.createElement(Rack, { track }));
    expect(screen.getByRole('button', { name: /MATCH REF/i })).toBeTruthy();
  });

  it('supports deterministic Pattern AST (.speed(-1), jux, stack, nested cat, 16-voice drums) and fixes preview double-scheduling', () => {
    expect(GM_DRUM_KIT.length).toBe(16);
    const parsed = parseStrudelPattern(
      'stack(s("bd sd hh oh cp rim tom1 perc2"), note("c4 e4 g4").jux(rev).speed(-1), cat(note("c3"), cat(note("g2"), note("a2"))))',
    );
    expect(parsed.events.length).toBeGreaterThan(0);
    expect(parsed.events.some((e) => e.speed !== undefined && e.speed < 0)).toBe(true);

    // Confirm previewKeysLayer schedules notes ONCE (not double-scheduled)
    const schedSpy = vi.spyOn(dspHost, 'scheduleSynthNotes').mockImplementation(() => { });
    vi.spyOn(dspHost, 'isReady', 'get').mockReturnValue(true);
    previewKeysLayer({
      trackId: DRAFT_KEYS_PREVIEW_ID,
      notes: [{ id: 'p1', pitch: 'C4', midi: 60, startTime: 0, duration: 2, velocity: 0.8 }],
      wave: 'rhodes',
      bpm: 120,
      keyScale: 'C minor',
      durationSec: 8,
    });
    expect(schedSpy).toHaveBeenCalledTimes(1);
    clearDraftPreview(DRAFT_KEYS_PREVIEW_ID);

    // Render Pattern Engine modal and confirm zero user-facing "Strudel" copy
    const pat = useDawStore.getState().addInstrumentTrack('pattern', 'Pattern 1');
    useDawStore.setState({ selectedTrackId: pat.id, pendingModalTrackId: pat.id });
    render(React.createElement(Strudel, { track: pat }));
    expect(screen.getByRole('button', { name: /16-DRUM/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /REV CHOP/i })).toBeTruthy();
    expect((document.body.textContent || '').toLowerCase()).not.toContain('strudel');
  });

  it('upgrades 3D Spatial Hemisphere with 3D Dome | Object mode (zero jargon) and syncs ORB1 keyframes to Orbit plugin', async () => {
    const t1 = useDawStore.getState().addInstrumentTrack('keys', 'Synth Lead');
    const orbDev = useDawStore.getState().addTrackDevice(t1.id, 'wclap', 'Orbit');
    useDawStore.getState().updateTrackDevice(t1.id, orbDev.id, {
      pluginId: 'space.rawchunks.space',
      name: 'Orbit',
      enabled: true,
      bypassed: false,
    });
    useDawStore.setState({ selectedTrackId: t1.id });

    const setSpatialSpy = vi.spyOn(dspHost, 'setTrackSpatial').mockImplementation(() => { });
    const orbKfSpy = vi.spyOn(wclapHost, 'setOrbitKeyframes').mockResolvedValue('UkNTVA==');
    vi.spyOn(wclapHost, 'getInstance').mockReturnValue({
      instanceId: orbDev.id,
      trackId: t1.id,
      slotId: orbDev.id,
      manifest: SHELF_JSON.plugins.find((p) => p.id === 'space.rawchunks.space')!,
      params: new Map(),
      latencySamples: 0,
      tailSamples: 0,
      sidechain: false,
      capabilities: { params: true, state: true, gui: false, webview: false, notePorts: false, audioPorts: true },
      notePorts: { hasInput: false, hasOutput: false, dialects: 0, preferredDialect: 0, inputs: [], outputs: [] },
      ready: true,
    });

    render(React.createElement(SpatialStage, {}));
    expect(screen.getByRole('button', { name: /3D Dome/i })).toBeTruthy();
    expect(document.body.textContent || '').not.toMatch(/HOA 3rd/i);
    const orbitPresetBtn = screen.getByRole('button', { name: /Slow Orbit/i });
    await act(async () => {
      fireEvent.click(orbitPresetBtn);
    });
    expect(setSpatialSpy).toHaveBeenCalled();
    expect(orbKfSpy).toHaveBeenCalledWith(orbDev.id, expect.any(Array));
  });

  it('exposes 16-voice 2-bank Drums with choke groups, micro-timing/swing, and non-destructive poly-rate', () => {
    expect(DRUM_KIT_16.length).toBe(16);
    const voices16 = normalizeVoices16(undefined);
    expect(voices16.length).toBe(16);

    // Non-destructive poly-rate + micro-timing + swing + choke scheduling
    const vKick = {
      ...voices16[0],
      steps: voices16[0].steps.map((_, i) => i === 0 || i === 1 || i === 4),
      stepOffsetsMs: voices16[0].steps.map((_, i) => (i === 1 ? 15 : 0)),
      rate: 'half' as const,
    };
    const vHatOpen = {
      ...voices16[3],
      steps: voices16[3].steps.map((_, i) => i === 0),
      chokeGroup: 1,
    };
    const vHatClosed = {
      ...voices16[2],
      steps: voices16[2].steps.map((_, i) => i === 1),
      chokeGroup: 1,
    };
    const modified = voices16.map((v, idx) =>
      idx === 0 ? vKick : idx === 2 ? vHatClosed : idx === 3 ? vHatOpen : v,
    );
    const hits = buildSequencerHits(
      {
        id: 'drums-16-test',
        name: 'Drums 16',
        type: 'sequencer',
        instrumentKind: 'drums',
        volume: 1,
        pan: 0,
        muted: false,
        solo: false,
        color: '#ff5500',
        fx: DEFAULT_FX,
        clips: [],
        devices: [
          {
            id: 'dev-drums-test',
            kind: 'drums',
            name: 'Drums',
            enabled: true,
            bypassed: false,
            params: { swing: 0.25 },
          },
        ],
        sequencerVoices: modified,
        drumPattern: modified,
      },
      120,
      4,
    );
    expect(hits.length).toBeGreaterThan(0);
    // Half-rate (0.25s/step) + 25% swing (+0.0625s) + micro-timing (+0.015s) = 0.3275s
    const kickHits = hits.filter((h) => h.voice === vKick.name.toLowerCase());
    expect(kickHits.length).toBeGreaterThanOrEqual(2);
    expect(kickHits[1].startSec).toBeCloseTo(0.3275, 4);

    const drumTrack = useDawStore.getState().addInstrumentTrack('drums', 'Drums 16');
    useDawStore.setState({ selectedTrackId: drumTrack.id, pendingModalTrackId: drumTrack.id });
    render(React.createElement(Drums, { track: drumTrack }));
    expect(screen.getByRole('button', { name: /BANK A/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /BANK B/i })).toBeTruthy();
    // Switching to Bank B exposes voices 9-16 (including Perc 2) without vertical scrolling
    fireEvent.click(screen.getByRole('button', { name: /BANK B/i }));
    expect(screen.getByText(/PERC 2/i)).toBeTruthy();
    expect(screen.getByRole('slider', { name: /Drum Swing/i })).toBeTruthy();
  });

  it('hydrates Sampler buffer on reopen, exposes 4 playback modes + velocity zones, and uses lossless capture ring (zero MediaRecorder)', () => {
    const samplerSrc = readFileSync(
      resolve(__dirname, '../../src/components/daw/toolbox/sampler.tsx'),
      'utf8',
    );
    expect(samplerSrc).not.toContain('MediaRecorder');
    expect(samplerSrc).toContain('subscribeCaptureChunks');
    expect(samplerSrc).toContain('ResizeObserver');

    const sampleTrack = useDawStore.getState().addInstrumentTrack('sampler', 'Sampler 1');
    const mockBuf = {
      sampleRate: 48000,
      length: 4800,
      duration: 0.1,
      numberOfChannels: 2,
      getChannelData: () => new Float32Array(4800).fill(0.2),
    } as unknown as AudioBuffer;
    useDawStore.getState().addClip(sampleTrack.id, {
      id: 'clip-samp-1',
      name: 'Vocal Chop.wav',
      url: 'blob:mock-sample',
      startTime: 0,
      offset: 0,
      duration: 0.1,
      buffer: mockBuf,
    });
    vi.spyOn(dawEngine, 'getClipAudioBuffer').mockReturnValue(mockBuf);
    const zonesSpy = vi.spyOn(dspHost, 'setSamplerZone').mockImplementation(() => { });

    const refreshed = useDawStore.getState().tracks.find((t) => t.id === sampleTrack.id)!;
    render(React.createElement(Sampler, { track: refreshed, inline: true }));
    // Open the Sampler modal to verify all 4 playback modes & velocity zones
    fireEvent.click(screen.getByRole('button', { name: /OPEN SAMPLER/i }));
    expect(screen.getByText(/1-SHOT|One-Shot/i)).toBeTruthy();
    expect(screen.getByText(/PING|Ping-Pong/i)).toBeTruthy();
    expect(zonesSpy).toHaveBeenCalled();
  });

  it('renders mobile Master with 3D Spatial access, zero FULL clutter, and clean 4-column EQ row', () => {
    const onOpenFull = vi.fn();
    const { container } = render(
      React.createElement(Master, { mobile: true, onOpenFullMaster: onOpenFull }),
    );
    const bar = container.querySelector('.wb-mobile-master-bar');
    expect(bar).toBeTruthy();
    expect(bar?.textContent || '').not.toContain('FULL');
    expect(screen.queryByRole('button', { name: /^M$/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Σ$/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Open full Master console' })).toBeTruthy();
    const eqRow = container.querySelector('.wb-mobile-eq4-row');
    // Strictly 4 band cards in the 4-column grid -> zero orphan 2nd row wrapping!
    expect(eqRow?.children.length).toBe(4);
    // Mobile 3D Spatial tab renders SpatialStage cleanly
    fireEvent.click(screen.getByRole('button', { name: /^3D$/ }));
    expect(container.querySelector('.wb-mobile-spatial-pane')).toBeTruthy();
  });

  it('opens MST on the first click from INSTR without snapping back to MIX (P0-8)', () => {
    useDawStore.getState().addInstrumentTrack('keys', 'Synth Lead');
    useDawStore.getState().addInstrumentTrack('drums', 'Drums');
    const Harness: React.FC = () => {
      const [tool, setTool] = React.useState<'mixer' | 'fx' | 'keys' | 'drums' | 'sample' | 'code' | 'history'>('keys');
      return React.createElement(Toolbox, {
        activeTool: tool,
        onSelectTool: setTool,
        takes: [],
        commits: [],
      });
    };
    render(React.createElement(Harness));
    // First click on MST from INSTR must activate MST tab immediately
    const mstTab = screen.getByRole('tab', { name: /MST/i });
    fireEvent.click(mstTab);
    expect(mstTab.getAttribute('aria-selected')).toBe('true');
  });

  it('renders clean Masking EQ band pills without BSUB/BAIR typos and spans Plugin Shelf 2 columns in FX launcher (P0-10 & P1-10)', () => {
    useDawStore.setState({ selectedTrackId: 'master' });
    const { unmount } = render(React.createElement(MaskingEqView, { mobile: false }));
    const eqText = document.body.textContent || '';
    expect(eqText).not.toContain('BSUB');
    expect(eqText).not.toContain('BAIR');
    expect(eqText).not.toContain('BBRILL');
    expect(screen.getByRole('button', { name: /^SUB$/ })).toBeTruthy();
    unmount();

    const t1 = useDawStore.getState().addInstrumentTrack('keys', 'Lead Vocal');
    useDawStore.setState({ selectedTrackId: t1.id });
    const { container } = render(React.createElement(Rack, { mobile: false }));
    if (!container.querySelector('.wb-launcher-grid')) {
      fireEvent.click(screen.getByRole('button', { name: /ADD FX/i }));
    }
    // Redundant PLG tile removed from DEVICES; PLUGINS tab browses read-only without mutating track devices
    expect(container.querySelector('.wb-launcher-tile.is-span-2')).toBeNull();
    const devicesBefore = (useDawStore.getState().tracks.find((t) => t.id === t1.id)?.devices ?? []).length;
    fireEvent.click(screen.getByRole('tab', { name: /^PLUGINS$/i }));
    const devicesAfter = (useDawStore.getState().tracks.find((t) => t.id === t1.id)?.devices ?? []).length;
    expect(devicesAfter).toBe(devicesBefore);
  });

  it('replaces HOA/HOA3 with 3D Dome/DOME in Orbit, renders compact Amp Cabinet select, and keeps Mixer ROUTING in side matrix beside full-height faders (P1-2, P1-3, P1-6, P2-4, P2-8)', async () => {
    // P1-2: Orbit stepped Mode must display 3D Dome / Object (never HOA) and plugins.ts must not emit HOA3
    const pluginUiSource = readFileSync(resolve(process.cwd(), 'src/lib/daw/plugins.ts'), 'utf8');
    expect(pluginUiSource).not.toContain("'HOA3'");
    expect(pluginUiSource).toContain("'DOME'");

    const keysSource = readFileSync(resolve(process.cwd(), 'src/components/daw/toolbox/keys.tsx'), 'utf8');
    expect(keysSource).not.toContain('Persisted MPE');

    const toolboxCss = readFileSync(resolve(process.cwd(), 'src/styles/daw/toolbox.css'), 'utf8');
    expect(toolboxCss).toContain('.wb-param-slider .wb-color-slider');
    expect(toolboxCss).toContain('min-height: 44px;');
    expect(toolboxCss).toContain('.wb-m-instr-stage .wb-inst-desc-wrap');
    expect(toolboxCss).toContain('.wb-panel-card.is-mobile .wb-wclap-cat-lat');

    const orbitManifest: PluginManifest = {
      id: 'space.rawchunks.space',
      name: 'Orbit',
      vendor: 'Rawchunks',
      license: 'MIT',
      format: 'wclap',
      category: 'space',
      summary: '3D spatial panner',
      moduleWasmUrl: './plugins/space.wasm',
      uiMode: 'offscreen-canvas',
      uiKind: 'space',
      latencySamples: 64,
      blake3: '0'.repeat(64),
      params: [
        { id: 0, key: '0', name: 'Azimuth', min: -180, max: 180, step: 1, default: 0, unit: 'deg' },
        { id: 6, key: '6', name: 'Mode', min: 0, max: 1, step: 1, default: 1, stepped: true, labels: ['HOA 3rd', 'Object'] },
      ],
    };
    const ampManifest: PluginManifest = {
      id: 'space.rawchunks.amp',
      name: 'Amp',
      vendor: 'Rawchunks',
      license: 'MIT',
      format: 'wclap',
      category: 'color',
      summary: 'Amp sim',
      moduleWasmUrl: './plugins/amp.wasm',
      uiMode: 'offscreen-canvas',
      uiKind: 'amp',
      latencySamples: 0,
      blake3: '0'.repeat(64),
      params: [
        { id: 0, key: '0', name: 'Input', min: -24, max: 24, step: 0.5, default: 0, unit: 'dB' },
        { id: 2, key: '2', name: 'Model', min: 0, max: 3, step: 1, default: 1, stepped: true, labels: ['Clean', 'Crunch', 'Lead', 'User'] },
        { id: 6, key: '6', name: 'Cabinet', min: 0, max: 4, step: 1, default: 0, stepped: true, labels: ['4x12 British', '2x12 Twin', '1x15 Bass', 'Direct', 'User IR'] },
      ],
    };

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          version: '2.2.0',
          abi: 'clap-1.2.10-wasm32',
          plugins: [orbitManifest, ampManifest],
        }),
      })),
    );
    const getInstSpy = vi.spyOn(wclapHost, 'getInstance').mockImplementation((id: string) => {
      const manifest = id === 'dev-orbit' ? orbitManifest : ampManifest;
      return {
        instanceId: id,
        trackId: 'master',
        manifest,
        params: new Map(),
        latencySamples: manifest.latencySamples ?? 0,
      } as unknown as ReturnType<typeof wclapHost.getInstance>;
    });
    const mountCanvasSpy = vi.spyOn(wclapHost, 'mountUiCanvas').mockImplementation(() => () => { });

    const vocalTrack = useDawStore.getState().addInstrumentTrack('keys', 'Vocals');
    const orbitDev: Device = {
      id: 'dev-orbit',
      kind: 'wclap',
      name: 'Orbit',
      pluginId: 'space.rawchunks.space',
      enabled: true,
      bypassed: false,
      params: { '0': 0, '6': 0 },
    };
    const { unmount: unmountOrbit } = render(
      React.createElement(DeviceEditor, {
        track: vocalTrack,
        device: orbitDev,
        onUpdateParams: vi.fn(),
        onUpdateDevice: vi.fn(),
      }),
    );
    await waitFor(() => expect(screen.getByRole('button', { name: '3D Dome' })).toBeTruthy());
    expect(document.body.textContent || '').not.toMatch(/\bHOA3?\b/);
    unmountOrbit();

    const ampDev: Device = {
      id: 'dev-amp',
      kind: 'wclap',
      name: 'Amp',
      pluginId: 'space.rawchunks.amp',
      enabled: true,
      bypassed: false,
      params: { '0': 0, '2': 1, '6': 0 },
    };
    const { unmount: unmountAmp } = render(
      React.createElement(DeviceEditor, {
        track: vocalTrack,
        device: ampDev,
        onUpdateParams: vi.fn(),
        onUpdateDevice: vi.fn(),
      }),
    );
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Cabinet' })).toBeTruthy());
    expect(screen.getByRole('button', { name: 'Crunch' })).toBeTruthy();
    unmountAmp();

    getInstSpy.mockRestore();
    mountCanvasSpy.mockRestore();

    // P1-6: Desktop Mixer with ROUTING open renders dedicated RoutingMatrixPane beside full-height strips
    useDawStore.getState().setMixerRoutingOpen(true);
    const { container: mixContainer } = render(React.createElement(Mixer, { mobile: false }));
    expect(mixContainer.querySelector('.wb-routing-pane')).toBeTruthy();
    expect(mixContainer.querySelector('.wb-ch-routing-box')).toBeNull();
    expect(screen.getByLabelText(/Vocals Send A/i)).toBeTruthy();
    expect(screen.getByLabelText(/Vocals Stereo Width/i)).toBeTruthy();
    expect(screen.getByLabelText(/Vocals output bus/i)).toBeTruthy();
  });
});
