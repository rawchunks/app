// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { isContainer } from 'loro-crdt';
import { shouldUseIsolatedEditorNavigation } from '@/app';
import { mountBatchTakesIntoLanes } from '@/components/daw/editor/jobs';
import { dawEngine } from '@/lib/daw/engine';
import {
  DspHost,
  getDeviceParamRange,
  normalizeDeviceParam,
  scaleDeviceAutomationPoint,
  scaleDeviceAutomationUiValue,
} from '@/lib/daw/host';
import { SharedCommandRing, SharedFloatRing } from '@/lib/daw/port';
import { DEMUCS_STEMS, isSeparableExtract } from '@/lib/daw/pricing';
import { wclapHost } from '@/lib/daw/wclap';
import {
  evaluateAutomationLaneNorm,
  findWclapWetParamKey,
  readScopedDevice,
} from '@/lib/daw/window';
import { scopeInstalledWclapPlugin } from '@/lib/daw/store/scope';
import { dawDoc, useDawStore } from '@/lib/daw/store';
import { createDawDoc } from '@/lib/daw/doc';
import {
  PROACTIVE_TICKET_RENEW_LEAD_MS,
  WS_FRAME_LORO_CHUNK,
  WsLoroChunkAssembler,
  buildRoomSubprotocols,
  buildWebSocketUrl,
  decodeWsLoroChunkFrame,
  encodeWsLoroChunkFrames,
} from '@/lib/daw/doc/sync';
import { sanitizeUiError } from '@/lib/api/errors';
import { parseRoute } from '@/lib/routes';
import { signExportAudio } from '@/lib/api/provenance';
import { Verify } from '@/pages/verify';
import { Provenance } from '@/components/songs/record';
import { PublishModal } from '@/components/songs/publish';
import {
  createDefaultBus,
  createDefaultSpatial,
  DEFAULT_FX,
  type AutomationLane,
  type DAWTrack,
  type Device,
  type Take,
} from '@/lib/daw/types';
import type { Check, Song } from '@/lib/schema';

vi.mock('@/hooks/use-check', () => ({
  checkBadgeVariant: (c: Check) => (c.risk === 'match' ? 'danger' : 'primary'),
  checkStatusLabel: (c: Check) => (c.risk === 'match' ? 'MATCH' : 'CLEAR'),
  useCheck: vi.fn(),
}));

vi.mock('@/components/auth/network', () => ({
  NetworkGlyph: () => null,
  NetworkSelector: () => React.createElement('span', null, 'Base'),
}));

import { useCheck } from '@/hooks/use-check';

const APP_ROOT = path.resolve(import.meta.dirname, '../..');

function makeTrack(id: string, name: string, overrides: Partial<DAWTrack> = {}): DAWTrack {
  return {
    id,
    name,
    type: 'stem',
    color: 'var(--primary)',
    volume: 1,
    pan: 0,
    muted: false,
    solo: false,
    mixer: { volume: 1, pan: 0, muted: false, solo: false },
    fx: structuredClone(DEFAULT_FX),
    bus: createDefaultBus(),
    spatial: createDefaultSpatial(),
    devices: [],
    clips: [
      {
        id: `clip-${id}-org`,
        name,
        url: `https://cdn.rawchunks.space/${id}.wav`,
        startTime: 0,
        offset: 0,
        duration: 32,
      },
    ],
    originalUrl: `https://cdn.rawchunks.space/${id}.wav`,
    ...overrides,
  };
}

const SAMPLE_SONG: Song = {
  id: 'song-phase0-1',
  title: 'Midnight Signal',
  creator: '0x1111111111111111111111111111111111111111',
  url: 'https://cdn.rawchunks.space/song-phase0-1.wav',
  public: true,
  duration: 120,
  tags: ['electronic'],
  instruments: [],
  album_ids: [],
  stream_price: 0.01,
  license_price: 5,
  licenses: 20,
} as Song;

afterEach(() => {
  cleanup();
  useDawStore.getState().resetDaw();
  vi.restoreAllMocks();
});

describe('Phase 0.7 — 16e5c95 Comp Lanes, Preload & ORG Preservation', () => {
  it('materializes section-repaint takeLanes + origSourceClips with allowSingle:true while preserving ORG active (zero auto-replace)', () => {
    const vocals = makeTrack('vocals', 'Vocals');
    useDawStore.setState({ tracks: [vocals], duration: 32, selectedTrackId: 'master' });

    const repaintTake: Take = {
      id: 'tk-sec-1',
      song_id: 'song-p0',
      stem_id: 'vocals',
      take_number: 1,
      model: 'base',
      task: 'edit',
      url: 'https://cdn.rawchunks.space/repaint-sec-1.wav',
      editing_start: 8,
      editing_end: 16,
      is_active: false,
      created_at: new Date().toISOString(),
    };

    const lanes = mountBatchTakesIntoLanes([repaintTake], 'vocals', 32, {
      allowSingle: true,
      preserveOriginalActive: true,
    });

    expect(lanes).toHaveLength(2);
    expect(lanes[0].id).toBe('orig-vocals');
    expect(lanes[0].compRanges).toEqual([{ start: 0, end: 32 }]);
    expect(lanes[0].sourceClips?.[0]?.url).toBe('https://cdn.rawchunks.space/vocals.wav');

    expect(lanes[1].id).toBe('take-lane-tk-sec-1');
    expect(lanes[1].compRanges).toEqual([]);
    expect(lanes[1].sourceClips?.[0]?.url).toBe('https://cdn.rawchunks.space/repaint-sec-1.wav');

    const updated = useDawStore.getState().tracks.find((t) => t.id === 'vocals')!;
    // ORG clips untouched — ZERO auto-replace!
    expect(updated.clips).toHaveLength(1);
    expect(updated.clips[0].id).toBe('clip-vocals-org');
    expect(updated.clips[0].url).toBe('https://cdn.rawchunks.space/vocals.wav');
    expect(updated.takeLanes).toHaveLength(2);
  });

  it('materializes 2x batch takes eagerly on master while keeping ORG active', () => {
    const master = makeTrack('master', 'Master');
    useDawStore.setState({ tracks: [master], duration: 32 });
    const batch: Take[] = [1, 2].map((n) => ({
      id: `tk-b-${n}`,
      song_id: 'song-p0',
      take_number: n,
      model: 'base',
      task: 'remix',
      url: `https://cdn.rawchunks.space/remix-${n}.wav`,
      is_active: false,
      created_at: new Date().toISOString(),
    }));

    const lanes = mountBatchTakesIntoLanes(batch, 'master', 32, { preserveOriginalActive: true });
    expect(lanes).toHaveLength(3);
    expect(lanes[0].id).toBe('orig-master');
    expect(lanes[0].compRanges).toEqual([{ start: 0, end: 32 }]);
    expect(lanes[1].compRanges).toEqual([]);
    expect(lanes[2].compRanges).toEqual([]);
    const updated = useDawStore.getState().tracks.find((t) => t.id === 'master')!;
    expect(updated.clips[0].id).toBe('clip-master-org');
  });
});

describe('Phase 0.7 — WCLAP Numeric Wet-Key Scoping, [min,max] Automation & Step/Smoothstep Readback', () => {
  it('resolves exact numeric Mix/Wet param IDs from shelf.json metadata without false-matching Osc Mix', () => {
    expect(findWclapWetParamKey({ '0': 0, '7': 1 }, 'space.rawchunks.space')).toBe('7');
    expect(findWclapWetParamKey({ '0': 0.65, '4': 1 }, 'space.rawchunks.denoise')).toBe('4');
    expect(findWclapWetParamKey({ '0': 0.45, '6': 1 }, 'space.rawchunks.sculptor')).toBe('6');
    expect(findWclapWetParamKey({ '0': 220, '9': 1 }, 'space.rawchunks.mtrans')).toBe('9');
    expect(findWclapWetParamKey({ '0': 0, '6': 1 }, 'space.rawchunks.formant')).toBe('6');
    expect(findWclapWetParamKey({ '0': 0, '19': 1 }, 'space.rawchunks.split')).toBe('19');
    expect(findWclapWetParamKey({ '0': 0, '5': 1 }, 'space.rawchunks.phase')).toBe('5');
    expect(findWclapWetParamKey({ '0': 0, '2': 0.5 }, 'space.rawchunks.synth')).toBeNull();
  });

  it('returns exact [min, max] engineering ranges for WCLAP params and scales automation points to CLAP_EVENT_PARAM_VALUE', () => {
    expect(getDeviceParamRange('wclap', '0', 'space.rawchunks.space')).toEqual({ min: -180, max: 180 });
    expect(getDeviceParamRange('wclap', '3', 'space.rawchunks.sculptor')).toEqual({ min: 2000, max: 20000 });
    expect(getDeviceParamRange('wclap', '0', 'space.rawchunks.formant')).toEqual({ min: -12, max: 12 });
    const phaseDelayRange = getDeviceParamRange('wclap', '0', 'space.rawchunks.phase');
    expect(phaseDelayRange).toEqual({ min: 0, max: 5.33 });
    const phaseLockedRange = getDeviceParamRange('wclap', '7', 'space.rawchunks.phase');
    expect(phaseLockedRange).toEqual({ min: -5.33, max: 5.33 });

    const azNorm = normalizeDeviceParam('wclap', '0', 90, 'space.rawchunks.space');
    expect(azNorm).toBeCloseTo(0.75, 5);
    expect(scaleDeviceAutomationPoint('wclap', '0', azNorm, 0, 'space.rawchunks.space')).toBeCloseTo(90, 4);
    expect(scaleDeviceAutomationUiValue('wclap', '0', azNorm, 0, 'space.rawchunks.space')).toBeCloseTo(90, 4);

    const pitchNorm = normalizeDeviceParam('wclap', '0', -6, 'space.rawchunks.formant');
    expect(pitchNorm).toBeCloseTo(0.25, 5);
    expect(scaleDeviceAutomationPoint('wclap', '0', pitchNorm, 0, 'space.rawchunks.formant')).toBeCloseTo(-6, 4);

    // DspHost.setAutomationLane forwards exact engineering values for externalParam WCLAP lanes
    const host = new DspHost();
    const posted: Array<Record<string, unknown>> = [];
    (host as unknown as { post: (m: Record<string, unknown>) => void }).post = (m) => posted.push(m);
    const lane: AutomationLane = {
      id: 'auto-space-az',
      trackId: 'vocals',
      param: 'device:dev-space:0',
      deviceId: 'dev-space',
      paramKey: '0',
      mode: 'read',
      visible: true,
      points: [
        { id: 'p1', time: 0, value: 0.25, curve: 0 },
        { id: 'p2', time: 4, value: 0.75, curve: 0 },
      ],
    };
    host.setAutomationLane(lane, 'wclap', 'space.rawchunks.space');
    const msg = posted.find((m) => m.type === 'automation.set');
    expect(msg).toBeDefined();
    expect(msg?.target).toBe('externalParam');
    expect(msg?.paramId).toBe(0);
    const pts = msg?.points as Array<{ value: number }>;
    expect(pts[0].value).toBeCloseTo(-90, 4);
    expect(pts[1].value).toBeCloseTo(90, 4);
  });

  it('scopes installed WCLAP Mix parameter onto active section selection cleanly', () => {
    const dev: Device = {
      id: 'dev-sc-1',
      kind: 'wclap',
      pluginId: 'space.rawchunks.sculptor',
      name: 'Balance',
      enabled: true,
      params: { '0': 0.5, '6': 0.8 },
    };
    useDawStore.setState({
      tracks: [makeTrack('vocals', 'Vocals', { devices: [dev] })],
      duration: 32,
      selection: { start: 8, end: 16 },
      automationLanes: [],
    });

    const scoped = scopeInstalledWclapPlugin('vocals', 'dev-sc-1', { '0': 0.5, '6': 0.8 }, 'space.rawchunks.sculptor');
    expect(scoped).toBe(true);
    const st = useDawStore.getState();
    const lane = st.automationLanes.find((l) => l.param === 'device:dev-sc-1:6');
    expect(lane).toBeDefined();
    const read = readScopedDevice('vocals', st.tracks[0].devices![0], st.automationLanes, st.selection, 32);
    expect(Number(read.params['6'])).toBeCloseTo(0.8, 3);
  });

  it('evaluates Step, Smoothstep, and Quad curves bit-exact with Rust automation.rs', () => {
    const stepLane: AutomationLane = {
      id: 'l-step',
      trackId: 'master',
      param: 'volume',
      mode: 'read',
      visible: true,
      points: [
        { id: 's0', time: 0, value: 0.2, curve: 0, curveMode: 'step' },
        { id: 's1', time: 1, value: 0.9, curve: 0, curveMode: 'quad' },
      ],
    };
    expect(evaluateAutomationLaneNorm(stepLane, 0)).toBeCloseTo(0.2, 6);
    expect(evaluateAutomationLaneNorm(stepLane, 0.5)).toBeCloseTo(0.2, 6);
    expect(evaluateAutomationLaneNorm(stepLane, 0.9999)).toBeCloseTo(0.2, 6);
    expect(evaluateAutomationLaneNorm(stepLane, 1.0)).toBeCloseTo(0.9, 6);

    const smoothLane: AutomationLane = {
      id: 'l-smooth',
      trackId: 'master',
      param: 'volume',
      mode: 'read',
      visible: true,
      points: [
        { id: 'sm0', time: 0, value: 0.0, curve: 0, curveMode: 'smoothstep' },
        { id: 'sm1', time: 1, value: 1.0, curve: 0, curveMode: 'quad' },
      ],
    };
    expect(evaluateAutomationLaneNorm(smoothLane, 0.25)).toBeCloseTo(0.15625, 6);
    expect(evaluateAutomationLaneNorm(smoothLane, 0.5)).toBeCloseTo(0.5, 6);
    expect(evaluateAutomationLaneNorm(smoothLane, 0.75)).toBeCloseTo(0.84375, 6);

    const quadLane: AutomationLane = {
      id: 'l-quad',
      trackId: 'master',
      param: 'volume',
      mode: 'read',
      visible: true,
      points: [
        { id: 'q0', time: 0, value: 0.0, curve: 0.8, curveMode: 'quad' },
        { id: 'q1', time: 1, value: 1.0, curve: 0, curveMode: 'quad' },
      ],
    };
    // u=0.5 -> 0.5 + 0.8 * 0.5 * 0.5 = 0.7
    expect(evaluateAutomationLaneNorm(quadLane, 0.5)).toBeCloseTo(0.7, 6);
  });
});

describe('Phase 0.6 — LoroMovableList / LoroText Concurrent Merges & Ticket Subprotocols', () => {
  it('merges concurrent pianoRollNotes/devices/automationLanes/sectionEdits LoroMovableList and strudelCode/lyrics LoroText edits cleanly', () => {
    const docA = createDawDoc('peer-a');
    const docB = createDawDoc('peer-b');

    const baseTrack = makeTrack('keys', 'Keys', {
      type: 'pianoroll',
      pianoRollNotes: [{ id: 'n1', pitch: 'C4', midi: 60, startTime: 0, duration: 4, velocity: 0.8 }],
      devices: [{ id: 'd1', kind: 'eq', name: 'EQ', enabled: true, params: {} }],
      strudelCode: 'note("c4 e4")',
    });

    docA.syncFromProjectState({
      songId: 'song-crdt',
      bpm: 124,
      lyrics: 'line one\nline two',
      tracks: [baseTrack],
      automationLanes: [{ id: 'a1', trackId: 'keys', param: 'volume', mode: 'read', visible: true, points: [] }],
      sectionEdits: [{ id: 'se1', start: 0, end: 8, mixer: { volume: 1, pan: 0 } } as any],
    });

    // Verify containers are genuinely LoroMovableList & LoroText
    const projMap = docA.loro.getMap('project');
    expect(isContainer(projMap.get('automationLanes'))).toBe(true);
    expect(isContainer(projMap.get('sectionEdits'))).toBe(true);
    expect(isContainer(projMap.get('lyrics'))).toBe(true);
    const trackMeta = docA.loro.getMap('nodes').ensureMergeableMap('keys').ensureMergeableMap('meta');
    expect(isContainer(trackMeta.get('pianoRollNotes'))).toBe(true);
    expect(isContainer(trackMeta.get('devices'))).toBe(true);
    expect(isContainer(trackMeta.get('clips'))).toBe(true);
    expect(isContainer(trackMeta.get('strudelCode'))).toBe(true);

    docB.importLoroBytes(docA.exportLoroSnapshot());

    // Peer A appends note n2 & prefixes strudelCode & lyrics
    docA.syncFromProjectState({
      songId: 'song-crdt',
      bpm: 124,
      lyrics: 'intro\nline one\nline two',
      tracks: [
        {
          ...baseTrack,
          pianoRollNotes: [
            ...baseTrack.pianoRollNotes!,
            { id: 'n2', pitch: 'E4', midi: 64, startTime: 4, duration: 4, velocity: 0.85 },
          ],
          strudelCode: 's("saw").note("c4 e4")',
        },
      ],
      automationLanes: [{ id: 'a1', trackId: 'keys', param: 'volume', mode: 'read', visible: true, points: [] }],
      sectionEdits: [{ id: 'se1', start: 0, end: 8, mixer: { volume: 1, pan: 0 } } as any],
    });

    // Peer B concurrently appends note n3 & suffixes strudelCode & lyrics
    docB.syncFromProjectState({
      songId: 'song-crdt',
      bpm: 124,
      lyrics: 'line one\nline two\noutro',
      tracks: [
        {
          ...baseTrack,
          pianoRollNotes: [
            ...baseTrack.pianoRollNotes!,
            { id: 'n3', pitch: 'G4', midi: 67, startTime: 8, duration: 4, velocity: 0.9 },
          ],
          strudelCode: 'note("c4 e4").lpf(900)',
        },
      ],
      automationLanes: [
        { id: 'a1', trackId: 'keys', param: 'volume', mode: 'read', visible: true, points: [] },
        { id: 'a2', trackId: 'keys', param: 'pan', mode: 'read', visible: true, points: [] },
      ],
      sectionEdits: [{ id: 'se1', start: 0, end: 8, mixer: { volume: 1, pan: 0 } } as any],
    });

    docA.importLoroBytes(docB.exportLoroUpdates());
    docB.importLoroBytes(docA.exportLoroUpdates());

    const stateA = docA.extractProjectState()!;
    const stateB = docB.extractProjectState()!;
    expect(stateA.lyrics).toBe('intro\nline one\nline two\noutro');
    expect(stateB.lyrics).toBe(stateA.lyrics);
    expect(stateA.tracks[0].strudelCode).toBe('s("saw").note("c4 e4").lpf(900)');
    expect(stateB.tracks[0].strudelCode).toBe(stateA.tracks[0].strudelCode);
    const noteIdsA = (stateA.tracks[0].pianoRollNotes ?? []).map((n) => n.id).sort();
    const noteIdsB = (stateB.tracks[0].pianoRollNotes ?? []).map((n) => n.id).sort();
    expect(noteIdsA).toEqual(['n1', 'n2', 'n3']);
    expect(noteIdsB).toEqual(['n1', 'n2', 'n3']);
    expect(stateA.automationLanes?.map((l) => l.id)).toEqual(['a1', 'a2']);

    docA.dispose();
    docB.dispose();
  });

  it('keeps tickets out of WS URLs and encodes Sec-WebSocket-Protocol subprotocols cleanly', () => {
    const wsUrl = buildWebSocketUrl('https://api.rawchunks.space/api/rooms/s1/ws?ticket=leak', 'peer-1', 5);
    expect(wsUrl).toBe('wss://api.rawchunks.space/api/rooms/s1/ws?clientId=peer-1&since=5');
    expect(wsUrl).not.toContain('ticket=');
    expect(buildRoomSubprotocols('jwt.abc.xyz')).toEqual(['room', 'ticket.jwt.abc.xyz']);
    expect(PROACTIVE_TICKET_RENEW_LEAD_MS).toBe(8 * 60_000);
  });
});

describe('Phase 0.4 & 0.7 — /verify, songs/record.tsx, Non-Bypassable Hold, Export Sign & Hygiene', () => {
  it('routes /verify cleanly and scrubs vendor tokens from UI errors', () => {
    expect(parseRoute('/verify')).toBe('verify');
    for (const token of ['fireworks', 'deepseek', 'stripe', 'thirdweb', 'compose']) {
      expect(sanitizeUiError(`Upstream ${token} failure`, 'Action failed')).toBe('Action failed');
    }
  });

  it('renders /verify page and inspects files via POST /api/provenance/verify', async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          verified: true,
          hasManifest: true,
          mode: 'embedded',
          songId: 'song-phase0-1',
          origin: 'composite',
          watermarkCode: null,
          watermarkDetected: true,
          watermarkProbability: 0.96,
          specVersion: '2.5',
          merkleRoot: 'ab'.repeat(32),
          ingredientCount: 3,
          regionsOfInterest: [{ startSec: 0, endSec: 16 }],
          validationCodes: ['claimSignature.validated'],
          sha256: 'cd'.repeat(32),
          mimeType: 'audio/wav',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    ) as unknown as typeof fetch;

    try {
      render(<Verify />);
      const input = screen.getByLabelText('Select audio file to verify');
      const file = new File([new Uint8Array([1, 2, 3, 4])], 'master.wav', { type: 'audio/wav' });
      fireEvent.change(input, { target: { files: [file] } });

      await waitFor(() => expect(screen.getByText('SIGNATURE VERIFIED')).toBeTruthy());
      expect(screen.getByText('Human + AI composite')).toBeTruthy();
      expect(screen.getByText('Signed Release')).toBeTruthy();
      expect(screen.getByText('Detected')).toBeTruthy();
      expect(screen.getByText('SESSION DIGEST')).toBeTruthy();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('renders right-docked Session Provenance Record with observed layers, description cuts & .tech-inspect-block (zero no-op switcher)', () => {
    const { container } = render(
      <Provenance
        song={SAMPLE_SONG}
        disclosure={{
          schema: 'c2pa-2.5+ddex-ern-4.3.2',
          ernVersion: '4.3.2',
          c2paSpecVersion: '2.5',
          verified: true,
          generatedAt: '2026-12-27T00:00:00Z',
          songId: SAMPLE_SONG.id,
          title: SAMPLE_SONG.title,
          creator: SAMPLE_SONG.creator,
          branch: { id: 'main', name: 'main' },
          snapshot: {
            id: 'snap-1234567890abcdef',
            merkleRoot: 'ef'.repeat(32),
            provenance: 'composite',
            createdAt: '2026-12-27T00:00:00Z',
          },
          classification: 'composite',
          c2paDigitalSourceType: 'compositeWithTrainedAlgorithmicMedia',
          aiDisclosure: {
            containsAi: true,
            vocals: 'human',
            instrumentation: 'ai-assisted',
            composition: 'human',
            postProduction: 'human',
            humanCoverageRatio: 0.65,
            aiCoverageRatio: 0.35,
          },
          regionsOfInterest: [
            { startSec: 12, endSec: 28, description: 'Chorus Vocal Overdub', origin: 'human' },
          ],
          ingredients: [
            {
              id: 'ing-1',
              title: 'Lead Vocals',
              role: 'vocals',
              kind: 'recording',
              origin: 'human',
              digitalSourceType: 'digitalCapture',
            },
          ],
          softBinding: { algorithm: 'audioseal', boundStemCount: 2 },
          rootCertUrl: '/.well-known/c2pa.pem',
        }}
      />,
    );

    expect(screen.getByText('SESSION RECORD')).toBeTruthy();
    expect(screen.queryByText('SIGNED RELEASE FILE')).toBeNull();
    expect(screen.queryByText('LOCAL RENDER')).toBeNull();
    expect(screen.getByText('Lead Vocals')).toBeTruthy();
    expect(screen.getByText('Chorus Vocal Overdub')).toBeTruthy();
    expect(screen.getByText('SESSION DIGEST')).toBeTruthy();
    expect(screen.getByText('Signed Release Record')).toBeTruthy();
    expect(screen.getByText('Verified Issuer Key')).toBeTruthy();
    expect(screen.getByText('AUDIT JSON')).toBeTruthy();
    expect(screen.getByText('DISCLOSURE XML')).toBeTruthy();
    expect(container.querySelector('.tech-inspect-block')).not.toBeNull();
  });

  it('enforces non-bypassable hold UI in PublishModal when check.risk === match', () => {
    vi.mocked(useCheck).mockReturnValue({
      check: {
        id: 'chk-1',
        song_id: SAMPLE_SONG.id,
        status: 'ready',
        risk: 'match',
        score: 94,
        matches: [
          {
            title: 'Reference Track',
            artists: ['Artist'],
            kind: 'audio',
            score: 94,
            start: 10,
            end: 25,
            segments: [{ start: 10, end: 25 }],
          },
        ],
      } as unknown as Check,
      previous: null,
      isLoading: false,
      isChecking: false,
      isEnabled: true,
      scopes: [],
      thresholds: { caution: 50, match: 80 },
      defaultScope: undefined,
      defaultCredits: 2,
      run: vi.fn(),
    } as ReturnType<typeof useCheck>);

    render(
      <PublishModal
        isOpen
        onClose={vi.fn()}
        song={SAMPLE_SONG}
        onConfirm={vi.fn(async () => true)}
      />,
    );

    expect(screen.getByText(/Publication held/i)).toBeTruthy();
    expect(screen.queryByRole('checkbox')).toBeNull();
    const confirmBtn = screen.getByRole('button', { name: /CONFIRM & PUBLISH/i });
    expect((confirmBtn as HTMLButtonElement).disabled).toBe(true);
  });

  it('signs verified stored release audio via JSON POST /api/editing/export/sign and fails closed on 503', async () => {
    const origFetch = globalThis.fetch;
    let capturedInit: RequestInit | undefined;
    globalThis.fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      capturedInit = init;
      return new Response(new Uint8Array([0x52, 0x49, 0x46, 0x46]), {
        status: 200,
        headers: {
          'content-type': 'audio/wav',
          'x-provenance-mode': 'embedded',
          'x-provenance-signed': 'true',
          'x-provenance-sha256': '11'.repeat(32),
          'x-provenance-manifest-bytes': '1024',
          'x-provenance-digital-source-type': 'compositeWithTrainedAlgorithmicMedia',
        },
      });
    }) as unknown as typeof fetch;

    try {
      const signed = await signExportAudio({
        songId: 'song-1',
        title: 'Test',
        format: 'wav',
        mode: 'auto',
      });
      expect(signed.mode).toBe('embedded');
      expect(signed.signed).toBe(true);
      expect(signed.manifestBytes).toBe(1024);
      const headers = new Headers(capturedInit?.headers);
      expect(headers.get('content-type')).toBe('application/json');
      expect(headers.get('x-song-id')).toBe('song-1');
      expect(JSON.parse(String(capturedInit?.body))).toEqual({
        songId: 'song-1',
        title: 'Test',
        format: 'wav',
        mode: 'auto',
      });

      globalThis.fetch = vi.fn(async () =>
        new Response(JSON.stringify({ error: 'Signing service unavailable' }), { status: 503 }),
      ) as unknown as typeof fetch;

      await expect(
        signExportAudio({
          songId: 'song-1',
          format: 'wav',
        }),
      ).rejects.toThrow();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('enforces Phase 0.7 token & wallet hygiene in deck.css and sampler.tsx', () => {
    const deckCss = fs.readFileSync(path.join(APP_ROOT, 'src/styles/daw/deck.css'), 'utf8');
    expect(deckCss).not.toContain('rgba(0, 255, 65');
    const samplerSrc = fs.readFileSync(path.join(APP_ROOT, 'src/components/daw/toolbox/sampler.tsx'), 'utf8');
    expect(samplerSrc).not.toContain("from 'thirdweb/react'");
    expect(samplerSrc).not.toContain("from '@/lib/evm/wallet'");
  });
});

describe('Monday Launch Wave 1 — Group A Core/Store/CRDT/Port/DIP Regressions', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useDawStore.getState().resetDaw();
  });

  it('enforces isolated document navigation on SPA entry to /editor without reload loops', () => {
    expect(shouldUseIsolatedEditorNavigation('editor', '/editor/song-1', false, null)).toBe(true);
    expect(shouldUseIsolatedEditorNavigation('editor', '/editor/song-1', true, null)).toBe(false);
    expect(shouldUseIsolatedEditorNavigation('editor', '/editor/song-1', false, '/editor/song-1')).toBe(false);
    expect(shouldUseIsolatedEditorNavigation('studio', '/studio', false, null)).toBe(false);
  });

  it('encodes & reassembles WS_FRAME_LORO_CHUNK (0x03) transfers with cap & TTL enforcement', () => {
    const raw = new Uint8Array(2 * 1024 * 1024 + 512);
    raw[0] = 0x6c;
    raw[1] = 0x6f;
    raw[2] = 0x72;
    raw[3] = 0x6f;
    raw[raw.length - 1] = 0xef;

    const frames = encodeWsLoroChunkFrames(raw, 42);
    expect(frames).toHaveLength(3);
    expect(frames[0][0]).toBe(WS_FRAME_LORO_CHUNK);
    const hdr0 = decodeWsLoroChunkFrame(frames[0]);
    expect(hdr0).toMatchObject({ transferId: 42, chunkIndex: 0, chunkCount: 3 });

    const assembler = new WsLoroChunkAssembler();
    expect(assembler.push(frames[2], 1000)).toBeNull();
    expect(assembler.push(frames[0], 1000)).toBeNull();
    const out = assembler.push(frames[1], 1000);
    expect(out).not.toBeNull();
    expect(out!.byteLength).toBe(raw.byteLength);
    expect(out![0]).toBe(0x6c);
    expect(out![out!.length - 1]).toBe(0xef);

    // TTL eviction after 30s drops incomplete transfers cleanly
    expect(assembler.push(frames[0], 1000)).toBeNull();
    expect(assembler.push(frames[1], 40_000)).toBeNull();
    expect(assembler.push(frames[2], 40_000)).toBeNull();
  });

  it('non-destructively expands VCA groups 5..16 without wiping VCA 1..4 edits', () => {
    useDawStore.getState().setVcaGain(0, 0.42);
    useDawStore.getState().setVcaMute(1, true);
    useDawStore.getState().setVcaGain(7, 0.75);
    useDawStore.getState().setVcaSolo(15, true);

    const groups = useDawStore.getState().vcaGroups;
    expect(groups).toHaveLength(16);
    expect(groups[0].gain).toBeCloseTo(0.42, 4);
    expect(groups[1].muted).toBe(true);
    expect(groups[7].gain).toBeCloseTo(0.75, 4);
    expect(groups[15].solo).toBe(true);
  });

  it('exposes songId on connected engine session and persists CasAssetManifest chunk hashes on recorded clips', () => {
    useDawStore.setState({
      songId: 'song-cas-1',
      tracks: [
        makeTrack('vocals', 'Vocals', {
          clips: [{ id: 'rec-1', name: 'Rec', url: 'blob:rec-1', startTime: 0, offset: 0, duration: 4 }],
        }),
      ],
    });
    const session = (dawEngine as unknown as { context: { session: { getState: () => { songId?: string }; attachClipCasManifest?: (t: string, c: string, m: unknown) => void } } }).context.session;
    expect(session.getState().songId).toBe('song-cas-1');

    session.attachClipCasManifest?.('vocals', 'rec-1', {
      hash: 'aa'.repeat(32),
      totalBytes: 20 * 1024 * 1024,
      contentType: 'audio/wav',
      chunkSize: 16 * 1024 * 1024,
      chunkHashes: ['bb'.repeat(32), 'cc'.repeat(32)],
    });
    const clip = useDawStore.getState().tracks.find((t) => t.id === 'vocals')?.clips[0];
    expect(clip?.cas?.hash).toBe('aa'.repeat(32));
    expect(clip?.cas?.chunkHashes).toEqual(['bb'.repeat(32), 'cc'.repeat(32)]);
  });

  it('bypasses fx & spatial during freezeTrack and restores them + hydrates WCLAP on unfreezeTrack', async () => {
    const hydrateSpy = vi.spyOn(wclapHost, 'hydrateTracks').mockResolvedValue();
    vi.spyOn(dawEngine, 'renderPcm').mockResolvedValue({
      channels: [new Float32Array(4800), new Float32Array(4800)],
      sampleRate: 48000,
    });
    vi.spyOn(dawEngine, 'applyAudioBufferToClip').mockResolvedValue({
      url: 'blob:frozen-1',
      duration: 0.1,
      clipId: 'freeze-voc-1',
      wavBlob: new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'audio/wav' }),
    });
    const fxSpy = vi.spyOn(dawEngine, 'updateTrackFx').mockImplementation(() => {});
    const spatialSpy = vi.spyOn(dawEngine, 'updateTrackSpatial').mockImplementation(() => {});

    const customFx = structuredClone(DEFAULT_FX);
    customFx.reverb = { ...customFx.reverb, enabled: true, wet: 0.65 };
    const customSpatial = { ...createDefaultSpatial(), enabled: true, azimuth: 45 };
    useDawStore.setState({
      duration: 8,
      tracks: [
        makeTrack('vocals', 'Vocals', {
          fx: customFx,
          spatial: customSpatial,
          clips: [{ id: 'c1', name: 'Vox', url: 'https://cdn.example/vox.wav', startTime: 0, offset: 0, duration: 4 }],
        }),
      ],
    });

    await useDawStore.getState().freezeTrack('vocals');
    const frozenTrack = useDawStore.getState().tracks.find((t) => t.id === 'vocals')!;
    expect(frozenTrack.fx.eq.enabled).toBe(false);
    expect(frozenTrack.fx.reverb.enabled).toBe(false);
    expect(frozenTrack.spatial?.enabled).toBe(false);
    expect(frozenTrack.frozen?.fx?.reverb.enabled).toBe(true);
    expect(frozenTrack.frozen?.fx?.reverb.wet).toBe(0.65);
    expect(frozenTrack.frozen?.spatial?.enabled).toBe(true);

    await useDawStore.getState().unfreezeTrack('vocals');
    const restoredTrack = useDawStore.getState().tracks.find((t) => t.id === 'vocals')!;
    expect(restoredTrack.fx.reverb.enabled).toBe(true);
    expect(restoredTrack.fx.reverb.wet).toBe(0.65);
    expect(restoredTrack.spatial?.enabled).toBe(true);
    expect(restoredTrack.spatial?.azimuth).toBe(45);
    expect(hydrateSpy).toHaveBeenCalled();
    expect(fxSpy).toHaveBeenCalled();
    expect(spatialSpy).toHaveBeenCalled();
  });

  it('hydrates tempoMap, meterMap, vcaGroups, auxBuses, globalMods, and dimSolo in initProject', () => {
    const tempoSpy = vi.spyOn(dawEngine, 'setTempoMap').mockImplementation(() => {});
    const meterSpy = vi.spyOn(dawEngine, 'setMeterMap').mockImplementation(() => {});
    const vcaSpy = vi.spyOn(dawEngine, 'syncVcaGroups').mockImplementation(() => {});
    const auxSpy = vi.spyOn(dawEngine, 'syncAuxBuses').mockImplementation(() => {});
    const dimSpy = vi.spyOn(dawEngine, 'setDimSolo').mockImplementation(() => {});
    const modsSpy = vi.spyOn(dawEngine, 'syncGlobalMods').mockImplementation(() => {});
    vi.spyOn(wclapHost, 'hydrateTracks').mockResolvedValue();

    useDawStore.getState().initProject('song-hydrate', 'Hydrate Test', 'https://cdn.example/master.wav', 16, {
      stems: [],
      takes: [],
      commits: [],
      session: {
        tracks: [makeTrack('master', 'Master', { clips: [{ id: 'cm', name: 'M', url: 'https://cdn.example/master.wav', startTime: 0, offset: 0, duration: 16 }] })],
        originals: [],
        operations: [],
        bpm: 128,
        tempoMap: [{ beat: 0, bpm: 128, curve: 0 }, { beat: 8, bpm: 140, curve: 0 }],
        meterMap: [{ bar: 0, num: 6, den: 8 }],
        vcaGroups: [{ index: 0, name: 'VCA 1', gain: 0.8, muted: false, solo: false }],
        auxBuses: { 2: 'aux-3' },
        modMacros: [0.2, 0.4, 0.6, 0.8],
        modSources: [{ id: 4, kind: 'lfo', p0: 2.0, p1: 0, p2: 0, p3: 0 }],
        globalModRoutes: [],
        dimSolo: true,
      },
    });

    expect(tempoSpy).toHaveBeenCalledWith([{ beat: 0, bpm: 128, curve: 0 }, { beat: 8, bpm: 140, curve: 0 }]);
    expect(meterSpy).toHaveBeenCalledWith([{ bar: 0, num: 6, den: 8 }]);
    expect(vcaSpy).toHaveBeenCalledWith([{ index: 0, name: 'VCA 1', gain: 0.8, muted: false, solo: false }]);
    expect(auxSpy).toHaveBeenCalledWith({ 2: 'aux-3' });
    expect(dimSpy).toHaveBeenCalledWith(true);
    expect(modsSpy).toHaveBeenCalled();
  });

  it('auto-selects a single full-song remix take while keeping MST on accompany/multi-take batches', () => {
    useDawStore.setState({
      duration: 30,
      originalMasterUrl: 'https://cdn.example/master.wav',
      tracks: [
        makeTrack('master', 'Master', {
          originalUrl: 'https://cdn.example/master.wav',
          clips: [{ id: 'clip-master', name: 'Master', url: 'https://cdn.example/master.wav', startTime: 0, offset: 0, duration: 30 }],
        }),
      ],
    });

    const remixTake: Take = {
      id: 'tk-remix-solo',
      song_id: 'song-1',
      take_number: 2,
      model: 'acestep-xl',
      task: 'remix',
      url: 'https://cdn.example/remix.wav',
      is_active: false,
      created_at: new Date().toISOString(),
      provenance: { target: 'master', region: null },
    };
    useDawStore.getState().upsertTake(remixTake);
    expect(useDawStore.getState().tracks.find((t) => t.id === 'master')?.activeVersionTakeId).toBe('tk-remix-solo');
  });

  it('syncs Loro AFTER synchronous state mutation in pushHistory and handles Uint32 SAB wraparound', async () => {
    useDawStore.setState({
      bpm: 120,
      tracks: [makeTrack('master', 'Master')],
    });
    useDawStore.getState().pushHistory();
    useDawStore.setState({ bpm: 136 });
    await Promise.resolve();
    expect(dawDoc.getMap<number>('project', 'bpm')).toBe(136);

    // Unsigned 32-bit wraparound across 0x7fffffff -> 0x80000000 and 0xffffffff -> 0x00000000
    const floatRing = new SharedFloatRing(64);
    const fCtrl = new Uint32Array(floatRing.buffer, 0, 4);
    Atomics.store(fCtrl, 0, 0xfffffffe);
    Atomics.store(fCtrl, 1, 0xfffffffe);
    const wrote = floatRing.write(new Float32Array([0.1, 0.2, 0.3, 0.4]));
    expect(wrote).toBe(4);
    expect(floatRing.availableRead()).toBe(4);
    const out = new Float32Array(4);
    expect(floatRing.read(out)).toBe(4);
    expect(out[3]).toBeCloseTo(0.4, 5);

    const cmdRing = new SharedCommandRing(16);
    const cCtrl = new Uint32Array(cmdRing.buffer, 0, 4);
    Atomics.store(cCtrl, 0, 0xffffffff);
    Atomics.store(cCtrl, 1, 0xffffffff);
    expect(
      cmdRing.pushNote({
        trackId: 1,
        pitch: 60,
        velocity: 0.9,
        isOn: 1,
        sampleOffset: 0,
        channel: 0,
        pitchBend: 0,
        slide: 0,
        pressure: 0,
      }),
    ).toBe(true);
    expect(cmdRing.pendingCount()).toBe(1);
    const popped = cmdRing.popNote();
    expect(popped?.pitch).toBe(60);
    expect(cmdRing.popNote()).toBeNull();
  });

  it('includes guitar and piano in 6-stem separation pricing and removes legacy /api/editing/commit', () => {
    expect(DEMUCS_STEMS.has('guitar')).toBe(true);
    expect(DEMUCS_STEMS.has('piano')).toBe(true);
    expect(isSeparableExtract({ stemType: 'guitar' })).toBe(true);
    expect(isSeparableExtract({ stemType: 'piano' })).toBe(true);
    const editingApiSrc = fs.readFileSync(path.join(APP_ROOT, 'src/lib/api/editing.ts'), 'utf8');
    const commitSrc = fs.readFileSync(path.join(APP_ROOT, 'src/components/daw/editor/commit.tsx'), 'utf8');
    expect(editingApiSrc).not.toContain('/api/editing/commit');
    expect(commitSrc).not.toContain("from '@/lib/api/editing'");
    const peaksSrc = fs.readFileSync(path.join(APP_ROOT, 'src/lib/audio/peaks.ts'), 'utf8');
    expect(peaksSrc).not.toContain('compose.wallets');
  });
});
