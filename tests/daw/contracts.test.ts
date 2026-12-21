// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import path from 'node:path';
import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PACK_INDEX_FILE, PackfileEngine, packLockName } from '@/lib/daw/worker/opfs';
import { DawDoc } from '@/lib/daw/doc';
import { RoomSync } from '@/lib/daw/doc/sync';
import {
  buildSpecComputeWgsl,
} from '@/lib/daw/render/gpu';
import {
  buildWavePyramid,
  isWebGpuSpectrogramActive,
  registerWebGpuSpectrogram,
  resetWebGpuSpectrogramState,
} from '@/lib/daw/render/wave';
import { clearSpectrograms } from '@/lib/daw/render/gl';
import {
  buildIsolatePayload,
  buildPhase6GenerativeFields,
  encodeMidiGuideTrack,
} from '@/components/daw/editor/jobs';
import { resolveEditCredits } from '@/lib/daw/pricing';
import * as editingApi from '@/lib/api/editing';
import type { EditSubmissionPayload } from '@/lib/api/editing';
import { sanitizeUiError } from '@/lib/api/errors';
import * as dawClient from '@/lib/daw/client';
import { assistantClient, runCompanionTurn } from '@/lib/daw/client';
import { requestAssistantAudit } from '@/components/daw/deck/assistant';
import { Deck } from '@/components/daw/deck/deck';
import { resolveDeckLists } from '@/components/daw/deck/params';
import {
  exportDawProjectBytes,
  importDawProject,
} from '@/lib/daw/interchange';
import { hydrateImportedDawProject } from '@/components/daw/editor/export';
import { useDawStore } from '@/lib/daw/store';
import { DEFAULT_FX, type DAWTrack } from '@/lib/daw/types';
import {
  colorAlpha,
  readThemePalette,
  resolveLaneToken,
} from '@/lib/daw/theme';
import {
  resolveSongScaleLock,
  resolveVocalTrack,
  toggleTrackVocalTune,
} from '@/lib/daw/lyrics';
import {
  advancePianoStepCursor,
  computePianoLoopSteps,
} from '@/components/daw/toolbox/keys';
import { POLY_RATES } from '@/components/daw/toolbox/drums';
import { buildSequencerHits } from '@/lib/daw/engine/synths';
import {
  STAGE_PRESETS,
  buildStagePresetPlacements,
} from '@/components/daw/toolbox/spatial';

function createInstrumentedOpfsDir(events: string[]) {
  const files = new Map<string, Uint8Array>();

  const makeFileHandle = (name: string) => ({
    async createSyncAccessHandle() {
      let data = files.get(name) ?? new Uint8Array(0);
      return {
        getSize: () => data.byteLength,
        read: (buf: ArrayBufferView, opts?: { at?: number }) => {
          const at = opts?.at ?? 0;
          const out = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
          const slice = data.subarray(at, at + out.byteLength);
          out.set(slice);
          return slice.byteLength;
        },
        write: (buf: ArrayBufferView, opts?: { at?: number }) => {
          const at = opts?.at ?? 0;
          const src = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
          const needed = Math.max(data.byteLength, at + src.byteLength);
          if (needed > data.byteLength) {
            const grown = new Uint8Array(needed);
            grown.set(data);
            data = grown;
          }
          data.set(src, at);
          files.set(name, data);
          if (name === PACK_INDEX_FILE) {
            events.push('write:index');
          }
          return src.byteLength;
        },
        truncate: (size: number) => {
          data = data.slice(0, size);
          files.set(name, data);
          if (name.startsWith('pack-')) {
            events.push(`truncate:${name}`);
          }
        },
        flush: () => {
          if (name === PACK_INDEX_FILE) {
            events.push('flush:index');
          }
        },
        close: () => {
          files.set(name, data);
        },
      };
    },
  });

  const subDir = {
    getDirectoryHandle: async () => subDir,
    getFileHandle: async (name: string) => makeFileHandle(name),
  };

  return {
    root: {
      getDirectoryHandle: async () => subDir,
      getFileHandle: async (name: string) => makeFileHandle(name),
    },
    files,
  };
}

describe('Atomic Slice 1.2a — Contracts, Storage, Render, AI & Theme Verification', () => {
  beforeEach(() => {
    resetWebGpuSpectrogramState();
    clearSpectrograms();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    resetWebGpuSpectrogramState();
  });

  it('APP-10b: holds packLockName across compaction, flushIndexOpfs(), and broadcast() with peakOpenHandles <= 1', async () => {
    const events: string[] = [];
    const { root } = createInstrumentedOpfsDir(events);

    const prevLocks = (navigator as unknown as { locks?: unknown }).locks;
    const prevBc = (globalThis as Record<string, unknown>).BroadcastChannel;

    class MockBroadcastChannel {
      onmessage: ((e: MessageEvent) => void) | null = null;
      postMessage(msg: { type?: string }) {
        events.push(`broadcast:${msg?.type ?? 'unknown'}`);
      }
      close() {}
    }

    (globalThis as Record<string, unknown>).BroadcastChannel = MockBroadcastChannel;
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: {
        request: async (
          name: string,
          optsOrFn: unknown,
          maybeFn?: () => Promise<unknown>,
        ) => {
          const cb = typeof optsOrFn === 'function' ? (optsOrFn as () => Promise<unknown>) : maybeFn!;
          events.push(`lock:acq:${name}`);
          try {
            return await cb();
          } finally {
            events.push(`lock:rel:${name}`);
          }
        },
      },
    });

    try {
      const engine = new PackfileEngine({ getRootDirectory: async () => root as never });
      const blobA = new Uint8Array(64).fill(7);
      const blobB = new Uint8Array(64).fill(9);
      const entryA = await engine.put('clip-a', blobA, 'audio/wav');
      await engine.put('clip-b', blobB, 'audio/wav');

      const preStat = await engine.stat();
      expect(preStat.backend).toBe('opfs');

      events.length = 0;
      const deleted = await engine.delete('clip-a');
      expect(deleted).toBe(true);

      const shardLock = packLockName(entryA.packId);
      const acqIdx = events.indexOf(`lock:acq:${shardLock}`);
      const flushIdx = events.indexOf('flush:index');
      const bcIdx = events.indexOf('broadcast:delete');
      const relIdx = events.indexOf(`lock:rel:${shardLock}`);

      expect(acqIdx).toBeGreaterThanOrEqual(0);
      expect(flushIdx).toBeGreaterThan(acqIdx);
      expect(bcIdx).toBeGreaterThan(flushIdx);
      expect(relIdx).toBeGreaterThan(bcIdx);

      const stat = await engine.stat();
      expect(stat.peakOpenHandles).toBeLessThanOrEqual(1);
      engine.dispose();
    } finally {
      Object.defineProperty(navigator, 'locks', { configurable: true, value: prevLocks });
      if (prevBc === undefined) delete (globalThis as Record<string, unknown>).BroadcastChannel;
      else (globalThis as Record<string, unknown>).BroadcastChannel = prevBc;
    }
  });

  it('APP-12a: WGSL subgroup compute shader keeps every workgroupBarrier() outside non-uniform if/else branches', () => {
    const wgsl = buildSpecComputeWgsl(true);
    expect(wgsl).toContain('enable subgroups;');
    expect(wgsl).toContain('workgroupBarrier();');

    const lines = wgsl.split('\n');
    let inStageLoop = false;
    let loopDepth = 0;
    let braceDepth = 0;
    let loopBarriers = 0;

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (line.startsWith('for (var stage: u32 = 0u;')) {
        inStageLoop = true;
        loopDepth = braceDepth + 1;
      }
      if (inStageLoop && line.includes('workgroupBarrier()')) {
        expect(braceDepth).toBe(loopDepth);
        loopBarriers += 1;
      }
      for (let i = 0; i < line.length; i++) {
        if (line[i] === '{') braceDepth += 1;
        else if (line[i] === '}') braceDepth -= 1;
      }
      if (inStageLoop && braceDepth < loopDepth) {
        inStageLoop = false;
      }
    }

    expect(loopBarriers).toBe(2);
  });

  it('APP-12a: WebGPU spectrogram activity guards buildWavePyramid against running eager CPU STFT', async () => {
    const samples = new Float32Array(2048);
    for (let i = 0; i < samples.length; i++) samples[i] = Math.sin(i * 0.1);

    registerWebGpuSpectrogram(true);
    expect(isWebGpuSpectrogramActive()).toBe(true);
    const gpuPyr = buildWavePyramid('gpu-guarded-clip', samples, undefined, 1.0, 48000);
    await new Promise((r) => setTimeout(r, 25));
    expect(gpuPyr.spectrogram).toBeUndefined();

    registerWebGpuSpectrogram(false);
    expect(isWebGpuSpectrogramActive()).toBe(false);
    const cpuPyr = buildWavePyramid('cpu-active-clip', samples, undefined, 1.0, 48000);
    await new Promise((r) => setTimeout(r, 40));
    expect(cpuPyr.spectrogram).toBeDefined();
    expect(cpuPyr.spectrogram!.frames).toBeGreaterThan(0);
  });

  it('APP-12a: WebTransport viewer snapshot bootstrap hydrates LoroDoc via snapshot endpoint without starvation', async () => {
    const editorDoc = new DawDoc('editor-peer');
    editorDoc.setMap('meta', 'songId', 'song-wt-1', false);
    editorDoc.setMap('meta', 'bpm', 138, false);
    editorDoc.setMap('meta', 'duration', 48, false);
    const snapshotB64 = editorDoc.exportLoroSnapshotBase64();

    const viewerDoc = new DawDoc('viewer-peer');
    const sync = new RoomSync(viewerDoc);

    const fetchedCalls: Array<{ url: string; ticket: string | null }> = [];
    const mockFetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      fetchedCalls.push({ url, ticket: headers.get('x-room-ticket') });
      return new Response(
        JSON.stringify({ songId: 'song-wt-1', snapshotB64, seq: 7 }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    // Set direct connect config matching WebTransport viewer session and trigger bootstrapViewerSnapshot
    (sync as unknown as { lastConnectConfig: Record<string, unknown>; connectGen: number }).lastConnectConfig = {
      wsUrl: 'wss://api.example.com/api/rooms/song-wt-1/ws',
      moqUrl: 'https://moq.example.com',
      ticket: 'signed-viewer-ticket',
      role: 'viewer',
      songId: 'song-wt-1',
      snapshotUrl: '/api/rooms/song-wt-1/snapshot',
      apiBase: 'https://api.example.com',
      fetchImpl: mockFetch,
      preferWebTransport: true,
      webTransportTimeoutMs: 4500,
      reconnectBaseMs: 1000,
      reconnectMaxMs: 30000,
    };
    const gen = (sync as unknown as { connectGen: number }).connectGen;

    const ok = await (
      sync as unknown as { bootstrapViewerSnapshot: (g: number, r: string) => Promise<boolean> }
    ).bootstrapViewerSnapshot(gen, 'viewer-join');

    expect(ok).toBe(true);
    expect(fetchedCalls).toHaveLength(1);
    expect(fetchedCalls[0].url).toBe('https://api.example.com/api/rooms/song-wt-1/snapshot');
    expect(fetchedCalls[0].ticket).toBe('signed-viewer-ticket');
    expect(viewerDoc.getMap<number>('meta', 'bpm')).toBe(138);
    expect(viewerDoc.getMap<string>('meta', 'songId')).toBe('song-wt-1');
    sync.disconnect();
  });

  it('APP-11b / Slice 1.2b: aligns MIDI guide schema, mimoPasses 1..3, purges retired latent/legacy agent routes, locks Takes 1x/2x & balanced pricing', async () => {
    const keysTrack: DAWTrack = {
      id: 'keys-1',
      name: 'Keys',
      type: 'pianoroll',
      color: 'var(--stem-keys)',
      volume: 1,
      pan: 0,
      muted: false,
      solo: false,
      fx: DEFAULT_FX,
      clips: [],
      pianoRollNotes: [
        { id: 'n1', pitch: 'C4', midi: 60, startTime: 0, duration: 4, velocity: 0.8 },
      ],
    };

    const encoded = encodeMidiGuideTrack(keysTrack, 120);
    expect(encoded).not.toBeNull();
    expect(encoded!.midiEvents[0]).toMatchObject({
      pitch: 60,
      startSec: 0,
      endSec: 0.5,
      velocity: 102,
      channel: 0,
      trackRole: 'Keys',
    });
    expect('midi' in encoded!.midiEvents[0]).toBe(false);
    expect('durationSec' in encoded!.midiEvents[0]).toBe(false);

    // Aligns mimoPasses 1..3 matching backend/editing/schema.ts
    const payload3 = buildIsolatePayload('song-1', '0xabc1234567', { stemType: 'all', mimoPasses: 3 });
    expect(payload3.mimoPasses).toBe(3);

    // Compile-time check for EditSubmissionPayload contract alignment
    const sub: EditSubmissionPayload = {
      songId: 'song-1',
      mimoPasses: 3,
      separatorMode: '6stem',
      sourceRepaintLatents: 'https://cdn.example.com/versions/latents.pt',
      midiEvents: [{ pitch: 60, startSec: 0, endSec: 0.5, velocity: 100 }],
      sections: [{ label: 'Chorus', startBar: 8, endBar: 16 }],
    };
    expect(sub.mimoPasses).toBe(3);

    // sourceRepaintLatents forwarding + protocol guard & batchSize strictly clamped to 1..2
    const genFields = buildPhase6GenerativeFields({
      sourceRepaintLatents: 'https://cdn.example.com/versions/repaint.bin',
      batchSize: 4,
    });
    expect(genFields.sourceRepaintLatents).toBe('https://cdn.example.com/versions/repaint.bin');
    expect(genFields.batchSize).toBe(2);
    const badFields = buildPhase6GenerativeFields({
      sourceRepaintLatents: '/tmp/checkpoints/local.safetensors',
    });
    expect(badFields.sourceRepaintLatents).toBeUndefined();

    // Deleted latent helpers & retired agent exports MUST NOT exist
    expect(Object.keys(editingApi).some((k) => k.toLowerCase().includes('latent'))).toBe(false);
    expect(Object.keys(dawClient).some((k) => k.toLowerCase().includes('latent'))).toBe(false);
    expect(Object.keys(dawClient).some((k) => k.toLowerCase().includes('studio'))).toBe(false);
    expect(Object.keys(dawClient)).toEqual(
      expect.arrayContaining(['editingClient', 'assistantClient', 'mixClient', 'runCompanionTurn']),
    );

    // All Editor Assistant & Companion endpoints strictly hit /api/editor/*
    const calledUrls: string[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const endpoint = String(input);
      calledUrls.push(endpoint);
      if (endpoint.includes('/api/editor/prompts')) {
        return new Response(JSON.stringify({ prompts: ['De-ess vocals'] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (endpoint.includes('/api/editor/assistant/audit')) {
        return new Response(
          JSON.stringify({
            turnId: 'turn-1',
            passed: true,
            mixTranslationScore: 95,
            checks: {
              pumping: { detected: false, probability: 0.05, confidence: 0.9 },
              sibilance_harshness: { detected: false, probability: 0.05, confidence: 0.9 },
              phase_comb: { detected: false, probability: 0.05, confidence: 0.9 },
              headroom_clip: { detected: false, probability: 0.05, confidence: 0.9 },
            },
            refinementSuggested: null,
            latencyMs: 120,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (endpoint.includes('/api/editor/assistant')) {
        return new Response(JSON.stringify({ summary: 'Balanced mix', operations: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (endpoint.includes('/api/editor/companion')) {
        return new Response(JSON.stringify({ reply: 'Ready', actions: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ error: 'unexpected endpoint' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    try {
      const promptsRes = await assistantClient.prompts(['vocals'], -14);
      expect(promptsRes.prompts).toEqual(['De-ess vocals']);
      const turnRes = await assistantClient.turn({ prompt: 'Tighten bass' });
      expect(turnRes.summary).toBe('Balanced mix');
      const auditRes = await requestAssistantAudit({
        turnId: 'turn-1',
        songId: 'song-1',
        previewAudioB64: 'UklGRg==',
        plan: {
          id: 'p1',
          title: 'Plan',
          rationale: 'Balanced',
          loudnessMatch: { targetLufs: -14, measuredLufs: -14, compensationDb: 0, deltaLufs: 0 },
          operations: [],
        },
        operations: [],
      });
      expect(auditRes.passed).toBe(true);
      const companionRes = await runCompanionTurn({
        songId: 'song-1',
        prompt: 'Mute drums',
        sessionDurationSec: 5,
      });
      expect(companionRes.reply).toBe('Ready');

      expect(calledUrls.every((u) => u.includes('/api/editor/'))).toBe(true);
      expect(calledUrls[0]).toContain('/api/editor/prompts');
      expect(calledUrls[1]).toContain('/api/editor/assistant');
      expect(calledUrls[2]).toContain('/api/editor/assistant/audit');
      expect(calledUrls[3]).toContain('/api/editor/companion');
    } finally {
      globalThis.fetch = origFetch;
    }

    // Editor Takes locked strictly to 1x and 2x ONLY + scaled Fast/Balanced/Master & Isolate 2/3 CR pricing
    const editingOpts = {
      modes: [
        { id: 'base', label: 'Flexible' },
        { id: 'sft', label: 'Detailed' },
        { id: 'turbo', label: 'Fast' },
      ],
      tasks: [
        { id: 'edit', label: 'Edit', credits: 2, modes: ['base', 'sft', 'turbo'], description: 'Edit section' },
        { id: 'extract', label: 'Extract', credits: 2, modes: ['base', 'sft'], description: 'Extract stems' },
      ],
      tiers: {
        fast: { model: 'turbo', steps: 8, credits: 2 },
        balanced: { model: 'base', steps: 40, credits: 3 },
        master: { model: 'sft', steps: 50, credits: 4 },
      },
      separatorModes: [
        { id: '6stem' as const, label: '6-Stem', desc: 'Full 6-stem split', credits: 3 },
        { id: 'drum_kit' as const, label: '5-Piece Kit', desc: 'Drum kit separation', credits: 3 },
        { id: 'dereverb' as const, label: 'De-Reverb', desc: 'Dry room removal', credits: 2 },
        { id: 'debleed' as const, label: 'De-Bleed', desc: 'Mic spill removal', credits: 2 },
      ],
      qualityTiers: [
        { id: 'fast' as const, label: 'Fast', desc: 'Rapid iteration pass' },
        { id: 'balanced' as const, label: 'Balanced', desc: 'Balanced expressive fidelity' },
        { id: 'master' as const, label: 'Master', desc: 'Maximum detail lossless output' },
      ],
      takes: { min: 1, max: 4, default: 1 },
      editModes: [],
      stems: [],
      duration: { min: 5, max: 300 },
      parameters: {},
    };
    const deckLists = resolveDeckLists(editingOpts);
    expect(deckLists.takeCounts).toEqual([1, 2]);
    expect(resolveEditCredits({ options: editingOpts, task: 'edit', qualityTier: 'fast', selectedQuality: 'turbo', takesCount: 1 })).toBe(2);
    expect(resolveEditCredits({ options: editingOpts, task: 'edit', qualityTier: 'fast', selectedQuality: 'turbo', takesCount: 2 })).toBe(4);
    expect(resolveEditCredits({ options: editingOpts, task: 'edit', qualityTier: 'fast', selectedQuality: 'turbo', takesCount: 4 })).toBe(4);
    expect(resolveEditCredits({ options: editingOpts, task: 'edit', qualityTier: 'balanced', selectedQuality: 'base', takesCount: 1 })).toBe(3);
    expect(resolveEditCredits({ options: editingOpts, task: 'edit', qualityTier: 'balanced', selectedQuality: 'base', takesCount: 2 })).toBe(6);
    expect(resolveEditCredits({ options: editingOpts, task: 'edit', qualityTier: 'master', selectedQuality: 'sft', takesCount: 1 })).toBe(4);
    expect(resolveEditCredits({ options: editingOpts, task: 'edit', qualityTier: 'master', selectedQuality: 'sft', takesCount: 2 })).toBe(8);
    expect(resolveEditCredits({ options: editingOpts, task: 'extract', stemType: 'vocals', parameters: { isolateMode: 'single' }, takesCount: 2 })).toBe(2);
    expect(resolveEditCredits({ options: editingOpts, task: 'extract', parameters: { isolateMode: '6stem', separatorMode: '6stem' }, takesCount: 2 })).toBe(3);
    expect(resolveEditCredits({ options: editingOpts, task: 'extract', parameters: { isolateMode: '6stem', separatorMode: 'drum_kit' }, takesCount: 2 })).toBe(3);
    expect(resolveEditCredits({ options: editingOpts, task: 'extract', parameters: { isolateMode: '6stem', separatorMode: 'dereverb' }, takesCount: 2 })).toBe(2);
    expect(resolveEditCredits({ options: editingOpts, task: 'extract', parameters: { isolateMode: '6stem', separatorMode: 'debleed' }, takesCount: 2 })).toBe(2);
    expect(resolveEditCredits({ options: editingOpts, task: 'extract', stemType: 'brass', parameters: { isolateMode: 'single', qualityTier: 'balanced', batchSize: 2 } })).toBe(6);
    expect(resolveEditCredits({ options: editingOpts, task: 'extract', stemType: 'brass', parameters: { isolateMode: 'single', qualityTier: 'master', batchSize: 1 } })).toBe(4);

    // Render <Deck /> and verify DOM exposes ONLY 1× and 2× (never 3×/4×), Balanced default, and 3 CR submit badge
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    useDawStore.setState({ songId: 'song-1', activeRightTab: 'create', duration: 60, bpm: 120, tracks: [] });
    render(
      React.createElement(
        QueryClientProvider,
        { client: qc },
        React.createElement(Deck, {
          song: { id: 'song-1', title: 'Test', url: 'https://example.com/a.wav', duration: 60 } as never,
          options: editingOpts,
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
          remixStrength: 0.5,
          onRemixStrengthChange: vi.fn(),
          remixMode: 'style',
          onRemixModeChange: vi.fn(),
          targetDuration: 90,
          onTargetDurationChange: vi.fn(),
          stemType: 'vocals',
          onStemTypeChange: vi.fn(),
          voices: [],
          onExecute: vi.fn(),
          onClearSelection: vi.fn(),
          processing: false,
          selectedTrackId: 'master',
        }),
      ),
    );
    expect(screen.getByRole('button', { name: '1×' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '2×' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '3×' })).toBeNull();
    expect(screen.queryByRole('button', { name: '4×' })).toBeNull();
    expect(screen.getByText('1× Balanced')).toBeTruthy();
    expect(screen.queryByText('1× Studio')).toBeNull();
    expect(screen.getByText('· 3 CR')).toBeTruthy();

    // Sanitized error boundary blocks filesystem, checkpoints, infra, traces, and vendor names
    const leaks = [
      '/tmp/checkpoints/xl_base.safetensors not found',
      'Traceback (most recent call last): worker/retrain/train.py line 42',
      'Gate 4 failed uploading to gs://rawchunks-prod/gcs-bucket',
      'ACE-Step bs_roformer htdemucs CUDA out of memory',
      'ElevenLabs API 503 via CloudRun',
      'TypeError: Cannot read properties of undefined\n    at foo.ts:12',
    ];
    for (const leak of leaks) {
      const cleaned = sanitizeUiError(new Error(leak), 'Processing failed — please retry');
      expect(cleaned).toBe('Processing failed — please retry');
    }
    expect(sanitizeUiError('Clip selection must be at least 1 second')).toBe(
      'Clip selection must be at least 1 second',
    );
  });

  it('APP-12b: hydrates imported .dawproject audioFiles into OPFS/clips and markers into store', async () => {
    const wavSample = new Uint8Array([82, 73, 70, 70, 36, 0, 0, 0, 87, 65, 86, 69]);
    const trackUrl = 'https://example.com/vocals.wav';
    const exportBytes = exportDawProjectBytes({
      title: 'RoundTrip Test',
      bpm: 126,
      timeSignature: [4, 4],
      duration: 32,
      tracks: [
        {
          id: 'master',
          name: 'Master',
          type: 'master',
          color: 'var(--stem-master)',
          volume: 1,
          pan: 0,
          muted: false,
          solo: false,
          fx: DEFAULT_FX,
          clips: [],
        },
        {
          id: 'vox-1',
          name: 'Vocals',
          type: 'stem',
          color: 'var(--stem-vocals)',
          volume: 0.9,
          pan: 0,
          muted: false,
          solo: false,
          fx: DEFAULT_FX,
          clips: [
            {
              id: 'clip-vox',
              name: 'Lead Vox',
              url: trackUrl,
              startTime: 0,
              duration: 16,
              offset: 0,
            },
          ],
        },
      ],
      markers: [
        { name: 'Intro', time: 0 },
        { name: 'Chorus Drop', time: 16, color: 'var(--accent)' },
      ],
      audioAssets: { [trackUrl]: wavSample },
    });

    const imported = await importDawProject(exportBytes);
    expect(Object.keys(imported.audioFiles).length).toBe(1);
    expect(imported.markers.length).toBe(2);

    const persisted = new Map<string, { bytes: Uint8Array; contentType: string }>();
    const hydrated = await hydrateImportedDawProject(imported, {
      songId: 'song-import-test',
      fallbackBpm: 120,
      fallbackTimeSignature: [4, 4],
      fallbackDuration: 30,
      putAudio: async (key, bytes, contentType) => {
        persisted.set(key, { bytes, contentType });
      },
    });

    expect(hydrated.hydratedAudioCount).toBe(1);
    expect(persisted.size).toBe(1);
    const vox = hydrated.tracks.find((t) => t.id === 'vox-1');
    expect(vox?.clips[0].url.startsWith('opfs://dawproject/song-import-test/')).toBe(true);
    expect(vox?.clips[0].opfsKey).toBeDefined();
    expect(persisted.get(vox!.clips[0].opfsKey!)?.contentType).toBe('audio/wav');

    const storeMarkers = useDawStore.getState().markers;
    expect(storeMarkers.length).toBe(2);
    expect(storeMarkers[0].label).toBe('Intro');
    expect(storeMarkers[1].label).toBe('Chorus Drop');
    expect(storeMarkers[1].timeSec).toBe(16);
  });

  it('APP-13: theme tokens, board.css --ink-sec, lyrics structured matcher & dynamic key, keys bars 3-8, drums 1/12T, spatial 5 presets', () => {
    // 1. board.css uses --ink-sec (zero --text-sec)
    const boardCss = readFileSync(path.resolve(process.cwd(), 'src/styles/daw/board.css'), 'utf8');
    expect(boardCss).not.toContain('var(--text-sec)');
    expect(boardCss).toContain('var(--ink-sec)');

    // 2. readThemePalette reads live CSS tokens and colorAlpha works on hex + named keywords
    document.documentElement.style.setProperty('--primary', '#00ff41');
    const palette = readThemePalette();
    expect(palette.primary).toBe('#00ff41');
    expect(colorAlpha('#00ff41', 0.5)).toBe('#00ff4180');
    expect(colorAlpha('orange', 0.5)).toBe('#ffa50080');
    expect(resolveLaneToken('piano')).toBe('--stem-piano');

    // 3. lyrics.ts zero-regex vocal matcher + dynamic non-C-major song key
    const mockTracks: DAWTrack[] = [
      { id: 'master', name: 'Master', type: 'master', color: 'var(--stem-master)', volume: 1, pan: 0, muted: false, solo: false, fx: DEFAULT_FX, clips: [] },
      { id: 'drums-1', name: 'Drums', type: 'stem', color: 'var(--stem-drums)', volume: 1, pan: 0, muted: false, solo: false, fx: DEFAULT_FX, clips: [] },
      { id: 'track-lead', name: 'Lead Vox', type: 'stem', color: 'var(--stem-vocals)', volume: 1, pan: 0, muted: false, solo: false, fx: DEFAULT_FX, clips: [] },
    ];
    expect(resolveVocalTrack(mockTracks)?.id).toBe('track-lead');

    expect(resolveSongScaleLock('F# minor')).toEqual({ rootNote: 6, scaleMask: 0x05ad });
    expect(resolveSongScaleLock('Bb major')).toEqual({ rootNote: 10, scaleMask: 0x0ab5 });

    useDawStore.setState({
      tracks: mockTracks,
      keyScale: 'F# minor',
      songScore: null,
    });
    toggleTrackVocalTune('track-lead', true);
    const tunedTrack = useDawStore.getState().tracks.find((t) => t.id === 'track-lead');
    const pitchDev = tunedTrack?.devices?.find((d) => d.kind === 'pitch');
    expect(pitchDev?.params?.rootNote).toBe(6);
    expect(pitchDev?.params?.scaleMask).toBe(0x05ad);

    // 4. keys.tsx bar 3-8 loop length & cursor wrapping
    expect(computePianoLoopSteps([], 96)).toBe(96); // Bars 5-6 (steps 64..95)
    expect(computePianoLoopSteps([{ startTime: 112, duration: 4 }], 32)).toBe(128); // Bar 8
    expect(advancePianoStepCursor(32, 4, 32, 64)).toBe(36); // Stays in Bars 3-4!
    expect(advancePianoStepCursor(60, 4, 32, 64)).toBe(32); // Wraps within Bars 3-4, not 0..31!

    // 5. drums.tsx 1/12T triplet rate + exact triplet hit spacing (12 steps/bar = 0.1667s @ 120 BPM)
    const tripSpec = POLY_RATES.find((r) => r.id === 'trip');
    expect(tripSpec).toEqual(expect.objectContaining({ id: 'trip', label: '1/12T', factor: 0.75 }));
    const drumTrack: DAWTrack = {
      id: 'drums-trip',
      name: 'Drums',
      type: 'sequencer',
      color: 'var(--stem-drums)',
      volume: 1,
      pan: 0,
      muted: false,
      solo: false,
      fx: DEFAULT_FX,
      clips: [],
      drumPattern: [
        {
          name: 'CLOSED HAT',
          steps: Array.from({ length: 16 }, (_, i) => i < 3),
          velocity: new Array(16).fill(0.8),
          muted: false,
          rate: 'trip',
        },
      ],
    };
    const hits = buildSequencerHits(drumTrack, 120, 2);
    expect(hits.length).toBeGreaterThanOrEqual(3);
    expect((hits[1].startSec ?? 0) - (hits[0].startSec ?? 0)).toBeCloseTo(60 / 120 / 3, 4);

    // 6. spatial.tsx 5 functional multi-track Stage presets
    expect(STAGE_PRESETS.map((p) => p.id)).toEqual([
      'wide',
      'intimate',
      'vocalFront',
      'concertHall',
      'arena360',
    ]);
    const placementsWide = buildStagePresetPlacements('wide', mockTracks);
    const placementsHall = buildStagePresetPlacements('concertHall', mockTracks);
    expect(placementsWide['track-lead'].distance).toBeLessThan(placementsWide['drums-1'].distance!);
    expect(placementsHall['track-lead'].mode).toBe('hoa');
    expect(placementsHall['track-lead'].roomSize).toBeGreaterThan(0.6);
  });
});
