/**
 * Acoustic Git `A − B` Δ Audio Diff & Cherry-Pick Merge Engine (`doc/diff.ts`)
 * - Deterministic structural state diff across tracks, clips, devices, 8-band EQ,
 *   automation lanes, spatial coordinates, master bus/aux, and tempo/markers
 * - Pure immutable cherry-pick merge (`applySelectedHunks`) applying only user-selected hunks
 * - Concurrent offline Branch A / Branch B rendering, exact sample-accurate phase-null
 *   `deltaNull[ch][i] = audioB[ch][i] - audioA[ch][i]`, K-weighted BS.1770-4 LUFS delta,
 *   RMS/peak/correlation metrics, and contiguous audible-difference segment detection (> -60 dBFS)
 */

import {
  DEVICE_KIND_MAP,
  FADE_CURVE_MAP,
  MOD_SOURCE_KIND_MAP,
  SEND_TAP_MAP,
  encodeDeviceParams,
  resolveDeviceParamId,
  scaleAutomationPoint,
} from '@rawchunks/dsp';
import { parseWav } from '../../audio/decode';
import { getCachedDecodedAudioBuffer, getDecodedAudioBuffer } from '../../audio/fetch';
import {
  SPATIAL_PARAM_TO_ORBIT_ID,
  decodeIrFloat32Base64,
  encodeDrumVoice,
  expandDrumChokeParams,
  scaleDeviceAutomationPoint,
} from '../host';
import {
  bytesToBase64,
  encodeOrb1Chunk,
  encodeRcstState,
  fetchHrirBytes,
  fetchPluginShelf,
  fetchPluginWasmBytes,
  fetchShelfAssetBytes,
  resolvePluginWeightAssetKey,
  wclapHost,
} from '../wclap';
import { DIM_SOLO_GAIN, hasDimmedAncestorBus, resolveGroupSoloState } from '../engine/graph';
import {
  buildPianoNotes,
  buildSequencerHits,
  buildStrudelEvents,
  resolveDrumChokeGroups,
} from '../engine/synths';
import {
  DEFAULT_BUS,
  DEFAULT_SPATIAL,
  ORBIT_PLUGIN_ID,
  VOCODER_PLUGIN_ID,
  createSynthDevice,
  encodeSynthWave,
  encodeWarpMode,
  isInstrumentPlugin,
  isOrbitPluginDevice,
  isSynthPluginDevice,
  spatialToOrbitParams,
  type AutomationLane,
  type AuxReturns,
  type DAWClip,
  type DAWState,
  type DAWTrack,
  type Device,
  type Marker,
  type PitchBlob,
  type SongScore,
} from '../types';
import type {
  BounceWorkerResponse,
  OfflineBounceClip,
  OfflineBounceCommand,
  OfflineBouncePitchBlobSlot,
  OfflineBounceReverbIrSlot,
  OfflineBounceWclapSlot,
} from '../worker/bounce';
import { callBounceWorker } from '../worker/pool';

export type BranchHunkKind =
  | 'track'
  | 'clip'
  | 'device'
  | 'eq'
  | 'automation'
  | 'master'
  | 'spatial'
  | 'tempo'
  | 'sculpt'
  | 'section';

export interface BranchHunk {
  id: string;
  kind: BranchHunkKind;
  trackId?: string;
  trackName?: string;
  summary: string;
  before: unknown;
  after: unknown;
  selected: boolean;
}

export interface AudibleDiffSegment {
  startSec: number;
  endSec: number;
  peakDb: number;
}

export interface AcousticDiffResult {
  branchAId: string;
  branchBId: string;
  hunks: BranchHunk[];
  audioA: Float32Array[];
  audioB: Float32Array[];
  deltaNull: Float32Array[];
  sampleRate: number;
  rmsDeltaDb: number;
  peakDeltaDb: number;
  lufsDelta: number;
  nullCorrelation: number;
  audibleDiffSegments: AudibleDiffSegment[];
}

export interface BranchMarker {
  name: string;
  time: number;
  color?: string;
}

export type BranchStateSnapshot = Partial<
  Pick<
    DAWState,
    | 'songId'
    | 'songTitle'
    | 'tracks'
    | 'automationLanes'
    | 'modRoutes'
    | 'auxReturns'
    | 'auxBuses'
    | 'tempoMap'
    | 'meterMap'
    | 'vcaGroups'
    | 'modMacros'
    | 'modSources'
    | 'globalModRoutes'
    | 'sectionEdits'
    | 'originals'
    | 'dimSolo'
    | 'monoMaster'
    | 'bpm'
    | 'timeSignature'
    | 'duration'
    | 'songScore'
  >
> & {
  branchId?: string;
  markers?: Array<BranchMarker | Marker>;
};

export type DawBranchState = BranchStateSnapshot;

export interface RenderedBranchAudio {
  channels: Float32Array[];
  sampleRate: number;
}

export type BranchRenderFn = (
  state: BranchStateSnapshot,
  opts: { sampleRate: number; maxSec: number },
) => Promise<RenderedBranchAudio | Float32Array[] | AudioBuffer>;

export interface ComputeAcousticDiffOptions {
  stateA: BranchStateSnapshot;
  stateB: BranchStateSnapshot;
  branchAId?: string;
  branchBId?: string;
  renderFn?: BranchRenderFn;
  sampleRate?: number;
  maxSec?: number;
}

// ---------- Deterministic Canonical Equality & Deep Clone Helpers ----------

function deepClone<T>(val: T): T {
  if (val === null || val === undefined || typeof val !== 'object') return val;
  if (val instanceof Float32Array) return new Float32Array(val) as unknown as T;
  if (val instanceof Uint8Array) return new Uint8Array(val) as unknown as T;
  if (Array.isArray(val)) return val.map((item) => deepClone(item)) as unknown as T;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    if (k === 'buffer') {
      // Preserve AudioBuffer reference without attempting JSON/structured clone
      out[k] = v;
    } else {
      out[k] = deepClone(v);
    }
  }
  return out as T;
}

function stableEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a === 'number' && typeof b === 'number') {
    return Math.abs(a - b) <= 1e-6;
  }
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!stableEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA).filter((k) => k !== 'buffer' && objA[k] !== undefined);
  const keysB = Object.keys(objB).filter((k) => k !== 'buffer' && objB[k] !== undefined);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    if (!Object.prototype.hasOwnProperty.call(objB, k)) return false;
    if (!stableEqual(objA[k], objB[k])) return false;
  }
  return true;
}

function stripClipTransient(clip: DAWClip): Omit<DAWClip, 'buffer' | 'peaks'> {
  const { buffer: _b, peaks: _p, ...rest } = clip;
  return rest;
}

function extractTrackMixProps(track: DAWTrack) {
  return {
    name: track.name,
    volume: track.volume,
    pan: track.pan,
    muted: track.muted,
    solo: track.solo,
    bus: track.bus,
  };
}

function findMasterEqDevice(tracks?: readonly DAWTrack[]): Device | null {
  const master = tracks?.find((t) => t.id === 'master');
  return master?.devices?.find((d) => d.kind === 'eq') ?? null;
}

function findMasterLimiterDevice(tracks?: readonly DAWTrack[]): Device | null {
  const master = tracks?.find((t) => t.id === 'master');
  const devs = master?.devices ?? [];
  for (let i = devs.length - 1; i >= 0; i--) {
    if (devs[i].kind === 'limiter') return devs[i];
  }
  return null;
}

// ---------- 1. Structural State Diff (`computeStateHunks`) ----------

/**
 * Computes a deterministic ordered list of cherry-pickable structural hunks between Branch A and Branch B.
 */
export function computeStateHunks(
  stateA: BranchStateSnapshot,
  stateB: BranchStateSnapshot,
): BranchHunk[] {
  const hunks: BranchHunk[] = [];

  // 1. Tempo, Time Signature & Markers
  if (
    stateA.bpm !== undefined &&
    stateB.bpm !== undefined &&
    Math.abs(stateA.bpm - stateB.bpm) > 1e-4
  ) {
    hunks.push({
      id: 'tempo:bpm',
      kind: 'tempo',
      summary: `Tempo ${Number(stateA.bpm.toFixed(1))} → ${Number(stateB.bpm.toFixed(1))} BPM`,
      before: stateA.bpm,
      after: stateB.bpm,
      selected: true,
    });
  }

  if (
    stateA.timeSignature &&
    stateB.timeSignature &&
    !stableEqual(stateA.timeSignature, stateB.timeSignature)
  ) {
    hunks.push({
      id: 'tempo:timeSignature',
      kind: 'tempo',
      summary: `Time signature ${stateA.timeSignature[0]}/${stateA.timeSignature[1]} → ${stateB.timeSignature[0]}/${stateB.timeSignature[1]}`,
      before: deepClone(stateA.timeSignature),
      after: deepClone(stateB.timeSignature),
      selected: true,
    });
  }

  const markersA = stateA.markers ?? stateA.songScore?.sections;
  const markersB = stateB.markers ?? stateB.songScore?.sections;
  if ((markersA || markersB) && !stableEqual(markersA ?? [], markersB ?? [])) {
    hunks.push({
      id: 'tempo:markers',
      kind: 'tempo',
      summary: `Section markers updated (${(markersB ?? []).length} markers)`,
      before: deepClone(markersA ?? []),
      after: deepClone(markersB ?? []),
      selected: true,
    });
  }

  // 2. Canonical Master EQ (`master.devices` eq), Master Limiter (`master.devices` terminal limiter) & Aux Returns
  const eqDevA = findMasterEqDevice(stateA.tracks);
  const eqDevB = findMasterEqDevice(stateB.tracks);
  if ((eqDevA || eqDevB) && !stableEqual(eqDevA, eqDevB)) {
    hunks.push({
      id: 'master:eq',
      kind: 'eq',
      trackId: 'master',
      trackName: 'Master',
      summary: 'Master 8-band EQ changed',
      before: deepClone(eqDevA),
      after: deepClone(eqDevB),
      selected: true,
    });
  }

  const limDevA = findMasterLimiterDevice(stateA.tracks);
  const limDevB = findMasterLimiterDevice(stateB.tracks);
  if ((limDevA || limDevB) && !stableEqual(limDevA, limDevB)) {
    hunks.push({
      id: 'master:limiter',
      kind: 'master',
      trackId: 'master',
      trackName: 'Master',
      summary: 'Master limiter changed',
      before: deepClone(limDevA),
      after: deepClone(limDevB),
      selected: true,
    });
  }

  const dedicatedMasterDevIds = new Set<string>(
    [eqDevA?.id, eqDevB?.id, limDevA?.id, limDevB?.id].filter(
      (id): id is string => typeof id === 'string' && id.length > 0,
    ),
  );

  if ((stateA.auxReturns || stateB.auxReturns) && !stableEqual(stateA.auxReturns, stateB.auxReturns)) {
    hunks.push({
      id: 'master:aux',
      kind: 'master',
      trackId: 'master',
      trackName: 'Master',
      summary: 'Aux return channels updated',
      before: deepClone(stateA.auxReturns ?? null),
      after: deepClone(stateB.auxReturns ?? null),
      selected: true,
    });
  }

  // 3. Per-Track Diff (tracks, mix, clips, devices, EQ, spatial)
  const tracksA = stateA.tracks ?? [];
  const tracksB = stateB.tracks ?? [];
  const mapA = new Map(tracksA.map((t) => [t.id, t]));
  const mapB = new Map(tracksB.map((t) => [t.id, t]));
  const orderedTrackIds: string[] = [];
  for (const t of tracksA) orderedTrackIds.push(t.id);
  for (const t of tracksB) {
    if (!mapA.has(t.id)) orderedTrackIds.push(t.id);
  }

  for (const trackId of orderedTrackIds) {
    const tA = mapA.get(trackId);
    const tB = mapB.get(trackId);

    if (!tA && tB) {
      hunks.push({
        id: `track:${trackId}:added`,
        kind: 'track',
        trackId,
        trackName: tB.name,
        summary: `Added track "${tB.name}"`,
        before: null,
        after: deepClone(tB),
        selected: true,
      });
      continue;
    }
    if (tA && !tB) {
      hunks.push({
        id: `track:${trackId}:removed`,
        kind: 'track',
        trackId,
        trackName: tA.name,
        summary: `Removed track "${tA.name}"`,
        before: deepClone(tA),
        after: null,
        selected: true,
      });
      continue;
    }
    if (!tA || !tB) continue;

    // Track mix / bus routing
    const mixA = extractTrackMixProps(tA);
    const mixB = extractTrackMixProps(tB);
    if (!stableEqual(mixA, mixB)) {
      const volDiff = Math.abs(tA.volume - tB.volume) > 1e-4;
      const panDiff = Math.abs(tA.pan - tB.pan) > 1e-4;
      const detail = volDiff
        ? `level ${(tA.volume * 100).toFixed(0)}% → ${(tB.volume * 100).toFixed(0)}%`
        : panDiff
          ? `pan ${tA.pan.toFixed(2)} → ${tB.pan.toFixed(2)}`
          : 'channel strip updated';
      hunks.push({
        id: `track:${trackId}:mix`,
        kind: trackId === 'master' ? 'master' : 'track',
        trackId,
        trackName: tB.name,
        summary: `${tB.name}: ${detail}`,
        before: deepClone(mixA),
        after: deepClone(mixB),
        selected: true,
      });
    }

    // Track clips
    const clipsA = new Map((tA.clips ?? []).map((c) => [c.id, c]));
    const clipsB = new Map((tB.clips ?? []).map((c) => [c.id, c]));
    const clipIds = [...new Set([...clipsA.keys(), ...clipsB.keys()])];
    for (const cid of clipIds) {
      const cA = clipsA.get(cid);
      const cB = clipsB.get(cid);
      const cleanA = cA ? stripClipTransient(cA) : null;
      const cleanB = cB ? stripClipTransient(cB) : null;
      if (!stableEqual(cleanA, cleanB)) {
        const verb = !cA ? 'added clip' : !cB ? 'removed clip' : 'edited clip';
        hunks.push({
          id: `clip:${trackId}:${cid}`,
          kind: 'clip',
          trackId,
          trackName: tB.name,
          summary: `${tB.name}: ${verb} "${(cB ?? cA)!.name}"`,
          before: deepClone(cleanA),
          after: deepClone(cleanB),
          selected: true,
        });
      }
    }

    // Track devices & track EQ
    const devsA = new Map((tA.devices ?? []).map((d) => [d.id, d]));
    const devsB = new Map((tB.devices ?? []).map((d) => [d.id, d]));
    const devIds = [...new Set([...devsA.keys(), ...devsB.keys()])];
    for (const did of devIds) {
      if (trackId === 'master' && dedicatedMasterDevIds.has(did)) continue;
      const dA = devsA.get(did) ?? null;
      const dB = devsB.get(did) ?? null;
      if (!stableEqual(dA, dB)) {
        const refDev = (dB ?? dA)!;
        const kind: BranchHunkKind = refDev.kind === 'eq' ? 'eq' : 'device';
        const verb = !dA ? 'added' : !dB ? 'removed' : 'updated';
        hunks.push({
          id: `${kind}:${trackId}:${did}`,
          kind,
          trackId,
          trackName: tB.name,
          summary: `${tB.name}: ${verb} ${refDev.name}`,
          before: deepClone(dA),
          after: deepClone(dB),
          selected: true,
        });
      }
    }

    // Track spatial positioning & orbit trajectory
    if ((tA.spatial || tB.spatial) && !stableEqual(tA.spatial ?? null, tB.spatial ?? null)) {
      hunks.push({
        id: `spatial:${trackId}`,
        kind: 'spatial',
        trackId,
        trackName: tB.name,
        summary: `${tB.name}: spatial placement updated`,
        before: deepClone(tA.spatial ?? null),
        after: deepClone(tB.spatial ?? null),
        selected: true,
      });
    }

    // Track waveform sculpt curves & anchors (Domain 9: sculpt)
    if ((tA.sculpt || tB.sculpt) && !stableEqual(tA.sculpt ?? null, tB.sculpt ?? null)) {
      hunks.push({
        id: `sculpt:${trackId}`,
        kind: 'sculpt',
        trackId,
        trackName: tB.name,
        summary: `${tB.name}: waveform sculpt updated`,
        before: deepClone(tA.sculpt ?? null),
        after: deepClone(tB.sculpt ?? null),
        selected: true,
      });
    }

    // Track Main/Alt revisions
    if ((tA.revisions || tB.revisions) && !stableEqual(tA.revisions ?? null, tB.revisions ?? null)) {
      hunks.push({
        id: `track:${trackId}:revisions`,
        kind: 'track',
        trackId,
        trackName: tB.name,
        summary: `${tB.name}: Main/Alt revisions updated`,
        before: deepClone(tA.revisions ?? null),
        after: deepClone(tB.revisions ?? null),
        selected: true,
      });
    }
  }

  // 4. Section edits (Domain 10: sectionEdits)
  const sectionsA = new Map((stateA.sectionEdits ?? []).map((e) => [e.id, e]));
  const sectionsB = new Map((stateB.sectionEdits ?? []).map((e) => [e.id, e]));
  const sectionIds = [...new Set([...sectionsA.keys(), ...sectionsB.keys()])];
  for (const secId of sectionIds) {
    const sA = sectionsA.get(secId) ?? null;
    const sB = sectionsB.get(secId) ?? null;
    if (!stableEqual(sA, sB)) {
      const refSec = (sB ?? sA)!;
      const verb = !sA ? 'added' : !sB ? 'removed' : 'updated';
      hunks.push({
        id: `section:${secId}`,
        kind: 'section',
        trackId: 'master',
        trackName: 'Master',
        summary: `Section edit (${refSec.region.start.toFixed(1)}s–${refSec.region.end.toFixed(1)}s) ${verb}`,
        before: deepClone(sA),
        after: deepClone(sB),
        selected: true,
      });
    }
  }

  // 5. Automation lanes
  const lanesA = new Map((stateA.automationLanes ?? []).map((l) => [l.id, l]));
  const lanesB = new Map((stateB.automationLanes ?? []).map((l) => [l.id, l]));
  const laneIds = [...new Set([...lanesA.keys(), ...lanesB.keys()])];
  for (const laneId of laneIds) {
    const lA = lanesA.get(laneId) ?? null;
    const lB = lanesB.get(laneId) ?? null;
    if (!stableEqual(lA, lB)) {
      const refLane = (lB ?? lA)!;
      const trackName = mapB.get(refLane.trackId)?.name ?? mapA.get(refLane.trackId)?.name ?? refLane.trackId;
      const verb = !lA ? 'added' : !lB ? 'removed' : 'updated';
      hunks.push({
        id: `automation:${laneId}`,
        kind: 'automation',
        trackId: refLane.trackId,
        trackName,
        summary: `${trackName}: ${verb} ${refLane.param} automation`,
        before: deepClone(lA),
        after: deepClone(lB),
        selected: true,
      });
    }
  }

  return hunks;
}

// ---------- 2. Immutable Cherry-Pick Merge (`applySelectedHunks`) ----------

/**
 * Pure immutable cherry-pick merge: applies ONLY the user-checked hunks from `incomingState`
 * onto a cloned copy of `baseState`, leaving both inputs untouched.
 */
export function applySelectedHunks(
  baseState: BranchStateSnapshot,
  incomingState: BranchStateSnapshot,
  selectedHunkIds: Iterable<string>,
): Partial<Omit<DAWState, 'markers'>> & { markers?: Array<BranchMarker | Marker> } {
  const selected = new Set(selectedHunkIds);
  const allHunks = computeStateHunks(baseState, incomingState);
  const chosen = allHunks.filter((h) => selected.has(h.id));

  let nextTracks: DAWTrack[] = (baseState.tracks ?? []).map((t) => deepClone(t));
  let nextAutomation: AutomationLane[] = (baseState.automationLanes ?? []).map((l) => deepClone(l));
  let nextSectionEdits = (baseState.sectionEdits ?? []).map((e) => deepClone(e));
  let nextAux: AuxReturns | undefined = baseState.auxReturns ? deepClone(baseState.auxReturns) : undefined;
  let nextBpm = baseState.bpm;
  let nextTimeSignature = baseState.timeSignature ? ([...baseState.timeSignature] as [number, number]) : undefined;
  let nextMarkers = baseState.markers ? deepClone(baseState.markers) : undefined;
  let nextSongScore: SongScore | null | undefined = baseState.songScore
    ? deepClone(baseState.songScore)
    : baseState.songScore;

  const incomingTracksMap = new Map((incomingState.tracks ?? []).map((t) => [t.id, t]));
  const incomingLanesMap = new Map((incomingState.automationLanes ?? []).map((l) => [l.id, l]));
  const incomingSectionsMap = new Map((incomingState.sectionEdits ?? []).map((e) => [e.id, e]));

  for (const hunk of chosen) {
    if (hunk.id === 'tempo:bpm' && incomingState.bpm !== undefined) {
      nextBpm = incomingState.bpm;
    } else if (hunk.id === 'tempo:timeSignature' && incomingState.timeSignature) {
      nextTimeSignature = [...incomingState.timeSignature] as [number, number];
    } else if (hunk.id === 'tempo:markers') {
      if (incomingState.markers !== undefined) {
        nextMarkers = deepClone(incomingState.markers);
      } else if (incomingState.songScore?.sections && nextSongScore) {
        nextSongScore = {
          ...nextSongScore,
          sections: deepClone(incomingState.songScore.sections),
        };
      }
    } else if (hunk.id === 'master:eq') {
      const incEq = findMasterEqDevice(incomingState.tracks);
      nextTracks = nextTracks.map((t) => {
        if (t.id !== 'master') return t;
        const devs = [...(t.devices ?? [])];
        const eqIdx = devs.findIndex((d) => d.kind === 'eq');
        if (!incEq) {
          return eqIdx >= 0 ? { ...t, devices: devs.filter((_, idx) => idx !== eqIdx) } : t;
        }
        if (eqIdx >= 0) devs[eqIdx] = deepClone(incEq);
        else devs.unshift(deepClone(incEq));
        return { ...t, devices: devs };
      });
    } else if (hunk.id === 'master:limiter') {
      const incLim = findMasterLimiterDevice(incomingState.tracks);
      nextTracks = nextTracks.map((t) => {
        if (t.id !== 'master') return t;
        const devs = [...(t.devices ?? [])];
        let limIdx = -1;
        for (let i = devs.length - 1; i >= 0; i--) {
          if (devs[i].kind === 'limiter') {
            limIdx = i;
            break;
          }
        }
        if (!incLim) {
          return limIdx >= 0 ? { ...t, devices: devs.filter((_, idx) => idx !== limIdx) } : t;
        }
        if (limIdx >= 0) devs[limIdx] = deepClone(incLim);
        else devs.push(deepClone(incLim));
        return { ...t, devices: devs };
      });
    } else if (hunk.id === 'master:aux' && incomingState.auxReturns) {
      nextAux = deepClone(incomingState.auxReturns);
    } else if (hunk.id.endsWith(':added') && hunk.trackId) {
      const inc = incomingTracksMap.get(hunk.trackId);
      if (inc && !nextTracks.some((t) => t.id === inc.id)) {
        nextTracks = [...nextTracks, deepClone(inc)];
      }
    } else if (hunk.id.endsWith(':removed') && hunk.trackId) {
      nextTracks = nextTracks.filter((t) => t.id !== hunk.trackId);
    } else if (hunk.id.endsWith(':mix') && hunk.trackId) {
      const inc = incomingTracksMap.get(hunk.trackId);
      if (inc) {
        const incVol = inc.mixer?.volume ?? inc.volume;
        const incPan = inc.mixer?.pan ?? inc.pan;
        const incMuted = Boolean(inc.mixer?.muted ?? inc.muted);
        const incSolo = Boolean(inc.mixer?.solo ?? inc.solo);
        nextTracks = nextTracks.map((t) =>
          t.id === hunk.trackId
            ? {
                ...t,
                name: inc.name,
                volume: incVol,
                pan: incPan,
                muted: incMuted,
                solo: incSolo,
                mixer: {
                  volume: incVol,
                  pan: incPan,
                  muted: incMuted,
                  solo: incSolo,
                },
                ...(inc.bus ? { bus: deepClone(inc.bus) } : {}),
              }
            : t,
        );
      }
    } else if (hunk.id.startsWith('clip:') && hunk.trackId) {
      const clipId = hunk.id.slice(`clip:${hunk.trackId}:`.length);
      const incClip = incomingTracksMap.get(hunk.trackId)?.clips?.find((c) => c.id === clipId);
      nextTracks = nextTracks.map((t) => {
        if (t.id !== hunk.trackId) return t;
        const currentClips = t.clips ?? [];
        if (!incClip) {
          return { ...t, clips: currentClips.filter((c) => c.id !== clipId) };
        }
        const exists = currentClips.some((c) => c.id === clipId);
        return {
          ...t,
          clips: exists
            ? currentClips.map((c) => (c.id === clipId ? deepClone(incClip) : c))
            : [...currentClips, deepClone(incClip)],
        };
      });
    } else if ((hunk.id.startsWith('device:') || hunk.id.startsWith('eq:')) && hunk.trackId) {
      const prefix = hunk.id.startsWith('eq:') ? `eq:${hunk.trackId}:` : `device:${hunk.trackId}:`;
      const devId = hunk.id.slice(prefix.length);
      const incDev = incomingTracksMap.get(hunk.trackId)?.devices?.find((d) => d.id === devId);
      nextTracks = nextTracks.map((t) => {
        if (t.id !== hunk.trackId) return t;
        const currentDevs: Device[] = t.devices ?? [];
        if (!incDev) {
          return { ...t, devices: currentDevs.filter((d) => d.id !== devId) };
        }
        const exists = currentDevs.some((d) => d.id === devId);
        return {
          ...t,
          devices: exists
            ? currentDevs.map((d) => (d.id === devId ? deepClone(incDev) : d))
            : [...currentDevs, deepClone(incDev)],
        };
      });
    } else if (hunk.id.startsWith('spatial:') && hunk.trackId) {
      const incSpatial = incomingTracksMap.get(hunk.trackId)?.spatial;
      nextTracks = nextTracks.map((t) =>
        t.id === hunk.trackId
          ? { ...t, spatial: incSpatial ? deepClone(incSpatial) : undefined }
          : t,
      );
    } else if (hunk.id.endsWith(':revisions') && hunk.trackId) {
      const incRevisions = incomingTracksMap.get(hunk.trackId)?.revisions;
      nextTracks = nextTracks.map((t) =>
        t.id === hunk.trackId
          ? { ...t, revisions: incRevisions ? deepClone(incRevisions) : undefined }
          : t,
      );
    } else if (hunk.id.startsWith('sculpt:') && hunk.trackId) {
      const incSculpt = incomingTracksMap.get(hunk.trackId)?.sculpt;
      nextTracks = nextTracks.map((t) =>
        t.id === hunk.trackId
          ? { ...t, sculpt: incSculpt ? deepClone(incSculpt) : undefined }
          : t,
      );
    } else if (hunk.id.startsWith('section:')) {
      const secId = hunk.id.slice('section:'.length);
      const incSec = incomingSectionsMap.get(secId);
      if (!incSec) {
        nextSectionEdits = nextSectionEdits.filter((e) => e.id !== secId);
      } else {
        const exists = nextSectionEdits.some((e) => e.id === secId);
        nextSectionEdits = exists
          ? nextSectionEdits.map((e) => (e.id === secId ? deepClone(incSec) : e))
          : [...nextSectionEdits, deepClone(incSec)];
      }
    } else if (hunk.id.startsWith('automation:')) {
      const laneId = hunk.id.slice('automation:'.length);
      const incLane = incomingLanesMap.get(laneId);
      if (!incLane) {
        nextAutomation = nextAutomation.filter((l) => l.id !== laneId);
      } else {
        const exists = nextAutomation.some((l) => l.id === laneId);
        nextAutomation = exists
          ? nextAutomation.map((l) => (l.id === laneId ? deepClone(incLane) : l))
          : [...nextAutomation, deepClone(incLane)];
      }
    }
  }

  return {
    tracks: nextTracks,
    ...(baseState.automationLanes !== undefined || nextAutomation.length > 0
      ? { automationLanes: nextAutomation }
      : {}),
    ...(baseState.sectionEdits !== undefined || nextSectionEdits.length > 0
      ? { sectionEdits: nextSectionEdits }
      : {}),
    ...(nextAux ? { auxReturns: nextAux } : {}),
    ...(nextBpm !== undefined ? { bpm: nextBpm } : {}),
    ...(nextTimeSignature ? { timeSignature: nextTimeSignature } : {}),
    ...(nextSongScore !== undefined ? { songScore: nextSongScore } : {}),
    ...(nextMarkers !== undefined ? { markers: nextMarkers } : {}),
  };
}

// ---------- 3. BS.1770-4 K-Weighted Loudness & Acoustic Δ Metrics ----------

function runBiquad(
  input: Float32Array,
  b0: number,
  b1: number,
  b2: number,
  a1: number,
  a2: number,
): Float32Array {
  const out = new Float32Array(input.length);
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  for (let i = 0; i < input.length; i++) {
    const x0 = input[i];
    const y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    out[i] = y0;
    x2 = x1;
    x1 = x0;
    y2 = y1;
    y1 = y0;
  }
  return out;
}

/**
 * Computes ITU-R BS.1770-4 K-weighted integrated loudness (LUFS) for stereo Float32 buffers.
 */
export function measureKWeightedLufs(channels: readonly Float32Array[], sampleRate = 48000): number {
  const left = channels[0];
  const right = channels[1] ?? left;
  if (!left || left.length === 0) return -70;
  const n = Math.min(left.length, right.length);

  // Stage 1: ITU-R BS.1770-4 head-effect high-shelf (+4 dB @ 1681.97 Hz)
  // Stage 2: RLB high-pass (38.14 Hz) — exact coefficients at 48 kHz (scaled bilinearly if SR differs)
  const sr = Math.max(8000, sampleRate);
  const f0Shelf = 1681.974450955533;
  const gShelf = 3.999843853973347;
  const qShelf = 0.7071752369554196;
  const k1 = Math.tan((Math.PI * f0Shelf) / sr);
  const vh = Math.pow(10, gShelf / 20);
  const vb = Math.pow(vh, 0.4996667741545416);
  const a0_1 = 1 + k1 / qShelf + k1 * k1;
  const b0_1 = (vh + (vb * k1) / qShelf + k1 * k1) / a0_1;
  const b1_1 = (2 * (k1 * k1 - vh)) / a0_1;
  const b2_1 = (vh - (vb * k1) / qShelf + k1 * k1) / a0_1;
  const a1_1 = (2 * (k1 * k1 - 1)) / a0_1;
  const a2_1 = (1 - k1 / qShelf + k1 * k1) / a0_1;

  const f0Hp = 38.13547087602444;
  const qHp = 0.5003270373238773;
  const k2 = Math.tan((Math.PI * f0Hp) / sr);
  const a0_2 = 1 + k2 / qHp + k2 * k2;
  const b0_2 = 1 / a0_2;
  const b1_2 = -2 / a0_2;
  const b2_2 = 1 / a0_2;
  const a1_2 = (2 * (k2 * k2 - 1)) / a0_2;
  const a2_2 = (1 - k2 / qHp + k2 * k2) / a0_2;

  const kl = runBiquad(runBiquad(left.subarray(0, n), b0_1, b1_1, b2_1, a1_1, a2_1), b0_2, b1_2, b2_2, a1_2, a2_2);
  const kr = runBiquad(runBiquad(right.subarray(0, n), b0_1, b1_1, b2_1, a1_1, a2_1), b0_2, b1_2, b2_2, a1_2, a2_2);

  const blockFrames = Math.max(1, Math.round(sr * 0.4));
  const hopFrames = Math.max(1, Math.round(sr * 0.1));
  const energies: number[] = [];

  if (n < blockFrames) {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += kl[i] * kl[i] + kr[i] * kr[i];
    const mean = sum / n;
    if (mean <= 1e-12) return -70;
    return Math.max(-70, -0.691 + 10 * Math.log10(mean));
  }

  for (let start = 0; start + blockFrames <= n; start += hopFrames) {
    let sum = 0;
    for (let i = start; i < start + blockFrames; i++) {
      sum += kl[i] * kl[i] + kr[i] * kr[i];
    }
    const mean = sum / blockFrames;
    const blockLufs = -0.691 + 10 * Math.log10(Math.max(1e-12, mean));
    if (blockLufs > -70) {
      energies.push(mean);
    }
  }
  if (energies.length === 0) return -70;

  const avgAbs = energies.reduce((a, b) => a + b, 0) / energies.length;
  const relGate = -0.691 + 10 * Math.log10(Math.max(1e-12, avgAbs)) - 10;
  let relSum = 0;
  let relCount = 0;
  for (const e of energies) {
    const lufs = -0.691 + 10 * Math.log10(Math.max(1e-12, e));
    if (lufs >= relGate) {
      relSum += e;
      relCount += 1;
    }
  }
  if (relCount === 0) return -70;
  return Math.max(-70, -0.691 + 10 * Math.log10(Math.max(1e-12, relSum / relCount)));
}

function measureRmsAndPeak(channels: readonly Float32Array[]): { rmsDb: number; peakDb: number; energy: number } {
  let sumSq = 0;
  let count = 0;
  let peak = 0;
  for (const ch of channels) {
    for (let i = 0; i < ch.length; i++) {
      const v = ch[i];
      const abs = Math.abs(v);
      if (abs > peak) peak = abs;
      sumSq += v * v;
      count += 1;
    }
  }
  const rms = count > 0 ? Math.sqrt(sumSq / count) : 0;
  const rmsDb = rms > 1e-6 ? 20 * Math.log10(rms) : -120;
  const peakDb = peak > 1e-6 ? 20 * Math.log10(peak) : -120;
  return { rmsDb, peakDb, energy: sumSq };
}

function detectAudibleDiffSegments(
  deltaNull: readonly Float32Array[],
  sampleRate: number,
  thresholdDb = -60,
): AudibleDiffSegment[] {
  const frames = deltaNull[0]?.length ?? 0;
  if (frames === 0 || sampleRate <= 0) return [];
  const winFrames = Math.max(1, Math.round(sampleRate * 0.05)); // 50 ms windows
  const threshLin = Math.pow(10, thresholdDb / 20);
  const segments: AudibleDiffSegment[] = [];

  let activeStart = -1;
  let activePeak = 0;

  for (let start = 0; start < frames; start += winFrames) {
    const end = Math.min(frames, start + winFrames);
    let winPeak = 0;
    for (const ch of deltaNull) {
      for (let i = start; i < end; i++) {
        const a = Math.abs(ch[i]);
        if (a > winPeak) winPeak = a;
      }
    }
    if (winPeak > threshLin) {
      if (activeStart < 0) {
        activeStart = start;
        activePeak = winPeak;
      } else if (winPeak > activePeak) {
        activePeak = winPeak;
      }
    } else if (activeStart >= 0) {
      segments.push({
        startSec: Number((activeStart / sampleRate).toFixed(4)),
        endSec: Number((start / sampleRate).toFixed(4)),
        peakDb: Number((20 * Math.log10(Math.max(1e-6, activePeak))).toFixed(2)),
      });
      activeStart = -1;
      activePeak = 0;
    }
  }

  if (activeStart >= 0) {
    segments.push({
      startSec: Number((activeStart / sampleRate).toFixed(4)),
      endSec: Number((frames / sampleRate).toFixed(4)),
      peakDb: Number((20 * Math.log10(Math.max(1e-6, activePeak))).toFixed(2)),
    });
  }

  return segments;
}

const DIFF_AUTO_TARGET_TO_RUST: Record<string, number> = {
  volume: 0,
  volumedb: 0,
  pan: 1,
  trimdb: 2,
  trim: 2,
  hpfhz: 3,
  hpf: 3,
  width: 4,
  senda: 5,
  sendb: 6,
  deviceparam: 7,
  param: 7,
};

function isAsciiDigitsOnly(s: string): boolean {
  if (s.length === 0) return false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 48 || c > 57) return false;
  }
  return true;
}

/**
 * Default off-main-thread renderer delegating Branch A / B rendering to `worker/bounce.ts`
 * using the canonical `engine.wasm` C-ABI (`track_create`, `track_set_mixer`, `device_add`,
 * `device_set_param`, `track_add_placement`, Master EQ/Limiter, Spatial, Automation, & off-thread `.wclap`).
 */
export async function defaultBounceBranchRenderer(
  state: BranchStateSnapshot,
  opts: { sampleRate: number; maxSec: number },
): Promise<RenderedBranchAudio> {
  const sr = Math.max(8000, Math.round(opts.sampleRate || 48000));
  const durationSec = Math.max(0.1, Math.min(opts.maxSec, state.duration || 4));
  const bpm = typeof state.bpm === 'number' && Number.isFinite(state.bpm) && state.bpm > 0 ? state.bpm : 120;
  const [timeSigNum, timeSigDen] = state.timeSignature ?? [4, 4];

  const clips: OfflineBounceClip[] = [];
  const commands: OfflineBounceCommand[] = [];
  const wclapSlots: OfflineBounceWclapSlot[] = [];
  const pitchBlobs: OfflineBouncePitchBlobSlot[] = [];
  const reverbIrs: OfflineBounceReverbIrSlot[] = [];
  const transfers: Transferable[] = [];

  const dimSolo = Boolean(state.dimSolo);
  commands.push({ fn: 'engine_set_dim_solo', args: [dimSolo ? 1 : 0] });
  if (Array.isArray(state.tempoMap) && state.tempoMap.length > 0) {
    commands.push({ fn: 'tempo_clear', args: [] });
    for (const node of state.tempoMap) {
      commands.push({
        fn: 'tempo_add_node',
        args: [
          Math.max(0, Number(node.beat) || 0),
          Math.max(20, Math.min(360, Number(node.bpm) || bpm)),
          Number(node.curve) || 0,
        ],
      });
    }
  }
  if (Array.isArray(state.meterMap) && state.meterMap.length > 0) {
    commands.push({ fn: 'meter_clear', args: [] });
    for (const node of state.meterMap) {
      commands.push({
        fn: 'meter_add_node',
        args: [
          Math.max(0, Math.round(node.bar || 0)),
          Math.max(1, Math.round(node.num || timeSigNum)),
          Math.max(1, Math.round(node.den || timeSigDen)),
        ],
      });
    }
  }
  const soloedVcaIndices = new Set<number>();
  if (Array.isArray(state.vcaGroups)) {
    for (const vca of state.vcaGroups) {
      const idx = Math.max(0, Math.min(15, Math.round(vca.index)));
      commands.push({ fn: 'vca_set_gain', args: [idx, Math.max(0, Math.min(2.0, Number.isFinite(vca.gain) ? vca.gain : 1))] });
      commands.push({ fn: 'vca_set_mute', args: [idx, vca.muted ? 1 : 0] });
      commands.push({ fn: 'vca_set_solo', args: [idx, vca.solo ? 1 : 0] });
      if (vca.solo) soloedVcaIndices.add(idx);
    }
  }
  const hasVcaSolo = soloedVcaIndices.size > 0;

  const tracks = state.tracks ?? [];
  const trackNumIds = new Map<string, number>([['master', 0]]);
  let nextTrackNum = 1;
  const getTrackNum = (id: string): number => {
    const hit = trackNumIds.get(id);
    if (hit !== undefined) return hit;
    const assigned = nextTrackNum++;
    trackNumIds.set(id, assigned);
    commands.push({ fn: 'track_create', args: [assigned] });
    return assigned;
  };
  for (const track of tracks) {
    getTrackNum(track.id);
  }

  let auxANum = -1;
  let auxBNum = -1;
  if (state.auxReturns) {
    auxANum = getTrackNum('__aux_a__');
    auxBNum = getTrackNum('__aux_b__');
    commands.push({ fn: 'aux_assign', args: [auxANum, auxBNum] });
  }
  if (state.auxBuses) {
    for (const [idxStr, auxTrackId] of Object.entries(state.auxBuses)) {
      const auxIdx = Number(idxStr);
      if (!Number.isFinite(auxIdx) || auxIdx < 2 || auxIdx >= 16 || !auxTrackId) continue;
      const auxNum = trackNumIds.get(auxTrackId);
      if (auxNum !== undefined) {
        commands.push({ fn: 'aux_set_bus', args: [Math.round(auxIdx), auxNum] });
      }
    }
  }

  let nextClipId = 1;
  let nextSlotId = 1;
  const deviceSlotMap = new Map<string, number>();
  const getSlotId = (trackId: string, devId: string): number => {
    const key = `${trackId}:${devId}`;
    const hit = deviceSlotMap.get(key);
    if (hit !== undefined) return hit;
    const assigned = nextSlotId++;
    deviceSlotMap.set(key, assigned);
    return assigned;
  };

  let shelfPromise: ReturnType<typeof fetchPluginShelf> | null = null;
  const resolveWclapBytes = async (dev: Device): Promise<ArrayBuffer | null> => {
    const liveInst = wclapHost.getInstance(dev.id);
    if (liveInst?.manifest.wasmBytes) return liveInst.manifest.wasmBytes.slice(0);
    if (liveInst?.manifest.moduleWasmUrl) return fetchPluginWasmBytes(liveInst.manifest.moduleWasmUrl);
    if (!dev.pluginId) return null;
    if (!shelfPromise) shelfPromise = fetchPluginShelf();
    const shelf = await shelfPromise;
    const manifest = shelf.find((m) => m.id === dev.pluginId);
    if (!manifest) return null;
    if (manifest.wasmBytes) return manifest.wasmBytes.slice(0);
    if (manifest.moduleWasmUrl) return fetchPluginWasmBytes(manifest.moduleWasmUrl);
    return null;
  };

  let cachedDiffHrir: Uint8Array | null = null;
  const resolveDiffHrir = async (): Promise<Uint8Array> => {
    if (cachedDiffHrir) return cachedDiffHrir.slice();
    cachedDiffHrir = await fetchHrirBytes();
    return cachedDiffHrir.slice();
  };
  const cachedDiffWeights = new Map<'amp' | 'denoise', Uint8Array>();
  const resolveDiffWeights = async (assetKey: 'amp' | 'denoise'): Promise<Uint8Array> => {
    const hit = cachedDiffWeights.get(assetKey);
    if (hit) return hit.slice();
    const loaded = await fetchShelfAssetBytes(assetKey);
    cachedDiffWeights.set(assetKey, loaded);
    return loaded.slice();
  };

  const wclapSlotsByTrack = new Map<string, OfflineBounceWclapSlot[]>();
  const mountedInstruments = new Map<string, Set<'synth' | 'drums' | 'sampler'>>();
  const markInstrument = (trackId: string, kind: 'synth' | 'drums' | 'sampler') => {
    let set = mountedInstruments.get(trackId);
    if (!set) {
      set = new Set();
      mountedInstruments.set(trackId, set);
    }
    set.add(kind);
  };
  let scheduledInstrumentEvents = 0;
  let nextMpeChannel = 1;

  const mountDevice = async (
    trackId: string,
    tid: number,
    dev: Device,
    insertIndexOverride?: number,
  ): Promise<void> => {
    if (!dev.enabled || dev.bypassed) return;
    const slotId = getSlotId(trackId, dev.id);
    if (dev.kind === 'wclap') {
      const bytes = await resolveWclapBytes(dev);
      if (!bytes) return;
      const wasmBytes = new Uint8Array(bytes.slice(0));
      const hrirBytes = dev.pluginId === ORBIT_PLUGIN_ID ? await resolveDiffHrir() : undefined;
      const weightKey = resolvePluginWeightAssetKey(dev.pluginId);
      const weightsBytes = weightKey ? await resolveDiffWeights(weightKey) : undefined;
      const shelfEntry = dev.pluginId
        ? (wclapHost.getInstance(dev.id)?.manifest ?? (await (shelfPromise ?? (shelfPromise = fetchPluginShelf()))).find((m) => m.id === dev.pluginId))
        : undefined;
      const stateBase64 = dev.stateBase64 ?? wclapHost.getInstanceState(dev.id);
      const numericParams: Array<{ id: number; value: number }> = [];
      for (const [pk, pv] of Object.entries(dev.params ?? {})) {
        if (isAsciiDigitsOnly(pk) && typeof pv === 'number' && Number.isFinite(pv)) {
          numericParams.push({ id: Number(pk), value: pv });
        }
      }
      const slot: OfflineBounceWclapSlot = {
        trackNumId: tid,
        slotId,
        ...(dev.pluginId ? { pluginId: dev.pluginId } : {}),
        ...(shelfEntry?.category ? { category: shelfEntry.category } : {}),
        wasmBytes,
        ...(hrirBytes ? { hrirBytes } : {}),
        ...(weightsBytes ? { weightsBytes } : {}),
        ...(stateBase64 ? { stateBase64 } : {}),
        ...(numericParams.length > 0 ? { params: numericParams } : {}),
        notes: [],
      };
      wclapSlots.push(slot);
      const trackSlots = wclapSlotsByTrack.get(trackId) ?? [];
      trackSlots.push(slot);
      wclapSlotsByTrack.set(trackId, trackSlots);
      transfers.push(wasmBytes.buffer);
      if (hrirBytes) transfers.push(hrirBytes.buffer);
      if (weightsBytes) transfers.push(weightsBytes.buffer);
      const wrapEncoded = encodeDeviceParams('wclap', dev.params ?? {});
      const isSynth = isSynthPluginDevice(dev);
      const insertIdx = insertIndexOverride ?? (isSynth ? 0 : -1);
      commands.push({ fn: 'device_add', args: [tid, slotId, DEVICE_KIND_MAP.wclap, insertIdx] });
      commands.push({ fn: 'device_set_bypass', args: [tid, slotId, 0] });
      commands.push({ fn: 'device_set_param', args: [tid, slotId, 0, wrapEncoded[0] ?? 1.0] });
      commands.push({ fn: 'device_set_param', args: [tid, slotId, 1, wrapEncoded[1] ?? 0.0] });
      commands.push({ fn: 'device_set_param', args: [tid, slotId, 2, 0] });
      commands.push({ fn: 'device_set_param', args: [tid, slotId, 3, 1.0] });
      if (isSynth) {
        markInstrument(trackId, 'synth');
      }
      return;
    }

    const kindCode = DEVICE_KIND_MAP[dev.kind as keyof typeof DEVICE_KIND_MAP];
    if (!kindCode) return;
    const isInst = dev.kind === 'drums' || dev.kind === 'sampler';
    const insertIdx = insertIndexOverride ?? (isInst ? 0 : -1);
    commands.push({ fn: 'device_add', args: [tid, slotId, kindCode, insertIdx] });
    commands.push({ fn: 'device_set_bypass', args: [tid, slotId, 0] });
    let paramsForEncode = dev.params ?? {};
    if (dev.kind === 'drums') {
      const { merged, chokeList } = expandDrumChokeParams(dev.params);
      paramsForEncode = merged;
      for (const c of chokeList) {
        commands.push({ fn: 'engine_drum_set_choke_group', args: [tid, c.voice, c.group] });
      }
    }
    const encoded = encodeDeviceParams(dev.kind, paramsForEncode);
    for (const [pid, val] of Object.entries(encoded)) {
      commands.push({ fn: 'device_set_param', args: [tid, slotId, Number(pid), val] });
    }
    if (dev.kind === 'reverb' && typeof dev.params?.irBase64 === 'string' && dev.params.irBase64.length > 0) {
      const irSamples = decodeIrFloat32Base64(dev.params.irBase64);
      const irChannels = Number(dev.params.irChannels) === 2 ? 2 : 1;
      if (irSamples.length >= irChannels) {
        reverbIrs.push({ trackNumId: tid, slotId, channels: irChannels, samples: irSamples });
        transfers.push(irSamples.buffer);
      }
    }
    if (isInst) {
      markInstrument(trackId, dev.kind as 'drums' | 'sampler');
    }
  };

  const {
    hasSolo,
    directSoloIds,
    effectiveSoloIds,
    ancestorBusOfSoloIds,
    soloedExtraAuxIds,
    auxFeedIds,
  } = resolveGroupSoloState(tracks, undefined, state.auxBuses);
  const hasExtraAuxSolo = soloedExtraAuxIds.size > 0;
  const tracksById = new Map(tracks.map((t) => [t.id, t]));

  for (const track of tracks) {
    const tid = getTrackNum(track.id);
    const isMaster = track.id === 'master';
    const vol = track.mixer?.volume ?? track.volume ?? 1.0;
    const pan = Math.max(-1, Math.min(1, track.mixer?.pan ?? track.pan ?? 0));
    const explicitMute = Boolean(track.mixer?.muted ?? track.muted) || track.mounted === false;
    const isDirectSolo = directSoloIds.has(track.id);
    const isVcaSoloed =
      hasVcaSolo &&
      typeof track.bus?.vcaIndex === 'number' &&
      soloedVcaIndices.has(Math.round(track.bus.vcaIndex));
    const isEffectiveSolo = effectiveSoloIds.has(track.id) || isVcaSoloed;
    const isExplicitlyMuted = explicitMute && !isDirectSolo && !ancestorBusOfSoloIds.has(track.id);
    const isAuxFeed = hasExtraAuxSolo && auxFeedIds.has(track.id) && !isExplicitlyMuted && !isEffectiveSolo;
    const wasmSolo =
      (hasExtraAuxSolo || hasVcaSolo) &&
      !isMaster &&
      effectiveSoloIds.has(track.id) &&
      !isExplicitlyMuted;
    const bus = { ...DEFAULT_BUS, ...(track.bus ?? {}) };
    const isSoloSafe = Boolean(bus.soloSafe);
    const outBusNum =
      bus.outBus && bus.outBus !== 'master' && trackNumIds.has(bus.outBus)
        ? trackNumIds.get(bus.outBus)!
        : 0;
    const scNum =
      bus.sidechainSource && bus.sidechainSource !== 'none' && trackNumIds.has(bus.sidechainSource)
        ? trackNumIds.get(bus.sidechainSource)!
        : -1;
    const effectiveMute = isMaster
      ? isExplicitlyMuted
      : isExplicitlyMuted || (hasSolo && !isEffectiveSolo && !isAuxFeed && !isSoloSafe && !dimSolo);
    const dimScale =
      !isMaster && !effectiveMute && hasSolo && !isEffectiveSolo && !isAuxFeed && !isSoloSafe && dimSolo
        ? hasExtraAuxSolo || hasVcaSolo || hasDimmedAncestorBus(track.id, tracksById, effectiveSoloIds)
          ? 1.0
          : DIM_SOLO_GAIN
        : 1.0;
    const effectiveMono = !isMaster && Boolean(bus.mono);
    const width = effectiveMono ? 0.0 : bus.width;

    commands.push({
      fn: 'track_set_mixer',
      args: [
        tid,
        effectiveMute ? 0 : vol * dimScale,
        pan,
        bus.trimDb,
        bus.hpfHz,
        width,
        bus.polarity ? 1 : 0,
        effectiveMono ? 1 : 0,
        effectiveMute ? 1 : 0,
        wasmSolo ? 1 : 0,
        isMaster ? 0 : bus.dim ? 1 : 0,
        bus.sendA,
        bus.sendB,
        outBusNum,
        scNum,
      ],
    });
    if (bus.soloSafe) {
      commands.push({ fn: 'track_set_solo_safe', args: [tid, 1] });
    }
    if (typeof bus.vcaIndex === 'number' && bus.vcaIndex >= 0) {
      commands.push({ fn: 'track_set_vca', args: [tid, bus.vcaIndex] });
    }
    if (Array.isArray(bus.sends)) {
      for (const send of bus.sends) {
        commands.push({
          fn: 'track_set_send',
          args: [
            tid,
            Math.max(0, Math.min(15, Math.round(send.auxIdx))),
            Math.max(0, Math.min(2, Number(send.gain) || 0)),
            Math.max(-1, Math.min(1, Number(send.pan) || 0)),
            send.tap ? (SEND_TAP_MAP[send.tap] ?? 2) : 2,
            send.followPan !== false ? 1 : 0,
            send.muted ? 1 : 0,
          ],
        });
      }
    }

    const shouldRenderTrackContent = !effectiveMute && (!isMaster || !hasSolo || isEffectiveSolo || dimSolo);
    const masterClipGain = isMaster && hasSolo && !isEffectiveSolo && dimSolo ? DIM_SOLO_GAIN : 1.0;
    let firstUploadedCid: number | undefined;
    const uploadedClipIdByTrackClip = new Map<string, number>();
    const uploadedClipIdByUrl = new Map<string, number>();

    if (shouldRenderTrackContent) {
      let placementIdx = 0;
      for (const clip of track.clips ?? []) {
        if (clip.muted) continue;
        let clipBuf = clip.buffer;
        if (!clipBuf && clip.url) {
          clipBuf =
            getCachedDecodedAudioBuffer(clip.url) ??
            (await getDecodedAudioBuffer(clip.url, 'high', { songId: state.songId }));
        }
        if (!clipBuf) continue;
        const cid = nextClipId++;
        if (firstUploadedCid === undefined) firstUploadedCid = cid;
        uploadedClipIdByTrackClip.set(`${track.id}:${clip.id}`, cid);
        uploadedClipIdByTrackClip.set(clip.id, cid);
        if (clip.url && !clip.reversed) {
          uploadedClipIdByUrl.set(clip.url.trim(), cid);
        }
        const left = clipBuf.getChannelData(0).slice();
        const right = (
          clipBuf.numberOfChannels > 1 ? clipBuf.getChannelData(1) : clipBuf.getChannelData(0)
        ).slice();
        const isReversed = Boolean(clip.reversed);
        if (isReversed) {
          left.reverse();
          right.reverse();
        }
        const clipDur = Math.max(0.01, clip.duration || clipBuf.duration);
        const rawOff = clip.offset || 0;
        const effOff =
          isReversed && clipBuf.duration > 0
            ? Math.max(0, Math.min(clipBuf.duration, clipBuf.duration - Math.min(clipBuf.duration, rawOff + clipDur)))
            : rawOff;
        clips.push({ clipId: cid, sampleRate: clipBuf.sampleRate || sr, left, right });
        transfers.push(left.buffer, right.buffer);
        commands.push({
          fn: 'track_add_placement',
          args: [
            tid,
            cid,
            clip.startTime || 0,
            effOff,
            clipDur,
            clip.fadeIn ?? 0,
            clip.fadeOut ?? 0,
            masterClipGain,
          ],
        });
        if (clip.fadeCurve !== undefined || (clip.fadeIn ?? 0) > 0 || (clip.fadeOut ?? 0) > 0) {
          commands.push({
            fn: 'clip_set_fades',
            args: [
              tid,
              placementIdx,
              Math.max(0, Math.round((clip.fadeIn ?? 0) * sr)),
              Math.max(0, Math.round((clip.fadeOut ?? 0) * sr)),
              clip.fadeCurve ? (FADE_CURVE_MAP[clip.fadeCurve] ?? 3) : 3,
            ],
          });
        }
        if (
          clip.fadeInShape !== undefined ||
          clip.fadeInBend !== undefined ||
          clip.fadeOutShape !== undefined ||
          clip.fadeOutBend !== undefined
        ) {
          commands.push({
            fn: 'clip_set_fade_curves',
            args: [
              tid,
              placementIdx,
              clip.fadeInShape ?? 0,
              clip.fadeInBend ?? 0,
              clip.fadeOutShape ?? 0,
              clip.fadeOutBend ?? 0,
            ],
          });
        }
        if (clip.gainDb !== undefined || clip.pan !== undefined) {
          commands.push({
            fn: 'clip_set_gain_pan',
            args: [tid, placementIdx, clip.gainDb ?? 0, clip.pan ?? 0],
          });
        }
        if (clip.warpMarkers && clip.warpMarkers.length > 0) {
          commands.push({ fn: 'clip_clear_warp_markers', args: [tid, placementIdx] });
          for (const m of clip.warpMarkers) {
            commands.push({ fn: 'clip_add_warp_marker', args: [tid, placementIdx, m.timelineSec, m.sourceSec] });
          }
        }
        if (clip.warpMode !== undefined || (clip.warpMarkers && clip.warpMarkers.length > 0)) {
          commands.push({
            fn: 'clip_set_warp_mode',
            args: [tid, placementIdx, clip.warpMode !== undefined ? encodeWarpMode(clip.warpMode) : 2],
          });
        }
        const effectiveAnchors =
          clip.anchors && clip.anchors.length > 0 ? clip.anchors : undefined;
        if (effectiveAnchors && effectiveAnchors.length > 0) {
          for (const a of effectiveAnchors) {
            commands.push({
              fn: 'placement_add_anchor',
              args: [
                tid,
                placementIdx,
                Math.max(0, Math.min(1, Number(a.position) || 0)),
                Math.max(0.004, Math.min(0.5, Number(a.radius) || 0.02)),
                Math.max(-24, Math.min(24, Number(a.gainDb) || 0)),
                Math.max(-0.25, Math.min(0.25, Number(a.timeShift) || 0)),
                Math.max(-1, Math.min(1, Number(a.bend) || 0)),
                Math.max(0, Math.min(1, Number(a.smash) || 0)),
                Math.max(0, Math.min(1, Number(a.smooth) || 0)),
                Math.max(0, Math.min(1, Number(a.sharpen) || 0)),
              ],
            });
          }
        }
        if (clip.gainEnvelope && clip.gainEnvelope.length > 0) {
          commands.push({ fn: 'placement_gain_clear', args: [tid, placementIdx] });
          for (const pt of clip.gainEnvelope) {
            commands.push({
              fn: 'placement_gain_add_point',
              args: [tid, placementIdx, Math.max(0, pt.relSec), pt.gainDb, pt.curve ?? 0],
            });
          }
        }
        if (clip.devices && clip.devices.length > 0) {
          for (const cdev of clip.devices) {
            if (!cdev.enabled || cdev.bypassed || cdev.kind === 'wclap') continue;
            const cKind = DEVICE_KIND_MAP[cdev.kind as keyof typeof DEVICE_KIND_MAP];
            if (!cKind) continue;
            const cSlot = getSlotId(`${track.id}:${clip.id}`, cdev.id);
            commands.push({ fn: 'placement_fx_add', args: [tid, placementIdx, cSlot, cKind] });
            const cEncoded = encodeDeviceParams(cdev.kind, cdev.params ?? {});
            for (const [pidStr, val] of Object.entries(cEncoded)) {
              commands.push({ fn: 'placement_fx_set_param', args: [tid, placementIdx, cSlot, Number(pidStr), val] });
            }
          }
        }
        placementIdx += 1;
      }
    }

    for (const dev of track.devices ?? []) {
      await mountDevice(track.id, tid, dev);
    }

    const clipBlobs: PitchBlob[] = [];
    for (const clip of track.clips ?? []) {
      if (Array.isArray(clip.pitchBlobs) && clip.pitchBlobs.length > 0) {
        for (const b of clip.pitchBlobs) clipBlobs.push(b);
      }
    }
    const trackBlobs = clipBlobs.length > 0 ? clipBlobs : (track.pitchBlobs ?? []);
    if (trackBlobs.length > 0) {
      const activePitch = (track.devices ?? []).find(
        (d) => d.kind === 'pitch' && d.enabled && !d.bypassed,
      );
      let pitchSlotId: number;
      if (activePitch) {
        pitchSlotId = getSlotId(track.id, activePitch.id);
        commands.push({ fn: 'device_set_param', args: [tid, pitchSlotId, 14, 1] });
      } else {
        pitchSlotId = getSlotId(track.id, '__pitch_blobs__');
        commands.push({ fn: 'device_add', args: [tid, pitchSlotId, DEVICE_KIND_MAP.pitch, -1] });
        commands.push({ fn: 'device_set_bypass', args: [tid, pitchSlotId, 0] });
        commands.push({ fn: 'device_set_param', args: [tid, pitchSlotId, 5, 1.0] });
        commands.push({ fn: 'device_set_param', args: [tid, pitchSlotId, 14, 1] });
      }
      pitchBlobs.push({
        trackNumId: tid,
        slotId: pitchSlotId,
        blobs: trackBlobs,
      });
    }

    const hasUserOrbit = (track.devices ?? []).some(
      (d) => isOrbitPluginDevice(d) && d.enabled && !d.bypassed,
    );
    const activeSpatial = track.spatial?.enabled
      ? track.spatial
      : track.fx?.spatial?.enabled
        ? { ...DEFAULT_SPATIAL, ...track.fx.spatial }
        : null;
    if (activeSpatial?.enabled && !hasUserOrbit) {
      const orbitParams = spatialToOrbitParams(activeSpatial);
      const kfs = activeSpatial.orbitKeyframes ?? [];
      let orbStateBase64: string | undefined;
      if (kfs.length > 0) {
        const orbChunk = encodeOrb1Chunk(
          kfs.map((k) => ({
            timeSec: k.time,
            azimuthDeg: k.azimuth,
            elevationDeg: k.elevation,
            distance: k.distance,
          })),
        );
        orbStateBase64 = bytesToBase64(encodeRcstState(orbitParams, [orbChunk]));
      }
      await mountDevice(track.id, tid, {
        id: '__spatial__',
        kind: 'wclap',
        pluginId: ORBIT_PLUGIN_ID,
        name: 'Orbit',
        enabled: true,
        params: orbitParams,
        ...(orbStateBase64 ? { stateBase64: orbStateBase64 } : {}),
      });
    }

    // Schedule instruments (Sampler, Piano Roll / synth.wasm, Drums / Sequencer, Strudel) reusing engine/synths.ts
    if (shouldRenderTrackContent) {
      const renderHorizon = Math.max(durationSec, state.duration || durationSec);
      const instMounted = mountedInstruments.get(track.id);

      const allSamplerDevs = (track.devices ?? []).filter((d) => d.kind === 'sampler');
      const activeSamplerDev = allSamplerDevs.find((d) => d.enabled && !d.bypassed);
      const hasExplicitDisabledSampler = allSamplerDevs.length > 0 && !activeSamplerDev;

      if (!track.frozen && !hasExplicitDisabledSampler && track.samplerZones && track.samplerZones.length > 0) {
        if (!instMounted?.has('sampler')) {
          const smSlot = getSlotId(track.id, '__inst_sampler__');
          commands.push({ fn: 'device_add', args: [tid, smSlot, DEVICE_KIND_MAP.sampler, 0] });
          markInstrument(track.id, 'sampler');
        }
        const smSlotId = getSlotId(track.id, activeSamplerDev?.id ?? '__inst_sampler__');
        commands.push({ fn: 'sampler_clear_zones', args: [tid, smSlotId] });
        const zonesToSync = track.samplerZones.slice(0, 64);
        for (let zIdx = 0; zIdx < zonesToSync.length; zIdx++) {
          const z = zonesToSync[zIdx];
          const loopNum =
            z.loopMode === 'pingpong' ? 2 : z.loopMode === 'forward' || z.loopMode === true ? 1 : 0;
          const lowVel = Math.max(0, Math.min(1, Number.isFinite(z.lowVel) ? z.lowVel! : 0));
          const highVel = Math.max(lowVel, Math.min(1, Number.isFinite(z.highVel) ? z.highVel! : 1));
          commands.push({
            fn: 'sampler_set_zone',
            args: [
              tid,
              smSlotId,
              zIdx,
              z.startSample >>> 0,
              z.endSample >>> 0,
              z.rootNote >>> 0,
              z.lowKey >>> 0,
              z.highKey >>> 0,
              lowVel,
              highVel,
              z.gainDb ?? 0,
              z.pan ?? 0,
              loopNum,
              z.reversed ? 1 : 0,
            ],
          });
          // Resolve offline clipId strictly via clipKey/url -> offline clip table (never live dspHost numeric clipId)
          const zWithKey = z as typeof z & { clipKey?: string };
          const strKey =
            typeof zWithKey.clipKey === 'string' && zWithKey.clipKey.trim().length > 0
              ? zWithKey.clipKey.trim()
              : typeof z.clipId === 'string' && (z.clipId as string).trim().length > 0
                ? (z.clipId as string).trim()
                : undefined;
          let resolvedCid: number | undefined = strKey
            ? uploadedClipIdByTrackClip.get(strKey) ??
              uploadedClipIdByTrackClip.get(`${track.id}:${strKey}`)
            : undefined;
          if (resolvedCid === undefined && typeof z.url === 'string' && z.url.trim().length > 0) {
            const zUrl = z.url.trim();
            resolvedCid = uploadedClipIdByUrl.get(zUrl);
            if (resolvedCid === undefined) {
              try {
                const zoneBuf =
                  getCachedDecodedAudioBuffer(zUrl) ??
                  (await getDecodedAudioBuffer(zUrl, 'high', { songId: state.songId }));
                if (zoneBuf) {
                  const zCid = nextClipId++;
                  const zL = zoneBuf.getChannelData(0).slice();
                  const zR = (
                    zoneBuf.numberOfChannels > 1 ? zoneBuf.getChannelData(1) : zoneBuf.getChannelData(0)
                  ).slice();
                  clips.push({ clipId: zCid, sampleRate: zoneBuf.sampleRate || sr, left: zL, right: zR });
                  transfers.push(zL.buffer, zR.buffer);
                  uploadedClipIdByUrl.set(zUrl, zCid);
                  resolvedCid = zCid;
                }
              } catch (err) {
                console.warn(`[diff] skipped unreachable sampler zone URL (${zUrl}):`, err);
              }
            }
          }
          const cid = resolvedCid ?? firstUploadedCid;
          if (cid !== undefined) {
            commands.push({ fn: 'sampler_set_zone_clip', args: [tid, smSlotId, zIdx, cid >>> 0] });
          }
          if ((z.rrGroup ?? 0) > 0 || (z.rrIndex ?? 0) > 0) {
            commands.push({
              fn: 'sampler_set_zone_rr',
              args: [
                tid,
                smSlotId,
                zIdx,
                Math.max(0, Math.min(16, Math.round(z.rrGroup ?? 0))),
                Math.max(0, Math.min(255, Math.round(z.rrIndex ?? 0))),
              ],
            });
          }
        }
      } else if (!track.frozen && !hasExplicitDisabledSampler && instMounted?.has('sampler') && firstUploadedCid !== undefined) {
        commands.push({
          fn: 'sampler_add_zone',
          args: [tid, firstUploadedCid, 0, 127, 60, 0, 1, 0, 0, 0, 0, 0],
        });
      }

      if (
        !track.frozen &&
        (track.type === 'pianoroll' ||
          track.instrumentKind === 'keys' ||
          Boolean(track.midiNotes?.length) ||
          Boolean(track.pianoRollNotes?.length))
      ) {
        const notes = buildPianoNotes(track, bpm, renderHorizon);
        if (notes.length > 0) {
          let workerClaps = wclapSlotsByTrack.get(track.id) ?? [];
          let workerInstClaps = workerClaps.filter((s) => isInstrumentPlugin(s.pluginId, s.category));
          if (!mountedInstruments.get(track.id)?.has('synth') && !mountedInstruments.get(track.id)?.has('sampler') && workerInstClaps.length === 0) {
            const firstWave = notes.find((n) => n.wave !== undefined)?.wave;
            await mountDevice(
              track.id,
              tid,
              {
                ...createSynthDevice(firstWave !== undefined ? String(firstWave) : undefined),
                id: '__inst_synth__',
              },
              0,
            );
            workerClaps = wclapSlotsByTrack.get(track.id) ?? [];
            workerInstClaps = workerClaps.filter((s) => isInstrumentPlugin(s.pluginId, s.category));
          }
          const workerNoteTargets = workerClaps.filter(
            (s) => isInstrumentPlugin(s.pluginId, s.category) || s.pluginId === VOCODER_PLUGIN_ID || !s.pluginId,
          );
          for (const n of notes) {
            const bend = typeof n.pitchBend === 'number' && Number.isFinite(n.pitchBend) ? n.pitchBend : 0;
            const slide = typeof n.slide === 'number' && Number.isFinite(n.slide) ? n.slide : 0.5;
            const pressure = typeof n.pressure === 'number' && Number.isFinite(n.pressure) ? n.pressure : 0;
            const hasMpe = Math.abs(bend) > 1e-4 || Math.abs(slide - 0.5) > 0.005 || pressure > 1e-4;
            const mpeChannel = hasMpe ? ((nextMpeChannel++ - 1) % 15) + 1 : 0;
            const waveCode = encodeSynthWave(n.wave);
            const explicitLpfHz = n.slide === undefined ? n.lpfHz : undefined;
            for (const wc of workerNoteTargets) {
              wc.notes?.push({
                startSec: n.startSec ?? 0,
                durationSec: n.durationSec ?? 0.25,
                midi: n.midi,
                velocity: n.velocity,
                channel: mpeChannel,
                ...(hasMpe ? { pitchBend: bend, slide, pressure } : {}),
                ...(waveCode >= 0 ? { wave: waveCode } : {}),
                ...(explicitLpfHz !== undefined ? { lpfHz: explicitLpfHz } : {}),
                ...(n.hpfHz !== undefined ? { hpfHz: n.hpfHz } : {}),
                ...(n.pan !== undefined ? { pan: n.pan } : {}),
                ...(n.gain !== undefined ? { gain: n.gain } : {}),
                ...(n.reversed ? { reversed: true } : {}),
              });
            }
            const shiftedMidi =
              Math.abs(bend) > 1e-4 ? Math.max(0, Math.min(127, Math.round(n.midi + bend))) : n.midi;
            commands.push({
              fn: 'track_add_note',
              args: [
                tid,
                n.startSec ?? 0,
                n.durationSec ?? 0.25,
                shiftedMidi,
                n.velocity,
                waveCode,
                n.lpfHz ?? 0,
                n.hpfHz ?? 0,
                n.pan ?? 0,
                n.gain ?? 1,
                n.reversed ? 1 : 0,
              ],
            });
            scheduledInstrumentEvents += 1;
          }
        }
      }

      if (
        !track.frozen &&
        (track.type === 'sequencer' ||
          track.instrumentKind === 'drums' ||
          Boolean(track.drumPattern?.length) ||
          Boolean(track.sequencerVoices?.length))
      ) {
        const hits = buildSequencerHits(track, bpm, renderHorizon);
        if (hits.length > 0) {
          if (!mountedInstruments.get(track.id)?.has('drums')) {
            const dSlot = getSlotId(track.id, '__inst_drums__');
            commands.push({ fn: 'device_add', args: [tid, dSlot, DEVICE_KIND_MAP.drums, 0] });
            markInstrument(track.id, 'drums');
          }
          const chokeGroups = resolveDrumChokeGroups(track);
          for (let v = 0; v < chokeGroups.length; v++) {
            commands.push({ fn: 'engine_drum_set_choke_group', args: [tid, v, chokeGroups[v]] });
          }
          for (const h of hits) {
            commands.push({
              fn: 'track_add_drum',
              args: [
                tid,
                h.startSec ?? 0,
                encodeDrumVoice(h.voice),
                h.velocity,
                h.pan ?? 0,
                h.tuneSemi ?? 0,
                h.decayScale ?? 1,
                h.durationSec ?? 0,
                h.reversed ? 1 : 0,
              ],
            });
            scheduledInstrumentEvents += 1;
          }
        }
      }

      const patternCode = track.patternCode ?? track.strudelCode ?? '';
      if (
        !track.frozen &&
        (track.type === 'strudel' || track.instrumentKind === 'pattern' || Boolean(patternCode.trim()))
      ) {
        const { synthNotes, drumHits } = buildStrudelEvents(patternCode, bpm, renderHorizon, {
          timeSignature: state.timeSignature,
          meterMap: state.meterMap,
          tempoMap: state.tempoMap,
        });
        if (synthNotes.length > 0) {
          let workerClaps = wclapSlotsByTrack.get(track.id) ?? [];
          let workerInstClaps = workerClaps.filter((s) => isInstrumentPlugin(s.pluginId, s.category));
          if (!mountedInstruments.get(track.id)?.has('synth') && workerInstClaps.length === 0) {
            const firstWave = synthNotes.find((n) => n.wave !== undefined)?.wave;
            await mountDevice(
              track.id,
              tid,
              {
                ...createSynthDevice(firstWave !== undefined ? String(firstWave) : undefined),
                id: '__inst_synth__',
              },
              0,
            );
            workerClaps = wclapSlotsByTrack.get(track.id) ?? [];
            workerInstClaps = workerClaps.filter((s) => isInstrumentPlugin(s.pluginId, s.category));
          }
          const workerNoteTargets = workerClaps.filter(
            (s) => isInstrumentPlugin(s.pluginId, s.category) || s.pluginId === VOCODER_PLUGIN_ID || !s.pluginId,
          );
          for (const n of synthNotes) {
            const waveCode = encodeSynthWave(n.wave);
            for (const wc of workerNoteTargets) {
              wc.notes?.push({
                startSec: n.startSec ?? 0,
                durationSec: n.durationSec ?? 0.25,
                midi: n.midi,
                velocity: n.velocity,
                ...(typeof n.pitchBend === 'number' && Math.abs(n.pitchBend) > 1e-4
                  ? { pitchBend: n.pitchBend }
                  : {}),
                ...(waveCode >= 0 ? { wave: waveCode } : {}),
                ...(n.lpfHz !== undefined ? { lpfHz: n.lpfHz } : {}),
                ...(n.hpfHz !== undefined ? { hpfHz: n.hpfHz } : {}),
                ...(n.pan !== undefined ? { pan: n.pan } : {}),
                ...(n.gain !== undefined ? { gain: n.gain } : {}),
                ...(n.reversed ? { reversed: true } : {}),
              });
            }
            commands.push({
              fn: 'track_add_note',
              args: [
                tid,
                n.startSec ?? 0,
                n.durationSec ?? 0.25,
                n.midi,
                n.velocity,
                waveCode,
                n.lpfHz ?? 0,
                n.hpfHz ?? 0,
                n.pan ?? 0,
                n.gain ?? 1,
                n.reversed ? 1 : 0,
              ],
            });
            scheduledInstrumentEvents += 1;
          }
        }
        if (drumHits.length > 0) {
          if (!mountedInstruments.get(track.id)?.has('drums')) {
            const dSlot = getSlotId(track.id, '__inst_drums__');
            const drumIdx = mountedInstruments.get(track.id)?.has('synth') ? 1 : 0;
            commands.push({ fn: 'device_add', args: [tid, dSlot, DEVICE_KIND_MAP.drums, drumIdx] });
            markInstrument(track.id, 'drums');
          }
          for (const h of drumHits) {
            commands.push({
              fn: 'track_add_drum',
              args: [
                tid,
                h.startSec ?? 0,
                encodeDrumVoice(h.voice),
                h.velocity,
                h.pan ?? 0,
                h.tuneSemi ?? 0,
                h.decayScale ?? 1,
                h.durationSec ?? 0,
                h.reversed ? 1 : 0,
              ],
            });
            scheduledInstrumentEvents += 1;
          }
        }
      }
    }
  }

  if (!tracks.some((t) => t.id === 'master') && state.monoMaster) {
    commands.push({
      fn: 'track_set_mixer',
      args: [0, 1.0, 0, 0, 0, 0.0, 0, 1, 0, 0, 0, 0, 0, 0, -1],
    });
  }

  // Mount Aux returns
  if (state.auxReturns) {
    const mountAux = async (auxTrackId: string, tid: number, ch: AuxReturns['a']) => {
      if (tid < 0) return;
      const gainLinear = Math.pow(10, Math.max(-60, Math.min(12, ch.gainDb)) / 20);
      commands.push({
        fn: 'track_set_mixer',
        args: [tid, gainLinear, Math.max(-1, Math.min(1, ch.pan)), 0, 0, 1, 0, 0, ch.mute ? 1 : 0, ch.solo ? 1 : 0, 0, 0, 0, 0, -1],
      });
      for (const dev of ch.devices ?? []) {
        await mountDevice(auxTrackId, tid, dev);
      }
    };
    await mountAux('__aux_a__', auxANum, state.auxReturns.a);
    await mountAux('__aux_b__', auxBNum, state.auxReturns.b);
  }

  // Single-source master chain: `master.devices` mounted above is the sole truth for Master EQ & Master Limiter.

  // Global DAW-wide Modulation Matrix
  if (
    (Array.isArray(state.globalModRoutes) && state.globalModRoutes.length > 0) ||
    (Array.isArray(state.modSources) && state.modSources.length > 0) ||
    (Array.isArray(state.modMacros) && state.modMacros.length > 0)
  ) {
    commands.push({ fn: 'mod_clear', args: [] });
    if (Array.isArray(state.modMacros)) {
      for (let i = 0; i < Math.min(4, state.modMacros.length); i++) {
        commands.push({ fn: 'mod_set_macro', args: [i, Math.max(0, Math.min(1, Number(state.modMacros[i]) || 0))] });
      }
    }
    if (Array.isArray(state.modSources)) {
      for (const src of state.modSources) {
        if (src.kind === 'macro') {
          commands.push({ fn: 'mod_set_macro', args: [Math.max(0, Math.min(7, Math.round(src.id))), Math.max(0, Math.min(1, Number(src.p0) || 0))] });
        } else {
          const kindCode = MOD_SOURCE_KIND_MAP[src.kind as keyof typeof MOD_SOURCE_KIND_MAP] ?? 0;
          commands.push({
            fn: 'mod_set_source',
            args: [
              Math.max(0, Math.min(31, Math.round(src.id))),
              kindCode,
              Number(src.p0) || 0,
              Number(src.p1) || 0,
              Number(src.p2) || 0,
              Number(src.p3) || 0,
            ],
          });
        }
      }
    }
    if (Array.isArray(state.globalModRoutes)) {
      for (const route of state.globalModRoutes) {
        const targetTrack = tracksById.get(route.targetTrackId);
        const targetDev = (targetTrack?.devices ?? []).find((d) => d.id === route.targetDeviceId);
        const targetNumId = trackNumIds.get(route.targetTrackId);
        const targetSlotId = deviceSlotMap.get(`${route.targetTrackId}:${route.targetDeviceId}`);
        if (targetNumId === undefined || targetSlotId === undefined) continue;
        const targetParamId =
          typeof route.targetParam === 'number'
            ? route.targetParam
            : resolveDeviceParamId(route.deviceKind ?? targetDev?.kind ?? 'eq', route.targetParam);
        if (targetParamId === null) continue;
        commands.push({
          fn: 'mod_add_route',
          args: [
            Math.max(0, Math.min(31, Math.round(route.srcId))),
            targetNumId,
            targetSlotId,
            targetParamId,
            Number(route.depth) || 0,
            route.bipolar ? 1 : 0,
          ],
        });
      }
    }
  }

  // Apply Automation Lanes
  const trackById = new Map(tracks.map((t) => [t.id, t]));
  const masterObj = trackById.get('master');
  const masterMuted = Boolean(masterObj?.mixer?.muted ?? masterObj?.muted) && !Boolean(masterObj?.mixer?.solo ?? masterObj?.solo);
  for (const lane of state.automationLanes ?? []) {
    if (!lane.points?.length) continue;
    const tid = trackNumIds.get(lane.trackId);
    if (tid === undefined) continue;
    const resolveAutoCurveMode = (mode?: string): number =>
      mode === 'step' ? 1 : mode === 'smoothstep' ? 2 : 0;
    if (lane.param.startsWith('spatial:')) {
      const pKey = lane.param.slice('spatial:'.length);
      const paramId = SPATIAL_PARAM_TO_ORBIT_ID[pKey];
      if (paramId === undefined) continue;
      const targetTrack = trackById.get(lane.trackId);
      const userOrbit = (targetTrack?.devices ?? []).find(
        (d) => isOrbitPluginDevice(d) && d.enabled && !d.bypassed,
      );
      const slotId =
        (userOrbit ? deviceSlotMap.get(`${lane.trackId}:${userOrbit.id}`) : undefined) ??
        deviceSlotMap.get(`${lane.trackId}:__spatial__`);
      if (slotId === undefined) continue;
      const trim = lane.trimOffset || 0;
      for (const pt of lane.points) {
        commands.push({
          fn: 'automation_add_point_curved',
          args: [
            tid,
            8,
            slotId,
            paramId,
            pt.time,
            scaleDeviceAutomationPoint('spatial', pKey, pt.value, trim),
            pt.curve ?? 0,
            resolveAutoCurveMode(pt.curveMode),
          ],
        });
      }
      continue;
    }

    const isDeviceTarget = Boolean(lane.deviceId && lane.paramKey) || lane.param.startsWith('device:');
    if (isDeviceTarget) {
      let devId = lane.deviceId ?? '';
      let pKey = lane.paramKey ?? '';
      if (!devId || !pKey) {
        const parts = lane.param.split(':');
        if (parts.length >= 3 && parts[0] === 'device') {
          devId = parts[1];
          pKey = parts.slice(2).join(':');
        }
      }
      const targetTrack = trackById.get(lane.trackId);
      const targetDev = (targetTrack?.devices ?? []).find((d) => d.id === devId);
      const slotId = deviceSlotMap.get(`${lane.trackId}:${devId}`);
      if (!targetDev || slotId === undefined) continue;
      const paramId =
        resolveDeviceParamId(targetDev.kind, pKey) ??
        (targetDev.kind === 'wclap' && isAsciiDigitsOnly(pKey) ? Number(pKey) : null);
      if (paramId === null) continue;
      const autoTargetCode = targetDev.kind === 'wclap' ? 8 : 7;
      for (const pt of lane.points) {
        commands.push({
          fn: 'automation_add_point_curved',
          args: [
            tid,
            autoTargetCode,
            slotId,
            paramId,
            pt.time,
            scaleDeviceAutomationPoint(
              targetDev.kind,
              pKey,
              pt.value,
              lane.trimOffset || 0,
              targetDev.pluginId,
            ),
            pt.curve ?? 0,
            resolveAutoCurveMode(pt.curveMode),
          ],
        });
      }
      continue;
    }
    const targetCode = DIFF_AUTO_TARGET_TO_RUST[lane.param.toLowerCase()];
    if (targetCode === undefined) continue;
    if (lane.trackId === 'master' && targetCode === 0 && masterMuted) continue;
    for (const pt of lane.points) {
      commands.push({
        fn: 'automation_add_point_curved',
        args: [
          tid,
          targetCode,
          0,
          0,
          pt.time,
          scaleAutomationPoint(lane.param, pt.value, lane.trimOffset || 0),
          pt.curve ?? 0,
          resolveAutoCurveMode(pt.curveMode),
        ],
      });
    }
  }

  if (clips.length === 0 && scheduledInstrumentEvents === 0) {
    const frames = Math.max(1, Math.round(sr * Math.min(durationSec, 1)));
    return { channels: [new Float32Array(frames), new Float32Array(frames)], sampleRate: sr };
  }

  const res = await callBounceWorker<Extract<BounceWorkerResponse, { ok: true; kind: 'renderOffline' }>>(
    {
      kind: 'renderOffline',
      sampleRate: sr,
      startSec: 0,
      durationSec,
      format: 2,
      clips,
      commands,
      ...(wclapSlots.length > 0 ? { wclapSlots } : {}),
      ...(pitchBlobs.length > 0 ? { pitchBlobs } : {}),
      ...(reverbIrs.length > 0 ? { reverbIrs } : {}),
      bpm,
      timeSigNum,
      timeSigDen,
      honorMasterMute: true,
      renderQuality: 'offline',
      returnPcm: true,
      allowSilent: true,
    },
    transfers,
  );

  if (res.left && res.right && res.left.length > 0) {
    return { channels: [res.left, res.right], sampleRate: res.sampleRate || sr };
  }
  if (res.wavBytes && res.wavBytes.byteLength >= 44) {
    const ab = res.wavBytes.buffer.slice(
      res.wavBytes.byteOffset,
      res.wavBytes.byteOffset + res.wavBytes.byteLength,
    ) as ArrayBuffer;
    const parsed = parseWav(ab, { strict: false });
    if (parsed && parsed.totalFrames > 0) {
      const left = new Float32Array(parsed.totalFrames);
      const right = new Float32Array(parsed.totalFrames);
      const hasStereo = parsed.channels >= 2;
      for (let i = 0; i < parsed.totalFrames; i++) {
        left[i] = parsed.readSample(i, 0);
        right[i] = hasStereo ? parsed.readSample(i, 1) : left[i];
      }
      return { channels: [left, right], sampleRate: parsed.sampleRate || sr };
    }
  }
  const frames = Math.max(1, Math.round(sr * durationSec));
  return { channels: [new Float32Array(frames), new Float32Array(frames)], sampleRate: sr };
}

export interface PhaseNullMetrics {
  audioA: Float32Array[];
  audioB: Float32Array[];
  deltaNull: Float32Array[];
  sampleRate: number;
  rmsDeltaDb: number;
  peakDeltaDb: number;
  lufsDelta: number;
  nullCorrelation: number;
  audibleDiffSegments: AudibleDiffSegment[];
}

/**
 * Computes exact sample-accurate phase-null `deltaNull[ch][i] = audioB[ch][i] - audioA[ch][i]`,
 * RMS/peak/BS.1770-4 LUFS deltas, null correlation, and contiguous audible-difference segments (`> -60 dBFS`).
 */
export function computePhaseNullMetrics(
  chA: Float32Array[],
  chB: Float32Array[],
  sampleRate: number,
  maxFramesLimit?: number,
): PhaseNullMetrics {
  const rawFrames = Math.max(chA[0]?.length ?? 0, chB[0]?.length ?? 0);
  const frames =
    maxFramesLimit !== undefined ? Math.min(Math.max(1, maxFramesLimit), rawFrames) : rawFrames;

  const fitStereo = (src: Float32Array[]): Float32Array[] => {
    const l = new Float32Array(frames);
    const r = new Float32Array(frames);
    if (src[0]) l.set(src[0].subarray(0, Math.min(frames, src[0].length)));
    const srcR = src[1] ?? src[0];
    if (srcR) r.set(srcR.subarray(0, Math.min(frames, srcR.length)));
    return [l, r];
  };

  const audioA = fitStereo(chA);
  const audioB = fitStereo(chB);
  const deltaNull = [new Float32Array(frames), new Float32Array(frames)];

  let dotAB = 0;
  let normA2 = 0;
  let normB2 = 0;
  for (let ch = 0; ch < 2; ch++) {
    const a = audioA[ch];
    const b = audioB[ch];
    const d = deltaNull[ch];
    for (let i = 0; i < frames; i++) {
      d[i] = b[i] - a[i];
      dotAB += a[i] * b[i];
      normA2 += a[i] * a[i];
      normB2 += b[i] * b[i];
    }
  }

  const metricsA = measureRmsAndPeak(audioA);
  const metricsB = measureRmsAndPeak(audioB);
  const metricsDelta = measureRmsAndPeak(deltaNull);
  const lufsA = measureKWeightedLufs(audioA, sampleRate);
  const lufsB = measureKWeightedLufs(audioB, sampleRate);

  const denom = Math.sqrt(normA2 * normB2);
  const nullCorrelation =
    denom > 1e-12
      ? Math.max(-1, Math.min(1, dotAB / denom))
      : normA2 <= 1e-12 && normB2 <= 1e-12
        ? 1
        : 0;

  const rmsDeltaDb = Number(metricsDelta.rmsDb.toFixed(3));
  const peakDeltaDb =
    metricsA.energy <= 1e-12 && metricsB.energy <= 1e-12
      ? 0
      : Number((metricsB.peakDb - metricsA.peakDb).toFixed(3));
  const lufsDelta = Number((lufsB - lufsA).toFixed(3));
  const audibleDiffSegments = detectAudibleDiffSegments(deltaNull, sampleRate, -60);

  return {
    audioA,
    audioB,
    deltaNull,
    sampleRate,
    rmsDeltaDb,
    peakDeltaDb,
    lufsDelta,
    nullCorrelation: Number(nullCorrelation.toFixed(6)),
    audibleDiffSegments,
  };
}

function isRenderedBranchAudio(
  raw: RenderedBranchAudio | Float32Array[] | AudioBuffer,
): raw is RenderedBranchAudio {
  return !Array.isArray(raw) && 'channels' in raw && Array.isArray((raw as RenderedBranchAudio).channels);
}

function normalizeRenderedBranch(
  raw: RenderedBranchAudio | Float32Array[] | AudioBuffer,
  fallbackSr: number,
): RenderedBranchAudio {
  if (Array.isArray(raw)) {
    return { channels: raw, sampleRate: fallbackSr };
  }
  if (isRenderedBranchAudio(raw)) {
    return { channels: raw.channels, sampleRate: raw.sampleRate || fallbackSr };
  }
  const buf = raw as AudioBuffer;
  const l = buf.getChannelData(0);
  const r = buf.numberOfChannels > 1 ? buf.getChannelData(1) : l;
  return { channels: [l, r], sampleRate: buf.sampleRate || fallbackSr };
}

/**
 * Computes a complete Acoustic Git `A − B` diff:
 * 1. Computes structured cherry-pickable `hunks` via `computeStateHunks`.
 * 2. Renders Branch A and Branch B concurrently (`Promise.all`).
 * 3. Computes sample-accurate phase-null `deltaNull[ch][i] = audioB[ch][i] - audioA[ch][i]`,
 *    RMS/peak/BS.1770-4 LUFS deltas, null correlation, and contiguous audible-difference segments (`> -60 dBFS`).
 */
export async function computeAcousticBranchDiff(
  options: ComputeAcousticDiffOptions,
): Promise<AcousticDiffResult> {
  const {
    stateA,
    stateB,
    branchAId = stateA.branchId ?? 'branch-a',
    branchBId = stateB.branchId ?? 'branch-b',
    renderFn = defaultBounceBranchRenderer,
    sampleRate = 48000,
    maxSec = 15,
  } = options;

  const hunks = computeStateHunks(stateA, stateB);

  const [rawA, rawB] = await Promise.all([
    renderFn(stateA, { sampleRate, maxSec }),
    renderFn(stateB, { sampleRate, maxSec }),
  ]);

  const normA = normalizeRenderedBranch(rawA, sampleRate);
  const normB = normalizeRenderedBranch(rawB, sampleRate);
  const effSr = normA.sampleRate || normB.sampleRate || sampleRate;
  const maxFrames = Math.max(1, Math.round(effSr * maxSec));
  const phaseNull = computePhaseNullMetrics(normA.channels, normB.channels, effSr, maxFrames);

  return {
    branchAId,
    branchBId,
    hunks,
    ...phaseNull,
  };
}
