// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { useDawStore } from '../../src/lib/daw/store';
import { dawEngine } from '../../src/lib/daw/engine';
import { dspHost, volumeToAutomationNorm } from '../../src/lib/daw/host';
import { DEFAULT_FX, type DAWTrack, type Device } from '../../src/lib/daw/types';
import { Mixer } from '../../src/components/daw/toolbox/mixer';
import { FullMasterSheet } from '../../src/components/daw/toolbox/master';
import { getMasterEqDevice, getMasterLimiterDevice } from '../../src/components/daw/toolbox/chain';
import { DEVICE_CATALOG, DeviceEditor, MaskingEqView } from '../../src/components/daw/toolbox/devices';
import { Rack } from '../../src/components/daw/toolbox/rack';
import { Toolbox } from '../../src/components/daw/toolbox/toolbox';
import { Drums } from '../../src/components/daw/toolbox/drums';
import { Sampler, parseSfzZones } from '../../src/components/daw/toolbox/sampler';
import { Strudel } from '../../src/components/daw/toolbox/code';
import { Blobs } from '../../src/components/daw/toolbox/blobs';
import { ControlRoom } from '../../src/components/daw/toolbox/control';
import { ModulateBar } from '../../src/components/daw/toolbox/modulate';
import { Browser } from '../../src/components/daw/toolbox/browser';
import { buildChordGuide, humanizeNotes, legatoNotes, snapNotesToScale, transposeNotes } from '../../src/components/daw/toolbox/transform';
import { LaneStage } from '../../src/components/daw/board/lane';
import { STOCK_DEVICES } from '../../src/components/daw/deck/assistant';
import { ParamsModal } from '../../src/components/daw/deck/params';

vi.mock('../../src/components/guide/owners', () => ({
  useGuideOwner: vi.fn(),
}));

vi.mock('../../src/hooks/use-session', () => ({
  useSession: () => ({
    refreshSession: vi.fn(),
    refreshCredits: vi.fn(),
  }),
}));

let mockIsMobile = false;
vi.mock('../../src/hooks/use-viewport', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/hooks/use-viewport')>();
  return {
    ...actual,
    useMobile: () => mockIsMobile,
  };
});

function makeAudioTrack(id: string, name: string, overrides: Partial<DAWTrack> = {}): DAWTrack {
  return {
    id,
    name,
    type: 'stem',
    color: '#00ccff',
    volume: 0.8,
    pan: 0,
    muted: false,
    solo: false,
    fx: DEFAULT_FX,
    clips: [
      {
        id: `clip-${id}`,
        name: `${name}.wav`,
        url: `blob:${id}`,
        startTime: 0,
        offset: 0,
        duration: 4,
      },
    ],
    devices: [],
    ...overrides,
  };
}

describe('DAW UI Truth — P0/P1 Engine Parity, Automation, Zero Truncation & Instruments Restoration', () => {
  beforeEach(() => {
    mockIsMobile = false;
    useDawStore.getState().resetDaw();
    vi.spyOn(dawEngine, 'startTransport').mockImplementation(async () => {});
    vi.spyOn(dawEngine, 'pauseTransport').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    useDawStore.getState().resetDaw();
    vi.restoreAllMocks();
  });

  it('P0-1: DIM SOLO does not mutate track trimDb in Mixer', () => {
    const t1 = makeAudioTrack('vocals', 'Vocals', { solo: true, bus: { outBus: 'master', sendA: 0, sendB: 0, trimDb: 0, width: 1, polarity: false, mono: false } });
    const t2 = makeAudioTrack('bass', 'Bass', { solo: false, bus: { outBus: 'master', sendA: 0, sendB: 0, trimDb: 1.5, width: 1, polarity: false, mono: false } });
    useDawStore.setState({
      tracks: [makeAudioTrack('master', 'Master', { type: 'master' }), t1, t2],
      selectedTrackId: 'vocals',
      dimSolo: true,
    });

    const { unmount } = render(<Mixer />);
    expect(useDawStore.getState().tracks.find((t) => t.id === 'bass')?.bus?.trimDb).toBe(1.5);
    unmount();
    expect(useDawStore.getState().tracks.find((t) => t.id === 'bass')?.bus?.trimDb).toBe(1.5);
  });

  it('P0-2: Master clipper/limiter controls bind directly to canonical master.devices terminal limiter without spawning duplicate Mastering Clipper', () => {
    useDawStore.setState({
      tracks: [makeAudioTrack('master', 'Master', { type: 'master', devices: [] })],
      selectedTrackId: 'master',
    });

    render(<FullMasterSheet isOpen onClose={vi.fn()} />);

    const liftSlider = screen.getByLabelText(/Upward lift/i);
    fireEvent.change(liftSlider, { target: { value: '3.5' } });
    const clipKneeSlider = screen.getByLabelText(/Clipper knee/i);
    fireEvent.change(clipKneeSlider, { target: { value: '0.5' } });
    fireEvent.click(screen.getByRole('button', { name: /Δ LISTEN/i }));

    const state = useDawStore.getState();
    const limiter = getMasterLimiterDevice(state.tracks);
    expect(limiter).toBeTruthy();
    expect(Number(limiter?.params?.liftDb)).toBeCloseTo(3.5, 3);
    expect(Number(limiter?.params?.clipKnee)).toBeCloseTo(0.5, 3);
    expect(Boolean(limiter?.params?.deltaListen)).toBe(true);
    const masterTrack = state.tracks.find((t) => t.id === 'master');
    const limiters = (masterTrack?.devices ?? []).filter((d) => d.kind === 'limiter');
    expect(limiters).toHaveLength(1);
  });

  it('P0-4: Masking EQ linearPhase toggles canonical master.devices EQ on Master and eq device on non-master tracks', () => {
    const t1 = makeAudioTrack('lead', 'Lead');
    useDawStore.setState({
      tracks: [makeAudioTrack('master', 'Master', { type: 'master' }), t1],
      selectedTrackId: 'master',
      activeWorkbenchTab: 'master',
    });

    const { unmount } = render(<MaskingEqView trackId="master" />);
    const linBtnMaster = screen.getByRole('button', { name: /LIN-PH/i });
    expect(linBtnMaster.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(linBtnMaster);
    expect(Boolean(getMasterEqDevice(useDawStore.getState().tracks)?.params?.linearPhase)).toBe(true);
    expect(linBtnMaster.getAttribute('aria-pressed')).toBe('true');
    unmount();

    useDawStore.setState({ selectedTrackId: 'lead' });
    render(<MaskingEqView trackId="lead" />);
    const linBtnTrack = screen.getByRole('button', { name: /LIN-PH/i });
    fireEvent.click(linBtnTrack);
    const eqDev = useDawStore.getState().tracks.find((t) => t.id === 'lead')?.devices?.find((d) => d.kind === 'eq');
    expect(Boolean(eqDev?.params?.linearPhase)).toBe(true);
  });

  it('P0-5: Exciter (#17), Clipper (#15) & all 12 core stock FX tiles fit Page 1 of Rack cleanly while retired stock Spatial is replaced by Orbit plugin', () => {
    expect(DEVICE_CATALOG).toHaveLength(12);
    expect(DEVICE_CATALOG.some((d) => d.kind === 'exciter')).toBe(true);
    expect(DEVICE_CATALOG.some((d) => d.kind === 'clipper')).toBe(true);
    expect(DEVICE_CATALOG.some((d) => (d.kind as string) === 'spatial')).toBe(false);
    expect(STOCK_DEVICES.has('exciter')).toBe(true);
    expect(STOCK_DEVICES.has('clipper')).toBe(true);
    expect(STOCK_DEVICES.has('spatial')).toBe(false);

    const t1 = makeAudioTrack('vox', 'Vocals');
    useDawStore.setState({
      tracks: [makeAudioTrack('master', 'Master', { type: 'master' }), t1],
      selectedTrackId: 'vox',
    });

    const exciterDev: Device = {
      id: 'dev-exc-1',
      kind: 'exciter',
      name: 'Exciter',
      enabled: true,
      bypassed: false,
      params: { cutoffHz: 7500, drive: 0.45, airMix: 0.35, sibilanceGuard: 0.7, shelfDb: 1.5, bias: 0.12, wet: 1 },
    };
    const onUpdateParams = vi.fn();
    const { unmount } = render(
      <DeviceEditor
        track={t1}
        device={exciterDev}
        onUpdateParams={onUpdateParams}
        onUpdateDevice={vi.fn()}
      />,
    );
    expect(screen.getByLabelText('CUTOFF')).toBeTruthy();
    expect(screen.getByLabelText('DRIVE')).toBeTruthy();
    expect(screen.getByLabelText('AIR MIX')).toBeTruthy();
    expect(screen.getByLabelText('SIB GUARD')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('DRIVE'), { target: { value: '0.8' } });
    expect(onUpdateParams).toHaveBeenCalledWith(expect.objectContaining({ drive: 0.8 }));
    unmount();

    const { container } = render(<Rack track={t1} active />);
    expect(screen.getByRole('button', { name: /Exciter/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Pitch/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Modulator/i })).toBeTruthy();
    expect(container.querySelector('.wb-launcher-tile.is-span-2')).toBeNull();
    expect(screen.getByRole('tab', { name: /^PLUGINS$/i })).toBeTruthy();
  });

  it('P0-6: Drums wires setDrumChokeGroup & scheduleSequencer; Sampler renders single InstrumentInstanceSwitcher (no duplicate + NEW SAMPLER), parses SFZ, and paginates >6 choppable tracks', () => {
    const drumsSrc = readFileSync(resolve(__dirname, '../../src/components/daw/toolbox/drums.tsx'), 'utf8');
    expect(drumsSrc).toContain('setDrumChokeGroup');
    expect(drumsSrc).not.toContain('buildScheduledDrumHits');

    const schedSpy = vi.spyOn(dawEngine, 'scheduleSequencer').mockImplementation(() => {});
    const chokeSpy = vi.spyOn(dawEngine, 'setDrumChokeGroup').mockImplementation(() => {});
    const drumTrack = useDawStore.getState().addInstrumentTrack('drums', 'Drums');
    useDawStore.setState({ selectedTrackId: drumTrack.id, pendingModalTrackId: drumTrack.id });
    const { unmount: unmountDrums } = render(<Drums track={drumTrack} />);
    fireEvent.click(screen.getByLabelText('KICK step 1'));
    expect(schedSpy).toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Voice choke group'), { target: { value: '2' } });
    expect(chokeSpy).toHaveBeenCalledWith(drumTrack.id, 0, 2);
    unmountDrums();

    // Verify SFZ zero-regex zone parser
    const sfzZones = parseSfzZones(
      '<group> lovel=0 hivel=127\n<region> lokey=c3 hikey=b3 pitch_keycenter=c3 volume=-3 pan=-25 loop_mode=loop_continuous sample=pad.wav',
      48000,
    );
    expect(sfzZones).toHaveLength(1);
    expect(sfzZones[0].lowKey).toBe(48);
    expect(sfzZones[0].highKey).toBe(59);
    expect(sfzZones[0].rootNote).toBe(48);
    expect(sfzZones[0].playMode).toBe('loop');

    // Sampler WASM preview + single InstrumentInstanceSwitcher (NO duplicate + NEW SAMPLER button) + >6 choppable tracks
    const stems = Array.from({ length: 8 }, (_, idx) => makeAudioTrack(`stem-${idx}`, `Stem ${idx + 1}`));
    const samplerTrack = useDawStore.getState().addInstrumentTrack('sampler', 'Sampler 1');
    const mockBuf = {
      sampleRate: 48000,
      length: 4800,
      duration: 0.1,
      numberOfChannels: 2,
      getChannelData: () => new Float32Array(4800).fill(0.2),
    } as unknown as AudioBuffer;
    useDawStore.setState((s) => ({
      tracks: [makeAudioTrack('master', 'Master', { type: 'master' }), ...stems, ...s.tracks.filter((t) => t.id === samplerTrack.id)],
      selectedTrackId: samplerTrack.id,
    }));
    useDawStore.getState().addClip(samplerTrack.id, {
      id: 'clip-s1',
      name: 'LeadChop.wav',
      url: 'blob:leadchop',
      startTime: 0,
      offset: 0,
      duration: 0.1,
      buffer: mockBuf,
    });

    vi.spyOn(dawEngine, 'getClipAudioBuffer').mockReturnValue(mockBuf);
    vi.spyOn(dspHost, 'setSamplerZones').mockImplementation(() => {});
    const trigSpy = vi.spyOn(dspHost, 'triggerSamplerNote').mockImplementation(() => {});
    const auditionTakeSpy = vi.spyOn(dawEngine, 'auditionTake').mockImplementation(async () => {});

    const { container } = render(<Sampler active />);
    fireEvent.click(screen.getByRole('button', { name: /OPEN SAMPLER/i }));

    expect(container.querySelector('.wb-inst-switcher') || document.querySelector('.wb-inst-switcher')).toBeTruthy();
    // Strictly ZERO duplicate "+ NEW SAMPLER" button inside the modal header
    expect(screen.queryByRole('button', { name: /\+ NEW SAMPLER|^NEW SAMPLER$/i })).toBeNull();
    // InstrumentModalTabs mounted inside modal
    expect(screen.getByRole('tablist', { name: 'Instrument workspace' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /PLAY/i }));
    expect(trigSpy).toHaveBeenCalled();
    expect(auditionTakeSpy).not.toHaveBeenCalled();

    // Create 2nd sampler instance cleanly via InstrumentInstanceSwitcher (+ New)
    const switcher = document.querySelector('.wb-inst-switcher');
    const addNewTrigger = Array.from(switcher?.querySelectorAll('button') ?? []).find((b) =>
      (b.textContent || '').includes('New'),
    );
    expect(addNewTrigger).toBeTruthy();
    fireEvent.click(addNewTrigger!);
    const menuOpt = screen.queryByRole('menuitem', { name: /\+ Sampler/i });
    if (menuOpt) fireEvent.click(menuOpt);
    expect(screen.getByText(/MULTI-ZONE SAMPLER • SAMPLER 2/i)).toBeTruthy();
    expect(screen.getByText('1/2')).toBeTruthy();
    const nextChopBtn = screen.getByRole('button', { name: /Next tracks to chop/i });
    expect(nextChopBtn).toBeTruthy();
    fireEvent.click(nextChopBtn);
    expect(screen.getByText('2/2')).toBeTruthy();
  });

  it('P1-7: Lane & ParamSlider record Touch baseline-return / Latch hold automation; zero truncations, PCM export & zero jargon', () => {
    const t1 = makeAudioTrack('keys-auto', 'Keys', {
      volume: 0.7,
      pan: 0,
      autoMode: 'touch',
      autoParam: 'volume',
      devices: [
        {
          id: 'dev-eq-auto',
          kind: 'eq',
          name: 'EQ',
          enabled: true,
          bypassed: false,
          params: { lowGain: 0 },
        },
      ],
    });
    useDawStore.setState({
      tracks: [makeAudioTrack('master', 'Master', { type: 'master' }), t1],
      selectedTrackId: t1.id,
      isPlaying: true,
      playhead: 2.0,
    });

    const { unmount: unmountLane } = render(
      <LaneStage
        songId="song-auto"
        trackItem={t1}
        selectedTrackId={t1.id}
        laneTracks={[t1]}
        playingTakeId={null}
        totalDuration={16}
        viewStart={0}
        viewEnd={16}
        laneWidth={800}
        laneViewport={{ start: 0, end: 16 }}
        isCoarse={false}
        isManualSelection={false}
        spectralMode="off"
        automationLane={{ param: 'volume', label: 'Volume', unit: '%', min: 0, max: 150, points: [] }}
        activeAutoParam="volume"
        clipDrag={null}
        onViewportChange={vi.fn()}
        onClipDragChange={vi.fn()}
        onClearActiveExtracted={vi.fn()}
      />,
    );

    const volSlider = screen.getByLabelText('Keys Volume');
    fireEvent.pointerDown(volSlider);
    fireEvent.change(volSlider, { target: { value: '0.35' } });
    const midVolPts =
      useDawStore.getState().automationLanes.find((l) => l.trackId === t1.id && l.param === 'volume')?.points ?? [];
    expect(midVolPts.length).toBeGreaterThanOrEqual(2);
    useDawStore.setState({ playhead: 2.5 });
    fireEvent.pointerUp(volSlider);
    const volPts =
      useDawStore.getState().automationLanes.find((l) => l.trackId === t1.id && l.param === 'volume')?.points ?? [];
    // Touch release returns to baseline 0.7 (canonical volumeToAutomationNorm)
    expect(volPts[volPts.length - 1].value).toBeCloseTo(volumeToAutomationNorm(0.7), 2);
    unmountLane();

    // DeviceEditor ParamSlider records device automation in Touch mode
    const latestTrack = useDawStore.getState().tracks.find((t) => t.id === t1.id)!;
    const eqDev = latestTrack.devices![0];
    const { unmount: unmountDev } = render(
      <DeviceEditor
        track={latestTrack}
        device={eqDev}
        onUpdateParams={vi.fn()}
        onUpdateDevice={vi.fn()}
      />,
    );
    const hpfSlider = screen.getByLabelText('HPF');
    fireEvent.pointerDown(hpfSlider);
    fireEvent.change(hpfSlider, { target: { value: '240' } });
    fireEvent.pointerUp(hpfSlider);
    const devPts =
      useDawStore.getState().automationLanes.find(
        (l) => l.trackId === t1.id && l.param === `device:${eqDev.id}:hpfHz`,
      )?.points ?? [];
    expect(devPts.length).toBeGreaterThanOrEqual(2);
    unmountDev();

    // ParamsModal paginates >6 voices cleanly without dropping voice #7
    const readyVoices = Array.from({ length: 8 }, (_, idx) => ({
      id: `voice-${idx + 1}`,
      name: `Voice ${idx + 1}`,
      status: 'saved',
      instant_ready: true,
      trained_ready: false,
      sample_url: `https://cdn.rawchunks.space/v${idx + 1}.wav`,
      availability: { hsvc: { status: 'none' } },
      createdAt: '',
    })) as unknown as Parameters<typeof ParamsModal>[0]['voices'];
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { unmount: unmountParams } = render(
      <QueryClientProvider client={qc}>
        <ParamsModal
          isOpen
          onClose={vi.fn()}
          parameters={{}}
          onParametersChange={vi.fn()}
          task="remix"
          selectedQuality="balanced"
          onQualityChange={vi.fn()}
          editMode="section"
          onEditModeChange={vi.fn()}
          editStrength={0.5}
          onEditStrengthChange={vi.fn()}
          instrument="vocals"
          onSelectInstrument={vi.fn()}
          remixStrength={0.5}
          onRemixStrengthChange={vi.fn()}
          remixMode="voice"
          onRemixModeChange={vi.fn()}
          targetDuration={30}
          onTargetDurationChange={vi.fn()}
          stemType="vocals"
          onStemTypeChange={vi.fn()}
          completePreset="full"
          onCompletePresetChange={vi.fn()}
          songDuration={60}
          contextChipText="Master"
          activeSummary={{ tag: 'VOICE', value: 'Voice 1' }}
          filterDescription=""
          voices={readyVoices}
          onExecute={vi.fn()}
        />
      </QueryClientProvider>,
    );
    expect(screen.getByRole('button', { name: /Voice 1/i })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Next voices/i }));
    expect(screen.getByRole('button', { name: /Voice 7/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Voice 8/i })).toBeTruthy();
    unmountParams();

    // Static checks: direct PCM export (zero parseWav), zero WORD_FX_PRESETS .slice(0, 4), zero jargon leaks
    const exportSrc = readFileSync(resolve(__dirname, '../../src/components/daw/editor/export.tsx'), 'utf8');
    expect(exportSrc).toContain('renderPcm(');
    expect(exportSrc).not.toContain('parseWav');
    expect(exportSrc).not.toMatch(/binaural/i);

    const boardSrc = readFileSync(resolve(__dirname, '../../src/components/daw/board/board.tsx'), 'utf8');
    expect(boardSrc).not.toContain('WORD_FX_PRESETS.slice(0, 4)');

    const masterSrc = readFileSync(resolve(__dirname, '../../src/components/daw/toolbox/master.tsx'), 'utf8');
    expect(masterSrc).not.toMatch(/3D binaural/i);
    expect(masterSrc).not.toContain('Mastering Clipper');

    const spatialSrc = readFileSync(resolve(__dirname, '../../src/components/daw/toolbox/spatial.tsx'), 'utf8');
    expect(spatialSrc).not.toMatch(/3D binaural/i);
  });

  it('#265: Restores Instruments launcher icons, exact copy, Mobile 4-row stack, CSS token hygiene & AI Composer UI', () => {
    const toolboxCss = readFileSync(resolve(__dirname, '../../src/styles/daw/toolbox.css'), 'utf8');
    expect(toolboxCss).toContain('.pianoroll-empty-icon');
    expect(toolboxCss).toContain('color: var(--accent);');
    expect(toolboxCss).toContain('.sequencer-empty-icon');
    expect(toolboxCss).toContain('color: var(--amber);');
    expect(toolboxCss).toContain('.sampler-empty-icon');
    expect(toolboxCss).toContain('color: var(--secondary);');
    expect(toolboxCss).toContain('.strudel-empty-icon');
    expect(toolboxCss).toContain('color: var(--primary);');
    // Strict zero hex / rgba / raw z-index / overflow: auto|scroll hygiene
    expect(toolboxCss).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(toolboxCss).not.toMatch(/rgba\(/);
    expect(toolboxCss).not.toMatch(/z-index:\s*[0-9]+/);
    expect(toolboxCss).not.toMatch(/overflow(-[xy])?:\s*(auto|scroll)/);

    useDawStore.setState({
      tracks: [makeAudioTrack('master', 'Master', { type: 'master' })],
      selectedTrackId: 'master',
      activeWorkbenchTab: 'instruments',
    });

    // Desktop Instruments tab renders all 4 rows with exact copy and titles
    mockIsMobile = false;
    const { container: deskContainer, unmount: unmountDesk } = render(<Toolbox />);
    expect(deskContainer.querySelector('.pianoroll-empty-icon')).toBeTruthy();
    expect(deskContainer.querySelector('.sequencer-empty-icon')).toBeTruthy();
    expect(deskContainer.querySelector('.sampler-empty-icon')).toBeTruthy();
    expect(deskContainer.querySelector('.strudel-empty-icon')).toBeTruthy();
    expect(screen.getByText('KEYS')).toBeTruthy();
    expect(screen.getByText('DRUMS')).toBeTruthy();
    expect(screen.getByText('SAMPLER')).toBeTruthy();
    expect(screen.getByText('PATTERN')).toBeTruthy();
    expect(screen.getByText('Create a polyphonic synth track to compose melodies & chords with MIDI & MPE.')).toBeTruthy();
    expect(screen.getByText('Create a 16-step drum track to program kicks, snares & percussion.')).toBeTruthy();
    expect(screen.getByText('Drop audio, record voice, or chop stems into live ADSR slices.')).toBeTruthy();
    expect(screen.getByText('Create a live pattern track to write or prompt synth & drum code.')).toBeTruthy();
    expect(screen.getByRole('button', { name: /CREATE PATTERN TRACK/i })).toBeTruthy();
    unmountDesk();

    // Mobile Instruments tab ALSO renders all 5 rows (Keys, Drums, Sampler, Vocal Pitch, Code) in 1-tap stack
    mockIsMobile = true;
    const { container: mobContainer, unmount: unmountMob } = render(<Toolbox />);
    expect(mobContainer.querySelector('.wb-m-instr-stage')).toBeTruthy();
    expect(mobContainer.querySelectorAll('.wb-m-instr-stage .wb-inst-item')).toHaveLength(5);
    expect(mobContainer.querySelector('.pianoroll-empty-icon')).toBeTruthy();
    expect(mobContainer.querySelector('.sequencer-empty-icon')).toBeTruthy();
    expect(mobContainer.querySelector('.sampler-empty-icon')).toBeTruthy();
    expect(mobContainer.querySelector('.vocal-empty-icon')).toBeTruthy();
    expect(mobContainer.querySelector('.strudel-empty-icon')).toBeTruthy();
    unmountMob();

    // Code modal exposes unmistakable AI COMPOSER header + COMPOSE button + InstrumentModalTabs
    mockIsMobile = false;
    const { container: codeContainer } = render(<Strudel active />);
    fireEvent.click(codeContainer.querySelector('[data-guide="code.create"]')!);
    expect(screen.getByText('PATTERN • PATTERN')).toBeTruthy();
    expect(screen.getByText('AI COMPOSER')).toBeTruthy();
    expect(screen.getByRole('tablist', { name: 'Instrument workspace' })).toBeTruthy();
    const promptArea = screen.getByLabelText('AI Composer prompt');
    const composeBtnInitial = screen.getByRole('button', { name: /Compose pattern with AI/i });
    expect(composeBtnInitial.textContent).toContain('COMPOSE');
    expect((composeBtnInitial as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(promptArea, { target: { value: 'dark techno bassline' } });
    const composeBtnEnabled = screen.getByRole('button', { name: /Compose pattern with AI/i });
    expect((composeBtnEnabled as HTMLButtonElement).disabled).toBe(false);
  });

  it('Wave 3 Console & Modals: mounts ControlRoom, ModulateBar, Browser, Blobs 6-tool Vocal Pitch Editor + Stack Alignment & MIDI FX transforms', () => {
    const vox = makeAudioTrack('vox', 'Lead Vocal');
    const dbl = makeAudioTrack('vox-dbl', 'Vocal Double');
    useDawStore.setState({
      tracks: [makeAudioTrack('master', 'Master', { type: 'master' }), vox, dbl],
      selectedTrackId: 'vox',
    });

    // 1. ControlRoom exposes MON check modes, Headphone Cal, Talkback, LUFS/LRA/dBTP
    const { unmount: unmountCr } = render(<ControlRoom />);
    expect(screen.getByRole('region', { name: 'Control Room' })).toBeTruthy();
    expect(screen.getByRole('button', { name: /^MONO$/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /^DIM$/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /TALKBACK/i })).toBeTruthy();
    unmountCr();

    // 2. ModulateBar renders collapsible Macros 1-4 + Global LFO/ENV/S&H
    const { unmount: unmountMod } = render(<ModulateBar track={vox} />);
    const modToggle = screen.getByRole('button', { name: /^MOD$/i });
    expect(modToggle).toBeTruthy();
    fireEvent.click(modToggle);
    expect(screen.getByLabelText('Macro 1')).toBeTruthy();
    expect(screen.getByLabelText('LFO rate Hz')).toBeTruthy();
    unmountMod();

    // 3. Browser renders Presets & Find Similar Samples
    const { unmount: unmountBr } = render(<Browser mode="presets" track={vox} />);
    expect(screen.getByRole('region', { name: 'Preset Browser' })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Vocal Air & Glue/i })).toBeTruthy();
    unmountBr();

    // 4. Blobs Vocal Pitch-Blob Editor exposes all 6 tools, InstrumentModalTabs & Align Stack
    const { unmount: unmountBlobs } = render(<Blobs track={vox} />);
    fireEvent.click(screen.getByRole('button', { name: /OPEN VOCAL/i }));
    expect(screen.getByRole('tablist', { name: 'Instrument workspace' })).toBeTruthy();
    expect(screen.getByRole('button', { name: /^Pitch$/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /^Drift$/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /^Vibrato$/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /^Formant$/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /^Gain$/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /^Split Sibilant$/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Align Stack/i })).toBeTruthy();
    unmountBlobs();

    // 5. Pure zero-regex MIDI FX transforms in transform.ts
    const sampleNotes = [
      { id: 'n1', pitch: 'C#4', midi: 61, startTime: 0, duration: 1, velocity: 0.8 },
      { id: 'n2', pitch: 'E4', midi: 64, startTime: 4, duration: 1, velocity: 0.8 },
    ];
    expect(transposeNotes(sampleNotes, 12)[0].midi).toBe(73);
    expect(snapNotesToScale(sampleNotes, 0, 'major')[0].midi).toBe(60);
    expect(legatoNotes(sampleNotes)[0].duration).toBeGreaterThan(3);
    expect(humanizeNotes(sampleNotes, 0.1, 0.1)).toHaveLength(2);
    expect(buildChordGuide(0, 'major', 4)).toHaveLength(7);
  });
});
