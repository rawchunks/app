import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isVoice, readVoices, writeVoices } from '../src/lib/storage/catalog';
import type { Song, Voice } from '../src/lib/schema';
import { sanitizeError } from '../src/lib/api/voices';
import { resolveSigner } from '../src/lib/terms';
import { voiceAvailability, voiceProgress, voiceReady, voiceStatus, voiceUpdate } from '../src/hooks/use-voices';
import { findVoiceForSong, isVoiceEligible } from '../src/hooks/use-studio';
import {
  resolveDeckLists,
  resolveVoiceParams,
  resolveVoiceTargetTrackId,
  taskSupportsVoice,
} from '../src/components/daw/deck/params';
import {
  buildVoiceSwapPayload,
  extractTakeVoiceSwapMeta,
  filterEditingParameters,
  normalizeExtractStemTarget,
  resolveCaptureStemId,
  resolveExtractSeparatorMode,
  validateVoiceSwapSelection,
} from '../src/components/daw/editor/jobs';
import { canBypassScan } from '../src/components/daw/toolbox/sampler';
import {
  canSignAttestation,
  canStartVerification,
  canSubmitLive,
  defaultVoiceName,
  formatAttemptMessage,
  formatCountdown,
  resolveOwnedCaptureTransition,
  timerTone,
} from '../src/components/voice/create';
import { fxConfigToDevices } from '../src/lib/daw/engine/graph';
import { DEFAULT_FX, DEFAULT_SPATIAL } from '../src/lib/daw/types';

const evm = `0x${'a'.repeat(40)}`;
const other = `0x${'b'.repeat(40)}`;
const solana = 'So11111111111111111111111111111111111111112';

function voice(creator = evm): Voice {
  return {
    id: 'voice-1',
    name: 'My voice',
    creator,
    created_at: '2026-10-10T10:00:00Z',
    sample_url: 'https://fixture.invalid/sample.wav',
    instant_ready: true,
    trained_ready: false,
    status: 'training',
    availability: {
      hsvc: {
        model: 'hsvc-48k',
        status: 'training',
        progress_epoch: 24,
        total_epochs: 50,
        step: 24,
        total_steps: 50,
        progress: 48,
        adapter: {
          id: 'adapter-hsvc',
          model: 'hsvc-48k',
          status: 'training',
          progress_epoch: 24,
          total_epochs: 50,
        },
      },
    },
  };
}

describe('account-scoped voices cache', () => {
  let storage: Map<string, string>;
  beforeEach(() => {
    storage = new Map();
    vi.stubGlobal('window', {});
    vi.stubGlobal('localStorage', { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('reads the current account immediately without sharing entries with another account', () => {
    writeVoices([voice()], evm);
    expect(readVoices(evm)).toEqual([voice()]);
    expect(readVoices(other)).toBeNull();
  });

  it('matches EVM case while preserving case-sensitive Solana identities', () => {
    writeVoices([voice()], evm.toUpperCase());
    expect(readVoices(evm)).toEqual([voice()]);
    writeVoices([voice(solana)], solana);
    expect(readVoices(solana)).toEqual([voice(solana)]);
    expect(readVoices(solana.toLowerCase())).toBeNull();
    expect(isVoice(voice(solana), solana.toLowerCase())).toBe(false);
  });

  it('rejects a mixed-owner collection and prevents writing foreign voices', () => {
    storage.set(`voices:${evm}`, JSON.stringify([voice(), voice(other)]));
    expect(readVoices(evm)).toBeNull();
    writeVoices([voice(other)], evm);
    expect(storage.get(`voices:${evm}`)).toEqual(JSON.stringify([voice(), voice(other)]));
  });

  it.each([
    { ...voice(), status: 'complete' },
    { ...voice(), sample_url: 9 },
    { ...voice(), availability: undefined },
    { ...voice(), availability: { hsvc: { model: 'legacy-lora', status: 'ready' } } },
    { ...voice(), availability: { hsvc: { model: 'hsvc-48k', status: 'training', step: '3' } } },
  ])('rejects malformed voice metadata %j', invalid => {
    storage.set(`voices:${evm}`, JSON.stringify([invalid]));
    expect(readVoices(evm)).toBeNull();
  });

  it('preserves pending voices and confirmed empty lists as different cache results', () => {
    writeVoices([voice()], evm);
    expect(readVoices(evm)?.[0].availability.hsvc).toMatchObject({
      model: 'hsvc-48k',
      status: 'training',
      progress_epoch: 24,
      total_epochs: 50,
    });
    writeVoices([], evm);
    expect(readVoices(evm)).toEqual([]);
    storage.set(`voices:${evm}`, 'not json');
    expect(readVoices(evm)).toBeNull();
  });

  it('retains distinct source conditioning and readiness for voices sharing one canonical sample', () => {
    const canonical: Voice = {
      ...voice(),
      status: 'ready',
      instant_ready: true,
      trained_ready: true,
      metadata: { source: 'upload' },
      availability: {
        hsvc: {
          model: 'hsvc-48k',
          status: 'ready',
          adapter: { id: 'adapter-hsvc', model: 'hsvc-48k', status: 'ready' },
        },
      },
    };
    const source: Voice = {
      ...voice(),
      id: 'source-variant',
      name: 'Source variant',
      trained_ready: false,
      metadata: { lyrics: '[Verse]\r\nExact words', bpm: 100, keyscale: 'C major' },
      availability: {
        hsvc: { model: 'hsvc-48k', status: 'queued' },
      },
    };
    writeVoices([canonical, source], evm);
    const cached = readVoices(evm)!;
    expect(cached.map(v => v.id)).toEqual([canonical.id, source.id]);
    expect(cached[1].metadata).toEqual(source.metadata);
    expect(cached[1].sample_url).toBe(cached[0].sample_url);
    expect(voiceReady(cached[0], 'trained')).toBe(true);
    expect(voiceReady(cached[1], 'trained')).toBe(false);
    expect(voiceReady(cached[1], 'instant')).toBe(true);
    expect(voiceUpdate({ voice: cached[1] }, evm, source.id)).toEqual(cached[1]);
    expect(() => voiceUpdate({ voice: cached[0] }, evm, source.id)).toThrow('Invalid voice update');
  });
});

describe('saved voice output availability', () => {
  it('ignores stream heartbeats while retaining real errors and validating updates', () => {
    expect(voiceUpdate({}, evm, 'voice-1')).toBeNull();
    expect(voiceUpdate({ voice: voice(), status: 'training' }, evm, 'voice-1')).toEqual(voice());
    expect(() => voiceUpdate({ status: 'error', error: 'Voice lookup failed' }, evm, 'voice-1')).toThrow('Voice lookup failed');
    expect(() => voiceUpdate({ voice: voice(other) }, evm, 'voice-1')).toThrow('Invalid voice update');
  });
  it('maps hsvc.stage cleanly across PREPARING, REFINING %, FINALIZING, HD, and badge-free standard ready', () => {
    const refining = voice();
    refining.availability.hsvc.stage = 'training';
    expect(voiceReady(refining, 'instant')).toBe(true);
    expect(voiceReady(refining, 'trained')).toBe(false);
    expect(voiceAvailability(refining, 'instant')).toBe('Ready');
    expect(voiceAvailability(refining, 'trained')).toBe('Refining');
    expect(voiceStatus(refining)).toBe('Refining');
    expect(voiceProgress(refining)).toMatchObject({
      badge: 'REFINING 48%',
      tone: 'warning',
      pct: 48,
      active: true,
      epoch: 24,
      totalEpochs: 50,
    });

    const preparing: Voice = {
      ...voice(),
      availability: {
        hsvc: { model: 'hsvc-48k', status: 'training', stage: 'denoising', progress: 14 },
      },
    };
    expect(voiceProgress(preparing)).toMatchObject({
      badge: 'PREPARING',
      tone: 'warning',
      active: true,
    });

    const finalizing: Voice = {
      ...voice(),
      availability: {
        hsvc: { model: 'hsvc-48k', status: 'training', stage: 'uploading', progress: 95 },
      },
    };
    expect(voiceProgress(finalizing)).toMatchObject({
      badge: 'FINALIZING',
      tone: 'warning',
      active: true,
      pct: 95,
    });

    const hd: Voice = {
      ...voice(),
      status: 'ready',
      trained_ready: true,
      availability: {
        hsvc: {
          model: 'hsvc-48k',
          status: 'ready',
          stage: 'ready',
          adapter: { id: 'adapter-hsvc', model: 'hsvc-48k', status: 'ready' },
        },
      },
    };
    expect(voiceStatus(hd)).toBe('HD');
    expect(voiceProgress(hd)).toMatchObject({
      badge: 'HD',
      tone: 'primary',
      active: false,
      pct: 100,
    });

    // Standard ready voice has ZERO badge and stays usable even if an optional HD refinement fails
    const readyAfterFailedRefine: Voice = {
      ...voice(),
      status: 'saved',
      instant_ready: true,
      trained_ready: false,
      availability: {
        hsvc: {
          model: 'hsvc-48k',
          status: 'error',
          error: 'No audible vocals detected.',
        },
      },
    };
    expect(voiceReady(readyAfterFailedRefine, 'instant')).toBe(true);
    expect(voiceStatus(readyAfterFailedRefine)).toBe('Ready');
    expect(voiceProgress(readyAfterFailedRefine)).toMatchObject({
      badge: '',
      active: false,
    });
  });

  it('requires a ready hsvc-48k adapter for Trained and sample_url for Instant', () => {
    const saved = voice();
    saved.trained_ready = false;
    saved.availability.hsvc.status = 'ready';
    saved.availability.hsvc.adapter = { id: 'a', model: 'legacy-bad' as any, status: 'ready' };
    expect(voiceReady(saved, 'trained')).toBe(false);
    saved.availability.hsvc.adapter = undefined;
    expect(voiceReady(saved, 'trained')).toBe(false);
    saved.instant_ready = false;
    saved.sample_url = null;
    expect(voiceReady(saved, 'instant')).toBe(false);
  });

  it('retains actual errors when voice is unready and reports ready vs saved registration cleanly', () => {
    const saved = voice();
    saved.status = 'saved';
    saved.availability.hsvc.status = 'unavailable';
    expect(voiceStatus(saved)).toBe('Ready');
    expect(voiceProgress(saved).badge).toBe('');
    saved.instant_ready = false;
    saved.sample_url = null;
    expect(voiceStatus(saved)).toBe('Saved');
    saved.availability.hsvc.status = 'error';
    saved.availability.hsvc.error = 'Preparation interrupted';
    expect(voiceStatus(saved)).toBe('Error');
    expect(voiceProgress(saved).badge).toBe('ERROR');
    expect(voiceAvailability(saved, 'trained')).toBe('Error');
    expect(saved.availability.hsvc.error).toBe('Preparation interrupted');
    expect(voiceReady(saved, 'trained')).toBe(false);
  });
});

describe('DAW single Spatial mount & Flow 4b voice params', () => {
  it('never mounts a duplicate spatial device inside fxConfigToDevices', () => {
    const devices = fxConfigToDevices('track-voc', {
      ...DEFAULT_FX,
      spatial: { ...DEFAULT_SPATIAL, enabled: true, binaural: true, azimuth: 15 },
    });
    expect(devices.some((d) => d.kind === 'spatial')).toBe(false);
  });

  it('resolves DAW voice swap parameters and targets vocal stem first', () => {
    const parsed = resolveVoiceParams({
      voiceId: 'voi-1',
      voiceMode: 'trained',
      voiceBlend: 0.85,
      voicePitch: -2,
      voiceHarmony: 0,
      voiceSpace: 'wide',
    });
    expect(parsed).toMatchObject({
      voiceId: 'voi-1',
      voiceMode: 'trained',
      blend: 0.85,
      pitch: -2,
      harmony: false,
      space: 'wide',
    });
    expect(taskSupportsVoice('remix', 'guitar')).toBe(true);
    expect(taskSupportsVoice('extract', 'vocals')).toBe(false);
    expect(taskSupportsVoice('lego', 'vocals')).toBe(true);
    expect(taskSupportsVoice('lego', 'drums')).toBe(false);
    expect(
      resolveVoiceTargetTrackId(
        [
          { id: 'master', name: 'Master' } as any,
          { id: 'stm-1', name: 'Drums', stemType: 'drums' } as any,
          { id: 'stm-2', name: 'Vocals', stemType: 'vocals' } as any,
        ],
        'master',
      ),
    ).toBe('stm-2');
  });

  it('resolves Flow 4a capture stem ID cleanly without passing master, take, or local sample IDs (Defect #4)', () => {
    const tracks = [
      { id: 'master', name: 'Master', type: 'stem' } as any,
      { id: 'stm-voc-1', name: 'Vocals', type: 'stem', stemType: 'vocals' } as any,
      { id: 'sample-1', name: 'Upload', type: 'sample' } as any,
      { id: 'paste-99', name: 'Pasted', type: 'sample' } as any,
    ];
    const takes = [
      { id: 'take-master', stem_id: null, provenance: { target: 'master' } } as any,
      { id: 'take-voc', stem_id: 'stm-voc-1', provenance: { target: 'stm-voc-1' } } as any,
    ];
    expect(resolveCaptureStemId('master', tracks, takes)).toBeUndefined();
    expect(resolveCaptureStemId('take-master', tracks, takes)).toBeUndefined();
    expect(resolveCaptureStemId('take-voc', tracks, takes)).toBe('stm-voc-1');
    expect(resolveCaptureStemId('stm-voc-1', tracks, takes)).toBe('stm-voc-1');
    expect(resolveCaptureStemId('sample-1', tracks, takes)).toBeUndefined();
    expect(resolveCaptureStemId('paste-99', tracks, takes)).toBeUndefined();
  });

  it('excludes all voice* keys from generic editing.parameters spread to prevent numeric voiceHarmony leaks (Defect #5)', () => {
    const editingParams = {
      voiceHarmony: { tasks: ['remix', 'edit'] },
      voiceId: { tasks: ['remix', 'edit'] },
      voiceMode: { tasks: ['remix'] },
      voiceSpace: { tasks: ['remix'] },
      editCrossfadeSec: { tasks: ['edit'] },
      trackClasses: { tasks: ['complete'] },
    } as any;
    const filtered = filterEditingParameters(
      {
        voiceHarmony: 0,
        voiceId: '',
        voiceMode: 'instant',
        voiceSpace: 'wide',
        editCrossfadeSec: 0.08,
      },
      editingParams,
      'edit',
    );
    expect(filtered).toEqual({ editCrossfadeSec: 0.08 });
    expect('voiceHarmony' in filtered).toBe(false);
    expect('voiceId' in filtered).toBe(false);
  });

  it('consumes /api/options qualityTiers and separatorModes with backend desc fields and no hardcoded separatorModel (Defect #6)', () => {
    const lists = resolveDeckLists({
      modes: [],
      tasks: [],
      editModes: [],
      stems: [],
      duration: { min: 5, max: 300 },
      parameters: {},
      qualityTiers: [
        { id: 'fast', label: 'Fast', desc: 'Quick iteration' },
        { id: 'balanced', label: 'Balanced', desc: 'Balanced fidelity' },
        { id: 'master', label: 'Master', desc: 'Highest detail' },
      ],
      separatorModes: [
        { id: '6stem', label: '6-Stem', desc: 'Full 6-stem band split' },
        { id: 'drum_kit', label: '5-Piece Kit', desc: 'Kick, snare, toms, hi-hat, cymbals' },
        { id: 'dereverb', label: 'De-Reverb', desc: 'Dry room removal' },
        { id: 'debleed', label: 'De-Bleed', desc: 'Mic spill removal' },
      ],
    });
    expect(lists.qualityTiers.map((t) => `${t.id}:${t.desc}`)).toEqual([
      'fast:Quick iteration',
      'balanced:Balanced fidelity',
      'master:Highest detail',
    ]);
    expect(lists.separatorModes.map((s) => `${s.id}:${s.desc}`)).toEqual([
      '6stem:Full 6-stem band split',
      'drum_kit:Kick, snare, toms, hi-hat, cymbals',
      'dereverb:Dry room removal',
      'debleed:Mic spill removal',
    ]);
  });

  it('extracts voice swap flag and 3D space preset from backend provenance.parameters.resolved (Defect #7)', () => {
    expect(
      extractTakeVoiceSwapMeta({
        provenance: {
          parameters: {
            remixMode: 'voice',
            voiceSpace: 'front',
            resolved: { remixMode: 'voice', space: 'wide' },
          },
        } as any,
      }),
    ).toEqual({ isVoiceSwap: true, spacePreset: 'wide' });

    expect(
      extractTakeVoiceSwapMeta({
        provenance: {
          parameters: {
            remixMode: 'voice',
            voiceSpace: 'close',
          },
        } as any,
      }),
    ).toEqual({ isVoiceSwap: true, spacePreset: 'close' });

    expect(
      extractTakeVoiceSwapMeta({
        provenance: {
          parameters: {
            remixMode: 'style',
            voiceSpace: 'off',
            resolved: { remixMode: 'style', space: 'off' },
          },
        } as any,
      }),
    ).toEqual({ isVoiceSwap: false, spacePreset: null });
  });

  it('enforces Sampler Flow 4a bypass eligibility strictly on real persisted chop URLs (Defect #8a)', () => {
    expect(canBypassScan('chop', 'https://cdn.example.invalid/stems/vocals.wav')).toBe(true);
    expect(canBypassScan('chop', 'blob:https://app.example.invalid/1234')).toBe(false);
    expect(canBypassScan('chop', 'data:audio/wav;base64,UklGRg==')).toBe(false);
    expect(canBypassScan('chop', '')).toBe(false);
    expect(canBypassScan('chop', null)).toBe(false);
    expect(canBypassScan('upload', 'https://cdn.example.invalid/stems/vocals.wav')).toBe(false);
    expect(canBypassScan('mic', 'https://cdn.example.invalid/stems/vocals.wav')).toBe(false);
  });

  it('breaks the VoiceModal owned-capture KYC loop when backend demands verification without challenge/attestation (Defect #8b)', () => {
    expect(resolveOwnedCaptureTransition({ requiresVerification: true })).toEqual({
      action: 'fallback-verify',
    });
    expect(
      resolveOwnedCaptureTransition({
        requiresVerification: true,
        verification: { id: 'ver-1', stage: 'screening', mode: 'self' } as any,
      }),
    ).toMatchObject({ action: 'fallback-verify', verification: { id: 'ver-1' } });
    expect(
      resolveOwnedCaptureTransition({
        requiresVerification: true,
        verification: { id: 'ver-2', stage: 'challenge', mode: 'self' } as any,
        challenge: { id: 'chl-1', phrase: 'hello', expiresAt: '2026-12-09T12:00:00Z' } as any,
      }),
    ).toMatchObject({ action: 'challenge', challenge: { id: 'chl-1' } });
    expect(
      resolveOwnedCaptureTransition({
        requiresVerification: false,
        voice: voice(),
      }),
    ).toMatchObject({ action: 'promote', voice: { id: 'voice-1' } });
  });

  it('wires vibratoRate/vibratoDepth/fryCorrection dynamically from /api/options and preserves lossless capture invariant', () => {
    expect(validateVoiceSwapSelection('remix', 'voice', { voiceId: '', voiceMode: 'instant' })).toBe(
      'Select a voice profile first',
    );
    expect(
      validateVoiceSwapSelection('remix', 'voice', { voiceId: 'voice-1', voiceMode: 'instant' }),
    ).toBeNull();
    expect(
      validateVoiceSwapSelection('remix', 'voice', { voiceId: 'voice-1', voiceMode: 'trained' }),
    ).toBeNull();
    expect(
      validateVoiceSwapSelection('edit', 'style', { voiceId: 'voice-1', voiceMode: 'instant' }),
    ).toBeNull();

    // Dynamic bounds from /api/options voices.parameters.{vibratoRate,vibratoDepth,fryRepair}
    const clampedByOptions = resolveVoiceParams(
      {
        voiceId: 'voice-1',
        voiceMode: 'instant',
        vibratoRate: 9.5,
        vibratoDepth: 120,
        fryCorrection: 0.9,
      },
      {
        minActiveSec: 10,
        maxAttempts: 3,
        challengeTtlSec: 60,
        policyVersion: '2026-12',
        parameters: {
          vibratoRate: { label: 'Vibrato Rate', type: 'number', min: 0, max: 8, step: 0.5, default: 0 },
          vibratoDepth: { label: 'Vibrato Depth', type: 'number', min: 0, max: 100, step: 5, default: 0 },
          fryRepair: { label: 'Fry Repair', type: 'number', min: 0, max: 0.8, step: 0.05, default: 0 },
        },
      },
    );
    expect(clampedByOptions).toMatchObject({
      vibratoRate: 8,
      vibratoDepth: 100,
      fryCorrection: 0.8,
    });

    // End-to-end vibratoRate, vibratoDepth, and fryCorrection resolution & backend payload wiring
    const resolved = resolveVoiceParams({
      voiceId: 'voice-1',
      voiceMode: 'instant',
      voiceBlend: 0.85,
      voicePitch: 2,
      voiceHarmony: 1,
      voiceSpace: 'front',
      vibratoRate: 5.5,
      vibratoDepth: 45,
      fryCorrection: 0.65,
    });
    expect(resolved).toMatchObject({
      voiceId: 'voice-1',
      voiceMode: 'instant',
      blend: 0.85,
      pitch: 2,
      harmony: true,
      space: 'front',
      vibratoRate: 5.5,
      vibratoDepth: 45,
      fryCorrection: 0.65,
    });
    const payload = buildVoiceSwapPayload(resolved, true);
    expect(payload).toMatchObject({
      voiceId: 'voice-1',
      voiceMode: 'instant',
      voiceBlend: 0.85,
      voicePitch: 2,
      voiceHarmony: true,
      voiceSpace: 'front',
      vibratoRate: 5.5,
      vibratoDepth: 45,
      fryCorrection: 0.65,
    });

    // Lossless capture invariant: voice/create.tsx must not import lossy MediaRecorder helper
    const createSource = readFileSync(
      resolve(__dirname, '../src/components/voice/create.tsx'),
      'utf8',
    );
    expect(createSource).not.toContain('@/lib/audio/recorder');
    expect(createSource).not.toContain('MediaRecorder');
    expect(createSource).toContain('ensureMicInputConnected');
    expect(createSource).toContain('encodeWav');

    // Refine modal invariant: zero unverified file upload input
    const refineSource = readFileSync(
      resolve(__dirname, '../src/components/voice/refine.tsx'),
      'utf8',
    );
    expect(refineSource).not.toContain('type="file"');
    expect(refineSource).not.toContain('+ UPLOAD');
  });

  it('preserves All as default extract stem target, emits resolved separatorMode default, and merges options.stems ahead of solo tracks (QA1 P1)', () => {
    expect(normalizeExtractStemTarget('all')).toBe('all');
    expect(normalizeExtractStemTarget('')).toBe('all');
    expect(normalizeExtractStemTarget(undefined)).toBe('all');
    expect(normalizeExtractStemTarget('vocals')).toBe('vocals');

    expect(resolveExtractSeparatorMode({})).toBe('6stem');
    expect(
      resolveExtractSeparatorMode(
        {},
        {
          modes: [],
          tasks: [],
          editModes: [],
          stems: [],
          duration: { min: 5, max: 300 },
          parameters: {},
          separatorModes: [
            { id: 'drum_kit', label: '5-Piece Kit', desc: 'Separate drum kit pieces' },
            { id: '6stem', label: '6-Stem', desc: 'Full 6-stem' },
          ],
        },
      ),
    ).toBe('drum_kit');
    expect(resolveExtractSeparatorMode({ separatorMode: 'dereverb' })).toBe('dereverb');
    expect(resolveExtractSeparatorMode({ separatorMode: 'debleed' })).toBe('debleed');
    expect(resolveExtractSeparatorMode({ separatorMode: 'pro-vocals' })).toBe('6stem');

    const lists = resolveDeckLists({
      modes: [],
      tasks: [],
      editModes: [],
      stems: [
        { id: 'all', label: 'All' },
        { id: 'vocals', label: 'Vocals' },
        { id: 'instrumental', label: 'Instrumental' },
      ],
      tracks: [
        { id: 'vocals', label: 'Vocals' },
        { id: 'guitar', label: 'Guitar' },
      ],
      duration: { min: 5, max: 300 },
      parameters: {},
    });
    expect(lists.stemList.map((s) => s.id)).toEqual(['all', 'vocals', 'instrumental', 'guitar']);
  });
});

function song(overrides: Partial<Song & { instrumental?: boolean }> = {}): Song {
  return {
    id: 'sng-1',
    title: 'Chrome Alleyway',
    creator: evm,
    origin: 'generated',
    tags: ['synthwave'],
    public: false,
    licenses: 20,
    stream_price: 0.01,
    license_price: 5,
    url: 'https://fixture.invalid/song.wav',
    ...overrides,
  };
}

describe('Flow 4 song voice eligibility & matching', () => {
  it('allows owned generated vocal songs and explicit voice_eligible tracks', () => {
    expect(isVoiceEligible(song(), evm)).toBe(true);
    expect(isVoiceEligible(song(), evm.toUpperCase())).toBe(true);
    expect(isVoiceEligible(song({ creator: solana }), solana)).toBe(true);
    expect(isVoiceEligible(song({ creator: solana }), [evm, solana])).toBe(true);
    expect(isVoiceEligible(song({ origin: undefined, voice_eligible: true }), evm)).toBe(true);
  });

  it('rejects starter tracks, remixes, instrumentals, and non-owned tracks', () => {
    expect(isVoiceEligible(song({ origin: 'starter' }), evm)).toBe(false);
    expect(isVoiceEligible(song({ origin: 'remix' }), evm)).toBe(false);
    expect(isVoiceEligible(song({ is_remix: true }), evm)).toBe(false);
    expect(isVoiceEligible(song({ source: 'sng-parent' }), evm)).toBe(false);
    expect(isVoiceEligible(song({ voice_eligible: false }), evm)).toBe(false);
    expect(isVoiceEligible(song({ instrumental: true }), evm)).toBe(false);
    expect(isVoiceEligible(song(), other)).toBe(false);
    expect(isVoiceEligible(song({ creator: solana }), solana.toLowerCase())).toBe(false);
    expect(isVoiceEligible(song(), null)).toBe(false);
    expect(isVoiceEligible(null, evm)).toBe(false);
  });

  it('matches saved voices back to their source song cleanly', () => {
    const fromSong: Voice = {
      ...voice(),
      id: 'voi-song',
      origin: 'song',
      metadata: { source_song_id: 'sng-1' },
    };
    const uploaded: Voice = {
      ...voice(),
      id: 'voi-upload',
      origin: 'self',
      metadata: { source: 'upload' },
    };
    expect(findVoiceForSong([uploaded, fromSong], 'sng-1')?.id).toBe('voi-song');
    expect(findVoiceForSong([uploaded, fromSong], 'sng-missing')).toBeUndefined();
  });
});

describe('Flows 0-3 voice verification modal helpers & error sanitization', () => {
  it('strips vendor names, internal tokens, stack traces, and hex blobs via sanitizeError', () => {
    const fallback = 'Could not verify voice.';
    expect(sanitizeError('ACRCloud container error 500', fallback)).toBe(fallback);
    expect(sanitizeError('ReDimNet2 ONNX runtime fault', fallback)).toBe(fallback);
    expect(sanitizeError('Cartesia ink-whisper timeout', fallback)).toBe(fallback);
    expect(sanitizeError('Spectra-AASIST3 failed on BS-RoFormer output', fallback)).toBe(fallback);
    expect(sanitizeError('AudioSeal C2PA signing failed on R2 bucket', fallback)).toBe(fallback);
    expect(sanitizeError('Neon pgvector query failed', fallback)).toBe(fallback);
    expect(sanitizeError('Nemotron planner timeout', fallback)).toBe(fallback);
    expect(sanitizeError('Gemini API quota exceeded', fallback)).toBe(fallback);
    expect(sanitizeError('WCLAP host failed to instantiate CLAP plugin', fallback)).toBe(fallback);
    expect(sanitizeError('Strudel pattern engine fault', fallback)).toBe(fallback);
    expect(sanitizeError('Signalsmith stretch buffer overflow', fallback)).toBe(fallback);
    expect(sanitizeError('Loro CRDT snapshot merge error', fallback)).toBe(fallback);
    expect(sanitizeError('WASM module failed on WebGPU adapter', fallback)).toBe(fallback);
    expect(sanitizeError('MediaBunny FLACenc audio2mp3 BLAKE3 OPFS failure', fallback)).toBe(fallback);
    expect(sanitizeError('WebCodecs WebTransport MoQ MSST MiMo error', fallback)).toBe(fallback);
    expect(sanitizeError('Scribe transcript job timed out', fallback)).toBe(fallback);
    expect(sanitizeError('Error: 0x0123456789abcdef0123456789abcdef', fallback)).toBe(fallback);
    expect(sanitizeError('Line 1\nLine 2 stack trace', fallback)).toBe(fallback);
    // Word-boundary check: ordinary English words containing substrings must NOT be falsely scrubbed!
    expect(sanitizeError('Describe the vocal take before saving.', fallback)).toBe(
      'Describe the vocal take before saving.',
    );
    expect(sanitizeError('Transcribe failed for silent clip.', fallback)).toBe(
      'Transcribe failed for silent clip.',
    );
    expect(sanitizeError('Clap sample is missing from the kit.', fallback)).toBe(
      'Clap sample is missing from the kit.',
    );
    expect(sanitizeError('Matches a protected recording and cannot be cloned.', fallback)).toBe(
      'Matches a protected recording and cannot be cloned.',
    );
  });

  it('derives clean default names without regex', () => {
    expect(defaultVoiceName('demo_vocal_take.wav')).toBe('demo_vocal_take');
    expect(defaultVoiceName('my.singer.v2.flac')).toBe('my.singer.v2');
    expect(defaultVoiceName('plainname')).toBe('plainname');
    expect(defaultVoiceName('   ')).toBe('Custom voice');
  });

  it('formats challenge countdowns and urgency tones accurately', () => {
    expect(formatCountdown(58)).toBe('0:58');
    expect(formatCountdown(15)).toBe('0:15');
    expect(formatCountdown(0)).toBe('EXPIRED');
    expect(formatCountdown(-3)).toBe('EXPIRED');
    expect(timerTone(30)).toBe('');
    expect(timerTone(15)).toBe('is-warn');
    expect(timerTone(1)).toBe('is-warn');
    expect(timerTone(0)).toBe('is-expired');
  });

  it('enforces affirmative Flow 0 consent, Flow 1 submission, and Flow 3 signing gates', () => {
    expect(canStartVerification(null, false)).toBe(false);
    expect(canStartVerification('self', false)).toBe(false);
    expect(canStartVerification('self', true)).toBe(true);
    expect(canStartVerification('other', false)).toBe(true);

    const clip = { wavBlob: new Blob(['wav'], { type: 'audio/wav' }) };
    expect(canSubmitLive(null, false, false, 45)).toBe(false);
    expect(canSubmitLive(clip, true, false, 45)).toBe(false);
    expect(canSubmitLive(clip, false, true, 45)).toBe(false);
    expect(canSubmitLive(clip, false, false, 0)).toBe(false);
    expect(canSubmitLive(clip, false, false, 12)).toBe(true);

    expect(canSignAttestation(false, true, false)).toBe(false);
    expect(canSignAttestation(true, false, false)).toBe(false);
    expect(canSignAttestation(true, true, true)).toBe(false);
    expect(canSignAttestation(true, true, false)).toBe(true);
  });

  it('formats borderline and retryable fail feedback without leaking internals', () => {
    expect(formatAttemptMessage('borderline', null, 2)).toContain('2 tries left.');
    expect(formatAttemptMessage('fail', 'Words did not match.', 1)).toBe(
      'Words did not match. 1 try left.',
    );
    const leaked = formatAttemptMessage('fail', 'Cartesia STT error', 2);
    expect(leaked.toLowerCase()).not.toContain('cartesia');
    expect(leaked).toContain('2 tries left.');
  });

  it('resolves active account signer or admin wallet signer without using raw address fallback', () => {
    const signPrimary = vi.fn(async () => '0xsig1');
    const signAdmin = vi.fn(async () => '0xsig2');
    expect(
      resolveSigner(
        { address: evm, signMessage: signPrimary },
        { getAccount: () => ({ address: other, signMessage: signAdmin }) },
      )?.address,
    ).toBe(evm);
    expect(
      resolveSigner(
        { address: evm },
        { getAccount: () => ({ address: other, signMessage: signAdmin }) },
      )?.address,
    ).toBe(other);
    expect(resolveSigner({ address: evm }, null)).toBeNull();
  });
});

function walkSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkSourceFiles(full));
    } else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) {
      out.push(full);
    }
  }
  return out;
}

const STRICT_VENDOR_TERMS = [
  'acrcloud',
  'redimnet',
  'bs-roformer',
  'silero',
  'aasist',
  'cartesia',
  'ink-whisper',
  'elevenlabs',
  'c2pa',
  'audioseal',
  'pgvector',
  'acestep',
  'ace-step',
  'loopcloud',
  'valkey',
  'onnx',
  'keda',
  'hsvc',
  'applio',
  'rvc',
  'lokr',
  'swiftf0',
  'swift-f0',
  'inworld',
  'musetric',
  'embeddings',
] as const;

const UI_COPY_VENDOR_TERMS = [
  ...STRICT_VENDOR_TERMS,
  'roformer',
  'demucs',
  'thirdweb',
  'splice',
  'tracklib',
  'lora',
] as const;

const INTERNAL_CODE_LITERALS = new Set([
  'splice',
  'tracklib',
  'hsvc-48k',
  'thirdweb/create-order',
  'thirdweb/confirm-order',
]);

function isIdentChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 45
  );
}

function containsWholeTerm(haystack: string, term: string): boolean {
  let start = 0;
  while (start <= haystack.length - term.length) {
    const idx = haystack.indexOf(term, start);
    if (idx < 0) return false;
    const beforeOk = idx === 0 || !isIdentChar(haystack[idx - 1]);
    const afterIdx = idx + term.length;
    const afterOk = afterIdx >= haystack.length || !isIdentChar(haystack[afterIdx]);
    if (beforeOk && afterOk) return true;
    start = idx + 1;
  }
  return false;
}

function stripCommentsAndImports(src: string): string {
  let out = '';
  let i = 0;
  let quote: string | null = null;
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < src.length) {
        out += src[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
    }
    out += ch;
    i++;
  }

  // Drop full top-level single-line and multi-line import statements
  const lines = out.split('\n');
  const kept: string[] = [];
  let inImport = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!inImport && trimmed.startsWith('import ')) {
      inImport = !trimmed.endsWith(';');
      continue;
    }
    if (inImport) {
      if (trimmed.endsWith(';')) inImport = false;
      continue;
    }
    kept.push(line);
  }
  return kept.join('\n');
}

function extractLiteralsAndJsxText(cleanSrc: string): string[] {
  const results: string[] = [];
  let i = 0;
  while (i < cleanSrc.length) {
    const ch = cleanSrc[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      const q = ch;
      let val = '';
      i++;
      while (i < cleanSrc.length) {
        if (cleanSrc[i] === '\\' && i + 1 < cleanSrc.length) {
          val += cleanSrc[i + 1];
          i += 2;
          continue;
        }
        if (cleanSrc[i] === q) {
          i++;
          break;
        }
        val += cleanSrc[i];
        i++;
      }
      const trimmed = val.trim();
      if (
        trimmed &&
        !INTERNAL_CODE_LITERALS.has(trimmed.toLowerCase()) &&
        !trimmed.startsWith('thirdweb/')
      ) {
        results.push(trimmed);
      }
      continue;
    }
    if (ch === '>') {
      const prev = i > 0 ? cleanSrc[i - 1] : '';
      if (prev === '=' || prev === '-' || prev === ' ' || prev === '>') {
        i++;
        continue;
      }
      i++;
      if (cleanSrc[i] === '(') continue;
      let text = '';
      while (i < cleanSrc.length && cleanSrc[i] !== '<' && cleanSrc[i] !== '{' && cleanSrc[i] !== ';') {
        text += cleanSrc[i];
        i++;
      }
      const trimmed = text.trim();
      if (
        trimmed &&
        cleanSrc[i] !== ';' &&
        !trimmed.startsWith('(') &&
        !trimmed.includes('=>') &&
        !trimmed.includes('.splice(')
      ) {
        results.push(trimmed);
      }
      continue;
    }
    i++;
  }
  return results;
}

function findVendorViolations(segments: readonly string[], label: string): string[] {
  const violations: string[] = [];
  for (const seg of segments) {
    const lower = seg.toLowerCase();
    for (const vendor of UI_COPY_VENDOR_TERMS) {
      if (containsWholeTerm(lower, vendor)) {
        violations.push(`${label}: "${seg}" matched "${vendor}"`);
      }
    }
  }
  return violations;
}

describe('UI copy vendor-name guard', () => {
  it('detects vendor leaks in sample UI copy strings', () => {
    expect(
      findVendorViolations(['Powered by ACRCloud · Reference check only'], 'check.tsx'),
    ).toHaveLength(1);
    expect(
      findVendorViolations(['Verified with ReDimNet2 and Silero VAD'], 'voice.tsx'),
    ).toHaveLength(1);
    expect(
      findVendorViolations(['Reference check only, not legal advice.'], 'check.tsx'),
    ).toEqual([]);
  });

  it('contains zero forbidden vendor or internal stack names in UI copy across components and pages', () => {
    const root = resolve(import.meta.dirname, '../src');
    const files = [
      ...walkSourceFiles(join(root, 'components')),
      ...walkSourceFiles(join(root, 'pages')),
    ];
    expect(files.length).toBeGreaterThan(20);

    const violations: string[] = [];
    for (const file of files) {
      const clean = stripCommentsAndImports(readFileSync(file, 'utf8'));
      const segments = extractLiteralsAndJsxText(clean);
      violations.push(...findVendorViolations(segments, file.slice(root.length + 1)));
    }

    expect(violations).toEqual([]);
  });

  it('contains zero ML tier jargon (INSTANT/TRAINED/TRAINING/TRAIN VOICE/INST|TRN) in voice UI copy', () => {
    const root = resolve(import.meta.dirname, '../src');
    const voiceFiles = [
      join(root, 'components/voice/picker.tsx'),
      join(root, 'components/voice/create.tsx'),
      join(root, 'components/voice/refine.tsx'),
      join(root, 'components/profile/voices.tsx'),
      join(root, 'components/studio/control.tsx'),
      join(root, 'components/studio/feed.tsx'),
      join(root, 'components/studio/vibe.tsx'),
      join(root, 'components/daw/deck/deck.tsx'),
      join(root, 'components/daw/deck/params.tsx'),
      join(root, 'components/daw/board/overlays.tsx'),
      join(root, 'components/daw/toolbox/sampler.tsx'),
      join(root, 'components/daw/editor/palette.tsx'),
    ];
    const forbidden = [
      'TRAINED',
      'TRAINING',
      'TRAIN VOICE',
      'TRAIN ·',
      'INST | TRN',
      'INSTANT | TRAINED',
      'HUM / VOICE',
      'HUM / SPEAK',
    ];
    const hits: string[] = [];
    for (const file of voiceFiles) {
      const clean = stripCommentsAndImports(readFileSync(file, 'utf8'));
      const segments = extractLiteralsAndJsxText(clean);
      for (const seg of segments) {
        if (seg === 'INSTANT' || seg === 'TRN' || forbidden.some((term) => seg.includes(term))) {
          hits.push(`${file.slice(root.length + 1)}: "${seg}"`);
        }
      }
    }
    expect(hits).toEqual([]);
  });
});
