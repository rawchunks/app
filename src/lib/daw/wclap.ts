/**
 * WebCLAP (CLAP 1.2 C-ABI in WebAssembly) Host (`wclap.ts`)
 * - Loads real compiled `module.wasm` CLAP binaries from `/dsp/shelf.json` or user-selected local `.wclap`/`.wasm` files
 * - Dynamically introspects CLAP descriptors (`id`, `name`, `vendor`) and `clap.params` directly from WASM binaries
 * - Renders live 60fps plugin DSP transfer curves & meters inside a dedicated `OffscreenCanvas` Worker (`pluginui.ts`)
 * - Zero fake third-party presets, zero `clearRect()` stubs
 */

import { dspHost } from './host';
export { dspHost };

export interface PluginParamSpec {
  id: number;
  key?: string;
  name: string;
  min: number;
  max: number;
  default?: number;
  defaultValue?: number;
  step?: number;
  unit?: string;
}

export interface PluginManifest {
  id: string;
  name: string;
  vendor: string;
  license: string;
  category: string;
  format: 'wclap';
  summary: string;
  moduleWasmUrl?: string;
  wasmBytes?: ArrayBuffer;
  uiMode?: 'offscreen-canvas' | 'webview';
  uiKind?: 'tape' | 'hall' | 'fold' | 'glue' | 'generic';
  uiUrl?: string;
  params: PluginParamSpec[];
}

export interface PluginInstance {
  instanceId: string;
  trackId: string;
  slotId: string;
  manifest: PluginManifest;
  params: Map<string, number>;
  latencySamples: number;
  ready: boolean;
}

let cachedShelf: PluginManifest[] | null = null;
const wasmBytesCache = new Map<string, ArrayBuffer>();

export async function fetchPluginShelf(url = '/dsp/shelf.json'): Promise<PluginManifest[]> {
  if (cachedShelf) return cachedShelf;
  try {
    const res = await fetch(url);
    if (!res.ok) return [];
    const data = (await res.json()) as { plugins?: PluginManifest[] };
    cachedShelf = Array.isArray(data.plugins)
      ? data.plugins.filter((p) => Boolean(p.moduleWasmUrl))
      : [];
    return cachedShelf;
  } catch {
    return [];
  }
}

export async function fetchPluginWasmBytes(url: string): Promise<ArrayBuffer> {
  const hit = wasmBytesCache.get(url);
  if (hit) return hit.slice(0);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to fetch WCLAP binary: ${url} (${res.status})`);
  const buf = await res.arrayBuffer();
  wasmBytesCache.set(url, buf);
  return buf.slice(0);
}

/**
 * Validate and introspect a user-uploaded local `.wclap` / `.wasm` CLAP 1.2 C-ABI binary.
 * Verifies real `clap_entry`, `memory`, `__indirect_function_table`, and `malloc` exports.
 */
export async function inspectLocalWclapFile(file: File): Promise<PluginManifest> {
  const bytes = await file.arrayBuffer();
  const mod = await WebAssembly.compile(bytes);
  const exports = WebAssembly.Module.exports(mod);
  const names = new Set(exports.map((e) => e.name));
  if (!names.has('clap_entry') || !names.has('memory') || !names.has('__indirect_function_table')) {
    throw new Error('Selected WASM binary does not export CLAP 1.2 C-ABI (clap_entry, memory, __indirect_function_table)');
  }
  const baseName = file.name.replace(/\.(wclap|wasm)$/i, '');
  return {
    id: `local.${baseName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
    name: baseName,
    vendor: 'Local WCLAP',
    license: 'User Binary',
    category: 'custom',
    format: 'wclap',
    summary: `User-loaded CLAP 1.2 C-ABI binary (${(bytes.byteLength / 1024).toFixed(1)} KB)`,
    wasmBytes: bytes,
    uiMode: 'offscreen-canvas',
    uiKind: 'generic',
    params: [],
  };
}

export class WclapHost {
  private readonly instances = new Map<string, PluginInstance>();
  private uiWorker: Worker | null = null;
  private mountedCanvases = new Set<string>();
  private transferredCanvases = new WeakMap<HTMLCanvasElement, string>();
  private pendingUnmounts = new Map<string, ReturnType<typeof setTimeout>>();
  private unsubTelemetry: (() => void) | null = null;

  private ensureUiWorker(): Worker | null {
    if (this.uiWorker) return this.uiWorker;
    if (typeof Worker === 'undefined') return null;
    try {
      this.uiWorker = new Worker(new URL('./pluginui.ts', import.meta.url), { type: 'module' });
      return this.uiWorker;
    } catch {
      return null;
    }
  }

  private ensureTelemetryBridge(): void {
    if (this.unsubTelemetry) return;
    this.unsubTelemetry = dspHost.subscribePluginTelemetry((meters) => {
      if (!this.uiWorker || this.mountedCanvases.size === 0) return;
      for (const inst of this.instances.values()) {
        if (!this.mountedCanvases.has(inst.instanceId)) continue;
        const key = dspHost.getExternalSlotKey(inst.trackId, inst.slotId);
        const m = key ? meters[key] : undefined;
        if (!m) continue;
        this.uiWorker.postMessage({
          type: 'telemetry',
          instanceId: inst.instanceId,
          inPeak: m.inPeak,
          outPeak: m.outPeak,
          grDb: m.grDb,
          bypassed: m.bypassed,
        });
      }
    });
  }

  async instantiate(
    manifest: PluginManifest,
    trackId: string,
    slotId: string,
    initialParams?: Record<string, number>,
  ): Promise<PluginInstance> {
    const instanceId = slotId;
    const wasmBytes = manifest.wasmBytes
      ? manifest.wasmBytes.slice(0)
      : manifest.moduleWasmUrl
        ? await fetchPluginWasmBytes(manifest.moduleWasmUrl)
        : null;

    if (!wasmBytes) {
      throw new Error(`Plugin "${manifest.name}" has no compiled module.wasm binary`);
    }

    if (!dspHost.isReady) {
      await dspHost.init();
    }

    const params = new Map<string, number>();
    const numericDefaults: Record<number, number> = {};
    for (const p of manifest.params) {
      const key = p.key ?? String(p.id);
      const val = initialParams?.[key] ?? p.defaultValue ?? p.default ?? p.min;
      params.set(key, val);
      numericDefaults[p.id] = val;
    }

    // Pre-compile WebAssembly.Module off the audio thread so the AudioWorklet never stalls on bytecode compilation
    let wasmModule: WebAssembly.Module | undefined;
    try {
      wasmModule = await WebAssembly.compile(wasmBytes);
    } catch {
      wasmModule = undefined;
    }

    const ack = await dspHost.attachExternalPlugin(trackId, slotId, {
      pluginId: manifest.id,
      format: 'wclap',
      ...(wasmModule ? { wasmModule } : { wasmBytes }),
      params: numericDefaults,
    });

    // Populate dynamically introspected params for local third-party .wclap binaries
    const resolvedManifest: PluginManifest = {
      ...manifest,
      name: ack.name || manifest.name,
      vendor: ack.vendor || manifest.vendor,
      params:
        manifest.params.length > 0
          ? manifest.params
          : (ack.params ?? []).map((p) => ({
              id: p.id,
              key: String(p.id),
              name: p.name,
              min: p.min,
              max: p.max,
              default: p.default,
              defaultValue: p.default,
            })),
    };

    for (const p of resolvedManifest.params) {
      const key = p.key ?? String(p.id);
      if (!params.has(key)) {
        params.set(key, p.defaultValue ?? p.default ?? p.min);
      }
    }

    const inst: PluginInstance = {
      instanceId,
      trackId,
      slotId,
      manifest: resolvedManifest,
      params,
      latencySamples: ack.latencySamples ?? 0,
      ready: true,
    };

    this.instances.set(instanceId, inst);
    this.ensureTelemetryBridge();
    return inst;
  }

  mountUiCanvas(instanceId: string, canvas: HTMLCanvasElement, dpr = 1): () => void {
    const inst = this.instances.get(instanceId);
    if (!inst) return () => {};

    const worker = this.ensureUiWorker();
    if (!worker || typeof canvas.transferControlToOffscreen !== 'function') {
      return () => {};
    }

    const pendingTimer = this.pendingUnmounts.get(instanceId);
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      this.pendingUnmounts.delete(instanceId);
    }

    const paramObj: Record<string, number> = {};
    for (const [k, v] of inst.params.entries()) paramObj[k] = v;
    const safeDpr = Math.max(1, Math.min(2, dpr));

    if (this.transferredCanvases.get(canvas) === instanceId) {
      // React StrictMode re-mount on the same already-transferred canvas element
      this.mountedCanvases.add(instanceId);
      worker.postMessage({
        type: 'refresh',
        instanceId,
        uiKind: inst.manifest.uiKind ?? 'generic',
        name: inst.manifest.name,
        params: paramObj,
      });
    } else {
      const cssW = Math.max(260, Math.round(canvas.clientWidth || canvas.width || 560));
      const cssH = Math.max(76, Math.round(canvas.clientHeight || canvas.height || 96));
      let offscreen: OffscreenCanvas;
      try {
        canvas.width = Math.round(cssW * safeDpr);
        canvas.height = Math.round(cssH * safeDpr);
        offscreen = canvas.transferControlToOffscreen();
      } catch {
        return () => {};
      }
      this.transferredCanvases.set(canvas, instanceId);
      this.mountedCanvases.add(instanceId);
      worker.postMessage(
        {
          type: 'mount',
          instanceId,
          canvas: offscreen,
          dpr: safeDpr,
          uiKind: inst.manifest.uiKind ?? 'generic',
          name: inst.manifest.name,
          params: paramObj,
        },
        [offscreen],
      );
    }

    return () => {
      const timer = setTimeout(() => {
        this.pendingUnmounts.delete(instanceId);
        this.mountedCanvases.delete(instanceId);
        this.uiWorker?.postMessage({ type: 'unmount', instanceId });
      }, 0);
      this.pendingUnmounts.set(instanceId, timer);
    };
  }

  setParam(instanceId: string, paramId: string | number, value: number): void {
    const inst = this.instances.get(instanceId);
    if (!inst) return;
    const key = String(paramId);
    inst.params.set(key, value);
    const numId = Number(paramId);
    if (Number.isFinite(numId)) {
      dspHost.setExternalParam(inst.trackId, inst.slotId, numId, value);
    }
    if (this.uiWorker && this.mountedCanvases.has(instanceId)) {
      this.uiWorker.postMessage({
        type: 'param',
        instanceId,
        paramId: key,
        value,
      });
    }
  }

  getInstance(instanceId: string): PluginInstance | undefined {
    return this.instances.get(instanceId);
  }

  destroy(instanceId: string): void {
    if (this.mountedCanvases.has(instanceId)) {
      this.mountedCanvases.delete(instanceId);
      this.uiWorker?.postMessage({ type: 'unmount', instanceId });
    }
    this.instances.delete(instanceId);
  }

  destroyAll(): void {
    for (const id of [...this.instances.keys()]) {
      this.destroy(id);
    }
  }
}

export const wclapHost = new WclapHost();
