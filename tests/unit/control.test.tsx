// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StudioControl } from '@/components/studio/control';
import { StudioLyricsModal } from '@/components/studio/lyrics';
import { isGeneratable, useStudio, type StudioController } from '@/hooks/use-studio';
import type { Voice } from '@/lib/schema';

const mocks = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  openGate: vi.fn(async () => true),
  followGenerationBatch: vi.fn(async () => true),
  generateCover: vi.fn(async () => 'https://cdn.test/cover.png'),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  toastInfo: vi.fn(),
  voices: [] as Voice[],
}));

vi.mock('sonner', () => ({
  toast: {
    success: mocks.toastSuccess,
    error: mocks.toastError,
    info: mocks.toastInfo,
  },
}));

vi.mock('@/lib/api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/client')>();
  return {
    ...actual,
    api: {
      ...actual.api,
      fetch: mocks.apiFetch,
    },
  };
});

vi.mock('@/lib/gate', () => ({
  openGate: mocks.openGate,
}));

vi.mock('@/lib/api/media', () => ({
  generateCover: mocks.generateCover,
  uploadCover: vi.fn(),
}));

vi.mock('@/lib/studio/stream', () => ({
  followGenerationBatch: mocks.followGenerationBatch,
}));

vi.mock('@/hooks/use-address', () => ({
  useSelectedUserAddress: () => ({
    userAddress: '0x1111111111111111111111111111111111111111',
    readAddress: '0x1111111111111111111111111111111111111111',
    addresses: ['0x1111111111111111111111111111111111111111'],
  }),
}));

vi.mock('@/hooks/use-options', () => ({
  useOptions: () => ({
    data: {
      generation: {
        modes: [{ id: 'turbo', label: 'FAST', credits: 2 }],
        limits: { genres: 3, production: 4, mood: 3, vocal: 4, instruments: 3 },
        instruments: [
          {
            id: 'rhythm',
            label: 'Drums & Bass',
            desc: 'Kick, kit, and low-end anchor (select 1)',
            tags: [
              { id: '808 Bass', label: '808 Bass', desc: 'Sub-heavy booming 808 kick-bass' },
              { id: 'Breakbeat Drums', label: 'Breakbeat Drums', desc: 'Chopped syncopated drum breaks' },
            ],
          },
          {
            id: 'keys',
            label: 'Keys & Synths',
            desc: 'Harmonic bed, keyboards, and synth leads (select 1)',
            tags: [
              { id: 'Piano', label: 'Piano', desc: 'Acoustic grand or upright piano' },
              { id: 'Rhodes Piano', label: 'Rhodes Piano', desc: 'Warm electric tine piano' },
            ],
          },
          {
            id: 'strings',
            label: 'Guitar & Orchestra',
            desc: 'Guitars, bowed strings, and horns (select 1)',
            tags: [
              { id: 'Acoustic Guitar', label: 'Acoustic Guitar', desc: 'Warm strummed steel-string guitar' },
              { id: 'Orchestral Strings', label: 'Orchestral Strings', desc: 'Lush bowed violin and cello ensemble' },
            ],
          },
        ],
        duration: { min: 5, max: 300, default: 120 },
        parameters: { bpm: { min: 30, max: 300, step: 1 } },
        timeSignatures: [{ id: '4', label: '4/4', desc: 'Common' }],
      },
      voices: {
        parameters: {
          pitch: { min: -12, max: 12, step: 1, default: 0 },
          resemblance: { min: 0, max: 1, step: 0.05, default: 0.7 },
        },
      },
    },
    error: null,
  }),
}));

vi.mock('@/hooks/use-albums', () => ({
  useCreatorAlbums: () => ({ data: [] }),
  createAlbumApi: vi.fn(),
  invalidateAlbumRelatedCaches: vi.fn(),
}));

vi.mock('@/hooks/use-session', () => ({
  useSession: () => ({
    refreshSession: vi.fn(async () => {}),
    refreshCredits: vi.fn(async () => {}),
  }),
}));

vi.mock('@/hooks/use-voices', () => ({
  useVoices: () => ({
    voices: mocks.voices,
    loading: false,
    error: null,
    refresh: vi.fn(async () => {}),
    remember: vi.fn((v: Voice) => v),
    remove: vi.fn(),
  }),
  voiceReady: (voice: Voice, mode: 'instant' | 'trained') =>
    mode === 'trained' ? Boolean(voice.trained_ready) : Boolean(voice.instant_ready),
}));

vi.mock('@/components/voice/create', () => ({
  Create: () => null,
}));

const readyVoice: Voice = {
  id: 'voi-ready',
  name: 'Alto Lead',
  creator: '0x1111111111111111111111111111111111111111',
  origin: 'self',
  created_at: '2026-12-10T10:00:00Z',
  sample_url: 'https://cdn.test/v.wav',
  instant_ready: true,
  trained_ready: true,
  status: 'saved',
};

const preparingVoice: Voice = {
  ...readyVoice,
  id: 'voi-pending',
  name: 'Pending Vox',
  instant_ready: false,
  trained_ready: false,
  status: 'processing',
};

function mountControl(renderLyricsModal = false) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let latest!: StudioController;

  function Harness() {
    latest = useStudio();
    return (
      <>
        <StudioControl ctrl={latest} />
        {renderLyricsModal && <StudioLyricsModal ctrl={latest} />}
      </>
    );
  }

  const view = render(
    <QueryClientProvider client={queryClient}>
      <Harness />
    </QueryClientProvider>,
  );

  return {
    getCtrl: () => latest,
    view,
  };
}

describe('Studio CONTROL gating, payload, badges, and layout controls', () => {
  beforeEach(() => {
    localStorage.clear();
    mocks.apiFetch.mockReset().mockResolvedValue({
      ok: true,
      status: 202,
      json: async () => ({
        taskId: 'task-1',
        songId: 'song-1',
        songBId: 'song-2',
        title: 'Test Track',
      }),
    });
    mocks.openGate.mockReset().mockResolvedValue(true);
    mocks.followGenerationBatch.mockReset().mockResolvedValue(true);
    mocks.generateCover.mockReset().mockResolvedValue('https://cdn.test/cover.png');
    mocks.toastSuccess.mockReset();
    mocks.toastError.mockReset();
    mocks.toastInfo.mockReset();
    mocks.voices = [readyVoice, preparingVoice];
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('enforces exact single-field and two-field gating in isGeneratable', () => {
    expect(isGeneratable({ instrumental: false, prompt: '', lyrics: '' }, 0)).toBe(false);
    expect(isGeneratable({ instrumental: false, prompt: '   ', lyrics: '' }, 0)).toBe(false);
    expect(isGeneratable({ instrumental: false, prompt: 'ab', lyrics: '' }, 0)).toBe(false);
    expect(isGeneratable({ instrumental: false, prompt: 'ab', lyrics: 'Long enough lyrics' }, 0)).toBe(false);
    expect(isGeneratable({ instrumental: false, prompt: 'ab', lyrics: '' }, 2)).toBe(false);
    expect(isGeneratable({ instrumental: true, prompt: 'ab', lyrics: '' }, 2)).toBe(false);

    expect(isGeneratable({ instrumental: false, prompt: '   ', lyrics: 'Long enough lyrics' }, 0)).toBe(true);
    expect(isGeneratable({ instrumental: false, prompt: 'Jazz trio', lyrics: '' }, 0)).toBe(true);
    expect(isGeneratable({ instrumental: false, prompt: '', lyrics: 'Verse line one' }, 0)).toBe(true);
    expect(isGeneratable({ instrumental: true, prompt: '', lyrics: 'Verse line one' }, 0)).toBe(false);
    expect(isGeneratable({ instrumental: false, prompt: '', lyrics: '' }, 1)).toBe(true);
    expect(isGeneratable({ instrumental: true, prompt: '', lyrics: '' }, 1)).toBe(true);
    expect(isGeneratable({ instrumental: true, prompt: 'Acid bassline', lyrics: '' }, 0)).toBe(true);
  });

  it('blocks short prompt + lyrics/tags and trims prompt on generate submission', async () => {
    const { getCtrl } = mountControl();

    act(() => {
      getCtrl().patch({ prompt: 'hi', lyrics: 'Full verse lyrics here', activeGenres: ['Soul'] });
    });
    expect(getCtrl().canSubmitGeneration).toBe(false);
    await act(async () => {
      await getCtrl().handleGenerate();
    });
    expect(mocks.apiFetch).not.toHaveBeenCalled();

    act(() => {
      getCtrl().patch({ prompt: '   ', lyrics: 'Full verse lyrics here' });
    });
    expect(getCtrl().canSubmitGeneration).toBe(true);
    await act(async () => {
      await getCtrl().handleGenerate();
      await Promise.resolve();
    });

    expect(mocks.apiFetch).toHaveBeenCalledTimes(1);
    const body = JSON.parse(mocks.apiFetch.mock.calls[0][1].body as string);
    expect(body.prompt).toBeUndefined();
    expect(body.lyrics).toBe('Full verse lyrics here');
    expect(body.instruments).toEqual([]);
    expect(body.stream_price).toBeUndefined();
    expect(body.license_price).toBeUndefined();
    expect(body.licenses).toBeUndefined();
  });

  it('omits voiceId and skips voice readiness errors when instrumental=true, and sends voice when vocal', async () => {
    const { getCtrl } = mountControl();

    // 1. Ready voice + instrumental=true must NOT send voice fields
    act(() => {
      getCtrl().patch({
        prompt: 'Warm upright bass and brushed snare',
        instrumental: true,
        useVoice: true,
        selectedVoiceId: readyVoice.id,
      });
    });
    await act(async () => {
      await getCtrl().handleGenerate();
      await Promise.resolve();
    });
    expect(mocks.apiFetch).toHaveBeenCalledTimes(1);
    const instBody = JSON.parse(mocks.apiFetch.mock.calls[0][1].body as string);
    expect(instBody.instrumental).toBe(true);
    expect(instBody.voiceId).toBeUndefined();
    expect(instBody.voiceMode).toBeUndefined();

    // 2. Preparing voice + instrumental=true must NOT block generation
    mocks.apiFetch.mockClear();
    act(() => {
      getCtrl().patch({
        selectedVoiceId: preparingVoice.id,
        useVoice: true,
        instrumental: true,
      });
    });
    await act(async () => {
      await getCtrl().handleGenerate();
      await Promise.resolve();
    });
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(mocks.apiFetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(mocks.apiFetch.mock.calls[0][1].body as string).voiceId).toBeUndefined();

    // 3. Vocal mode + ready voice sends voiceId & voiceMode
    mocks.apiFetch.mockClear();
    act(() => {
      getCtrl().patch({
        selectedVoiceId: readyVoice.id,
        useVoice: true,
        instrumental: false,
      });
    });
    await act(async () => {
      await getCtrl().handleGenerate();
      await Promise.resolve();
    });
    const vocalBody = JSON.parse(mocks.apiFetch.mock.calls[0][1].body as string);
    expect(vocalBody.voiceId).toBe(readyVoice.id);
    expect(vocalBody.voiceMode).toBe('trained');
  });

  it('keeps PROMPT/LYRICS labels, updates placeholders, badges, cover gating, and mini-pill classes accurately', () => {
    const { getCtrl } = mountControl();

    // Default vocal state
    expect(screen.getByText('PROMPT')).toBeTruthy();
    expect(screen.getByText('LYRICS')).toBeTruthy();
    expect(screen.getByText('OR LYRICS')).toBeTruthy();
    expect(screen.getByText('(OR PROMPT)')).toBeTruthy();
    const promptInput = screen.getByPlaceholderText('Describe style, instruments, or paste lyrics...');
    expect(promptInput).toBeTruthy();

    const coverBtn = () => screen.getByRole('button', { name: /generate cover with ai/i }) as HTMLButtonElement;
    expect(coverBtn().disabled).toBe(true);

    // Tags-only enables cover generation and flips both PROMPT and LYRICS badges to OPTIONAL
    act(() => {
      getCtrl().patch({ activeGenres: ['Funk'] });
    });
    expect(coverBtn().disabled).toBe(false);
    expect(screen.getByText('OPTIONAL', { selector: '.studio-field-group-prompt .studio-field-optional' })).toBeTruthy();
    expect(screen.getByText('(OPTIONAL)')).toBeTruthy();

    // Instrumental + Tags-only keeps PROMPT OPTIONAL and switches placeholder
    act(() => {
      getCtrl().patch({ instrumental: true });
    });
    expect(screen.getByPlaceholderText('Describe style, rhythm, soundscapes, instruments...')).toBeTruthy();
    expect(screen.getByText('OPTIONAL', { selector: '.studio-field-group-prompt .studio-field-optional' })).toBeTruthy();
    expect(screen.getByText('(MUTED)')).toBeTruthy();

    // Instrumental + stale lyrics only (no prompt, no title, no tags) disables cover button & drops configured class on pills
    act(() => {
      getCtrl().patch({
        activeGenres: [],
        lyrics: 'Hidden lyrics from before',
        selectedLanguage: 'es',
        useVoice: true,
        selectedVoiceId: readyVoice.id,
        instrumental: true,
      });
    });
    expect(coverBtn().disabled).toBe(true);
    expect(screen.getByText('REQUIRED')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Configure vocal language' }).className).not.toContain('configured');
    expect(screen.getByRole('button', { name: 'Choose voice' }).className).not.toContain('configured');

    // Instrumental + activeInstruments-only enables generation & cover while keeping MORE OPTIONS badge at 0 TAGS
    act(() => {
      getCtrl().patch({ activeInstruments: ['808 Bass'] });
    });
    expect(getCtrl().canSubmitGeneration).toBe(true);
    expect(coverBtn().disabled).toBe(false);
    expect(screen.getByText('0 TAGS')).toBeTruthy();
    expect(screen.getByText('1/3')).toBeTruthy();
  });

  it('closes advanced when switching sections on 1280x540 desktop viewports', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 540 });

    const { getCtrl } = mountControl();
    act(() => {
      getCtrl().patch({ advancedOpen: true, activeSection: 'details' });
    });

    fireEvent.click(screen.getByRole('button', { name: /more options/i }));
    expect(getCtrl().state.activeSection).toBe('params');
    expect(getCtrl().state.advancedOpen).toBe(false);
  });

  it('renders ADVANCED pills dynamically from /api/options, opens GenresModal on the clicked category, and sends instruments without pricing fields', async () => {
    const { getCtrl } = mountControl();

    expect(screen.queryByText('FINANCIALS')).toBeNull();
    const advancedToggle = screen.getByRole('button', { name: /advanced/i });
    expect(advancedToggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByText('0/3')).toBeTruthy();

    fireEvent.click(advancedToggle);
    expect(advancedToggle.getAttribute('aria-expanded')).toBe('true');
    expect(document.querySelector('[data-guide="studio.advanced"]')).not.toBeNull();

    const rhythmBtn = screen.getByRole('button', { name: /drums & bass/i });
    const keysBtn = screen.getByRole('button', { name: /keys & synths/i });
    const stringsBtn = screen.getByRole('button', { name: /guitar & orchestra/i });
    expect(rhythmBtn.textContent).toContain('NONE');
    expect(keysBtn.textContent).toContain('NONE');
    expect(stringsBtn.textContent).toContain('NONE');

    fireEvent.click(keysBtn);
    expect(getCtrl().state.activeModal).toBe('tags');
    expect(getCtrl().state.tagDimension).toBe('instruments');
    expect(getCtrl().state.tagCategory).toBe('keys');

    act(() => {
      getCtrl().patch({ activeModal: null, activeInstruments: ['808 Bass', 'Piano'] });
    });
    expect(screen.getByText('2/3')).toBeTruthy();
    expect(screen.getByText('0 TAGS')).toBeTruthy();
    expect(rhythmBtn.className).toContain('configured');
    expect(rhythmBtn.textContent).toContain('808 BASS');
    expect(keysBtn.className).toContain('configured');
    expect(keysBtn.textContent).toContain('PIANO');
    expect(stringsBtn.className).not.toContain('configured');

    await act(async () => {
      await getCtrl().handleGenerate();
      await Promise.resolve();
    });

    expect(mocks.apiFetch).toHaveBeenCalledTimes(1);
    const body = JSON.parse(mocks.apiFetch.mock.calls[0][1].body as string);
    expect(body.instruments).toEqual(['808 Bass', 'Piano']);
    expect(body.tags).toEqual(['808 Bass', 'Piano']);
    expect(body.stream_price).toBeUndefined();
    expect(body.license_price).toBeUndefined();
    expect(body.licenses).toBeUndefined();

    expect(mocks.followGenerationBatch).toHaveBeenCalledTimes(1);
    const placeholderSong = mocks.followGenerationBatch.mock.calls[0][0].batch.placeholders[0].song;
    expect(placeholderSong.instruments).toEqual(['808 Bass', 'Piano']);
    expect(placeholderSong.licenses).toBeNull();
    expect(placeholderSong.stream_price).toBeNull();
    expect(placeholderSong.license_price).toBeNull();
  });

  it('uses neutral structural syntax placeholder without neon cliché in Raw Lyrics modal', () => {
    const { getCtrl } = mountControl(true);
    act(() => {
      getCtrl().patch({ activeModal: 'lyrics', lyricsMode: 'raw' });
    });

    const rawEditor = screen.getByLabelText('Raw lyrics and tags') as HTMLTextAreaElement;
    expect(rawEditor.placeholder.toLowerCase()).not.toContain('neon');
    expect(rawEditor.placeholder).toContain('[Intro]');
    expect(rawEditor.placeholder).toContain('[Verse 1]');
    expect(rawEditor.placeholder).toContain('[Chorus]');
  });
});
