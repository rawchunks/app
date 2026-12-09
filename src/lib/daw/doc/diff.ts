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
  migrateRetiredDevice,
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
  | 'tempo';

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
  }

  // 4. Automation lanes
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
  let nextAux: AuxReturns | undefined = baseState.auxReturns ? deepClone(baseState.auxReturns) : undefined;
  let nextBpm = baseState.bpm;
  let nextTimeSignature = baseState.timeSignature ? ([...baseState.timeSignature] as [number, number]) : undefined;
  let nextMarkers = baseState.markers ? deepClone(baseState.markers) : undefined;
  let nextSongScore: SongScore | null | undefined = baseState.songScore
    ? deepClone(baseState.songScore)
    : baseState.songScore;

  const incomingTracksMap = new Map((incomingState.tracks ?? []).map((t) => [t.id, t]));
  const incomingLanesMap = new Map((incomingState.automationLanes ?? []).map((l) => [l.id, l]));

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
    ...(nextAux ? { auxReturns: nextAux } : {}),
    ...(nextBpm !== undefined ? { bpm: nextBpm } : {}),
    ...(nextTimeSignature ? { timeSignature: nextTimeSignature } : {}),
    ...(nextSongScore !== undefined ? { songScore: nextSongScore } : {}),
    ...(nextMarkers !== undefined ? { markers: nextMarkers } : {}),
  };
}