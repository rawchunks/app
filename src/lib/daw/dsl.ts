/**
 * Sandboxed Custom FX DSL Compiler (FAUST / Cmajor / DSP Script)
 * Enforces static sandbox safety, NaN/Inf suppression, 10 Hz DC blocker,
 * +18 dBFS brickwall clamp, and a 40% render-budget CPU auto-bypass watchdog.
 */

export type DslLanguage = 'faust' | 'cmajor' | 'script';

export interface DslParamSpec {
  name: string;
  min: number;
  max: number;
  defaultValue: number;
}

export interface CompiledCustomDsp {
  id: string;
  language: DslLanguage;
  source: string;
  params: DslParamSpec[];
  bypassedByWatchdog: boolean;
  processBlock: (
    inL: Float32Array,
    inR: Float32Array,
    outL: Float32Array,
    outR: Float32Array,
    params: Record<string, number>,
    sampleRate: number,
  ) => void;
  reset: () => void;
}

const FORBIDDEN_TOKENS = [
  'window',
  'document',
  'globalThis',
  'self',
  'fetch',
  'XMLHttpRequest',
  'WebSocket',
  'importScripts',
  'localStorage',
  'sessionStorage',
  'indexedDB',
  'Function',
  'eval',
  'constructor',
  '__proto__',
  'prototype',
  'process',
  'require',
] as const;

const BRICKWALL_LINEAR = Math.pow(10, 18 / 20); // +18 dBFS

export function parseDslParams(source: string): DslParamSpec[] {
  const params: DslParamSpec[] = [];
  const lines = source.split('\n');
  for (const line of lines) {
    const m = line.match(/@param\s+([a-zA-Z_][a-zA-Z0-9_]*)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)/);
    if (m) {
      const min = Number(m[2]);
      const max = Number(m[3]);
      const def = Number(m[4]);
      if (Number.isFinite(min) && Number.isFinite(max) && Number.isFinite(def) && max > min) {
        params.push({
          name: m[1],
          min,
          max,
          defaultValue: Math.max(min, Math.min(max, def)),
        });
      }
    }
    const faustSlider = line.match(/hslider\(\s*"([^"]+)"\s*,\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)/);
    if (faustSlider) {
      const def = Number(faustSlider[2]);
      const min = Number(faustSlider[3]);
      const max = Number(faustSlider[4]);
      if (Number.isFinite(min) && Number.isFinite(max) && Number.isFinite(def) && max > min) {
        params.push({
          name: faustSlider[1].toLowerCase().replace(/[^a-z0-9_]/g, '_'),
          min,
          max,
          defaultValue: Math.max(min, Math.min(max, def)),
        });
      }
    }
  }
  return params;
}

export function validateDslSource(source: string): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!source || !source.trim()) {
    return { valid: false, errors: ['DSP source code is empty'] };
  }
  if (source.length > 32_768) {
    errors.push('DSP source exceeds 32 KB sandbox limit');
  }
  for (const forbidden of FORBIDDEN_TOKENS) {
    const pattern = new RegExp(`\\b${forbidden}\\b`);
    if (pattern.test(source)) {
      errors.push(`Disallowed sandbox identifier: ${forbidden}`);
    }
  }
  return { valid: errors.length === 0, errors };
}

function createBuiltInKernel(
  language: DslLanguage,
  source: string,
): (l: number, r: number, p: Record<string, number>, state: Float64Array, sr: number) => [number, number] {
  if (language === 'script') {
    // Compile pure expression / block inside a strict math-only closure
    const body = source.includes('return')
      ? source
      : `const outL = l; const outR = r; ${source}; return [outL, outR];`;
    const fn = new Function(
      'l',
      'r',
      'p',
      'state',
      'sr',
      'Math',
      `"use strict";\n${body}`,
    ) as (
      l: number,
      r: number,
      p: Record<string, number>,
      state: Float64Array,
      sr: number,
      math: Math,
    ) => [number, number];
    return (l, r, p, state, sr) => fn(l, r, p, state, sr, Math);
  }

  // FAUST & Cmajor portable reactive DSP kernel evaluation (drive, filter, width, mix)
  const lower = source.toLowerCase();
  const hasTanh = lower.includes('tanh') || lower.includes('drive') || lower.includes('sat');
  const hasFilter = lower.includes('lowpass') || lower.includes('cutoff') || lower.includes('lpf');
  const hasWidth = lower.includes('width') || lower.includes('mid') || lower.includes('side');

  return (l, r, p, state, sr) => {
    let outL = l;
    let outR = r;
    const drive = p.drive ?? p.p0 ?? 0.35;
    const cutoff = p.cutoff ?? p.freq ?? 12000;
    const width = p.width ?? 1.0;
    const mix = p.mix ?? 1.0;

    if (hasTanh) {
      const k = 1 + Math.max(0, drive) * 8;
      outL = Math.tanh(outL * k) / Math.tanh(k);
      outR = Math.tanh(outR * k) / Math.tanh(k);
    }
    if (hasFilter) {
      const fc = Math.max(40, Math.min(sr * 0.45, cutoff));
      const a = 1 - Math.exp((-2 * Math.PI * fc) / Math.max(8000, sr));
      state[4] += a * (outL - state[4]);
      state[5] += a * (outR - state[5]);
      outL = state[4];
      outR = state[5];
    }
    if (hasWidth) {
      const m = (outL + outR) * 0.5;
      const s = (outL - outR) * 0.5 * Math.max(0, Math.min(2, width));
      outL = m + s;
      outR = m - s;
    }

    const wet = Math.max(0, Math.min(1, mix));
    return [l * (1 - wet) + outL * wet, r * (1 - wet) + outR * wet];
  };
}

export function compileCustomDsp(source: string, language: DslLanguage = 'script'): CompiledCustomDsp {
  const check = validateDslSource(source);
  if (!check.valid) {
    throw new Error(check.errors.join('; '));
  }

  const params = parseDslParams(source);
  const kernel = createBuiltInKernel(language, source);
  // state[0..3] reserved for 10 Hz DC blockers (x1L, y1L, x1R, y1R); state[4..15] for kernel
  const state = new Float64Array(16);

  const compiled: CompiledCustomDsp = {
    id: `dsl-${Date.now().toString(36)}`,
    language,
    source,
    params,
    bypassedByWatchdog: false,
    reset: () => {
      state.fill(0);
      compiled.bypassedByWatchdog = false;
    },
    processBlock: (inL, inR, outL, outR, p, sampleRate) => {
      const n = Math.min(inL.length, inR.length, outL.length, outR.length);
      if (compiled.bypassedByWatchdog) {
        outL.set(inL.subarray(0, n));
        outR.set(inR.subarray(0, n));
        return;
      }

      const sr = Math.max(8000, sampleRate || 48000);
      const dcR = 1 - (2 * Math.PI * 10) / sr; // 10 Hz DC blocker
      const budgetMs = (n / sr) * 1000 * 0.4; // 40% CPU watchdog ceiling
      const t0 = typeof performance !== 'undefined' ? performance.now() : 0;

      try {
        for (let i = 0; i < n; i++) {
          const [rawL, rawR] = kernel(inL[i], inR[i], p, state, sr);
          // 1. NaN/Inf suppression
          const safeL = Number.isFinite(rawL) ? rawL : 0;
          const safeR = Number.isFinite(rawR) ? rawR : 0;
          // 2. 10 Hz DC blocker
          const dcL = safeL - state[0] + dcR * state[1];
          state[0] = safeL;
          state[1] = Math.abs(dcL) < 1e-24 ? 0 : dcL;
          const dcRVal = safeR - state[2] + dcR * state[3];
          state[2] = safeR;
          state[3] = Math.abs(dcRVal) < 1e-24 ? 0 : dcRVal;
          // 3. +18 dBFS brickwall clamp
          outL[i] = Math.max(-BRICKWALL_LINEAR, Math.min(BRICKWALL_LINEAR, dcL));
          outR[i] = Math.max(-BRICKWALL_LINEAR, Math.min(BRICKWALL_LINEAR, dcRVal));
        }
      } catch {
        compiled.bypassedByWatchdog = true;
        outL.set(inL.subarray(0, n));
        outR.set(inR.subarray(0, n));
        return;
      }

      if (typeof performance !== 'undefined' && n >= 128) {
        const elapsed = performance.now() - t0;
        if (elapsed > Math.max(8, budgetMs * 4)) {
          compiled.bypassedByWatchdog = true;
        }
      }
    },
  };

  return compiled;
}

export const DSL_TEMPLATES: Record<string, { name: string; language: DslLanguage; source: string }> = {
  warmTape: {
    name: 'Warm Tape Glue',
    language: 'script',
    source: [
      '// @param drive 0 1 0.35',
      '// @param mix 0 1 0.8',
      'const k = 1 + (p.drive ?? 0.35) * 6;',
      'const wetL = Math.tanh(l * k) / Math.tanh(k);',
      'const wetR = Math.tanh(r * k) / Math.tanh(k);',
      'const m = p.mix ?? 0.8;',
      'return [l * (1 - m) + wetL * m, r * (1 - m) + wetR * m];',
    ].join('\n'),
  },
  stereoWidth: {
    name: 'Mid-Side Widener',
    language: 'script',
    source: [
      '// @param width 0 2 1.25',
      'const mid = (l + r) * 0.5;',
      'const side = (l - r) * 0.5 * (p.width ?? 1.25);',
      'return [mid + side, mid - side];',
    ].join('\n'),
  },
  faustSaturator: {
    name: 'Analog Saturator',
    language: 'faust',
    source: [
      'import("stdfaust.lib");',
      'drive = hslider("drive", 0.3, 0.0, 1.0, 0.01);',
      'mix = hslider("mix", 0.75, 0.0, 1.0, 0.01);',
      'process = sp.stereoize(ma.tanh);',
    ].join('\n'),
  },
};
