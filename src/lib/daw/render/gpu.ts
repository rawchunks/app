import {
  GlWaveRenderer,
  HZ_MAX,
  HZ_MIN,
  SPECTROGRAM_LUT,
  SPECTROGRAM_MAX_DB,
  SPECTROGRAM_MIN_DB,
  renderWaveCanvas2D,
  type ActiveRenderBackend,
  type GlRenderFrame,
  type SpectrogramData,
} from './gl';
import { parseCssColorRgba } from './color';
import { readThemePalette } from '../theme';
import { registerWebGpuSpectrogram } from './wave';

/** Minimal self-contained WebGPU runtime interfaces (no ambient @webgpu/types dependency). */
export interface WebGpuError {
  message?: string;
}

export interface WebGpuUncapturedErrorEvent extends Event {
  error?: WebGpuError;
}

export interface WebGpuDeviceLostInfo {
  reason?: string;
  message?: string;
}

export interface WebGpuTextureView {
  readonly label?: string;
}

export interface WebGpuTexture {
  createView(): WebGpuTextureView;
  destroy(): void;
}

export interface WebGpuBuffer {
  destroy(): void;
}

export interface WebGpuSampler {
  readonly label?: string;
}

export interface WebGpuBindGroupLayout {
  readonly label?: string;
}

export interface WebGpuBindGroup {
  readonly label?: string;
}

export interface WebGpuShaderModule {
  readonly label?: string;
}

export interface WebGpuRenderPipeline {
  getBindGroupLayout(index: number): WebGpuBindGroupLayout;
}

export interface WebGpuComputePipeline {
  getBindGroupLayout(index: number): WebGpuBindGroupLayout;
}

export interface WebGpuComputePassEncoder {
  setPipeline(pipeline: WebGpuComputePipeline): void;
  setBindGroup(index: number, bindGroup: WebGpuBindGroup): void;
  dispatchWorkgroups(workgroupCountX: number, workgroupCountY?: number, workgroupCountZ?: number): void;
  end(): void;
}

export interface WebGpuRenderPassEncoder {
  setPipeline(pipeline: WebGpuRenderPipeline): void;
  setBindGroup(index: number, bindGroup: WebGpuBindGroup): void;
  setVertexBuffer(slot: number, buffer: WebGpuBuffer, offset?: number, size?: number): void;
  draw(vertexCount: number, instanceCount?: number, firstVertex?: number, firstInstance?: number): void;
  end(): void;
}

export interface WebGpuCommandBuffer {
  readonly label?: string;
}

export interface WebGpuCommandEncoder {
  beginRenderPass(descriptor: Record<string, unknown>): WebGpuRenderPassEncoder;
  beginComputePass?(descriptor?: Record<string, unknown>): WebGpuComputePassEncoder;
  finish(): WebGpuCommandBuffer;
}

export interface WebGpuQueue {
  writeBuffer(buffer: WebGpuBuffer, bufferOffset: number, data: ArrayBufferView | ArrayBuffer, dataOffset?: number, size?: number): void;
  writeTexture(
    destination: { texture: WebGpuTexture; origin?: [number, number, number] },
    data: ArrayBufferView,
    dataLayout: { offset?: number; bytesPerRow: number; rowsPerImage?: number },
    size: [number, number, number?],
  ): void;
  submit(commandBuffers: WebGpuCommandBuffer[]): void;
}

export interface WebGpuDevice {
  features?: ReadonlySet<string>;
  queue: WebGpuQueue;
  lost: Promise<WebGpuDeviceLostInfo>;
  addEventListener(type: 'uncapturederror', listener: (ev: WebGpuUncapturedErrorEvent) => void): void;
  removeEventListener(type: 'uncapturederror', listener: (ev: WebGpuUncapturedErrorEvent) => void): void;
  pushErrorScope(filter: 'validation' | 'out-of-memory' | 'internal'): void;
  popErrorScope(): Promise<WebGpuError | null>;
  createShaderModule(descriptor: { label?: string; code: string }): WebGpuShaderModule;
  createRenderPipeline(descriptor: Record<string, unknown>): WebGpuRenderPipeline;
  createComputePipeline?(descriptor: Record<string, unknown>): WebGpuComputePipeline;
  createBuffer(descriptor: { label?: string; size: number; usage: number; mappedAtCreation?: boolean }): WebGpuBuffer;
  createTexture(descriptor: Record<string, unknown>): WebGpuTexture;
  createSampler(descriptor: Record<string, unknown>): WebGpuSampler;
  createBindGroup(descriptor: Record<string, unknown>): WebGpuBindGroup;
  createCommandEncoder(descriptor?: { label?: string }): WebGpuCommandEncoder;
  destroy(): void;
}

export interface WebGpuAdapter {
  features?: ReadonlySet<string>;
  requestDevice(descriptor?: {
    requiredFeatures?: string[];
    requiredLimits?: Record<string, number>;
  }): Promise<WebGpuDevice | null>;
}

export interface WebGpuNavigatorApi {
  requestAdapter(options?: { powerPreference?: 'low-power' | 'high-performance' }): Promise<WebGpuAdapter | null>;
  getPreferredCanvasFormat(): string;
}

export interface WebGpuCanvasContext {
  configure(configuration: {
    device: WebGpuDevice;
    format: string;
    alphaMode?: 'opaque' | 'premultiplied';
  }): void;
  unconfigure?(): void;
  getCurrentTexture(): WebGpuTexture;
}

// Standard WebGPU bitflag constants (safe even in environments without global GPUBufferUsage/GPUTextureUsage)
const GPU_BUF_VERTEX = 0x0020;
const GPU_BUF_UNIFORM = 0x0040;
const GPU_BUF_STORAGE = 0x0080;
const GPU_BUF_COPY_DST = 0x0008;
const GPU_TEX_COPY_DST = 0x02;
const GPU_TEX_TEXTURE_BINDING = 0x04;
const GPU_TEX_STORAGE_BINDING = 0x08;

/**
 * Builds the 512-point Hann-windowed log-frequency STFT Compute Shader writing directly
 * into a `rgba8unorm` storage texture at 120 Hz (zero CPU readback).
 * Uses hardware `enable subgroups;` + `subgroupShuffleXor` radix-4/radix-2 butterflies
 * when supported, with standard workgroup shared-memory fallback on all WebGPU devices.
 */
export function buildSpecComputeWgsl(useSubgroups: boolean): string {
  const header = useSubgroups ? 'enable subgroups;' : '';

  const stageLoop = useSubgroups
    ? /* wgsl */ `
  // 9-stage 512-pt Cooley-Tukey FFT: hardware subgroupShuffleXor for early stages + workgroup shared memory.
  // Both workgroupBarrier() calls sit unconditionally at workgroup-uniform loop scope (strict WGSL uniformity).
  for (var stage: u32 = 0u; stage < 9u; stage = stage + 1u) {
    let half = 1u << stage;
    let step = half << 1u;
    let useSg = (half < sgSize) && (sgSize <= 256u) && ((sgSize & (sgSize - 1u)) == 0u);
    var w0Idx: u32 = 0u;
    var w0Re: f32 = 0.0;
    var w0Im: f32 = 0.0;
    var w1Idx: u32 = 0u;
    var w1Re: f32 = 0.0;
    var w1Im: f32 = 0.0;
    if (useSg) {
      let idx0 = lid;
      let k0 = idx0 & (half - 1u);
      let ang0 = -6.28318530718 * f32(k0) / f32(step);
      let wr0 = cos(ang0);
      let wi0 = sin(ang0);
      let cRe0 = sharedRe[idx0];
      let cIm0 = sharedIm[idx0];
      let pRe0 = subgroupShuffleXor(cRe0, half);
      let pIm0 = subgroupShuffleXor(cIm0, half);
      w0Idx = idx0;
      if ((idx0 & half) == 0u) {
        w0Re = cRe0 + (pRe0 * wr0 - pIm0 * wi0);
        w0Im = cIm0 + (pRe0 * wi0 + pIm0 * wr0);
      } else {
        w0Re = pRe0 - (cRe0 * wr0 - cIm0 * wi0);
        w0Im = pIm0 - (cRe0 * wi0 + cIm0 * wr0);
      }

      let idx1 = lid + 256u;
      let k1 = idx1 & (half - 1u);
      let ang1 = -6.28318530718 * f32(k1) / f32(step);
      let wr1 = cos(ang1);
      let wi1 = sin(ang1);
      let cRe1 = sharedRe[idx1];
      let cIm1 = sharedIm[idx1];
      let pRe1 = subgroupShuffleXor(cRe1, half);
      let pIm1 = subgroupShuffleXor(cIm1, half);
      w1Idx = idx1;
      if ((idx1 & half) == 0u) {
        w1Re = cRe1 + (pRe1 * wr1 - pIm1 * wi1);
        w1Im = cIm1 + (pRe1 * wi1 + pIm1 * wr1);
      } else {
        w1Re = pRe1 - (cRe1 * wr1 - cIm1 * wi1);
        w1Im = pIm1 - (cRe1 * wi1 + cIm1 * wr1);
      }
    } else {
      let k = lid & (half - 1u);
      let block = lid >> stage;
      let i0 = (block << (stage + 1u)) + k;
      let i1 = i0 + half;
      let ang = -6.28318530718 * f32(k) / f32(step);
      let wr = cos(ang);
      let wi = sin(ang);
      let aRe = sharedRe[i0];
      let aIm = sharedIm[i0];
      let bRe = sharedRe[i1];
      let bIm = sharedIm[i1];
      let tr = bRe * wr - bIm * wi;
      let ti = bRe * wi + bIm * wr;
      w0Idx = i0;
      w0Re = aRe + tr;
      w0Im = aIm + ti;
      w1Idx = i1;
      w1Re = aRe - tr;
      w1Im = aIm - ti;
    }
    workgroupBarrier();
    sharedRe[w0Idx] = w0Re;
    sharedIm[w0Idx] = w0Im;
    sharedRe[w1Idx] = w1Re;
    sharedIm[w1Idx] = w1Im;
    workgroupBarrier();
  }`
    : /* wgsl */ `
  // Portable workgroup shared-memory 9-stage 512-pt Cooley-Tukey FFT (256 threads = all 256 butterflies/stage)
  for (var stage: u32 = 0u; stage < 9u; stage = stage + 1u) {
    let half = 1u << stage;
    let step = half << 1u;
    let k = lid & (half - 1u);
    let block = lid >> stage;
    let i0 = (block << (stage + 1u)) + k;
    let i1 = i0 + half;
    let ang = -6.28318530718 * f32(k) / f32(step);
    let wr = cos(ang);
    let wi = sin(ang);
    let aRe = sharedRe[i0];
    let aIm = sharedIm[i0];
    let bRe = sharedRe[i1];
    let bIm = sharedIm[i1];
    let tr = bRe * wr - bIm * wi;
    let ti = bRe * wi + bIm * wr;
    workgroupBarrier();
    sharedRe[i0] = aRe + tr;
    sharedIm[i0] = aIm + ti;
    sharedRe[i1] = aRe - tr;
    sharedIm[i1] = aIm - ti;
    workgroupBarrier();
  }`;

  const sgBuiltin = useSubgroups ? ', @builtin(subgroup_size) sgSize: u32' : '';

  return `${header}
struct StftParams {
  sampleCount: u32,
  frames: u32,
  bins: u32,
  sampleRate: f32,
  minHz: f32,
  maxHz: f32,
  minDb: f32,
  maxDb: f32,
};

@group(0) @binding(0) var<uniform> p: StftParams;
@group(0) @binding(1) var<storage, read> pcm: array<f32>;
@group(0) @binding(2) var outTex: texture_storage_2d<rgba8unorm, write>;

var<workgroup> sharedRe: array<f32, 512>;
var<workgroup> sharedIm: array<f32, 512>;

fn bitReverse9(x: u32) -> u32 {
  var v = x;
  var r: u32 = 0u;
  for (var b: u32 = 0u; b < 9u; b = b + 1u) {
    r = (r << 1u) | (v & 1u);
    v = v >> 1u;
  }
  return r;
}

@compute @workgroup_size(256, 1, 1)
fn stftMain(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) tid: vec3<u32>${sgBuiltin}
) {
  let frameIdx = wid.x;
  if (frameIdx >= p.frames) { return; }

  let maxStart = select(0u, p.sampleCount - 512u, p.sampleCount > 512u);
  let frameStart = select(0u, u32(f32(frameIdx) * f32(maxStart) / max(1.0, f32(p.frames - 1u))), p.frames > 1u);

  // Load 2 samples per thread (512 total) with periodic Hann window into bit-reversed order
  for (var passIdx: u32 = 0u; passIdx < 2u; passIdx = passIdx + 1u) {
    let i = tid.x + passIdx * 256u;
    let sIdx = frameStart + i;
    let sample = select(0.0, pcm[sIdx], sIdx < p.sampleCount);
    let win = 0.5 * (1.0 - cos(6.28318530718 * f32(i) / 511.0));
    let rev = bitReverse9(i);
    sharedRe[rev] = sample * win;
    sharedIm[rev] = 0.0;
  }
  workgroupBarrier();

  let lid = tid.x;
${stageLoop}

  // Write unified log-frequency bins [HZ_MIN .. HZ_MAX] to rgba8unorm storage texture
  if (tid.x < p.bins) {
    let b = tid.x;
    let logRatio = log(max(p.minHz + 1.0, p.maxHz) / max(1.0, p.minHz));
    let f0 = p.minHz * exp((f32(b) / f32(p.bins)) * logRatio);
    let f1 = p.minHz * exp((f32(b + 1u) / f32(p.bins)) * logRatio);
    let k0 = clamp(u32(floor(f0 * 512.0 / p.sampleRate)), 1u, 255u);
    let k1 = clamp(u32(ceil(f1 * 512.0 / p.sampleRate)), k0 + 1u, 256u);
    var peakMag: f32 = 0.0;
    for (var k: u32 = k0; k < k1; k = k + 1u) {
      let mag = length(vec2<f32>(sharedRe[k], sharedIm[k])) * (2.0 / 512.0);
      peakMag = max(peakMag, mag);
    }
    let db = 20.0 * log(max(1e-5, peakMag)) / log(10.0);
    let norm = clamp((db - p.minDb) / max(1.0, p.maxDb - p.minDb), 0.0, 1.0);
    textureStore(outTex, vec2<i32>(i32(frameIdx), i32(b)), vec4<f32>(norm, norm, norm, 1.0));
  }
}
`;
}

const SPEC_WGSL = /* wgsl */ `
struct SpecUniforms {
  windowStart: f32,
  windowEnd: f32,
  alpha: f32,
  _pad: f32,
};

@group(0) @binding(0) var<uniform> u: SpecUniforms;
@group(0) @binding(1) var magSampler: sampler;
@group(0) @binding(2) var magTex: texture_2d<f32>;
@group(0) @binding(3) var lutTex: texture_2d<f32>;

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vsMain(@builtin(vertex_index) vid: u32) -> VsOut {
  var positions = array<vec2<f32>, 4>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>( 1.0, -1.0),
    vec2<f32>(-1.0,  1.0),
    vec2<f32>( 1.0,  1.0)
  );
  let p = positions[vid];
  var out: VsOut;
  out.pos = vec4<f32>(p, 0.0, 1.0);
  // UV.y = 0 at bottom (low freq), UV.y = 1 at top (high freq)
  out.uv = vec2<f32>(p.x * 0.5 + 0.5, p.y * 0.5 + 0.5);
  return out;
}

@fragment
fn fsMain(in: VsOut) -> @location(0) vec4<f32> {
  let uCoord = mix(u.windowStart, u.windowEnd, in.uv.x);
  let mag = textureSample(magTex, magSampler, vec2<f32>(uCoord, in.uv.y)).r;
  let col = textureSample(lutTex, magSampler, vec2<f32>(mag, 0.5)).rgb;
  return vec4<f32>(col * u.alpha, u.alpha);
}
`;

const WAVE_WGSL = /* wgsl */ `
struct WaveUniforms {
  color: vec4<f32>,
};

@group(0) @binding(0) var<uniform> u: WaveUniforms;

@vertex
fn vsMain(@location(0) pos: vec2<f32>) -> @builtin(position) vec4<f32> {
  return vec4<f32>(pos, 0.0, 1.0);
}

@fragment
fn fsMain() -> @location(0) vec4<f32> {
  return vec4<f32>(u.color.rgb * u.color.a, u.color.a);
}
`;

export function parseColorRgba(color: string): [number, number, number, number] {
  return parseCssColorRgba(color);
}

function getNavigatorGpu(override?: WebGpuNavigatorApi | null): WebGpuNavigatorApi | null {
  if (override !== undefined) return override;
  if (typeof navigator === 'undefined') return null;
  const gpu = (navigator as unknown as { gpu?: WebGpuNavigatorApi }).gpu;
  return gpu && typeof gpu.requestAdapter === 'function' ? gpu : null;
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

export interface GpuWaveRendererOptions {
  /** Optional injected WebGPU API (useful for testing device loss & error scopes). */
  gpuApi?: WebGpuNavigatorApi | null;
  /** Disable WebGL2 in fallback chain (force Canvas2D fallback). */
  allowWebGl2Fallback?: boolean;
  /** Called whenever active backend switches (e.g., webgpu -> webgl2/canvas2d). */
  onBackendChange?: (backend: ActiveRenderBackend, reason?: string) => void;
}

/**
 * 120 Hz WebGPU Stage Renderer for multi-resolution Waveform pyramids + STFT Spectrogram textures.
 *
 * Strictly follows Modern Web Guidance (`large-scene-rendering`):
 *  - Minimal adapter & device request (`requiredFeatures: []`, `requiredLimits: {}`)
 *  - Creates pipelines & buffers BEFORE `canvas.getContext('webgpu')`
 *  - Wraps allocations and `queue.submit()` in `validation` + `out-of-memory` error scopes
 *  - Listens to `uncapturederror` and `device.lost`, transparently falling back to `gl.ts`
 *  - Pauses offscreen loop via `contentvisibilityautostatechange` and respects `prefers-reduced-motion`
 */
export class GpuWaveRenderer {
  private readonly canvas: HTMLCanvasElement;
  private readonly opts: GpuWaveRendererOptions;
  private activeBackend: ActiveRenderBackend = 'canvas2d';
  private device: WebGpuDevice | null = null;
  private context: WebGpuCanvasContext | null = null;
  private format = 'bgra8unorm';
  private specPipeline: WebGpuRenderPipeline | null = null;
  private wavePipeline: WebGpuRenderPipeline | null = null;
  private stftComputePipeline: WebGpuComputePipeline | null = null;
  private stftParamsBuf: WebGpuBuffer | null = null;
  private stftPcmBuf: WebGpuBuffer | null = null;
  private stftPcmCapacity = 0;
  private supportsSubgroups = false;
  private supportsBufferView = false;
  private sampler: WebGpuSampler | null = null;
  private specUniformBuf: WebGpuBuffer | null = null;
  private waveUniformBufs: WebGpuBuffer[] = [];
  private waveBindGroups: WebGpuBindGroup[] = [];
  private waveVertexBuf: WebGpuBuffer | null = null;
  private waveVertexCapacity = 0;
  private lutTex: WebGpuTexture | null = null;
  private magTex: WebGpuTexture | null = null;
  private magTexW = 0;
  private magTexH = 0;
  private magTexIsStorage = false;
  private registeredWebGpuSpec = false;
  private uploadedSpecId: string | null = null;
  private specBindGroup: WebGpuBindGroup | null = null;
  private glFallback: GlWaveRenderer | null = null;
  private fallbackCanvas: HTMLCanvasElement | null = null;
  private webgpuAcquiredOnCanvas = false;
  private degraded = false;
  private disposed = false;
  private initPromise: Promise<ActiveRenderBackend> | null = null;
  private pendingFrame: GlRenderFrame | null = null;
  private rafId: number | null = null;
  private rendering = false;
  private dirty = false;
  private pausedByVisibility = false;
  private vertexScratch = new Float32Array(0);
  private negRmsLScratch = new Float32Array(0);
  private negRmsRScratch = new Float32Array(0);
  private readonly onUncapturedErrorBound: (ev: WebGpuUncapturedErrorEvent) => void;
  private readonly onContentVisibilityBound: (ev: Event) => void;

  constructor(canvas: HTMLCanvasElement, opts: GpuWaveRendererOptions = {}) {
    this.canvas = canvas;
    this.opts = opts;

    this.onUncapturedErrorBound = (ev) => {
      const msg = ev?.error?.message || 'WebGPU uncaptured error';
      this.degradeToFallback(msg);
    };

    this.onContentVisibilityBound = (ev) => {
      const skipped = Boolean((ev as Event & { skipped?: boolean }).skipped);
      this.pausedByVisibility = skipped;
      if (skipped && this.rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(this.rafId);
        this.rafId = null;
      } else if (!skipped && this.pendingFrame && !this.disposed) {
        this.scheduleFrame(this.pendingFrame);
      }
    };

    if (typeof canvas.addEventListener === 'function') {
      canvas.addEventListener('contentvisibilityautostatechange', this.onContentVisibilityBound);
    }
  }

  public get backend(): ActiveRenderBackend {
    return this.activeBackend;
  }

  public get isPaused(): boolean {
    return this.pausedByVisibility;
  }

  public get isReducedMotion(): boolean {
    return prefersReducedMotion();
  }

  public get hasComputeStft(): boolean {
    return this.stftComputePipeline !== null;
  }

  public get hasSubgroups(): boolean {
    return this.supportsSubgroups;
  }

  /**
   * Initializes WebGPU pipelines & buffers BEFORE acquiring `canvas.getContext('webgpu')`.
   * On any unavailability or error scope failure, transparently activates `gl.ts` fallback.
   */
  public init(): Promise<ActiveRenderBackend> {
    if (this.initPromise) return this.initPromise;
    this.initPromise = this.initInternal();
    return this.initPromise;
  }

  private async initInternal(): Promise<ActiveRenderBackend> {
    if (this.disposed) return this.activeBackend;
    const gpu = getNavigatorGpu(this.opts.gpuApi);
    if (!gpu) {
      return this.activateFallback('WebGPU unavailable');
    }

    try {
      const adapter = await gpu.requestAdapter({ powerPreference: 'high-performance' });
      if (!adapter || this.disposed) {
        return this.activateFallback('No WebGPU adapter');
      }

      // Feature-detect optional hardware `subgroups` without breaking minimal GPUs
      const wantSubgroups = Boolean(adapter.features?.has('subgroups'));
      let device: WebGpuDevice | null = null;
      if (wantSubgroups) {
        try {
          device = await adapter.requestDevice({
            requiredFeatures: ['subgroups'],
            requiredLimits: {},
          });
        } catch {
          device = null;
        }
      }
      if (!device) {
        device = await adapter.requestDevice({
          requiredFeatures: [],
          requiredLimits: {},
        });
      }
      if (!device || this.disposed) {
        if (device) {
          try {
            device.destroy();
          } catch (err) {
            console.warn('[gpu] Failed to destroy WebGPU device:', err);
          }
        }
        return this.activateFallback('WebGPU device request returned null');
      }

      this.supportsSubgroups = Boolean(device.features?.has('subgroups'));
      const wgslFeats = (gpu as unknown as { wgslLanguageFeatures?: { has?: (f: string) => boolean } })
        .wgslLanguageFeatures;
      this.supportsBufferView = Boolean(wgslFeats?.has?.('buffer_view'));
      this.device = device;
      device.addEventListener('uncapturederror', this.onUncapturedErrorBound);
      void device.lost.then((info) => {
        if (!this.disposed && this.device === device) {
          this.degradeToFallback(info?.message || `WebGPU device lost (${info?.reason || 'unknown'})`);
        }
      });

      this.format = typeof gpu.getPreferredCanvasFormat === 'function' ? gpu.getPreferredCanvasFormat() : 'bgra8unorm';

      // Create ALL shaders, pipelines, buffers, and LUT texture inside error scopes BEFORE canvas.getContext('webgpu')!
      device.pushErrorScope('out-of-memory');
      device.pushErrorScope('validation');

      const specMod = device.createShaderModule({ label: 'spec-wgsl', code: SPEC_WGSL });
      const waveMod = device.createShaderModule({ label: 'wave-wgsl', code: WAVE_WGSL });

      const blendState = {
        color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
        alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
      };

      const specPipeline = device.createRenderPipeline({
        label: 'spec-pipeline',
        layout: 'auto',
        vertex: { module: specMod, entryPoint: 'vsMain' },
        fragment: {
          module: specMod,
          entryPoint: 'fsMain',
          targets: [{ format: this.format, blend: blendState }],
        },
        primitive: { topology: 'triangle-strip' },
      });

      const wavePipeline = device.createRenderPipeline({
        label: 'wave-pipeline',
        layout: 'auto',
        vertex: {
          module: waveMod,
          entryPoint: 'vsMain',
          buffers: [
            {
              arrayStride: 8,
              attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x2' }],
            },
          ],
        },
        fragment: {
          module: waveMod,
          entryPoint: 'fsMain',
          targets: [{ format: this.format, blend: blendState }],
        },
        primitive: { topology: 'triangle-strip' },
      });

      const sampler = device.createSampler({
        magFilter: 'linear',
        minFilter: 'linear',
        addressModeU: 'clamp-to-edge',
        addressModeV: 'clamp-to-edge',
      });

      const specUniformBuf = device.createBuffer({
        label: 'spec-uniforms',
        size: 16,
        usage: GPU_BUF_UNIFORM | GPU_BUF_COPY_DST,
      });

      // 4 dedicated uniform slots (Peak L, RMS L, Peak R, RMS R) so stereo-split + RMS draw without clobbering
      const waveUniformBufs: WebGpuBuffer[] = [];
      const waveBindGroups: WebGpuBindGroup[] = [];
      for (let slot = 0; slot < 4; slot++) {
        const uBuf = device.createBuffer({
          label: `wave-uniforms-${slot}`,
          size: 16,
          usage: GPU_BUF_UNIFORM | GPU_BUF_COPY_DST,
        });
        waveUniformBufs.push(uBuf);
        waveBindGroups.push(
          device.createBindGroup({
            layout: wavePipeline.getBindGroupLayout(0),
            entries: [{ binding: 0, resource: { buffer: uBuf } }],
          }),
        );
      }

      const initialVertexCapacity = 4 * 1024 * 16; // up to 4 strips * 1024 cols * 2 verts * 8 bytes
      const waveVertexBuf = device.createBuffer({
        label: 'wave-vertices',
        size: initialVertexCapacity,
        usage: GPU_BUF_VERTEX | GPU_BUF_COPY_DST,
      });

      const lutTex = device.createTexture({
        label: 'spec-lut',
        size: [256, 1, 1],
        format: 'rgba8unorm',
        usage: GPU_TEX_TEXTURE_BINDING | GPU_TEX_COPY_DST,
      });
      device.queue.writeTexture(
        { texture: lutTex },
        SPECTROGRAM_LUT,
        { bytesPerRow: 256 * 4, rowsPerImage: 1 },
        [256, 1, 1],
      );

      // Default 1x1 magnitude texture so spectrogram bind group is valid immediately
      const magTex = device.createTexture({
        label: 'spec-mag-init',
        size: [1, 1, 1],
        format: 'r8unorm',
        usage: GPU_TEX_TEXTURE_BINDING | GPU_TEX_COPY_DST,
      });

      const specBindGroup = device.createBindGroup({
        layout: specPipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: specUniformBuf } },
          { binding: 1, resource: sampler },
          { binding: 2, resource: magTex.createView() },
          { binding: 3, resource: lutTex.createView() },
        ],
      });

      // Assign created GPU handles immediately so early-return / catch `releaseGpuResources()` never leaks them.
      this.specPipeline = specPipeline;
      this.wavePipeline = wavePipeline;
      this.sampler = sampler;
      this.specUniformBuf = specUniformBuf;
      this.waveUniformBufs = waveUniformBufs;
      this.waveBindGroups = waveBindGroups;
      this.waveVertexBuf = waveVertexBuf;
      this.waveVertexCapacity = initialVertexCapacity;
      this.lutTex = lutTex;
      this.magTex = magTex;
      this.magTexW = 1;
      this.magTexH = 1;
      this.magTexIsStorage = false;
      this.specBindGroup = specBindGroup;

      const valErr = await device.popErrorScope();
      const oomErr = await device.popErrorScope();
      if (valErr || oomErr || this.disposed) {
        this.releaseGpuResources();
        return this.activateFallback(valErr?.message || oomErr?.message || 'WebGPU pipeline validation failed');
      }

      // Optional 120 Hz WebGPU Compute STFT pipeline (in its own isolated error scope so failure never degrades rendering)
      let stftComputePipeline: WebGpuComputePipeline | null = null;
      let stftParamsBuf: WebGpuBuffer | null = null;
      if (typeof device.createComputePipeline === 'function') {
        const tryBuildCompute = async (useSubgroups: boolean): Promise<WebGpuComputePipeline | null> => {
          device.pushErrorScope('validation');
          try {
            const mod = device.createShaderModule({
              label: useSubgroups ? 'spec-compute-subgroups' : 'spec-compute-std',
              code: buildSpecComputeWgsl(useSubgroups),
            });
            const pipe = device.createComputePipeline!({
              label: 'spec-compute-pipeline',
              layout: 'auto',
              compute: { module: mod, entryPoint: 'stftMain' },
            });
            const err = await device.popErrorScope();
            return err ? null : pipe;
          } catch {
            await device.popErrorScope().catch(() => null);
            return null;
          }
        };
        if (this.supportsSubgroups) {
          stftComputePipeline = await tryBuildCompute(true);
        }
        if (!stftComputePipeline) {
          this.supportsSubgroups = false;
          stftComputePipeline = await tryBuildCompute(false);
        }
        if (stftComputePipeline) {
          stftParamsBuf = device.createBuffer({
            label: 'stft-params',
            size: 32,
            usage: GPU_BUF_UNIFORM | GPU_BUF_COPY_DST,
          });
        }
      }
      this.stftComputePipeline = stftComputePipeline;
      this.stftParamsBuf = stftParamsBuf;

      // ONLY NOW acquire and configure the WebGPU canvas context!
      const ctx = this.canvas.getContext('webgpu') as unknown as WebGpuCanvasContext | null;
      if (!ctx || typeof ctx.configure !== 'function') {
        this.releaseGpuResources();
        return this.activateFallback('canvas.getContext("webgpu") returned null');
      }

      ctx.configure({
        device,
        format: this.format,
        alphaMode: 'premultiplied',
      });

      this.webgpuAcquiredOnCanvas = true;
      this.context = ctx;
      if (stftComputePipeline && !this.registeredWebGpuSpec) {
        this.registeredWebGpuSpec = true;
        registerWebGpuSpectrogram(true);
      }
      this.activeBackend = 'webgpu';
      this.opts.onBackendChange?.('webgpu');
      return 'webgpu';
    } catch (err) {
      this.releaseGpuResources();
      return this.activateFallback(err instanceof Error ? err.message : 'WebGPU initialization failed');
    }
  }

  private activateFallback(reason: string): ActiveRenderBackend {
    this.degraded = true;
    const targetCanvas = this.resolveFallbackCanvas();
    if (!this.glFallback && targetCanvas) {
      this.glFallback = new GlWaveRenderer(targetCanvas, this.opts.allowWebGl2Fallback !== false);
    }
    this.activeBackend = this.glFallback ? this.glFallback.backend : 'canvas2d';
    this.opts.onBackendChange?.(this.activeBackend, reason);
    return this.activeBackend;
  }

  private resolveFallbackCanvas(): HTMLCanvasElement {
    if (!this.webgpuAcquiredOnCanvas) return this.canvas;
    if (this.fallbackCanvas) return this.fallbackCanvas;
    if (typeof document !== 'undefined' && this.canvas.parentElement) {
      const replacement = document.createElement('canvas');
      replacement.className = this.canvas.className;
      replacement.style.cssText = this.canvas.style.cssText;
      replacement.width = this.canvas.width;
      replacement.height = this.canvas.height;
      this.canvas.style.display = 'none';
      this.canvas.parentElement.insertBefore(replacement, this.canvas.nextSibling);
      this.fallbackCanvas = replacement;
      return replacement;
    }
    return this.canvas;
  }

  private degradeToFallback(reason: string): void {
    if (this.disposed) return;
    this.releaseGpuResources();
    this.activateFallback(reason);
    if (this.pendingFrame) {
      this.renderSyncFallback(this.pendingFrame);
    }
  }

  /**
   * Computes a real 512-pt Hann-windowed log-frequency STFT (20 Hz..20 kHz) directly on the GPU
   * into a `rgba8unorm` storage texture at 120 Hz with zero CPU readback.
   */
  public computeSpectrogramGpu(
    id: string,
    samples: Float32Array,
    sampleRate = 48000,
    opts?: { frames?: number; bins?: number },
  ): boolean {
    const device = this.device;
    if (
      this.degraded ||
      !device ||
      !this.stftComputePipeline ||
      !this.stftParamsBuf ||
      !this.specPipeline ||
      !this.specUniformBuf ||
      !this.sampler ||
      !this.lutTex ||
      samples.length < 64
    ) {
      return false;
    }

    const frames = Math.max(16, Math.min(1024, Math.round(opts?.frames ?? 256)));
    const bins = Math.max(16, Math.min(256, Math.round(opts?.bins ?? 128)));
    if (this.uploadedSpecId === id && this.magTexIsStorage && this.magTexW === frames && this.magTexH === bins) {
      return true;
    }

    const pcmBytes = Math.ceil((samples.byteLength || 4) / 4) * 4;
    if (!this.stftPcmBuf || this.stftPcmCapacity < pcmBytes) {
      this.stftPcmBuf?.destroy();
      this.stftPcmCapacity = Math.max(pcmBytes, 4096);
      this.stftPcmBuf = device.createBuffer({
        label: 'stft-pcm',
        size: this.stftPcmCapacity,
        usage: GPU_BUF_STORAGE | GPU_BUF_COPY_DST,
      });
    }
    device.queue.writeBuffer(this.stftPcmBuf, 0, samples);

    const sr = Number.isFinite(sampleRate) && sampleRate > 1000 ? sampleRate : 48000;
    const paramsBuf = new ArrayBuffer(32);
    const u32 = new Uint32Array(paramsBuf);
    const f32 = new Float32Array(paramsBuf);
    u32[0] = samples.length >>> 0;
    u32[1] = frames >>> 0;
    u32[2] = bins >>> 0;
    f32[3] = sr;
    f32[4] = HZ_MIN;
    f32[5] = Math.min(sr * 0.5, HZ_MAX);
    f32[6] = SPECTROGRAM_MIN_DB;
    f32[7] = SPECTROGRAM_MAX_DB;
    device.queue.writeBuffer(this.stftParamsBuf, 0, paramsBuf);

    if (!this.magTex || !this.magTexIsStorage || this.magTexW !== frames || this.magTexH !== bins) {
      this.magTex?.destroy();
      this.magTex = device.createTexture({
        label: 'spec-mag-storage',
        size: [frames, bins, 1],
        format: 'rgba8unorm',
        usage: GPU_TEX_STORAGE_BINDING | GPU_TEX_TEXTURE_BINDING | GPU_TEX_COPY_DST,
      });
      this.magTexW = frames;
      this.magTexH = bins;
      this.magTexIsStorage = true;
      this.specBindGroup = device.createBindGroup({
        layout: this.specPipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: this.specUniformBuf } },
          { binding: 1, resource: this.sampler },
          { binding: 2, resource: this.magTex.createView() },
          { binding: 3, resource: this.lutTex.createView() },
        ],
      });
    }

    const encoder = device.createCommandEncoder({ label: 'daw-stft-compute' });
    if (typeof encoder.beginComputePass !== 'function') return false;
    const computeBindGroup = device.createBindGroup({
      layout: this.stftComputePipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.stftParamsBuf } },
        { binding: 1, resource: { buffer: this.stftPcmBuf } },
        { binding: 2, resource: this.magTex.createView() },
      ],
    });
    const pass = encoder.beginComputePass({ label: 'stft-pass' });
    pass.setPipeline(this.stftComputePipeline);
    pass.setBindGroup(0, computeBindGroup);
    pass.dispatchWorkgroups(frames, 1, 1);
    pass.end();
    device.queue.submit([encoder.finish()]);
    this.uploadedSpecId = id;
    return true;
  }

  public get bufferViewEnabled(): boolean {
    return this.supportsBufferView;
  }

  private uploadSpectrogramGpu(spec: SpectrogramData): void {
    const device = this.device;
    if (!device || !this.specPipeline || !this.specUniformBuf || !this.sampler || !this.lutTex) return;
    if (
      this.uploadedSpecId === spec.id &&
      !this.magTexIsStorage &&
      this.magTex &&
      this.magTexW === spec.frames &&
      this.magTexH === spec.bins
    ) {
      return;
    }

    const w = Math.max(1, spec.frames);
    const h = Math.max(1, spec.bins);
    // WebGPU writeTexture requires bytesPerRow to be a multiple of 256
    const bytesPerRow = Math.ceil(w / 256) * 256;
    const padded = new Uint8Array(bytesPerRow * h);
    for (let b = 0; b < h; b++) {
      const dstRow = b * bytesPerRow;
      for (let f = 0; f < w; f++) {
        padded[dstRow + f] = spec.magnitudes[f * h + b];
      }
    }

    if (!this.magTex || this.magTexIsStorage || this.magTexW !== w || this.magTexH !== h) {
      this.magTex?.destroy();
      this.magTex = device.createTexture({
        label: 'spec-mag',
        size: [w, h, 1],
        format: 'r8unorm',
        usage: GPU_TEX_TEXTURE_BINDING | GPU_TEX_COPY_DST,
      });
      this.magTexW = w;
      this.magTexH = h;
      this.magTexIsStorage = false;
      this.specBindGroup = device.createBindGroup({
        layout: this.specPipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: this.specUniformBuf } },
          { binding: 1, resource: this.sampler },
          { binding: 2, resource: this.magTex.createView() },
          { binding: 3, resource: this.lutTex.createView() },
        ],
      });
    }

    device.queue.writeTexture(
      { texture: this.magTex },
      padded,
      { bytesPerRow, rowsPerImage: h },
      [w, h, 1],
    );
    this.uploadedSpecId = spec.id;
  }

  private fillWaveVerticesAt(
    floatOffset: number,
    mins: Float32Array,
    maxs: Float32Array,
    startFrac: number,
    endFrac: number,
    yCenterNdc: number,
    yHalfNdc: number,
  ): number {
    const totalBins = mins.length;
    if (totalBins === 0) return 0;
    const startBin = Math.max(0, Math.floor(startFrac * totalBins));
    const endBin = Math.min(totalBins, Math.ceil(endFrac * totalBins));
    const visibleBins = Math.max(1, endBin - startBin);
    const cols = Math.min(1024, Math.max(2, visibleBins));
    const floatsNeeded = floatOffset + cols * 4;
    if (this.vertexScratch.length < floatsNeeded) {
      const grown = new Float32Array(Math.max(floatsNeeded, this.vertexScratch.length * 2));
      if (floatOffset > 0) grown.set(this.vertexScratch.subarray(0, floatOffset), 0);
      this.vertexScratch = grown;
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
      const idx = floatOffset + c * 4;
      this.vertexScratch[idx] = x;
      this.vertexScratch[idx + 1] = yCenterNdc + Math.min(1, mx) * yHalfNdc;
      this.vertexScratch[idx + 2] = x;
      this.vertexScratch[idx + 3] = yCenterNdc + Math.max(-1, mn) * yHalfNdc;
    }
    return cols * 2;
  }

  private renderSyncFallback(frame: GlRenderFrame): ActiveRenderBackend {
    const targetCanvas = this.resolveFallbackCanvas();
    if (!this.glFallback) {
      this.glFallback = new GlWaveRenderer(targetCanvas, this.opts.allowWebGl2Fallback !== false);
    }
    const used = this.glFallback.render(frame);
    if (!used) {
      renderWaveCanvas2D(targetCanvas, frame);
      this.activeBackend = 'canvas2d';
      return 'canvas2d';
    }
    this.activeBackend = used;
    return used;
  }

  /**
   * Renders one frame immediately via WebGPU (zero per-frame popErrorScope stall —
   * runtime faults handled via `uncapturederror` & `device.lost`) or transparently
   * via WebGL2/Canvas2D fallback. Never throws.
   */
  public async render(frame: GlRenderFrame): Promise<ActiveRenderBackend> {
    if (this.disposed) return this.activeBackend;
    this.pendingFrame = frame;
    if (this.pausedByVisibility) return this.activeBackend;

    if (this.rendering) {
      this.dirty = true;
      return this.activeBackend;
    }
    this.rendering = true;

    try {
      if (!this.initPromise && !this.degraded) {
        await this.init();
      }

      const device = this.device;
      const context = this.context;
      if (
        this.degraded ||
        !device ||
        !context ||
        !this.specPipeline ||
        !this.wavePipeline ||
        !this.specUniformBuf ||
        this.waveUniformBufs.length < 4 ||
        this.waveBindGroups.length < 4 ||
        !this.waveVertexBuf
      ) {
        return this.renderSyncFallback(frame);
      }

      try {
        const dpr = typeof window !== 'undefined' ? Math.max(1, window.devicePixelRatio || 1) : 1;
        const cssW = Math.max(1, this.canvas.clientWidth || this.canvas.width / dpr || 1);
        const cssH = Math.max(1, this.canvas.clientHeight || this.canvas.height / dpr || 1);
        const targetW = Math.round(cssW * dpr);
        const targetH = Math.round(cssH * dpr);
        if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
          this.canvas.width = targetW;
          this.canvas.height = targetH;
        }

        const hasSpec = Boolean(frame.spectrogram) || this.magTexIsStorage;
        const drawSpec = (frame.spectralMode === 'spec' || frame.spectralMode === 'blend') && hasSpec;
        if (drawSpec) {
          const gpuSpecOwnsTexture =
            this.magTexIsStorage && (!frame.spectrogram || this.uploadedSpecId === frame.spectrogram.id);
          if (frame.spectrogram && !gpuSpecOwnsTexture) {
            this.uploadSpectrogramGpu(frame.spectrogram);
          }
          const specAlpha = frame.spectralMode === 'spec' ? 0.96 : 0.72;
          device.queue.writeBuffer(
            this.specUniformBuf,
            0,
            new Float32Array([frame.startFrac, frame.endFrac, specAlpha, 0]),
          );
        }

        // Prepare stereo-split & inner RMS waveform strips (zero uniform clobbering!)
        interface WaveStripDraw {
          slot: number;
          byteOffset: number;
          byteLen: number;
          vertCount: number;
        }
        const stripDraws: WaveStripDraw[] = [];
        let totalFloats = 0;

        if (frame.lod) {
          const waveAlpha = frame.spectralMode === 'spec' ? 0.22 : frame.spectralMode === 'blend' ? 0.78 : 0.94;
          const pkCol = parseColorRgba(frame.color);
          pkCol[3] *= waveAlpha;
          const rmsCol = parseColorRgba(frame.rmsColor);
          rmsCol[3] *= waveAlpha;

          const rmsLLen = frame.lod.rmsL.length;
          if (this.negRmsLScratch.length < rmsLLen) {
            this.negRmsLScratch = new Float32Array(rmsLLen);
          }
          const negRmsL = this.negRmsLScratch.subarray(0, rmsLLen);
          for (let i = 0; i < rmsLLen; i++) negRmsL[i] = -frame.lod.rmsL[i];

          const queueStrip = (
            slot: number,
            col: [number, number, number, number],
            mins: Float32Array,
            maxs: Float32Array,
            yCenter: number,
            yHalf: number,
          ) => {
            const verts = this.fillWaveVerticesAt(
              totalFloats,
              mins,
              maxs,
              frame.startFrac,
              frame.endFrac,
              yCenter,
              yHalf,
            );
            if (verts >= 4) {
              device.queue.writeBuffer(this.waveUniformBufs[slot], 0, new Float32Array(col));
              stripDraws.push({
                slot,
                byteOffset: totalFloats * 4,
                byteLen: verts * 8,
                vertCount: verts,
              });
              totalFloats += verts * 2;
            }
          };

          const split = frame.stereoSplit && Boolean(frame.lod.minsR && frame.lod.maxsR && frame.lod.rmsR);
          if (split && frame.spectralMode !== 'spec') {
            queueStrip(0, pkCol, frame.lod.minsL, frame.lod.maxsL, 0.5, 0.44);
            queueStrip(1, rmsCol, negRmsL, frame.lod.rmsL, 0.5, 0.37);
            const rmsRLen = frame.lod.rmsR!.length;
            if (this.negRmsRScratch.length < rmsRLen) {
              this.negRmsRScratch = new Float32Array(rmsRLen);
            }
            const negRmsR = this.negRmsRScratch.subarray(0, rmsRLen);
            for (let i = 0; i < rmsRLen; i++) negRmsR[i] = -frame.lod.rmsR![i];
            queueStrip(2, pkCol, frame.lod.minsR!, frame.lod.maxsR!, -0.5, 0.44);
            queueStrip(3, rmsCol, negRmsR, frame.lod.rmsR!, -0.5, 0.37);
          } else {
            queueStrip(0, pkCol, frame.lod.minsL, frame.lod.maxsL, 0.0, 0.88);
            queueStrip(1, rmsCol, negRmsL, frame.lod.rmsL, 0.0, 0.74);
          }

          if (totalFloats > 0) {
            const totalBytes = totalFloats * 4;
            if (totalBytes > this.waveVertexCapacity) {
              this.waveVertexBuf.destroy();
              this.waveVertexCapacity = Math.max(totalBytes, this.waveVertexCapacity * 2);
              this.waveVertexBuf = device.createBuffer({
                label: 'wave-vertices',
                size: this.waveVertexCapacity,
                usage: GPU_BUF_VERTEX | GPU_BUF_COPY_DST,
              });
            }
            device.queue.writeBuffer(this.waveVertexBuf, 0, this.vertexScratch.subarray(0, totalFloats));
          }
        }

        const bg = parseColorRgba(frame.background || readThemePalette().surface0);
        const textureView = context.getCurrentTexture().createView();
        const encoder = device.createCommandEncoder({ label: 'daw-stage-frame' });

        const pass = encoder.beginRenderPass({
          colorAttachments: [
            {
              view: textureView,
              loadOp: 'clear',
              storeOp: 'store',
              clearValue: { r: bg[0], g: bg[1], b: bg[2], a: bg[3] },
            },
          ],
        });

        if (drawSpec && this.specBindGroup) {
          pass.setPipeline(this.specPipeline);
          pass.setBindGroup(0, this.specBindGroup);
          pass.draw(4);
        }

        if (stripDraws.length > 0) {
          pass.setPipeline(this.wavePipeline);
          for (const d of stripDraws) {
            pass.setBindGroup(0, this.waveBindGroups[d.slot]);
            pass.setVertexBuffer(0, this.waveVertexBuf, d.byteOffset, d.byteLen);
            pass.draw(d.vertCount);
          }
        }

        pass.end();
        device.queue.submit([encoder.finish()]);

        this.activeBackend = 'webgpu';
        return 'webgpu';
      } catch (err) {
        this.degradeToFallback(err instanceof Error ? err.message : 'WebGPU render exception');
        return this.activeBackend;
      }
    } finally {
      this.rendering = false;
      if (this.dirty && this.pendingFrame && !this.disposed && !this.pausedByVisibility) {
        this.dirty = false;
        this.scheduleFrame(this.pendingFrame);
      }
    }
  }

  /**
   * Dirty-flagged 120 Hz frame scheduler with re-entrancy guard — coalesces multiple updates
   * per vsync and pauses cleanly when offscreen (`contentvisibilityautostatechange`).
   */
  public scheduleFrame(frame: GlRenderFrame): void {
    this.pendingFrame = frame;
    if (this.disposed || this.pausedByVisibility) return;
    if (this.rendering) {
      this.dirty = true;
      return;
    }
    if (typeof requestAnimationFrame !== 'function') {
      void this.render(frame);
      return;
    }
    if (this.rafId !== null) return;
    this.rafId = requestAnimationFrame(() => {
      this.rafId = null;
      if (this.pendingFrame && !this.disposed && !this.pausedByVisibility) {
        void this.render(this.pendingFrame);
      }
    });
  }

  private releaseGpuResources(): void {
    this.specUniformBuf?.destroy();
    for (const buf of this.waveUniformBufs) buf.destroy();
    this.waveVertexBuf?.destroy();
    this.stftParamsBuf?.destroy();
    this.stftPcmBuf?.destroy();
    this.lutTex?.destroy();
    this.magTex?.destroy();
    if (this.registeredWebGpuSpec) {
      this.registeredWebGpuSpec = false;
      registerWebGpuSpectrogram(false);
    }
    const dev = this.device;
    if (dev) {
      try {
        dev.removeEventListener('uncapturederror', this.onUncapturedErrorBound);
      } catch (err) {
        console.warn('[gpu] Failed to remove uncapturederror listener:', err);
      }
    }
    this.specUniformBuf = null;
    this.waveUniformBufs = [];
    this.waveBindGroups = [];
    this.waveVertexBuf = null;
    this.stftComputePipeline = null;
    this.stftParamsBuf = null;
    this.stftPcmBuf = null;
    this.stftPcmCapacity = 0;
    this.lutTex = null;
    this.magTex = null;
    this.magTexIsStorage = false;
    this.specPipeline = null;
    this.wavePipeline = null;
    this.specBindGroup = null;
    this.sampler = null;
    this.uploadedSpecId = null;
    this.context = null;
    this.device = null;
    try {
      dev?.destroy();
    } catch (err) {
      console.warn('[gpu] Failed to destroy WebGPU device:', err);
    }
  }

  public dispose(): void {
    this.disposed = true;
    if (this.rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (typeof this.canvas.removeEventListener === 'function') {
      this.canvas.removeEventListener('contentvisibilityautostatechange', this.onContentVisibilityBound);
    }
    this.releaseGpuResources();
    this.glFallback?.dispose();
    this.glFallback = null;
    if (this.fallbackCanvas && this.fallbackCanvas.parentElement) {
      this.fallbackCanvas.parentElement.removeChild(this.fallbackCanvas);
      this.canvas.style.display = '';
      this.fallbackCanvas = null;
    }
  }
}

export function createWaveRenderer(
  canvas: HTMLCanvasElement,
  opts?: GpuWaveRendererOptions,
): GpuWaveRenderer {
  return new GpuWaveRenderer(canvas, opts);
}

/**
 * WebGPU Compute Shader for parallel STFT Spectral Surgery (`box` / `brush` / `lasso` / `comb` / `heal` masks):
 * applies per-frame per-bin mask gains onto complex STFT bins `[re, im]` in parallel across workgroups,
 * writing both the edited complex spectrum and exact null-sum residual (`orig - edited`) on GPU.
 */
export function buildSpectralSurgeryWgsl(fftSize: 2048 | 4096 = 2048): string {
  const halfBins = (fftSize >> 1) + 1;
  return /* wgsl */ `
struct SurgeryUniforms {
  frameCount: u32,
  halfBins: u32,
  targetGain: f32,
  isHeal: u32,
};

@group(0) @binding(0) var<uniform> cfg: SurgeryUniforms;
@group(0) @binding(1) var<storage, read> inSpec: array<vec2<f32>>;
@group(0) @binding(2) var<storage, read> maskAlpha: array<f32>;
@group(0) @binding(3) var<storage, read_write> outSpec: array<vec2<f32>>;
@group(0) @binding(4) var<storage, read_write> residualSpec: array<vec2<f32>>;

fn avgCleanNeighborMag(anchor: i32, dir: i32, b: u32) -> f32 {
  var sum: f32 = 0.0;
  var cnt: f32 = 0.0;
  for (var step: i32 = 0; step < 3; step = step + 1) {
    let idx = anchor + dir * step;
    if (idx < 0 || idx >= i32(cfg.frameCount)) {
      break;
    }
    let mIdx = u32(idx) * cfg.halfBins + b;
    if (maskAlpha[mIdx] >= 0.05) {
      break;
    }
    sum = sum + length(inSpec[mIdx]);
    cnt = cnt + 1.0;
  }
  if (cnt > 0.0) {
    return sum / cnt;
  }
  return 0.0;
}

@compute @workgroup_size(128, 1, 1)
fn spectralSurgeryMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let b = gid.x;
  let f = gid.y;
  if (b >= cfg.halfBins || b >= ${halfBins}u || f >= cfg.frameCount) {
    return;
  }
  let idx = f * cfg.halfBins + b;
  let orig = inSpec[idx];
  let alpha = clamp(maskAlpha[idx], 0.0, 1.0);
  var edited = orig;
  if (alpha > 0.0001) {
    if (cfg.isHeal == 0u) {
      let gain = 1.0 + alpha * (cfg.targetGain - 1.0);
      edited = orig * gain;
    } else {
      var leftF: i32 = -1;
      for (var k: i32 = i32(f) - 1; k >= 0; k = k - 1) {
        if (maskAlpha[u32(k) * cfg.halfBins + b] < 0.05) {
          leftF = k;
          break;
        }
      }
      var rightF: i32 = -1;
      for (var k: i32 = i32(f) + 1; k < i32(cfg.frameCount); k = k + 1) {
        if (maskAlpha[u32(k) * cfg.halfBins + b] < 0.05) {
          rightF = k;
          break;
        }
      }
      var targetMag: f32 = 0.0;
      if (leftF >= 0 && rightF >= 0) {
        let lMag = avgCleanNeighborMag(leftF, -1, b);
        let rMag = avgCleanNeighborMag(rightF, 1, b);
        let u = f32(i32(f) - leftF) / max(1.0, f32(rightF - leftF));
        targetMag = mix(lMag, rMag, u);
      } else if (leftF >= 0) {
        targetMag = avgCleanNeighborMag(leftF, -1, b);
      } else if (rightF >= 0) {
        targetMag = avgCleanNeighborMag(rightF, 1, b);
      }
      let curMag = length(orig);
      let blendedMag = mix(curMag, targetMag, alpha);
      if (curMag > 0.000001) {
        edited = orig * (blendedMag / curMag);
      } else {
        edited = vec2<f32>(blendedMag, 0.0);
      }
    }
  }
  outSpec[idx] = edited;
  residualSpec[idx] = orig - edited;
}
`;
}

export interface GpuSpectralMaskPassInput {
  frames: number;
  halfBins: number;
  fftSize: 2048 | 4096;
  targetGain: number;
  isHeal: boolean;
  inSpec: Float32Array;
  maskAlpha: Float32Array;
}

export interface GpuSpectralMaskPassResult {
  outSpec: Float32Array;
  residualSpec: Float32Array;
  backend: 'webgpu' | 'cpu';
}

const GPU_BUF_MAP_READ = 0x0001;
const GPU_BUF_COPY_SRC = 0x0004;

/**
 * Executes the STFT Spectral Surgery mask/heal pass on WebGPU compute when available,
 * falling back cleanly to exact CPU complex math when WebGPU is unavailable or mapAsync fails.
 */
export async function runSpectralMaskComputePass(
  input: GpuSpectralMaskPassInput,
  gpuOverride?: WebGpuNavigatorApi | null,
): Promise<GpuSpectralMaskPassResult> {
  const count = input.frames * input.halfBins;
  const runCpu = (): GpuSpectralMaskPassResult => {
    const outSpec = new Float32Array(count * 2);
    const residualSpec = new Float32Array(count * 2);
    for (let f = 0; f < input.frames; f++) {
      for (let b = 0; b < input.halfBins; b++) {
        const idx = f * input.halfBins + b;
        const re = input.inSpec[idx * 2];
        const im = input.inSpec[idx * 2 + 1];
        const alpha = Math.max(0, Math.min(1, input.maskAlpha[idx]));
        let eRe = re;
        let eIm = im;
        if (alpha > 1e-4) {
          if (!input.isHeal) {
            const g = 1 + alpha * (input.targetGain - 1);
            eRe = re * g;
            eIm = im * g;
          } else {
            let leftF = -1;
            for (let k = f - 1; k >= 0; k--) {
              if (input.maskAlpha[k * input.halfBins + b] < 0.05) {
                leftF = k;
                break;
              }
            }
            let rightF = -1;
            for (let k = f + 1; k < input.frames; k++) {
              if (input.maskAlpha[k * input.halfBins + b] < 0.05) {
                rightF = k;
                break;
              }
            }
            const avgNeighborMag = (anchor: number, dir: -1 | 1): number => {
              let sum = 0;
              let cnt = 0;
              for (let step = 0; step < 3; step++) {
                const nIdx = anchor + dir * step;
                if (nIdx < 0 || nIdx >= input.frames) break;
                const mIdx = nIdx * input.halfBins + b;
                if (input.maskAlpha[mIdx] >= 0.05) break;
                sum += Math.hypot(input.inSpec[mIdx * 2], input.inSpec[mIdx * 2 + 1]);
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
              eRe = re * s;
              eIm = im * s;
            } else {
              eRe = blendedMag;
              eIm = 0;
            }
          }
        }
        outSpec[idx * 2] = eRe;
        outSpec[idx * 2 + 1] = eIm;
        residualSpec[idx * 2] = re - eRe;
        residualSpec[idx * 2 + 1] = im - eIm;
      }
    }
    return { outSpec, residualSpec, backend: 'cpu' };
  };

  if (count <= 0) {
    return { outSpec: new Float32Array(0), residualSpec: new Float32Array(0), backend: 'cpu' };
  }

  const gpu = getNavigatorGpu(gpuOverride);
  if (!gpu) return runCpu();

  let device: WebGpuDevice | null = null;
  try {
    const adapter = await gpu.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) return runCpu();
    device = await adapter.requestDevice({ requiredFeatures: [], requiredLimits: {} });
    if (!device || typeof device.createComputePipeline !== 'function') return runCpu();

    const specBytes = count * 8;
    const maskBytes = count * 4;
    const module = device.createShaderModule({
      label: 'spectral-surgery-wgsl',
      code: buildSpectralSurgeryWgsl(input.fftSize),
    });
    const pipeline = device.createComputePipeline({
      layout: 'auto',
      compute: { module, entryPoint: 'spectralSurgeryMain' },
    });

    const uniformBuf = device.createBuffer({
      size: 16,
      usage: GPU_BUF_UNIFORM | GPU_BUF_COPY_DST,
    });
    const uBytes = new ArrayBuffer(16);
    const uDv = new DataView(uBytes);
    uDv.setUint32(0, input.frames >>> 0, true);
    uDv.setUint32(4, input.halfBins >>> 0, true);
    uDv.setFloat32(8, input.targetGain, true);
    uDv.setUint32(12, input.isHeal ? 1 : 0, true);
    device.queue.writeBuffer(uniformBuf, 0, uBytes);

    const inBuf = device.createBuffer({ size: specBytes, usage: GPU_BUF_STORAGE | GPU_BUF_COPY_DST });
    const maskBuf = device.createBuffer({ size: maskBytes, usage: GPU_BUF_STORAGE | GPU_BUF_COPY_DST });
    const outBuf = device.createBuffer({ size: specBytes, usage: GPU_BUF_STORAGE | GPU_BUF_COPY_SRC });
    const resBuf = device.createBuffer({ size: specBytes, usage: GPU_BUF_STORAGE | GPU_BUF_COPY_SRC });
    const readOut = device.createBuffer({ size: specBytes, usage: GPU_BUF_MAP_READ | GPU_BUF_COPY_DST }) as WebGpuBuffer & {
      mapAsync?: (mode: number) => Promise<void>;
      getMappedRange?: () => ArrayBuffer;
      unmap?: () => void;
    };
    const readRes = device.createBuffer({ size: specBytes, usage: GPU_BUF_MAP_READ | GPU_BUF_COPY_DST }) as WebGpuBuffer & {
      mapAsync?: (mode: number) => Promise<void>;
      getMappedRange?: () => ArrayBuffer;
      unmap?: () => void;
    };

    const inView =
      input.inSpec.byteOffset === 0 && input.inSpec.byteLength === specBytes
        ? input.inSpec
        : input.inSpec.slice(0, count * 2);
    const maskView =
      input.maskAlpha.byteOffset === 0 && input.maskAlpha.byteLength === maskBytes
        ? input.maskAlpha
        : input.maskAlpha.slice(0, count);
    device.queue.writeBuffer(inBuf, 0, inView);
    device.queue.writeBuffer(maskBuf, 0, maskView);

    const bindGroup = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: uniformBuf } },
        { binding: 1, resource: { buffer: inBuf } },
        { binding: 2, resource: { buffer: maskBuf } },
        { binding: 3, resource: { buffer: outBuf } },
        { binding: 4, resource: { buffer: resBuf } },
      ],
    });

    const enc = device.createCommandEncoder({ label: 'spectral-surgery-pass' }) as WebGpuCommandEncoder & {
      copyBufferToBuffer?: (
        src: WebGpuBuffer,
        srcOffset: number,
        dst: WebGpuBuffer,
        dstOffset: number,
        size: number,
      ) => void;
    };
    if (typeof enc.beginComputePass !== 'function' || typeof enc.copyBufferToBuffer !== 'function') {
      return runCpu();
    }
    const pass = enc.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindGroup);
    pass.dispatchWorkgroups(Math.ceil(input.halfBins / 128), input.frames, 1);
    pass.end();
    enc.copyBufferToBuffer(outBuf, 0, readOut, 0, specBytes);
    enc.copyBufferToBuffer(resBuf, 0, readRes, 0, specBytes);
    device.queue.submit([enc.finish()]);

    if (
      typeof readOut.mapAsync !== 'function' ||
      typeof readOut.getMappedRange !== 'function' ||
      typeof readRes.mapAsync !== 'function' ||
      typeof readRes.getMappedRange !== 'function'
    ) {
      return runCpu();
    }
    await Promise.all([readOut.mapAsync(GPU_BUF_MAP_READ), readRes.mapAsync(GPU_BUF_MAP_READ)]);
    const outSpec = new Float32Array(readOut.getMappedRange().slice(0));
    const residualSpec = new Float32Array(readRes.getMappedRange().slice(0));
    readOut.unmap?.();
    readRes.unmap?.();
    uniformBuf.destroy();
    inBuf.destroy();
    maskBuf.destroy();
    outBuf.destroy();
    resBuf.destroy();
    readOut.destroy();
    readRes.destroy();
    return { outSpec, residualSpec, backend: 'webgpu' };
  } catch {
    return runCpu();
  } finally {
    try {
      device?.destroy();
    } catch {
      // ignore teardown errors
    }
  }
}
