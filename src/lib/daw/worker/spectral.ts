/**
 * Dedicated Static Vite `?worker` — Spectral Surgery & Off-Main-Thread STFT Spectrogram (`worker/spectral.ts`)
 * - Zero `.toString()` Blob hacks, zero CSP `blob:` requirements
 * - Runs phase-preserving COLA STFT surgery (`box`, `brush`, `lasso`, `comb`, `heal`)
 *   and 20 Hz..20 kHz log-frequency STFT spectrograms off the main thread
 */

import type { WebGpuNavigatorApi } from '../render/gpu';

export type SpectralOpKind = 'box' | 'brush' | 'lasso' | 'comb' | 'heal';

export interface SpectralBox {
  startSec: number;
  endSec: number;
  lowHz: number;
  highHz: number;
}

export interface SpectralBrushStroke {
  timeSec: number;
  freqHz: number;
  radiusSec: number;
  radiusHz: number;
}

export interface SpectralLassoPoint {
  timeSec: number;
  freqHz: number;
}

export interface SpectralCombSpec {
  startSec: number;
  endSec: number;
  fundamentalHz: number;
  harmonics?: number;
  bandwidthHz?: number;
}

export interface SpectralEditRequest {
  channels: Float32Array[];
  sampleRate: number;
  tool: SpectralOpKind;
  gainDb: number;
  box?: SpectralBox;
  brushStrokes?: SpectralBrushStroke[];
  lassoPoints?: SpectralLassoPoint[];
  comb?: SpectralCombSpec;
  fftSize?: 2048 | 4096;
  useWebGpu?: boolean;
}

export interface SpectralEditResult {
  edited: Float32Array[];
  residual: Float32Array[];
  durationMs: number;
  backend?: 'webgpu' | 'cpu';
}

interface SpectralSurgeryContext {
  sampleRate: number;
  N: 2048 | 4096;
  H: number;
  halfBins: number;
  binHzStep: number;
  hopSec: number;
  tool: SpectralOpKind;
  targetGain: number;
  win: Float64Array;
  fftInPlace: (re: Float64Array, im: Float64Array, inverse: boolean) => void;
  evalMaskAlpha: (t: number, f: number) => number;
  toolMinSec: number;
  toolMaxSec: number;
  hasActiveWindow: boolean;
  noOpGain: boolean;
}

function createSpectralSurgeryContext(req: SpectralEditRequest): SpectralSurgeryContext {
  const sampleRate = Math.max(8000, Number(req.sampleRate) || 48000);
  const N: 2048 | 4096 = req.fftSize === 4096 ? 4096 : 2048;
  const H = N >> 2;
  const halfBins = (N >> 1) + 1;
  const binHzStep = sampleRate / N;
  const hopSec = H / sampleRate;
  const nyquist = sampleRate * 0.5;
  const tool = req.tool;
  const targetGain = Math.pow(10, (Number.isFinite(req.gainDb) ? req.gainDb : 0) / 20);

  const bits = Math.round(Math.log2(N));
  const bitRev = new Uint32Array(N);
  for (let i = 0; i < N; i++) {
    let x = i;
    let r = 0;
    for (let b = 0; b < bits; b++) {
      r = (r << 1) | (x & 1);
      x >>>= 1;
    }
    bitRev[i] = r;
  }
  const cosTab = new Float64Array(N >> 1);
  const sinTab = new Float64Array(N >> 1);
  for (let i = 0; i < (N >> 1); i++) {
    const ang = (-2 * Math.PI * i) / N;
    cosTab[i] = Math.cos(ang);
    sinTab[i] = Math.sin(ang);
  }

  const win = new Float64Array(N);
  for (let n = 0; n < N; n++) {
    win[n] = Math.sin((Math.PI * n) / N);
  }

  const fftInPlace = (re: Float64Array, im: Float64Array, inverse: boolean) => {
    for (let i = 0; i < N; i++) {
      const j = bitRev[i];
      if (j > i) {
        const tr = re[i];
        re[i] = re[j];
        re[j] = tr;
        const ti = im[i];
        im[i] = im[j];
        im[j] = ti;
      }
    }
    for (let size = 2; size <= N; size <<= 1) {
      const half = size >> 1;
      const step = N / size;
      for (let i = 0; i < N; i += size) {
        for (let k = 0; k < half; k++) {
          const idx = k * step;
          const wr = cosTab[idx];
          const wi = inverse ? -sinTab[idx] : sinTab[idx];
          const p = i + k;
          const q = p + half;
          const qr = re[q] * wr - im[q] * wi;
          const qi = re[q] * wi + im[q] * wr;
          re[q] = re[p] - qr;
          im[q] = im[p] - qi;
          re[p] += qr;
          im[p] += qi;
        }
      }
    }
    if (inverse) {
      const invN = 1 / N;
      for (let i = 0; i < N; i++) {
        re[i] *= invN;
        im[i] *= invN;
      }
    }
  };

  const smoothstep01 = (x: number): number => {
    if (x <= 0) return 0;
    if (x >= 1) return 1;
    return 0.5 - 0.5 * Math.cos(Math.PI * x);
  };

  const boxSpec = req.box
    ? {
        t0: Math.min(req.box.startSec, req.box.endSec),
        t1: Math.max(req.box.startSec, req.box.endSec),
        f0: Math.max(0, Math.min(req.box.lowHz, req.box.highHz)),
        f1: Math.min(nyquist, Math.max(req.box.lowHz, req.box.highHz)),
      }
    : null;
  const boxTFeather = boxSpec ? Math.min((boxSpec.t1 - boxSpec.t0) * 0.15, hopSec * 1.5) : 0;
  const boxFFeather = boxSpec ? Math.min((boxSpec.f1 - boxSpec.f0) * 0.15, binHzStep * 1.5) : 0;

  const strokes = Array.isArray(req.brushStrokes) ? req.brushStrokes : [];
  let brushTMin = Infinity;
  let brushTMax = -Infinity;
  for (let i = 0; i < strokes.length; i++) {
    const s = strokes[i];
    const rT = Math.max(hopSec * 0.5, s.radiusSec || 0.05);
    if (s.timeSec - rT < brushTMin) brushTMin = s.timeSec - rT;
    if (s.timeSec + rT > brushTMax) brushTMax = s.timeSec + rT;
  }

  const lasso = Array.isArray(req.lassoPoints) && req.lassoPoints.length >= 3 ? req.lassoPoints : null;
  let lassoTMin = Infinity;
  let lassoTMax = -Infinity;
  let lassoFMin = Infinity;
  let lassoFMax = -Infinity;
  if (lasso) {
    for (let i = 0; i < lasso.length; i++) {
      const p = lasso[i];
      if (p.timeSec < lassoTMin) lassoTMin = p.timeSec;
      if (p.timeSec > lassoTMax) lassoTMax = p.timeSec;
      if (p.freqHz < lassoFMin) lassoFMin = p.freqHz;
      if (p.freqHz > lassoFMax) lassoFMax = p.freqHz;
    }
  }

  const combSpec = req.comb
    ? {
        t0: Math.min(req.comb.startSec, req.comb.endSec),
        t1: Math.max(req.comb.startSec, req.comb.endSec),
        f0: Math.max(20, Number(req.comb.fundamentalHz) || 60),
        harmonics: Math.max(1, Math.min(12, Math.round(req.comb.harmonics ?? 12))),
        bw: Math.max(
          binHzStep * 1.1,
          Number(req.comb.bandwidthHz) || Math.max(16, (Number(req.comb.fundamentalHz) || 60) * 0.08),
        ),
      }
    : null;
  const combTFeather = combSpec ? Math.min((combSpec.t1 - combSpec.t0) * 0.15, hopSec * 1.5) : 0;

  const evalBoxWeight = (t: number, f: number): number => {
    if (!boxSpec) return 0;
    if (t < boxSpec.t0 - boxTFeather || t > boxSpec.t1 + boxTFeather) return 0;
    if (f < boxSpec.f0 - boxFFeather || f > boxSpec.f1 + boxFFeather) return 0;
    let wt = 1;
    if (boxTFeather > 1e-6) {
      if (t < boxSpec.t0) wt = smoothstep01((t - (boxSpec.t0 - boxTFeather)) / boxTFeather);
      else if (t > boxSpec.t1) wt = smoothstep01((boxSpec.t1 + boxTFeather - t) / boxTFeather);
    } else if (t < boxSpec.t0 || t > boxSpec.t1) {
      return 0;
    }
    let wf = 1;
    if (boxFFeather > 1e-6) {
      if (f < boxSpec.f0) wf = smoothstep01((f - (boxSpec.f0 - boxFFeather)) / boxFFeather);
      else if (f > boxSpec.f1) wf = smoothstep01((boxSpec.f1 + boxFFeather - f) / boxFFeather);
    } else if (f < boxSpec.f0 || f > boxSpec.f1) {
      return 0;
    }
    return wt * wf;
  };

  const evalBrushWeight = (t: number, f: number): number => {
    if (strokes.length === 0 || t < brushTMin || t > brushTMax) return 0;
    let best = 0;
    for (let i = 0; i < strokes.length; i++) {
      const s = strokes[i];
      const rT = Math.max(hopSec * 0.5, s.radiusSec || 0.05);
      const dt = (t - s.timeSec) / rT;
      if (dt * dt >= 1) continue;
      const rF = Math.max(binHzStep * 0.75, s.radiusHz || 120);
      const df = (f - s.freqHz) / rF;
      const d2 = dt * dt + df * df;
      if (d2 >= 1) continue;
      const w = 0.5 * (1 + Math.cos(Math.PI * Math.sqrt(d2)));
      if (w > best) best = w;
    }
    return best;
  };

  const evalLassoWeight = (t: number, f: number): number => {
    if (!lasso) return 0;
    const tPad = hopSec * 1.25;
    const fPad = binHzStep * 1.25;
    if (t < lassoTMin - tPad || t > lassoTMax + tPad || f < lassoFMin - fPad || f > lassoFMax + fPad) {
      return 0;
    }
    let inside = false;
    const nPts = lasso.length;
    for (let i = 0, j = nPts - 1; i < nPts; j = i++) {
      const xi = lasso[i].timeSec;
      const yi = lasso[i].freqHz;
      const xj = lasso[j].timeSec;
      const yj = lasso[j].freqHz;
      const intersect = (yi > f) !== (yj > f) && t < ((xj - xi) * (f - yi)) / (yj - yi + 1e-12) + xi;
      if (intersect) inside = !inside;
    }
    if (inside) return 1.0;

    let minNormDist2 = Infinity;
    for (let i = 0, j = nPts - 1; i < nPts; j = i++) {
      const ax = lasso[j].timeSec / hopSec;
      const ay = lasso[j].freqHz / binHzStep;
      const bx = lasso[i].timeSec / hopSec;
      const by = lasso[i].freqHz / binHzStep;
      const px = t / hopSec;
      const py = f / binHzStep;
      const dx = bx - ax;
      const dy = by - ay;
      const len2 = dx * dx + dy * dy;
      const u = len2 > 1e-9 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0;
      const cx = ax + u * dx - px;
      const cy = ay + u * dy - py;
      const d2 = cx * cx + cy * cy;
      if (d2 < minNormDist2) minNormDist2 = d2;
    }
    const dist = Math.sqrt(minNormDist2);
    if (dist >= 1.25) return 0;
    return 0.5 * (1 + Math.cos((Math.PI * dist) / 1.25)) * 0.5;
  };

  const evalCombWeight = (t: number, f: number): number => {
    if (!combSpec) return 0;
    if (t < combSpec.t0 - combTFeather || t > combSpec.t1 + combTFeather) return 0;
    let wt = 1;
    if (combTFeather > 1e-6) {
      if (t < combSpec.t0) wt = smoothstep01((t - (combSpec.t0 - combTFeather)) / combTFeather);
      else if (t > combSpec.t1) wt = smoothstep01((combSpec.t1 + combTFeather - t) / combTFeather);
    } else if (t < combSpec.t0 || t > combSpec.t1) {
      return 0;
    }
    const halfBw = combSpec.bw * 0.5;
    const skirt = Math.max(binHzStep, combSpec.bw * 0.25);
    let wf = 0;
    for (let k = 1; k <= combSpec.harmonics; k++) {
      const hk = combSpec.f0 * k;
      if (hk > nyquist + halfBw + skirt) break;
      const df = Math.abs(f - hk);
      if (df <= halfBw) {
        wf = 1;
        break;
      }
      if (df < halfBw + skirt) {
        const w = 0.5 * (1 + Math.cos((Math.PI * (df - halfBw)) / skirt));
        if (w > wf) wf = w;
      }
    }
    return wt * wf;
  };

  const evalMaskAlpha = (t: number, f: number): number => {
    let a = 0;
    if (boxSpec) a = Math.max(a, evalBoxWeight(t, f));
    if (strokes.length > 0) a = Math.max(a, evalBrushWeight(t, f));
    if (lasso) a = Math.max(a, evalLassoWeight(t, f));
    if (combSpec) a = Math.max(a, evalCombWeight(t, f));
    return a;
  };

  let toolMinSec = Infinity;
  let toolMaxSec = -Infinity;
  const expandTimeSpan = (t0: number, t1: number) => {
    if (t0 < toolMinSec) toolMinSec = t0;
    if (t1 > toolMaxSec) toolMaxSec = t1;
  };
  if (boxSpec) expandTimeSpan(boxSpec.t0 - boxTFeather, boxSpec.t1 + boxTFeather);
  if (strokes.length > 0) expandTimeSpan(brushTMin, brushTMax);
  if (lasso) expandTimeSpan(lassoTMin - hopSec * 1.25, lassoTMax + hopSec * 1.25);
  if (combSpec) expandTimeSpan(combSpec.t0 - combTFeather, combSpec.t1 + combTFeather);

  const hasActiveWindow = Number.isFinite(toolMinSec) && Number.isFinite(toolMaxSec) && toolMaxSec >= toolMinSec;
  const noOpGain = tool !== 'heal' && Math.abs(targetGain - 1) <= 1e-6;

  return {
    sampleRate,
    N,
    H,
    halfBins,
    binHzStep,
    hopSec,
    tool,
    targetGain,
    win,
    fftInPlace,
    evalMaskAlpha,
    toolMinSec,
    toolMaxSec,
    hasActiveWindow,
    noOpGain,
  };
}

/**
 * Self-contained pure-JS COLA STFT Spectral Surgery kernel.
 * Exact null-sum identity: `residual[ch][i] = orig[ch][i] - edited[ch][i]`.
 * All 5 tools: `box`, `brush`, `lasso`, `comb` (1..12 harmonics), `heal`.
 */
export function runSpectralSurgerySync(req: SpectralEditRequest): SpectralEditResult {
  const t0 =
    typeof performance !== 'undefined' && typeof performance.now === 'function'
      ? performance.now()
      : Date.now();

  const channels = req.channels;
  const numChannels = channels.length;
  if (numChannels === 0) {
    return { edited: [], residual: [], durationMs: 0, backend: 'cpu' };
  }

  const {
    sampleRate,
    N,
    H,
    halfBins,
    binHzStep,
    tool,
    targetGain,
    win,
    fftInPlace,
    evalMaskAlpha,
    toolMinSec,
    toolMaxSec,
    hasActiveWindow,
    noOpGain,
  } = createSpectralSurgeryContext(req);

  const edited: Float32Array[] = [];
  const residual: Float32Array[] = [];
  const re = new Float64Array(N);
  const im = new Float64Array(N);
  const normGain = 0.5;

  for (let ch = 0; ch < numChannels; ch++) {
    const orig = channels[ch];
    const len = orig.length;
    if (len === 0 || !hasActiveWindow || noOpGain) {
      edited.push(orig.slice());
      residual.push(new Float32Array(len));
      continue;
    }

    const pad = N;
    const paddedLen = len + pad * 2;
    const numFrames = Math.floor((paddedLen - N) / H) + 1;

    // Frame index bounds intersecting [toolMinSec, toolMaxSec]
    const rawFMin = Math.floor(((toolMinSec * sampleRate + pad - N * 0.5) / H)) - 1;
    const rawFMax = Math.ceil(((toolMaxSec * sampleRate + pad - N * 0.5) / H)) + 1;
    const scanStart = Math.max(0, Math.min(numFrames - 1, rawFMin));
    const scanEnd = Math.max(0, Math.min(numFrames - 1, rawFMax));
    if (scanEnd < scanStart) {
      edited.push(orig.slice());
      residual.push(new Float32Array(len));
      continue;
    }

    const paddedIn = new Float32Array(paddedLen);
    paddedIn.set(orig, pad);
    const paddedOut = new Float32Array(paddedLen);

    if (tool === 'heal') {
      // Valid in-signal frame bounds (never sample zero-pad outside [pad, pad + len)!)
      const validFirstFrame = Math.min(numFrames - 1, Math.ceil(pad / H));
      const validLastFrame = Math.max(
        validFirstFrame,
        Math.min(numFrames - 1, Math.floor((pad + len - N) / H)),
      );

      const frameAlphas = new Map<number, Float32Array>();
      let firstAffected = numFrames;
      let lastAffected = -1;

      for (let fIdx = scanStart; fIdx <= scanEnd; fIdx++) {
        const frameStart = fIdx * H;
        const centerSec = (frameStart + N * 0.5 - pad) / sampleRate;
        let hasAny = false;
        let row: Float32Array | null = null;
        for (let b = 0; b < halfBins; b++) {
          const a = evalMaskAlpha(centerSec, b * binHzStep);
          if (a > 1e-4) {
            if (!row) row = new Float32Array(halfBins);
            row[b] = a;
            hasAny = true;
          }
        }
        if (hasAny && row) {
          frameAlphas.set(fIdx, row);
          if (fIdx < firstAffected) firstAffected = fIdx;
          if (fIdx > lastAffected) lastAffected = fIdx;
        }
      }

      if (lastAffected < firstAffected) {
        edited.push(orig.slice());
        residual.push(new Float32Array(len));
        continue;
      }

      const margin = 4;
      const spanStart = Math.max(validFirstFrame, firstAffected - margin);
      const spanEnd = Math.min(validLastFrame, lastAffected + margin);
      const effStart = Math.min(firstAffected, spanStart);
      const effEnd = Math.max(lastAffected, spanEnd);
      const spanCount = effEnd - effStart + 1;
      const specRe = new Array<Float32Array>(spanCount);
      const specIm = new Array<Float32Array>(spanCount);
      const specMag = new Array<Float32Array>(spanCount);

      for (let fIdx = effStart; fIdx <= effEnd; fIdx++) {
        const frameStart = fIdx * H;
        for (let n = 0; n < N; n++) {
          re[n] = paddedIn[frameStart + n] * win[n];
          im[n] = 0;
        }
        fftInPlace(re, im, false);
        const sIdx = fIdx - effStart;
        const rArr = new Float32Array(halfBins);
        const iArr = new Float32Array(halfBins);
        const mArr = new Float32Array(halfBins);
        for (let b = 0; b < halfBins; b++) {
          rArr[b] = re[b];
          iArr[b] = im[b];
          mArr[b] = Math.hypot(re[b], im[b]);
        }
        specRe[sIdx] = rArr;
        specIm[sIdx] = iArr;
        specMag[sIdx] = mArr;
      }

      // Compute target healed magnitudes & clean neighbor phase seeds (clamped strictly inside valid in-signal frames)
      const targetMagArr = new Array<Float32Array>(spanCount);
      const glRe = new Array<Float32Array>(spanCount);
      const glIm = new Array<Float32Array>(spanCount);

      for (let fIdx = effStart; fIdx <= effEnd; fIdx++) {
        const sIdx = fIdx - effStart;
        const alphaRow = frameAlphas.get(fIdx);
        const rArr = specRe[sIdx];
        const iArr = specIm[sIdx];
        const mArr = specMag[sIdx];
        const tMag = new Float32Array(mArr);
        const curRe = new Float32Array(rArr);
        const curIm = new Float32Array(iArr);

        if (alphaRow) {
          for (let b = 0; b < halfBins; b++) {
            const alpha = alphaRow[b];
            if (alpha <= 1e-4) continue;

            let leftIdx = -1;
            for (let k = fIdx - 1; k >= spanStart; k--) {
              const rowK = frameAlphas.get(k);
              if (!rowK || rowK[b] < 0.05) {
                leftIdx = k;
                break;
              }
            }
            let rightIdx = -1;
            for (let k = fIdx + 1; k <= spanEnd; k++) {
              const rowK = frameAlphas.get(k);
              if (!rowK || rowK[b] < 0.05) {
                rightIdx = k;
                break;
              }
            }

            const avgNeighborMag = (anchor: number, dir: -1 | 1): number => {
              let sum = 0;
              let cnt = 0;
              for (let step = 0; step < 3; step++) {
                const idx = anchor + dir * step;
                if (idx < spanStart || idx > spanEnd) break;
                const rowI = frameAlphas.get(idx);
                if (rowI && rowI[b] >= 0.05) break;
                sum += specMag[idx - effStart][b];
                cnt++;
              }
              return cnt > 0 ? sum / cnt : 0;
            };

            let targetMag = 0;
            if (leftIdx >= 0 && rightIdx >= 0) {
              const lMag = avgNeighborMag(leftIdx, -1);
              const rMag = avgNeighborMag(rightIdx, 1);
              const u = (fIdx - leftIdx) / Math.max(1, rightIdx - leftIdx);
              targetMag = lMag * (1 - u) + rMag * u;
            } else if (leftIdx >= 0) {
              targetMag = avgNeighborMag(leftIdx, -1);
            } else if (rightIdx >= 0) {
              targetMag = avgNeighborMag(rightIdx, 1);
            }

            const curMag = mArr[b];
            const blendedMag = curMag * (1 - alpha) + targetMag * alpha;
            tMag[b] = blendedMag;

            // Seed initial phase from clean neighbor when strongly healed (avoids retaining click/transient phase)
            const refIdx =
              leftIdx >= 0 && rightIdx >= 0
                ? fIdx - leftIdx <= rightIdx - fIdx
                  ? leftIdx
                  : rightIdx
                : leftIdx >= 0
                  ? leftIdx
                  : rightIdx;
            if (alpha >= 0.5 && refIdx >= 0) {
              const refS = refIdx - effStart;
              const refMag = specMag[refS][b];
              if (refMag > 1e-9) {
                const s = blendedMag / refMag;
                curRe[b] = specRe[refS][b] * s;
                curIm[b] = specIm[refS][b] * s;
                continue;
              }
            }
            if (curMag > 1e-9) {
              const s = blendedMag / curMag;
              curRe[b] = rArr[b] * s;
              curIm[b] = iArr[b] * s;
            } else {
              curRe[b] = blendedMag;
              curIm[b] = 0;
            }
          }
        }
        targetMagArr[sIdx] = tMag;
        glRe[sIdx] = curRe;
        glIm[sIdx] = curIm;
      }

      // 4-iteration local Griffin-Lim phase reconstruction strictly over [effStart..effEnd]
      const glMinFrame = Math.max(0, effStart - 3);
      const glMaxFrame = Math.min(numFrames - 1, effEnd + 3);
      const glSampleBase = glMinFrame * H;
      const glSampleLen = glMaxFrame * H + N - glSampleBase;
      const glTime = new Float32Array(glSampleLen);

      const GL_ITERS = 4;
      for (let iter = 0; iter < GL_ITERS; iter++) {
        glTime.fill(0);
        for (let fIdx = glMinFrame; fIdx <= glMaxFrame; fIdx++) {
          const localOff = fIdx * H - glSampleBase;
          if (fIdx < effStart || fIdx > effEnd) {
            const frameStart = fIdx * H;
            for (let n = 0; n < N; n++) {
              const w = win[n];
              glTime[localOff + n] += paddedIn[frameStart + n] * w * w * normGain;
            }
            continue;
          }
          const sIdx = fIdx - effStart;
          const rCur = glRe[sIdx];
          const iCur = glIm[sIdx];
          for (let b = 0; b < halfBins; b++) {
            re[b] = rCur[b];
            im[b] = iCur[b];
            if (b > 0 && b < N >> 1) {
              re[N - b] = rCur[b];
              im[N - b] = -iCur[b];
            }
          }
          fftInPlace(re, im, true);
          for (let n = 0; n < N; n++) {
            glTime[localOff + n] += re[n] * win[n] * normGain;
          }
        }

        // Project back to target magnitudes on masked bins with updated consistent phases
        if (iter < GL_ITERS - 1) {
          for (let fIdx = effStart; fIdx <= effEnd; fIdx++) {
            const alphaRow = frameAlphas.get(fIdx);
            if (!alphaRow) continue;
            const sIdx = fIdx - effStart;
            const localOff = fIdx * H - glSampleBase;
            for (let n = 0; n < N; n++) {
              re[n] = glTime[localOff + n] * win[n];
              im[n] = 0;
            }
            fftInPlace(re, im, false);
            const tMag = targetMagArr[sIdx];
            const rCur = glRe[sIdx];
            const iCur = glIm[sIdx];
            for (let b = 0; b < halfBins; b++) {
              if (alphaRow[b] <= 1e-4) continue;
              const estMag = Math.hypot(re[b], im[b]);
              if (estMag > 1e-9) {
                const s = tMag[b] / estMag;
                rCur[b] = re[b] * s;
                iCur[b] = im[b] * s;
              }
            }
          }
        }
      }

      // Copy exact healed window back into full-length output (untouched outside [effStart*H .. effEnd*H + N))
      const ed = orig.slice();
      const res = new Float32Array(len);
      const copyStartPadded = Math.max(pad, effStart * H);
      const copyEndPadded = Math.min(pad + len, effEnd * H + N);
      for (let p = copyStartPadded; p < copyEndPadded; p++) {
        const i = p - pad;
        const v = glTime[p - glSampleBase];
        const safeV = Number.isFinite(v) ? v : orig[i];
        ed[i] = safeV;
        res[i] = orig[i] - safeV;
      }
      edited.push(ed);
      residual.push(res);
      continue;
    }

    // Gain-mask tools (box, brush, lasso, comb): exact phase-preserving COLA STFT strictly over active window
    const loopStart = Math.max(0, scanStart - 3);
    const loopEnd = Math.min(numFrames - 1, scanEnd + 3);
    let firstModified = numFrames;
    let lastModified = -1;

    for (let fIdx = loopStart; fIdx <= loopEnd; fIdx++) {
      const frameStart = fIdx * H;
      const centerSec = (frameStart + N * 0.5 - pad) / sampleRate;

      let frameTouched = false;
      if (fIdx >= scanStart && fIdx <= scanEnd) {
        for (let b = 0; b < halfBins; b++) {
          if (evalMaskAlpha(centerSec, b * binHzStep) > 1e-4) {
            frameTouched = true;
            break;
          }
        }
      }

      if (!frameTouched) {
        for (let n = 0; n < N; n++) {
          const w = win[n];
          paddedOut[frameStart + n] += paddedIn[frameStart + n] * w * w * normGain;
        }
        continue;
      }

      if (fIdx < firstModified) firstModified = fIdx;
      if (fIdx > lastModified) lastModified = fIdx;

      for (let n = 0; n < N; n++) {
        re[n] = paddedIn[frameStart + n] * win[n];
        im[n] = 0;
      }
      fftInPlace(re, im, false);

      for (let b = 0; b < halfBins; b++) {
        const alpha = evalMaskAlpha(centerSec, b * binHzStep);
        if (alpha > 1e-4) {
          const gain = 1 + alpha * (targetGain - 1);
          re[b] *= gain;
          im[b] *= gain;
          if (b > 0 && b < N >> 1) {
            re[N - b] *= gain;
            im[N - b] *= gain;
          }
        }
      }

      fftInPlace(re, im, true);
      for (let n = 0; n < N; n++) {
        paddedOut[frameStart + n] += re[n] * win[n] * normGain;
      }
    }

    const ed = orig.slice();
    const res = new Float32Array(len);
    if (lastModified >= firstModified) {
      const copyStartPadded = Math.max(pad, firstModified * H);
      const copyEndPadded = Math.min(pad + len, lastModified * H + N);
      for (let p = copyStartPadded; p < copyEndPadded; p++) {
        const i = p - pad;
        const v = paddedOut[p];
        const safeV = Number.isFinite(v) ? v : orig[i];
        ed[i] = safeV;
        res[i] = orig[i] - safeV;
      }
    }
    edited.push(ed);
    residual.push(res);
  }

  const t1 =
    typeof performance !== 'undefined' && typeof performance.now === 'function'
      ? performance.now()
      : Date.now();

  return {
    edited,
    residual,
    durationMs: Math.max(0, Number((t1 - t0).toFixed(3))),
    backend: 'cpu',
  };
}

const MAX_GPU_SPEC_CHUNK_BYTES = 16 * 1024 * 1024; // 16 MiB safe storage buffer chunk (<< 128 MiB WebGPU min)
const MAX_GPU_WORKGROUPS_Y = 65535;
const HEAL_CHUNK_HALO_FRAMES = 4;

/**
 * Real WebGPU-accelerated async STFT Spectral Surgery entrypoint.
 * Computes the real forward STFT (`inSpec`) and per-(frame, bin) `maskAlpha` for every tool
 * (`box`, `brush`, `lasso`, `comb`, `heal`), dispatches chunked buffers to `runSpectralMaskComputePass`,
 * and runs COLA ISTFT synthesis on BOTH returned `outSpec` and `residualSpec`.
 * Returns `backend: 'webgpu'` strictly when WebGPU executed over the real frames; `'cpu'` otherwise.
 */
export async function runSpectralSurgery(
  req: SpectralEditRequest,
  gpuOverride?: WebGpuNavigatorApi | null,
): Promise<SpectralEditResult> {
  const t0 =
    typeof performance !== 'undefined' && typeof performance.now === 'function'
      ? performance.now()
      : Date.now();

  const channels = req.channels;
  const numChannels = channels.length;
  if (numChannels === 0) {
    return { edited: [], residual: [], durationMs: 0, backend: 'cpu' };
  }

  const {
    sampleRate,
    N,
    H,
    halfBins,
    binHzStep,
    tool,
    targetGain,
    win,
    fftInPlace,
    evalMaskAlpha,
    toolMinSec,
    toolMaxSec,
    hasActiveWindow,
    noOpGain,
  } = createSpectralSurgeryContext(req);

  if (!hasActiveWindow || noOpGain) {
    const edited = channels.map((orig) => orig.slice());
    const residual = channels.map((orig) => new Float32Array(orig.length));
    const t1 =
      typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now();
    return {
      edited,
      residual,
      durationMs: Math.max(0, Number((t1 - t0).toFixed(3))),
      backend: 'cpu',
    };
  }

  const { runSpectralMaskComputePass } = await import('../render/gpu');
  const effectiveGpuOverride = req.useWebGpu === false ? null : gpuOverride;
  const maxChunkFrames = Math.min(
    MAX_GPU_WORKGROUPS_Y,
    Math.max(1, Math.floor(MAX_GPU_SPEC_CHUNK_BYTES / (halfBins * 8))),
  );
  const isHeal = tool === 'heal';
  const normGain = 0.5;
  const re = new Float64Array(N);
  const im = new Float64Array(N);

  const edited: Float32Array[] = [];
  const residual: Float32Array[] = [];
  let dispatchedChunks = 0;
  let allChunksWebGpu = true;

  for (let ch = 0; ch < numChannels; ch++) {
    const orig = channels[ch];
    const len = orig.length;
    if (len === 0) {
      edited.push(new Float32Array(0));
      residual.push(new Float32Array(0));
      continue;
    }

    const pad = N;
    const paddedLen = len + pad * 2;
    const numFrames = Math.floor((paddedLen - N) / H) + 1;

    const rawFMin = Math.floor((toolMinSec * sampleRate + pad - N * 0.5) / H) - 1;
    const rawFMax = Math.ceil((toolMaxSec * sampleRate + pad - N * 0.5) / H) + 1;
    const scanStart = Math.max(0, Math.min(numFrames - 1, rawFMin));
    const scanEnd = Math.max(0, Math.min(numFrames - 1, rawFMax));
    if (scanEnd < scanStart) {
      edited.push(orig.slice());
      residual.push(new Float32Array(len));
      continue;
    }

    const frameRows = new Map<number, Float32Array>();
    let firstAffected = numFrames;
    let lastAffected = -1;

    for (let fIdx = scanStart; fIdx <= scanEnd; fIdx++) {
      const centerSec = (fIdx * H + N * 0.5 - pad) / sampleRate;
      let row: Float32Array | null = null;
      for (let b = 0; b < halfBins; b++) {
        const a = evalMaskAlpha(centerSec, b * binHzStep);
        if (a > 1e-4) {
          if (!row) row = new Float32Array(halfBins);
          row[b] = a;
        }
      }
      if (row) {
        frameRows.set(fIdx, row);
        if (fIdx < firstAffected) firstAffected = fIdx;
        if (fIdx > lastAffected) lastAffected = fIdx;
      }
    }

    if (lastAffected < firstAffected) {
      edited.push(orig.slice());
      residual.push(new Float32Array(len));
      continue;
    }

    let effStart = firstAffected;
    let effEnd = lastAffected;
    let healSpanStart = effStart;
    let healSpanEnd = effEnd;
    if (isHeal) {
      const validFirstFrame = Math.min(numFrames - 1, Math.ceil(pad / H));
      const validLastFrame = Math.max(
        validFirstFrame,
        Math.min(numFrames - 1, Math.floor((pad + len - N) / H)),
      );
      const spanStart = Math.max(validFirstFrame, firstAffected - HEAL_CHUNK_HALO_FRAMES);
      const spanEnd = Math.min(validLastFrame, lastAffected + HEAL_CHUNK_HALO_FRAMES);
      healSpanStart = spanStart;
      healSpanEnd = spanEnd;
      effStart = Math.min(firstAffected, spanStart);
      effEnd = Math.max(lastAffected, spanEnd);
    }

    const activeFrames = effEnd - effStart + 1;
    const paddedIn = new Float32Array(paddedLen);
    paddedIn.set(orig, pad);

    // 1. Real STFT forward pass & per-(frame, bin) maskAlpha packing
    const inSpec = new Float32Array(activeFrames * halfBins * 2);
    const maskAlpha = new Float32Array(activeFrames * halfBins);

    for (let localF = 0; localF < activeFrames; localF++) {
      const fIdx = effStart + localF;
      const frameStart = fIdx * H;
      for (let n = 0; n < N; n++) {
        re[n] = paddedIn[frameStart + n] * win[n];
        im[n] = 0;
      }
      fftInPlace(re, im, false);
      const specBase = localF * halfBins * 2;
      for (let b = 0; b < halfBins; b++) {
        inSpec[specBase + b * 2] = re[b];
        inSpec[specBase + b * 2 + 1] = im[b];
      }
      const row = frameRows.get(fIdx);
      if (row) {
        maskAlpha.set(row, localF * halfBins);
      }
    }

    // 2. Chunked real WebGPU/CPU spectral mask compute pass
    const outSpec = new Float32Array(activeFrames * halfBins * 2);
    const residualSpec = new Float32Array(activeFrames * halfBins * 2);

    for (let cStart = 0; cStart < activeFrames; cStart += maxChunkFrames) {
      const cEnd = Math.min(activeFrames, cStart + maxChunkFrames);
      const halo = isHeal && activeFrames > maxChunkFrames ? HEAL_CHUNK_HALO_FRAMES : 0;
      const hStart = Math.max(0, cStart - halo);
      const hEnd = Math.min(activeFrames, cEnd + halo);
      const hFrames = hEnd - hStart;
      const isWholeBuffer = hStart === 0 && hEnd === activeFrames;

      const chunkInSpec = isWholeBuffer
        ? inSpec
        : inSpec.slice(hStart * halfBins * 2, hEnd * halfBins * 2);
      const chunkMask = isWholeBuffer
        ? maskAlpha
        : maskAlpha.slice(hStart * halfBins, hEnd * halfBins);

      const passRes = await runSpectralMaskComputePass(
        {
          frames: hFrames,
          halfBins,
          fftSize: N,
          targetGain,
          isHeal,
          inSpec: chunkInSpec,
          maskAlpha: chunkMask,
        },
        effectiveGpuOverride,
      );

      dispatchedChunks += 1;
      if (passRes.backend !== 'webgpu') {
        allChunksWebGpu = false;
      }

      const keepOffset = (cStart - hStart) * halfBins * 2;
      const keepLen = (cEnd - cStart) * halfBins * 2;
      const dstOffset = cStart * halfBins * 2;
      outSpec.set(passRes.outSpec.subarray(keepOffset, keepOffset + keepLen), dstOffset);
      residualSpec.set(passRes.residualSpec.subarray(keepOffset, keepOffset + keepLen), dstOffset);
    }

    // 3. For heal mode, run 4-iteration local Griffin-Lim phase reconstruction over [effStart..effEnd],
    //    preserving target magnitudes on masked bins (maskAlpha > 1e-4) from outSpec and exact residual = orig - edited.
    if (isHeal) {
      const targetMagArr = new Array<Float32Array>(activeFrames);
      const glRe = new Array<Float32Array>(activeFrames);
      const glIm = new Array<Float32Array>(activeFrames);

      for (let localF = 0; localF < activeFrames; localF++) {
        const fIdx = effStart + localF;
        const specBase = localF * halfBins * 2;
        const alphaRow = frameRows.get(fIdx);
        const tMag = new Float32Array(halfBins);
        const curRe = new Float32Array(halfBins);
        const curIm = new Float32Array(halfBins);

        for (let b = 0; b < halfBins; b++) {
          const vr = outSpec[specBase + b * 2];
          const vi = outSpec[specBase + b * 2 + 1];
          const mag = Math.hypot(vr, vi);
          tMag[b] = mag;
          curRe[b] = vr;
          curIm[b] = vi;

          const alpha = alphaRow ? alphaRow[b] : 0;
          if (alpha >= 0.5) {
            let leftIdx = -1;
            for (let k = Math.min(fIdx - 1, healSpanEnd); k >= healSpanStart; k--) {
              if (maskAlpha[(k - effStart) * halfBins + b] < 0.05) {
                leftIdx = k;
                break;
              }
            }
            let rightIdx = -1;
            for (let k = Math.max(fIdx + 1, healSpanStart); k <= healSpanEnd; k++) {
              if (maskAlpha[(k - effStart) * halfBins + b] < 0.05) {
                rightIdx = k;
                break;
              }
            }
            const refIdx =
              leftIdx >= 0 && rightIdx >= 0
                ? fIdx - leftIdx <= rightIdx - fIdx
                  ? leftIdx
                  : rightIdx
                : leftIdx >= 0
                  ? leftIdx
                  : rightIdx;
            if (refIdx >= 0) {
              const refOff = ((refIdx - effStart) * halfBins + b) * 2;
              const refRe = inSpec[refOff];
              const refIm = inSpec[refOff + 1];
              const refMag = Math.hypot(refRe, refIm);
              if (refMag > 1e-9) {
                const s = mag / refMag;
                curRe[b] = refRe * s;
                curIm[b] = refIm * s;
              }
            }
          }
        }
        targetMagArr[localF] = tMag;
        glRe[localF] = curRe;
        glIm[localF] = curIm;
      }

      const glMinFrame = Math.max(0, effStart - 3);
      const glMaxFrame = Math.min(numFrames - 1, effEnd + 3);
      const glSampleBase = glMinFrame * H;
      const glSampleLen = glMaxFrame * H + N - glSampleBase;
      const glTime = new Float32Array(glSampleLen);
      const halfN = N >> 1;

      const GL_ITERS = 4;
      for (let iter = 0; iter < GL_ITERS; iter++) {
        glTime.fill(0);
        for (let fIdx = glMinFrame; fIdx <= glMaxFrame; fIdx++) {
          const localOff = fIdx * H - glSampleBase;
          if (fIdx < effStart || fIdx > effEnd) {
            const frameStart = fIdx * H;
            for (let n = 0; n < N; n++) {
              const w = win[n];
              glTime[localOff + n] += paddedIn[frameStart + n] * w * w * normGain;
            }
            continue;
          }
          const sIdx = fIdx - effStart;
          const rCur = glRe[sIdx];
          const iCur = glIm[sIdx];
          for (let b = 0; b < halfBins; b++) {
            re[b] = rCur[b];
            im[b] = iCur[b];
            if (b > 0 && b < halfN) {
              re[N - b] = rCur[b];
              im[N - b] = -iCur[b];
            }
          }
          fftInPlace(re, im, true);
          for (let n = 0; n < N; n++) {
            glTime[localOff + n] += re[n] * win[n] * normGain;
          }
        }

        // Project back to target magnitudes on masked bins with updated consistent phases
        if (iter < GL_ITERS - 1) {
          for (let fIdx = effStart; fIdx <= effEnd; fIdx++) {
            const alphaRow = frameRows.get(fIdx);
            if (!alphaRow) continue;
            const sIdx = fIdx - effStart;
            const localOff = fIdx * H - glSampleBase;
            for (let n = 0; n < N; n++) {
              re[n] = glTime[localOff + n] * win[n];
              im[n] = 0;
            }
            fftInPlace(re, im, false);
            const tMag = targetMagArr[sIdx];
            const rCur = glRe[sIdx];
            const iCur = glIm[sIdx];
            for (let b = 0; b < halfBins; b++) {
              if (alphaRow[b] <= 1e-4) continue;
              const estMag = Math.hypot(re[b], im[b]);
              if (estMag > 1e-9) {
                const s = tMag[b] / estMag;
                rCur[b] = re[b] * s;
                iCur[b] = im[b] * s;
              }
            }
          }
        }
      }

      const ed = orig.slice();
      const res = new Float32Array(len);
      const copyStartPadded = Math.max(pad, effStart * H);
      const copyEndPadded = Math.min(pad + len, effEnd * H + N);
      for (let p = copyStartPadded; p < copyEndPadded; p++) {
        const i = p - pad;
        const v = glTime[p - glSampleBase];
        const safeV = Number.isFinite(v) ? v : orig[i];
        ed[i] = safeV;
        res[i] = orig[i] - safeV;
      }
      edited.push(ed);
      residual.push(res);
      continue;
    }

    // 3. Real ISTFT COLA synthesis over BOTH outSpec and residualSpec
    const paddedOut = new Float64Array(paddedLen);
    const paddedRes = new Float64Array(paddedLen);
    const loopStart = Math.max(0, effStart - 3);
    const loopEnd = Math.min(numFrames - 1, effEnd + 3);
    const halfN = N >> 1;

    for (let fIdx = loopStart; fIdx <= loopEnd; fIdx++) {
      const frameStart = fIdx * H;
      if (fIdx < effStart || fIdx > effEnd) {
        for (let n = 0; n < N; n++) {
          const w = win[n];
          paddedOut[frameStart + n] += paddedIn[frameStart + n] * w * w * normGain;
        }
        continue;
      }

      const specBase = (fIdx - effStart) * halfBins * 2;

      // Synthesize edited frame from outSpec
      re[0] = outSpec[specBase];
      im[0] = 0;
      re[halfN] = outSpec[specBase + halfN * 2];
      im[halfN] = 0;
      for (let b = 1; b < halfN; b++) {
        const vr = outSpec[specBase + b * 2];
        const vi = outSpec[specBase + b * 2 + 1];
        re[b] = vr;
        im[b] = vi;
        re[N - b] = vr;
        im[N - b] = -vi;
      }
      fftInPlace(re, im, true);
      for (let n = 0; n < N; n++) {
        paddedOut[frameStart + n] += re[n] * win[n] * normGain;
      }

      // Synthesize residual frame from residualSpec
      re[0] = residualSpec[specBase];
      im[0] = 0;
      re[halfN] = residualSpec[specBase + halfN * 2];
      im[halfN] = 0;
      for (let b = 1; b < halfN; b++) {
        const vr = residualSpec[specBase + b * 2];
        const vi = residualSpec[specBase + b * 2 + 1];
        re[b] = vr;
        im[b] = vi;
        re[N - b] = vr;
        im[N - b] = -vi;
      }
      fftInPlace(re, im, true);
      for (let n = 0; n < N; n++) {
        paddedRes[frameStart + n] += re[n] * win[n] * normGain;
      }
    }

    const ed = orig.slice();
    const res = new Float32Array(len);
    const copyStartPadded = Math.max(pad, effStart * H);
    const copyEndPadded = Math.min(pad + len, effEnd * H + N);
    for (let p = copyStartPadded; p < copyEndPadded; p++) {
      const i = p - pad;
      const vOut = paddedOut[p];
      const vRes = paddedRes[p];
      ed[i] = Number.isFinite(vOut) ? vOut : orig[i];
      res[i] = Number.isFinite(vRes) ? vRes : 0;
    }
    edited.push(ed);
    residual.push(res);
  }

  const t1 =
    typeof performance !== 'undefined' && typeof performance.now === 'function'
      ? performance.now()
      : Date.now();

  return {
    edited,
    residual,
    durationMs: Math.max(0, Number((t1 - t0).toFixed(3))),
    backend: dispatchedChunks > 0 && allChunksWebGpu ? 'webgpu' : 'cpu',
  };
}

export const SPECTRAL_HZ_MIN = 20;
export const SPECTRAL_HZ_MAX = 20000;
export const SPECTRAL_MIN_DB = -90;
export const SPECTRAL_MAX_DB = 0;

export interface SpectrogramRequest {
  id: string;
  samples: Float32Array;
  sampleRate: number;
  frames?: number;
  bins?: number;
  fftSize?: number;
  duration?: number;
  minHz?: number;
  maxHz?: number;
}

export interface SpectrogramResult {
  id: string;
  frames: number;
  bins: number;
  sampleRate: number;
  fftSize: number;
  duration: number;
  minHz: number;
  maxHz: number;
  magnitudes: Uint8Array;
}

export type SpectralWorkerRequest =
  | { id: number; kind: 'surgery'; req: SpectralEditRequest }
  | { id: number; kind: 'spectrogram'; req: SpectrogramRequest };

export type SpectralWorkerResponse =
  | { id: number; ok: true; kind: 'surgery'; result: SpectralEditResult }
  | { id: number; ok: true; kind: 'spectrogram'; result: SpectrogramResult }
  | { id: number; ok: false; error: string };

const hannCache = new Map<number, Float32Array>();

function getHann(size: number): Float32Array {
  const hit = hannCache.get(size);
  if (hit) return hit;
  const win = new Float32Array(size);
  const denom = Math.max(1, size - 1);
  for (let i = 0; i < size; i++) {
    win[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / denom));
  }
  hannCache.set(size, win);
  return win;
}

function nextPow2(v: number): number {
  let p = 64;
  while (p < v && p < 4096) p <<= 1;
  return p;
}

function radix2FftInPlace(re: Float32Array, im: Float32Array): void {
  const n = re.length;
  if (n <= 1 || (n & (n - 1)) !== 0) return;

  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; (j & bit) !== 0; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }

  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const angle = (-2 * Math.PI) / len;
    const wStepRe = Math.cos(angle);
    const wStepIm = Math.sin(angle);
    for (let i = 0; i < n; i += len) {
      let wRe = 1;
      let wIm = 0;
      for (let j = 0; j < half; j++) {
        const uRe = re[i + j];
        const uIm = im[i + j];
        const vRe = re[i + j + half] * wRe - im[i + j + half] * wIm;
        const vIm = re[i + j + half] * wIm + im[i + j + half] * wRe;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + half] = uRe - vRe;
        im[i + j + half] = uIm - vIm;
        const nextWRe = wRe * wStepRe - wIm * wStepIm;
        wIm = wRe * wStepIm + wIm * wStepRe;
        wRe = nextWRe;
      }
    }
  }
}

/**
 * Pure log-frequency STFT spectrogram kernel (20 Hz..20 kHz, -90..0 dB).
 * Executes off-thread inside `worker/spectral.ts` in browsers.
 */
export function computeSpectrogramKernel(req: SpectrogramRequest): SpectrogramResult {
  const sr = Number.isFinite(req.sampleRate) && req.sampleRate > 1000 ? req.sampleRate : 48000;
  const fftSize = nextPow2(req.fftSize ?? 512);
  const frames = Math.max(16, Math.min(1024, Math.round(req.frames ?? 256)));
  const bins = Math.max(16, Math.min(512, Math.round(req.bins ?? 128)));
  const minHz = Math.max(10, req.minHz ?? SPECTRAL_HZ_MIN);
  const maxHz = Math.min(sr * 0.5, req.maxHz ?? SPECTRAL_HZ_MAX);
  const duration = req.duration ?? (req.samples.length > 0 ? req.samples.length / sr : 0);

  const magnitudes = new Uint8Array(frames * bins);
  if (req.samples.length === 0) {
    return { id: req.id, frames, bins, sampleRate: sr, fftSize, duration, minHz, maxHz, magnitudes };
  }

  const win = getHann(fftSize);
  const re = new Float32Array(fftSize);
  const im = new Float32Array(fftSize);
  const halfFft = fftSize >> 1;
  const binToFftStart = new Int32Array(bins);
  const binToFftEnd = new Int32Array(bins);
  const logRatio = Math.log(Math.max(minHz + 1, maxHz) / minHz);

  for (let b = 0; b < bins; b++) {
    const f0 = minHz * Math.exp((b / bins) * logRatio);
    const f1 = minHz * Math.exp(((b + 1) / bins) * logRatio);
    const k0 = Math.max(1, Math.min(halfFft - 1, Math.floor((f0 * fftSize) / sr)));
    const k1 = Math.max(k0 + 1, Math.min(halfFft, Math.ceil((f1 * fftSize) / sr)));
    binToFftStart[b] = k0;
    binToFftEnd[b] = k1;
  }

  const maxStart = Math.max(0, req.samples.length - fftSize);
  const normScale = 2 / fftSize;

  for (let f = 0; f < frames; f++) {
    const center = frames > 1 ? Math.floor((f / (frames - 1)) * maxStart) : 0;
    for (let i = 0; i < fftSize; i++) {
      const s = center + i < req.samples.length ? req.samples[center + i] : 0;
      re[i] = s * win[i];
      im[i] = 0;
    }
    radix2FftInPlace(re, im);

    const rowOffset = f * bins;
    for (let b = 0; b < bins; b++) {
      const k0 = binToFftStart[b];
      const k1 = binToFftEnd[b];
      let peakMag = 0;
      for (let k = k0; k < k1; k++) {
        const mag = Math.hypot(re[k], im[k]) * normScale;
        if (mag > peakMag) peakMag = mag;
      }
      const db = 20 * Math.log10(Math.max(1e-5, peakMag));
      const norm = Math.max(0, Math.min(1, (db - SPECTRAL_MIN_DB) / (SPECTRAL_MAX_DB - SPECTRAL_MIN_DB)));
      magnitudes[rowOffset + b] = Math.round(norm * 255);
    }
  }

  return { id: req.id, frames, bins, sampleRate: sr, fftSize, duration, minHz, maxHz, magnitudes };
}

export async function handleSpectralRequest(
  msg: SpectralWorkerRequest,
): Promise<{ response: SpectralWorkerResponse; transfer: Transferable[] }> {
  try {
    if (msg.kind === 'surgery') {
      const result = await runSpectralSurgery(msg.req);
      const transfer: Transferable[] = [];
      for (const ch of result.edited) transfer.push(ch.buffer);
      for (const ch of result.residual) transfer.push(ch.buffer);
      return { response: { id: msg.id, ok: true, kind: 'surgery', result }, transfer };
    }
    if (msg.kind === 'spectrogram') {
      const result = computeSpectrogramKernel(msg.req);
      return {
        response: { id: msg.id, ok: true, kind: 'spectrogram', result },
        transfer: [result.magnitudes.buffer],
      };
    }
    return {
      response: { id: (msg as { id?: number }).id ?? 0, ok: false, error: 'Unsupported spectral edit request' },
      transfer: [],
    };
  } catch (err: unknown) {
    return {
      response: {
        id: msg.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      },
      transfer: [],
    };
  }
}

// Wire Dedicated Worker global handler strictly when executing inside a Worker scope
const workerSelf =
  typeof self !== 'undefined' && typeof window === 'undefined'
    ? (self as unknown as {
        onmessage: ((ev: MessageEvent<SpectralWorkerRequest>) => void) | null;
        postMessage: (msg: unknown, transfer?: Transferable[]) => void;
      })
    : null;

if (workerSelf && typeof workerSelf.postMessage === 'function') {
  workerSelf.onmessage = (ev: MessageEvent<SpectralWorkerRequest>) => {
    const msg = ev.data;
    if (!msg || typeof msg.id !== 'number') return;
    void handleSpectralRequest(msg).then(({ response, transfer }) => {
      workerSelf.postMessage(response, transfer);
    });
  };
}
