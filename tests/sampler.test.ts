// @vitest-environment jsdom
import React from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Scan } from '../src/lib/schema';
import { DEFAULT_FX, type DAWTrack } from '../src/lib/daw/types';

const mocks = vi.hoisted(() => ({
  uploadSample: vi.fn(),
  watchSampleScan: vi.fn(),
  submitSampleLicense: vi.fn(),
  decodeAudioFile: vi.fn(),
  extractPeaksFromBuffer: vi.fn(),
  encodeWavBlob: vi.fn(),
  loadClip: vi.fn(),
  stopAuditionTake: vi.fn(),
  auditionTake: vi.fn(),
  getClipAudioBuffer: vi.fn(),
  signMessage: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  toastInfo: vi.fn(),
  account: {
    address: '0x7a4E0000000000000000000000000000000091cF',
    signMessage: vi.fn(),
  },
}));

vi.mock('sonner', () => ({
  toast: {
    success: (...args: unknown[]) => mocks.toastSuccess(...args),
    error: (...args: unknown[]) => mocks.toastError(...args),
    info: (...args: unknown[]) => mocks.toastInfo(...args),
  },
}));

vi.mock('thirdweb/react', () => ({
  darkTheme: () => ({}),
  useActiveAccount: () => mocks.account,
  useActiveWallet: () => undefined,
  useAdminWallet: () => undefined,
}));

vi.mock('../src/lib/api/editing', async (original) => {
  const actual = await original<typeof import('../src/lib/api/editing')>();
  return {
    ...actual,
    uploadSample: (...args: unknown[]) => mocks.uploadSample(...args),
    watchSampleScan: (...args: unknown[]) => mocks.watchSampleScan(...args),
    submitSampleLicense: (...args: unknown[]) => mocks.submitSampleLicense(...args),
  };
});

vi.mock('../src/lib/audio/peaks', async (original) => {
  const actual = await original<typeof import('../src/lib/audio/peaks')>();
  return {
    ...actual,
    decodeAudioFile: (...args: unknown[]) => mocks.decodeAudioFile(...args),
    extractPeaksFromBuffer: (...args: unknown[]) => mocks.extractPeaksFromBuffer(...args),
    extractPeaks: vi.fn().mockResolvedValue({ mins: [], maxs: [], duration: 4.2 }),
    loadPeaks: vi.fn().mockResolvedValue({ mins: [], maxs: [], duration: 4.2 }),
  };
});

vi.mock('../src/hooks/use-address', () => ({
  useIdentity: () => ({
    userAddress: mocks.account.address,
    readAddress: mocks.account.address,
    accountId: mocks.account.address,
    signer: mocks.account,
    isReconnecting: false,
  }),
  useAddress: () => ({
    userAddress: mocks.account.address,
    readAddress: mocks.account.address,
    accountId: mocks.account.address,
    isReconnecting: false,
  }),
  useSelectedUserAddress: () => ({
    userAddress: mocks.account.address,
    readAddress: mocks.account.address,
    accountId: mocks.account.address,
    isReconnecting: false,
  }),
}));

vi.mock('../src/lib/daw/engine', () => ({
  dawEngine: {
    connectSession: vi.fn(),
    encodeWavBlob: (...args: unknown[]) => mocks.encodeWavBlob(...args),
    loadClip: (...args: unknown[]) => mocks.loadClip(...args),
    stopAuditionTake: (...args: unknown[]) => mocks.stopAuditionTake(...args),
    auditionTake: (...args: unknown[]) => mocks.auditionTake(...args),
    getClipAudioBuffer: (...args: unknown[]) => mocks.getClipAudioBuffer(...args),
    updateTrackDevices: vi.fn(),
    updateTrackMixer: vi.fn(),
    updateTrackFx: vi.fn(),
    disposeTrack: vi.fn(),
    syncTrackClips: vi.fn(),
    scheduleTrack: vi.fn(),
    init: vi.fn().mockResolvedValue(undefined),
    pauseTransport: vi.fn(),
    startTransport: vi.fn(),
  },
}));

vi.mock('../src/components/guide/owners', () => ({
  useGuideOwner: vi.fn(),
}));

import { useDawStore } from '../src/lib/daw/store';
import {
  LICENSE_SOURCES,
  Sampler,
  buildClearanceMessage,
  canBypassScan,
  formatMatchSummary,
  formatSamplerSummary,
  licenseLabel,
  resolveEventOutcome,
  resolveUploadOutcome,
  scanToCheck,
} from '../src/components/daw/toolbox/sampler';

function makeAudioBuffer(duration = 4.2): AudioBuffer {
  return {
    duration,
    numberOfChannels: 1,
    length: Math.round(duration * 100),
    sampleRate: 100,
    getChannelData: () => new Float32Array(Math.round(duration * 100)),
    copyFromChannel: () => {},
    copyToChannel: () => {},
  } as unknown as AudioBuffer;
}

function makeScan(overrides: Partial<Scan> = {}): Scan {
  return {
    id: 'scn-1234',
    kind: 'sample',
    creator: '0x7a4e0000000000000000000000000000000091cf',
    song_id: 'song-1',
    audio_hash: 'a'.repeat(64),
    audio_url: null,
    duration_sec: 4.2,
    status: 'ready',
    risk: 'match',
    allowlisted: false,
    shared_loop: false,
    score: 96,
    matches: [
      {
        kind: 'audio',
        title: 'Midnight Drive',
        artists: ['Aria Vance'],
        label: 'Starlight Records',
        released: '2024-06-01',
        score: 96,
        start: 1,
        end: 4,
        sourceStart: 44,
        sourceEnd: 47,
        segments: [{ start: 1, end: 4, sourceStart: 44, sourceEnd: 47 }],
      },
    ],
    created_at: '2026-12-07T12:00:00Z',
    completed_at: '2026-12-07T12:00:02Z',
    ...overrides,
  };
}

function renderSampler(props?: React.ComponentProps<typeof Sampler>) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    React.createElement(
      QueryClientProvider,
      { client },
      React.createElement(Sampler, { active: true, ...props }),
    ),
  );
}

describe('Flow 5 Sampler helpers', () => {
  it('bypasses copyright scan strictly for internal chops with owned persisted URLs', () => {
    expect(canBypassScan('chop', 'https://versions.rawchunks.space/stems/s1/drums.wav')).toBe(true);
    expect(canBypassScan('chop', '/api/editing/audio/stems/s1/drums.wav')).toBe(true);
    expect(canBypassScan('upload', 'https://versions.rawchunks.space/stems/s1/drums.wav')).toBe(false);
    expect(canBypassScan('mic', 'https://versions.rawchunks.space/stems/s1/drums.wav')).toBe(false);
    expect(canBypassScan('chop', null)).toBe(false);
    expect(canBypassScan('chop', '')).toBe(false);
    expect(canBypassScan('chop', '   ')).toBe(false);
    expect(canBypassScan('chop', 'blob:https://app.rawchunks.space/abc')).toBe(false);
    expect(canBypassScan('chop', 'data:audio/wav;base64,AAA')).toBe(false);
  });

  it('converts a Scan record cleanly into a Report Check payload', () => {
    const scan = makeScan({ song_id: null, duration_sec: 4.8 });
    const check = scanToCheck(scan, 'song-fallback', 'blob:local-sample');

    expect(check).toEqual({
      id: 'scn-1234',
      song_id: 'song-fallback',
      audio_url: 'blob:local-sample',
      audio_hash: 'a'.repeat(64),
      scope: 'audio',
      status: 'ready',
      risk: 'match',
      score: 96,
      matches: scan.matches,
      error: null,
      duration_ms: 4800,
      created_at: '2026-12-07T12:00:00Z',
      completed_at: '2026-12-07T12:00:02Z',
    });

    const exemptCheck = scanToCheck(makeScan({ risk: 'exempt', duration_sec: null }), 'song-1', '');
    expect(exemptCheck.risk).toBe('clear');
    expect(exemptCheck.duration_ms).toBeNull();
  });

  it('builds deterministic vendor-free clearance messages binding scanId, audioHash, source, proof filename, and timestamp', () => {
    const base = {
      scanId: 'scn-77',
      audioHash: 'b'.repeat(64),
      filename: 'receipt_2026.pdf',
      address: '0x7a4E0000000000000000000000000000000091cF',
      timestamp: '2026-12-07T20:00:00.000Z',
    };

    const msgLib = buildClearanceMessage({ ...base, source: 'splice' });
    const msgStem = buildClearanceMessage({ ...base, source: 'tracklib' });
    const msgOrig = buildClearanceMessage({ ...base, source: 'original' });

    expect(msgLib).toBe(buildClearanceMessage({ ...base, source: 'splice' }));
    expect(msgLib).toContain(base.scanId);
    expect(msgLib).toContain(base.audioHash);
    expect(msgLib).toContain(base.filename);
    expect(msgLib).toContain(base.address);
    expect(msgLib).toContain(base.timestamp);
    expect(msgLib).toContain('Sample library');
    expect(msgStem).toContain('Licensed stem');
    expect(msgOrig).toContain('Original recording');
    expect(msgLib).not.toBe(msgStem);

    const forbiddenBrands = ['splice', 'tracklib', 'loopcloud', 'acrcloud'];
    for (const msg of [msgLib, msgStem, msgOrig, buildClearanceMessage({ ...base, source: 'loopcloud' })]) {
      const lower = msg.toLowerCase();
      for (const brand of forbiddenBrands) {
        expect(lower).not.toContain(brand);
      }
    }
    for (const option of LICENSE_SOURCES) {
      expect(licenseLabel(option.value)).toBe(option.label);
      const lower = option.label.toLowerCase();
      for (const brand of forbiddenBrands) {
        expect(lower).not.toContain(brand);
      }
    }
  });

  it('resolves upload and stream outcomes across exempt, clear, caution, blocked, and error states', () => {
    expect(
      resolveUploadOutcome({ url: 'https://cdn.invalid/oneshot.wav', exempt: true }),
    ).toEqual({ action: 'import', url: 'https://cdn.invalid/oneshot.wav', exempt: true });

    expect(
      resolveUploadOutcome({
        url: 'https://cdn.invalid/clear.wav',
        scan: makeScan({ risk: 'clear', matches: [] }),
      }),
    ).toEqual({ action: 'import', url: 'https://cdn.invalid/clear.wav', exempt: false });

    const cautionScan = makeScan({ risk: 'caution', shared_loop: true });
    expect(resolveUploadOutcome({ scanId: 'scn-c', scan: cautionScan })).toEqual({
      action: 'gate',
      gate: { status: 'caution', scanId: 'scn-c', scan: cautionScan },
    });

    const blockedScan = makeScan({ risk: 'match' });
    expect(resolveUploadOutcome({ scanId: 'scn-b', scan: blockedScan })).toEqual({
      action: 'gate',
      gate: { status: 'blocked', scanId: 'scn-b', scan: blockedScan },
    });

    expect(resolveUploadOutcome({ scanId: 'scn-async' })).toEqual({
      action: 'watch',
      scanId: 'scn-async',
    });

    expect(
      resolveEventOutcome('scn-async', {
        type: 'status',
        scan: makeScan({ status: 'processing', risk: null }),
      }),
    ).toBeNull();

    expect(
      resolveEventOutcome('scn-async', {
        type: 'complete',
        url: 'https://cdn.invalid/verified.wav',
        scan: makeScan({ status: 'ready', risk: 'clear', matches: [] }),
      }),
    ).toEqual({ action: 'import', url: 'https://cdn.invalid/verified.wav', exempt: false });

    expect(
      resolveEventOutcome('scn-async', { type: 'complete', scan: cautionScan }),
    ).toEqual({
      action: 'gate',
      gate: { status: 'caution', scanId: cautionScan.id, scan: cautionScan },
    });

    expect(
      resolveEventOutcome('scn-async', { type: 'complete', scan: blockedScan }),
    ).toEqual({
      action: 'gate',
      gate: { status: 'blocked', scanId: blockedScan.id, scan: blockedScan },
    });

    const errOutcome = resolveEventOutcome('scn-async', {
      type: 'error',
      error: 'ACRCloud upstream 502 failure',
    });
    expect(errOutcome).toEqual({
      action: 'error',
      message: 'Sample verification failed.',
    });
  });

  it('formats concise match summaries and ActiveInstrumentRow summaries without vendor names', () => {
    const multi = makeScan({
      matches: [
        ...makeScan().matches,
        {
          kind: 'audio',
          title: 'Midnight Drive (Dub)',
          artists: ['Aria Vance'],
          score: 84,
          start: 1,
          end: 4,
          segments: [{ start: 1, end: 4 }],
        },
      ],
    });
    expect(formatMatchSummary(makeScan())).toBe('"Midnight Drive" — Aria Vance');
    expect(formatMatchSummary(multi)).toBe('"Midnight Drive" — Aria Vance (+1)');
    expect(formatMatchSummary(makeScan({ matches: [] }))).toBe('');

    expect(formatSamplerSummary('loop.wav', 4.2, 8, { status: 'idle' })).toBe(
      'loop.wav · 4.2s · 8 slices',
    );
    expect(formatSamplerSummary('loop.wav', 4.2, 8, { status: 'checking' })).toBe(
      'loop.wav · Checking...',
    );
    expect(
      formatSamplerSummary('loop.wav', 4.2, 8, {
        status: 'caution',
        scanId: 'scn-1',
        scan: makeScan({ risk: 'caution' }),
      }),
    ).toBe('loop.wav · License required');
    expect(
      formatSamplerSummary('loop.wav', 4.2, 8, {
        status: 'blocked',
        scanId: 'scn-1',
        scan: makeScan({ risk: 'match' }),
      }),
    ).toBe('loop.wav · Blocked');
  });
});

describe('Flow 5 Sampler DOM states & interactions', () => {
  const initialDaw = useDawStore.getInitialState();

  beforeEach(() => {
    useDawStore.setState({ ...initialDaw, songId: 'song-1', tracks: [] }, true);
    mocks.uploadSample.mockReset();
    mocks.watchSampleScan.mockReset();
    mocks.submitSampleLicense.mockReset();
    mocks.decodeAudioFile.mockReset().mockResolvedValue(makeAudioBuffer(4.2));
    mocks.extractPeaksFromBuffer.mockReset().mockReturnValue(Array(32).fill(0.5));
    mocks.encodeWavBlob.mockReset().mockReturnValue(new Blob(['wav'], { type: 'audio/wav' }));
    mocks.loadClip.mockReset().mockResolvedValue(undefined);
    mocks.stopAuditionTake.mockReset();
    mocks.auditionTake.mockReset();
    mocks.getClipAudioBuffer.mockReset();
    mocks.account.signMessage.mockReset().mockResolvedValue('0xsig-clearance');
    mocks.toastSuccess.mockReset();
    mocks.toastError.mockReset();
    mocks.toastInfo.mockReset();

    vi.stubGlobal(
      'URL',
      class extends URL {
        static createObjectURL() {
          return 'blob:sampler-test';
        }
        static revokeObjectURL() {}
      },
    );
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
  });

  afterEach(() => {
    cleanup();
    useDawStore.setState(initialDaw, true);
    vi.unstubAllGlobals();
  });

  it('reuses existing owned clip URL on internal CHOP import with zero upload or scan', async () => {
    const ownedUrl = 'https://versions.rawchunks.space/stems/song-1/drums.wav';
    const drumsTrack: DAWTrack = {
      id: 'stem-drums',
      name: 'Drums',
      type: 'stem',
      color: '#00ccff',
      clips: [{ id: 'clip-d', name: 'Drums', url: ownedUrl, startTime: 0, duration: 4.2, offset: 0 }],
      muted: false,
      solo: false,
      volume: 0.8,
      pan: 0,
      fx: DEFAULT_FX,
    };
    useDawStore.setState({ songId: 'song-1', tracks: [drumsTrack] });
    mocks.getClipAudioBuffer.mockReturnValue(makeAudioBuffer(4.2));

    const onImportComplete = vi.fn();
    renderSampler({ onImportComplete });

    fireEvent.click(screen.getByRole('button', { name: /OPEN SAMPLER/i }));
    fireEvent.click(await screen.findByRole('button', { name: 'DRM' }));

    await screen.findByRole('button', { name: /IMPORT/i });
    fireEvent.click(screen.getByRole('button', { name: /IMPORT/i }));

    await waitFor(() => expect(onImportComplete).toHaveBeenCalledTimes(1));
    expect(mocks.uploadSample).not.toHaveBeenCalled();
    expect(mocks.watchSampleScan).not.toHaveBeenCalled();
    expect(mocks.encodeWavBlob).not.toHaveBeenCalled();
    expect(mocks.loadClip).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      ownedUrl,
      0,
      0,
      4.2,
    );
  });

  it('handles caution state with single REPLACE, license proof signing, and mix-only import', async () => {
    const cautionScan = makeScan({ id: 'scn-caution', risk: 'caution', shared_loop: true });
    mocks.uploadSample.mockResolvedValue({ scanId: 'scn-caution' });
    mocks.watchSampleScan.mockImplementation(
      async (_scanId: string, _signal: AbortSignal, onEvent: (ev: unknown) => boolean) => {
        onEvent({ type: 'complete', scan: cautionScan });
      },
    );
    mocks.submitSampleLicense.mockResolvedValue({
      url: 'https://versions.rawchunks.space/samples/song-1/cleared.wav',
      scan: cautionScan,
      aiAllowed: false,
    });

    const onImportComplete = vi.fn();
    renderSampler({ onImportComplete });

    const audioInput = document.querySelector('input[accept="audio/*"]') as HTMLInputElement;
    fireEvent.change(audioInput, {
      target: { files: [new File(['loop'], 'club_loop_124.wav', { type: 'audio/wav' })] },
    });

    const importBtn = await screen.findByRole('button', { name: /IMPORT/i });
    fireEvent.click(importBtn);

    const panel = await screen.findByRole('status');
    expect(panel.className).toContain('alert-warning');
    expect(panel.className).toContain('sample-gate-panel');
    expect(panel.textContent).toContain('SHARED SAMPLE — LICENSE REQUIRED');
    expect(panel.textContent).toContain('"Midnight Drive" — Aria Vance');

    // Toolbar SLICES, REPLACE, IMPORT are hidden -> strictly 1 REPLACE button
    expect(screen.queryByRole('button', { name: /^IMPORT$/i })).toBeNull();
    expect(screen.queryByLabelText('Slice count')).toBeNull();
    expect(screen.getAllByRole('button', { name: /^REPLACE$/i })).toHaveLength(1);
    expect(document.querySelector('.sample-slices-grid')).toBeNull();
    expect(document.querySelector('.wb-sampler-adsr')).toBeNull();

    // ActiveInstrumentRow summary reflects gate status
    expect(screen.getByText('club_loop_124.wav · License required')).toBeTruthy();

    // SIGN & IMPORT stays disabled until license proof file is attached
    const signBtn = screen.getByRole('button', { name: /SIGN & IMPORT/i }) as HTMLButtonElement;
    expect(signBtn.disabled).toBe(true);

    const proofInput = screen.getByLabelText('Upload license proof') as HTMLInputElement;
    const proofFile = new File(['receipt'], 'pack_license_receipt.pdf', {
      type: 'application/pdf',
    });
    fireEvent.change(proofInput, { target: { files: [proofFile] } });

    expect(screen.getByText('pack_license_receipt.pdf')).toBeTruthy();
    expect(signBtn.disabled).toBe(false);

    fireEvent.click(signBtn);

    await waitFor(() => expect(mocks.submitSampleLicense).toHaveBeenCalledTimes(1));
    const [submittedScanId, submittedPayload] = mocks.submitSampleLicense.mock.calls[0];
    expect(submittedScanId).toBe('scn-caution');
    expect(submittedPayload.file).toBe(proofFile);
    expect(submittedPayload.address).toBe(mocks.account.address);
    expect(submittedPayload.signature).toBe('0xsig-clearance');
    expect(submittedPayload.message).toContain('scn-caution');
    expect(submittedPayload.message).toContain(cautionScan.audio_hash);
    expect(submittedPayload.message).toContain('pack_license_receipt.pdf');

    await waitFor(() => expect(onImportComplete).toHaveBeenCalledTimes(1));
  });

  it('handles blocked state with single REPLACE, clean Details Report modal, and abort on unmount', async () => {
    const blockedScan = makeScan({ id: 'scn-blocked', risk: 'match' });
    let capturedSignal: AbortSignal | null = null;
    let triggerEvent: ((ev: unknown) => void) | null = null;

    mocks.uploadSample.mockResolvedValue({ scanId: 'scn-blocked' });
    mocks.watchSampleScan.mockImplementation(
      (_scanId: string, signal: AbortSignal, onEvent: (ev: unknown) => boolean) =>
        new Promise<void>((resolveStream) => {
          capturedSignal = signal;
          signal.addEventListener('abort', () => resolveStream(), { once: true });
          triggerEvent = (ev) => {
            if (onEvent(ev)) resolveStream();
          };
        }),
    );

    const view = renderSampler();
    const audioInput = document.querySelector('input[accept="audio/*"]') as HTMLInputElement;
    fireEvent.change(audioInput, {
      target: { files: [new File(['hook'], 'classic_hook.wav', { type: 'audio/wav' })] },
    });

    const importBtn = await screen.findByRole('button', { name: /IMPORT/i });
    fireEvent.click(importBtn);

    // Inline CHECKING... mutation while scan is in flight
    await screen.findByRole('button', { name: /CHECKING\.\.\./i });
    expect(screen.getByText('classic_hook.wav · Checking...')).toBeTruthy();

    act(() => {
      triggerEvent?.({ type: 'complete', scan: blockedScan });
    });

    const alertPanel = await screen.findByRole('alert');
    expect(alertPanel.className).toContain('alert-error');
    expect(alertPanel.className).toContain('sample-gate-panel');
    expect(alertPanel.textContent).toContain('COPYRIGHTED AUDIO — CANNOT IMPORT');
    expect(alertPanel.textContent).toContain('"Midnight Drive" — Aria Vance');
    expect(screen.getAllByRole('button', { name: /^REPLACE$/i })).toHaveLength(1);
    expect(screen.getByText('classic_hook.wav · Blocked')).toBeTruthy();

    // Open DETAILS -> clean Report modal with sampleReport and zero vendor leak
    fireEvent.click(screen.getByRole('button', { name: /^DETAILS$/i }));
    await screen.findByText(
      'Automated audio reference scan only — not legal advice, rights clearance, or a guarantee against third-party claims.',
    );
    expect(document.body.textContent?.toLowerCase()).not.toContain('acrcloud');

    // Trigger another async scan and verify unmount aborts cleanly
    fireEvent.click(screen.getByRole('button', { name: /^REPLACE$/i }));
    fireEvent.change(audioInput, {
      target: { files: [new File(['loop2'], 'second.wav', { type: 'audio/wav' })] },
    });
    const importBtn2 = await screen.findByRole('button', { name: /IMPORT/i });
    fireEvent.click(importBtn2);
    await waitFor(() => expect(capturedSignal).not.toBeNull());
    expect(capturedSignal!.aborted).toBe(false);

    view.unmount();
    expect(capturedSignal!.aborted).toBe(true);
  });
});

describe('Flow 5 source hygiene & jobs.ts hardening', () => {
  it('keeps sampler.tsx free of forbidden vendor/infrastructure names in copy and identifiers', () => {
    const samplerSrc = readFileSync(
      resolve(__dirname, '../src/components/daw/toolbox/sampler.tsx'),
      'utf8',
    ).toLowerCase();

    const forbidden = [
      'acrcloud',
      'redimnet',
      'bs-roformer',
      'roformer',
      'silero',
      'spectra-aasist',
      'aasist',
      'cartesia',
      'ink-whisper',
      'elevenlabs',
      'c2pa',
      'audioseal',
      'pgvector',
      'neon',
      'lora',
      'acestep',
      'demucs',
      'valkey',
      'loopcloud',
    ];
    for (const term of forbidden) {
      expect(samplerSrc).not.toContain(term);
    }
  });

  it('removes dead refAudioUrl dispatch payload and marks arrangement check upload with purpose=check in jobs.ts', () => {
    const jobsSrc = readFileSync(
      resolve(__dirname, '../src/components/daw/editor/jobs.ts'),
      'utf8',
    );
    expect(jobsSrc).not.toContain('refAudioUrl');
    expect(jobsSrc).not.toContain('baseVoice');
    expect(jobsSrc).toContain("uploadWav(song.id, compositeAudio, 'arrangement-check.wav', 'check')");
  });
});
