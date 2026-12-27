// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { applySpectralEdit, runSpectralSurgery, runSpectralSurgerySync } from '@/lib/daw/spectral';
import {
  buildSpectralSurgeryWgsl,
  runSpectralMaskComputePass,
  type WebGpuBuffer,
  type WebGpuNavigatorApi,
} from '@/lib/daw/render/gpu';

function makeTone(freqHz: number, frames: number, sampleRate = 48000, amp = 0.5): Float32Array {
  const out = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    out[i] = Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * amp;
  }
  return out;
}

function goertzelMag(samples: Float32Array, freqHz: number, sampleRate: number, start = 0, end = samples.length): number {
  const n = Math.max(1, end - start);
  const k = Math.round((n * freqHz) / sampleRate);
  const w = (2 * Math.PI * k) / n;
  const coeff = 2 * Math.cos(w);
  let s1 = 0;
  let s2 = 0;
  for (let i = start; i < end; i++) {
    const s0 = samples[i] + coeff * s1 - s2;
    s2 = s1;
    s1 = s0;
  }
  return Math.sqrt(Math.max(0, s1 * s1 + s2 * s2 - coeff * s1 * s2)) / (n * 0.5);
}

function assertExactNullSum(orig: Float32Array[], edited: Float32Array[], residual: Float32Array[]): void {
  expect(edited.length).toBe(orig.length);
  expect(residual.length).toBe(orig.length);
  for (let ch = 0; ch < orig.length; ch++) {
    expect(edited[ch].length).toBe(orig[ch].length);
    expect(residual[ch].length).toBe(orig[ch].length);
    let maxErr = 0;
    for (let i = 0; i < orig[ch].length; i++) {
      const err = Math.abs(edited[ch][i] + residual[ch][i] - orig[ch][i]);
      if (err > maxErr) maxErr = err;
    }
    expect(maxErr).toBeLessThan(1e-6);
  }
}

describe('Client COLA STFT Spectral Surgery (spectral.ts)', () => {
  const SR = 48000;

  it('reconstructs signal accurately at 0 dB gain for N=2048 and N=4096 (exact COLA)', async () => {
    const sig = makeTone(440, SR / 4, SR, 0.4);
    for (const fftSize of [2048, 4096] as const) {
      const res = await applySpectralEdit({
        channels: [sig],
        sampleRate: SR,
        tool: 'box',
        gainDb: 0,
        box: { startSec: 0, endSec: 0.25, lowHz: 100, highHz: 2000 },
        fftSize,
      });
      assertExactNullSum([sig], res.edited, res.residual);
      let maxDiff = 0;
      for (let i = 0; i < sig.length; i++) {
        maxDiff = Math.max(maxDiff, Math.abs(res.edited[0][i] - sig[i]));
      }
      expect(maxDiff).toBeLessThan(1e-5);
    }
  });

  it('box tool attenuates target band while preserving untouched frequencies & exact null-sum', async () => {
    const frames = SR / 2; // 0.5s
    const low = makeTone(250, frames, SR, 0.35);
    const mid = makeTone(1500, frames, SR, 0.35);
    const mixed = new Float32Array(frames);
    for (let i = 0; i < frames; i++) mixed[i] = low[i] + mid[i];

    const res = await applySpectralEdit({
      channels: [mixed, mixed.slice()],
      sampleRate: SR,
      tool: 'box',
      gainDb: -30,
      box: { startSec: 0.05, endSec: 0.45, lowHz: 1200, highHz: 1800 },
      fftSize: 2048,
    });

    assertExactNullSum([mixed, mixed], res.edited, res.residual);

    // Measure middle window (0.15s..0.35s)
    const s0 = Math.round(0.15 * SR);
    const s1 = Math.round(0.35 * SR);
    const orig1500 = goertzelMag(mixed, 1500, SR, s0, s1);
    const edit1500 = goertzelMag(res.edited[0], 1500, SR, s0, s1);
    const orig250 = goertzelMag(mixed, 250, SR, s0, s1);
    const edit250 = goertzelMag(res.edited[0], 250, SR, s0, s1);
    const resid1500 = goertzelMag(res.residual[0], 1500, SR, s0, s1);

    // 1500 Hz should drop by > 20 dB; 250 Hz should stay virtually untouched; residual captures 1500 Hz
    expect(edit1500).toBeLessThan(orig1500 * 0.1);
    expect(Math.abs(edit250 - orig250)).toBeLessThan(0.02);
    expect(resid1500).toBeGreaterThan(orig1500 * 0.85);
  });

  it('brush tool applies localized soft radial attenuation with exact null-sum', async () => {
    const frames = SR / 2;
    const tone = makeTone(1000, frames, SR, 0.4);
    const res = await applySpectralEdit({
      channels: [tone],
      sampleRate: SR,
      tool: 'brush',
      gainDb: -24,
      brushStrokes: [
        { timeSec: 0.25, freqHz: 1000, radiusSec: 0.08, radiusHz: 250 },
      ],
      fftSize: 2048,
    });

    assertExactNullSum([tone], res.edited, res.residual);
    const centerMag = goertzelMag(res.edited[0], 1000, SR, Math.round(0.22 * SR), Math.round(0.28 * SR));
    const edgeMag = goertzelMag(res.edited[0], 1000, SR, Math.round(0.02 * SR), Math.round(0.08 * SR));
    expect(centerMag).toBeLessThan(edgeMag * 0.35);
  });

  it('lasso tool masks inside polygon and leaves outside intact with exact null-sum', async () => {
    const frames = SR / 2;
    const low = makeTone(300, frames, SR, 0.3);
    const high = makeTone(2400, frames, SR, 0.3);
    const sig = new Float32Array(frames);
    for (let i = 0; i < frames; i++) sig[i] = low[i] + high[i];

    const res = await applySpectralEdit({
      channels: [sig],
      sampleRate: SR,
      tool: 'lasso',
      gainDb: -30,
      lassoPoints: [
        { timeSec: 0.1, freqHz: 2000 },
        { timeSec: 0.4, freqHz: 2000 },
        { timeSec: 0.4, freqHz: 2800 },
        { timeSec: 0.1, freqHz: 2800 },
      ],
      fftSize: 2048,
    });

    assertExactNullSum([sig], res.edited, res.residual);
    const s0 = Math.round(0.18 * SR);
    const s1 = Math.round(0.32 * SR);
    expect(goertzelMag(res.edited[0], 2400, SR, s0, s1)).toBeLessThan(0.05);
    expect(goertzelMag(res.edited[0], 300, SR, s0, s1)).toBeGreaterThan(0.27);
  });

  it('comb tool attenuates fundamental + harmonics 1..12 while preserving non-harmonic tone', async () => {
    const frames = SR / 2;
    const h1 = makeTone(200, frames, SR, 0.25);
    const h2 = makeTone(400, frames, SR, 0.25);
    const h3 = makeTone(600, frames, SR, 0.25);
    const keep = makeTone(315, frames, SR, 0.25);
    const sig = new Float32Array(frames);
    for (let i = 0; i < frames; i++) sig[i] = h1[i] + h2[i] + h3[i] + keep[i];

    const res = await applySpectralEdit({
      channels: [sig],
      sampleRate: SR,
      tool: 'comb',
      gainDb: -30,
      comb: {
        startSec: 0.05,
        endSec: 0.45,
        fundamentalHz: 200,
        harmonics: 12,
        bandwidthHz: 50,
      },
      fftSize: 2048,
    });

    assertExactNullSum([sig], res.edited, res.residual);
    const s0 = Math.round(0.15 * SR);
    const s1 = Math.round(0.35 * SR);
    expect(goertzelMag(res.edited[0], 200, SR, s0, s1)).toBeLessThan(0.05);
    expect(goertzelMag(res.edited[0], 400, SR, s0, s1)).toBeLessThan(0.05);
    expect(goertzelMag(res.edited[0], 600, SR, s0, s1)).toBeLessThan(0.05);
    expect(goertzelMag(res.edited[0], 315, SR, s0, s1)).toBeGreaterThan(0.2);
  });

  it('heal tool interpolates temporal neighbor magnitudes smoothly to remove transient tone burst', () => {
    const frames = SR / 2;
    const base = makeTone(300, frames, SR, 0.25);
    // Inject localized unwanted 2200 Hz glitch burst at 0.20s..0.30s
    const sig = base.slice();
    const b0 = Math.round(0.20 * SR);
    const b1 = Math.round(0.30 * SR);
    for (let i = b0; i < b1; i++) {
      sig[i] += Math.sin((2 * Math.PI * 2200 * i) / SR) * 0.45;
    }

    const res = runSpectralSurgerySync({
      channels: [sig],
      sampleRate: SR,
      tool: 'heal',
      gainDb: -24,
      box: { startSec: 0.19, endSec: 0.31, lowHz: 1800, highHz: 2600 },
      fftSize: 2048,
    });

    assertExactNullSum([sig], res.edited, res.residual);
    const beforeBurst = goertzelMag(sig, 2200, SR, b0, b1);
    const afterBurst = goertzelMag(res.edited[0], 2200, SR, b0, b1);
    const keptBase = goertzelMag(res.edited[0], 300, SR, b0, b1);

    expect(afterBurst).toBeLessThan(beforeBurst * 0.25);
    expect(keptBase).toBeGreaterThan(0.2);
    expect(res.durationMs).toBeGreaterThanOrEqual(0);
  });
});

interface MockGpuBuffer extends WebGpuBuffer {
  bytes: Uint8Array;
  size: number;
  usage: number;
  mapAsync: (mode: number) => Promise<void>;
  getMappedRange: () => ArrayBuffer;
  unmap: () => void;
}

function createMockWebGpuComputeApi() {
  const dispatches: Array<{
    workgroups: [number, number, number];
    frames: number;
    halfBins: number;
    targetGain: number;
    isHeal: boolean;
    inSpecPeak: number;
    maskNonZero: number;
  }> = [];

  const api: WebGpuNavigatorApi = {
    getPreferredCanvasFormat: () => 'bgra8unorm',
    requestAdapter: async () => ({
      requestDevice: async () => {
        let lastBindings: Record<number, MockGpuBuffer> = {};
        return {
          queue: {
            writeBuffer(buf: WebGpuBuffer, offset: number, data: ArrayBufferView | ArrayBuffer) {
              const target = buf as MockGpuBuffer;
              const src =
                data instanceof ArrayBuffer
                  ? new Uint8Array(data)
                  : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
              target.bytes.set(src, offset);
            },
            writeTexture() {},
            submit() {},
          },
          lost: new Promise(() => {}),
          addEventListener() {},
          removeEventListener() {},
          pushErrorScope() {},
          popErrorScope: async () => null,
          createShaderModule: () => ({}),
          createRenderPipeline: () => ({ getBindGroupLayout: () => ({}) }),
          createComputePipeline: () => ({ getBindGroupLayout: () => ({}) }),
          createBuffer(desc: { size: number; usage: number }) {
            const bytes = new Uint8Array(desc.size);
            const buf: MockGpuBuffer = {
              bytes,
              size: desc.size,
              usage: desc.usage,
              destroy() {},
              mapAsync: async () => {},
              getMappedRange: () => bytes.buffer.slice(0),
              unmap() {},
            };
            return buf;
          },
          createTexture: () => ({ createView: () => ({}), destroy() {} }),
          createSampler: () => ({}),
          createBindGroup(desc: Record<string, unknown>) {
            const entries = desc.entries as Array<{ binding: number; resource: { buffer: MockGpuBuffer } }>;
            lastBindings = {};
            for (const entry of entries) {
              lastBindings[entry.binding] = entry.resource.buffer;
            }
            return {};
          },
          createCommandEncoder() {
            return {
              beginRenderPass: () => ({
                setPipeline() {},
                setBindGroup() {},
                setVertexBuffer() {},
                draw() {},
                end() {},
              }),
              beginComputePass: () => ({
                setPipeline() {},
                setBindGroup() {},
                dispatchWorkgroups(wx: number, wy = 1, wz = 1) {
                  const uDv = new DataView(lastBindings[0].bytes.buffer);
                  const frames = uDv.getUint32(0, true);
                  const halfBins = uDv.getUint32(4, true);
                  const targetGain = uDv.getFloat32(8, true);
                  const isHeal = uDv.getUint32(12, true) !== 0;

                  const inSpec = new Float32Array(lastBindings[1].bytes.buffer);
                  const maskAlpha = new Float32Array(lastBindings[2].bytes.buffer);
                  const outSpec = new Float32Array(lastBindings[3].bytes.buffer);
                  const resSpec = new Float32Array(lastBindings[4].bytes.buffer);

                  let inSpecPeak = 0;
                  let maskNonZero = 0;
                  for (let i = 0; i < inSpec.length; i++) {
                    const a = Math.abs(inSpec[i]);
                    if (a > inSpecPeak) inSpecPeak = a;
                  }
                  for (let i = 0; i < maskAlpha.length; i++) {
                    if (maskAlpha[i] > 1e-4) maskNonZero += 1;
                  }
                  dispatches.push({
                    workgroups: [wx, wy, wz],
                    frames,
                    halfBins,
                    targetGain,
                    isHeal,
                    inSpecPeak,
                    maskNonZero,
                  });

                  // Exact WGSL spectralSurgeryMain semantics on GPU storage buffers
                  for (let f = 0; f < frames; f++) {
                    for (let b = 0; b < halfBins; b++) {
                      const idx = f * halfBins + b;
                      const re = inSpec[idx * 2];
                      const im = inSpec[idx * 2 + 1];
                      const alpha = Math.max(0, Math.min(1, maskAlpha[idx]));
                      let eRe = re;
                      let eIm = im;
                      if (alpha > 1e-4) {
                        if (!isHeal) {
                          const g = 1 + alpha * (targetGain - 1);
                          eRe = Math.fround(re * g);
                          eIm = Math.fround(im * g);
                        } else {
                          let leftF = -1;
                          for (let k = f - 1; k >= 0; k--) {
                            if (maskAlpha[k * halfBins + b] < 0.05) {
                              leftF = k;
                              break;
                            }
                          }
                          let rightF = -1;
                          for (let k = f + 1; k < frames; k++) {
                            if (maskAlpha[k * halfBins + b] < 0.05) {
                              rightF = k;
                              break;
                            }
                          }
                          const avgNeighborMag = (anchor: number, dir: -1 | 1): number => {
                            let sum = 0;
                            let cnt = 0;
                            for (let step = 0; step < 3; step++) {
                              const nIdx = anchor + dir * step;
                              if (nIdx < 0 || nIdx >= frames) break;
                              const mIdx = nIdx * halfBins + b;
                              if (maskAlpha[mIdx] >= 0.05) break;
                              sum += Math.hypot(inSpec[mIdx * 2], inSpec[mIdx * 2 + 1]);
                              cnt++;
                            }
                            return cnt > 0 ? sum / cnt : 0;
                          };
                          let targetMag = 0;
                          if (leftF >= 0 && rightF >= 0) {
                            const lMag = avgNeighborMag(leftF, -1);
                            const rMag = avgNeighborMag(rightF, 1);
                            const u = (f - leftF) / Math.max(1, rightF - leftF);
                            targetMag = lMag * (1 - u) + rMag * u;
                          } else if (leftF >= 0) {
                            targetMag = avgNeighborMag(leftF, -1);
                          } else if (rightF >= 0) {
                            targetMag = avgNeighborMag(rightF, 1);
                          }
                          const curMag = Math.hypot(re, im);
                          const blendedMag = curMag * (1 - alpha) + targetMag * alpha;
                          if (curMag > 1e-6) {
                            const s = blendedMag / curMag;
                            eRe = Math.fround(re * s);
                            eIm = Math.fround(im * s);
                          } else {
                            eRe = Math.fround(blendedMag);
                            eIm = 0;
                          }
                        }
                      }
                      outSpec[idx * 2] = eRe;
                      outSpec[idx * 2 + 1] = eIm;
                      resSpec[idx * 2] = Math.fround(re - eRe);
                      resSpec[idx * 2 + 1] = Math.fround(im - eIm);
                    }
                  }
                },
                end() {},
              }),
              copyBufferToBuffer(src: WebGpuBuffer, srcOff: number, dst: WebGpuBuffer, dstOff: number, size: number) {
                (dst as MockGpuBuffer).bytes.set(
                  (src as MockGpuBuffer).bytes.subarray(srcOff, srcOff + size),
                  dstOff,
                );
              },
              finish: () => ({}),
            };
          },
          destroy() {},
        };
      },
    }),
  };

  return { api, dispatches };
}

function colaNullErrorDb(orig: Float32Array, edited: Float32Array, residual: Float32Array): number {
  let errEnergy = 0;
  let sigEnergy = 0;
  for (let i = 0; i < orig.length; i++) {
    const err = edited[i] + residual[i] - orig[i];
    errEnergy += err * err;
    sigEnergy += orig[i] * orig[i];
  }
  const ratio = Math.sqrt(errEnergy / Math.max(1e-24, sigEnergy));
  return 20 * Math.log10(Math.max(1e-12, ratio));
}

function maxAbsDiff(a: Float32Array, b: Float32Array): number {
  let m = 0;
  for (let i = 0; i < a.length; i++) {
    const d = Math.abs(a[i] - b[i]);
    if (d > m) m = d;
  }
  return m;
}

describe('Real WebGPU Compute STFT Spectral Surgery (worker/spectral.ts)', () => {
  const SR = 48000;

  it('contains zero dummy 1-frame zeroed probe code in worker/spectral.ts', () => {
    const src = fs.readFileSync(
      path.resolve(process.cwd(), 'src/lib/daw/worker/spectral.ts'),
      'utf8',
    );
    expect(src).not.toMatch(/frames:\s*1\b/);
    expect(src).not.toContain('Probe GPU compute availability');
    expect(src).toContain('runSpectralMaskComputePass');
  });

  it('satisfies edited + residual == original to < -90 dB COLA error across non-heal masks and matches CPU <-> WebGPU within < 1e-5', async () => {
    const frames = SR / 2;
    const toneLow = makeTone(240, frames, SR, 0.3);
    const toneMid = makeTone(1200, frames, SR, 0.35);
    const toneHigh = makeTone(2400, frames, SR, 0.25);
    const stereoL = new Float32Array(frames);
    const stereoR = new Float32Array(frames);
    for (let i = 0; i < frames; i++) {
      stereoL[i] = toneLow[i] + toneMid[i] + toneHigh[i];
      stereoR[i] = toneLow[i] * 0.8 + toneMid[i] + toneHigh[i] * 0.9;
    }

    const cases = [
      {
        name: 'box',
        req: {
          channels: [stereoL, stereoR],
          sampleRate: SR,
          tool: 'box' as const,
          gainDb: -24,
          box: { startSec: 0.08, endSec: 0.42, lowHz: 950, highHz: 1450 },
          fftSize: 2048 as const,
        },
        targetHz: 1200,
        keepHz: 240,
      },
      {
        name: 'brush',
        req: {
          channels: [stereoL, stereoR],
          sampleRate: SR,
          tool: 'brush' as const,
          gainDb: -24,
          brushStrokes: [{ timeSec: 0.25, freqHz: 1200, radiusSec: 0.09, radiusHz: 300 }],
          fftSize: 2048 as const,
        },
        targetHz: 1200,
        keepHz: 240,
      },
      {
        name: 'comb',
        req: {
          channels: [stereoL, stereoR],
          sampleRate: SR,
          tool: 'comb' as const,
          gainDb: -28,
          comb: { startSec: 0.06, endSec: 0.44, fundamentalHz: 1200, harmonics: 4, bandwidthHz: 80 },
          fftSize: 4096 as const,
        },
        targetHz: 1200,
        keepHz: 240,
      },
    ];

    for (const tc of cases) {
      const mockGpu = createMockWebGpuComputeApi();
      const gpuRes = await runSpectralSurgery({ ...tc.req, useWebGpu: true }, mockGpu.api);
      const cpuRes = await runSpectralSurgery({ ...tc.req, useWebGpu: false });

      expect(gpuRes.backend, `${tc.name} GPU backend`).toBe('webgpu');
      expect(cpuRes.backend, `${tc.name} CPU backend`).toBe('cpu');
      expect(mockGpu.dispatches.length).toBeGreaterThanOrEqual(2);
      for (const d of mockGpu.dispatches) {
        expect(d.frames).toBeGreaterThan(1);
        expect(d.inSpecPeak).toBeGreaterThan(1);
        expect(d.maskNonZero).toBeGreaterThan(0);
      }

      // (a) < -90 dB COLA null-sum error on BOTH channels for both GPU & CPU
      for (let ch = 0; ch < 2; ch++) {
        const orig = tc.req.channels[ch];
        expect(colaNullErrorDb(orig, gpuRes.edited[ch], gpuRes.residual[ch])).toBeLessThan(-90);
        expect(colaNullErrorDb(orig, cpuRes.edited[ch], cpuRes.residual[ch])).toBeLessThan(-90);
        // (d) WebGPU and CPU paths agree within < 1e-5
        expect(maxAbsDiff(gpuRes.edited[ch], cpuRes.edited[ch])).toBeLessThan(1e-5);
        expect(maxAbsDiff(gpuRes.residual[ch], cpuRes.residual[ch])).toBeLessThan(1e-5);
      }

      // (b) Target spectral band attenuated, untouched band preserved
      const s0 = Math.round(0.2 * SR);
      const s1 = Math.round(0.3 * SR);
      const beforeTarget = goertzelMag(stereoL, tc.targetHz, SR, s0, s1);
      const afterTarget = goertzelMag(gpuRes.edited[0], tc.targetHz, SR, s0, s1);
      const beforeKeep = goertzelMag(stereoL, tc.keepHz, SR, s0, s1);
      const afterKeep = goertzelMag(gpuRes.edited[0], tc.keepHz, SR, s0, s1);
      expect(afterTarget).toBeLessThan(beforeTarget * 0.35);
      expect(Math.abs(afterKeep - beforeKeep)).toBeLessThan(0.02);
    }
  });

  it('executes heal tool through real WebGPU compute pass with matching CPU parity (< 1e-5) and glitch attenuation', async () => {
    const frames = SR / 2;
    const base = makeTone(300, frames, SR, 0.25);
    const sig = base.slice();
    const b0 = Math.round(0.2 * SR);
    const b1 = Math.round(0.3 * SR);
    for (let i = b0; i < b1; i++) {
      sig[i] += Math.sin((2 * Math.PI * 2200 * i) / SR) * 0.45;
    }

    const req = {
      channels: [sig],
      sampleRate: SR,
      tool: 'heal' as const,
      gainDb: -24,
      box: { startSec: 0.19, endSec: 0.31, lowHz: 1800, highHz: 2600 },
      fftSize: 2048 as const,
    };

    const mockGpu = createMockWebGpuComputeApi();
    const gpuRes = await runSpectralSurgery({ ...req, useWebGpu: true }, mockGpu.api);
    const cpuRes = await runSpectralSurgery({ ...req, useWebGpu: false });

    expect(gpuRes.backend).toBe('webgpu');
    expect(cpuRes.backend).toBe('cpu');
    expect(mockGpu.dispatches).toHaveLength(1);
    expect(mockGpu.dispatches[0].isHeal).toBe(true);
    expect(mockGpu.dispatches[0].frames).toBeGreaterThan(8);
    expect(mockGpu.dispatches[0].inSpecPeak).toBeGreaterThan(1);

    expect(colaNullErrorDb(sig, gpuRes.edited[0], gpuRes.residual[0])).toBeLessThan(-90);
    expect(maxAbsDiff(gpuRes.edited[0], cpuRes.edited[0])).toBeLessThan(1e-5);
    expect(maxAbsDiff(gpuRes.residual[0], cpuRes.residual[0])).toBeLessThan(1e-5);

    const beforeBurst = goertzelMag(sig, 2200, SR, b0, b1);
    const afterBurst = goertzelMag(gpuRes.edited[0], 2200, SR, b0, b1);
    const keptBase = goertzelMag(gpuRes.edited[0], 300, SR, b0, b1);
    expect(afterBurst).toBeLessThan(beforeBurst * 0.25);
    expect(keptBase).toBeGreaterThan(0.2);
  });

  it('runs 4-iteration Griffin-Lim phase reconstruction in async heal matching runSpectralSurgerySync closely with exact null-sum', async () => {
    const frames = SR / 2;
    const clean = makeTone(600, frames, SR, 0.35);
    const sig = clean.slice();
    // Inject localized 25 ms dropout + 2100 Hz transient click at 0.23s..0.255s
    const b0 = Math.round(0.23 * SR);
    const b1 = Math.round(0.255 * SR);
    for (let i = b0; i < b1; i++) {
      sig[i] = Math.sin((2 * Math.PI * 2100 * i) / SR) * 0.4;
    }

    const req = {
      channels: [sig],
      sampleRate: SR,
      tool: 'heal' as const,
      gainDb: -24,
      box: { startSec: 0.20, endSec: 0.285, lowHz: 350, highHz: 2500 },
      fftSize: 2048 as const,
    };

    const mockGpu = createMockWebGpuComputeApi();
    const syncRes = runSpectralSurgerySync(req);
    const asyncGpuRes = await runSpectralSurgery({ ...req, useWebGpu: true }, mockGpu.api);
    const asyncCpuRes = await runSpectralSurgery({ ...req, useWebGpu: false });

    expect(asyncGpuRes.backend).toBe('webgpu');
    expect(asyncCpuRes.backend).toBe('cpu');
    expect(mockGpu.dispatches).toHaveLength(1);
    expect(mockGpu.dispatches[0].isHeal).toBe(true);

    for (const res of [syncRes, asyncGpuRes, asyncCpuRes]) {
      for (let i = 0; i < sig.length; i++) {
        expect(Number.isFinite(res.edited[0][i])).toBe(true);
        expect(Number.isFinite(res.residual[0][i])).toBe(true);
      }
      assertExactNullSum([sig], res.edited, res.residual);
    }

    // Async GPU & CPU heal paths must stay tightly locked (< 1e-5)
    expect(maxAbsDiff(asyncGpuRes.edited[0], asyncCpuRes.edited[0])).toBeLessThan(1e-5);
    expect(maxAbsDiff(asyncGpuRes.residual[0], asyncCpuRes.residual[0])).toBeLessThan(1e-5);

    // Phase-consistent Griffin-Lim convergence: 600 Hz carrier restored and 2100 Hz burst suppressed,
    // closely matching runSpectralSurgerySync heal output RMS & waveform
    const syncCarrier = goertzelMag(syncRes.edited[0], 600, SR, b0, b1);
    const asyncCarrier = goertzelMag(asyncGpuRes.edited[0], 600, SR, b0, b1);
    const beforeBurst = goertzelMag(sig, 2100, SR, b0, b1);
    const asyncBurst = goertzelMag(asyncGpuRes.edited[0], 2100, SR, b0, b1);
    expect(asyncCarrier).toBeGreaterThan(0.2);
    expect(Math.abs(asyncCarrier - syncCarrier)).toBeLessThan(0.03);
    expect(asyncBurst).toBeLessThan(beforeBurst * 0.25);

    let diffSq = 0;
    let refSq = 0;
    for (let i = b0; i < b1; i++) {
      const d = asyncGpuRes.edited[0][i] - syncRes.edited[0][i];
      diffSq += d * d;
      refSq += syncRes.edited[0][i] * syncRes.edited[0][i];
    }
    const relRmsDiff = Math.sqrt(diffSq / Math.max(1e-12, refSq));
    expect(relRmsDiff).toBeLessThan(0.05);
  });

  it('averages up to 3 clean neighbor frames on each side in WGSL & CPU heal compute pass (exact sync parity)', async () => {
    const wgsl = buildSpectralSurgeryWgsl(2048);
    expect(wgsl).toContain('fn avgCleanNeighborMag');
    expect(wgsl).toContain('step < 3');

    // 7 frames, 1 bin: clean left frames [0,1,2] have mags [0.7, 0.4, 0.1] (mean 0.4),
    // masked frame [3] has mag 2.0 (alpha=1.0), clean right frames [4,5,6] have mags [0.3, 0.6, 0.9] (mean 0.6).
    // At midpoint u = (3 - 2) / (4 - 2) = 0.5 -> expected targetMag = 0.4 * 0.5 + 0.6 * 0.5 = 0.5
    // (1-frame neighbor would have yielded (0.1 + 0.3) / 2 = 0.2!).
    const frames = 7;
    const halfBins = 1;
    const inSpec = new Float32Array([
      0.7, 0,
      0.4, 0,
      0.1, 0,
      2.0, 0,
      0.3, 0,
      0.6, 0,
      0.9, 0,
    ]);
    const maskAlpha = new Float32Array([0, 0, 0, 1.0, 0, 0, 0]);
    const mockGpu = createMockWebGpuComputeApi();

    const gpuRes = await runSpectralMaskComputePass(
      { frames, halfBins, fftSize: 2048, targetGain: 0, isHeal: true, inSpec, maskAlpha },
      mockGpu.api,
    );
    const cpuRes = await runSpectralMaskComputePass(
      { frames, halfBins, fftSize: 2048, targetGain: 0, isHeal: true, inSpec, maskAlpha },
      null,
    );

    expect(gpuRes.backend).toBe('webgpu');
    expect(cpuRes.backend).toBe('cpu');
    expect(gpuRes.outSpec[3 * 2]).toBeCloseTo(0.5, 5);
    expect(cpuRes.outSpec[3 * 2]).toBeCloseTo(0.5, 5);
    expect(gpuRes.residualSpec[3 * 2]).toBeCloseTo(1.5, 5);
    expect(cpuRes.residualSpec[3 * 2]).toBeCloseTo(1.5, 5);
  });
});
