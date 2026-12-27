import type { WaveLod } from '@/lib/daw/render/wave';
import { getDecodeContext } from './decode';
import type { BipolarPeaks } from './peaks';

export interface SculptClipWindow {
  offsetSec: number;
  durationSec: number;
}

export const CURVE_WARP_FACTOR = 0.45;

export type WaveSculptMode = 'granular' | 'curve';
export type GranularTool = 'grab' | 'smash' | 'smooth' | 'sharpen' | 'bend';

export interface GranularPeakAnchor {
  id: string;
  position: number;
  radius: number;
  polarity?: 'both' | 'upper' | 'lower';
  gainDb: number;
  timeShift: number;
  bend: number;
  smash: number;
  smooth: number;
  sharpen: number;
}

export interface SculptNode {
  id: string;
  position: number;
  gainDb: number;
  warpOffset: number;
}

export interface WaveSculptState {
  mode?: WaveSculptMode;
  activeTool?: GranularTool;
  zoom?: number;
  panOffset?: number;
  anchors?: GranularPeakAnchor[];
  granularAnchors?: GranularPeakAnchor[];
  nodes: SculptNode[];
  region?: [number, number] | null;
  crest: number;
  drive: number;
  texture: number;
  fadeIn: number;
  fadeOut: number;
}

export const DEFAULT_WAVE_SCULPT: WaveSculptState = {
  mode: 'granular',
  activeTool: 'grab',
  zoom: 1,
  panOffset: 0,
  anchors: [],
  granularAnchors: [],
  nodes: [
    { id: 'n0', position: 0.15, gainDb: 0, warpOffset: 0 },
    { id: 'n1', position: 0.38, gainDb: 0, warpOffset: 0 },
    { id: 'n2', position: 0.62, gainDb: 0, warpOffset: 0 },
    { id: 'n3', position: 0.85, gainDb: 0, warpOffset: 0 },
  ],
  crest: 0,
  drive: 0,
  texture: 0,
  fadeIn: 0,
  fadeOut: 0,
};

export function createDefaultWaveSculpt(): WaveSculptState {
  return {
    mode: 'granular',
    activeTool: 'grab',
    zoom: 1,
    panOffset: 0,
    anchors: [],
    granularAnchors: [],
    nodes: DEFAULT_WAVE_SCULPT.nodes.map((n) => ({ ...n })),
    crest: 0,
    drive: 0,
    texture: 0,
    fadeIn: 0,
    fadeOut: 0,
  };
}

export function isIdentityWaveSculpt(sculpt?: WaveSculptState | null): boolean {
  if (!sculpt) return true;
  if (Math.abs(sculpt.crest || 0) > 0.005) return false;
  if (Math.abs(sculpt.drive || 0) > 0.005) return false;
  if (Math.abs(sculpt.texture || 0) > 0.005) return false;
  if ((sculpt.fadeIn || 0) > 0.002 || (sculpt.fadeOut || 0) > 0.002) return false;
  const anchors =
    sculpt.anchors && sculpt.anchors.length > 0 ? sculpt.anchors : sculpt.granularAnchors;
  if (
    anchors &&
    anchors.some(
      (a) =>
        Math.abs(a.gainDb || 0) > 0.05 ||
        Math.abs(a.timeShift || 0) > 0.0005 ||
        Math.abs(a.bend || 0) > 0.01 ||
        (a.smash || 0) > 0.01 ||
        (a.smooth || 0) > 0.01 ||
        (a.sharpen || 0) > 0.01,
    )
  ) {
    return false;
  }
  return (sculpt.nodes || []).every(
    (n) => Math.abs(n.gainDb || 0) <= 0.05 && Math.abs(n.warpOffset || 0) <= 0.002,
  );
}

/**
 * Returns true when `sculpt` is non-identity and 100% representable by
 * `@rawchunks/dsp@0.4.1` native 64-bit WASM `Placement::anchors` (instant <1ms
 * placement update with zero JS PCM re-render or buffer re-upload).
 */
export function canUseNativeWasmSculpt(sculpt?: WaveSculptState | null): boolean {
  if (!sculpt || isIdentityWaveSculpt(sculpt)) return false;
  if (Math.abs(sculpt.crest || 0) > 0.005) return false;
  if (Math.abs(sculpt.drive || 0) > 0.005) return false;
  if (Math.abs(sculpt.texture || 0) > 0.005) return false;
  if ((sculpt.fadeIn || 0) > 0.002 || (sculpt.fadeOut || 0) > 0.002) return false;
  if (sculpt.region != null) return false;
  if (
    (sculpt.nodes || []).some(
      (n) => Math.abs(n.gainDb || 0) > 0.05 || Math.abs(n.warpOffset || 0) > 0.002,
    )
  ) {
    return false;
  }
  const anchors =
    sculpt.anchors && sculpt.anchors.length > 0 ? sculpt.anchors : sculpt.granularAnchors;
  if (!anchors || anchors.length === 0) return false;
  return anchors.every(
    (a) =>
      (!a.polarity || a.polarity === 'both') &&
      Math.abs(a.timeShift || 0) <= 0.25 &&
      (a.gainDb ?? 0) >= -24 &&
      (a.gainDb ?? 0) <= 24,
  );
}

export function dirtyRange(
  prev: WaveSculptState,
  next: WaveSculptState,
): [number, number] | undefined {
  if (next.mode !== 'granular') return undefined;
  const prevAnchors = prev.anchors ?? [];
  const nextAnchors = next.anchors ?? [];
  if (nextAnchors.length === 0 && prevAnchors.length > 0) return undefined;

  const prevMap = new Map(prevAnchors.map((a) => [a.id, a]));
  const nextMap = new Map(nextAnchors.map((a) => [a.id, a]));
  let minNorm = 1;
  let maxNorm = 0;

  const expandForPair = (a: GranularPeakAnchor, other?: GranularPeakAnchor) => {
    if (
      !other ||
      other.position !== a.position ||
      other.gainDb !== a.gainDb ||
      other.timeShift !== a.timeShift ||
      other.bend !== a.bend ||
      other.radius !== a.radius ||
      other.smash !== a.smash ||
      other.smooth !== a.smooth ||
      other.sharpen !== a.sharpen
    ) {
      const baseR = Math.max(0.008, a.radius ?? 0.012, other?.radius ?? 0.012);
      const maxBend = Math.max(Math.abs(a.bend || 0), Math.abs(other?.bend || 0));
      const maxShift = Math.max(Math.abs(a.timeShift || 0), Math.abs(other?.timeShift || 0));
      const r = baseR * (1 + maxBend * 0.7 + maxShift * 0.5) * 1.65;
      const lo = Math.min(a.position, other?.position ?? a.position) - r;
      const hi = Math.max(a.position, other?.position ?? a.position) + r;
      if (lo < minNorm) minNorm = lo;
      if (hi > maxNorm) maxNorm = hi;
    }
  };

  for (const a of nextAnchors) expandForPair(a, prevMap.get(a.id));
  for (const p of prevAnchors) {
    if (!nextMap.has(p.id)) expandForPair(p, undefined);
  }
  return maxNorm > minNorm ? [Math.max(0, minNorm), Math.min(1, maxNorm)] : undefined;
}

export function getTrackOwnSculpt(
  track?: { sculpt?: WaveSculptState | null; clips?: Array<{ sculpt?: WaveSculptState | null }> } | null,
): WaveSculptState | undefined {
  if (!track) return undefined;
  const clipSculpt = track.clips?.find((c) => c.sculpt && !isIdentityWaveSculpt(c.sculpt))?.sculpt;
  if (clipSculpt) return clipSculpt;
  if (track.sculpt && !isIdentityWaveSculpt(track.sculpt)) return track.sculpt;
  return track.clips?.[0]?.sculpt ?? track.sculpt ?? undefined;
}

export function composeWaveSculpts(
  base?: WaveSculptState | null,
  overlay?: WaveSculptState | null,
): WaveSculptState {
  const baseIdentity = !base || isIdentityWaveSculpt(base);
  const overlayIdentity = !overlay || isIdentityWaveSculpt(overlay);
  if (baseIdentity && overlayIdentity) {
    return overlay ?? base ?? createDefaultWaveSculpt();
  }
  if (baseIdentity) return overlay!;
  if (overlayIdentity) return base!;

  const baseNodes = base!.nodes?.length ? base!.nodes : DEFAULT_WAVE_SCULPT.nodes;
  const overlayNodes = overlay!.nodes?.length ? overlay!.nodes : DEFAULT_WAVE_SCULPT.nodes;
  const nodeCount = Math.max(baseNodes.length, overlayNodes.length);
  const nodes: SculptNode[] = new Array(nodeCount);
  for (let i = 0; i < nodeCount; i++) {
    const b = baseNodes[i] ?? DEFAULT_WAVE_SCULPT.nodes[Math.min(i, DEFAULT_WAVE_SCULPT.nodes.length - 1)];
    const o = overlayNodes[i] ?? b;
    nodes[i] = {
      id: o.id || b.id || `n${i}`,
      position: o.position ?? b.position ?? (nodeCount > 1 ? i / (nodeCount - 1) : 0),
      gainDb: Math.max(-24, Math.min(12, Number(((b.gainDb || 0) + (o.gainDb || 0)).toFixed(2)))),
      warpOffset: Math.max(
        -0.35,
        Math.min(0.35, Number(((b.warpOffset || 0) + (o.warpOffset || 0)).toFixed(3))),
      ),
    };
  }

  const baseAnchors =
    base!.anchors && base!.anchors.length > 0 ? base!.anchors : (base!.granularAnchors ?? []);
  const overlayAnchors =
    overlay!.anchors && overlay!.anchors.length > 0
      ? overlay!.anchors
      : (overlay!.granularAnchors ?? []);

  const mergedAnchors: GranularPeakAnchor[] = baseAnchors.map((a) => ({ ...a }));
  for (let i = 0; i < overlayAnchors.length; i++) {
    const oa = overlayAnchors[i];
    const matchIdx = mergedAnchors.findIndex(
      (ma) =>
        ma.id === oa.id ||
        (Math.abs((ma.position || 0) - (oa.position || 0)) < 0.012 &&
          (ma.polarity ?? 'both') === (oa.polarity ?? 'both')),
    );
    if (matchIdx >= 0) {
      const ma = mergedAnchors[matchIdx];
      mergedAnchors[matchIdx] = {
        ...ma,
        id: oa.id || ma.id,
        position: oa.position ?? ma.position,
        radius: oa.radius || ma.radius || 0.012,
        polarity: oa.polarity ?? ma.polarity ?? 'both',
        gainDb: Math.max(-24, Math.min(18, Number(((ma.gainDb || 0) + (oa.gainDb || 0)).toFixed(2)))),
        timeShift: Math.max(
          -0.65,
          Math.min(0.65, Number(((ma.timeShift || 0) + (oa.timeShift || 0)).toFixed(3))),
        ),
        bend: Math.max(-1, Math.min(1, Number(((ma.bend || 0) + (oa.bend || 0)).toFixed(2)))),
        smash: Math.max(0, Math.min(1, Math.max(ma.smash || 0, oa.smash || 0))),
        smooth: Math.max(0, Math.min(1, Math.max(ma.smooth || 0, oa.smooth || 0))),
        sharpen: Math.max(0, Math.min(1, Math.max(ma.sharpen || 0, oa.sharpen || 0))),
      };
    } else {
      mergedAnchors.push({ ...oa });
    }
  }
  mergedAnchors.sort((a, b) => a.position - b.position);

  const useOverlayZoom = Boolean(overlay!.zoom && overlay!.zoom > 1.01);
  return {
    mode: overlay!.mode ?? base!.mode ?? 'granular',
    activeTool: overlay!.activeTool ?? base!.activeTool ?? 'grab',
    zoom: useOverlayZoom ? overlay!.zoom! : (base!.zoom ?? 1),
    panOffset: useOverlayZoom ? (overlay!.panOffset ?? 0) : (base!.panOffset ?? 0),
    nodes,
    anchors: mergedAnchors,
    granularAnchors: mergedAnchors,
    crest: Math.max(-1, Math.min(1, (base!.crest || 0) + (overlay!.crest || 0))),
    drive: Math.max(0, Math.min(1, (base!.drive || 0) + (overlay!.drive || 0))),
    texture: Math.max(-1, Math.min(1, (base!.texture || 0) + (overlay!.texture || 0))),
    fadeIn: Math.max(0, Math.min(0.45, Math.max(base!.fadeIn || 0, overlay!.fadeIn || 0))),
    fadeOut: Math.max(0, Math.min(0.45, Math.max(base!.fadeOut || 0, overlay!.fadeOut || 0))),
  };
}

export interface GranularFieldSample {
  upperGainLinear: number;
  lowerGainLinear: number;
  meanGainDb: number;
  timeShift: number;
  bend: number;
  smash: number;
  smooth: number;
  sharpen: number;
}

export function evaluateRegionMask(region: [number, number] | null | undefined, t: number): number {
  if (!region) return 1;
  const rStart = Math.max(0, Math.min(1, Math.min(region[0], region[1])));
  const rEnd = Math.max(0, Math.min(1, Math.max(region[0], region[1])));
  const span = rEnd - rStart;
  if (span <= 1e-5) return 0;
  if (t <= rStart || t >= rEnd) return 0;
  const taper = Math.min(span * 0.12, 0.004);
  if (taper <= 1e-6) return 1;
  if (t < rStart + taper) {
    const u = (t - rStart) / taper;
    return 0.5 * (1 - Math.cos(Math.PI * u));
  }
  if (t > rEnd - taper) {
    const u = (rEnd - t) / taper;
    return 0.5 * (1 - Math.cos(Math.PI * u));
  }
  return 1;
}

export function evaluateGranularField(sculpt: WaveSculptState, t: number): GranularFieldSample {
  const anchors = sculpt.anchors && sculpt.anchors.length > 0 ? sculpt.anchors : sculpt.granularAnchors;
  if (!anchors || anchors.length === 0) {
    return {
      upperGainLinear: 1,
      lowerGainLinear: 1,
      meanGainDb: 0,
      timeShift: 0,
      bend: 0,
      smash: 0,
      smooth: 0,
      sharpen: 0,
    };
  }
  let upperDb = 0;
  let lowerDb = 0;
  let timeShift = 0;
  let bend = 0;
  let smash = 0;
  let smooth = 0;
  let sharpen = 0;

  for (let i = 0; i < anchors.length; i++) {
    const a = anchors[i];
    const r = Math.max(0.002, Math.min(0.12, a.radius || 0.012));
    const strain = Math.max(-0.65, Math.min(0.65, a.timeShift || 0));
    const center = Math.max(0.001, Math.min(0.999, (a.position || 0) + strain * r * 0.55));
    const rawDelta = t - center;
    const skew = Math.max(-0.62, Math.min(0.62, (a.bend || 0) * 0.58));
    const sideRadius = rawDelta < 0 ? r * (1 + skew) : r * (1 - skew);
    const dist = Math.abs(rawDelta);
    if (dist >= sideRadius) continue;
    const u = dist / Math.max(1e-5, sideRadius);
    const hann = 0.5 * (1 + Math.cos(Math.PI * u));
    const w = hann * hann;
    const pol = a.polarity ?? 'both';
    const gainDb = a.gainDb || 0;
    if (pol === 'both' || pol === 'upper') {
      upperDb += gainDb * w;
    }
    if (pol === 'both' || pol === 'lower') {
      lowerDb += gainDb * w;
    }
    timeShift += strain * r * 0.55 * w;
    bend += (a.bend || 0) * w;
    smash = Math.max(smash, (a.smash || 0) * w);
    smooth = Math.max(smooth, (a.smooth || 0) * w);
    sharpen = Math.max(sharpen, (a.sharpen || 0) * w);
  }

  upperDb = Math.max(-28, Math.min(18, upperDb));
  lowerDb = Math.max(-28, Math.min(18, lowerDb));
  const meanGainDb = 0.5 * (upperDb + lowerDb);

  return {
    upperGainLinear: Math.pow(10, upperDb / 20),
    lowerGainLinear: Math.pow(10, lowerDb / 20),
    meanGainDb,
    timeShift: Math.max(-0.08, Math.min(0.08, timeShift)),
    bend: Math.max(-1, Math.min(1, bend)),
    smash: Math.max(0, Math.min(1, smash)),
    smooth: Math.max(0, Math.min(1, smooth)),
    sharpen: Math.max(0, Math.min(1, sharpen)),
  };
}

function catmullRom(p0: number, p1: number, p2: number, p3: number, u: number): number {
  const u2 = u * u;
  const u3 = u2 * u;
  return (
    0.5 *
    (2 * p1 +
      (-p0 + p2) * u +
      (2 * p0 - 5 * p1 + 4 * p2 - p3) * u2 +
      (-p0 + 3 * p1 - 3 * p2 + p3) * u3)
  );
}

export function resolveCurveNodePositions(
  nodes: readonly SculptNode[],
): Array<{ node: SculptNode; x: number; db: number; srcT: number }> {
  const sorted = [...nodes].sort((a, b) => a.position - b.position);
  const resolved: Array<{ node: SculptNode; x: number; db: number; srcT: number }> = [];
  let prevX = 0.01;
  for (let i = 0; i < sorted.length; i++) {
    const node = sorted[i];
    const maxAllowed = 1 - (sorted.length - i) * 0.02;
    const x = Math.max(
      prevX,
      Math.min(maxAllowed, (node.position || 0) + (node.warpOffset || 0) * CURVE_WARP_FACTOR),
    );
    resolved.push({
      node,
      x,
      db: Math.max(-24, Math.min(12, node.gainDb || 0)),
      srcT: Math.max(0.01, Math.min(0.99, node.position || 0)),
    });
    prevX = x + 0.02;
  }
  return resolved;
}

export function evaluateSculptField(sculpt: WaveSculptState, t: number): {
  gainLinear: number;
  upperGainLinear: number;
  lowerGainLinear: number;
  gainDb: number;
  warpedTime: number;
  fadeMultiplier: number;
  bend: number;
  smash: number;
  smooth: number;
  sharpen: number;
} {
  const clampedT = Math.max(0, Math.min(1, t));
  const resolvedNodes = resolveCurveNodePositions(sculpt.nodes || []);

  const anchors: Array<{ x: number; db: number; srcT: number }> = [
    { x: 0, db: resolvedNodes[0]?.db ?? 0, srcT: 0 },
  ];
  for (let i = 0; i < resolvedNodes.length; i++) {
    const rn = resolvedNodes[i];
    anchors.push({ x: rn.x, db: rn.db, srcT: rn.srcT });
  }
  anchors.push({ x: 1, db: resolvedNodes[resolvedNodes.length - 1]?.db ?? 0, srcT: 1 });

  let segIdx = 0;
  for (let i = 0; i < anchors.length - 1; i++) {
    if (clampedT >= anchors[i].x && clampedT <= anchors[i + 1].x) {
      segIdx = i;
      break;
    }
  }
  const aPrev = anchors[Math.max(0, segIdx - 1)];
  const a0 = anchors[segIdx];
  const a1 = anchors[segIdx + 1] ?? a0;
  const aNext = anchors[Math.min(anchors.length - 1, segIdx + 2)];
  const span = Math.max(1e-6, a1.x - a0.x);
  const localAlpha = Math.max(0, Math.min(1, (clampedT - a0.x) / span));

  const curveGainDb = Math.max(
    -24,
    Math.min(12, catmullRom(aPrev.db, a0.db, a1.db, aNext.db, localAlpha)),
  );
  const curveGainLinear = Math.pow(10, curveGainDb / 20);

  const baseWarpedTime = Math.max(0, Math.min(1, a0.srcT + (a1.srcT - a0.srcT) * localAlpha));

  const gran = evaluateGranularField(sculpt, clampedT);
  const warpedTime = Math.max(0, Math.min(1, baseWarpedTime - gran.timeShift));

  let fadeMultiplier = 1;
  const fadeIn = sculpt.fadeIn || 0;
  const fadeOut = sculpt.fadeOut || 0;
  if (sculpt.region) {
    const rStart = Math.max(0, Math.min(1, Math.min(sculpt.region[0], sculpt.region[1])));
    const rEnd = Math.max(0, Math.min(1, Math.max(sculpt.region[0], sculpt.region[1])));
    const rSpan = Math.max(1e-5, rEnd - rStart);
    if (clampedT >= rStart && clampedT <= rEnd) {
      const localT = (clampedT - rStart) / rSpan;
      if (fadeIn > 0.001 && localT < fadeIn) {
        fadeMultiplier *= Math.sin((localT / fadeIn) * (Math.PI / 2));
      }
      if (fadeOut > 0.001 && localT > 1 - fadeOut) {
        fadeMultiplier *= Math.sin(Math.max(0, (1 - localT) / fadeOut) * (Math.PI / 2));
      }
    }
  } else {
    if (fadeIn > 0.001 && clampedT < fadeIn) {
      const u = clampedT / fadeIn;
      fadeMultiplier *= Math.sin(u * (Math.PI / 2));
    }
    if (fadeOut > 0.001 && clampedT > 1 - fadeOut) {
      const u = (1 - clampedT) / fadeOut;
      fadeMultiplier *= Math.sin(Math.max(0, u) * (Math.PI / 2));
    }
  }

  const gainDb = curveGainDb + gran.meanGainDb;
  const gainLinear = curveGainLinear * Math.pow(10, gran.meanGainDb / 20);
  const upperGainLinear = curveGainLinear * gran.upperGainLinear;
  const lowerGainLinear = curveGainLinear * gran.lowerGainLinear;

  return {
    gainLinear,
    upperGainLinear,
    lowerGainLinear,
    gainDb,
    warpedTime,
    fadeMultiplier,
    bend: gran.bend,
    smash: gran.smash,
    smooth: gran.smooth,
    sharpen: gran.sharpen,
  };
}

export function mapPlayheadTimeToSourceTime(
  playheadSec: number,
  arg2: number,
  arg3?: number | WaveSculptState | null,
  arg4?: WaveSculptState | null,
): number {
  const clipStartSec = typeof arg3 === 'number' ? arg2 : 0;
  const durationSec = typeof arg3 === 'number' ? arg3 : arg2;
  const sculpt = typeof arg3 === 'number' ? arg4 : arg3;
  if (!durationSec || durationSec <= 0 || !sculpt || isIdentityWaveSculpt(sculpt)) {
    return playheadSec;
  }
  const localPlayhead = playheadSec - clipStartSec;
  const normPlayhead = Math.max(0, Math.min(1, localPlayhead / durationSec));
  const { warpedTime } = evaluateSculptField(sculpt, normPlayhead);
  return clipStartSec + warpedTime * durationSec;
}

export function mapSourceTimeToPlayheadTime(
  sourceSec: number,
  arg2: number,
  arg3?: number | WaveSculptState | null,
  arg4?: WaveSculptState | null,
): number {
  const clipStartSec = typeof arg3 === 'number' ? arg2 : 0;
  const durationSec = typeof arg3 === 'number' ? arg3 : arg2;
  const sculpt = typeof arg3 === 'number' ? arg4 : arg3;
  if (!durationSec || durationSec <= 0 || !sculpt || isIdentityWaveSculpt(sculpt)) {
    return sourceSec;
  }
  const localSource = sourceSec - clipStartSec;
  const targetNorm = Math.max(0, Math.min(1, localSource / durationSec));
  let lo = 0;
  let hi = 1;
  for (let iter = 0; iter < 14; iter++) {
    const mid = 0.5 * (lo + hi);
    const { warpedTime } = evaluateSculptField(sculpt, mid);
    if (warpedTime < targetNorm) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return clipStartSec + 0.5 * (lo + hi) * durationSec;
}

function adaaTanhAntideriv(u: number): number {
  const absU = Math.abs(u);
  return absU + Math.log(1 + Math.exp(-2 * absU)) - 0.6931471805599453;
}

export function sculptBipolarPeaks(source: BipolarPeaks, sculpt?: WaveSculptState | null): BipolarPeaks {
  if (!sculpt || isIdentityWaveSculpt(sculpt)) return source;

  const count = source.bins;
  const mins = new Float32Array(count);
  const maxs = new Float32Array(count);
  const rms = new Float32Array(count);
  const low = source.low ? new Float32Array(count) : undefined;
  const mid = source.mid ? new Float32Array(count) : undefined;
  const high = source.high ? new Float32Array(count) : undefined;

  const driveAmount = Math.max(0, Math.min(1, sculpt.drive || 0));
  const crestAmount = Math.max(-1, Math.min(1, sculpt.crest || 0));
  const textureAmount = Math.max(-1, Math.min(1, sculpt.texture || 0));

  const sampleArray = (arr: Float32Array, normPos: number): number => {
    if (count <= 1) return arr[0] ?? 0;
    const exact = Math.max(0, Math.min(count - 1, normPos * (count - 1)));
    const i1 = Math.floor(exact);
    const i0 = Math.max(0, i1 - 1);
    const i2 = Math.min(count - 1, i1 + 1);
    const i3 = Math.min(count - 1, i1 + 2);
    const frac = exact - i1;
    return catmullRom(arr[i0], arr[i1], arr[i2], arr[i3], frac);
  };

  for (let bin = 0; bin < count; bin++) {
    const t = count > 1 ? bin / (count - 1) : 0;
    const {
      gainLinear,
      upperGainLinear,
      lowerGainLinear,
      warpedTime,
      fadeMultiplier,
      bend,
      smash,
      smooth,
      sharpen,
    } = evaluateSculptField(sculpt, t);

    const regionW = evaluateRegionMask(sculpt.region, t);
    const localDrive = driveAmount * regionW;
    const localCrest = crestAmount * regionW;
    const localTexture = textureAmount * regionW;

    const rawMinSample = sampleArray(source.mins, warpedTime);
    const rawMaxSample = sampleArray(source.maxs, warpedTime);
    const rawRmsSample = sampleArray(source.rms, warpedTime);

    const span = count > 2 ? 1.5 / (count - 1) : 0;
    const leftMin = span > 0 ? sampleArray(source.mins, Math.max(0, warpedTime - span)) : rawMinSample;
    const rightMin = span > 0 ? sampleArray(source.mins, Math.min(1, warpedTime + span)) : rawMinSample;
    const leftMax = span > 0 ? sampleArray(source.maxs, Math.max(0, warpedTime - span)) : rawMaxSample;
    const rightMax = span > 0 ? sampleArray(source.maxs, Math.min(1, warpedTime + span)) : rawMaxSample;
    const leftRms = span > 0 ? sampleArray(source.rms, Math.max(0, warpedTime - span)) : rawRmsSample;
    const rightRms = span > 0 ? sampleArray(source.rms, Math.min(1, warpedTime + span)) : rawRmsSample;

    const avgMinMag = 0.25 * Math.abs(leftMin) + 0.5 * Math.abs(rawMinSample) + 0.25 * Math.abs(rightMin);
    const avgMaxMag = 0.25 * Math.abs(leftMax) + 0.5 * Math.abs(rawMaxSample) + 0.25 * Math.abs(rightMax);
    const avgRms = 0.25 * leftRms + 0.5 * rawRmsSample + 0.25 * rightRms;

    const detailMin = Math.abs(rawMinSample) - avgMinMag;
    const detailMax = Math.abs(rawMaxSample) - avgMaxMag;

    const detailGain = Math.max(0.12, (1 - smooth * 0.82) * (1 + sharpen * 1.45 + Math.max(0, localCrest) * 0.6));
    const upGain = upperGainLinear * fadeMultiplier;
    const loGain = lowerGainLinear * fadeMultiplier;

    const effUpGain = upGain * (1 - smooth * 0.14);
    const effLoGain = loGain * (1 - smooth * 0.14);

    const bodyMax = avgMaxMag * effUpGain;
    const bodyMin = avgMinMag * effLoGain;

    let nextMax = Math.max(0, bodyMax + detailMax * detailGain * Math.min(2.6, effUpGain));
    let nextMin = -Math.max(0, bodyMin + detailMin * detailGain * Math.min(2.6, effLoGain));

    const textureFactor = Math.max(0.2, Math.min(1.85, 1 + (localTexture + bend * 0.35) * 0.45));
    let nextRms =
      (rawRmsSample * (1 - smooth * 0.65) + avgRms * (smooth * 0.65)) *
      gainLinear *
      fadeMultiplier *
      textureFactor;

    if (smash > 0.01) {
      const omega = 1 + smash * 4.2;
      const foldMin = -Math.abs(Math.sin(Math.abs(nextMin) * omega * (Math.PI * 0.5)));
      const foldMax = Math.abs(Math.sin(nextMax * omega * (Math.PI * 0.5)));
      nextMin = nextMin * (1 - smash * 0.72) + foldMin * (smash * 0.72);
      nextMax = nextMax * (1 - smash * 0.72) + foldMax * (smash * 0.72);
      nextRms = Math.min(Math.max(Math.abs(nextMin), Math.abs(nextMax)), nextRms * (1 + smash * 0.25));
    }

    if (localDrive > 0.001) {
      const k = 1 + localDrive * 3.5;
      const norm = Math.tanh(k);
      nextMin = Math.tanh(nextMin * k) / norm;
      nextMax = Math.tanh(nextMax * k) / norm;
      nextRms = Math.min(Math.max(Math.abs(nextMin), Math.abs(nextMax)), Math.tanh(nextRms * k) / norm);
    }

    mins[bin] = Math.max(-1.52, Math.min(0, nextMin));
    maxs[bin] = Math.max(0, Math.min(1.52, nextMax));
    rms[bin] = Math.max(0, Math.min(Math.max(-mins[bin], maxs[bin]), nextRms));

    if (low && mid && high && source.low && source.mid && source.high) {
      const wLow = Math.max(
        0,
        sampleArray(source.low, warpedTime) * (1 - localDrive * 0.25 + smooth * 0.35),
      );
      const wMid = Math.max(
        0,
        sampleArray(source.mid, warpedTime) *
          (1 + localTexture * 0.25 + localDrive * 0.2 + Math.abs(bend) * 0.35),
      );
      const wHigh = Math.max(
        0,
        sampleArray(source.high, warpedTime) *
          (1 +
            Math.max(0, localCrest) * 0.35 +
            localDrive * 0.45 +
            smash * 0.65 +
            sharpen * 0.75 -
            smooth * 0.45),
      );
      const sum = wLow + wMid + wHigh;
      if (sum > 1e-6) {
        low[bin] = wLow / sum;
        mid[bin] = wMid / sum;
        high[bin] = wHigh / sum;
      } else {
        low[bin] = 0.34;
        mid[bin] = 0.33;
        high[bin] = 0.33;
      }
    }
  }

  return {
    mins,
    maxs,
    rms,
    low,
    mid,
    high,
    bins: count,
    duration: source.duration,
  };
}

const sculptLodCache = new WeakMap<WaveLod, Map<string, WaveLod>>();
const MAX_SCULPT_LOD_CACHE_PER_LOD = 8;

function sculptLodCacheKey(sculpt: WaveSculptState, wStart: number, wEnd: number): string {
  return `${wStart.toFixed(5)}:${wEnd.toFixed(5)}:${JSON.stringify(sculpt)}`;
}

/**
 * Pure WaveLod deformer for 2D/WebGPU stage rendering.
 * Short-circuits by reference on identity sculpts (0 allocations) and caches
 * deformed outputs per WaveLod + sculpt signature + window range.
 * When `windowRange = [startFrac, endFrac]` is supplied for trimmed/offset clips,
 * deforms strictly bins inside the clip window using local `t ∈ [0, 1]` and leaves
 * out-of-window bins verbatim untouched.
 */
export function sculptWaveLod(
  lod: WaveLod,
  sculpt?: WaveSculptState | null,
  windowRange?: readonly [number, number],
): WaveLod {
  if (!sculpt || isIdentityWaveSculpt(sculpt) || lod.bins <= 0) return lod;

  const count = lod.bins;
  const wStart = windowRange ? Math.max(0, Math.min(1, Math.min(windowRange[0], windowRange[1]))) : 0;
  const wEnd = windowRange ? Math.max(wStart, Math.min(1, Math.max(windowRange[0], windowRange[1]))) : 1;
  if (wEnd - wStart <= 1e-6) return lod;

  const cacheKey = sculptLodCacheKey(sculpt, wStart, wEnd);
  let perLod = sculptLodCache.get(lod);
  const cached = perLod?.get(cacheKey);
  if (cached) return cached;

  const binStart = Math.max(0, Math.floor(wStart * count));
  const binEnd = Math.max(binStart + 1, Math.min(count, Math.ceil(wEnd * count)));
  const binSpan = binEnd - binStart;

  const minsL = new Float32Array(lod.minsL);
  const maxsL = new Float32Array(lod.maxsL);
  const rmsL = new Float32Array(lod.rmsL);
  const hasR = Boolean(lod.minsR && lod.maxsR && lod.rmsR);
  const minsR = hasR ? new Float32Array(lod.minsR!) : undefined;
  const maxsR = hasR ? new Float32Array(lod.maxsR!) : undefined;
  const rmsR = hasR ? new Float32Array(lod.rmsR!) : undefined;

  const driveAmount = Math.max(0, Math.min(1, sculpt.drive || 0));
  const crestAmount = Math.max(-1, Math.min(1, sculpt.crest || 0));
  const textureAmount = Math.max(-1, Math.min(1, sculpt.texture || 0));
  const span = binSpan > 2 ? 1.5 / (binSpan - 1) : 0;

  const sampleWindowArray = (arr: Float32Array, normPos: number): number => {
    if (binSpan <= 1) return arr[binStart] ?? 0;
    const clampedPos = Math.max(0, Math.min(1, normPos));
    const exact = binStart + clampedPos * (binSpan - 1);
    const i1 = Math.max(binStart, Math.min(binEnd - 1, Math.floor(exact)));
    const i0 = Math.max(binStart, i1 - 1);
    const i2 = Math.min(binEnd - 1, i1 + 1);
    const i3 = Math.min(binEnd - 1, i1 + 2);
    const frac = exact - i1;
    return catmullRom(arr[i0], arr[i1], arr[i2], arr[i3], frac);
  };

  const deformChannelBin = (
    srcMins: Float32Array,
    srcMaxs: Float32Array,
    srcRms: Float32Array,
    dstMins: Float32Array,
    dstMaxs: Float32Array,
    dstRms: Float32Array,
    bin: number,
    warpedTime: number,
    gainLinear: number,
    upperGainLinear: number,
    lowerGainLinear: number,
    fadeMultiplier: number,
    bend: number,
    smash: number,
    smooth: number,
    sharpen: number,
    localDrive: number,
    localCrest: number,
    localTexture: number,
  ) => {
    const rawMin = sampleWindowArray(srcMins, warpedTime);
    const rawMax = sampleWindowArray(srcMaxs, warpedTime);
    const rawRms = sampleWindowArray(srcRms, warpedTime);

    const leftMin = span > 0 ? sampleWindowArray(srcMins, Math.max(0, warpedTime - span)) : rawMin;
    const rightMin = span > 0 ? sampleWindowArray(srcMins, Math.min(1, warpedTime + span)) : rawMin;
    const leftMax = span > 0 ? sampleWindowArray(srcMaxs, Math.max(0, warpedTime - span)) : rawMax;
    const rightMax = span > 0 ? sampleWindowArray(srcMaxs, Math.min(1, warpedTime + span)) : rawMax;
    const leftRms = span > 0 ? sampleWindowArray(srcRms, Math.max(0, warpedTime - span)) : rawRms;
    const rightRms = span > 0 ? sampleWindowArray(srcRms, Math.min(1, warpedTime + span)) : rawRms;

    const avgMinMag = 0.25 * Math.abs(leftMin) + 0.5 * Math.abs(rawMin) + 0.25 * Math.abs(rightMin);
    const avgMaxMag = 0.25 * Math.abs(leftMax) + 0.5 * Math.abs(rawMax) + 0.25 * Math.abs(rightMax);
    const avgRms = 0.25 * leftRms + 0.5 * rawRms + 0.25 * rightRms;

    const detailMin = Math.abs(rawMin) - avgMinMag;
    const detailMax = Math.abs(rawMax) - avgMaxMag;

    const detailGain = Math.max(
      0.12,
      (1 - smooth * 0.82) * (1 + sharpen * 1.45 + Math.max(0, localCrest) * 0.6),
    );
    const upGain = upperGainLinear * fadeMultiplier;
    const loGain = lowerGainLinear * fadeMultiplier;
    const effUpGain = upGain * (1 - smooth * 0.14);
    const effLoGain = loGain * (1 - smooth * 0.14);

    let nextMax = Math.max(0, avgMaxMag * effUpGain + detailMax * detailGain * Math.min(2.6, effUpGain));
    let nextMin = -Math.max(0, avgMinMag * effLoGain + detailMin * detailGain * Math.min(2.6, effLoGain));

    const textureFactor = Math.max(0.2, Math.min(1.85, 1 + (localTexture + bend * 0.35) * 0.45));
    let nextRms =
      (rawRms * (1 - smooth * 0.65) + avgRms * (smooth * 0.65)) *
      gainLinear *
      fadeMultiplier *
      textureFactor;

    if (smash > 0.01) {
      const omega = 1 + smash * 4.2;
      const foldMin = -Math.abs(Math.sin(Math.abs(nextMin) * omega * (Math.PI * 0.5)));
      const foldMax = Math.abs(Math.sin(nextMax * omega * (Math.PI * 0.5)));
      nextMin = nextMin * (1 - smash * 0.72) + foldMin * (smash * 0.72);
      nextMax = nextMax * (1 - smash * 0.72) + foldMax * (smash * 0.72);
      nextRms = Math.min(Math.max(Math.abs(nextMin), Math.abs(nextMax)), nextRms * (1 + smash * 0.25));
    }

    if (localDrive > 0.001) {
      const k = 1 + localDrive * 3.5;
      const norm = Math.tanh(k);
      nextMin = Math.tanh(nextMin * k) / norm;
      nextMax = Math.tanh(nextMax * k) / norm;
      nextRms = Math.min(Math.max(Math.abs(nextMin), Math.abs(nextMax)), Math.tanh(nextRms * k) / norm);
    }

    dstMins[bin] = Math.max(-1.52, Math.min(0, nextMin));
    dstMaxs[bin] = Math.max(0, Math.min(1.52, nextMax));
    dstRms[bin] = Math.max(0, Math.min(Math.max(-dstMins[bin], dstMaxs[bin]), nextRms));
  };

  for (let bin = binStart; bin < binEnd; bin++) {
    const t = binSpan > 1 ? (bin - binStart) / (binSpan - 1) : 0;
    const {
      gainLinear,
      upperGainLinear,
      lowerGainLinear,
      warpedTime,
      fadeMultiplier,
      bend,
      smash,
      smooth,
      sharpen,
    } = evaluateSculptField(sculpt, t);

    const regionW = evaluateRegionMask(sculpt.region, t);
    const localDrive = driveAmount * regionW;
    const localCrest = crestAmount * regionW;
    const localTexture = textureAmount * regionW;

    deformChannelBin(
      lod.minsL,
      lod.maxsL,
      lod.rmsL,
      minsL,
      maxsL,
      rmsL,
      bin,
      warpedTime,
      gainLinear,
      upperGainLinear,
      lowerGainLinear,
      fadeMultiplier,
      bend,
      smash,
      smooth,
      sharpen,
      localDrive,
      localCrest,
      localTexture,
    );

    if (hasR && minsR && maxsR && rmsR) {
      deformChannelBin(
        lod.minsR!,
        lod.maxsR!,
        lod.rmsR!,
        minsR,
        maxsR,
        rmsR,
        bin,
        warpedTime,
        gainLinear,
        upperGainLinear,
        lowerGainLinear,
        fadeMultiplier,
        bend,
        smash,
        smooth,
        sharpen,
        localDrive,
        localCrest,
        localTexture,
      );
    }
  }

  const result: WaveLod = {
    bins: count,
    minsL,
    maxsL,
    rmsL,
    ...(hasR ? { minsR, maxsR, rmsR } : {}),
  };
  if (!perLod) {
    perLod = new Map<string, WaveLod>();
    sculptLodCache.set(lod, perLod);
  }
  if (perLod.size >= MAX_SCULPT_LOD_CACHE_PER_LOD) {
    const oldest = perLod.keys().next().value;
    if (oldest !== undefined) perLod.delete(oldest);
  }
  perLod.set(cacheKey, result);
  return result;
}

export function sculptMagnitudes(
  values: number[],
  sculpt?: WaveSculptState,
  sectionVolumes?: Array<{ region: [number, number]; volume: number }>,
): number[] {
  const hasSculptTransform = Boolean(sculpt && !isIdentityWaveSculpt(sculpt));
  const hasSecVols = Boolean(sectionVolumes && sectionVolumes.some((sv) => Math.abs(sv.volume - 1.0) > 0.01));
  if ((!hasSculptTransform && !hasSecVols) || values.length === 0) return values;
  const n = values.length;
  const out = new Array<number>(n);
  const driveAmount = hasSculptTransform ? Math.max(0, Math.min(1, sculpt!.drive ?? 0)) : 0;
  const crestAmount = hasSculptTransform ? Math.max(-1, Math.min(1, sculpt!.crest ?? 0)) : 0;
  const textureAmount = hasSculptTransform ? Math.max(-1, Math.min(1, sculpt!.texture ?? 0)) : 0;
  const sculptRegion = hasSculptTransform ? sculpt!.region : undefined;

  const sampleAt = (normT: number): number => {
    if (n <= 1) return values[0] ?? 0;
    const pos = Math.max(0, Math.min(1, normT)) * (n - 1);
    const i1 = Math.max(0, Math.min(n - 1, Math.floor(pos)));
    const i0 = Math.max(0, i1 - 1);
    const i2 = Math.min(n - 1, i1 + 1);
    const i3 = Math.min(n - 1, i1 + 2);
    return Math.max(0, catmullRom(values[i0] ?? 0, values[i1] ?? 0, values[i2] ?? 0, values[i3] ?? 0, pos - i1));
  };

  const span = n > 2 ? 1.5 / (n - 1) : 0;

  for (let i = 0; i < n; i++) {
    const t = n > 1 ? i / (n - 1) : 0;
    let p: number;
    if (hasSculptTransform) {
      const regionMask = evaluateRegionMask(sculptRegion, t);
      const {
        gainLinear,
        warpedTime,
        fadeMultiplier,
        bend,
        smash,
        smooth,
        sharpen,
      } = evaluateSculptField(sculpt!, t);

      const rawVal = sampleAt(warpedTime);
      const prevVal = span > 0 ? sampleAt(warpedTime - span) : rawVal;
      const nextVal = span > 0 ? sampleAt(warpedTime + span) : rawVal;
      const avgVal = 0.25 * prevVal + 0.5 * rawVal + 0.25 * nextVal;
      const detail = rawVal - avgVal;

      const effFade = 1 - regionMask + regionMask * fadeMultiplier;
      const effTexture = textureAmount * regionMask;
      const effCrest = crestAmount * regionMask;
      const effDrive = driveAmount * regionMask;

      const totalGain = gainLinear * effFade * Math.max(0.4, 1 + (effTexture + bend * 0.25) * 0.22);
      const detailGain = Math.max(
        0.12,
        (1 - smooth * 0.85) * (1 + sharpen * 1.55 + Math.max(0, effCrest) * 0.65),
      );
      const effectiveGain = totalGain * (1 - smooth * 0.14);
      const body = avgVal * effectiveGain;
      p = Math.max(0, body + detail * detailGain * Math.min(2.6, effectiveGain));

      if (smash > 0.001) {
        const foldFreq = 1 + smash * 3.8;
        const folded = Math.abs(Math.sin(p * foldFreq * (Math.PI * 0.5)));
        p = p * (1 - smash * 0.72) + folded * (smash * 0.72);
      }

      if (effDrive > 0.001) {
        const k = 1 + effDrive * 3.5;
        p = Math.tanh(p * k) / Math.tanh(k);
      }
    } else {
      p = values[i] ?? 0;
    }

    if (hasSecVols && sectionVolumes) {
      for (const sv of sectionVolumes) {
        if (Math.abs(sv.volume - 1.0) <= 0.01) continue;
        const volMask = evaluateRegionMask(sv.region, t);
        if (volMask > 0) {
          p *= 1 - volMask + volMask * sv.volume;
        }
      }
    }

    out[i] = Math.min(1.52, Math.max(0, p));
  }
  return out;
}

function allocateAudioBuffer(numChannels: number, length: number, sampleRate: number): AudioBuffer {
  const chCount = Math.max(1, Math.round(numChannels || 1));
  const frames = Math.max(1, Math.round(length || 1));
  const sr = Math.max(8000, Math.round(sampleRate || 48000));
  if (typeof AudioBuffer === 'function') {
    try {
      return new AudioBuffer({ numberOfChannels: chCount, length: frames, sampleRate: sr });
    } catch {
      // Fall through
    }
  }
  if (typeof window !== 'undefined') {
    try {
      return getDecodeContext().createBuffer(chCount, frames, sr);
    } catch {
      // Fall through
    }
  }
  const channels = Array.from({ length: chCount }, () => new Float32Array(frames));
  return {
    sampleRate: sr,
    length: frames,
    duration: frames / sr,
    numberOfChannels: chCount,
    getChannelData: (ch: number) => channels[Math.max(0, Math.min(chCount - 1, ch))],
    copyFromChannel: (dest: Float32Array, ch: number, bufferOffset = 0) => {
      const src = channels[Math.max(0, Math.min(chCount - 1, ch))];
      const count = Math.min(dest.length, Math.max(0, src.length - bufferOffset));
      if (count > 0) dest.set(src.subarray(bufferOffset, bufferOffset + count), 0);
    },
    copyToChannel: (src: Float32Array, ch: number, bufferOffset = 0) => {
      const dst = channels[Math.max(0, Math.min(chCount - 1, ch))];
      const count = Math.min(src.length, Math.max(0, dst.length - bufferOffset));
      if (count > 0) dst.set(src.subarray(0, count), bufferOffset);
    },
  } as unknown as AudioBuffer;
}

export function applyWaveSculptToAudioBuffer(
  source: AudioBuffer,
  sculpt?: WaveSculptState | null,
  targetBuffer?: AudioBuffer | null,
  range?: [number, number],
  clipWindow?: SculptClipWindow,
): AudioBuffer {
  if (!source || typeof source.getChannelData !== 'function') return source;
  if (!sculpt || isIdentityWaveSculpt(sculpt)) {
    if (targetBuffer && targetBuffer !== source && targetBuffer.length === source.length) {
      for (let ch = 0; ch < source.numberOfChannels; ch++) {
        targetBuffer.getChannelData(ch).set(source.getChannelData(ch));
      }
      return targetBuffer;
    }
    return source;
  }

  const numChannels = source.numberOfChannels;
  const length = source.length;
  const sampleRate = source.sampleRate;
  const reuseTarget = Boolean(
    targetBuffer &&
      targetBuffer !== source &&
      targetBuffer.numberOfChannels === numChannels &&
      targetBuffer.length === length &&
      targetBuffer.sampleRate === sampleRate,
  );
  const out = reuseTarget ? targetBuffer! : allocateAudioBuffer(numChannels, length, sampleRate);

  // Zero-silence guard: if `range` is passed without an existing cached `targetBuffer`,
  // ignore `range` and render the entire clip window so samples outside `range` are never 0.0
  // and any other sculpt features outside `range` are rendered accurately.
  const effectiveRange = reuseTarget ? range : undefined;

  let winStart = 0;
  let winEnd = length;
  if (clipWindow && clipWindow.durationSec > 0 && length > 0 && sampleRate > 0) {
    const rawStart = Math.round(Math.max(0, clipWindow.offsetSec || 0) * sampleRate);
    const rawLen = Math.round(Math.max(0, clipWindow.durationSec) * sampleRate);
    // Match resolveOffset pre-sliced buffer guard: if offset exceeds buffer duration, start at 0
    const safeStart = rawStart >= length - Math.round(0.05 * sampleRate) ? 0 : rawStart;
    winStart = Math.max(0, Math.min(length, safeStart));
    winEnd = Math.max(winStart, Math.min(length, winStart + rawLen));
  }
  const winLen = winEnd - winStart;
  if (winLen <= 0) {
    for (let ch = 0; ch < numChannels; ch++) {
      out.getChannelData(ch).set(source.getChannelData(ch));
    }
    return out;
  }

  const driveAmount = Math.max(0, Math.min(1, sculpt.drive || 0));
  const crestAmount = Math.max(-1, Math.min(1, sculpt.crest || 0));
  const textureAmount = Math.max(-1, Math.min(1, sculpt.texture || 0));

  const LUT_SIZE = 16384;
  const upperGainLut = new Float32Array(LUT_SIZE);
  const lowerGainLut = new Float32Array(LUT_SIZE);
  const warpLut = new Float32Array(LUT_SIZE);
  const bendLut = new Float32Array(LUT_SIZE);
  const gammaLut = new Float32Array(LUT_SIZE);
  const smashLut = new Float32Array(LUT_SIZE);
  const smoothLut = new Float32Array(LUT_SIZE);
  const sharpenLut = new Float32Array(LUT_SIZE);
  const regionLut = sculpt.region ? new Float32Array(LUT_SIZE) : null;

  const lutStart = effectiveRange
    ? Math.max(0, Math.floor(Math.min(effectiveRange[0], effectiveRange[1]) * (LUT_SIZE - 1)) - 2)
    : 0;
  const lutEnd = effectiveRange
    ? Math.min(LUT_SIZE - 1, Math.ceil(Math.max(effectiveRange[0], effectiveRange[1]) * (LUT_SIZE - 1)) + 2)
    : LUT_SIZE - 1;

  let hasWarp = false;
  let hasGainBoost = false;
  let hasGainCut = false;
  let hasAsymmetry = false;
  let hasBend = false;
  let hasSmash = false;
  let hasSmooth = false;
  let hasSharpen = false;

  for (let i = lutStart; i <= lutEnd; i++) {
    const t = i / (LUT_SIZE - 1);
    const field = evaluateSculptField(sculpt, t);
    const uGain = field.upperGainLinear * field.fadeMultiplier;
    const lGain = field.lowerGainLinear * field.fadeMultiplier;
    upperGainLut[i] = uGain;
    lowerGainLut[i] = lGain;
    warpLut[i] = field.warpedTime;
    bendLut[i] = field.bend;
    gammaLut[i] = Math.abs(field.bend) > 0.005 ? Math.pow(2, -field.bend * 1.15) : 1;
    smashLut[i] = field.smash;
    smoothLut[i] = field.smooth;
    sharpenLut[i] = field.sharpen;
    if (regionLut) regionLut[i] = evaluateRegionMask(sculpt.region, t);
    if (Math.abs(field.warpedTime - t) > 1e-6) hasWarp = true;
    if (uGain > 1.005 || lGain > 1.005) hasGainBoost = true;
    if (uGain < 0.995 || lGain < 0.995) hasGainCut = true;
    if (Math.abs(uGain - lGain) > 0.01) hasAsymmetry = true;
    if (Math.abs(field.bend) > 0.005) hasBend = true;
    if (field.smash > 0.005) hasSmash = true;
    if (field.smooth > 0.005) hasSmooth = true;
    if (field.sharpen > 0.005) hasSharpen = true;
  }

  const hasDrive = driveAmount > 0.002;
  const hasCrestOrTexture = Math.abs(crestAmount) > 0.002 || Math.abs(textureAmount) > 0.002;
  const needsEnvelopeAndCrossover = hasCrestOrTexture || hasGainBoost || hasSharpen;

  const safeSr = Math.max(8000, sampleRate);
  const alphaCrossover = 1 - Math.exp((-2 * Math.PI * 2200) / safeSr);
  const alphaDampLp = 1 - Math.exp((-2 * Math.PI * 620) / safeSr);
  const alphaSmoothLp = 1 - Math.exp((-2 * Math.PI * 1050) / safeSr);
  const dcBlockR = Math.exp((-2 * Math.PI * 18) / safeSr);

  const startSample = effectiveRange
    ? Math.max(
        winStart,
        winStart + Math.floor(Math.min(effectiveRange[0], effectiveRange[1]) * Math.max(0, winLen - 1)),
      )
    : winStart;
  const endSample = effectiveRange
    ? Math.min(
        winEnd,
        winStart + Math.ceil(Math.max(effectiveRange[0], effectiveRange[1]) * Math.max(0, winLen - 1)) + 1,
      )
    : winEnd;

  for (let ch = 0; ch < numChannels; ch++) {
    const srcData = source.getChannelData(ch);
    const dstData = out.getChannelData(ch);

    // Copy samples outside the active clip window verbatim from source
    if (!reuseTarget || !effectiveRange) {
      if (winStart > 0) {
        dstData.set(srcData.subarray(0, winStart), 0);
      }
      if (winEnd < length) {
        dstData.set(srcData.subarray(winEnd), winEnd);
      }
    }

    let fastEnv = 0;
    let slowEnv = 0;
    let crossoverLp = startSample > 0 ? srcData[startSample - 1] : 0;
    let smoothLp = crossoverLp;
    let dampLp1 = crossoverLp;
    let dampLp2 = crossoverLp;
    let apPrevX = crossoverLp;
    let apPrevY = crossoverLp;
    let dcPrevX = 0;
    let dcPrevY = 0;
    let prevOut = startSample > 0 ? dstData[startSample - 1] : 0;
    let prevDriveU = crossoverLp;
    let prevDriveF1 = hasDrive ? adaaTanhAntideriv(prevDriveU) : 0;
    let prevFoldU = 0;
    let prevFoldF1 = -1;

    for (let i = startSample; i < endSample; i++) {
      const normT = winLen > 1 ? (i - winStart) / (winLen - 1) : 0;
      const lutPos = normT * (LUT_SIZE - 1);
      const lutIdx = Math.min(LUT_SIZE - 2, Math.floor(lutPos));
      const lutFrac = lutPos - lutIdx;

      const uGain = upperGainLut[lutIdx] * (1 - lutFrac) + upperGainLut[lutIdx + 1] * lutFrac;
      const lGain = lowerGainLut[lutIdx] * (1 - lutFrac) + lowerGainLut[lutIdx + 1] * lutFrac;
      const regionW = regionLut
        ? regionLut[lutIdx] * (1 - lutFrac) + regionLut[lutIdx + 1] * lutFrac
        : 1;

      let rawSample: number;
      if (!hasWarp) {
        rawSample = srcData[i];
      } else {
        const warpedNorm = warpLut[lutIdx] * (1 - lutFrac) + warpLut[lutIdx + 1] * lutFrac;
        if (Math.abs(warpedNorm - normT) < 1e-6) {
          rawSample = srcData[i];
        } else {
          const srcFrame = winStart + warpedNorm * Math.max(0, winLen - 1);
          const f1 = Math.max(winStart, Math.min(winEnd - 1, Math.floor(srcFrame)));
          const f0 = Math.max(0, f1 - 1);
          const f2 = Math.min(length - 1, f1 + 1);
          const f3 = Math.min(length - 1, f1 + 2);
          const frac = srcFrame - f1;
          const y0 = srcData[f0];
          const y1 = srcData[f1];
          const y2 = srcData[f2];
          const y3 = srcData[f3];
          const c0 = y1;
          const c1 = 0.5 * (y2 - y0);
          const c2 = y0 - 2.5 * y1 + 2 * y2 - 0.5 * y3;
          const c3 = 0.5 * (y3 - y0) + 1.5 * (y1 - y2);
          rawSample = ((c3 * frac + c2) * frac + c1) * frac + c0;
        }
      }

      const polarityGain = rawSample >= 0 ? uGain : lGain;
      let sample: number;

      if (needsEnvelopeAndCrossover) {
        const sharpen = hasSharpen ? sharpenLut[lutIdx] * (1 - lutFrac) + sharpenLut[lutIdx + 1] * lutFrac : 0;
        const smooth = hasSmooth ? smoothLut[lutIdx] * (1 - lutFrac) + smoothLut[lutIdx + 1] * lutFrac : 0;
        const absSample = Math.abs(rawSample);
        fastEnv = absSample > fastEnv ? fastEnv * 0.6 + absSample * 0.4 : fastEnv * 0.985 + absSample * 0.015;
        slowEnv = slowEnv * 0.9965 + absSample * 0.0035;
        const transientDiff = Math.max(0, fastEnv - slowEnv);
        const transientRatio = fastEnv > 1e-5 ? transientDiff / fastEnv : 0;

        crossoverLp += alphaCrossover * (rawSample - crossoverLp);
        const highBand = rawSample - crossoverLp;

        const effCrestParam = crestAmount * regionW;
        const effTextureParam = textureAmount * regionW;
        const effectiveCrest = effCrestParam + sharpen * 1.45 - smooth * 0.75;
        const crestFactor = Math.max(0.15, 1 + effectiveCrest * (transientRatio * 1.1 + 0.25));
        const bodyFactor = 1 + effTextureParam * (1 - transientRatio) * 0.55;

        sample = rawSample * polarityGain * crestFactor * bodyFactor;

        if (polarityGain > 1.005) {
          const boostAmount = Math.min(2.2, polarityGain - 1);
          const exciter = highBand * boostAmount * (0.65 + transientRatio * 0.95);
          const harmDrive = Math.min(0.45, boostAmount * 0.22);
          const harmonics = harmDrive * (sample * Math.abs(sample) * 0.85 + 0.35 * sample * sample * sample);
          sample += exciter + harmonics;
        }
        if (sharpen > 0.005) {
          sample += highBand * polarityGain * sharpen * (1.4 + transientRatio * 1.7);
        }
      } else {
        sample = rawSample * polarityGain;
      }

      if (hasGainCut || hasSmooth) {
        dampLp1 += alphaDampLp * (sample - dampLp1);
        dampLp2 += alphaDampLp * (dampLp1 - dampLp2);
        if (polarityGain < 0.995) {
          const cutDepth = Math.min(1, (1 - polarityGain) * 0.95);
          const wetDamp = cutDepth * 0.68;
          sample = sample * (1 - wetDamp) + dampLp2 * wetDamp;
        }
      }

      if (hasBend) {
        const bend = bendLut[lutIdx] * (1 - lutFrac) + bendLut[lutIdx + 1] * lutFrac;
        const absBend = Math.abs(bend);
        if (absBend > 0.005) {
          const apCoeff = Math.max(-0.72, Math.min(0.72, bend * 0.68));
          const apOut = apCoeff * (sample - apPrevY) + apPrevX;
          apPrevX = sample;
          apPrevY = apOut;
          const dispersed = sample * (1 - absBend * 0.72) + apOut * (absBend * 0.72);
          const gamma = gammaLut[lutIdx] * (1 - lutFrac) + gammaLut[lutIdx + 1] * lutFrac;
          const mag = Math.abs(dispersed);
          if (mag > 1e-6) {
            sample = (dispersed >= 0 ? 1 : -1) * Math.pow(mag, gamma);
          } else {
            sample = dispersed;
          }
        } else {
          apPrevX = sample;
          apPrevY = sample;
        }
      }

      if (hasSmash) {
        const smash = smashLut[lutIdx] * (1 - lutFrac) + smashLut[lutIdx + 1] * lutFrac;
        if (smash > 0.005) {
          const omega = 1.35 + smash * 5.8;
          const foldU = sample * omega;
          const foldF1 = -Math.cos(foldU);
          const du = foldU - prevFoldU;
          const folded = Math.abs(du) > 1e-5 ? (foldF1 - prevFoldF1) / du : Math.sin(0.5 * (foldU + prevFoldU));
          prevFoldU = foldU;
          prevFoldF1 = foldF1;
          sample = sample * (1 - smash * 0.82) + folded * (smash * 0.82);
        } else {
          prevFoldU = sample;
          prevFoldF1 = -Math.cos(sample);
        }
      }

      if (hasSmooth) {
        smoothLp += alphaSmoothLp * (sample - smoothLp);
        const smooth = smoothLut[lutIdx] * (1 - lutFrac) + smoothLut[lutIdx + 1] * lutFrac;
        if (smooth > 0.005) {
          const maxSlew = Math.max(0.012, 0.32 * (1 - smooth * 0.9));
          const delta = sample - prevOut;
          const slewLimited =
            Math.abs(delta) > maxSlew ? prevOut + (delta > 0 ? maxSlew : -maxSlew) : sample;
          sample = slewLimited * (1 - smooth * 0.72) + smoothLp * (smooth * 0.72);
        }
      }

      const localDrive = driveAmount * regionW;
      if (hasDrive && localDrive > 0.002) {
        const k = 1 + localDrive * 5.5;
        const u = sample * k;
        const f1Val = adaaTanhAntideriv(u);
        const du = u - prevDriveU;
        const sat =
          Math.abs(du) > 1e-5 ? (f1Val - prevDriveF1) / du : Math.tanh(0.5 * (u + prevDriveU));
        prevDriveU = u;
        prevDriveF1 = f1Val;
        sample = (sat / Math.tanh(k)) * (1 + localDrive * 0.35);
      } else if (hasDrive) {
        prevDriveU = sample;
        prevDriveF1 = adaaTanhAntideriv(sample);
      }

      if (hasAsymmetry) {
        const dcOut = sample - dcPrevX + dcBlockR * dcPrevY;
        dcPrevX = sample;
        dcPrevY = dcOut;
        sample = dcOut;
      }

      const absOut = Math.abs(sample);
      const ceilingOut =
        absOut > 1.6
          ? (sample >= 0 ? 1 : -1) * (1.6 + 0.9 * Math.tanh((absOut - 1.6) / 0.9))
          : sample;
      dstData[i] = ceilingOut;
      prevOut = ceilingOut;
    }
  }

  return out;
}
