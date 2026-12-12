// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { applySpectralEdit, runSpectralSurgerySync } from '@/lib/daw/spectral';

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
