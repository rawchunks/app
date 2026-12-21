// @vitest-environment jsdom
import React, { createRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Song, Voice } from '@/lib/schema';

const mockState = vi.hoisted(() => ({
  trainCredits: 7,
  isolateCredits: 2,
}));

vi.mock('thirdweb/react', () => ({
  useActiveAccount: () => null,
  useActiveWallet: () => null,
  useAdminWallet: () => null,
}));

vi.mock('@/hooks/use-address', () => ({
  useIdentity: () => ({ userAddress: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', readAddress: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }),
  useSelectedUserAddress: () => ({
    userAddress: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    readAddress: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    accountId: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    addresses: ['0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'],
  }),
}));

vi.mock('@/hooks/use-options', () => ({
  useOptions: () => ({
    data: {
      generation: { limits: { voiceNameMax: 80 } },
      voices: {
        minActiveSec: 10,
        maxAttempts: 3,
        challengeTtlSec: 60,
        policyVersion: '2026-12',
        instant: { credits: 0, isolateCredits: mockState.isolateCredits, minSec: 10, maxSec: 30, maxBytesMb: 25 },
        train: { credits: mockState.trainCredits, minSec: 60, recommendedSec: 300, maxSec: 900, maxClips: 10, maxBytesMb: 50 },
        parameters: {
          resemblance: { label: 'Resemblance', type: 'number', min: 0, max: 1, step: 0.05, default: 0.7 },
          pitch: { label: 'Pitch', type: 'number', min: -12, max: 12, step: 1, default: 0, auto: true },
          harmony: { label: 'Harmony', type: 'boolean', default: true },
          blend: { label: 'Blend', type: 'number', min: 0, max: 1, step: 0.05, default: 1 },
          vibratoRate: { label: 'Vibrato Rate', type: 'number', min: 0, max: 12, step: 0.5, default: 0 },
          vibratoDepth: { label: 'Vibrato Depth', type: 'number', min: 0, max: 150, step: 5, default: 0 },
          fryRepair: { label: 'Fry Repair', type: 'number', min: 0, max: 1, step: 0.05, default: 0 },
        },
      },
    },
  }),
}));

import { Picker } from '@/components/voice/picker';
import { Create, type Capture } from '@/components/voice/create';
import { Refine } from '@/components/voice/refine';
import { ParamsModal } from '@/components/daw/deck/params';

const owner = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

const standardVoice: Voice = {
  id: 'voi-std',
  name: 'Midnight Alto',
  creator: owner,
  origin: 'self',
  created_at: '2026-12-10T10:00:00Z',
  sample_url: 'https://fixture.invalid/std.wav',
  instant_ready: true,
  trained_ready: false,
  status: 'saved',
  availability: { hsvc: { model: 'hsvc-48k', status: 'unavailable' } },
};

const songOriginVoice: Voice = {
  ...standardVoice,
  id: 'voi-song',
  name: 'Cassidy Vox',
  origin: 'song',
};

const hdVoice: Voice = {
  id: 'voi-hd',
  name: 'Nova Lead',
  creator: owner,
  origin: 'self',
  created_at: '2026-12-08T10:00:00Z',
  sample_url: 'https://fixture.invalid/hd.wav',
  instant_ready: true,
  trained_ready: true,
  status: 'ready',
  availability: {
    hsvc: {
      model: 'hsvc-48k',
      status: 'ready',
      stage: 'ready',
      adapter: { id: 'adp-1', model: 'hsvc-48k', status: 'ready' },
    },
  },
};

const ownedSong: Song = {
  id: 'sng-1',
  title: 'Midnight Signal',
  creator: owner,
  origin: 'generated',
  tags: ['synthpop'],
  public: false,
  licenses: 20,
  stream_price: 0.01,
  license_price: 5,
  duration: 168,
  url: 'https://fixture.invalid/song.wav',
};

function wrap(ui: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
    () => new DOMRect(100, 100, 200, 40),
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Voice redesigned UI components (Picker, Create, Refine)', () => {
  it('Picker shows zero badge on standard ready voice, HD only on refined voice, auto-selects delivery, and gates RESEMBLANCE strictly to HD', () => {
    const anchor = createRef<HTMLButtonElement>();
    const onSelect = vi.fn();
    const onClear = vi.fn();
    const onResemblanceChange = vi.fn();

    const { rerender } = wrap(
      <>
        <button ref={anchor} type="button">VOICE</button>
        <Picker
          open
          onClose={() => {}}
          anchorRef={anchor}
          voices={[hdVoice, standardVoice]}
          selectedVoiceId={standardVoice.id}
          onSelect={onSelect}
          onClear={onClear}
          showTune
          pitch="auto"
          harmony={true}
          resemblance={0.78}
          onPitchChange={() => {}}
          onHarmonyChange={() => {}}
          onResemblanceChange={onResemblanceChange}
        />
      </>,
    );

    // Zero ML jargon anywhere in Picker
    expect(document.body.textContent).not.toMatch(/INSTANT|TRAINED|TRAINING|TRAIN ·/i);
    // DEFAULT is visually separated from MY VOICES, and CLEAR resets selection immediately
    expect(screen.getByText('No custom voice')).toBeTruthy();
    expect(screen.getByText('MY VOICES')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Clear selected voice' }));
    expect(onClear).toHaveBeenCalledTimes(1);
    // Only one HD pill rendered (for Nova Lead, not Midnight Alto)
    expect(screen.getAllByText('HD')).toHaveLength(1);
    // RESEMBLANCE MUST BE HIDDEN for non-HD voice!
    expect(screen.queryByText('RESEMBLANCE')).toBeNull();
    expect(screen.queryByLabelText('Voice resemblance')).toBeNull();

    // Clicking HD voice auto-selects 'trained' silently
    fireEvent.click(screen.getByText('Nova Lead'));
    expect(onSelect).toHaveBeenCalledWith('voi-hd', 'trained');

    // Clicking standard voice auto-selects 'instant' silently
    fireEvent.click(screen.getByText('Midnight Alto'));
    expect(onSelect).toHaveBeenCalledWith('voi-std', 'instant');

    // Re-render with HD voice selected: RESEMBLANCE is now visible
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    rerender(
      <QueryClientProvider client={client}>
        <button ref={anchor} type="button">VOICE</button>
        <Picker
          open
          onClose={() => {}}
          anchorRef={anchor}
          voices={[hdVoice, standardVoice]}
          selectedVoiceId={hdVoice.id}
          onSelect={onSelect}
          showTune
          pitch="auto"
          harmony={true}
          resemblance={0.78}
          onPitchChange={() => {}}
          onHarmonyChange={() => {}}
          onResemblanceChange={onResemblanceChange}
        />
      </QueryClientProvider>,
    );
    expect(screen.getByText('RESEMBLANCE')).toBeTruthy();
    expect(screen.getByLabelText('Voice resemblance')).toBeTruthy();
  });

  it('Refine defaults noise-clean smartly by voice.origin, reads credit price dynamically, and never exposes unverified file uploads', () => {
    const { rerender } = wrap(
      <Refine
        isOpen
        onClose={() => {}}
        voice={songOriginVoice}
        songs={[ownedSong]}
        readAddress={owner}
        rememberVoice={(v) => v}
        refreshVoices={() => {}}
      />,
    );

    // Smart noise-clean OFF for clean song stems
    const songCheckbox = screen.getByRole('checkbox');
    expect(songCheckbox.getAttribute('aria-checked')).toBe('false');
    // Dynamic credit price from /api/options (mocked to 7 CR)
    expect(screen.getByText('REFINE · 7 CR')).toBeTruthy();
    // Strictly ZERO unverified file upload input
    expect(document.querySelector('input[type="file"]')).toBeNull();
    expect(document.body.textContent).not.toMatch(/\+ UPLOAD|INSTANT|TRAINED|TRAINING/i);

    // Re-render with mic/self voice -> smart noise-clean defaults ON
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    rerender(
      <QueryClientProvider client={client}>
        <Refine
          isOpen
          onClose={() => {}}
          voice={standardVoice}
          songs={[ownedSong]}
          readAddress={owner}
          rememberVoice={(v) => v}
          refreshVoices={() => {}}
        />
      </QueryClientProvider>,
    );
    expect(screen.getByRole('checkbox').getAttribute('aria-checked')).toBe('true');

    // Enforce maxClips - existingClipCount so combined clips never exceed backend MAX_TRAINING_CLIPS (10)
    const fullClipsVoice: Voice = {
      ...standardVoice,
      id: 'voi-full',
      metadata: {
        clips: Array.from({ length: 9 }, (_, idx) => ({ url: `https://fixture.invalid/c${idx}.wav` })),
      },
    };
    rerender(
      <QueryClientProvider client={client}>
        <Refine
          isOpen
          onClose={() => {}}
          voice={fullClipsVoice}
          songs={[ownedSong]}
          readAddress={owner}
          rememberVoice={(v) => v}
          refreshVoices={() => {}}
        />
      </QueryClientProvider>,
    );
    // 1 base sample + 9 metadata clips = 10 total -> + SONGS hidden so 11th clip cannot trigger 400
    expect(screen.queryByRole('button', { name: '+ SONGS' })).toBeNull();
  });

  it('Create uses 3-step KYC stepper for uploads, single-step auto-bypass for owned songs/captures, and quotes exact isolation credits for non-vocal DAW captures', () => {
    const { unmount } = wrap(
      <Create
        isOpen
        onClose={() => {}}
        initialSource="upload"
        songs={[ownedSong]}
        readAddress={owner}
        rememberVoice={(v) => v}
        refreshVoices={() => {}}
      />,
    );

    // 3-step stepper visible on upload tab, 0 CR badge, zero 5 CR upsell / tier toggle
    expect(screen.getByRole('navigation', { name: 'Voice setup steps' })).toBeTruthy();
    expect(screen.getByText('0 CR')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/INSTANT|TRAINED|TRAINING|5 CR/i);

    // Switching to FROM SONGS activates single-step owned auto-bypass (no stepper!) at 0 CR
    fireEvent.click(screen.getByRole('tab', { name: /FROM SONGS/i }));
    expect(screen.queryByRole('navigation', { name: 'Voice setup steps' })).toBeNull();
    expect(screen.getByText('Owned Rawchunks songs verify automatically.')).toBeTruthy();
    expect(screen.getByText('SAVE VOICE · 0 CR')).toBeTruthy();
    unmount();

    // Owned DAW Capture on Master (non-vocal) quotes exact backend isolation cost from /api/options
    const masterCapture: Capture = {
      songId: ownedSong.id,
      songTitle: ownedSong.title,
      startSec: 8.5,
      endSec: 21.4,
      durationSec: 12.9,
      isOwnedGenerated: true,
    };
    const masterView = wrap(
      <Create
        isOpen
        onClose={() => {}}
        capture={masterCapture}
        readAddress={owner}
        rememberVoice={(v) => v}
        refreshVoices={() => {}}
      />,
    );
    expect(screen.queryByRole('navigation', { name: 'Voice setup steps' })).toBeNull();
    expect(screen.getByText('Owned Rawchunks songs verify automatically.')).toBeTruthy();
    expect(screen.getByText('2 CR')).toBeTruthy();
    expect(screen.getByText('SAVE VOICE · 2 CR')).toBeTruthy();
    masterView.unmount();

    // Owned DAW Capture on an already-isolated vocal stem quotes 0 CR
    const vocalStemCapture: Capture = {
      ...masterCapture,
      trackId: 'stem-vocals',
      trackName: 'vocals',
    };
    const vocalView = wrap(
      <Create
        isOpen
        onClose={() => {}}
        capture={vocalStemCapture}
        readAddress={owner}
        rememberVoice={(v) => v}
        refreshVoices={() => {}}
      />,
    );
    expect(screen.getByText('0 CR')).toBeTruthy();
    expect(screen.getByText('SAVE VOICE · 0 CR')).toBeTruthy();
    vocalView.unmount();

    // Owned DAW Capture on a non-vocal stem (e.g. drums) quotes dynamic isolation cost from /api/options
    mockState.isolateCredits = 4;
    const drumsCapture: Capture = {
      ...masterCapture,
      trackId: 'stem-drums',
      trackName: 'drums',
    };
    const drumsView = wrap(
      <Create
        isOpen
        onClose={() => {}}
        capture={drumsCapture}
        readAddress={owner}
        rememberVoice={(v) => v}
        refreshVoices={() => {}}
      />,
    );
    expect(screen.getByText('4 CR')).toBeTruthy();
    expect(screen.getByText('SAVE VOICE · 4 CR')).toBeTruthy();
    drumsView.unmount();

    // Owned DAW Capture on a lead vocal stem quotes 0 CR
    const leadView = wrap(
      <Create
        isOpen
        onClose={() => {}}
        capture={{ ...masterCapture, trackId: 'stem-lead', trackName: 'Lead' }}
        readAddress={owner}
        rememberVoice={(v) => v}
        refreshVoices={() => {}}
      />,
    );
    expect(screen.getByText('0 CR')).toBeTruthy();
    expect(screen.getByText('SAVE VOICE · 0 CR')).toBeTruthy();
    leadView.unmount();

    // Non-owned DAW Capture enters 3-step KYC at 0 CR (no isolation charge before verification)
    mockState.isolateCredits = 2;
    wrap(
      <Create
        isOpen
        onClose={() => {}}
        capture={{ ...masterCapture, isOwnedGenerated: false }}
        readAddress={owner}
        rememberVoice={(v) => v}
        refreshVoices={() => {}}
      />,
    );
    expect(screen.getByRole('navigation', { name: 'Voice setup steps' })).toBeTruthy();
    expect(screen.getByText('0 CR')).toBeTruthy();
    expect(screen.getByText('CONTINUE · 0 CR')).toBeTruthy();
  });

  it('ParamsModal binds Fry Repair and vibrato labels from /api/options and allows clearing voice in REMIX > VOICE mode', () => {
    const onParametersChange = vi.fn();
    wrap(
      <ParamsModal
        isOpen
        onClose={() => {}}
        parameters={{ voiceId: hdVoice.id, voiceMode: 'trained' }}
        onParametersChange={onParametersChange}
        task="remix"
        selectedQuality="turbo"
        onQualityChange={() => {}}
        editMode="balanced"
        onEditModeChange={() => {}}
        editStrength={0.5}
        onEditStrengthChange={() => {}}
        instrument="vocals"
        onSelectInstrument={() => {}}
        remixStrength={0.5}
        onRemixStrengthChange={() => {}}
        remixMode="voice"
        onRemixModeChange={() => {}}
        targetDuration={168}
        onTargetDurationChange={() => {}}
        stemType="vocals"
        onStemTypeChange={() => {}}
        completePreset="full"
        onCompletePresetChange={() => {}}
        songDuration={168}
        contextChipText="FULL TRACK"
        activeSummary={{ tag: 'VOICE', value: hdVoice.name, shortVal: hdVoice.name, title: hdVoice.name }}
        filterDescription=""
        voices={[hdVoice, standardVoice]}
        onExecute={() => {}}
      />,
    );

    expect(screen.getByText('FRY REPAIR 0%')).toBeTruthy();
    expect(screen.getByText('VIBRATO RATE AUTO')).toBeTruthy();
    expect(screen.getByText('VIBRATO DEPTH AUTO')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/FRY CORRECTION/i);

    // DEFAULT stays hidden in voice-swap mode, while CLEAR and active-chip toggle both clear voiceId
    expect(screen.queryByRole('button', { name: 'DEFAULT' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Clear selected voice' }));
    expect(onParametersChange).toHaveBeenLastCalledWith(expect.objectContaining({ voiceId: '' }));

    fireEvent.click(screen.getByRole('button', { name: /Nova Lead/i }));
    expect(onParametersChange).toHaveBeenLastCalledWith(expect.objectContaining({ voiceId: '' }));
  });

  it('Picker shows CLEAR when selected even with allowDefault=false (DAW REMIX > VOICE)', () => {
    const anchor = createRef<HTMLButtonElement>();
    const onClear = vi.fn();
    wrap(
      <>
        <button ref={anchor} type="button">VOICE</button>
        <Picker
          open
          onClose={() => {}}
          anchorRef={anchor}
          voices={[hdVoice, standardVoice]}
          selectedVoiceId={hdVoice.id}
          allowDefault={false}
          showTune={false}
          onSelect={() => {}}
          onClear={onClear}
        />
      </>,
    );

    expect(screen.queryByText('No custom voice')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Clear selected voice' }));
    expect(onClear).toHaveBeenCalledTimes(1);
  });
});
