import type { SpectralMode } from '../types';
import {
  SPECTRAL_HZ_MAX,
  SPECTRAL_HZ_MIN,
  SPECTRAL_MAX_DB,
  SPECTRAL_MIN_DB,
  type SpectralWorkerResponse,
} from '../worker/spectral';
import { parseCssColorRgba } from './color';
import { colorAlpha, readThemePalette } from '../theme';
import { callSpectralWorker } from '../worker/pool';

export const HZ_MIN = SPECTRAL_HZ_MIN;
export const HZ_MAX = SPECTRAL_HZ_MAX;
export const SPECTROGRAM_MIN_DB = SPECTRAL_MIN_DB;
export const SPECTROGRAM_MAX_DB = SPECTRAL_MAX_DB;
const MAX_SPECTROGRAM_CACHE_ENTRIES = 16;

export interface SpectrogramData {
  id: string;
  frames: number;
  bins: number;
  sampleRate: number;
  fftSize: number;
  duration: number;
  minHz: number;
  maxHz: number;
  /** Row-major [frame * bins + bin], 0..255 log-frequency dB intensity (bin 0 = lowest freq). */
  magnitudes: Uint8Array;
}

export interface BuildSpectrogramOptions {
  frames?: number;
  bins?: number;
  fftSize?: number;
  duration?: number;
  minHz?: number;
  maxHz?: number;
}

export interface GlWaveLodSlice {
  minsL: Float32Array;
  maxsL: Float32Array;
  rmsL: Float32Array;
  minsR?: Float32Array;
  maxsR?: Float32Array;
  rmsR?: Float32Array;
}

export interface GlRenderFrame {
  lod?: GlWaveLodSlice | null;
  spectrogram?: SpectrogramData | null;
  spectralMode: SpectralMode;
  startFrac: number;
  endFrac: number;
  color: string;
  rmsColor: string;
  background: string;
  stereoSplit: boolean;
}

export type ActiveRenderBackend = 'webgpu' | 'webgl2' | 'canvas2d';

/**
 * 256-entry RGBA perceptual cyber-studio colormap shared identically by WebGPU, WebGL2, and Canvas2D.
 */
export const SPECTROGRAM_LUT: Uint8ClampedArray = (() => {
  const stops: ReadonlyArray<readonly [number, number, number, number]> = [
    [0.0, 5, 8, 12],
    [0.16, 10, 28, 56],
    [0.34, 0, 96, 140],
    [0.54, 0, 204, 255],
    [0.74, 0, 255, 65],
    [0.89, 255, 170, 0],
    [1.0, 255, 42, 109],
  ];
  const lut = new Uint8ClampedArray(256 * 4);
  for (let i = 0; i < 256; i++) {
    const t = i / 255;
    let s0 = stops[0];
    let s1 = stops[stops.length - 1];
    for (let k = 0; k < stops.length - 1; k++) {
      if (t >= stops[k][0] && t <= stops[k + 1][0]) {
        s0 = stops[k];
        s1 = stops[k + 1];
        break;
      }
    }
    const span = Math.max(1e-6, s1[0] - s0[0]);
    const frac = (t - s0[0]) / span;
    const base = i * 4;
    lut[base] = Math.round(s0[1] + (s1[1] - s0[1]) * frac);
    lut[base + 1] = Math.round(s0[2] + (s1[2] - s0[2]) * frac);
    lut[base + 2] = Math.round(s0[3] + (s1[3] - s0[3]) * frac);
    lut[base + 3] = 255;
  }
  return lut;
})();

const spectrogramCache = new Map<string, SpectrogramData>();
const spectrogramInFlight = new Map<string, Promise<SpectrogramData>>();
const offscreenSpecCache = new WeakMap<SpectrogramData, OffscreenCanvas | HTMLCanvasElement>();

function storeSpectrogram(spec: SpectrogramData): SpectrogramData {
  spectrogramCache.delete(spec.id);
  while (spectrogramCache.size >= MAX_SPECTROGRAM_CACHE_ENTRIES) {
    const oldest = spectrogramCache.keys().next().value;
    if (oldest !== undefined) spectrogramCache.delete(oldest);
    else break;
  }
  spectrogramCache.set(spec.id, spec);
  return spec;
}

export function getSpectrogram(id: string): SpectrogramData | null {
  const hit = spectrogramCache.get(id);
  if (!hit) return null;
  spectrogramCache.delete(id);
  spectrogramCache.set(id, hit);
  return hit;
}

export function clearSpectrograms(): void {
  spectrogramCache.clear();
  spectrogramInFlight.clear();
}

/**
 * Off-main-thread log-frequency STFT spectrogram via static Vite `?worker` (`worker/spectral.ts`).
 * Deduplicates in-flight requests per `id` and populates the LRU cache upon completion.
 */
export function requestSpectrogram(
  id: string,
  samples: Float32Array,
  sampleRate = 48000,
  opts?: BuildSpectrogramOptions,
): Promise<SpectrogramData> {
  const cached = getSpectrogram(id);
  if (cached) return Promise.resolve(cached);
  const existing = spectrogramInFlight.get(id);
  if (existing) return existing;

  const copy = new Float32Array(samples);
  const promise = callSpectralWorker<Extract<SpectralWorkerResponse, { ok: true; kind: 'spectrogram' }>>(
    {
      kind: 'spectrogram',
      req: {
        id,
        samples: copy,
        sampleRate,
        frames: opts?.frames,
        bins: opts?.bins,
        fftSize: opts?.fftSize,
        duration: opts?.duration,
        minHz: opts?.minHz,
        maxHz: opts?.maxHz,
      },
    },
    [copy.buffer],
  )
    .then((res) => storeSpectrogram(res.result))
    .finally(() => {
      spectrogramInFlight.delete(id);
    });

  spectrogramInFlight.set(id, promise);
  return promise;
}

export function parseHexOrRgba(color: string): [number, number, number, number] {
  return parseCssColorRgba(color);
}

function getOrBuildSpectrogramSurface(
  spec: SpectrogramData,
): OffscreenCanvas | HTMLCanvasElement | null {
  const cached = offscreenSpecCache.get(spec);
  if (cached) return cached;

  const w = Math.max(1, spec.frames);
  const h = Math.max(1, spec.bins);
  let surface: OffscreenCanvas | HTMLCanvasElement | null = null;
  let ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null = null;

  if (typeof OffscreenCanvas !== 'undefined') {
    try {
      const off = new OffscreenCanvas(w, h);
      ctx = off.getContext('2d');
      if (ctx) surface = off;
    } catch {
      surface = null;
      ctx = null;
    }
  }
  if (!surface && typeof document !== 'undefined') {
    const el = document.createElement('canvas');
    el.width = w;
    el.height = h;
    ctx = el.getContext('2d');
    if (ctx) surface = el;
  }
  if (!surface || !ctx || typeof ctx.createImageData !== 'function') return null;

  const img = ctx.createImageData(w, h);
  const data = img.data;
  const mags = spec.magnitudes;

  for (let f = 0; f < w; f++) {
    const srcRow = f * h;
    for (let b = 0; b < h; b++) {
      // Flip vertically so low frequencies sit at the bottom and high frequencies at the top
      const y = h - 1 - b;
      const intensity = mags[srcRow + b] ?? 0;
      const lutIdx = intensity * 4;
      const dstIdx = (y * w + f) * 4;
      data[dstIdx] = SPECTROGRAM_LUT[lutIdx];
      data[dstIdx + 1] = SPECTROGRAM_LUT[lutIdx + 1];
      data[dstIdx + 2] = SPECTROGRAM_LUT[lutIdx + 2];
      data[dstIdx + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  offscreenSpecCache.set(spec, surface);
  return surface;
}

/**
 * Draws a cached OffscreenCanvas STFT spectrogram window onto any Canvas2D context.
 */
export function renderSpectrogramCanvas2D(
  ctx: CanvasRenderingContext2D,
  spec: SpectrogramData,
  width: number,
  height: number,
  startFrac: number,
  endFrac: number,
  alpha = 1,
): void {
  if (width <= 0 || height <= 0 || spec.frames <= 0 || spec.bins <= 0) return;
  const surface = getOrBuildSpectrogramSurface(spec);
  if (!surface) return;

  const sx = Math.max(0, Math.min(spec.frames - 1, startFrac * spec.frames));
  const ex = Math.max(sx + 1, Math.min(spec.frames, endFrac * spec.frames));
  const sw = Math.max(1, ex - sx);

  ctx.save();
  ctx.globalAlpha = Math.max(0, Math.min(1, alpha));
  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(surface, sx, 0, sw, spec.bins, 0, 0, width, height);
  ctx.restore();
}

function drawChannelWave2D(
  ctx: CanvasRenderingContext2D,
  mins: Float32Array,
  maxs: Float32Array,
  rms: Float32Array,
  width: number,
  topY: number,
  height: number,
  startFrac: number,
  endFrac: number,
  color: string,
  rmsColor: string,
  alpha: number,
): void {
  const totalBins = mins.length;
  if (totalBins === 0 || width <= 0 || height <= 0) return;

  const midY = topY + height * 0.5;
  const halfH = height * 0.44;
  const startBin = Math.max(0, Math.floor(startFrac * totalBins));
  const endBin = Math.min(totalBins, Math.ceil(endFrac * totalBins));
  const visibleBins = Math.max(1, endBin - startBin);
  const cols = Math.min(Math.ceil(width), visibleBins);

  ctx.save();
  ctx.globalAlpha = alpha;

  ctx.strokeStyle = colorAlpha(readThemePalette().ink, 0.08);
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, midY);
  ctx.lineTo(width, midY);
  ctx.stroke();

  ctx.fillStyle = color;
  ctx.beginPath();
  for (let c = 0; c < cols; c++) {
    const x = (c / Math.max(1, cols - 1)) * width;
    const b0 = startBin + Math.floor((c * visibleBins) / cols);
    const b1 = Math.max(b0 + 1, startBin + Math.floor(((c + 1) * visibleBins) / cols));
    let mx = 0;
    for (let b = b0; b < b1 && b < totalBins; b++) {
      if (maxs[b] > mx) mx = maxs[b];
    }
    const y = midY - Math.min(1, mx) * halfH;
    if (c === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  for (let c = cols - 1; c >= 0; c--) {
    const x = (c / Math.max(1, cols - 1)) * width;
    const b0 = startBin + Math.floor((c * visibleBins) / cols);
    const b1 = Math.max(b0 + 1, startBin + Math.floor(((c + 1) * visibleBins) / cols));
    let mn = 0;
    for (let b = b0; b < b1 && b < totalBins; b++) {
      if (mins[b] < mn) mn = mins[b];
    }
    const y = midY - Math.max(-1, mn) * halfH;
    ctx.lineTo(x, y);
  }
  ctx.closePath();
  ctx.fill();

  ctx.fillStyle = rmsColor;
  ctx.beginPath();
  for (let c = 0; c < cols; c++) {
    const x = (c / Math.max(1, cols - 1)) * width;
    const b0 = startBin + Math.floor((c * visibleBins) / cols);
    const r = rms[Math.min(totalBins - 1, b0)] || 0;
    const y = midY - Math.min(1, r) * halfH * 0.85;
    if (c === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  for (let c = cols - 1; c >= 0; c--) {
    const x = (c / Math.max(1, cols - 1)) * width;
    const b0 = startBin + Math.floor((c * visibleBins) / cols);
    const r = rms[Math.min(totalBins - 1, b0)] || 0;
    const y = midY + Math.min(1, r) * halfH * 0.85;
    ctx.lineTo(x, y);
  }
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

/**
 * Pure Canvas2D + cached OffscreenCanvas spectrogram fallback producing identical WAVE | SPEC | BLEND visuals.
 */
export function renderWaveCanvas2D(canvas: HTMLCanvasElement, frame: GlRenderFrame): boolean {
  const ctx = canvas.getContext('2d');
  if (!ctx) return false;

  const dpr = typeof window !== 'undefined' ? Math.max(1, window.devicePixelRatio || 1) : 1;
  const cssW = Math.max(1, canvas.clientWidth || canvas.width / dpr || 1);
  const cssH = Math.max(1, canvas.clientHeight || canvas.height / dpr || 1);
  const targetW = Math.round(cssW * dpr);
  const targetH = Math.round(cssH * dpr);
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }

  ctx.save();
  ctx.scale(dpr, dpr);
  if (frame.background) {
    ctx.fillStyle = frame.background;
    ctx.fillRect(0, 0, cssW, cssH);
  } else {
    ctx.clearRect(0, 0, cssW, cssH);
  }

  if ((frame.spectralMode === 'spec' || frame.spectralMode === 'blend') && frame.spectrogram) {
    renderSpectrogramCanvas2D(
      ctx,
      frame.spectrogram,
      cssW,
      cssH,
      frame.startFrac,
      frame.endFrac,
      frame.spectralMode === 'spec' ? 0.96 : 0.72,
    );
  }

  if (frame.lod && frame.spectralMode !== 'spec') {
    const waveAlpha = frame.spectralMode === 'blend' ? 0.78 : 0.94;
    const split = frame.stereoSplit && Boolean(frame.lod.minsR && frame.lod.maxsR && frame.lod.rmsR);
    if (split) {
      const half = cssH * 0.5;
      drawChannelWave2D(ctx, frame.lod.minsL, frame.lod.maxsL, frame.lod.rmsL, cssW, 0, half, frame.startFrac, frame.endFrac, frame.color, frame.rmsColor, waveAlpha);
      drawChannelWave2D(ctx, frame.lod.minsR!, frame.lod.maxsR!, frame.lod.rmsR!, cssW, half, half, frame.startFrac, frame.endFrac, frame.color, frame.rmsColor, waveAlpha);
    } else {
      drawChannelWave2D(ctx, frame.lod.minsL, frame.lod.maxsL, frame.lod.rmsL, cssW, 0, cssH, frame.startFrac, frame.endFrac, frame.color, frame.rmsColor, waveAlpha);
    }
  } else if (frame.lod && frame.spectralMode === 'spec') {
    // Crisp subtle waveform contour over full spectrogram for transient orientation
    drawChannelWave2D(ctx, frame.lod.minsL, frame.lod.maxsL, frame.lod.rmsL, cssW, 0, cssH, frame.startFrac, frame.endFrac, frame.color, frame.rmsColor, 0.22);
  }

  ctx.restore();
  return true;
}

const SPEC_VERT_GLSL = `#version 300 es
precision highp float;
const vec2 POS[4] = vec2[4](
  vec2(-1.0, -1.0),
  vec2( 1.0, -1.0),
  vec2(-1.0,  1.0),
  vec2( 1.0,  1.0)
);
out vec2 v_uv;
void main() {
  vec2 p = POS[gl_VertexID];
  v_uv = p * 0.5 + 0.5;
  gl_Position = vec4(p, 0.0, 1.0);
}`;

const SPEC_FRAG_GLSL = `#version 300 es
precision highp float;
uniform sampler2D u_mag;
uniform sampler2D u_lut;
uniform vec2 u_window;
uniform float u_alpha;
in vec2 v_uv;
out vec4 outColor;
void main() {
  float u = mix(u_window.x, u_window.y, v_uv.x);
  float mag = texture(u_mag, vec2(u, v_uv.y)).r;
  vec3 col = texture(u_lut, vec2(mag, 0.5)).rgb;
  outColor = vec4(col, u_alpha);
}`;

const WAVE_VERT_GLSL = `#version 300 es
precision highp float;
layout(location = 0) in vec2 a_pos;
void main() {
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

const WAVE_FRAG_GLSL = `#version 300 es
precision highp float;
uniform vec4 u_color;
out vec4 outColor;
void main() {
  outColor = u_color;
}`;

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, src);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

function linkProgram(gl: WebGL2RenderingContext, vsSrc: string, fsSrc: string): WebGLProgram | null {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
  if (!vs || !fs) {
    if (vs) gl.deleteShader(vs);
    if (fs) gl.deleteShader(fs);
    return null;
  }
  const prog = gl.createProgram();
  if (!prog) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return null;
  }
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    gl.deleteProgram(prog);
    return null;
  }
  return prog;
}

/**
 * WebGL2 + Canvas2D fallback renderer for WAVE | SPEC | BLEND stage rendering.
 * Never throws; transparently falls back to Canvas2D if WebGL2 is unavailable or context is lost.
 */
export class GlWaveRenderer {
  private readonly canvas: HTMLCanvasElement;
  private gl: WebGL2RenderingContext | null = null;
  private webglAcquired = false;
  private fallbackCanvas2d: HTMLCanvasElement | null = null;
  private specProg: WebGLProgram | null = null;
  private waveProg: WebGLProgram | null = null;
  private uSpecMag: WebGLUniformLocation | null = null;
  private uSpecLut: WebGLUniformLocation | null = null;
  private uSpecWindow: WebGLUniformLocation | null = null;
  private uSpecAlpha: WebGLUniformLocation | null = null;
  private uWaveColor: WebGLUniformLocation | null = null;
  private magTex: WebGLTexture | null = null;
  private lutTex: WebGLTexture | null = null;
  private waveBuf: WebGLBuffer | null = null;
  private specVao: WebGLVertexArrayObject | null = null;
  private waveVao: WebGLVertexArrayObject | null = null;
  private uploadedSpecId: string | null = null;
  private contextLost = false;
  private vertexScratch = new Float32Array(0);
  private negRmsLScratch = new Float32Array(0);
  private negRmsRScratch = new Float32Array(0);
  private readonly onContextLostBound: (ev: Event) => void;
  private readonly onContextRestoredBound: () => void;

  constructor(canvas: HTMLCanvasElement, allowWebGl2 = true) {
    this.canvas = canvas;
    this.onContextLostBound = (ev: Event) => {
      ev.preventDefault();
      this.contextLost = true;
      this.activateReplacementCanvas2d();
    };
    this.onContextRestoredBound = () => {
      this.contextLost = false;
      this.uploadedSpecId = null;
      if (this.initGlResources()) {
        this.restoreWebGlCanvas();
      }
    };
    if (allowWebGl2 && typeof WebGL2RenderingContext !== 'undefined') {
      try {
        const gl = canvas.getContext('webgl2', {
          antialias: true,
          alpha: true,
          premultipliedAlpha: false,
          powerPreference: 'high-performance',
        });
        if (gl) {
          this.gl = gl;
          this.webglAcquired = true;
          canvas.addEventListener('webglcontextlost', this.onContextLostBound);
          canvas.addEventListener('webglcontextrestored', this.onContextRestoredBound);
          if (!this.initGlResources()) {
            this.disposeGlOnly();
            this.activateReplacementCanvas2d();
          }
        }
      } catch {
        this.gl = null;
      }
    }
  }

  public get backend(): 'webgl2' | 'canvas2d' {
    return this.gl && !this.contextLost && this.specProg && this.waveProg ? 'webgl2' : 'canvas2d';
  }

  private activateReplacementCanvas2d(): HTMLCanvasElement {
    if (!this.webglAcquired) return this.canvas;
    if (this.fallbackCanvas2d) {
      this.canvas.style.display = 'none';
      this.fallbackCanvas2d.style.display = '';
      return this.fallbackCanvas2d;
    }
    if (typeof document !== 'undefined' && this.canvas.parentElement) {
      const replacement = document.createElement('canvas');
      replacement.className = this.canvas.className;
      replacement.style.cssText = this.canvas.style.cssText;
      replacement.width = this.canvas.width;
      replacement.height = this.canvas.height;
      this.canvas.style.display = 'none';
      this.canvas.parentElement.insertBefore(replacement, this.canvas.nextSibling);
      this.fallbackCanvas2d = replacement;
      return replacement;
    }
    return this.canvas;
  }

  private restoreWebGlCanvas(): void {
    if (this.fallbackCanvas2d) {
      this.fallbackCanvas2d.style.display = 'none';
    }
    this.canvas.style.display = '';
  }

  private initGlResources(): boolean {
    const gl = this.gl;
    if (!gl) return false;
    this.specProg = linkProgram(gl, SPEC_VERT_GLSL, SPEC_FRAG_GLSL);
    this.waveProg = linkProgram(gl, WAVE_VERT_GLSL, WAVE_FRAG_GLSL);
    if (!this.specProg || !this.waveProg) return false;

    // Cache all uniform locations once at link time (zero per-frame GL string lookups)
    this.uSpecMag = gl.getUniformLocation(this.specProg, 'u_mag');
    this.uSpecLut = gl.getUniformLocation(this.specProg, 'u_lut');
    this.uSpecWindow = gl.getUniformLocation(this.specProg, 'u_window');
    this.uSpecAlpha = gl.getUniformLocation(this.specProg, 'u_alpha');
    this.uWaveColor = gl.getUniformLocation(this.waveProg, 'u_color');

    this.specVao = gl.createVertexArray();
    this.waveVao = gl.createVertexArray();
    this.waveBuf = gl.createBuffer();
    this.magTex = gl.createTexture();
    this.lutTex = gl.createTexture();
    if (!this.specVao || !this.waveVao || !this.waveBuf || !this.magTex || !this.lutTex) return false;

    gl.bindVertexArray(this.waveVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.waveBuf);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);

    // Upload shared 256x1 RGBA LUT
    gl.bindTexture(gl.TEXTURE_2D, this.lutTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, SPECTROGRAM_LUT);

    gl.bindTexture(gl.TEXTURE_2D, this.magTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return true;
  }

  private uploadSpectrogram(spec: SpectrogramData): void {
    const gl = this.gl;
    if (!gl || !this.magTex) return;
    if (this.uploadedSpecId === spec.id) return;

    // Transpose [frame * bins + bin] -> WebGL texture [row=bin, col=frame] (width=frames, height=bins)
    const w = spec.frames;
    const h = spec.bins;
    const texData = new Uint8Array(w * h);
    for (let b = 0; b < h; b++) {
      const dstRow = b * w;
      for (let f = 0; f < w; f++) {
        texData[dstRow + f] = spec.magnitudes[f * h + b];
      }
    }
    gl.bindTexture(gl.TEXTURE_2D, this.magTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, w, h, 0, gl.RED, gl.UNSIGNED_BYTE, texData);
    this.uploadedSpecId = spec.id;
  }

  private drawWaveStripGl(
    mins: Float32Array,
    maxs: Float32Array,
    startFrac: number,
    endFrac: number,
    yCenterNdc: number,
    yHalfNdc: number,
    rgba: [number, number, number, number],
  ): void {
    const gl = this.gl;
    if (!gl || !this.waveProg || !this.waveVao || !this.waveBuf) return;
    const totalBins = mins.length;
    if (totalBins === 0) return;

    const startBin = Math.max(0, Math.floor(startFrac * totalBins));
    const endBin = Math.min(totalBins, Math.ceil(endFrac * totalBins));
    const visibleBins = Math.max(1, endBin - startBin);
    const cols = Math.min(1024, Math.max(2, visibleBins));
    const floatsNeeded = cols * 4;
    if (this.vertexScratch.length < floatsNeeded) {
      this.vertexScratch = new Float32Array(floatsNeeded);
    }

    for (let c = 0; c < cols; c++) {
      const x = (c / Math.max(1, cols - 1)) * 2 - 1;
      const b0 = startBin + Math.floor((c * visibleBins) / cols);
      const b1 = Math.max(b0 + 1, startBin + Math.floor(((c + 1) * visibleBins) / cols));
      let mx = 0;
      let mn = 0;
      for (let b = b0; b < b1 && b < totalBins; b++) {
        if (maxs[b] > mx) mx = maxs[b];
        if (mins[b] < mn) mn = mins[b];
      }
      const idx = c * 4;
      this.vertexScratch[idx] = x;
      this.vertexScratch[idx + 1] = yCenterNdc + Math.min(1, mx) * yHalfNdc;
      this.vertexScratch[idx + 2] = x;
      this.vertexScratch[idx + 3] = yCenterNdc + Math.max(-1, mn) * yHalfNdc;
    }

    gl.useProgram(this.waveProg);
    if (this.uWaveColor !== null) {
      gl.uniform4f(this.uWaveColor, rgba[0], rgba[1], rgba[2], rgba[3]);
    }
    gl.bindVertexArray(this.waveVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.waveBuf);
    gl.bufferData(gl.ARRAY_BUFFER, this.vertexScratch.subarray(0, floatsNeeded), gl.DYNAMIC_DRAW);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, cols * 2);
    gl.bindVertexArray(null);
  }

  public render(frame: GlRenderFrame): 'webgl2' | 'canvas2d' {
    const gl = this.gl;
    if (!gl || this.contextLost || !this.specProg || !this.waveProg) {
      const target = this.webglAcquired ? this.activateReplacementCanvas2d() : this.canvas;
      renderWaveCanvas2D(target, frame);
      return 'canvas2d';
    }

    const dpr = typeof window !== 'undefined' ? Math.max(1, window.devicePixelRatio || 1) : 1;
    const cssW = Math.max(1, this.canvas.clientWidth || this.canvas.width / dpr || 1);
    const cssH = Math.max(1, this.canvas.clientHeight || this.canvas.height / dpr || 1);
    const targetW = Math.round(cssW * dpr);
    const targetH = Math.round(cssH * dpr);
    if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
      this.canvas.width = targetW;
      this.canvas.height = targetH;
    }

    const bg = parseHexOrRgba(frame.background || readThemePalette().surface0);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.clearColor(bg[0], bg[1], bg[2], bg[3]);
    gl.clear(gl.COLOR_BUFFER_BIT);

    if ((frame.spectralMode === 'spec' || frame.spectralMode === 'blend') && frame.spectrogram) {
      this.uploadSpectrogram(frame.spectrogram);
      gl.useProgram(this.specProg);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.magTex);
      if (this.uSpecMag !== null) gl.uniform1i(this.uSpecMag, 0);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.lutTex);
      if (this.uSpecLut !== null) gl.uniform1i(this.uSpecLut, 1);
      if (this.uSpecWindow !== null) gl.uniform2f(this.uSpecWindow, frame.startFrac, frame.endFrac);
      if (this.uSpecAlpha !== null) {
        gl.uniform1f(this.uSpecAlpha, frame.spectralMode === 'spec' ? 0.96 : 0.72);
      }
      gl.bindVertexArray(this.specVao);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.bindVertexArray(null);
    }

    if (frame.lod) {
      const waveAlpha = frame.spectralMode === 'spec' ? 0.22 : frame.spectralMode === 'blend' ? 0.78 : 0.94;
      const pkCol = parseHexOrRgba(frame.color);
      pkCol[3] *= waveAlpha;
      const rmsCol = parseHexOrRgba(frame.rmsColor);
      rmsCol[3] *= waveAlpha;

      const rmsLLen = frame.lod.rmsL.length;
      if (this.negRmsLScratch.length < rmsLLen) {
        this.negRmsLScratch = new Float32Array(rmsLLen);
      }
      const negRmsL = this.negRmsLScratch.subarray(0, rmsLLen);
      for (let i = 0; i < rmsLLen; i++) negRmsL[i] = -frame.lod.rmsL[i];

      const split = frame.stereoSplit && Boolean(frame.lod.minsR && frame.lod.maxsR && frame.lod.rmsR);
      if (split && frame.spectralMode !== 'spec') {
        this.drawWaveStripGl(frame.lod.minsL, frame.lod.maxsL, frame.startFrac, frame.endFrac, 0.5, 0.44, pkCol);
        this.drawWaveStripGl(negRmsL, frame.lod.rmsL, frame.startFrac, frame.endFrac, 0.5, 0.37, rmsCol);
        const rmsRLen = frame.lod.rmsR!.length;
        if (this.negRmsRScratch.length < rmsRLen) {
          this.negRmsRScratch = new Float32Array(rmsRLen);
        }
        const negRmsR = this.negRmsRScratch.subarray(0, rmsRLen);
        for (let i = 0; i < rmsRLen; i++) negRmsR[i] = -frame.lod.rmsR![i];
        this.drawWaveStripGl(frame.lod.minsR!, frame.lod.maxsR!, frame.startFrac, frame.endFrac, -0.5, 0.44, pkCol);
        this.drawWaveStripGl(negRmsR, frame.lod.rmsR!, frame.startFrac, frame.endFrac, -0.5, 0.37, rmsCol);
      } else {
        this.drawWaveStripGl(frame.lod.minsL, frame.lod.maxsL, frame.startFrac, frame.endFrac, 0.0, 0.88, pkCol);
        this.drawWaveStripGl(negRmsL, frame.lod.rmsL, frame.startFrac, frame.endFrac, 0.0, 0.74, rmsCol);
      }
    }

    return 'webgl2';
  }

  private disposeGlOnly(): void {
    const gl = this.gl;
    if (!gl) return;
    if (this.specProg) gl.deleteProgram(this.specProg);
    if (this.waveProg) gl.deleteProgram(this.waveProg);
    if (this.magTex) gl.deleteTexture(this.magTex);
    if (this.lutTex) gl.deleteTexture(this.lutTex);
    if (this.waveBuf) gl.deleteBuffer(this.waveBuf);
    if (this.specVao) gl.deleteVertexArray(this.specVao);
    if (this.waveVao) gl.deleteVertexArray(this.waveVao);
    this.specProg = null;
    this.waveProg = null;
    this.uSpecMag = null;
    this.uSpecLut = null;
    this.uSpecWindow = null;
    this.uSpecAlpha = null;
    this.uWaveColor = null;
    this.magTex = null;
    this.lutTex = null;
    this.waveBuf = null;
    this.specVao = null;
    this.waveVao = null;
    this.gl = null;
  }

  public dispose(): void {
    this.canvas.removeEventListener('webglcontextlost', this.onContextLostBound);
    this.canvas.removeEventListener('webglcontextrestored', this.onContextRestoredBound);
    this.disposeGlOnly();
    if (this.fallbackCanvas2d) {
      this.fallbackCanvas2d.remove();
      this.fallbackCanvas2d = null;
      this.canvas.style.display = '';
    }
    this.uploadedSpecId = null;
  }
}
