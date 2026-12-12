// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import {
  useDawStore,
  DEFAULT_SEQUENCER_VOICES,
} from '../../src/lib/daw/store';
import { isTrackSynthModified, type DAWTrack } from '../../src/lib/daw/types';
import { dawEngine } from '../../src/lib/daw/engine';
import { usePianoMusicalTyping, useDrumMusicalTyping } from '../../src/hooks/use-typing';
import { Keys } from '../../src/components/daw/toolbox/keys';
import { Drums } from '../../src/components/daw/toolbox/drums';
import { Strudel } from '../../src/components/daw/toolbox/code';
import { Sampler } from '../../src/components/daw/toolbox/sampler';

vi.mock('../../src/components/guide/owners', () => ({
  useGuideOwner: vi.fn(),
}));

vi.mock('../../src/hooks/use-session', () => ({
  useSession: () => ({
    refreshSession: vi.fn(),
    refreshCredits: vi.fn(),
  }),
}));

const DEFAULT_FX: DAWTrack['fx'] = {
  eq: { enabled: false, low: 0, mid: 0, high: 0 },
  compressor: { enabled: false, threshold: -24, ratio: 4, attack: 0.01, release: 0.2 },
  reverb: { enabled: false, decay: 2, wet: 0 },
  delay: { enabled: false, delayTime: 0.25, feedback: 0.3, wet: 0 },
  distortion: { enabled: false, drive: 0, wet: 0 },
  chorus: { enabled: false, rate: 1.5, depth: 0.4, wet: 0 },
  filter: { enabled: false, cutoff: 12000, resonance: 1, type: 'lowpass' },
  spatial: { enabled: false, azimuth: 0, elevation: 0, distance: 1 },
};

function seedProjectWithUnmodifiedDrumsStem(): void {
  useDawStore.getState().resetDaw();
  const master: DAWTrack = {
    id: 'master',
    name: 'Master',
    type: 'stem',
    color: '#00ff41',
    volume: 1,
    pan: 0,
    muted: false,
    solo: false,
    fx: DEFAULT_FX,
    clips: [],
  };
  const drumsStem: DAWTrack = {
    id: 'stem-drums',
    name: 'drums',
    type: 'stem',
    color: '#ff2a85',
    volume: 1,
    pan: 0,
    muted: false,
    solo: false,
    fx: DEFAULT_FX,
    clips: [],
    hasOriginalStem: true,
    sequencerVoices: DEFAULT_SEQUENCER_VOICES.map((v) => ({
      ...v,
      steps: [...v.steps],
      velocity: [...v.velocity],
    })),
    versions: [{ id: 'ver-empty', versionNumber: 1, number: 1, createdAt: '2026-10-09T00:00:00Z', sequencerVoices: DEFAULT_SEQUENCER_VOICES }],
  };
  useDawStore.setState({
    songId: 'song-test',
    tracks: [master, drumsStem],
    selectedTrackId: 'master',
    pendingModalTool: null,
    pendingModalTrackId: null,
  });
}

describe('Musical typing hooks stability (no infinite update loops)', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('keeps usePianoMusicalTyping at 1 render when disabled with unstable inline callbacks', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let renders = 0;

    function Probe() {
      renders += 1;
      const [baseOctave, setBaseOctave] = React.useState(3);
      const [velocity, setVelocity] = React.useState(0.85);
      const [stepCursor, setStepCursor] = React.useState(0);
      usePianoMusicalTyping({
        enabled: false,
        baseOctave,
        setBaseOctave,
        velocity,
        setVelocity,
        stepCursor,
        setStepCursor,
        maxSteps: 32,
        stepSize: 1,
        onTriggerPitch: () => {},
        recordEnabled: true,
      });
      return <div data-testid="piano-probe">{renders}</div>;
    }

    render(<Probe />);
    expect(renders).toBe(1);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('keeps useDrumMusicalTyping at 1 render when disabled with unstable inline callbacks', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let renders = 0;

    function Probe() {
      renders += 1;
      const [stepCursor, setStepCursor] = React.useState(0);
      useDrumMusicalTyping({
        enabled: false,
        stepCursor,
        setStepCursor,
        maxSteps: 16,
        recordEnabled: true,
        onTriggerVoice: () => {},
      });
      return <div data-testid="drum-probe">{renders}</div>;
    }

    render(<Probe />);
    expect(renders).toBe(1);
    expect(errorSpy).not.toHaveBeenCalled();
  });
});

describe('Standardized empty views & draft-first synth modals (no eager stemming)', () => {
  beforeEach(() => {
    vi.spyOn(dawEngine, 'playNote').mockImplementation(async () => {});
    vi.spyOn(dawEngine, 'triggerDrum').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'scheduleStrudel').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'startTransport').mockImplementation(async () => {});
    seedProjectWithUnmodifiedDrumsStem();
  });

  afterEach(() => {
    cleanup();
    useDawStore.getState().resetDaw();
    vi.restoreAllMocks();
  });

  it('renders standardized empty Keys view, opens modal without adding a track, and creates track only on first note', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { container } = render(<Keys />);

    expect(container.querySelector('.pianoroll-empty-icon')).toBeTruthy();
    expect(container.querySelector('.pianoroll-empty-desc')?.textContent).toContain(
      'Create a polyphonic synth track to compose melodies & chords with MIDI & MPE.',
    );
    expect(container.querySelector('.daw-create-label-full')?.textContent).toBe('CREATE KEYS TRACK');
    expect(container.querySelector('.daw-create-label-short')?.textContent).toBe('CREATE');

    fireEvent.click(container.querySelector('[data-guide="keys.create"]')!);
    expect(screen.getByText(/PIANO ROLL • KEYS/)).toBeTruthy();
    expect(useDawStore.getState().tracks.some((t) => t.type === 'pianoroll')).toBe(false);

    // Close without making changes -> still 0 keys tracks
    fireEvent.click(screen.getByLabelText('Close modal'));
    expect(useDawStore.getState().tracks.some((t) => t.type === 'pianoroll')).toBe(false);

    // Re-open via Board '+' store action (openSynthModal) -> still 0 keys tracks
    act(() => {
      useDawStore.getState().openSynthModal('pianoroll');
    });
    expect(screen.getByText(/PIANO ROLL • KEYS/)).toBeTruthy();
    expect(useDawStore.getState().tracks.some((t) => t.type === 'pianoroll')).toBe(false);

    // Add a real note -> materializes track with that note
    fireEvent.click(screen.getByLabelText('Add C4 at step 1'));
    const created = useDawStore.getState().tracks.find((t) => t.type === 'pianoroll');
    expect(created).toBeTruthy();
    expect(created?.pianoRollNotes?.length).toBe(1);
    expect(created?.pianoRollNotes?.[0]?.pitch).toBe('C4');
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('renders standardized empty Drums view with no mocked KICK strip even when an unmodified drums stem exists', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { container } = render(<Drums />);

    // Standardized empty card (icon + description + responsive CTA) and NO inline preview strip
    expect(container.querySelector('.sequencer-empty-icon')).toBeTruthy();
    expect(container.querySelector('.sequencer-empty-desc')?.textContent).toContain(
      'Create a 16-step drum track to program kicks, snares & percussion.',
    );
    expect(container.querySelector('.daw-create-label-full')?.textContent).toBe('CREATE DRUMS TRACK');
    expect(container.querySelector('.daw-create-label-short')?.textContent).toBe('CREATE');
    expect(container.querySelector('.daw-instrument-preview-viz')).toBeNull();

    // Open draft modal -> no sequencer track created and unmodified drums stem untouched
    fireEvent.click(container.querySelector('[data-guide="drums.create"]')!);
    expect(screen.getByText(/16-STEP DRUM MATRIX/)).toBeTruthy();
    expect(useDawStore.getState().tracks.some((t) => t.type === 'sequencer')).toBe(false);

    // Close without edits -> still empty card, no new track
    fireEvent.click(screen.getByLabelText('Close modal'));
    expect(useDawStore.getState().tracks.some((t) => t.type === 'sequencer')).toBe(false);
    expect(container.querySelector('.sequencer-empty-card')).toBeTruthy();

    // Re-open via openSynthModal and toggle a real step -> materializes drum edit
    act(() => {
      useDawStore.getState().openSynthModal('sequencer');
    });
    fireEvent.click(screen.getByLabelText('KICK step 1'));
    const drumTrack = useDawStore
      .getState()
      .tracks.find((t) => isTrackSynthModified(t) && Boolean(t.sequencerVoices?.length));
    expect(drumTrack).toBeTruthy();
    expect(drumTrack?.sequencerVoices?.[0]?.steps[0]).toBe(true);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('renders standardized empty Code view, ignores whitespace, and creates track only on non-empty code', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { container } = render(<Strudel active />);

    expect(container.querySelector('.strudel-empty-icon')).toBeTruthy();
    expect(container.querySelector('.strudel-empty-desc')?.textContent).toContain(
      'Create a live pattern track to write or prompt synth & drum code.',
    );
    expect(container.querySelector('.daw-create-label-full')?.textContent).toBe(
      'CREATE PATTERN TRACK',
    );
    expect(container.querySelector('.daw-create-label-short')?.textContent).toBe('CREATE');

    fireEvent.click(container.querySelector('[data-guide="code.create"]')!);
    expect(screen.getByText(/^PATTERN •/)).toBeTruthy();
    expect(useDawStore.getState().tracks.some((t) => t.type === 'strudel')).toBe(false);

    // Typing whitespace only must NOT create a track
    const editor = screen.getByPlaceholderText(/^\/\/ (s|stack)\(/);
    fireEvent.change(editor, { target: { value: '   \n  ' } });
    expect(useDawStore.getState().tracks.some((t) => t.type === 'strudel')).toBe(false);

    // Typing real pattern code materializes the Code track immediately
    fireEvent.change(editor, { target: { value: "s('bd*4')" } });
    const codeTrack = useDawStore.getState().tracks.find((t) => t.type === 'strudel');
    expect(codeTrack).toBeTruthy();
    expect(codeTrack?.strudelCode).toBe("s('bd*4')");
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('renders a working Play/Pause button in the open/preview modals of Drums, Keys, and Code', () => {
    const startSpy = vi.spyOn(dawEngine, 'startTransport').mockImplementation(async () => {
      useDawStore.setState({ isPlaying: true });
    });
    const pauseSpy = vi.spyOn(dawEngine, 'pauseTransport').mockImplementation(() => {
      useDawStore.setState({ isPlaying: false });
    });

    // 1. Drums modal
    const drumsRender = render(<Drums />);
    fireEvent.click(drumsRender.container.querySelector('[data-guide="drums.create"]')!);
    fireEvent.click(screen.getByLabelText('Play'));
    expect(startSpy).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByLabelText('Pause'));
    expect(pauseSpy).toHaveBeenCalledTimes(1);
    drumsRender.unmount();

    // 2. Keys modal
    const keysRender = render(<Keys />);
    fireEvent.click(keysRender.container.querySelector('[data-guide="keys.create"]')!);
    fireEvent.click(screen.getByLabelText('Play'));
    expect(startSpy).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByLabelText('Pause'));
    expect(pauseSpy).toHaveBeenCalledTimes(2);
    keysRender.unmount();

    // 3. Code modal
    const codeRender = render(<Strudel active />);
    fireEvent.click(codeRender.container.querySelector('[data-guide="code.create"]')!);
    fireEvent.click(screen.getByLabelText('Play'));
    expect(startSpy).toHaveBeenCalledTimes(3);
    fireEvent.click(screen.getByLabelText('Pause'));
    expect(pauseSpy).toHaveBeenCalledTimes(3);
    codeRender.unmount();
  });
});

describe('WIP snapshot synth hygiene', () => {
  beforeEach(() => {
    vi.spyOn(dawEngine, 'scheduleStrudel').mockImplementation(() => {});
    seedProjectWithUnmodifiedDrumsStem();
  });

  afterEach(() => {
    useDawStore.getState().resetDaw();
    vi.restoreAllMocks();
  });

  it('excludes unmodified synth tracks from buildWipSnapshot and ignores empty ghost synths on hydrate', () => {
    const emptyKeys: DAWTrack = {
      id: 'synth-keys-empty',
      name: 'Keys',
      type: 'pianoroll',
      color: '#00f0ff',
      volume: 1,
      pan: 0,
      muted: false,
      solo: false,
      fx: DEFAULT_FX,
      clips: [],
      pianoRollNotes: [],
      versions: [{ id: 'v1', versionNumber: 1, number: 1, createdAt: '2026-10-09T00:00:00Z', pianoRollNotes: [] }],
    };
    const emptyCode: DAWTrack = {
      id: 'synth-code-empty',
      name: 'Code',
      type: 'strudel',
      color: '#ffd700',
      volume: 1,
      pan: 0,
      muted: false,
      solo: false,
      fx: DEFAULT_FX,
      clips: [],
      strudelCode: '   ',
      versions: [{ id: 'v1', versionNumber: 1, number: 1, createdAt: '2026-10-09T00:00:00Z', strudelCode: '' }],
    };

    expect(isTrackSynthModified(emptyKeys)).toBe(false);
    expect(isTrackSynthModified(emptyCode)).toBe(false);
    expect(isTrackSynthModified(useDawStore.getState().tracks[1])).toBe(false);

    useDawStore.setState((s) => ({
      tracks: [...s.tracks, emptyKeys, emptyCode],
    }));

    const snap = useDawStore.getState().buildWipSnapshot();
    expect(snap.synthTracks).toHaveLength(0);

    // Even if a persisted WIP payload contains legacy ghost empty synths, hydrate skips them
    seedProjectWithUnmodifiedDrumsStem();
    useDawStore.setState((s) => ({
      tracks: s.tracks.map((t) =>
        t.id === 'stem-drums' ? { ...t, sequencerVoices: undefined, versions: undefined } : t,
      ),
    }));
    useDawStore.getState().hydrateWipSnapshot({
      synthTracks: [
        {
          id: 'stem-drums',
          name: 'drums',
          type: 'sequencer',
          color: '#ff2a85',
          volume: 1,
          pan: 0,
          muted: false,
          solo: false,
          sequencerVoices: DEFAULT_SEQUENCER_VOICES,
          versions: [{ id: 'v1', number: 1, createdAt: 1, sequencerVoices: DEFAULT_SEQUENCER_VOICES }],
        },
        {
          id: 'ghost-keys',
          name: 'Keys',
          type: 'pianoroll',
          color: '#00f0ff',
          volume: 1,
          pan: 0,
          muted: false,
          solo: false,
          pianoRollNotes: [],
        },
      ],
    });

    const hydratedTracks = useDawStore.getState().tracks;
    expect(hydratedTracks.some((t) => t.id === 'ghost-keys')).toBe(false);
    const hydratedDrums = hydratedTracks.find((t) => t.id === 'stem-drums');
    expect(hydratedDrums?.sequencerVoices).toBeUndefined();
    expect(hydratedDrums?.versions).toBeUndefined();
  });

  it('persists and hydrates populated synth tracks cleanly', () => {
    const populatedKeys: DAWTrack = {
      id: 'synth-keys-1',
      name: 'Keys',
      type: 'pianoroll',
      color: '#00f0ff',
      volume: 1,
      pan: 0,
      muted: false,
      solo: false,
      fx: DEFAULT_FX,
      clips: [],
      pianoRollNotes: [
        { id: 'n1', pitch: 'C4', midi: 60, startTime: 0, duration: 1, velocity: 0.85 },
      ],
    };
    expect(isTrackSynthModified(populatedKeys)).toBe(true);

    useDawStore.setState((s) => ({
      tracks: [...s.tracks, populatedKeys],
    }));

    const snap = useDawStore.getState().buildWipSnapshot();
    expect(snap.synthTracks).toHaveLength(1);
    expect(snap.synthTracks[0]?.id).toBe('synth-keys-1');

    seedProjectWithUnmodifiedDrumsStem();
    useDawStore.getState().hydrateWipSnapshot(snap);
    const restored = useDawStore.getState().tracks.find((t) => t.id === 'synth-keys-1');
    expect(restored?.pianoRollNotes).toHaveLength(1);
    expect(restored?.pianoRollNotes?.[0]?.pitch).toBe('C4');
  });
});

describe('Sampler atomic store selectors', () => {
  beforeEach(() => {
    seedProjectWithUnmodifiedDrumsStem();
  });

  afterEach(() => {
    cleanup();
    useDawStore.getState().resetDaw();
    vi.restoreAllMocks();
  });

  it('does not re-render Sampler when playhead advances at 60Hz', async () => {
    const { useGuideOwner } = await import('../../src/components/guide/owners');
    const guideOwnerMock = vi.mocked(useGuideOwner);
    guideOwnerMock.mockClear();

    const phases: string[] = [];
    const onRender: React.ProfilerOnRenderCallback = (_id, phase) => {
      phases.push(phase);
    };

    render(
      <React.Profiler id="sampler" onRender={onRender}>
        <Sampler active />
      </React.Profiler>,
    );

    expect(phases).toEqual(['mount']);
    expect(guideOwnerMock).toHaveBeenCalledTimes(1);

    for (let i = 1; i <= 10; i++) {
      act(() => {
        useDawStore.setState({ playhead: i * 0.016 });
      });
    }
    expect(phases).toEqual(['mount']);
    expect(guideOwnerMock).toHaveBeenCalledTimes(1);

    act(() => {
      useDawStore.setState({ isPlaying: true });
    });
    expect(phases).toEqual(['mount', 'update']);
    expect(guideOwnerMock).toHaveBeenCalledTimes(2);
  });
});
